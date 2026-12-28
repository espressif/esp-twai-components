/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * CAN bit-timing calculation — a direct port of the Linux kernel's
 * `can_calc_bittiming()` (drivers/net/can/dev/calc_bittiming.c).
 *
 * Porting the algorithm rather than re-deriving one matters here: this page
 * claims to speak the same protocol as the in-tree `gs_usb` driver, and a
 * different-but-plausible search can land on different quanta for an unusual
 * clock. Same clock, same bitrate, same result — including the sample point,
 * which the kernel picks per bitrate band (87.5% up to 500 kbit/s, 80% above,
 * 75% above 800 kbit/s).
 */

export interface BittimingConst {
  tseg1Min: number
  tseg1Max: number
  tseg2Min: number
  tseg2Max: number
  sjwMax: number
  brpMin: number
  brpMax: number
  brpInc: number
}

export interface Bittiming {
  propSeg: number
  phaseSeg1: number
  phaseSeg2: number
  sjw: number
  brp: number
  /** actual bitrate the timing produces */
  bitrate: number
  /** actual sample point in percent */
  samplePoint: number
}

/** CAN_SYNC_SEG — always one time quantum. */
const SYNC_SEG = 1
/** CAN_CALC_MAX_ERROR — refuse a timing off by more than 5%. */
const MAX_ERROR_PERCENT = 500

/** CiA recommended sample point for NRZ encoding. */
function samplePointNrz(bitrate: number): number {
  if (bitrate > 800_000) return 750
  if (bitrate > 500_000) return 800
  return 875
}

/**
 * Pick tseg1/tseg2 for a given total `tseg`, closest to the reference sample
 * point without overshooting it. Mirrors can_update_sample_point().
 */
function updateSamplePoint(
  btc: BittimingConst,
  reference: number,
  tseg: number,
): { tseg1: number; tseg2: number; samplePoint: number; error: number } {
  let bestSamplePoint = 0
  let bestError = Number.MAX_SAFE_INTEGER
  let bestTseg1 = 0
  let bestTseg2 = 0
  const tsegAll = tseg + SYNC_SEG

  for (let i = 0; i <= 1; i++) {
    let tseg2 = tseg + SYNC_SEG - Math.floor((reference * tsegAll) / 1000) - i
    tseg2 = Math.min(Math.max(tseg2, btc.tseg2Min), btc.tseg2Max)
    let tseg1 = tseg - tseg2
    if (tseg1 > btc.tseg1Max) {
      tseg1 = btc.tseg1Max
      tseg2 = tseg - tseg1
    }
    const samplePoint = Math.floor((1000 * (tsegAll - tseg2)) / tsegAll)
    const error = Math.abs(reference - samplePoint)
    if (samplePoint <= reference && error < bestError) {
      bestSamplePoint = samplePoint
      bestError = error
      bestTseg1 = tseg1
      bestTseg2 = tseg2
    }
  }
  return { tseg1: bestTseg1, tseg2: bestTseg2, samplePoint: bestSamplePoint, error: bestError }
}

/**
 * Compute bit timing for `bitrate` from `clockHz` within the adapter's limits.
 * Throws when the clock cannot get within 5% of the requested bitrate, exactly
 * like the kernel refusing the netlink request.
 */
export function calcBittiming(clockHz: number, bitrate: number, btc: BittimingConst): Bittiming {
  if (bitrate <= 0) throw new Error("Bitrate must be positive")
  const reference = samplePointNrz(bitrate)
  let bestBitrateError = Number.MAX_SAFE_INTEGER
  let bestSamplePointError = Number.MAX_SAFE_INTEGER
  let bestTseg = 0
  let bestBrp = 0

  // tseg even = round down, odd = round up.
  for (let tseg = (btc.tseg1Max + btc.tseg2Max) * 2 + 1; tseg >= (btc.tseg1Min + btc.tseg2Min) * 2; tseg--) {
    const tsegAll = SYNC_SEG + Math.floor(tseg / 2)
    let brp = Math.floor(clockHz / (tsegAll * bitrate)) + (tseg % 2)
    brp = Math.floor(brp / btc.brpInc) * btc.brpInc
    if (brp < btc.brpMin || brp > btc.brpMax) continue

    const actual = Math.floor(clockHz / (brp * tsegAll))
    const bitrateError = Math.abs(bitrate - actual)
    if (bitrateError > bestBitrateError) continue
    if (bitrateError < bestBitrateError) bestSamplePointError = Number.MAX_SAFE_INTEGER

    const candidate = updateSamplePoint(btc, reference, Math.floor(tseg / 2))
    if (candidate.error >= bestSamplePointError) continue

    bestSamplePointError = candidate.error
    bestBitrateError = bitrateError
    bestTseg = Math.floor(tseg / 2)
    bestBrp = brp
    if (bitrateError === 0 && candidate.error === 0) break
  }

  if (bestTseg === 0) {
    throw new Error(`Cannot compute bit timing for ${bitrate} bit/s (CAN clock ${clockHz} Hz)`)
  }

  // Error in one-hundredth of a percent, at least 0.01%.
  const errorHundredths = Math.max(1, Math.floor((bestBitrateError * 10000) / bitrate))
  if (errorHundredths > MAX_ERROR_PERCENT) {
    throw new Error(
      `Bitrate error ${(errorHundredths / 100).toFixed(2)}% is too high for ${bitrate} bit/s (CAN clock ${clockHz} Hz)`,
    )
  }

  const final = updateSamplePoint(btc, reference, bestTseg)
  const tseg1 = final.tseg1
  const propSeg = Math.floor(tseg1 / 2)
  const phaseSeg1 = tseg1 - propSeg
  const phaseSeg2 = final.tseg2
  // can_sjw_set_default(): phase_seg2 / 2, clamped to [1, min(phase_seg1, sjw_max)].
  const sjw = Math.max(1, Math.min(phaseSeg1, Math.floor(phaseSeg2 / 2), btc.sjwMax))

  return {
    propSeg,
    phaseSeg1,
    phaseSeg2,
    sjw,
    brp: bestBrp,
    bitrate: Math.floor(clockHz / (bestBrp * (SYNC_SEG + propSeg + phaseSeg1 + phaseSeg2))),
    samplePoint: final.samplePoint / 10,
  }
}

/** Decode a `gs_device_bt_const` u32 run into typed limits. */
export function bittimingConstFrom(words: Uint32Array | number[]): BittimingConst {
  const [tseg1Min, tseg1Max, tseg2Min, tseg2Max, sjwMax, brpMin, brpMax, brpInc] = words
  return {
    tseg1Min,
    tseg1Max,
    tseg2Min,
    tseg2Max,
    sjwMax,
    brpMin,
    brpMax,
    brpInc: Math.max(1, brpInc),
  }
}
