import { useCallback, useEffect, useRef, useState } from "react"
import type { GsFrameEvent } from "@/gsusb/device"
import { describeFrame, isEcho, type ParsedFrame } from "@/gsusb/parse"
import { findMessage, decodeSignals, type DbcDatabase } from "@/gsusb/dbc"
import type { TriggerConfig } from "@/lib/filter"
import { matchesTrigger, DEFAULT_TRIGGER } from "@/lib/filter"
import type { ChannelConfig } from "@/components/Toolbar"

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
  errors: number
  total: number
  /** frames per second over the trailing 1s window */
  frameRate: number
  /** bus load in percent over the trailing 1s window */
  busLoad: number
  /** error frames as a percentage of total */
  errorRate: number
  /** per-ID frame counts, sorted descending */
  byId: IdStat[]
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

const MAX_ROWS = 5000
const WINDOW_MS = 1000
const EMPTY_STATS: Stats = {
  rx: 0, tx: 0, txFailed: 0, errors: 0, total: 0,
  frameRate: 0, busLoad: 0, errorRate: 0, byId: [],
}

/** Approximate on-wire bit length of a frame (worst-case stuffing included). */
function frameBits(p: ParsedFrame): number {
  const dataLen = p.isRtr || p.isError ? 0 : p.dataText.length / 2
  return p.isFd ? 67 + dataLen * 8 * 1.2 : 47 + dataLen * 8 + (dataLen > 0 ? 20 : 0)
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
  const counts = useRef({ rx: 0, tx: 0, txFailed: 0, errors: 0 })
  const idCounts = useRef(new Map<string, number>())
  const firstWall = useRef<number | undefined>(undefined)
  const firstHwTs = useRef<number | undefined>(undefined)
  /** Channel-start anchors from the last start(), kept across clear() */
  const channelAnchorWall = useRef<number | undefined>(undefined)
  const channelAnchorHw = useRef<number | undefined>(undefined)
  /** {t, bits} samples within the trailing 1s for rate + bus load */
  const samples = useRef<Array<{ t: number; bits: number }>>([])
  const bitrate = useRef(500000)
  const triggerFired = useRef(false)
  const triggerHits = useRef(0)
  const preRing = useRef<FrameRow[]>([])

  const triggerRef = useRef<TriggerConfig>(DEFAULT_TRIGGER)
  const dbcRef = useRef<DbcDatabase | null>(null)
  triggerRef.current = options?.trigger ?? DEFAULT_TRIGGER
  dbcRef.current = options?.dbc ?? null
  if (options?.config?.bitrate) bitrate.current = options.config.bitrate

  /** Recompute windowed + cumulative stats at most once per animation frame. */
  const updateDerived = useCallback(() => {
    if (derivedRaf.current) return
    derivedRaf.current = requestAnimationFrame(() => {
      derivedRaf.current = 0
      const now = Date.now()
      const w = samples.current
      while (w.length && w[0].t < now - WINDOW_MS) w.shift()
      const bits = w.reduce((n, s) => n + s.bits, 0)
      const frameRate = (w.length * 1000) / WINDOW_MS
      const busLoad = bitrate.current > 0 ? (bits / bitrate.current) * 100 : 0
      const byId: IdStat[] = [...idCounts.current.entries()]
        .map(([k, count]) => ({ id: k.slice(2), isExtended: k[0] === "E", count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 20)
      const c = counts.current
      const total = c.rx + c.tx
      setStats({
        rx: c.rx, tx: c.tx, txFailed: c.txFailed, errors: c.errors, total,
        frameRate, busLoad: Math.min(100, busLoad),
        errorRate: total ? (c.errors / total) * 100 : 0,
        byId,
        anchorWallTime: firstWall.current,
        anchorHwTimestampUs: firstHwTs.current,
      })
    })
  }, [])

  // Rate/load must decay back to zero when the bus goes silent (no new frames
  // would otherwise trigger a recompute). A low-frequency tick is enough.
  useEffect(() => {
    const id = window.setInterval(() => updateDerived(), 500)
    return () => window.clearInterval(id)
  }, [updateDerived])

  /** Append committed rows to the visible list (respecting pause). */
  const flush = useCallback(() => {
    rafId.current = 0
    const batch = pending.current
    pending.current = []
    if (paused.current) {
      if (batch.length) frozen.current = [...frozen.current, ...batch].slice(-MAX_ROWS)
      return
    }
    // Unpausing must release frames buffered while paused even when the bus
    // went silent and no new frame arrived to schedule another flush.
    if (batch.length === 0 && frozen.current.length === 0) return
    const toAppend = frozen.current.length ? [...frozen.current, ...batch] : batch
    frozen.current = []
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
            name: d.name, display: d.display, unit: d.unit,
            physical: d.physical, raw: d.raw, enumText: d.enumText,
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
        parsed, messageName, decodedSignals, dbcText,
      }

      // Counters describe the real bus: computed for every frame, before any
      // trigger / pause / display-filter gating.
      const c = counts.current
      if (row.isEcho) c.tx++
      else c.rx++
      if (row.txFailed) c.txFailed++
      if (parsed.isError || parsed.overflow) c.errors++
      if (firstWall.current === undefined) firstWall.current = row.wallTime
      if (firstHwTs.current === undefined && event.timestampUs !== undefined) firstHwTs.current = event.timestampUs
      const key = `${parsed.isExtended ? "E" : "S"}:${parsed.idText}`
      idCounts.current.set(key, (idCounts.current.get(key) ?? 0) + 1)
      // Failed TX echoes never reached the bus: counting them in the windowed
      // samples would inflate frame rate and bus load with host-only traffic.
      if (!row.txFailed) samples.current.push({ t: row.wallTime, bits: frameBits(parsed) })

      const trg = triggerRef.current
      if (!trg.enabled) {
        if (triggerFired.current || preRing.current.length || triggerHits.current) {
          preRing.current = []
          triggerFired.current = false
          triggerHits.current = 0
          setTriggerState({ phase: "off", hits: 0, buffered: 0 })
        }
      } else if (!triggerFired.current) {
        // Armed but not fired: commit nothing until the trigger fires.
        const hit = matchesTrigger(row, trg)
        if (hit && trg.mode === "count") triggerHits.current++
        const fire = hit && (trg.mode === "match" || triggerHits.current >= Math.max(1, trg.count))
        if (fire) {
          triggerFired.current = true
          setTriggerState({
            phase: "fired",
            hits: trg.mode === "count" ? triggerHits.current : 1,
            buffered: 0,
          })
          // Release the N preceding frames plus the firing frame itself.
          for (const r of preRing.current) pending.current.push(r)
          pending.current.push(row)
          preRing.current = []
        } else {
          preRing.current.push(row)
          if (preRing.current.length > trg.preTrigger) preRing.current.shift()
          setTriggerState({
            phase: "waiting",
            hits: trg.mode === "count" ? triggerHits.current : hit ? 1 : 0,
            buffered: preRing.current.length,
          })
        }
        scheduleFlush()
        updateDerived()
        return
      }

      pending.current.push(row)
      scheduleFlush()
      updateDerived()
    },
    [scheduleFlush, updateDerived],
  )

  /**
   * Clear the capture. With `keepChannelAnchor` (the UI Clear button) an empty
   * capture stays anchored at channel start; pass false when the connection is
   * reset so a later device cannot inherit the previous anchor.
   */
  const clear = useCallback((keepChannelAnchor = true) => {
    pending.current = []
    frozen.current = []
    preRing.current = []
    counts.current = { rx: 0, tx: 0, txFailed: 0, errors: 0 }
    idCounts.current.clear()
    firstWall.current = keepChannelAnchor ? channelAnchorWall.current : undefined
    firstHwTs.current = keepChannelAnchor ? channelAnchorHw.current : undefined
    if (!keepChannelAnchor) {
      channelAnchorWall.current = undefined
      channelAnchorHw.current = undefined
    }
    samples.current = []
    triggerFired.current = false
    triggerHits.current = 0
    setTriggerState({ phase: triggerRef.current.enabled ? "waiting" : "off", hits: 0, buffered: 0 })
    if (rafId.current) cancelAnimationFrame(rafId.current)
    if (derivedRaf.current) cancelAnimationFrame(derivedRaf.current)
    rafId.current = 0
    derivedRaf.current = 0
    setRows([])
    setStats(EMPTY_STATS)
  }, [])

  /**
   * Anchor the relative time axis at the moment the channel started, when the
   * capture is still empty. Without this the first frame defines t=0, so a
   * frame sent long after start always displays as ~0.0. Remember the anchor
   * even for a restart with an uncleared capture so clear() can restore it.
   */
  const seedAnchor = useCallback((hwUs?: number, wallMs?: number) => {
    if (hwUs !== undefined) channelAnchorHw.current = hwUs
    if (wallMs !== undefined) channelAnchorWall.current = wallMs
    if (firstHwTs.current === undefined && hwUs !== undefined) firstHwTs.current = hwUs
    if (firstWall.current === undefined && wallMs !== undefined) firstWall.current = wallMs
    updateDerived()
  }, [updateDerived])

  /** Re-arm a fired (or waiting) trigger. */
  const armTrigger = useCallback(() => {
    preRing.current = []
    triggerFired.current = false
    triggerHits.current = 0
    setTriggerState({ phase: triggerRef.current.enabled ? "waiting" : "off", hits: 0, buffered: 0 })
  }, [])

  const setPaused = useCallback(
    (p: boolean) => {
      paused.current = p
      if (!p && (frozen.current.length > 0 || pending.current.length > 0)) scheduleFlush()
    },
    [scheduleFlush],
  )

  return { rows, stats, triggerState, push, clear, seedAnchor, setPaused, armTrigger }
}
