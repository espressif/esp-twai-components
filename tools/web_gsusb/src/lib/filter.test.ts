/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from "vitest"

import { describeFrame } from "@/gsusb/parse"
import { CAN_EFF_FLAG, CAN_RTR_FLAG, GS_CAN_FLAG_FD } from "@/gsusb/protocol"
import type { FrameRow } from "@/hooks/useFrameStore"

import {
  DEFAULT_FILTER,
  DEFAULT_TRIGGER,
  isFilterActive,
  matchesFilter,
  matchesTrigger,
  parseId,
  type CaptureFilter,
} from "./filter"

function row(
  opts: { canId?: number; dlc?: number; flags?: number; data?: number[]; isEcho?: boolean; dbcText?: string } = {},
): FrameRow {
  const data = new Uint8Array(opts.data ?? [])
  return {
    seq: 0,
    wallTime: 0,
    channel: 0,
    isEcho: opts.isEcho ?? false,
    parsed: describeFrame(opts.canId ?? 0x123, opts.dlc ?? data.length, opts.flags ?? 0, data),
    dbcText: opts.dbcText,
  }
}

const filter = (patch: Partial<CaptureFilter> = {}): CaptureFilter => ({ ...DEFAULT_FILTER, ...patch })

describe("isFilterActive", () => {
  it("is false for the pass-through default", () => {
    expect(isFilterActive(DEFAULT_FILTER)).toBe(false)
  })

  it.each<[string, Partial<CaptureFilter>]>([
    ["text", { text: "123" }],
    ["idMin", { idMin: "100" }],
    ["idMax", { idMax: "200" }],
    ["idMask", { idMask: "7F0" }],
    ["direction", { direction: "rx" }],
    ["dlcMin", { dlcMin: 1 }],
    ["dlcMax", { dlcMax: 7 }],
    ["exclude", { exclude: true }],
  ])("is true once %s is set", (_label, patch) => {
    expect(isFilterActive(filter(patch))).toBe(true)
  })

  it("ignores a mask value on its own — the mask is what enables the test", () => {
    expect(isFilterActive(filter({ idValue: "120" }))).toBe(false)
  })
})

describe("parseId", () => {
  it("reads bare and 0x-prefixed hex", () => {
    expect(parseId("10")).toBe(0x10)
    expect(parseId("0x10")).toBe(0x10)
    expect(parseId("1f")).toBe(0x1f)
    expect(parseId("7FF")).toBe(0x7ff)
    expect(parseId("99")).toBe(0x99)
  })

  it("returns NaN for empty or non-hex input", () => {
    expect(Number.isNaN(parseId(""))).toBe(true)
    expect(Number.isNaN(parseId("   "))).toBe(true)
    expect(Number.isNaN(parseId("0x"))).toBe(true)
    expect(Number.isNaN(parseId("99g"))).toBe(true)
    expect(Number.isNaN(parseId("xyz"))).toBe(true)
  })
})

describe("matchesFilter", () => {
  it("passes everything with the default filter", () => {
    expect(matchesFilter(row(), DEFAULT_FILTER)).toBe(true)
  })

  it("matches free text against ID, payload and kind", () => {
    const r = row({ canId: 0x123, data: [0xde, 0xad] })
    expect(matchesFilter(r, filter({ text: "123" }))).toBe(true)
    expect(matchesFilter(r, filter({ text: "dead" }))).toBe(true)
    expect(matchesFilter(r, filter({ text: "STD" }))).toBe(true)
    expect(matchesFilter(r, filter({ text: "999" }))).toBe(false)
  })

  it("also searches the DBC text the caller passes in", () => {
    const r = row({ canId: 0x123, data: [0xde, 0xad], dbcText: "EngineStatus EngineSpeed" })
    expect(matchesFilter(r, filter({ text: "enginespeed" }), r.dbcText)).toBe(true)
    expect(matchesFilter(r, filter({ text: "enginespeed" }))).toBe(false)
  })

  it("bounds the ID inclusively", () => {
    expect(matchesFilter(row({ canId: 0x100 }), filter({ idMin: "100", idMax: "200" }))).toBe(true)
    expect(matchesFilter(row({ canId: 0x0ff }), filter({ idMin: "100" }))).toBe(false)
    expect(matchesFilter(row({ canId: 0x201 }), filter({ idMax: "200" }))).toBe(false)
  })

  it("applies an ID mask and value", () => {
    expect(matchesFilter(row({ canId: 0x123 }), filter({ idMask: "7F0", idValue: "120" }))).toBe(true)
    expect(matchesFilter(row({ canId: 0x134 }), filter({ idMask: "7F0", idValue: "120" }))).toBe(false)
    // An empty value is 0, so it matches only IDs whose masked bits are clear.
    expect(matchesFilter(row({ canId: 0x00f }), filter({ idMask: "7F0" }))).toBe(true)
    expect(matchesFilter(row({ canId: 0x123 }), filter({ idMask: "7F0" }))).toBe(false)
  })

  it("ignores a zero mask instead of matching nothing", () => {
    expect(matchesFilter(row({ canId: 0x123 }), filter({ idMask: "0" }))).toBe(true)
  })

  it("filters by direction", () => {
    const rx = row({ isEcho: false })
    const tx = row({ isEcho: true })
    expect(matchesFilter(rx, filter({ direction: "rx" }))).toBe(true)
    expect(matchesFilter(tx, filter({ direction: "rx" }))).toBe(false)
    expect(matchesFilter(tx, filter({ direction: "tx" }))).toBe(true)
    expect(matchesFilter(rx, filter({ direction: "tx" }))).toBe(false)
  })

  it("filters by DLC code range", () => {
    const fd = row({ canId: 0x123, dlc: 9, flags: GS_CAN_FLAG_FD, data: Array.from({ length: 12 }, () => 0) })
    expect(matchesFilter(fd, filter({ dlcMin: 9 }))).toBe(true)
    expect(matchesFilter(fd, filter({ dlcMax: 8 }))).toBe(false)
  })

  it("inverts the whole predicate when excluding", () => {
    expect(matchesFilter(row({ canId: 0x123 }), filter({ text: "123", exclude: true }))).toBe(false)
    expect(matchesFilter(row({ canId: 0x456 }), filter({ text: "123", exclude: true }))).toBe(true)
  })

  it("matches an extended ID by its numeric value", () => {
    expect(matchesFilter(row({ canId: CAN_EFF_FLAG | 0x1f334455 }), filter({ idMin: "1F334455" }))).toBe(true)
  })

  it("matches a remote frame's kind text", () => {
    expect(matchesFilter(row({ canId: CAN_RTR_FLAG | 0x123, dlc: 8 }), filter({ text: "RTR" }))).toBe(true)
  })
})

describe("matchesTrigger", () => {
  it("fires on anything with the default trigger", () => {
    expect(matchesTrigger(row(), DEFAULT_TRIGGER)).toBe(true)
  })

  it("matches an ID regardless of how it was typed", () => {
    expect(matchesTrigger(row({ canId: 0x7ff }), { ...DEFAULT_TRIGGER, idHex: "7FF" })).toBe(true)
    expect(matchesTrigger(row({ canId: 0x7ff }), { ...DEFAULT_TRIGGER, idHex: "0x7ff" })).toBe(true)
    expect(matchesTrigger(row({ canId: 0x7ff }), { ...DEFAULT_TRIGGER, idHex: "7ff " })).toBe(true)
    expect(matchesTrigger(row({ canId: 0x7ff }), { ...DEFAULT_TRIGGER, idHex: "800" })).toBe(false)
  })

  it("matches a payload prefix, not a substring", () => {
    const r = row({ data: [0xde, 0xad, 0xbe, 0xef] })
    expect(matchesTrigger(r, { ...DEFAULT_TRIGGER, dataHex: "DEAD" })).toBe(true)
    expect(matchesTrigger(r, { ...DEFAULT_TRIGGER, dataHex: "ADBE" })).toBe(false)
  })

  it("ignores separators in the data prefix", () => {
    expect(matchesTrigger(row({ data: [0xde, 0xad] }), { ...DEFAULT_TRIGGER, dataHex: "de ad" })).toBe(true)
    expect(matchesTrigger(row({ data: [0xde, 0xad] }), { ...DEFAULT_TRIGGER, dataHex: "0xDEAD" })).toBe(true)
  })

  it("filters by direction", () => {
    expect(matchesTrigger(row({ isEcho: true }), { ...DEFAULT_TRIGGER, direction: "rx" })).toBe(false)
    expect(matchesTrigger(row({ isEcho: true }), { ...DEFAULT_TRIGGER, direction: "tx" })).toBe(true)
  })

  it("requires every set condition at once", () => {
    const r = row({ canId: 0x123, data: [0xde, 0xad], isEcho: true })
    expect(matchesTrigger(r, { ...DEFAULT_TRIGGER, idHex: "123", dataHex: "DE", direction: "tx" })).toBe(true)
    expect(matchesTrigger(r, { ...DEFAULT_TRIGGER, idHex: "123", dataHex: "DE", direction: "rx" })).toBe(false)
  })
})
