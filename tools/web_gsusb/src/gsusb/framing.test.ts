/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from "vitest"

import { FrameReassembler, frameSizeFor, maxFrameSize, payloadLength, plausibleHeader, type WireFrame } from "./framing"
import {
  GS_CAN_FLAG_BRS,
  GS_CAN_FLAG_FD,
  GS_HOST_FRAME_CLASSIC_SIZE,
  GS_HOST_FRAME_FD_SIZE,
  GS_HOST_FRAME_FD_TS_SIZE,
  GS_HOST_FRAME_HEADER_SIZE,
} from "./protocol"

/** Build a wire frame; `len` pads the payload field out to its fixed size. */
function encode(
  opts: {
    echoId?: number
    canId?: number
    dlc?: number
    channel?: number
    flags?: number
    data?: number[]
    ts?: number
  } = {},
): Uint8Array {
  const flags = opts.flags ?? 0
  const fd = (flags & GS_CAN_FLAG_FD) !== 0
  const size = frameSizeFor(flags, opts.ts !== undefined)
  const b = new Uint8Array(size)
  const view = new DataView(b.buffer)
  view.setUint32(0, opts.echoId ?? 0xffffffff, true)
  view.setUint32(4, opts.canId ?? 0x123, true)
  b[8] = opts.dlc ?? 0
  b[9] = opts.channel ?? 0
  b[10] = flags
  b.set(opts.data ?? [], GS_HOST_FRAME_HEADER_SIZE)
  if (opts.ts !== undefined) view.setUint32(fd ? GS_HOST_FRAME_FD_SIZE : GS_HOST_FRAME_CLASSIC_SIZE, opts.ts, true)
  return b
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}

function collect(hwTs = false) {
  const framer = new FrameReassembler(hwTs)
  const frames: WireFrame[] = []
  return { framer, frames, feed: (b: Uint8Array) => framer.push(b, (f) => frames.push(f)) }
}

describe("frameSizeFor", () => {
  it("picks the layout from the frame's own FD flag, not the channel mode", () => {
    expect(frameSizeFor(0, false)).toBe(GS_HOST_FRAME_CLASSIC_SIZE)
    expect(frameSizeFor(GS_CAN_FLAG_FD, false)).toBe(GS_HOST_FRAME_FD_SIZE)
    expect(frameSizeFor(0, true)).toBe(GS_HOST_FRAME_CLASSIC_SIZE + 4)
    expect(frameSizeFor(GS_CAN_FLAG_FD, true)).toBe(GS_HOST_FRAME_FD_TS_SIZE)
  })

  it("never reports a size smaller than the header", () => {
    expect(maxFrameSize(false)).toBe(GS_HOST_FRAME_FD_SIZE)
    expect(maxFrameSize(true)).toBe(GS_HOST_FRAME_FD_TS_SIZE)
    expect(maxFrameSize(false)).toBeGreaterThan(GS_HOST_FRAME_HEADER_SIZE)
  })
})

describe("payloadLength", () => {
  it("maps DLC codes to byte counts", () => {
    expect(payloadLength(8, false)).toBe(8)
    expect(payloadLength(9, true)).toBe(12)
    expect(payloadLength(15, true)).toBe(64)
  })

  it("caps a classic frame at 8 bytes even for a DLC above 8", () => {
    expect(payloadLength(15, false)).toBe(8)
  })

  it("clamps an out-of-range DLC instead of reading past the table", () => {
    expect(payloadLength(200, true)).toBe(64)
  })
})

describe("plausibleHeader", () => {
  it("accepts a well-formed header regardless of a valid echo_id value", () => {
    expect(plausibleHeader(encode({ echoId: 0xffffffff }), 0)).toBe(true)
    expect(plausibleHeader(encode({ echoId: 0 }), 0)).toBe(true)
    expect(plausibleHeader(encode({ echoId: 0x7fffffff }), 0)).toBe(true)
  })

  it("rejects an echo_id beyond the host cookie range", () => {
    expect(plausibleHeader(encode({ echoId: 0x80000000 }), 0)).toBe(false)
  })

  it("rejects out-of-range DLC, channel and reserved bits", () => {
    expect(plausibleHeader(encode({ dlc: 16 }), 0)).toBe(false)
    expect(plausibleHeader(encode({ channel: 16 }), 0)).toBe(false)
    expect(plausibleHeader(encode({ flags: 0x20 }), 0)).toBe(false)
    expect(plausibleHeader(encode({ flags: 0x40 }), 0)).toBe(false)
  })

  it("rejects a non-zero reserved byte", () => {
    const b = encode()
    b[11] = 0xff
    expect(plausibleHeader(b, 0)).toBe(false)
  })
})

describe("FrameReassembler resync", () => {
  it("skips leading garbage and locks onto the next real header", () => {
    const { frames, feed } = collect()
    const fresh = encode({ canId: 0x321, dlc: 2, data: [0xaa, 0xbb] })
    // A stale frame's tail (echo_id 0) cannot be a header; the fresh frame
    // starts at offset 7 and must still be decoded.
    feed(concat(new Uint8Array([0, 0, 0, 0, 0, 0, 0]), fresh))
    expect(frames.map((f) => f.canId)).toEqual([0x321])
    expect(frames[0].data).toEqual(new Uint8Array([0xaa, 0xbb]))
  })

  it("slides a bogus header out of the carry buffer", () => {
    const { frames, feed, framer } = collect()
    const fresh = encode({ canId: 0x456, dlc: 1, data: [0x5a] })
    feed(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0]))
    expect(framer.pending).toBe(8)
    feed(fresh)
    expect(frames.map((f) => f.canId)).toEqual([0x456])
    expect(frames[0].data).toEqual(new Uint8Array([0x5a]))
  })

  it("keeps resyncing across a transfer that ends mid-garbage", () => {
    const { frames, feed, framer } = collect()
    const fresh = encode({ canId: 0x789, dlc: 1, data: [0x11] })
    feed(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0]))
    // Fills the header but it still looks bogus; slide once, then the chunk
    // ends with the tail preserved for the next transfer.
    feed(new Uint8Array([0, 0, 0, 0]))
    expect(frames).toHaveLength(0)
    expect(framer.pending).toBe(11)
    feed(fresh)
    expect(frames.map((f) => f.canId)).toEqual([0x789])
  })

  it("recovers when a transfer starts with a stale frame's payload tail", () => {
    const { frames, feed } = collect()
    const stale = encode({ canId: 0x999, dlc: 8, data: [1, 2, 3, 4, 5, 6, 7, 8] })
    const fresh = encode({ canId: 0x123, dlc: 4, data: [9, 10, 11, 12] })
    feed(stale.subarray(16)) // four payload bytes, split mid-frame
    feed(fresh)
    expect(frames.map((f) => f.canId)).toEqual([0x123])
    expect(frames[0].data).toEqual(new Uint8Array([9, 10, 11, 12]))
  })
})

describe("FrameReassembler", () => {
  it("decodes several frames from one transfer", () => {
    const { frames, feed } = collect()
    feed(concat(encode({ canId: 0x111 }), encode({ canId: 0x222 }), encode({ canId: 0x333 })))
    expect(frames.map((f) => f.canId)).toEqual([0x111, 0x222, 0x333])
  })

  it("reassembles a frame split across two transfers", () => {
    const { frames, feed, framer } = collect()
    const whole = encode({ canId: 0x123, dlc: 4, data: [1, 2, 3, 4] })
    feed(whole.subarray(0, 7))
    expect(frames).toHaveLength(0)
    expect(framer.pending).toBe(7)
    feed(whole.subarray(7))
    expect(frames).toHaveLength(1)
    expect(frames[0].data).toEqual(new Uint8Array([1, 2, 3, 4]))
  })

  it("reassembles a frame split at every possible byte boundary", () => {
    for (let cut = 1; cut < GS_HOST_FRAME_FD_SIZE; cut++) {
      const { frames, feed } = collect()
      const whole = encode({ canId: 0x7ff, dlc: 8, data: [9, 8, 7, 6, 5, 4, 3, 2], flags: GS_CAN_FLAG_FD })
      feed(whole.subarray(0, cut))
      feed(whole.subarray(cut))
      expect(frames, `cut at ${cut}`).toHaveLength(1)
      expect(frames[0].canId).toBe(0x7ff)
      expect(frames[0].flags & GS_CAN_FLAG_FD).toBeTruthy()
    }
  })

  it("handles a frame delivered one byte at a time", () => {
    const { frames, feed } = collect(true)
    const whole = encode({ canId: 0x1f334455, dlc: 2, data: [0xaa, 0xbb], ts: 123456 })
    for (const byte of whole) feed(new Uint8Array([byte]))
    expect(frames).toHaveLength(1)
    expect(frames[0].timestampUs).toBe(123456)
    expect(frames[0].data).toEqual(new Uint8Array([0xaa, 0xbb]))
  })

  it("keeps the stream aligned when classic and FD frames are interleaved", () => {
    // A frame split in the middle of an FD frame must not be re-sliced with the
    // classic stride: the FD flag travels with the bytes that were buffered.
    const { frames, feed } = collect()
    const a = encode({ canId: 1 })
    const b = encode({ canId: 2, flags: GS_CAN_FLAG_FD | GS_CAN_FLAG_BRS, dlc: 15 })
    const c = encode({ canId: 3 })
    const stream = concat(a, b, c)
    feed(stream.subarray(0, a.length + 5))
    feed(stream.subarray(a.length + 5))
    expect(frames.map((f) => f.canId)).toEqual([1, 2, 3])
  })

  it("carries the timestamp only when the session negotiated one", () => {
    const withTs = collect(true)
    withTs.feed(encode({ ts: 42 }))
    expect(withTs.frames[0].timestampUs).toBe(42)

    const without = collect(false)
    without.feed(encode())
    expect(without.frames[0].timestampUs).toBeUndefined()
  })

  it("reads a timestamp from the classic offset on a classic frame", () => {
    const { frames, feed } = collect(true)
    feed(encode({ canId: 0x100, ts: 7 }))
    expect(frames[0].timestampUs).toBe(7)
  })

  it("clips the payload to the DLC length, ignoring trailing padding", () => {
    const { frames, feed } = collect()
    feed(encode({ dlc: 3, data: [1, 2, 3, 4, 5, 6, 7, 8] }))
    expect(frames[0].data).toEqual(new Uint8Array([1, 2, 3]))
  })

  it("decodes a 64-byte FD payload from DLC 15", () => {
    const { frames, feed } = collect()
    const payload = Array.from({ length: 64 }, (_, i) => i)
    feed(encode({ flags: GS_CAN_FLAG_FD, dlc: 15, data: payload }))
    expect(frames[0].data).toEqual(new Uint8Array(payload))
  })

  it("reads unsigned 32-bit fields above the signed range", () => {
    const { frames, feed } = collect()
    feed(encode({ echoId: 0xffffffff, canId: 0x9abcdef0 }))
    expect(frames[0].echoId).toBe(0xffffffff)
    expect(frames[0].canId).toBe(0x9abcdef0)
  })

  it("ignores a trailing partial frame instead of consuming it", () => {
    const { frames, feed, framer } = collect()
    const good = encode({ canId: 5 })
    feed(concat(good, encode({ canId: 6 }).subarray(0, 3)))
    expect(frames.map((f) => f.canId)).toEqual([5])
    expect(framer.pending).toBe(3)
  })

  it("drops the buffered partial frame on reset()", () => {
    const { frames, feed, framer } = collect()
    feed(encode({ canId: 5 }).subarray(0, 10))
    framer.reset()
    expect(framer.pending).toBe(0)
    feed(encode({ canId: 6 }))
    expect(frames.map((f) => f.canId)).toEqual([6])
  })

  it("survives an empty transfer", () => {
    const { frames, feed, framer } = collect()
    feed(new Uint8Array(0))
    expect(frames).toHaveLength(0)
    expect(framer.pending).toBe(0)
  })

  it("reassembles a stream fed with irregular chunk sizes", () => {
    const expected: number[] = []
    const parts: Uint8Array[] = []
    for (let i = 0; i < 200; i++) {
      const fd = i % 3 === 0
      parts.push(encode({ canId: i, flags: fd ? GS_CAN_FLAG_FD : 0, dlc: i % 16 }))
      expected.push(i)
    }
    const stream = concat(...parts)
    const { frames, feed } = collect()
    let off = 0
    let size = 1
    while (off < stream.length) {
      const take = Math.min(size, stream.length - off)
      feed(stream.subarray(off, off + take))
      off += take
      size = (size * 7) % 97 || 1
    }
    expect(frames.map((f) => f.canId)).toEqual(expected)
  })

  it("does not alias the caller's buffer", () => {
    const { frames, feed } = collect()
    const chunk = encode({ dlc: 1, data: [0x5a] })
    feed(chunk)
    chunk[GS_HOST_FRAME_HEADER_SIZE] = 0xff
    expect(frames[0].data[0]).toBe(0x5a)
  })
})
