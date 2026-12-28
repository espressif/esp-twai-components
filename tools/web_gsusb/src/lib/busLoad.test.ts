/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from "vitest"

import { describeFrame } from "@/gsusb/parse"
import { CAN_EFF_FLAG, CAN_RTR_FLAG, GS_CAN_FLAG_BRS, GS_CAN_FLAG_FD } from "@/gsusb/protocol"

import { BIT_MODEL, frameTimeUs } from "./busLoad"

/** Build a parsed frame the same way the driver does, so the tests exercise
 *  the real flag/data interpretation rather than a hand-made mock object. */
function frame(
  opts: {
    ext?: boolean
    rtr?: boolean
    fd?: boolean
    brs?: boolean
    bytes?: number
  } = {},
) {
  const bytes = new Uint8Array(opts.bytes ?? 0).fill(0xa5)
  const flags = (opts.fd ? GS_CAN_FLAG_FD : 0) | (opts.brs ? GS_CAN_FLAG_BRS : 0)
  const canId = 0x123 | (opts.ext ? CAN_EFF_FLAG : 0) | (opts.rtr ? CAN_RTR_FLAG : 0)
  return describeFrame(canId, bytes.length, flags, bytes)
}

const ARB = 500_000
const DATA = 2_000_000
const us = (bits: number, bps: number) => (bits / bps) * 1e6

describe("frameTimeUs — classic CAN", () => {
  it("returns 0 for a nonsense arbitration rate", () => {
    expect(frameTimeUs(frame(), 0, DATA)).toBe(0)
  })

  it("counts the 11-bit overhead plus one byte of data", () => {
    const m = BIT_MODEL
    const expected = us(m.classicOverheadBits + m.classicDataStuffingBits + m.bitsPerDataByte, ARB)
    expect(frameTimeUs(frame({ bytes: 1 }), ARB, DATA)).toBeCloseTo(expected, 6)
  })

  it("a data-less frame skips the data stuffing allowance", () => {
    const m = BIT_MODEL
    // A zero-length data frame: 47 bits, no +20 data allowance.
    expect(frameTimeUs(frame(), ARB, DATA)).toBeCloseTo(us(m.classicOverheadBits, ARB), 6)
  })

  it("a 29-bit ID costs 20 more bits than an 11-bit one", () => {
    const std = frameTimeUs(frame({ bytes: 8 }), ARB, DATA)
    const ext = frameTimeUs(frame({ ext: true, bytes: 8 }), ARB, DATA)
    expect(ext - std).toBeCloseTo(us(BIT_MODEL.extendedIdExtraBits, ARB), 6)
  })

  it("an RTR frame carries no data bits even when it asks for a long DLC", () => {
    // describeFrame clears dataText for RTR; the model must not charge for it.
    const rtr = frame({ rtr: true, bytes: 8 })
    expect(frameTimeUs(rtr, ARB, DATA)).toBeCloseTo(us(BIT_MODEL.classicOverheadBits, ARB), 6)
  })

  it("scales inversely with the arbitration bitrate", () => {
    const fast = frameTimeUs(frame({ bytes: 8 }), 1_000_000, DATA)
    const slow = frameTimeUs(frame({ bytes: 8 }), ARB, DATA)
    expect(fast).toBeCloseTo(slow / 2, 6)
  })
})

describe("frameTimeUs — CAN FD", () => {
  it("without BRS, everything runs at the arbitration rate", () => {
    const m = BIT_MODEL
    const bits = m.fdHeaderBits + m.fdPayloadFixedBits + 8 * m.bitsPerDataByte * m.fdDataStuffingFactor
    expect(frameTimeUs(frame({ fd: true, bytes: 8 }), ARB, DATA)).toBeCloseTo(us(bits, ARB), 6)
  })

  it("with BRS, the payload runs at the data rate and the header at arbitration", () => {
    const m = BIT_MODEL
    const header = us(m.fdHeaderBits, ARB)
    const payload = us(m.fdPayloadFixedBits + 8 * m.bitsPerDataByte * m.fdDataStuffingFactor, DATA)
    expect(frameTimeUs(frame({ fd: true, brs: true, bytes: 8 }), ARB, DATA)).toBeCloseTo(header + payload, 6)
  })

  it("an FD frame with no usable data-rate falls back to the arbitration rate", () => {
    const f = frame({ fd: true, brs: true, bytes: 8 })
    expect(frameTimeUs(f, ARB, 0)).toBeCloseTo(frameTimeUs(f, ARB, ARB), 6)
  })

  it("an extended FD header costs the same 20 extra arbitration bits", () => {
    const std = frameTimeUs(frame({ fd: true, brs: true, bytes: 4 }), ARB, DATA)
    const ext = frameTimeUs(frame({ fd: true, brs: true, ext: true, bytes: 4 }), ARB, DATA)
    expect(ext - std).toBeCloseTo(us(BIT_MODEL.fdExtendedIdExtraBits, ARB), 6)
  })
})
