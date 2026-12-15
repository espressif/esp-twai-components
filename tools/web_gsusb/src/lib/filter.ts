/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * Capture filtering and triggering — pure logic, no React/DOM.
 * `FrameRow` is imported as a type only, so this module stays framework-free.
 */
import type { FrameRow } from "@/hooks/useFrameStore"

export type Direction = "all" | "rx" | "tx"

export interface CaptureFilter {
  /** free text: ID / data hex / type / error text / (DBC) name / signal name */
  text: string
  /** inclusive ID range, hex; empty = unbounded */
  idMin: string
  idMax: string
  /** ID mask match: (id & mask) === (value & mask); empty mask disables */
  idMask: string
  idValue: string
  direction: Direction
  /** DLC code range (0-15) */
  dlcMin: number
  dlcMax: number
  /** invert the whole predicate into an exclusion filter */
  exclude: boolean
}

export interface TriggerConfig {
  enabled: boolean
  /** "match": fire on the first hit; "count": fire after N hits */
  mode: "match" | "count"
  /** hex CAN ID to match; empty = any frame */
  idHex: string
  /** hex data prefix to match; empty = any payload */
  dataHex: string
  direction: Direction
  /** number of hits required in count mode */
  count: number
  /** frames kept from before the trigger (ring buffer) */
  preTrigger: number
}

export const DEFAULT_FILTER: CaptureFilter = {
  text: "",
  idMin: "",
  idMax: "",
  idMask: "",
  idValue: "",
  direction: "all",
  dlcMin: 0,
  dlcMax: 15,
  exclude: false,
}

export const DEFAULT_TRIGGER: TriggerConfig = {
  enabled: false,
  mode: "match",
  idHex: "",
  dataHex: "",
  direction: "all",
  count: 1,
  preTrigger: 50,
}

/** True when any filter condition deviates from the pass-through default. */
export function isFilterActive(f: CaptureFilter): boolean {
  return !!(
    f.text || f.idMin || f.idMax || f.idMask ||
    f.direction !== "all" || f.dlcMin > 0 || f.dlcMax < 15 || f.exclude
  )
}

/** Parse an ID: 0x-prefixed or bare hex (bare "10" is 0x10), decimal only for
 *  strings containing non-hex digits, e.g. "99". Returns NaN when empty. */
export function parseId(text: string): number {
  const t = text.trim()
  if (!t) return NaN
  return /^0x/i.test(t) ? parseInt(t, 16) : /^[0-9a-f]+$/i.test(t) ? parseInt(t, 16) : parseInt(t, 10)
}

function canonHex(text: string): string {
  return text.replace(/0x/gi, "").replace(/[\s#]/g, "").toUpperCase()
}

/** True when a row passes `filter`. `extraText` lets callers add DBC name/signal text. */
export function matchesFilter(row: FrameRow, filter: CaptureFilter, extraText = ""): boolean {
  const p = row.parsed
  let ok = true

  const q = filter.text.trim().toLowerCase()
  if (q) {
    const hay = `${p.idText} ${p.dataText} ${p.kind} ${p.errorText ?? ""} ${extraText}`.toLowerCase()
    ok = ok && hay.includes(q)
  }

  const id = parseInt(p.idText, 16)
  const min = parseId(filter.idMin)
  const max = parseId(filter.idMax)
  if (!Number.isNaN(min)) ok = ok && id >= min
  if (!Number.isNaN(max)) ok = ok && id <= max
  const mask = parseId(filter.idMask)
  if (!Number.isNaN(mask) && mask !== 0) {
    const value = parseId(filter.idValue)
    ok = ok && (id & mask) === ((Number.isNaN(value) ? 0 : value) & mask)
  }

  if (filter.direction !== "all") {
    const isTx = row.isEcho
    ok = ok && (filter.direction === "tx" ? isTx : !isTx)
  }

  if (filter.dlcMin > 0) ok = ok && p.dlc >= filter.dlcMin
  if (filter.dlcMax < 15) ok = ok && p.dlc <= filter.dlcMax

  return filter.exclude ? !ok : ok
}

/** True when a single row hits the trigger condition. */
export function matchesTrigger(row: FrameRow, trigger: TriggerConfig): boolean {
  const p = row.parsed
  if (trigger.direction !== "all") {
    const isTx = row.isEcho
    if (trigger.direction === "tx" ? !isTx : isTx) return false
  }
  const wantId = canonHex(trigger.idHex)
  if (wantId && parseInt(p.idText, 16) !== parseInt(wantId, 16)) return false
  const wantData = canonHex(trigger.dataHex)
  if (wantData && !p.dataText.startsWith(wantData)) return false
  return true
}
