/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * CAN frame <-> canutils (candump / cansend) text conversions.
 *   classic: 123#DEADBEEF   123#R   123#R8
 *   extended: 1F334455#00112233
 *   CAN FD:  123##1DEADBEEF   (##<flags><data>, flags hex: 1 = BRS)
 */

import {
  CAN_DLC_TO_LEN,
  CAN_EFF_FLAG,
  CAN_ERR_FLAG,
  CAN_ERR_MASK,
  CAN_ERR_CRTL,
  CAN_ERR_BUSOFF,
  CAN_ERR_RESTARTED,
  CAN_ERR_CRTL_RX_OVERFLOW,
  CAN_ERR_CRTL_TX_OVERFLOW,
  CAN_ERR_CRTL_RX_WARNING,
  CAN_ERR_CRTL_TX_WARNING,
  CAN_ERR_CRTL_RX_PASSIVE,
  CAN_ERR_CRTL_TX_PASSIVE,
  CAN_ERR_CRTL_ACTIVE,
  CAN_RTR_FLAG,
  ECHO_ID_RX,
  GS_CAN_FLAG_BRS,
  GS_CAN_FLAG_ESI,
  GS_CAN_FLAG_FD,
  GS_CAN_FLAG_OVERFLOW,
  GS_CAN_FLAG_TX_FAILED,
} from "./protocol"

export type FrameKind = "STD" | "EXT" | "FD" | "FD-BRS" | "RTR" | "ERR"

export interface ParsedFrame {
  /** "123" or "1F334455" */
  idText: string
  isExtended: boolean
  isRtr: boolean
  isError: boolean
  isFd: boolean
  brs: boolean
  esi: boolean
  overflow: boolean
  /** Espressif adapter echo extension: echoed TX frame did not reach the bus */
  txFailed: boolean
  /** payload hex, uppercase, no separators */
  dataText: string
  /** DLC code as carried on the wire (0-15) */
  dlc: number
  /** human readable error summary for error frames */
  errorText?: string
  /** candump error-frame ID: 8 hex digits incl. CAN_ERR_FLAG */
  errorCanIdText?: string
  /** candump error-frame payload: hex of the 8 data bytes */
  errorDataText?: string
  kind: FrameKind
}

const hex = (n: number, w: number) => n.toString(16).toUpperCase().padStart(w, "0")
const HEX_RE = /^[0-9a-fA-F]*$/

export function describeFrame(canId: number, dlc: number, flags: number, data: Uint8Array): ParsedFrame {
  const isExtended = (canId & CAN_EFF_FLAG) !== 0
  const isRtr = (canId & CAN_RTR_FLAG) !== 0
  const isError = (canId & CAN_ERR_FLAG) !== 0
  const isFd = (flags & GS_CAN_FLAG_FD) !== 0
  const brs = (flags & GS_CAN_FLAG_BRS) !== 0
  const esi = (flags & GS_CAN_FLAG_ESI) !== 0
  const overflow = (flags & GS_CAN_FLAG_OVERFLOW) !== 0
  const txFailed = (flags & GS_CAN_FLAG_TX_FAILED) !== 0
  const idValue = canId & (isExtended ? 0x1fffffff : 0x7ff)
  const idText = hex(idValue, isExtended ? 8 : 3)

  let kind: FrameKind
  if (isError) kind = "ERR"
  else if (isRtr) kind = "RTR"
  else if (isFd) kind = brs ? "FD-BRS" : "FD"
  else kind = isExtended ? "EXT" : "STD"

  let errorText: string | undefined
  if (isError) {
    const parts: string[] = []
    if (canId & CAN_ERR_BUSOFF) parts.push("Bus-off")
    if (canId & CAN_ERR_RESTARTED) parts.push("Controller restarted")
    if (canId & CAN_ERR_CRTL) {
      const code = data.length > 1 ? data[1] : 0
      if (code & CAN_ERR_CRTL_RX_OVERFLOW) parts.push("RX overflow")
      if (code & CAN_ERR_CRTL_TX_OVERFLOW) parts.push("TX overflow")
      if (code & CAN_ERR_CRTL_RX_WARNING) parts.push("RX warning")
      if (code & CAN_ERR_CRTL_TX_WARNING) parts.push("TX warning")
      if (code & CAN_ERR_CRTL_RX_PASSIVE) parts.push("RX error passive")
      if (code & CAN_ERR_CRTL_TX_PASSIVE) parts.push("TX error passive")
      if (code & CAN_ERR_CRTL_ACTIVE) parts.push("Error active")
    }
    errorText = parts.length ? parts.join(" / ") : "Error frame"
  }

  const dlcLen = CAN_DLC_TO_LEN[Math.min(dlc, 15)] ?? dlc
  const dataText =
    isRtr || isError
      ? ""
      : Array.from(data.subarray(0, dlcLen))
          .map((b) => hex(b, 2))
          .join("")

  // candump encodes error frames as `<8-digit err ID>#<data hex>`; the ID keeps
  // CAN_ERR_FLAG and the data bytes carry the error-class details.
  const errorCanIdText = isError ? hex((canId & CAN_ERR_MASK) | CAN_ERR_FLAG, 8) : undefined
  const errorDataText = isError
    ? Array.from(data.subarray(0, dlcLen))
        .map((b) => hex(b, 2))
        .join("")
    : undefined

  return {
    idText,
    isExtended,
    isRtr,
    isError,
    isFd,
    brs,
    esi,
    overflow,
    txFailed,
    dataText,
    dlc,
    errorText,
    errorCanIdText,
    errorDataText,
    kind,
  }
}

/** candump-like one-line text: `123#DEADBEEF` / `123##1DEADBEEF` / `123#R8` */
export function frameToCanutils(parsed: ParsedFrame): string {
  const { idText, isError, isRtr, isFd, brs, esi, dlc, dataText } = parsed
  if (isError) return `${parsed.errorCanIdText ?? idText}#${parsed.errorDataText ?? ""}`
  // CAN FD has no remote frames; emit the classic form so a malformed wire
  // frame carrying both flags still produces parseable cansend text.
  if (isRtr) return `${idText}#R${dlc > 0 ? dlc : ""}`
  if (isFd) return `${idText}##${(brs ? 1 : 0) | (esi ? 2 : 0)}${dataText}`
  return `${idText}#${dataText}`
}

export interface SendRequest {
  idText: string
  /** payload hex, uppercase; empty for RTR */
  dataText: string
  isExtended: boolean
  isRtr: boolean
  /** requested DLC for remote frames */
  rtrDlc: number
  isFd: boolean
  brs: boolean
}

/**
 * Parse `cansend` syntax. Accepts whitespace and an optional
 * `can0 123#...` interface prefix.
 */
export function parseCanutils(input: string): SendRequest {
  let s = input.trim()
  const prefix = s.match(/^(?:[A-Za-z]+\d*\s*:?\s+)(.+)$/)
  if (prefix && prefix[1].includes("#")) s = prefix[1]
  s = s.replace(/\s+/g, "")

  // cansend always writes one flags hex digit after `##`. An odd number of
  // digits after it is ambiguous — is the leading nibble the flags or the first
  // payload byte? — so refuse instead of silently sending a frame the user did
  // not write.
  const fdTail = s.match(/^[0-9A-Fa-f]{1,8}##([0-9A-Fa-f]*)$/)
  if (fdTail && (fdTail[1].length === 0 || fdTail[1].length % 2 === 0)) {
    throw new Error("CAN FD needs one flags digit after ##: 1 = BRS, 2 = ESI (e.g. 123##1DEADBEEF)")
  }

  const fd = s.match(/^([0-9A-Fa-f]{1,8})##([0-9A-Fa-f])(.*)$/)
  if (fd) {
    const idText = fd[1]
    const flags = parseInt(fd[2], 16)
    const id = parseInt(idText, 16)
    if (Number.isNaN(id) || id > 0x1fffffff) throw new Error(`Invalid CAN ID: ${idText}`)
    const data = parseHexData(fd[3], true)
    return {
      idText: idText.toUpperCase().padStart(3, "0"),
      dataText: data.text,
      // cansend uses an 8-digit ID for extended frames even when the numeric
      // value would fit in 11 bits (e.g. 00000123).
      isExtended: idText.length === 8 || id > 0x7ff,
      isRtr: data.rtr,
      rtrDlc: data.rtrDlc,
      isFd: true,
      brs: (flags & 0x1) !== 0,
    }
  }

  // `123##R8` is the classic remote form typed with the FD separator — the
  // real problem is the remote frame, not a missing flags digit, so keep the
  // explanation the classic `#R` path would have given.
  if (/^[0-9A-Fa-f]{1,8}##[Rr]/.test(s)) {
    throw new Error("CAN FD does not support remote frames")
  }

  if (/^[0-9A-Fa-f]{1,8}##/.test(s)) {
    throw new Error("CAN FD needs one flags digit after ##: 1 = BRS, 2 = ESI (e.g. 123##1DEADBEEF)")
  }

  const classic = s.match(/^([0-9A-Fa-f]{1,8})#(?!#)(.*)$/)
  if (!classic) throw new Error("Expected ID#DATA, ID##FLAGS+DATA, or ID#R[n]")
  const idText = classic[1]
  const rest = classic[2]
  const id = parseInt(idText, 16)
  if (Number.isNaN(id) || id > 0x1fffffff) throw new Error(`Invalid CAN ID: ${idText}`)
  const isExtended = idText.length === 8 || id > 0x7ff

  const rtr = rest.match(/^[Rr]([0-9]?)(.*)$/)
  if (rtr) {
    if (rtr[2] !== "") throw new Error(`Remote frames cannot carry data: "${rest}"`)
    return {
      idText: idText.toUpperCase().padStart(3, "0"),
      dataText: "",
      isExtended,
      isRtr: true,
      rtrDlc: rtr[1] === "" ? 0 : parseInt(rtr[1], 10),
      isFd: false,
      brs: false,
    }
  }

  if (!HEX_RE.test(rest)) throw new Error(`Payload must be hexadecimal: "${rest}"`)
  if (rest.length > 16) throw new Error("Classic CAN carries at most 8 bytes; use ## for CAN FD")
  if (rest.length % 2 !== 0) throw new Error("Payload must contain an even number of hex digits")
  return {
    idText: idText.toUpperCase().padStart(3, "0"),
    dataText: rest.toUpperCase(),
    isExtended,
    isRtr: false,
    rtrDlc: 0,
    isFd: false,
    brs: false,
  }
}

function parseHexData(text: string, fd: boolean): { text: string; rtr: boolean; rtrDlc: number } {
  const rtr = text.match(/^[Rr]([0-9]?)(.*)$/)
  if (rtr) {
    if (fd) throw new Error("CAN FD does not support remote frames")
    if (rtr[2] !== "") throw new Error(`Remote frames cannot carry data: "${text}"`)
    const rtrDlc = rtr[1] === "" ? 0 : parseInt(rtr[1], 10)
    if (!CAN_DLC_TO_LEN.includes(rtrDlc)) throw new Error(`Remote frame DLC ${rtrDlc} is not a legal CAN DLC length`)
    return { text: "", rtr: true, rtrDlc }
  }
  const clean = text.replace(/\s+/g, "")
  if (!HEX_RE.test(clean)) throw new Error(`Payload must be hexadecimal: "${text}"`)
  const max = fd ? 128 : 16
  if (clean.length > max) throw new Error(`Payload too long (max ${max / 2} bytes)`)
  if (clean.length % 2 !== 0) throw new Error("Payload must contain an even number of hex digits")
  const byteLen = clean.length / 2
  if (fd && !CAN_DLC_TO_LEN.includes(byteLen))
    throw new Error(
      `FD payload length ${byteLen} is not a legal CAN DLC length (0-8, 12, 16, 20, 24, 32, 48, 64 bytes)`,
    )
  return { text: clean.toUpperCase(), rtr: false, rtrDlc: 0 }
}

/** Map a byte length to the CAN DLC code used on the wire. */
export function lenToDlc(len: number): number {
  const i = CAN_DLC_TO_LEN.indexOf(len)
  // DLC is an encoded value on the wire (9 means 12 bytes), never the raw length.
  if (i < 0) throw new Error(`Invalid CAN payload length ${len} bytes (valid: 0-8, 12, 16, 20, 24, 32, 48, 64)`)
  return i
}

/** Build the wire payload for a send request. */
export function requestToIdAndData(req: SendRequest): { canId: number; data: Uint8Array; dlc: number } {
  let flags = req.isExtended ? CAN_EFF_FLAG : 0
  if (req.isRtr) flags |= CAN_RTR_FLAG
  const canId = flags | parseInt(req.idText, 16)
  if (req.isRtr) {
    return { canId, data: new Uint8Array(0), dlc: Math.max(0, Math.min(15, req.rtrDlc)) }
  }
  const bytes = new Uint8Array(req.dataText.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(req.dataText.slice(i * 2, i * 2 + 2), 16)
  return { canId, data: bytes, dlc: lenToDlc(bytes.length) }
}

export function isEcho(echoId: number): boolean {
  return echoId !== ECHO_ID_RX
}
