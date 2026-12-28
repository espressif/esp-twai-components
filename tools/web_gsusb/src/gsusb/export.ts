/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { frameToCanutils } from "@/gsusb/parse"
/**
 * Capture exporters: candump (canutils), CSV, Vector ASC and Vector BLF.
 *
 * Text formats are pure string builders. BLF emits a single uncompressed log
 * container (Vector / python-can `NO_COMPRESSION` method 0), so no zlib is
 * needed and any BLF reader can open it. Layouts cross-checked against
 * python-can `can/io/asc.py` and `can/io/blf.py`.
 */
import type { FrameRow } from "@/hooks/useFrameStore"
import { formatTimestamp } from "@/lib/utils"

export type ExportFormat = "candump" | "csv" | "asc" | "blf"

function pad(n: number, w: number): string {
  return n.toString().padStart(w, "0")
}

function isoStamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)
}

/**
 * `tail` marks a file that is known to be incomplete — a capture whose list
 * window dropped older frames is named after what it does contain, so nobody
 * mistakes the export for the whole session.
 */
export function exportFilename(fmt: ExportFormat, tail?: string): string {
  return `capture-${isoStamp()}${tail ? `-${tail}` : ""}.${fmt === "candump" ? "log" : fmt}`
}

/** Frames that never reached the bus (failed/rejected host TX, echoed with
 *  GS_CAN_FLAG_TX_FAILED) are excluded from the bus-record formats: candump,
 *  ASC and BLF record what was observed on the wire, and a native one-shot
 *  failure would not appear there either. CSV keeps them, tagged in the
 *  Result column, so the debugging information is not lost. */
function onBusRows(rows: FrameRow[]): FrameRow[] {
  return rows.filter((r) => !r.txFailed)
}

/** Text exporters take the wall-clock time of the first frame as t=0. */
export function exportText(rows: FrameRow[], fmt: "candump" | "csv" | "asc", baseTs: number): string {
  switch (fmt) {
    case "candump":
      return toCandump(onBusRows(rows), baseTs)
    case "csv":
      return toCsv(rows)
    case "asc":
      return toAsc(onBusRows(rows), baseTs)
  }
}

/** `(<seconds>) <channel> <ID>#<DATA>` — the exact `candump -L` log form. */
function toCandump(rows: FrameRow[], baseTs: number): string {
  return rows
    .map(
      (r) => `(${(Math.max(0, r.wallTime - baseTs) / 1000).toFixed(6)}) can${r.channel} ${frameToCanutils(r.parsed)}`,
    )
    .join("\n")
}

function toCsv(rows: FrameRow[]): string {
  const esc = (s: string) => `"${s.replace(/"/g, '""')}"`
  const lines = ["Time,Channel,Direction,Result,Type,ID,DLC,Data,Frame Name,Signals"]
  for (const r of rows) {
    const p = r.parsed
    const name = r.messageName ?? ""
    const sig = (r.decodedSignals ?? []).map((d) => `${d.name}=${d.display}`).join("; ")
    lines.push(
      [
        formatTimestamp(r.wallTime),
        `can${r.channel}`,
        r.isEcho ? "TX" : "RX",
        r.isEcho ? (r.txFailed ? "failed" : "sent") : "",
        p.kind,
        `0x${p.idText}`,
        String(p.dlc),
        p.dataText.replace(/(..)/g, "$1 ").trim(),
        esc(name),
        esc(sig),
      ].join(","),
    )
  }
  return lines.join("\r\n")
}

/** Vector ASC: `base hex timestamps absolute`, classic + CANFD records. */
function toAsc(rows: FrameRow[], baseTs: number): string {
  if (rows.length === 0) return ""
  const d = new Date(baseTs)
  const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
  const headerDate = `${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${pad(d.getUTCDate(), 2)} ${pad(d.getUTCHours(), 2)}:${pad(d.getUTCMinutes(), 2)}:${pad(d.getUTCSeconds(), 2)}.${pad(d.getUTCMilliseconds(), 3)} ${d.getUTCFullYear()}`
  const out: string[] = [
    `date ${headerDate}`,
    "base hex  timestamps absolute",
    "internal events logged",
    `Begin Triggerblock ${headerDate}`,
  ]
  const line = (rel: number, message: string) => `${rel.toFixed(6).padStart(11)} ${message}`
  out.push(line(0, "Start of measurement"))
  for (const r of rows) {
    const rel = Math.max(0, r.wallTime - baseTs) / 1000
    const p = r.parsed
    const ch = r.channel + 1 // ASC channels are 1-based
    if (p.isError) {
      out.push(line(rel, `${ch}  ErrorFrame`))
      continue
    }
    const id = p.isExtended ? `${p.idText}x` : p.idText
    const dir = r.isEcho ? "Tx" : "Rx"
    const byteLen = p.isRtr || p.isError ? 0 : p.dataText.length / 2
    const data = p.isRtr ? "" : p.dataText.replace(/(..)/g, "$1 ").trim()
    if (p.isFd) {
      const flags = 0x1000 | (p.brs ? 1 << 13 : 0) | (p.esi ? 1 << 14 : 0)
      // Vector CANFD: dlc = DLC code (hex), data_length = ACTUAL byte count.
      // Using the DLC-derived length here would make readers consume the
      // trailing duration/flags fields as data bytes.
      out.push(
        line(
          rel,
          `CANFD   ${ch} ${dir.padEnd(4)} ${id.padStart(8)}  ${"".padStart(32)} ${p.brs ? 1 : 0} ${p.esi ? 1 : 0} ${p.dlc.toString(16)} ${String(byteLen).padStart(2)} ${data} ${"0".padStart(8)} ${"0".padStart(4)} ${flags.toString(16).toUpperCase().padStart(8)} ${"0".padStart(8)} ${"0".padStart(8)} ${"0".padStart(8)} ${"0".padStart(8)} ${"0".padStart(8)}`,
        ),
      )
    } else {
      const dtype = p.isRtr ? `r ${p.dlc.toString(16)}` : `d ${Math.min(p.dlc, 8).toString(16)}`
      out.push(line(rel, `  ${ch}  ${id.padEnd(15)} ${dir.padEnd(4)} ${dtype} ${data}`))
    }
  }
  out.push("End TriggerBlock")
  return out.join("\n")
}

// ---------------------------------------------------------------------------
// Vector BLF (binary). One uncompressed log container, method 0.
// All struct sizes are 4-byte aligned, so no padding bytes are needed.
// ---------------------------------------------------------------------------

const CAN_MSG_EXT = 0x80000000
const REMOTE_FLAG = 0x80
const BLF_DIR_TX = 0x1
const CAN_MESSAGE = 1
const CAN_ERROR_EXT = 73
const CAN_FD_MESSAGE = 100
const LOG_CONTAINER = 10
const FILE_HEADER_SIZE = 144
const TIME_ONE_NANS = 0x2

/** SYSTEMTIME (8 x u16 LE): year, month, dayOfWeek, day, hour, minute, second, ms. */
function blfSystemTime(ms: number): Uint8Array {
  const d = new Date(ms)
  const b = new Uint8Array(16)
  const v = new DataView(b.buffer)
  v.setUint16(0, d.getUTCFullYear(), true)
  v.setUint16(2, d.getUTCMonth() + 1, true)
  v.setUint16(4, d.getUTCDay(), true)
  v.setUint16(6, d.getUTCDate(), true)
  v.setUint16(8, d.getUTCHours(), true)
  v.setUint16(10, d.getUTCMinutes(), true)
  v.setUint16(12, d.getUTCSeconds(), true)
  v.setUint16(14, d.getUTCMilliseconds(), true)
  return b
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.length
  }
  return out
}

/** Base LOBJ header (16 bytes) + v1 object header (16 bytes) = 32. */
function objectHeader(objSize: number, objType: number, timestampNs: bigint): Uint8Array {
  const out = new Uint8Array(32)
  const v = new DataView(out.buffer)
  out.set([0x4c, 0x4f, 0x42, 0x4a], 0) // "LOBJ"
  v.setUint16(4, 32, true) // header size (base + v1)
  v.setUint16(6, 1, true) // header version 1
  v.setUint32(8, objSize, true)
  v.setUint32(12, objType, true)
  v.setUint32(16, TIME_ONE_NANS, true) // flags: 1 ns resolution
  v.setUint16(20, 0, true) // client index
  v.setUint16(22, 0, true) // object version
  v.setBigUint64(24, timestampNs > 0n ? timestampNs : 0n, true)
  return out
}

/** One CAN frame object: classic (16B body), FD (84B) or error (32B). */
function blfObject(row: FrameRow, relNs: bigint): Uint8Array {
  const p = row.parsed
  const ch = row.channel + 1 // BLF channels are 1-based
  const arbId = ((p.isExtended ? CAN_MSG_EXT : 0) | (parseInt(p.idText, 16) & 0x1fffffff)) >>> 0
  const dataBytes = (p.dataText.match(/../g) ?? []).map((h) => parseInt(h, 16))
  let body: Uint8Array
  let objType: number

  if (p.isError) {
    // CAN_ERROR_EXT <HHLBBBxLLH2x8s> = 32 bytes
    body = new Uint8Array(32)
    const v = new DataView(body.buffer)
    v.setUint16(0, ch, true) // channel, 1-based
    v.setUint16(2, 32, true) // length
    v.setUint8(10, p.dlc) // dlc
    v.setUint32(16, arbId, true)
    objType = CAN_ERROR_EXT
  } else if (p.isFd) {
    // CAN_FD_MSG <HBBLLBBB5x64s> = 84 bytes; 64-byte data field at offset 20.
    body = new Uint8Array(84)
    const v = new DataView(body.buffer)
    v.setUint16(0, ch, true) // channel, 1-based
    v.setUint8(2, (p.isRtr ? REMOTE_FLAG : 0) | (row.isEcho ? BLF_DIR_TX : 0))
    v.setUint8(3, p.dlc) // DLC code
    v.setUint32(4, arbId, true)
    v.setUint8(13, 0x1 | (p.brs ? 0x2 : 0) | (p.esi ? 0x4 : 0)) // FD flags
    v.setUint8(14, Math.min(dataBytes.length, 64)) // valid data bytes
    body.set(dataBytes.slice(0, 64), 20)
    objType = CAN_FD_MESSAGE
  } else {
    // CAN_MSG <HBBL8s> = 16 bytes; 8-byte data field at offset 8.
    body = new Uint8Array(16)
    const v = new DataView(body.buffer)
    v.setUint16(0, ch, true) // channel, 1-based
    v.setUint8(2, (p.isRtr ? REMOTE_FLAG : 0) | (row.isEcho ? BLF_DIR_TX : 0))
    v.setUint8(3, Math.min(p.dlc, 8))
    v.setUint32(4, arbId, true)
    body.set(dataBytes.slice(0, 8), 8)
    objType = CAN_MESSAGE
  }

  const objSize = 32 + body.length
  return concat([objectHeader(objSize, objType, relNs), body])
}

/** Produce a complete .blf file. Header size/count fields are filled last. */
export function exportBlf(rows: FrameRow[], baseTs: number): Uint8Array {
  const busRows = onBusRows(rows)
  const objects = busRows.map((r) => blfObject(r, BigInt(Math.round(Math.max(0, r.wallTime - baseTs) * 1e6))))
  const payload = concat(objects)

  // FILE_HEADER <4sLBBBBBBBBQQLL8H8H> = 72 bytes, padded to 144.
  // Offsets: 0 sig, 4 hdrSize, 8 appId, 12..16 version, 16 fileSize(Q),
  // 24 uncompressedSize(Q), 32 objCount(L), 36 readCount(L),
  // 40 start SYSTEMTIME(16), 56 stop SYSTEMTIME(16).
  const header = new Uint8Array(FILE_HEADER_SIZE)
  const hv = new DataView(header.buffer)
  header.set([0x4c, 0x4f, 0x47, 0x47], 0) // "LOGG"
  hv.setUint32(4, FILE_HEADER_SIZE, true)
  hv.setUint8(8, 5) // application id (CANalyzer)
  hv.setUint8(12, 2) // bin log major
  hv.setUint8(13, 6) // minor
  hv.setUint8(14, 8) // build
  hv.setUint8(15, 1) // patch
  if (busRows.length) {
    header.set(blfSystemTime(baseTs), 40)
    header.set(blfSystemTime(busRows[busRows.length - 1].wallTime), 56)
  }

  // LOG_CONTAINER object: base header (16) + container header <H6xL4x> (16)
  // + payload. method 0 = NO_COMPRESSION.
  const containerHeader = new Uint8Array(16)
  const cv = new DataView(containerHeader.buffer)
  cv.setUint16(0, 0, true) // NO_COMPRESSION
  cv.setUint32(8, payload.length, true) // uncompressed size
  const containerBase = new Uint8Array(16)
  const bv = new DataView(containerBase.buffer)
  containerBase.set([0x4c, 0x4f, 0x42, 0x4a], 0) // "LOBJ"
  bv.setUint16(4, 16, true) // header size = base only
  bv.setUint16(6, 1, true)
  bv.setUint32(8, 32 + payload.length, true) // obj size
  bv.setUint32(12, LOG_CONTAINER, true)

  const file = concat([header, containerBase, containerHeader, payload])
  const fv = new DataView(file.buffer)
  fv.setBigUint64(16, BigInt(file.length), true) // file size
  fv.setBigUint64(24, BigInt(file.length), true) // uncompressed size (no compression)
  fv.setUint32(32, busRows.length, true) // object count
  fv.setUint32(36, busRows.length, true) // objects read
  return file
}
