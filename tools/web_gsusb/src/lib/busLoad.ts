/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */
import type { ParsedFrame } from "@/gsusb/parse"

/**
 * Approximate on-wire bit budget for bus load. These are the assumptions behind
 * the "bus load" number, gathered in one place so they can be documented —
 * and regression-tested — instead of scattered as magic numbers in comments.
 * Stuffing is folded into the fixed allowances rather than simulated per bit.
 */
export const BIT_MODEL = {
  /** Classic fixed bits (SOF…IFS + a stuffing allowance) for an 11-bit ID. */
  classicOverheadBits: 47,
  /** A 29-bit ID adds SRR + IDE + the 18-bit extension. */
  extendedIdExtraBits: 20,
  /** One data byte costs 8 bits on the wire. */
  bitsPerDataByte: 8,
  /** Classic stuffing allowance added once when a frame carries data. */
  classicDataStuffingBits: 20,
  /** FD header bits for an 11-bit ID, up to BRS. */
  fdHeaderBits: 29,
  /** FD header adds the same 20 bits for an extended ID. */
  fdExtendedIdExtraBits: 20,
  /** FD payload + CRC fixed bits, plus a stuffing allowance on the data bytes. */
  fdPayloadFixedBits: 26,
  /** FD data-phase stuffing multiplier on the payload bits. */
  fdDataStuffingFactor: 1.15,
} as const

/**
 * Approximate on-wire duration of a frame in µs. Classic CAN runs every bit at
 * the arbitration rate. An FD frame runs its header (SOF…BRS) at the
 * arbitration rate and, with BRS set, the payload + CRC at the data rate;
 * without BRS the whole frame stays at the arbitration rate.
 */
export function frameTimeUs(p: ParsedFrame, arbBps: number, dataBps: number): number {
  if (arbBps <= 0) return 0
  const dataLen = p.isRtr || p.isError ? 0 : p.dataText.length / 2
  const m = BIT_MODEL
  if (!p.isFd) {
    // Counting both 11- and 29-bit IDs as 47 under-reported extended traffic.
    const overhead = m.classicOverheadBits
      + (p.isExtended ? m.extendedIdExtraBits : 0)
      + (dataLen > 0 ? m.classicDataStuffingBits : 0)
    return ((overhead + dataLen * m.bitsPerDataByte) / arbBps) * 1e6
  }
  const headerBits = m.fdHeaderBits + (p.isExtended ? m.fdExtendedIdExtraBits : 0)
  const payloadBits = m.fdPayloadFixedBits + dataLen * m.bitsPerDataByte * m.fdDataStuffingFactor
  if (!p.brs) return ((headerBits + payloadBits) / arbBps) * 1e6
  const dBps = dataBps > 0 ? dataBps : arbBps
  return (headerBits / arbBps) * 1e6 + (payloadBits / dBps) * 1e6
}
