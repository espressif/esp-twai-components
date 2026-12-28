/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from "vitest"

import { decodeSignals, findMessage, parseDbc } from "./dbc"
import { CAN_EFF_FLAG } from "./protocol"

const DBC = `VERSION "demo"

BO_ 291 EngineStatus: 8 ECU
 SG_ EngineSpeed : 0|16@1+ (0.25,0) [0|16383.75] "rpm" ECU
 SG_ EngineTemp : 16|8@1+ (1,-40) [-40|215] "degC" ECU
 SG_ Gear : 24|4@1+ (1,0) [0|15] "" ECU

BO_ 2147483955 ExtMsg: 8 ECU
 SG_ BigValue : 0|32@1+ (1,0) [0|4294967295] "" ECU

BO_ 100 MuxMsg: 8 ECU
 SG_ Mux M : 0|8@1+ (1,0) [0|255] "" ECU
 SG_ MuxedA m0 : 8|8@1+ (1,0) [0|255] "" ECU
 SG_ MuxedB m1 : 8|8@1+ (1,0) [0|255] "" ECU

BO_ 200 MotorolaMsg: 8 ECU
 SG_ MotSignal : 7|16@0+ (1,0) [0|65535] "" ECU

BO_ 300 SignedMsg: 8 ECU
 SG_ SignedValue : 0|8@1- (1,0) [-128|127] "" ECU

VAL_ 291 Gear 0 "Neutral" 1 "Drive" 2 "Reverse" ;
CM_ BO_ 291 "Engine status frame";
`

const dbc = parseDbc(DBC)

function msg(name: string) {
  const m = dbc.messages.find((x) => x.name === name)
  if (!m) throw new Error(`no message ${name}`)
  return m
}

function signal(name: string, messageName: string) {
  const s = msg(messageName).signals.find((x) => x.name === name)
  if (!s) throw new Error(`no signal ${name}`)
  return s
}

describe("parseDbc", () => {
  it("reads the version, messages and signals", () => {
    expect(dbc.name).toBe("demo")
    expect(dbc.messages).toHaveLength(5)
    expect(msg("EngineStatus").signals).toHaveLength(3)
    expect(signal("EngineSpeed", "EngineStatus")).toMatchObject({
      startBit: 0,
      length: 16,
      byteOrder: 1,
      signed: false,
      factor: 0.25,
      offset: 0,
      unit: "rpm",
    })
  })

  it("marks a DBC extended ID from bit 31", () => {
    expect(msg("ExtMsg")).toMatchObject({ id: 0x133, isExtended: true })
  })

  it("attaches VAL_ value descriptions to the right signal", () => {
    expect(signal("Gear", "EngineStatus").valueDescriptions).toEqual([
      { value: 0, text: "Neutral" },
      { value: 1, text: "Drive" },
      { value: 2, text: "Reverse" },
    ])
    expect(signal("EngineSpeed", "EngineStatus").valueDescriptions).toEqual([])
  })

  it("attaches a BO_ comment", () => {
    expect(msg("EngineStatus").comment).toBe("Engine status frame")
  })

  it("reads multiplexed signals", () => {
    expect(signal("Mux", "MuxMsg").isMultiplexor).toBe(true)
    expect(signal("MuxedA", "MuxMsg").multiplexerValue).toBe(0)
    expect(signal("MuxedB", "MuxMsg").multiplexerValue).toBe(1)
  })

  it("accepts a minimal signal line without range or unit", () => {
    const minimal = parseDbc("BO_ 1 M: 8 X\n SG_ S : 0|8@1+ (1,0) X\n")
    expect(minimal.messages[0].signals[0]).toMatchObject({ name: "S", length: 8, unit: "" })
  })

  it("reads a signed signal and a Motorola signal", () => {
    expect(signal("SignedValue", "SignedMsg").signed).toBe(true)
    expect(signal("MotSignal", "MotorolaMsg").byteOrder).toBe(0)
  })

  it("throws on a file with no messages", () => {
    expect(() => parseDbc('VERSION "x"\n')).toThrow(/No BO_ messages/)
  })
})

describe("findMessage", () => {
  it("resolves a standard ID", () => {
    expect(findMessage(dbc, 291, false)?.name).toBe("EngineStatus")
  })

  it("resolves an extended ID regardless of the frame's EFF flag", () => {
    expect(findMessage(dbc, 0x133, true)?.name).toBe("ExtMsg")
    expect(findMessage(dbc, CAN_EFF_FLAG | 0x133, true)?.name).toBe("ExtMsg")
    // A database that omits the flag still resolves.
    expect(findMessage(dbc, 0x133, false)?.name).toBe("ExtMsg")
  })

  it("returns undefined for an unknown ID or no database", () => {
    expect(findMessage(dbc, 999, false)).toBeUndefined()
    expect(findMessage(null, 291, false)).toBeUndefined()
  })
})

describe("decodeSignals", () => {
  it("applies scale and offset", () => {
    // EngineSpeed = 0x1F40 = 8000 -> 8000 * 0.25 = 2000 rpm
    const data = new Uint8Array([0x40, 0x1f, 0x00, 0x00, 0, 0, 0, 0])
    const out = decodeSignals(msg("EngineStatus"), data)
    expect(out.find((s) => s.name === "EngineSpeed")).toMatchObject({ physical: 2000, display: "2000 rpm" })
  })

  it("applies a negative offset", () => {
    const data = new Uint8Array([0, 0, 0x5a, 0, 0, 0, 0, 0])
    expect(decodeSignals(msg("EngineStatus"), data).find((s) => s.name === "EngineTemp")?.physical).toBe(50)
  })

  it("resolves a VAL_ enum text", () => {
    const data = new Uint8Array([0, 0, 0, 1, 0, 0, 0, 0])
    const gear = decodeSignals(msg("EngineStatus"), data).find((s) => s.name === "Gear")
    expect(gear?.enumText).toBe("Drive")
    expect(gear?.display).toBe("1 (Drive)")
  })

  it("decodes only the multiplexed signal the selector selects", () => {
    const m = msg("MuxMsg")
    expect(decodeSignals(m, new Uint8Array([0, 0xaa])).map((s) => s.name)).toEqual(["Mux", "MuxedA"])
    expect(decodeSignals(m, new Uint8Array([1, 0xbb])).map((s) => s.name)).toEqual(["Mux", "MuxedB"])
    // A selector value outside every mN group decodes only the multiplexor.
    expect(decodeSignals(m, new Uint8Array([7, 0xcc])).map((s) => s.name)).toEqual(["Mux"])
  })

  it("decodes a Motorola (big-endian sawtooth) signal", () => {
    // MSB at bit 7 of byte 0, 16 bits: byte0 = 0x12, byte1 = 0x34 -> 0x1234.
    const out = decodeSignals(msg("MotorolaMsg"), new Uint8Array([0x12, 0x34]))
    expect(out[0].physical).toBe(0x1234)
  })

  it("sign-extends a signed signal", () => {
    expect(decodeSignals(msg("SignedMsg"), new Uint8Array([0xff]))[0].physical).toBe(-1)
    expect(decodeSignals(msg("SignedMsg"), new Uint8Array([0x7f]))[0].physical).toBe(127)
    expect(decodeSignals(msg("SignedMsg"), new Uint8Array([0x80]))[0].physical).toBe(-128)
  })

  it("decodes a full 32-bit value without losing precision", () => {
    const out = decodeSignals(msg("ExtMsg"), new Uint8Array([0xff, 0xff, 0xff, 0xff]))
    expect(out[0].raw).toBe(4294967295n)
    expect(out[0].physical).toBe(4294967295)
  })

  it("treats missing payload bytes as zero rather than throwing", () => {
    // EngineSpeed spans bytes 0-1; with only byte 0 present, byte 1 reads as 0
    // and the signal decodes to what those bits actually say.
    expect(() => decodeSignals(msg("EngineStatus"), new Uint8Array([0x40]))).not.toThrow()
    expect(decodeSignals(msg("EngineStatus"), new Uint8Array([0x40]))[0].physical).toBe(16)
    // An empty payload still yields every signal, at its offset.
    const empty = decodeSignals(msg("EngineStatus"), new Uint8Array(0))
    expect(empty).toHaveLength(3)
    expect(empty.find((s) => s.name === "EngineTemp")?.physical).toBe(-40)
  })
})
