/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from "vitest"

import { describeFrame, frameToCanutils, isEcho, lenToDlc, parseCanutils, requestToIdAndData } from "./parse"
import {
  CAN_EFF_FLAG,
  CAN_ERR_BUSOFF,
  CAN_ERR_CRTL,
  CAN_ERR_CRTL_RX_OVERFLOW,
  CAN_ERR_FLAG,
  CAN_RTR_FLAG,
  ECHO_ID_RX,
  GS_CAN_FLAG_BRS,
  GS_CAN_FLAG_ESI,
  GS_CAN_FLAG_FD,
  GS_CAN_FLAG_OVERFLOW,
  GS_CAN_FLAG_TX_FAILED,
} from "./protocol"

/** Bytes a wire frame carried, as describeFrame() sees them after framing. */
function bytes(...b: number[]): Uint8Array {
  return new Uint8Array(b)
}

describe("parseCanutils", () => {
  it("parses a classic standard frame", () => {
    const req = parseCanutils("123#DEADBEEF")
    expect(req).toMatchObject({ idText: "123", dataText: "DEADBEEF", isExtended: false, isRtr: false, isFd: false })
  })

  it("parses an extended frame, including an 8-digit ID that fits in 11 bits", () => {
    // cansend spells an extended frame with 8 hex digits even when the value
    // would fit in 11 bits — the digit count, not the value, decides.
    expect(parseCanutils("00000123#00").isExtended).toBe(true)
    expect(parseCanutils("1F334455#0011").isExtended).toBe(true)
    expect(parseCanutils("123#00").isExtended).toBe(false)
  })

  it("treats an ID above 0x7ff as extended", () => {
    expect(parseCanutils("800#00").isExtended).toBe(true)
  })

  it("accepts an interface prefix and surrounding whitespace", () => {
    expect(parseCanutils("  can0 123#AABB  ").dataText).toBe("AABB")
    expect(parseCanutils("vcan0: 123#AABB").dataText).toBe("AABB")
  })

  it("parses a remote frame with and without a DLC", () => {
    expect(parseCanutils("123#R")).toMatchObject({ isRtr: true, rtrDlc: 0 })
    expect(parseCanutils("123#R8")).toMatchObject({ isRtr: true, rtrDlc: 8 })
    expect(parseCanutils("123#r3")).toMatchObject({ isRtr: true, rtrDlc: 3 })
  })

  it("rejects a remote frame carrying data", () => {
    expect(() => parseCanutils("123#R8AABB")).toThrow(/cannot carry data/)
  })

  it("parses CAN FD with and without BRS / ESI", () => {
    expect(parseCanutils("123##0DEADBEEF")).toMatchObject({ isFd: true, brs: false, dataText: "DEADBEEF" })
    expect(parseCanutils("123##1DEADBEEF")).toMatchObject({ isFd: true, brs: true })
    expect(parseCanutils("123##3DEADBEEF")).toMatchObject({ isFd: true, brs: true })
    expect(parseCanutils("123##2DEADBEEF")).toMatchObject({ isFd: true, brs: false })
  })

  it("requires the flags digit after ## instead of eating a payload nibble", () => {
    // `##DEADBEEF` is ambiguous: is `D` the flags or the first payload nibble?
    // Refuse it rather than silently sending a frame the user did not write.
    expect(() => parseCanutils("123##DEADBEEF")).toThrow(/flags digit/)
    expect(() => parseCanutils("123##")).toThrow(/flags digit/)
  })

  it("accepts every legal FD payload length and rejects the illegal ones", () => {
    for (const len of [0, 1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 20, 24, 32, 48, 64]) {
      const data = "AB".repeat(len)
      expect(parseCanutils(`123##0${data}`).dataText).toBe(data)
    }
    for (const len of [9, 10, 11, 13, 63]) {
      expect(() => parseCanutils(`123##0${"AB".repeat(len)}`), `length ${len}`).toThrow(/not a legal CAN DLC length/)
    }
    expect(() => parseCanutils(`123##0${"AB".repeat(65)}`), "length 65").toThrow(/Payload too long/)
  })

  it("rejects an FD remote frame", () => {
    expect(() => parseCanutils("123##0R8")).toThrow(/does not support remote/)
    // `123##R8` is the classic remote form typed with the FD separator — the
    // real problem is still the remote frame, not a missing flags digit.
    expect(() => parseCanutils("123##R8")).toThrow(/does not support remote/)
    expect(() => parseCanutils("123##R")).toThrow(/does not support remote/)
  })

  it("rejects a classic payload over 8 bytes", () => {
    expect(() => parseCanutils("123#001122334455667788")).toThrow(/at most 8 bytes/)
    // Exactly 8 bytes is still classic.
    expect(parseCanutils("123#0011223344556677").dataText).toHaveLength(16)
  })

  it("rejects non-hex payloads and odd digit counts", () => {
    expect(() => parseCanutils("123#ZZ")).toThrow(/hexadecimal/)
    expect(() => parseCanutils("123#ABC")).toThrow(/even number/)
  })

  it("rejects an out-of-range CAN ID", () => {
    expect(() => parseCanutils("20000000#00")).toThrow(/Invalid CAN ID/)
  })

  it("rejects text that is not a cansend expression at all", () => {
    expect(() => parseCanutils("hello")).toThrow(/Expected/)
  })

  it("accepts an empty payload", () => {
    expect(parseCanutils("123#").dataText).toBe("")
  })
})

describe("lenToDlc", () => {
  it("maps byte counts to DLC codes", () => {
    expect(lenToDlc(0)).toBe(0)
    expect(lenToDlc(8)).toBe(8)
    expect(lenToDlc(12)).toBe(9)
    expect(lenToDlc(64)).toBe(15)
  })

  it("rejects a length that has no DLC code", () => {
    expect(() => lenToDlc(9)).toThrow(/Invalid CAN payload length/)
  })
})

describe("requestToIdAndData", () => {
  it("sets the EFF flag for an extended frame", () => {
    const { canId } = requestToIdAndData(parseCanutils("1F334455#0011"))
    expect(canId & CAN_EFF_FLAG).toBeTruthy()
    expect(canId & 0x1fffffff).toBe(0x1f334455)
  })

  it("sets the RTR flag and carries no data for a remote frame", () => {
    const { canId, data, dlc } = requestToIdAndData(parseCanutils("123#R8"))
    expect(canId & CAN_RTR_FLAG).toBeTruthy()
    expect(data).toHaveLength(0)
    expect(dlc).toBe(8)
  })

  it("decodes the payload to bytes", () => {
    expect(requestToIdAndData(parseCanutils("123#DEADBEEF")).data).toEqual(bytes(0xde, 0xad, 0xbe, 0xef))
  })

  it("encodes an FD length as a DLC code, not a byte count", () => {
    const req = parseCanutils(`123##0${"AB".repeat(64)}`)
    expect(requestToIdAndData(req).dlc).toBe(15)
  })
})

describe("describeFrame", () => {
  it("classifies frame kinds", () => {
    expect(describeFrame(0x123, 0, 0, bytes()).kind).toBe("STD")
    expect(describeFrame(CAN_EFF_FLAG | 0x123, 0, 0, bytes()).kind).toBe("EXT")
    expect(describeFrame(0x123, 0, GS_CAN_FLAG_FD, bytes()).kind).toBe("FD")
    expect(describeFrame(0x123, 0, GS_CAN_FLAG_FD | GS_CAN_FLAG_BRS, bytes()).kind).toBe("FD-BRS")
    expect(describeFrame(CAN_RTR_FLAG | 0x123, 0, 0, bytes()).kind).toBe("RTR")
    expect(describeFrame(CAN_ERR_FLAG, 8, 0, bytes()).kind).toBe("ERR")
  })

  it("pads the ID text to the frame's own width", () => {
    expect(describeFrame(0x7, 0, 0, bytes()).idText).toBe("007")
    expect(describeFrame(CAN_EFF_FLAG | 0x7, 0, 0, bytes()).idText).toBe("00000007")
  })

  it("trims the payload to the DLC length", () => {
    expect(describeFrame(0x123, 2, 0, bytes(0xaa, 0xbb, 0xcc)).dataText).toBe("AABB")
  })

  it("trims an FD payload by its DLC code", () => {
    const payload = Array.from({ length: 64 }, (_, i) => i)
    expect(describeFrame(0x123, 15, GS_CAN_FLAG_FD, new Uint8Array(payload)).dataText).toHaveLength(128)
    expect(describeFrame(0x123, 9, GS_CAN_FLAG_FD, new Uint8Array(payload)).dataText).toHaveLength(24)
  })

  it("carries no payload text for remote and error frames", () => {
    expect(describeFrame(CAN_RTR_FLAG | 0x123, 8, 0, bytes(1, 2, 3)).dataText).toBe("")
    expect(describeFrame(CAN_ERR_FLAG, 8, 0, bytes(1, 2, 3)).dataText).toBe("")
  })

  it("reads the device's flags", () => {
    const p = describeFrame(
      0x123,
      0,
      GS_CAN_FLAG_FD | GS_CAN_FLAG_BRS | GS_CAN_FLAG_ESI | GS_CAN_FLAG_OVERFLOW,
      bytes(),
    )
    expect(p).toMatchObject({ isFd: true, brs: true, esi: true, overflow: true, txFailed: false })
    expect(describeFrame(0x123, 0, GS_CAN_FLAG_TX_FAILED, bytes()).txFailed).toBe(true)
  })

  it("summarises an error frame from its ID class and data[1]", () => {
    const p = describeFrame(CAN_ERR_FLAG | CAN_ERR_BUSOFF, 8, 0, bytes(0, 0, 0, 0, 0, 0, 0, 0))
    expect(p.errorText).toContain("Bus-off")
    const crtl = describeFrame(CAN_ERR_FLAG | CAN_ERR_CRTL, 8, 0, bytes(0, CAN_ERR_CRTL_RX_OVERFLOW))
    expect(crtl.errorText).toContain("RX overflow")
  })

  it("keeps the candump error-frame encoding", () => {
    const p = describeFrame(CAN_ERR_FLAG | CAN_ERR_BUSOFF, 8, 0, bytes(0, 0, 0, 0, 0, 0, 0, 0))
    expect(p.errorCanIdText).toBe("20000040")
    expect(p.errorDataText).toBe("0000000000000000")
  })

  it("does not read data[1] off a short error frame", () => {
    expect(() => describeFrame(CAN_ERR_FLAG | CAN_ERR_CRTL, 0, 0, bytes())).not.toThrow()
  })
})

describe("frameToCanutils", () => {
  it("round-trips classic, extended, remote and FD frames", () => {
    for (const text of ["123#DEADBEEF", "1F334455#0011", "123#R8", `123##1${"AB".repeat(64)}`, "123##0", "123#"]) {
      expect(frameToCanutils(describeFrame(...roundTrip(text)))).toBe(text)
    }
  })

  it("emits the candump error-frame form", () => {
    const p = describeFrame(CAN_ERR_FLAG | CAN_ERR_BUSOFF, 8, 0, bytes(0, 0, 0, 0, 0, 0, 0, 0))
    expect(frameToCanutils(p)).toBe("20000040#0000000000000000")
  })

  it("falls back to the classic form for a frame flagged both FD and RTR", () => {
    // CAN FD has no remote frames. A malformed wire frame carrying both flags
    // must still produce text cansend can parse back.
    const p = describeFrame(CAN_RTR_FLAG | 0x123, 8, GS_CAN_FLAG_FD, bytes())
    expect(frameToCanutils(p)).toBe("123#R8")
    expect(() => parseCanutils(frameToCanutils(p))).not.toThrow()
  })
})

/** text -> [canId, dlc, flags, data] as describeFrame() takes them. */
function roundTrip(text: string): [number, number, number, Uint8Array] {
  const req = parseCanutils(text)
  const { canId, data, dlc } = requestToIdAndData(req)
  const flags = (req.isFd ? GS_CAN_FLAG_FD : 0) | (req.isFd && req.brs ? GS_CAN_FLAG_BRS : 0)
  return [canId, dlc, flags, data]
}

describe("isEcho", () => {
  it("treats only ECHO_ID_RX as a received frame", () => {
    expect(isEcho(ECHO_ID_RX)).toBe(false)
    expect(isEcho(0)).toBe(true)
    expect(isEcho(1234)).toBe(true)
  })
})
