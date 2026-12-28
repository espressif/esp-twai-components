/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from "vitest"

import { bittimingConstFrom, calcBittiming, type BittimingConst } from "./bittiming"

const bxCan: BittimingConst = {
  tseg1Min: 1,
  tseg1Max: 16,
  tseg2Min: 1,
  tseg2Max: 8,
  sjwMax: 4,
  brpMin: 1,
  brpMax: 1024,
  brpInc: 1,
}
const twai: BittimingConst = { ...bxCan, brpMax: 256 }
/** candleLight's FD data-phase limits — far wider than a bxCAN's. */
const candleFd: BittimingConst = {
  tseg1Min: 1,
  tseg1Max: 255,
  tseg2Min: 1,
  tseg2Max: 128,
  sjwMax: 128,
  brpMin: 1,
  brpMax: 1024,
  brpInc: 1,
}

/**
 * Expected values computed by an independent reference implementation of
 * can_calc_bittiming(). They are the kernel's answer, not this module's — so
 * they pin the port rather than restate it.
 */
const KERNEL_CASES: Array<[string, number, number, BittimingConst, number, number, number, number, number, number]> = [
  // label, clock, bitrate, consts, propSeg, phaseSeg1, phaseSeg2, sjw, brp, samplePoint
  ["bxCAN 8 MHz", 8_000_000, 125_000, bxCan, 6, 7, 2, 1, 4, 87.5],
  ["bxCAN 8 MHz", 8_000_000, 250_000, bxCan, 6, 7, 2, 1, 2, 87.5],
  ["bxCAN 8 MHz", 8_000_000, 500_000, bxCan, 6, 7, 2, 1, 1, 87.5],
  ["bxCAN 8 MHz", 8_000_000, 800_000, bxCan, 3, 4, 2, 1, 1, 80],
  ["bxCAN 8 MHz", 8_000_000, 1_000_000, bxCan, 2, 3, 2, 1, 1, 75],
  ["bxCAN 48 MHz", 48_000_000, 500_000, bxCan, 6, 7, 2, 1, 6, 87.5],
  ["bxCAN 48 MHz", 48_000_000, 800_000, bxCan, 7, 8, 4, 2, 3, 80],
  ["bxCAN 48 MHz", 48_000_000, 1_000_000, bxCan, 5, 6, 4, 2, 3, 75],
  ["bxCAN 48 MHz", 48_000_000, 2_000_000, bxCan, 4, 4, 3, 1, 2, 75],
  ["bxCAN 48 MHz", 48_000_000, 8_000_000, bxCan, 1, 2, 2, 1, 1, 66.6],
  ["TWAI 80 MHz", 80_000_000, 125_000, twai, 6, 7, 2, 1, 40, 87.5],
  ["TWAI 80 MHz", 80_000_000, 500_000, twai, 6, 7, 2, 1, 10, 87.5],
  ["TWAI 80 MHz", 80_000_000, 1_000_000, twai, 7, 7, 5, 2, 4, 75],
  ["TWAI 80 MHz", 80_000_000, 2_000_000, twai, 7, 7, 5, 2, 2, 75],
  ["TWAI 80 MHz", 80_000_000, 5_000_000, twai, 5, 6, 4, 2, 1, 75],
  ["TWAI 80 MHz", 80_000_000, 8_000_000, twai, 3, 3, 3, 1, 1, 70],
  ["candleLight FD", 48_000_000, 500_000, candleFd, 41, 42, 12, 6, 1, 87.5],
  ["candleLight FD", 48_000_000, 2_000_000, candleFd, 8, 9, 6, 3, 1, 75],
  ["candleLight FD", 48_000_000, 5_000_000, candleFd, 3, 3, 3, 1, 1, 70],
]

describe("calcBittiming", () => {
  it.each(KERNEL_CASES)(
    "%s @ %i bit/s matches can_calc_bittiming()",
    (_label, clock, bitrate, consts, propSeg, phaseSeg1, phaseSeg2, sjw, brp, samplePoint) => {
      const bt = calcBittiming(clock, bitrate, consts)
      expect(bt).toMatchObject({ propSeg, phaseSeg1, phaseSeg2, sjw, brp })
      expect(bt.samplePoint).toBeCloseTo(samplePoint, 1)
    },
  )

  it("uses the kernel's per-band sample point, not a fixed 87.5%", () => {
    // Above 500 kbit/s the kernel aims at 80 %, above 800 kbit/s at 75 %. A
    // "closest to 87.5" search would return a different tseg split here.
    expect(calcBittiming(48_000_000, 500_000, bxCan).samplePoint).toBeCloseTo(87.5, 1)
    expect(calcBittiming(48_000_000, 800_000, bxCan).samplePoint).toBeCloseTo(80, 1)
    expect(calcBittiming(48_000_000, 1_000_000, bxCan).samplePoint).toBeCloseTo(75, 1)
  })

  it("hits the requested bitrate exactly for the standard rates", () => {
    for (const rate of [125_000, 250_000, 500_000, 800_000, 1_000_000]) {
      expect(calcBittiming(48_000_000, rate, bxCan).bitrate).toBe(rate)
    }
  })

  it("stays inside the adapter's limits", () => {
    for (const rate of [125_000, 250_000, 500_000, 1_000_000, 4_000_000]) {
      const bt = calcBittiming(80_000_000, rate, twai)
      expect(bt.propSeg + bt.phaseSeg1).toBeGreaterThanOrEqual(twai.tseg1Min)
      expect(bt.propSeg + bt.phaseSeg1).toBeLessThanOrEqual(twai.tseg1Max)
      expect(bt.phaseSeg2).toBeGreaterThanOrEqual(twai.tseg2Min)
      expect(bt.phaseSeg2).toBeLessThanOrEqual(twai.tseg2Max)
      expect(bt.brp).toBeGreaterThanOrEqual(twai.brpMin)
      expect(bt.brp).toBeLessThanOrEqual(twai.brpMax)
      expect(bt.sjw).toBeLessThanOrEqual(twai.sjwMax)
      expect(bt.sjw).toBeLessThanOrEqual(bt.phaseSeg1)
      expect(bt.sjw).toBeLessThanOrEqual(bt.phaseSeg2)
    }
  })

  it("respects a brp_inc above 1", () => {
    const stepped: BittimingConst = { ...bxCan, brpInc: 4 }
    for (const rate of [125_000, 250_000, 500_000, 1_000_000]) {
      expect(calcBittiming(48_000_000, rate, stepped).brp % 4).toBe(0)
    }
  })

  it("refuses a bitrate the clock cannot reach within 5%", () => {
    // 8 MHz cannot do 5 Mbit/s: the best it manages is 2.67 Mbit/s.
    expect(() => calcBittiming(8_000_000, 5_000_000, bxCan)).toThrow(/too high/)
  })

  it("refuses a bitrate no prescaler can produce at all", () => {
    expect(() => calcBittiming(8_000_000, 3_000_000_000, bxCan)).toThrow(/too high/)
  })

  it("refuses a bitrate too slow for the prescaler range", () => {
    // 10 kbit/s at 80 MHz needs ~31 quanta per bit; a bxCAN-style controller
    // tops out at 1 + 16 + 8. The kernel would divide by a zero prescaler here.
    expect(() => calcBittiming(80_000_000, 10_000, twai)).toThrow(/Cannot compute/)
  })

  it("refuses a non-positive bitrate", () => {
    expect(() => calcBittiming(48_000_000, 0, bxCan)).toThrow(/must be positive/)
    expect(() => calcBittiming(48_000_000, -500_000, bxCan)).toThrow(/must be positive/)
  })
})

describe("bittimingConstFrom", () => {
  it("decodes a gs_device_bt_const u32 run in wire order", () => {
    expect(bittimingConstFrom([1, 16, 1, 8, 4, 1, 1024, 1])).toEqual(bxCan)
  })

  it("treats a zero brp_inc as 1 so the search cannot loop forever", () => {
    expect(bittimingConstFrom([1, 16, 1, 8, 4, 1, 1024, 0]).brpInc).toBe(1)
  })
})
