/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from "vitest"

import type { FrameRow } from "@/hooks/useFrameStore"

import { exportBlf, exportFilename, exportText } from "./export"
import { describeFrame } from "./parse"
import {
  CAN_EFF_FLAG,
  CAN_ERR_BUSOFF,
  CAN_ERR_FLAG,
  CAN_RTR_FLAG,
  GS_CAN_FLAG_BRS,
  GS_CAN_FLAG_FD,
  GS_CAN_FLAG_TX_FAILED,
} from "./protocol"

const BASE = Date.UTC(2026, 0, 2, 3, 4, 5, 0)

function row(opts: {
  at: number
  canId?: number
  dlc?: number
  flags?: number
  data?: number[]
  isEcho?: boolean
  txFailed?: boolean
  channel?: number
  messageName?: string
}): FrameRow {
  const flags = opts.flags ?? 0
  const data = new Uint8Array(opts.data ?? [])
  const parsed = describeFrame(opts.canId ?? 0x123, opts.dlc ?? data.length, flags, data)
  return {
    seq: 0,
    wallTime: BASE + opts.at,
    channel: opts.channel ?? 0,
    isEcho: opts.isEcho ?? false,
    txFailed: opts.txFailed ?? parsed.txFailed,
    parsed,
    messageName: opts.messageName,
    decodedSignals: opts.messageName
      ? [{ name: "Speed", display: "12.5 km/h", unit: "km/h", physical: 12.5, raw: 125 }]
      : undefined,
  }
}

const RX = row({ at: 0, data: [0xde, 0xad] })
const TX = row({ at: 10, canId: 0x7ff, data: [1], isEcho: true })
const EXT = row({ at: 20, canId: CAN_EFF_FLAG | 0x1f334455, data: [0xff] })
const RTR = row({ at: 30, canId: CAN_RTR_FLAG | 0x123, dlc: 8 })
const FD = row({
  at: 40,
  canId: 0x321,
  dlc: 9,
  flags: GS_CAN_FLAG_FD | GS_CAN_FLAG_BRS,
  data: Array.from({ length: 12 }, (_, i) => i),
})
const ERR = row({ at: 50, canId: CAN_ERR_FLAG | CAN_ERR_BUSOFF, dlc: 8, data: [0, 0, 0, 0, 0, 0, 0, 0] })
const FAILED = row({
  at: 60,
  canId: 0x55,
  dlc: 1,
  data: [0xaa],
  isEcho: true,
  flags: GS_CAN_FLAG_TX_FAILED,
  txFailed: true,
})
const ALL = [RX, TX, EXT, RTR, FD, ERR, FAILED]

describe("exportFilename", () => {
  it("names a candump log .log and the others by extension", () => {
    expect(exportFilename("candump")).toMatch(/^capture-\d{4}-\d{2}-\d{2}T[\d-]+\.log$/)
    expect(exportFilename("csv")).toMatch(/\.csv$/)
    expect(exportFilename("asc")).toMatch(/\.asc$/)
    expect(exportFilename("blf")).toMatch(/\.blf$/)
  })

  it("marks a truncated capture in the filename", () => {
    expect(exportFilename("csv", "last5000")).toMatch(/-last5000\.csv$/)
  })
})

describe("candump export", () => {
  const text = exportText(ALL, "candump", BASE)

  it("writes the `candump -L` line form", () => {
    expect(text.split("\n")[0]).toBe("(0.000000) can0 123#DEAD")
  })

  it("uses absolute seconds from the first frame", () => {
    expect(text).toContain("(0.010000) can0 7FF#01")
  })

  it("labels the source channel", () => {
    expect(exportText([row({ at: 0, data: [1], channel: 2 })], "candump", BASE)).toContain("can2")
  })

  it("keeps the extended ID at full width", () => {
    expect(text).toContain("1F334455#FF")
  })

  it("writes remote frames as ID#R<dlc>", () => {
    expect(text).toContain("123#R8")
  })

  it("writes FD frames in cansend FD form", () => {
    expect(text).toContain("321##1000102030405060708090A0B")
  })

  it("keeps the canonical error-frame encoding", () => {
    expect(text).toContain("20000040#0000000000000000")
  })

  it("omits a failed TX echo — it never reached the bus", () => {
    expect(text).not.toContain("55#AA")
  })
})

describe("CSV export", () => {
  const text = exportText(ALL, "csv", BASE)
  const lines = text.split("\r\n")

  it("starts with a header row", () => {
    expect(lines[0]).toBe("Time,Channel,Direction,Result,Type,ID,DLC,Data,Frame Name,Signals")
  })

  it("tags direction and TX result", () => {
    expect(lines[1]).toContain(",can0,RX,,")
    expect(lines[2]).toContain(",can0,TX,sent,")
  })

  it("keeps a failed TX echo, tagged as failed", () => {
    expect(text).toContain(",TX,failed,")
  })

  it("spaces the payload bytes", () => {
    expect(lines[1]).toContain("DE AD")
  })

  it("quotes the DBC name and signals", () => {
    const withDbc = exportText([row({ at: 0, data: [1], messageName: "EngineStatus" })], "csv", BASE)
    expect(withDbc).toContain('"EngineStatus"')
    expect(withDbc).toContain('"Speed=12.5 km/h"')
  })

  it("escapes a double quote inside a field", () => {
    const withQuote = exportText([row({ at: 0, data: [1], messageName: 'say "hi"' })], "csv", BASE)
    expect(withQuote).toContain('"say ""hi"""')
  })
})

describe("ASC export", () => {
  const text = exportText(ALL, "asc", BASE)
  const lines = text.split("\n")

  it("writes a header python-can can parse", () => {
    expect(lines[0]).toMatch(/^date \w{3} \w{3} \d{2} /)
    expect(lines).toContain("base hex  timestamps absolute")
    expect(lines).toContain("internal events logged")
    expect(lines[lines.length - 1]).toBe("End TriggerBlock")
  })

  it("uses 1-based channels", () => {
    expect(exportText([row({ at: 0, data: [1], channel: 0 })], "asc", BASE)).toMatch(/^\s+0\.0+\s+1\s/m)
  })

  it("writes classic frames as Rx/Tx with an ID suffix for extended", () => {
    expect(text).toMatch(/1\s+123\s+Rx\s+d 2\s+DE AD/)
    expect(text).toMatch(/1\s+7FF\s+Tx\s+d 1\s+01/)
    expect(text).toContain("1F334455x")
  })

  it("writes a remote frame as `r <dlc>`", () => {
    expect(text).toMatch(/1\s+123\s+Rx\s+r 8/)
  })

  it("writes a CANFD record with the real byte length, not the DLC code", () => {
    const fd = lines.find((l) => l.includes("CANFD"))
    expect(fd).toBeDefined()
    // dlc field is hex 9, data_length field is decimal 12.
    expect(fd).toMatch(/CANFD\s+1\s+Rx\s+321\s+.*\s1 0 9 12 /)
  })

  it("writes an ErrorFrame line", () => {
    expect(text).toContain("1  ErrorFrame")
  })

  it("omits a failed TX echo", () => {
    expect(text).not.toContain("55 ")
  })
})

describe("BLF export", () => {
  const bytes = exportBlf(ALL, BASE)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  it("starts with the LOGG signature and a 144-byte header", () => {
    expect([...bytes.subarray(0, 4)]).toEqual([0x4c, 0x4f, 0x47, 0x47])
    expect(view.getUint32(4, true)).toBe(144)
  })

  it("records the real file size and object count", () => {
    expect(Number(view.getBigUint64(16, true))).toBe(bytes.length)
    // 6 objects: RX, TX, EXT, RTR, FD, ERR — the failed echo is not on the bus.
    expect(view.getUint32(32, true)).toBe(6)
  })

  it("wraps the objects in one uncompressed LOG_CONTAINER", () => {
    expect([...bytes.subarray(144, 148)]).toEqual([0x4c, 0x4f, 0x42, 0x4a])
    expect(view.getUint32(144 + 12, true)).toBe(10) // LOG_CONTAINER
    expect(view.getUint16(144 + 16, true)).toBe(0) // NO_COMPRESSION
    expect(view.getUint32(144 + 16 + 8, true)).toBe(bytes.length - 144 - 32)
  })

  it("writes one LOBJ per bus frame, in order", () => {
    let off = 144 + 32
    const types: number[] = []
    const sizes: number[] = []
    while (off < bytes.length) {
      expect([...bytes.subarray(off, off + 4)]).toEqual([0x4c, 0x4f, 0x42, 0x4a])
      const size = view.getUint32(off + 8, true)
      types.push(view.getUint32(off + 12, true))
      sizes.push(size)
      off += size
    }
    // CAN_MESSAGE(1) x3, CAN_ERROR_EXT(73), CAN_FD_MESSAGE(100) — RTR is still a CAN_MESSAGE.
    expect(types).toEqual([1, 1, 1, 1, 100, 73])
    expect(sizes).toEqual([48, 48, 48, 48, 116, 64])
  })

  it("stores the timestamp in nanoseconds from the first frame", () => {
    const first = new DataView(bytes.buffer, bytes.byteOffset + 144 + 32, 32)
    expect(first.getBigUint64(24, true)).toBe(0n)
    const second = new DataView(bytes.buffer, bytes.byteOffset + 144 + 32 + 48, 32)
    expect(second.getBigUint64(24, true)).toBe(10_000_000n)
  })

  it("sets the direction flag on a TX object", () => {
    const tx = new DataView(bytes.buffer, bytes.byteOffset + 144 + 32 + 48 + 32, 16)
    expect(tx.getUint8(2) & 0x1).toBe(1)
  })

  it("writes an empty but valid file for an empty capture", () => {
    const empty = exportBlf([], BASE)
    expect(new DataView(empty.buffer).getUint32(32, true)).toBe(0)
    expect(empty.length).toBe(144 + 32)
  })
})
