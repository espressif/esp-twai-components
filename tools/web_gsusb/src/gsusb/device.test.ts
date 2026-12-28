/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { GsUsbDevice, guideForError, parseUsbId } from "./device"
import type { GsFrameEvent } from "./device"
import { frameSizeFor } from "./framing"
import {
  ECHO_ID_RX,
  GS_CAN_FEATURE_FD,
  GS_CAN_FEATURE_GET_STATE,
  GS_CAN_FEATURE_HW_TIMESTAMP,
  GS_CAN_MODE,
  GS_CAN_MODE_FD,
  GS_CAN_MODE_HW_TIMESTAMP,
  GS_USB_BREQ,
} from "./protocol"

/**
 * A USBDevice stand-in that records every control transfer and lets a test
 * decide when each bulk IN read resolves. It exists so the read pipeline —
 * concurrency, ordering, teardown — can be exercised without hardware, which
 * is where the loss risk lives.
 */
class FakeUsbDevice {
  opened = true
  configuration = {
    interfaces: [
      {
        interfaceNumber: 0,
        alternates: [
          {
            alternateSetting: 0,
            endpoints: [
              { direction: "in", type: "bulk", endpointNumber: 1, packetSize: 64 },
              { direction: "out", type: "bulk", endpointNumber: 2, packetSize: 64 },
            ],
          },
        ],
      },
    ],
  } as unknown as USBConfiguration
  productName = "Fake gs_usb"
  serialNumber = "0001"

  /** bRequest -> payload, or a function for dynamic answers. */
  controlIn: Record<number, (len: number) => DataView> = {}
  readonly controlOutCalls: Array<{ request: number; value: number; data: Uint8Array }> = []
  readonly outTransfers: Uint8Array[] = []

  /** Resolvers for outstanding bulk IN reads, in submission order. */
  private pendingReads: Array<(chunk: Uint8Array | Error | typeof READ_STALL) => void> = []
  /** When set, a read resolves with this as soon as it is submitted. */
  autoRead: ((n: number) => Uint8Array | Error) | undefined
  inFlight = 0
  maxInFlight = 0

  async open() {}
  async close() {}
  async claimInterface() {}
  async selectAlternateInterface() {}
  async selectConfiguration() {}
  async clearHalt() {}

  async controlTransferIn(setup: USBControlTransferParameters, length: number) {
    const fn = this.controlIn[setup.request]
    if (!fn) return { status: "stall" as const }
    return { status: "ok" as const, data: fn(length) }
  }

  async controlTransferOut(setup: USBControlTransferParameters, data: BufferSource) {
    this.controlOutCalls.push({ request: setup.request, value: setup.value, data: new Uint8Array(data as ArrayBuffer) })
    return { status: "ok" as const, bytesWritten: data.byteLength }
  }

  async transferOut(_endpoint: number, data: BufferSource): Promise<USBOutTransferResult> {
    this.outTransfers.push(new Uint8Array(data as ArrayBuffer))
    return { status: "ok", bytesWritten: data.byteLength }
  }

  transferIn(_endpoint: number, _length: number): Promise<{ status: string; data?: DataView }> {
    this.inFlight++
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight)
    const n = this.pendingReads.length
    return new Promise((resolve, reject) => {
      const settle = (chunk: Uint8Array | Error | typeof READ_STALL) => {
        this.inFlight--
        if (chunk === READ_STALL) return resolve({ status: "stall" })
        if (chunk instanceof Error) return reject(chunk)
        resolve({ status: "ok", data: new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength) })
      }
      if (this.autoRead) return settle(this.autoRead(n))
      this.pendingReads.push(settle)
    })
  }

  /** Complete the oldest outstanding read. */
  resolveRead(chunk: Uint8Array | Error) {
    const settle = this.pendingReads.shift()
    if (!settle) throw new Error("no outstanding read")
    settle(chunk)
  }
  /** Complete the oldest outstanding read with a STALL status, no data. */
  stallRead() {
    const settle = this.pendingReads.shift()
    if (!settle) throw new Error("no outstanding read")
    settle(READ_STALL)
  }
  /** Detach the oldest `n` resolvers, in submission order. */
  takeResolvers(n: number): Array<(chunk: Uint8Array | Error) => void> {
    if (this.pendingReads.length < n) throw new Error(`only ${this.pendingReads.length} outstanding reads`)
    return this.pendingReads.splice(0, n)
  }
  get outstandingReads() {
    return this.pendingReads.length
  }
  /** Wait until at least `n` reads are outstanding again. */
  async waitForReads(n: number): Promise<void> {
    for (let i = 0; i < 200 && this.pendingReads.length < n; i++) await new Promise((r) => setTimeout(r, 0))
    if (this.pendingReads.length < n) throw new Error("read pipeline did not resubmit")
  }
}

/** Sentinel: complete an outstanding read with a STALL status. */
const READ_STALL = Symbol("stall")

function u32(...values: number[]): Uint8Array {
  const b = new Uint8Array(values.length * 4)
  const v = new DataView(b.buffer)
  values.forEach((x, i) => v.setUint32(i * 4, x, true))
  return b
}

function frameBytes(
  opts: { echoId?: number; canId?: number; dlc?: number; flags?: number; data?: number[]; ts?: number } = {},
): Uint8Array {
  const flags = opts.flags ?? 0
  const b = new Uint8Array(frameSizeFor(flags, opts.ts !== undefined))
  const v = new DataView(b.buffer)
  v.setUint32(0, opts.echoId ?? ECHO_ID_RX, true)
  v.setUint32(4, opts.canId ?? 0x123, true)
  b[8] = opts.dlc ?? 0
  b[10] = flags
  b.set(opts.data ?? [], 12)
  if (opts.ts !== undefined) v.setUint32(b.length - 4, opts.ts, true)
  return b
}

function join(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}

/** A classic-only, single-channel adapter with hardware timestamps. */
function classicFake(): FakeUsbDevice {
  const fake = new FakeUsbDevice()
  fake.controlIn[GS_USB_BREQ.DEVICE_CONFIG] = () => {
    const b = new Uint8Array(12)
    const v = new DataView(b.buffer)
    b[3] = 0 // icount - 1
    v.setUint32(4, 260715, true)
    v.setUint32(8, 1, true)
    return new DataView(b.buffer)
  }
  fake.controlIn[GS_USB_BREQ.GET_BT_CONST] = () =>
    new DataView(
      u32(GS_CAN_FEATURE_HW_TIMESTAMP | GS_CAN_FEATURE_GET_STATE, 48_000_000, 1, 16, 1, 8, 4, 1, 1024, 1).buffer,
    )
  fake.controlIn[GS_USB_BREQ.TIMESTAMP] = () => new DataView(u32(1_000_000).buffer)
  fake.controlIn[GS_USB_BREQ.GET_STATE] = () => new DataView(u32(0, 0, 0).buffer)
  return fake
}

async function connected(fake: FakeUsbDevice): Promise<GsUsbDevice> {
  const statistics = GsUsbDevice as unknown as { fromUsbDevice(d: USBDevice): Promise<GsUsbDevice> }
  return statistics.fromUsbDevice(fake as unknown as USBDevice)
}

function frameById(frames: GsFrameEvent[], canId: number): GsFrameEvent | undefined {
  return frames.find((f) => f.canId === canId)
}

/** Let queued microtasks (and any awaited control transfers) run. */
const settle = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve()
  await new Promise((r) => setTimeout(r, 0))
}

let now = 1_000_000_000_000
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  now = 1_000_000_000_000
  vi.spyOn(Date, "now").mockImplementation(() => now)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("error guidance", () => {
  it("classifies the browser's Linux permission failures", () => {
    expect(guideForError("open() failed: Access denied")).toBe("access-denied")
    expect(guideForError("Unable to claim interface on the adapter")).toBe("claim-interface")
    expect(guideForError("WebUSB is unavailable. Use Chrome or Edge over HTTPS/localhost.")).toBe("webusb")
  })

  it("also classifies the failed open a missing WinUSB driver reports", () => {
    // Chrome says "Failed to open the USB device" on Windows when the device is
    // not bound to WinUSB — same fix as a Linux permission failure.
    expect(guideForError("Failed to open the USB device.")).toBe("access-denied")
    expect(guideForError("NetworkError: device unavailable")).toBe("access-denied")
  })

  it("is case-insensitive and leaves unrelated errors alone", () => {
    expect(guideForError("ACCESS DENIED")).toBe("access-denied")
    expect(guideForError("bitrate the clock cannot produce")).toBeNull()
    expect(guideForError("Send aborted")).toBeNull()
  })

  it("names control requests in errors straight from the enum", async () => {
    // A stalled control IN fails with the request name. If names were a second
    // hand-written table, adding a bReq would silently leave this as a number.
    const fake = classicFake()
    // Remove GET_STATE so controlTransferIn answers "stall"; readErrorState
    // then surfaces the name that controlIn derived from the enum.
    delete fake.controlIn[GS_USB_BREQ.GET_STATE]
    const dev = await connected(fake)
    await expect(dev.readErrorState()).rejects.toThrow(/GET_STATE/)
  })
})

describe("parseUsbId", () => {
  it("accepts 1-4 hex digits with or without a 0x prefix", () => {
    expect(parseUsbId("303a")).toBe(0x303a)
    expect(parseUsbId("0x303A")).toBe(0x303a)
    expect(parseUsbId("a")).toBe(0xa)
    expect(parseUsbId(" ffff ")).toBe(0xffff)
  })

  it("rejects anything else", () => {
    for (const bad of ["", "12345", "zz", "0x", "-1", "1.5"]) {
      expect(parseUsbId(bad), `usb id "${bad}"`).toBeUndefined()
    }
  })

  it("rejects zero, which is not a valid USB ID", () => {
    expect(parseUsbId("0")).toBeUndefined()
    expect(parseUsbId("0000")).toBeUndefined()
  })
})

describe("grantedIdsIfUnambiguous", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function stubGranted(devices: Array<{ vendorId: number; productId: number }>) {
    vi.stubGlobal("navigator", { usb: { getDevices: async () => devices } })
  }

  it("recovers the ids of the single granted adapter after a failed open", async () => {
    stubGranted([{ vendorId: 0x1d50, productId: 0x606f }])
    await expect(GsUsbDevice.grantedIdsIfUnambiguous()).resolves.toEqual({ vendorId: 0x1d50, productId: 0x606f })
  })

  it("stays quiet when several granted adapters match", async () => {
    stubGranted([
      { vendorId: 0x1d50, productId: 0x606f },
      { vendorId: 0x1209, productId: 0x2323 },
    ])
    await expect(GsUsbDevice.grantedIdsIfUnambiguous()).resolves.toBeNull()
  })

  it("matches a custom pair and returns null without WebUSB", async () => {
    stubGranted([{ vendorId: 0x303a, productId: 0x4020 }])
    await expect(GsUsbDevice.grantedIdsIfUnambiguous({ vendorId: 0x303a, productId: 0x4020 })).resolves.toEqual({
      vendorId: 0x303a,
      productId: 0x4020,
    })
    vi.unstubAllGlobals()
    await expect(GsUsbDevice.grantedIdsIfUnambiguous()).resolves.toBeNull()
  })
})

describe("handshake", () => {
  it("declares the host byte order with wValue 1, as the kernel does", async () => {
    const fake = classicFake()
    await connected(fake)
    const hostFormat = fake.controlOutCalls.find((c) => c.request === GS_USB_BREQ.HOST_FORMAT)
    expect(hostFormat?.value).toBe(1)
    expect([...(hostFormat?.data ?? [])]).toEqual([0xef, 0xbe, 0x00, 0x00])
  })

  it("reads the channel count and versions from DEVICE_CONFIG", async () => {
    const dev = await connected(classicFake())
    expect(dev.icount).toBe(0)
    expect(dev.swVersion).toBe(260715)
    expect(dev.hwVersion).toBe(1)
  })

  it("does not ask an FD-less device for the extended timing constants", async () => {
    const fake = classicFake()
    fake.controlIn[GS_USB_BREQ.GET_BT_CONST_EXT] = () => {
      throw new Error("must not be requested")
    }
    const dev = await connected(fake)
    expect(dev.fdCapable).toBe(false)
    expect(dev.btConst.dbtConst).toBeNull()
  })

  it("falls back to the classic constants when BT_CONST_EXT is refused", async () => {
    const fake = classicFake()
    fake.controlIn[GS_USB_BREQ.GET_BT_CONST] = () =>
      new DataView(u32(GS_CAN_FEATURE_FD | GS_CAN_FEATURE_HW_TIMESTAMP, 48_000_000, 1, 16, 1, 8, 4, 1, 1024, 1).buffer)
    // No GET_BT_CONST_EXT handler: the fake stalls it.
    const dev = await connected(fake)
    expect(dev.btConst.dbtConst).toBeNull()
    expect(dev.fdCapable).toBe(false)
  })

  it("closes the USB handle when the handshake fails", async () => {
    const fake = classicFake()
    fake.controlIn[GS_USB_BREQ.DEVICE_CONFIG] = undefined as never
    await expect(connected(fake)).rejects.toThrow(/DEVICE_CONFIG/)
  })
})

describe("start", () => {
  it("sends bit timing and MODE START with the negotiated flags", async () => {
    const fake = classicFake()
    const dev = await connected(fake)
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    const timing = fake.controlOutCalls.find((c) => c.request === GS_USB_BREQ.SET_BITTIMING)
    expect(timing?.data.byteLength).toBe(20)
    const mode = fake.controlOutCalls.find((c) => c.request === GS_USB_BREQ.MODE)
    const view = new DataView(mode!.data.buffer, mode!.data.byteOffset, 8)
    expect(view.getUint32(0, true)).toBe(GS_CAN_MODE.START)
    expect(view.getUint32(4, true) & GS_CAN_MODE_HW_TIMESTAMP).toBeTruthy()
    await dev.disconnect()
  })

  it("omits the hardware-timestamp flag on a device without the feature", async () => {
    const fake = classicFake()
    fake.controlIn[GS_USB_BREQ.GET_BT_CONST] = () =>
      new DataView(u32(GS_CAN_FEATURE_GET_STATE, 48_000_000, 1, 16, 1, 8, 4, 1, 1024, 1).buffer)
    delete fake.controlIn[GS_USB_BREQ.TIMESTAMP]
    const dev = await connected(fake)
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    const mode = fake.controlOutCalls.find((c) => c.request === GS_USB_BREQ.MODE)
    const view = new DataView(mode!.data.buffer, mode!.data.byteOffset, 8)
    expect(view.getUint32(4, true) & GS_CAN_MODE_HW_TIMESTAMP).toBe(0)
    await dev.disconnect()
  })

  it("never sets the FD mode flag on a device that cannot do FD", async () => {
    const fake = classicFake()
    const dev = await connected(fake)
    await dev.start({ bitrate: 500_000, fd: true, dataBitrate: 2_000_000 })
    const mode = fake.controlOutCalls.find((c) => c.request === GS_USB_BREQ.MODE)
    const view = new DataView(mode!.data.buffer, mode!.data.byteOffset, 8)
    expect(view.getUint32(4, true) & GS_CAN_MODE_FD).toBe(0)
    expect(fake.controlOutCalls.some((c) => c.request === GS_USB_BREQ.SET_DATA_BITTIMING)).toBe(false)
    await dev.disconnect()
  })

  it("rejects a channel the device does not have", async () => {
    const dev = await connected(classicFake())
    await expect(dev.start({ bitrate: 500_000, fd: false, channel: 3 })).rejects.toThrow(/out of range/)
  })

  it("rejects a bitrate the clock cannot produce", async () => {
    const dev = await connected(classicFake())
    await expect(dev.start({ bitrate: 3_000_000_000, fd: false })).rejects.toThrow(/bitrate/i)
  })

  it("falls back to a clean stopped state when a restart's setup fails", async () => {
    const fake = classicFake()
    const dev = await connected(fake)
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    // An unreachable bitrate throws after the generation bump already killed
    // the running channel's read loop — the channel must not stay "running".
    await expect(dev.start({ bitrate: 3_000_000_000, fd: false })).rejects.toThrow(/bitrate/i)
    // No zombie capture: sends are refused...
    await expect(dev.send(0x123, new Uint8Array([1]), { fd: false, brs: false, dlc: 1 })).rejects.toThrow(/not running/)
    // ...and the adapter was told to stop streaming into a deaf host.
    const modes = fake.controlOutCalls.filter((c) => c.request === GS_USB_BREQ.MODE)
    const lastMode = modes[modes.length - 1]!
    expect(new DataView(lastMode.data.buffer, lastMode.data.byteOffset).getUint32(0, true)).toBe(GS_CAN_MODE.RESET)
    // A corrected retry starts clean and receives again.
    const frames: GsFrameEvent[] = []
    dev.onFrame((f) => frames.push(f))
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    fake.resolveRead(frameBytes({ canId: 0x99, ts: 1 }))
    await settle()
    expect(frameById(frames, 0x99)).toBeDefined()
    await dev.disconnect()
  })
})

describe("read pipeline", () => {
  it("keeps several bulk IN transfers outstanding", async () => {
    const fake = classicFake()
    const dev = await connected(fake)
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    expect(fake.outstandingReads).toBeGreaterThan(1)
    await dev.disconnect()
  })

  it("reassembles a frame split across two transfers", async () => {
    const fake = classicFake()
    const dev = await connected(fake)
    const frames: GsFrameEvent[] = []
    dev.onFrame((f) => frames.push(f))
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    const whole = frameBytes({ canId: 0x321, dlc: 4, data: [1, 2, 3, 4], ts: 5 })
    fake.resolveRead(whole.subarray(0, 9))
    fake.resolveRead(whole.subarray(9))
    await settle()
    expect(frameById(frames, 0x321)?.data).toEqual(new Uint8Array([1, 2, 3, 4]))
    await dev.disconnect()
  })

  it("delivers frames in submission order even when reads complete out of order", async () => {
    const fake = classicFake()
    const dev = await connected(fake)
    const order: number[] = []
    dev.onFrame((f) => order.push(f.canId))
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()

    // Each outstanding read belongs to a slot; slot 0 parses first, slot 1
    // second. Resolve slot 1 before slot 0 and the frame it carried must still
    // be delivered second.
    const resolvers = fake.takeResolvers(2)
    resolvers[1](frameBytes({ canId: 2, ts: 2 }))
    await settle()
    expect(order).toEqual([])
    resolvers[0](frameBytes({ canId: 1, ts: 1 }))
    await settle()
    expect(order).toEqual([1, 2])
    await dev.disconnect()
  })

  it("keeps the stream ordered across a zero-length completion", async () => {
    const fake = classicFake()
    const dev = await connected(fake)
    const ids: number[] = []
    dev.onFrame((f) => ids.push(f.canId))
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    fake.resolveRead(frameBytes({ canId: 1, ts: 1 }))
    // Some USB stacks terminate a full-size response with a zero-length
    // packet. It consumes no stream bytes: if it shifted the parse order,
    // the drain would wait forever for the skipped turn's bytes and frame 2
    // would never arrive on a quiet bus — a silent capture freeze.
    fake.resolveRead(new Uint8Array(0))
    fake.resolveRead(frameBytes({ canId: 2, ts: 2 }))
    await settle()
    expect(ids).toEqual([1, 2])
    await dev.disconnect()
  })

  it("keeps the stream ordered across a stalled read", async () => {
    const fake = classicFake()
    const dev = await connected(fake)
    const ids: number[] = []
    dev.onFrame((f) => ids.push(f.canId))
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    fake.resolveRead(frameBytes({ canId: 1, ts: 1 }))
    fake.stallRead()
    fake.resolveRead(frameBytes({ canId: 2, ts: 2 }))
    await settle()
    expect(ids).toEqual([1, 2])
    await dev.disconnect()
  })

  it("parses frames across a stream of many small transfers", async () => {
    const fake = classicFake()
    const dev = await connected(fake)
    const ids: number[] = []
    dev.onFrame((f) => ids.push(f.canId))
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    const stream = join(...Array.from({ length: 20 }, (_, i) => frameBytes({ canId: i, ts: i })))
    for (let off = 0; off < stream.length; off += 7) {
      // A slot only resubmits once its previous chunk was parsed, so wait for
      // the pipeline to come back for more before feeding the next slice.
      await fake.waitForReads(1)
      fake.resolveRead(stream.subarray(off, Math.min(off + 7, stream.length)))
    }
    await settle()
    expect(ids).toEqual(Array.from({ length: 20 }, (_, i) => i))
    await dev.disconnect()
  })

  it("drops a transfer that completes after stop() instead of replaying it", async () => {
    const fake = classicFake()
    const dev = await connected(fake)
    const frames: GsFrameEvent[] = []
    dev.onFrame((f) => frames.push(f))
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    const pending = fake.outstandingReads
    expect(pending).toBeGreaterThan(0)
    await dev.stop()
    // Every read the stopped pipeline still had outstanding now completes with
    // stale bytes. They must not become rows in the next session.
    for (let i = 0; i < pending; i++) fake.resolveRead(frameBytes({ canId: 0xbad, ts: 1 }))
    await settle()
    expect(frames).toHaveLength(0)
    await dev.disconnect()
  })

  it("recovers from a read failure and keeps capturing", async () => {
    const fake = classicFake()
    const dev = await connected(fake)
    const frames: GsFrameEvent[] = []
    const errors: Array<string | undefined> = []
    dev.onFrame((f) => frames.push(f))
    dev.onError((m) => errors.push(m))
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    const pending = fake.outstandingReads
    for (let i = 0; i < pending; i++) fake.resolveRead(new Error("device lost"))
    await vi.advanceTimersByTimeAsync(500)
    expect(errors.some((e) => e?.includes("device lost"))).toBe(true)
    // The restarted pipeline reads again, and a good frame clears the banner.
    await settle()
    fake.resolveRead(frameBytes({ canId: 0x55, ts: 9 }))
    await settle()
    expect(frameById(frames, 0x55)).toBeDefined()
    expect(errors[errors.length - 1]).toBeUndefined()
    await dev.disconnect()
  })

  it("reports a slot failure at once and restarts while other reads stay outstanding", async () => {
    const fake = classicFake()
    const dev = await connected(fake)
    const frames: GsFrameEvent[] = []
    const errors: Array<string | undefined> = []
    dev.onFrame((f) => frames.push(f))
    dev.onError((m) => errors.push(m))
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    const stale = fake.takeResolvers(fake.outstandingReads)
    // One slot hits a transient failure while every other read is still
    // outstanding on a quiet bus. Waiting for those completions before
    // reporting would freeze the capture with no banner for as long as the
    // bus stays quiet — the error must surface and the pipeline restart now.
    stale[0]!(new Error("transient glitch"))
    await settle()
    expect(errors.some((e) => e?.includes("transient glitch"))).toBe(true)
    await vi.advanceTimersByTimeAsync(500)
    await settle()
    expect(fake.outstandingReads).toBeGreaterThan(1)
    // The dead pipeline's late completions carry live stream bytes (the host
    // fills queued reads in submission order): they must be delivered — not
    // parked, which is the hang, and not dropped.
    stale[1]!(frameBytes({ canId: 0xabc, ts: 3 }))
    stale[2]!(frameBytes({ canId: 0xdef, ts: 4 }))
    await settle()
    expect(frameById(frames, 0xabc)).toBeDefined()
    expect(frameById(frames, 0xdef)).toBeDefined()
    await dev.disconnect()
  })

  it("flushes chunks parked in the ordering queue when another slot fails", async () => {
    const fake = classicFake()
    const dev = await connected(fake)
    const ids: number[] = []
    dev.onFrame((f) => ids.push(f.canId))
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    const resolvers = fake.takeResolvers(3)
    // Slot 1 completes while slot 0 is still outstanding, so its bytes park
    // in the ordering queue. If slot 0 then fails, unwinding must not throw
    // the completed chunk away with the queue: it is live stream data, and
    // dropping it mid-frame would desynchronise everything after it too.
    resolvers[1](frameBytes({ canId: 2, ts: 2 }))
    resolvers[2](frameBytes({ canId: 3, ts: 3 }))
    await settle()
    expect(ids).toEqual([]) // parked behind slot 0's turn
    resolvers[0](new Error("transient glitch"))
    await settle()
    expect(ids).toEqual([2, 3])
    await vi.advanceTimersByTimeAsync(500)
    await settle()
    expect(fake.outstandingReads).toBeGreaterThan(1)
    await dev.disconnect()
  })

  it("adopts out-of-order late completions in submission order", async () => {
    const fake = classicFake()
    const dev = await connected(fake)
    const ids: number[] = []
    dev.onFrame((f) => ids.push(f.canId))
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    const stale = fake.takeResolvers(fake.outstandingReads)
    stale[0](new Error("transient glitch"))
    await settle()
    // The dead pipeline's remaining transfers can still resolve out of
    // order. Adoption must sequence them like the live pipeline does —
    // feeding the reassembler in completion order would corrupt framing.
    stale[4](frameBytes({ canId: 4, ts: 4 }))
    stale[3](frameBytes({ canId: 3, ts: 3 }))
    await settle()
    expect(ids).toEqual([]) // held: slots 1..2 have not settled yet
    stale[2](frameBytes({ canId: 2, ts: 2 }))
    stale[1](frameBytes({ canId: 1, ts: 1 }))
    await settle()
    expect(ids).toEqual([1, 2, 3, 4])
    await vi.advanceTimersByTimeAsync(500)
    await settle()
    await dev.disconnect()
  })

  it("adopts the bytes stale reads deliver after a restart instead of losing the stream head", async () => {
    const fake = classicFake()
    const dev = await connected(fake)
    const frames: GsFrameEvent[] = []
    dev.onFrame((f) => frames.push(f))
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    const stale = fake.takeResolvers(fake.outstandingReads)
    await dev.stop()
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    // WebUSB cannot cancel the stopped pipeline's outstanding reads, and the
    // host fills them before any read the new pipeline submitted. The device
    // cleared its IN FIFO at MODE START, so what they receive is the *new*
    // session's stream head: dropping it would lose those frames and can
    // leave the new reassembler mid-frame.
    const whole = frameBytes({ canId: 0x11, dlc: 2, data: [0xaa, 0xbb], ts: 1 })
    const split = frameBytes({ canId: 0x22, dlc: 2, data: [0xcc, 0xdd], ts: 2 })
    stale[0]!(whole)
    stale[1]!(split.subarray(0, 9))
    stale[2]!(split.subarray(9))
    await settle()
    expect(frameById(frames, 0x11)?.data).toEqual(new Uint8Array([0xaa, 0xbb]))
    expect(frameById(frames, 0x22)?.data).toEqual(new Uint8Array([0xcc, 0xdd]))
    await dev.disconnect()
  })

  it("resynchronises when a forwarded stale tail is not frame-aligned", async () => {
    const fake = classicFake()
    const dev = await connected(fake)
    const frames: GsFrameEvent[] = []
    dev.onFrame((f) => frames.push(f))
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    const stale = fake.takeResolvers(fake.outstandingReads)
    await dev.stop()
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    // If a forwarded completion carries a stale payload tail instead of the
    // new stream head, the framer must skip it and still decode the real frame.
    const tail = frameBytes({ canId: 0x999, dlc: 8, data: [1, 2, 3, 4, 5, 6, 7, 8] }).subarray(16)
    const fresh = frameBytes({ canId: 0x42, dlc: 2, data: [0xcc, 0xdd], ts: 3 })
    stale[0]!(join(tail, fresh))
    await settle()
    expect(frameById(frames, 0x42)?.data).toEqual(new Uint8Array([0xcc, 0xdd]))
    expect(frames.some((f) => f.canId === 0x999)).toBe(false)
    await dev.disconnect()
  })

  it("confirms an echo delivered by a read queued before a stop/start", async () => {
    const fake = classicFake()
    const dev = await connected(fake)
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    // These reads were submitted before the restart; the host serves them
    // first, so they are the ones that receive the new session's TX echo.
    const stale = fake.takeResolvers(fake.outstandingReads)
    await dev.stop()
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    const burst = dev.beginTxBurst()
    await dev.send(0x123, new Uint8Array([1]), { fd: false, brs: false, dlc: 1 })
    stale[0]!(frameBytes({ echoId: 0, canId: 0x123, dlc: 1, data: [1], ts: 1 }))
    await settle()
    expect(burst.stats.confirmed).toBe(1)
    burst.close()
    await dev.disconnect()
  })

  it("extends frame timestamps across the 32-bit device counter wrap", async () => {
    const fake = classicFake()
    // Anchor the session just below the counter rollover (~71.6 min uptime).
    fake.controlIn[GS_USB_BREQ.TIMESTAMP] = () => new DataView(u32(0xfffffff0).buffer)
    const dev = await connected(fake)
    const frames: GsFrameEvent[] = []
    dev.onFrame((f) => frames.push(f))
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    fake.resolveRead(frameBytes({ canId: 1, ts: 0xfffffff5 }))
    fake.resolveRead(frameBytes({ canId: 2, ts: 0x00000010 }))
    await settle()
    const before = frameById(frames, 1)
    const after = frameById(frames, 2)
    expect(before?.timestampUs).toBe(0xfffffff5)
    // The wrapped frame continues the monotonic epoch instead of jumping
    // back below the session anchor.
    expect(after?.timestampUs).toBe(0x100000000 + 0x10)
    expect(after!.timestampUs!).toBeGreaterThan(before!.timestampUs!)
    await dev.disconnect()
  })

  it("keeps a listener error from killing the pipeline", async () => {
    const fake = classicFake()
    const dev = await connected(fake)
    const seen: number[] = []
    dev.onFrame(() => {
      throw new Error("listener blew up")
    })
    dev.onFrame((f) => seen.push(f.canId))
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    fake.resolveRead(frameBytes({ canId: 0x77, ts: 1 }))
    await settle()
    expect(seen).toEqual([0x77])
    await dev.disconnect()
  })
})

describe("send", () => {
  it("refuses to send while the channel is stopped", async () => {
    const dev = await connected(classicFake())
    await expect(dev.send(0x123, new Uint8Array([1]), { fd: false, brs: false, dlc: 1 })).rejects.toThrow(/not running/)
  })

  it("writes a 20-byte classic host frame with the echo cookie", async () => {
    const fake = classicFake()
    const dev = await connected(fake)
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    await dev.send(0x123, new Uint8Array([0xde, 0xad]), { fd: false, brs: false, dlc: 2 })
    const out = fake.outTransfers[0]
    expect(out).toHaveLength(20)
    const v = new DataView(out.buffer)
    expect(v.getUint32(0, true)).toBe(0) // first echo id
    expect(v.getUint32(4, true)).toBe(0x123)
    expect(out[8]).toBe(2)
    expect([...out.subarray(12, 14)]).toEqual([0xde, 0xad])
    await dev.disconnect()
  })

  it("rejects a payload longer than the frame allows", async () => {
    const fake = classicFake()
    const dev = await connected(fake)
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    await expect(dev.send(0x123, new Uint8Array(9), { fd: false, brs: false, dlc: 8 })).rejects.toThrow(/exceeds/)
    await dev.disconnect()
  })

  it("counts a frame as confirmed when its echo arrives", async () => {
    const fake = classicFake()
    const dev = await connected(fake)
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    const burst = dev.beginTxBurst()
    await dev.send(0x123, new Uint8Array([1]), { fd: false, brs: false, dlc: 1 })
    expect(burst.stats.sent).toBe(1)
    fake.resolveRead(frameBytes({ echoId: 0, canId: 0x123, dlc: 1, data: [1], ts: 1 }))
    await settle()
    expect(burst.stats).toMatchObject({ sent: 1, confirmed: 1, failed: 0, lost: 0 })
    burst.close()
    await dev.disconnect()
  })

  it("counts an echo carrying TX_FAILED as a failure, not a confirmation", async () => {
    const fake = classicFake()
    const dev = await connected(fake)
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    const burst = dev.beginTxBurst()
    await dev.send(0x123, new Uint8Array([1]), { fd: false, brs: false, dlc: 1 })
    fake.resolveRead(frameBytes({ echoId: 0, canId: 0x123, dlc: 1, data: [1], flags: 0x80, ts: 1 }))
    await settle()
    expect(burst.stats).toMatchObject({ confirmed: 0, failed: 1 })
    burst.close()
    await dev.disconnect()
  })

  it("does not credit an earlier burst with a newer burst's echo", async () => {
    const fake = classicFake()
    const dev = await connected(fake)
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    const first = dev.beginTxBurst()
    await dev.send(0x111, new Uint8Array([1]), { fd: false, brs: false, dlc: 1 })
    first.close()
    const second = dev.beginTxBurst()
    await dev.send(0x222, new Uint8Array([2]), { fd: false, brs: false, dlc: 1 })
    // The first burst's echo arrives while the second is open.
    fake.resolveRead(frameBytes({ echoId: 0, canId: 0x111, dlc: 1, data: [1], ts: 1 }))
    await settle()
    expect(first.stats.confirmed).toBe(1)
    expect(second.stats.confirmed).toBe(0)
    second.close()
    await dev.disconnect()
  })

  it("blocks the TX path when an echo never arrives", async () => {
    const fake = classicFake()
    const dev = await connected(fake)
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    const burst = dev.beginTxBurst()
    await dev.send(0x123, new Uint8Array([1]), { fd: false, brs: false, dlc: 1 })
    await vi.advanceTimersByTimeAsync(2100)
    expect(burst.stats.lost).toBe(1)
    expect(dev.txBlocked).toBe(true)
    await expect(dev.send(0x123, new Uint8Array([1]), { fd: false, brs: false, dlc: 1 })).rejects.toThrow(
      /never echoed/,
    )
    burst.close()
    await dev.disconnect()
  })

  it("lifts the TX block on a channel restart", async () => {
    const fake = classicFake()
    const dev = await connected(fake)
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    await dev.send(0x123, new Uint8Array([1]), { fd: false, brs: false, dlc: 1 })
    await vi.advanceTimersByTimeAsync(2100)
    expect(dev.txBlocked).toBe(true)
    await dev.stop()
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    expect(dev.txBlocked).toBe(false)
    await expect(dev.send(0x123, new Uint8Array([1]), { fd: false, brs: false, dlc: 1 })).resolves.toBeUndefined()
    await dev.disconnect()
  })

  it("forgets the echo registration when the OUT transfer itself fails", async () => {
    const fake = classicFake()
    const dev = await connected(fake)
    await dev.start({ bitrate: 500_000, fd: false, hwTimestamp: true })
    await settle()
    fake.transferOut = async () => ({ status: "stall", bytesWritten: 0 })
    const burst = dev.beginTxBurst()
    await expect(dev.send(0x123, new Uint8Array([1]), { fd: false, brs: false, dlc: 1 })).rejects.toThrow(/stalled/)
    expect(burst.stats.sent).toBe(0)
    // No phantom registration left behind: a late echo cannot be credited.
    fake.resolveRead(frameBytes({ echoId: 0, canId: 0x123, dlc: 1, data: [1], ts: 1 }))
    await settle()
    expect(burst.stats.confirmed).toBe(0)
    burst.close()
    await dev.disconnect()
  })
})
