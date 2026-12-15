/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * gs_host_frame bulk-stream framing — pure logic, no WebUSB, no DOM.
 *
 * A bulk IN transfer is a byte stream, not a message stream: a gs_host_frame
 * may straddle two transfers, and one transfer may carry many frames. The
 * Linux driver never has to reassemble because every URB is exactly
 * `hf_size_rx` long, so a frame can never be split; WebUSB hands us whatever
 * the endpoint had ready, so the split case is real and has to be handled.
 *
 * This module owns that reassembly so it can be tested without hardware. It is
 * deliberately copy-averse: whole frames are decoded in place out of the
 * caller's buffer, and only the payload (≤ 64 bytes) is copied out, because the
 * payload outlives the transfer.
 */

import {
  CAN_DLC_TO_LEN,
  GS_CAN_FLAG_FD,
  GS_HOST_FRAME_CLASSIC_SIZE,
  GS_HOST_FRAME_FD_SIZE,
  GS_HOST_FRAME_HEADER_SIZE,
} from "./protocol"

/** One decoded wire frame. */
export interface WireFrame {
  /** host cookie for a TX confirmation, ECHO_ID_RX for a received frame */
  echoId: number
  /** raw can_id including the SocketCAN EFF / RTR / ERR flag bits */
  canId: number
  /** DLC code as carried on the wire (0-15), not a byte count */
  dlc: number
  channel: number
  flags: number
  /** payload, already clipped to the DLC length */
  data: Uint8Array
  /** device µs counter, present only when HW timestamps were negotiated */
  timestampUs?: number
}

/** Little-endian u32 at `o`, independent of the view's byteOffset. */
function u32(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0
}

/**
 * On-wire size of a frame. Like the Linux driver, the frame's own FD flag
 * selects the layout — even on an FD channel, a classic frame keeps the
 * classic stride — and the negotiated timestamp setting appends 4 bytes.
 */
export function frameSizeFor(flags: number, hwTimestamp: boolean): number {
  const base = (flags & GS_CAN_FLAG_FD) !== 0 ? GS_HOST_FRAME_FD_SIZE : GS_HOST_FRAME_CLASSIC_SIZE
  return base + (hwTimestamp ? 4 : 0)
}

/** Payload byte count a DLC code stands for, per frame layout. */
export function payloadLength(dlc: number, fd: boolean): number {
  return fd ? CAN_DLC_TO_LEN[Math.min(dlc, 15)] : Math.min(dlc, 8)
}

/** Largest frame the current configuration can produce. */
export function maxFrameSize(hwTimestamp: boolean): number {
  return frameSizeFor(GS_CAN_FLAG_FD, hwTimestamp)
}

/**
 * Cheap structural check of a candidate frame header. The gs_usb wire format
 * has a few fields that random payload bytes almost never satisfy at once:
 * `reserved` is zero, `can_dlc` is a 0-15 code, two flag bits are reserved,
 * the channel index is small, and `echo_id` is either the RX sentinel
 * 0xffffffff or a host cookie in [0, 0x7fffffff] (the first send uses 0, so
 * zero alone cannot be rejected). An all-zero header is impossible for a
 * real frame:
 * that would be a TX echo of ID 0 with cookie 0, while an ID-0 RX frame
 * carries the 0xffffffff sentinel. These checks make a false positive
 * vanishingly rare, so a one-byte-at-a-time slide reliably finds the next
 * genuine header.
 *
 * This lets a fresh session whose first bytes are the *tail* of a frame from
 * the previous session recover instead of silently parsing payload bytes as
 * headers forever. It needs no firmware change: only invariants of the wire
 * format, which third-party adapters already follow.
 */
export function plausibleHeader(b: Uint8Array, off: number): boolean {
  if (b[off + 11] !== 0) return false // reserved byte
  if (b[off + 8] > 15) return false // DLC code, never the raw byte count
  if (b[off + 9] >= 16) return false // channel index within a sane bound
  if ((b[off + 10] & 0x60) !== 0) return false // flag bits 5-6 are reserved
  const echoId = u32(b, off)
  if (echoId !== 0xffffffff && echoId > 0x7fffffff) return false // RX sentinel or a host cookie
  return echoId !== 0 || u32(b, off + 4) !== 0 // an all-zero header is never real
}

/**
 * Reassembles the IN byte stream of one channel session into frames.
 *
 * Frames are decoded in place; only a straddling frame is buffered, and the
 * buffer is a single fixed allocation sized for the largest frame, so a
 * saturated bus allocates nothing per transfer. A rejected header triggers a
 * one-byte-at-a-time resync, both in the carry buffer and in fresh chunks.
 */
export class FrameReassembler {
  private readonly carry: Uint8Array
  private carryLen = 0
  /** Size of the straddling frame, 0 while even its header is incomplete. */
  private carrySize = 0

  constructor(private readonly hwTimestamp: boolean) {
    this.carry = new Uint8Array(maxFrameSize(hwTimestamp))
  }

  /** Drop a partially received frame (channel restart, read error). */
  reset(): void {
    this.carryLen = 0
    this.carrySize = 0
  }

  /** True while a frame is split across transfers. Exposed for tests. */
  get pending(): number {
    return this.carryLen
  }

  /**
   * Feed one completed transfer and emit every frame it completes, in order.
   * `sink` must not throw: an exception would desynchronise the stream.
   */
  push(chunk: Uint8Array, sink: (frame: WireFrame) => void): void {
    let off = 0
    while (off < chunk.length) {
      if (this.carryLen > 0) {
        // Finish the frame that started in an earlier transfer.
        const target = this.carrySize || GS_HOST_FRAME_HEADER_SIZE
        const take = Math.min(target - this.carryLen, chunk.length - off)
        this.carry.set(chunk.subarray(off, off + take), this.carryLen)
        this.carryLen += take
        off += take
        if (this.carrySize === 0 && this.carryLen >= GS_HOST_FRAME_HEADER_SIZE) {
          // Header just completed. Reject garbage (e.g. the tail of a frame
          // from a previous session) by sliding forward until it looks sane.
          while (this.carryLen >= GS_HOST_FRAME_HEADER_SIZE && !plausibleHeader(this.carry, 0)) {
            this.carry.copyWithin(0, 1, this.carryLen)
            this.carryLen--
          }
          if (this.carryLen < GS_HOST_FRAME_HEADER_SIZE) {
            // Not even a plausible header in the carry; wait for more bytes.
            if (off >= chunk.length) return
            continue
          }
          this.carrySize = frameSizeFor(this.carry[10], this.hwTimestamp)
        }
        if (this.carryLen < GS_HOST_FRAME_HEADER_SIZE ||
            (this.carrySize !== 0 && this.carryLen < this.carrySize)) continue
        sink(decode(this.carry, 0, this.hwTimestamp))
        this.carryLen = 0
        this.carrySize = 0
        continue
      }

      let remaining = chunk.length - off
      // Resync: skip bytes until a plausible header is found. A stream that
      // starts mid-frame (e.g. after a channel restart) cannot be trusted to
      // be frame-aligned, and parsing payload as a header would desync forever.
      while (remaining >= GS_HOST_FRAME_HEADER_SIZE && !plausibleHeader(chunk, off)) {
        off++
        remaining--
      }
      if (remaining < GS_HOST_FRAME_HEADER_SIZE) {
        this.carry.set(chunk.subarray(off), 0)
        this.carryLen = remaining
        this.carrySize = 0
        return
      }
      const size = frameSizeFor(chunk[off + 10], this.hwTimestamp)
      if (remaining < size) {
        this.carry.set(chunk.subarray(off), 0)
        this.carryLen = remaining
        this.carrySize = size
        return
      }
      sink(decode(chunk, off, this.hwTimestamp))
      off += size
    }
  }
}

/** Decode the frame starting at `off`. Only the payload is copied out. */
function decode(b: Uint8Array, off: number, hwTimestamp: boolean): WireFrame {
  const flags = b[off + 10]
  const fd = (flags & GS_CAN_FLAG_FD) !== 0
  const dlc = b[off + 8]
  const len = payloadLength(dlc, fd)
  const dataStart = off + GS_HOST_FRAME_HEADER_SIZE
  const frame: WireFrame = {
    echoId: u32(b, off),
    canId: u32(b, off + 4),
    dlc,
    channel: b[off + 9],
    flags,
    data: b.slice(dataStart, dataStart + len),
  }
  if (hwTimestamp) {
    frame.timestampUs = u32(b, off + (fd ? GS_HOST_FRAME_FD_SIZE : GS_HOST_FRAME_CLASSIC_SIZE))
  }
  return frame
}
