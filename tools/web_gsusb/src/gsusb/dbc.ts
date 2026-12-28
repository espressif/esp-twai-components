/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Minimal DBC (Vector CAN database) reader + signal decoder.
 *
 * Only the widely used subset needed by an analyzer is supported:
 *   BO_  <id> <name>: <dlc> <transmitter>
 *   SG_  <name> [M|mN] : <start>|<len>@<byteOrder><sign>(<factor>,<offset>)
 *        [<min>|<max>] "<unit>" <receivers>
 *   VAL_ <id> <signal> <value> "<text>" ... ;
 *   CM_  BO_/SG_ ... (best-effort, ignored here)
 *
 * Byte order: 1 = Intel (little-endian), 0 = Motorola (big-endian, sawtooth).
 * Sign: '+' unsigned, '-' signed (two's complement).
 */

export interface DbcSignalDef {
  name: string
  /** DBC start bit (LSB position in Intel; MSB position in Motorola) */
  startBit: number
  length: number
  byteOrder: 0 | 1
  signed: boolean
  factor: number
  offset: number
  minimum?: number
  maximum?: number
  unit: string
  /** multiplexor selector value; undefined for plain signals */
  multiplexerValue?: number
  /** true when this signal is the multiplexor (M) */
  isMultiplexor: boolean
  /** value descriptions, sorted by value */
  valueDescriptions: Array<{ value: number; text: string }>
}

export interface DbcMessageDef {
  /** raw 29-bit CAN ID (DBC extended IDs carry bit 31) */
  id: number
  isExtended: boolean
  name: string
  dlc: number
  transmitter: string
  signals: DbcSignalDef[]
  comment?: string
}

export interface DbcDatabase {
  name: string
  messages: DbcMessageDef[]
  /** key = `ext:<id>` or `std:<id>` for unambiguous lookup */
  byId: Map<string, DbcMessageDef>
}

export interface DecodedSignal {
  name: string
  /** physical value = raw * factor + offset */
  physical: number
  /** raw integer before scaling (may be signed) */
  raw: number | bigint
  unit: string
  /** enum text when the raw value has a VAL_ description */
  enumText?: string
  /** formatted value, e.g. `12.5 km/h` or `Gear: 3 (Drive)` */
  display: string
}

const MESSAGE_ID_EXT_FLAG = 0x80000000

function parseNum(s: string | undefined, fallback = 0): number {
  if (s === undefined) return fallback
  const n = Number(s)
  return Number.isFinite(n) ? n : fallback
}

/** Strip a trailing DBC quoted unit/name; returns empty string if absent. */
function stripQuotes(s: string | undefined): string {
  if (!s) return ""
  const m = s.match(/"((?:[^"\\]|\\.)*)"/)
  return m ? m[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\") : ""
}

/**
 * Parse DBC text. Throws with a human-readable reason on malformed input so
 * the UI can surface it; a file with zero BO_ records is rejected too.
 */
export function parseDbc(text: string): DbcDatabase {
  const messages: DbcMessageDef[] = []
  const byId = new Map<string, DbcMessageDef>()
  const valTable = new Map<string, Array<{ value: number; text: string }>>()
  const commentTable = new Map<number, string>()
  let name = ""
  let current: DbcMessageDef | null = null

  // VAL_ may appear before or after BO_, so do a first pass for value tables.
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim()
    if (t.startsWith("VAL_ ")) {
      const m = t.match(/^VAL_\s+(\d+)\s+(\S+)\s+(.*?);?\s*$/)
      if (m) {
        const id = parseInt(m[1], 10)
        const rest = m[3]
        const pairs: Array<{ value: number; text: string }> = []
        const re = /(-?\d+)\s+"((?:[^"\\]|\\.)*)"/g
        let vm: RegExpExecArray | null
        while ((vm = re.exec(rest)) !== null) {
          pairs.push({ value: Number(vm[1]), text: vm[2].replace(/\\"/g, '"') })
        }
        if (pairs.length)
          valTable.set(
            `${id}:${m[2]}`,
            pairs.sort((a, b) => a.value - b.value),
          )
      }
    } else if (t.startsWith("CM_ BO_ ")) {
      const m = t.match(/^CM_\s+BO_\s+(\d+)\s+"(.*)"\s*;/)
      if (m) commentTable.set(parseInt(m[1], 10) & 0x1fffffff, m[2])
    }
  }

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.startsWith("VERSION ")) {
      name = stripQuotes(line.slice(8)) || name
      continue
    }
    if (line.startsWith("BO_ ") || /^BO_\s/.test(line)) {
      const m = line.match(/^BO_\s+(\d+)\s+([^:\s]+)\s*:\s*(\d+)\s+(\S+)/)
      if (!m) continue
      const rawId = parseInt(m[1], 10)
      const isExtended = (rawId & MESSAGE_ID_EXT_FLAG) !== 0 || rawId > 0x7ff
      const id = rawId & 0x1fffffff
      current = {
        id,
        isExtended,
        name: m[2],
        dlc: parseNum(m[3]),
        transmitter: m[4],
        signals: [],
        comment: commentTable.get(id),
      }
      // VAL_ keys use the raw DBC id (which may include the ext flag); store
      // a fallback under the masked id too so both forms resolve.
      messages.push(current)
      byId.set(`${isExtended ? "ext" : "std"}:${id}`, current)
      continue
    }
    if (line.startsWith("SG_ ") && current) {
      // [min|max] and "unit" are optional in the wild; receivers may be absent.
      const m = line.match(
        /^SG_\s+(\S+)\s*(M|m\d+)?\s*:\s*(\d+)\|(\d+)@([01])([+-])\s*\(\s*([^,]+)\s*,\s*([^)]+)\s*\)(?:\s*\[\s*([^|]+)\s*\|\s*([^\]]+)\s*\])?(?:\s*"((?:[^"\\]|\\.)*)")?/,
      )
      if (!m) continue
      // `|` yields a signed 32-bit value; DBC IDs are unsigned decimal.
      const rawId = (current.id | (current.isExtended ? MESSAGE_ID_EXT_FLAG : 0)) >>> 0
      const vd = valTable.get(`${current.id}:${m[1]}`) ?? valTable.get(`${rawId}:${m[1]}`) ?? []
      const isMultiplexor = m[2] === "M"
      const multiplexerValue = m[2] && m[2].startsWith("m") ? parseNum(m[2].slice(1)) : undefined
      current.signals.push({
        name: m[1],
        startBit: parseNum(m[3]),
        length: parseNum(m[4]),
        byteOrder: m[5] === "1" ? 1 : 0,
        signed: m[6] === "-",
        factor: parseNum(m[7], 1),
        offset: parseNum(m[8], 0),
        minimum: m[9] !== undefined ? parseNum(m[9], NaN) || undefined : undefined,
        maximum: m[10] !== undefined ? parseNum(m[10], NaN) || undefined : undefined,
        unit: (m[11] ?? "").replace(/\\"/g, '"'),
        multiplexerValue,
        isMultiplexor,
        valueDescriptions: vd,
      })
    }
  }

  if (messages.length === 0) throw new Error("No BO_ messages found — is this a valid DBC file?")
  return { name, messages, byId }
}

/**
 * Look up a message definition. DBC extended IDs have bit 31 set; for standard
 * frames we also try the extended key so databases that omit the flag still hit.
 */
export function findMessage(dbc: DbcDatabase | null, canId: number, isExtended: boolean): DbcMessageDef | undefined {
  if (!dbc) return undefined
  const id = canId & 0x1fffffff
  return dbc.byId.get(`${isExtended ? "ext" : "std"}:${id}`) ?? dbc.byId.get(`ext:${id}`) ?? dbc.byId.get(`std:${id}`)
}

/** Extract an unsigned raw integer from the payload (up to 64 bits -> bigint). */
function extractRaw(data: Uint8Array, def: DbcSignalDef): bigint {
  const len = Math.min(def.length, 64)
  let result = 0n
  if (def.byteOrder === 1) {
    // Intel / little-endian: startBit is the LSB, bits grow toward higher bytes.
    for (let i = 0; i < len; i++) {
      const bit = def.startBit + i
      const byte = bit >> 3
      const bitInByte = bit & 7
      if (byte >= data.length) break
      const b = data[byte]
      if ((b >> bitInByte) & 1) result |= 1n << BigInt(i)
    }
  } else {
    // Motorola / big-endian sawtooth: startBit is the MSB. Walking from it,
    // bits go 7..0 within a byte then jump to bit 7 of the next byte.
    let byte = def.startBit >> 3
    let bitInByte = def.startBit & 7
    for (let i = len - 1; i >= 0; i--) {
      if (byte >= data.length) break
      const b = data[byte]
      if ((b >> bitInByte) & 1) result |= 1n << BigInt(i)
      bitInByte--
      if (bitInByte < 0) {
        bitInByte = 7
        byte++
      }
    }
  }
  if (def.signed && len > 0) {
    const signBit = 1n << BigInt(len - 1)
    if (result & signBit) result -= 1n << BigInt(len)
  }
  return result
}

/** Trim trailing mantissa zeros but keep the exponent intact. */
function formatPhysical(value: number): string {
  if (Number.isInteger(value)) return String(value)
  const [mantissa, exponent] = value.toPrecision(7).split("e")
  const trimmed = mantissa.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "")
  return exponent ? `${trimmed}e${exponent}` : trimmed
}

/** Decode every signal of a message from raw payload bytes. */
export function decodeSignals(msg: DbcMessageDef, data: Uint8Array): DecodedSignal[] {
  let muxValue: number | bigint | undefined
  const mux = msg.signals.find((s) => s.isMultiplexor)
  if (mux) muxValue = extractRaw(data, mux)

  const out: DecodedSignal[] = []
  for (const def of msg.signals) {
    if (def.multiplexerValue !== undefined && (muxValue === undefined || Number(muxValue) !== def.multiplexerValue))
      continue
    const rawBig = extractRaw(data, def)
    const rawNum = Number(rawBig)
    const physical = rawNum * def.factor + def.offset
    const enumEntry = def.valueDescriptions.find((v) => v.value === rawNum)
    const numText = formatPhysical(physical)
    const valueText = enumEntry ? `${numText} (${enumEntry.text})` : numText
    out.push({
      name: def.name,
      raw: rawBig,
      physical,
      unit: def.unit,
      enumText: enumEntry?.text,
      display: def.unit ? `${valueText} ${def.unit}` : valueText,
    })
  }
  return out
}
