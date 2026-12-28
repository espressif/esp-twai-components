/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from "react"

import type { ChannelConfig } from "@/components/Toolbar"
import { findMessage, decodeSignals, type DbcDatabase } from "@/gsusb/dbc"
import type { GsFrameEvent } from "@/gsusb/device"
import { describeFrame, isEcho, type ParsedFrame } from "@/gsusb/parse"
import { frameTimeUs } from "@/lib/busLoad"
import type { TriggerConfig } from "@/lib/filter"
import { matchesTrigger, DEFAULT_TRIGGER } from "@/lib/filter"
import { sameStats } from "@/lib/stats"

export interface DecodedSignalView {
  name: string
  display: string
  unit: string
  physical: number
  raw: number | bigint
  enumText?: string
}

export interface FrameRow {
  seq: number
  /** Date.now() when received */
  wallTime: number
  /** device HW timestamp (µs) or undefined */
  hwTimestampUs?: number
  /** source CAN channel (0-based), kept per row so exports label old frames correctly */
  channel: number
  isEcho: boolean
  /** echoed TX frame did not reach the bus (Espressif adapter extension) */
  txFailed?: boolean
  parsed: ParsedFrame
  /** DBC message name, when a database is loaded and the ID resolves */
  messageName?: string
  /** DBC-decoded signals (physical values + units) */
  decodedSignals?: DecodedSignalView[]
  /** signal names / frame name, concatenated for free-text filtering */
  dbcText?: string
}

export interface IdStat {
  id: string
  count: number
  isExtended: boolean
}

export interface Stats {
  rx: number
  tx: number
  /** host frames the adapter failed to put on the bus (echoed with TX_FAILED) */
  txFailed: number
  /** CAN error frames (CAN_ERR_FLAG) — adapter overflows are counted separately */
  errors: number
  /**
   * Frames the *adapter* reported it dropped (GS_CAN_FLAG_OVERFLOW). This is
   * the only evidence that the capture is incomplete for a reason other than
   * the list window: the device says its FIFO overflowed, but not by how much.
   */
  overflows: number
  total: number
  /** cumulative rows trimmed off the front of the MAX_ROWS list window */
  dropped: number
  /** frames per second over the trailing 1s window */
  frameRate: number
  /** bus load in percent over the trailing 1s window */
  busLoad: number
  /** error frames as a percentage of total */
  errorRate: number
  /** per-ID frame counts, sorted descending */
  byId: IdStat[]
  /** true once distinct IDs exceeded the tracked cap, so `byId` is a sample */
  idsCapped: boolean
  /**
   * Wall-clock origin of the relative time axis (ms). Channel start when the
   * capture was still empty, otherwise the first frame. Set once the channel
   * has started, even when no frame has arrived yet.
   */
  anchorWallTime?: number
  /**
   * Device HW-clock origin of the relative time axis (µs). Same seeding rules
   * as `anchorWallTime`. Absent when the adapter is not producing hardware timestamps.
   */
  anchorHwTimestampUs?: number
}

export interface TriggerState {
  phase: "off" | "waiting" | "fired"
  hits: number
  buffered: number
}

export interface FrameStoreOptions {
  trigger: TriggerConfig
  dbc: DbcDatabase | null
  config: ChannelConfig
}

export const MAX_ROWS = 5000
const WINDOW_MS = 1000
/**
 * Distinct IDs tracked for the Top-IDs panel. A fuzzed or misconfigured bus can
 * present a new ID on every frame, and an unbounded map would then grow for the
 * whole capture; past this cap known IDs keep counting and unseen ones are
 * refused, which the panel discloses.
 */
export const MAX_TRACKED_IDS = 2048
/** Top IDs is a slow-changing view; re-sorting it per frame is wasted work. */
const BY_ID_INTERVAL_MS = 500
const EMPTY_STATS: Stats = {
  rx: 0,
  tx: 0,
  txFailed: 0,
  errors: 0,
  overflows: 0,
  total: 0,
  dropped: 0,
  frameRate: 0,
  busLoad: 0,
  errorRate: 0,
  byId: [],
  idsCapped: false,
}

/**
 * Buffer incoming frames and flush on an animation frame so a busy bus never
 * re-renders per frame. Three concerns are kept independent:
 *   - counters / statistics describe the real bus (every received frame),
 *     regardless of trigger, pause or display filter; failed TX echoes are
 *     counted separately and excluded from on-wire rate/load samples;
 *   - the trigger gates which frames are *committed to the visible list*;
 *   - the display filter is applied later by the caller over `rows`.
 * Pausing freezes the visible list only; frames keep being recorded.
 */
export function useFrameStore(options?: FrameStoreOptions) {
  const [rows, setRows] = useState<FrameRow[]>([])
  const [stats, setStats] = useState<Stats>(EMPTY_STATS)
  const [triggerState, setTriggerState] = useState<TriggerState>({ phase: "off", hits: 0, buffered: 0 })

  const pending = useRef<FrameRow[]>([])
  const frozen = useRef<FrameRow[]>([])
  const rafId = useRef(0)
  const derivedRaf = useRef(0)
  const seq = useRef(0)
  const paused = useRef(false)
  const counts = useRef({ rx: 0, tx: 0, txFailed: 0, errors: 0, overflows: 0 })
  /** Mirror of the committed list length, and rows trimmed off its front. */
  const rowCount = useRef(0)
  const dropped = useRef(0)
  const idCounts = useRef(new Map<string, number>())
  /** Cached Top-IDs list and when it was last re-sorted. */
  const byIdCache = useRef<IdStat[]>([])
  const byIdAt = useRef(0)
  const byIdDirty = useRef(false)
  const idsCapped = useRef(false)
  /** Last published stats, to skip no-op renders on a silent bus. */
  const lastStats = useRef<Stats>(EMPTY_STATS)
  /** Last published trigger badge: an armed, silent bus must not re-render per frame. */
  const triggerUi = useRef("")
  const firstWall = useRef<number | undefined>(undefined)
  const firstHwTs = useRef<number | undefined>(undefined)
  /** Channel-start anchors from the last start(), kept across clear() */
  const channelAnchorWall = useRef<number | undefined>(undefined)
  const channelAnchorHw = useRef<number | undefined>(undefined)
  /** {t, us} bus-time samples within the trailing 1s for rate + bus load */
  const samples = useRef<Array<{ t: number; us: number }>>([])
  const arbBps = useRef(500000)
  const dataBps = useRef(2000000)
  const loopBack = useRef(false)
  const triggerFired = useRef(false)
  const triggerHits = useRef(0)
  const preRing = useRef<FrameRow[]>([])

  const triggerRef = useRef<TriggerConfig>(DEFAULT_TRIGGER)
  const dbcRef = useRef<DbcDatabase | null>(null)
  triggerRef.current = options?.trigger ?? DEFAULT_TRIGGER
  dbcRef.current = options?.dbc ?? null
  if (options?.config?.bitrate) arbBps.current = options.config.bitrate
  if (options?.config?.dataBitrate) dataBps.current = options.config.dataBitrate
  loopBack.current = options?.config?.loopBack ?? false

  /** Recompute windowed + cumulative stats at most once per animation frame. */
  const updateDerived = useCallback(() => {
    if (derivedRaf.current) return
    derivedRaf.current = requestAnimationFrame(() => {
      derivedRaf.current = 0
      const now = Date.now()
      const w = samples.current
      while (w.length && w[0].t < now - WINDOW_MS) w.shift()
      const busyUs = w.reduce((n, s) => n + s.us, 0)
      const frameRate = (w.length * 1000) / WINDOW_MS
      // Share of the trailing window during which the bus was busy.
      const busLoad = (busyUs / (WINDOW_MS * 1000)) * 100
      if (byIdDirty.current && now - byIdAt.current >= BY_ID_INTERVAL_MS) {
        byIdDirty.current = false
        byIdAt.current = now
        byIdCache.current = [...idCounts.current.entries()]
          .map(([k, count]) => ({ id: k.slice(2), isExtended: k[0] === "E", count }))
          .sort((a, b) => b.count - a.count)
          .slice(0, 20)
      }
      const c = counts.current
      const total = c.rx + c.tx
      const next: Stats = {
        rx: c.rx,
        tx: c.tx,
        txFailed: c.txFailed,
        errors: c.errors,
        overflows: c.overflows,
        total,
        dropped: dropped.current,
        frameRate,
        busLoad: Math.min(100, busLoad),
        errorRate: total ? (c.errors / total) * 100 : 0,
        byId: byIdCache.current,
        idsCapped: idsCapped.current,
        anchorWallTime: firstWall.current,
        anchorHwTimestampUs: firstHwTs.current,
      }
      if (!sameStats(lastStats.current, next)) {
        lastStats.current = next
        setStats(next)
      }
    })
  }, [])

  /**
   * Publish the trigger badge only when it changed. Every frame on an armed,
   * not-yet-fired trigger used to build a fresh state object, which re-rendered
   * the whole app shell per frame — exactly what the rAF flush exists to avoid.
   */
  const publishTrigger = useCallback((phase: TriggerState["phase"], hits: number, buffered: number) => {
    const key = `${phase}:${hits}:${buffered}`
    if (key === triggerUi.current) return
    triggerUi.current = key
    setTriggerState({ phase, hits, buffered })
  }, [])

  // Rate/load must decay back to zero when the bus goes silent (no new frames
  // would otherwise trigger a recompute). A low-frequency tick is enough.
  useEffect(() => {
    const id = window.setInterval(() => updateDerived(), 500)
    return () => window.clearInterval(id)
  }, [updateDerived])

  // Flipping the Armed switch must reflect in the badge immediately — waiting
  // for the first frame to move OFF → ARMED reads as a broken switch. Toggling
  // either way discards the previous cycle's ring and fired state.
  const triggerEnabled = options?.trigger.enabled ?? false
  useEffect(() => {
    preRing.current = []
    triggerFired.current = false
    triggerHits.current = 0
    publishTrigger(triggerEnabled ? "waiting" : "off", 0, 0)
  }, [triggerEnabled, publishTrigger])

  /** Append committed rows to the visible list (respecting pause). */
  const flush = useCallback(() => {
    rafId.current = 0
    const batch = pending.current
    pending.current = []
    if (paused.current) {
      if (batch.length) {
        // The frozen buffer is bounded as well, and rows trimmed off its front
        // are gone just the same — without counting them here a capture frozen
        // on a busy bus would resume short of frames with no truncation shown.
        const merged = frozen.current.length ? [...frozen.current, ...batch] : batch
        const overflow = merged.length - MAX_ROWS
        if (overflow > 0) {
          dropped.current += overflow
          frozen.current = merged.slice(-MAX_ROWS)
        } else {
          frozen.current = merged
        }
      }
      return
    }
    // Unpausing must release frames buffered while paused even when the bus
    // went silent and no new frame arrived to schedule another flush.
    if (batch.length === 0 && frozen.current.length === 0) return
    const toAppend = frozen.current.length ? [...frozen.current, ...batch] : batch
    frozen.current = []
    // Track the list length outside the state updater (updaters must stay
    // pure) so rows trimmed off the front can be reported as dropped.
    const projected = rowCount.current + toAppend.length
    if (projected > MAX_ROWS) dropped.current += projected - MAX_ROWS
    rowCount.current = Math.min(projected, MAX_ROWS)
    setRows((prev) => {
      const next = [...prev, ...toAppend]
      return next.length > MAX_ROWS ? next.slice(-MAX_ROWS) : next
    })
  }, [])

  const scheduleFlush = useCallback(() => {
    if (rafId.current === 0) rafId.current = requestAnimationFrame(flush)
  }, [flush])

  const push = useCallback(
    (event: GsFrameEvent) => {
      const parsed = describeFrame(event.canId, event.dlc, event.flags, event.data)
      let messageName: string | undefined
      let decodedSignals: DecodedSignalView[] | undefined
      let dbcText: string | undefined
      const dbc = dbcRef.current
      if (dbc && !parsed.isError) {
        const msg = findMessage(dbc, event.canId, parsed.isExtended)
        if (msg) {
          const decoded = decodeSignals(msg, event.data)
          messageName = msg.name
          decodedSignals = decoded.map((d) => ({
            name: d.name,
            display: d.display,
            unit: d.unit,
            physical: d.physical,
            raw: d.raw,
            enumText: d.enumText,
          }))
          dbcText = `${msg.name} ${decoded.map((d) => d.name).join(" ")}`
        }
      }
      const row: FrameRow = {
        seq: seq.current++,
        wallTime: Date.now(),
        hwTimestampUs: event.timestampUs,
        channel: event.channel,
        isEcho: isEcho(event.echoId),
        txFailed: isEcho(event.echoId) && parsed.txFailed,
        parsed,
        messageName,
        decodedSignals,
        dbcText,
      }

      // Counters describe the real bus: computed for every frame, before any
      // trigger / pause / display-filter gating.
      const c = counts.current
      if (row.isEcho) c.tx++
      else c.rx++
      if (row.txFailed) c.txFailed++
      // GS_CAN_FLAG_OVERFLOW rides on a normal frame and reports the
      // adapter's own FIFO loss, not a bus error: it counts only in the
      // dedicated overflow counter, so ERR and the error rate keep
      // describing CAN error frames, exactly as the README lists them.
      if (parsed.isError) c.errors++
      if (parsed.overflow) c.overflows++
      if (firstWall.current === undefined) firstWall.current = row.wallTime
      if (firstHwTs.current === undefined && event.timestampUs !== undefined) firstHwTs.current = event.timestampUs
      const key = `${parsed.isExtended ? "E" : "S"}:${parsed.idText}`
      if (idCounts.current.has(key) || idCounts.current.size < MAX_TRACKED_IDS) {
        idCounts.current.set(key, (idCounts.current.get(key) ?? 0) + 1)
        byIdDirty.current = true
      } else {
        idsCapped.current = true
      }
      // Failed TX echoes never reached the bus: counting them in the windowed
      // samples would inflate frame rate and bus load with host-only traffic.
      // In loopback the adapter feeds each TX frame back as an RX copy, so the
      // echo is skipped there to keep the frame from being sampled twice.
      if (!row.txFailed && !(row.isEcho && loopBack.current)) {
        samples.current.push({ t: row.wallTime, us: frameTimeUs(parsed, arbBps.current, dataBps.current) })
      }

      const trg = triggerRef.current
      if (!trg.enabled) {
        if (triggerFired.current || preRing.current.length || triggerHits.current) {
          preRing.current = []
          triggerFired.current = false
          triggerHits.current = 0
          publishTrigger("off", 0, 0)
        }
      } else if (!triggerFired.current) {
        // Armed but not fired: commit nothing until the trigger fires.
        const hit = matchesTrigger(row, trg)
        if (hit && trg.mode === "count") triggerHits.current++
        const fire = hit && (trg.mode === "match" || triggerHits.current >= Math.max(1, trg.count))
        if (fire) {
          triggerFired.current = true
          publishTrigger("fired", trg.mode === "count" ? triggerHits.current : 1, 0)
          // Release the N preceding frames plus the firing frame itself.
          for (const r of preRing.current) pending.current.push(r)
          pending.current.push(row)
          preRing.current = []
        } else {
          preRing.current.push(row)
          if (preRing.current.length > trg.preTrigger) preRing.current.shift()
          publishTrigger("waiting", trg.mode === "count" ? triggerHits.current : hit ? 1 : 0, preRing.current.length)
        }
        scheduleFlush()
        updateDerived()
        return
      }

      pending.current.push(row)
      scheduleFlush()
      updateDerived()
    },
    [scheduleFlush, updateDerived, publishTrigger],
  )

  /**
   * Clear the capture. With `keepChannelAnchor` (the UI Clear button) an empty
   * capture stays anchored at channel start; pass false when the connection is
   * reset so a later device cannot inherit the previous anchor.
   */
  const clear = useCallback(
    (keepChannelAnchor = true) => {
      pending.current = []
      frozen.current = []
      preRing.current = []
      counts.current = { rx: 0, tx: 0, txFailed: 0, errors: 0, overflows: 0 }
      rowCount.current = 0
      dropped.current = 0
      idCounts.current.clear()
      byIdCache.current = []
      byIdAt.current = 0
      byIdDirty.current = false
      idsCapped.current = false
      firstWall.current = keepChannelAnchor ? channelAnchorWall.current : undefined
      firstHwTs.current = keepChannelAnchor ? channelAnchorHw.current : undefined
      if (!keepChannelAnchor) {
        channelAnchorWall.current = undefined
        channelAnchorHw.current = undefined
      }
      samples.current = []
      triggerFired.current = false
      triggerHits.current = 0
      publishTrigger(triggerRef.current.enabled ? "waiting" : "off", 0, 0)
      if (rafId.current) cancelAnimationFrame(rafId.current)
      if (derivedRaf.current) cancelAnimationFrame(derivedRaf.current)
      rafId.current = 0
      derivedRaf.current = 0
      setRows([])
      lastStats.current = EMPTY_STATS
      setStats(EMPTY_STATS)
    },
    [publishTrigger],
  )

  /**
   * Anchor the relative time axis at the moment the channel started, when the
   * capture is still empty. Without this the first frame defines t=0, so a
   * frame sent long after start always displays as ~0.0. Remember the anchor
   * even for a restart with an uncleared capture so clear() can restore it.
   */
  const seedAnchor = useCallback(
    (hwUs?: number, wallMs?: number) => {
      if (hwUs !== undefined) channelAnchorHw.current = hwUs
      if (wallMs !== undefined) channelAnchorWall.current = wallMs
      if (firstHwTs.current === undefined && hwUs !== undefined) firstHwTs.current = hwUs
      if (firstWall.current === undefined && wallMs !== undefined) firstWall.current = wallMs
      updateDerived()
    },
    [updateDerived],
  )

  /** Re-arm a fired (or waiting) trigger. */
  const armTrigger = useCallback(() => {
    preRing.current = []
    triggerFired.current = false
    triggerHits.current = 0
    publishTrigger(triggerRef.current.enabled ? "waiting" : "off", 0, 0)
  }, [publishTrigger])

  const setPaused = useCallback(
    (p: boolean) => {
      paused.current = p
      if (!p && (frozen.current.length > 0 || pending.current.length > 0)) scheduleFlush()
    },
    [scheduleFlush],
  )

  return { rows, stats, triggerState, push, clear, seedAnchor, setPaused, armTrigger }
}
