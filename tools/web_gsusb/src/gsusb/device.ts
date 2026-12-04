/**
 * WebUSB driver for gs_usb (candleLight) compatible USB-CAN adapters.
 *
 * Handshake mirrors Linux drivers/net/can/usb/gs_usb.c and the esp-idf
 * `usb_twai_adapter` firmware (main/gs_usb.h):
 *   HOST_FORMAT -> DEVICE_CONFIG -> GET_BT_CONST(_EXT) -> SET_BITTIMING
 *   [SET_DATA_BITTIMING] -> MODE START/RESET -> bulk IN/OUT gs_host_frame
 */

import {
  CAN_DLC_TO_LEN,
  ECHO_ID_RX,
  GS_CAN_FLAG_TX_FAILED,
  GS_CAN_FEATURE_FD,
  GS_CAN_FEATURE_HW_TIMESTAMP,
  GS_CAN_FLAG_FD,
  GS_CAN_MODE,
  GS_CAN_MODE_FD,
  GS_CAN_MODE_HW_TIMESTAMP,
  GS_CAN_MODE_LOOP_BACK,
  GS_CAN_MODE_LISTEN_ONLY,
  GS_CAN_MODE_ONE_SHOT,
  GS_CAN_MODE_PRESUME_ACK,
  GS_CAN_MODE_TRIPLE_SAMPLE,
  GS_USB_BREQ,
  GS_HOST_FRAME_CLASSIC_SIZE,
  GS_HOST_FRAME_FD_SIZE,
  GS_HOST_FRAME_FD_TS_SIZE,
  GS_HOST_FRAME_HEADER_SIZE,
} from "./protocol"

/** Maximum accepted deviation from the requested bitrate. */
const MAX_BITRATE_ERROR = 0.01
/** Conventional CAN sample-point window. Outside it, phase tolerance suffers. */
const SAMPLE_POINT_MIN = 70
const SAMPLE_POINT_MAX = 90

/**
 * Outstanding un-echoed TX cap. Every gs_usb adapter echoes a host frame once
 * its bus transaction is over; keeping a bounded window of un-echoed frames
 * applies backpressure at bus speed, so the adapter's TX pool can never
 * silently overflow. Same principle as the Linux gs_usb echo contexts.
 */
const MAX_TX_IN_FLIGHT = 16
/**
 * An outstanding echo is declared lost after this long: the adapter dropped
 * the frame without echoing it, or keeps retrying it on a broken bus forever.
 * A lost echo suspends the TX path (see `txBlocked`) — the hardware may still
 * own that slot, so it cannot be handed back to the window.
 */
const ECHO_TIMEOUT_MS = 2000
/** Why sending stops after an echo went missing, and how to get it back. */
const TX_SUSPENDED_MSG =
  "A sent frame was never echoed — the adapter may still be retransmitting it, so its TX slot cannot be reused. Restart the channel before sending again."

/** Names control requests in user-facing errors instead of raw bReq numbers. */
const BREQ_NAMES: Record<number, string> = {
  0: "HOST_FORMAT",
  1: "SET_BITTIMING",
  2: "MODE",
  3: "BERR",
  4: "GET_BT_CONST",
  5: "DEVICE_CONFIG",
  6: "TIMESTAMP",
  7: "IDENTIFY",
  8: "GET_USER_ID",
  9: "SET_USER_ID",
  10: "SET_DATA_BITTIMING",
  11: "GET_BT_CONST_EXT",
  12: "SET_TERMINATION",
  13: "GET_TERMINATION",
  14: "GET_STATE",
  15: "SET_FILTER",
  16: "GET_FILTER",
}

function breqName(breq: GS_USB_BREQ): string {
  return BREQ_NAMES[breq] ?? `control request ${breq}`
}

/** IN-stream reassembly state owned by one read loop / configuration. */
interface ReadSession {
  hwTs: boolean
  /** trailing bytes of an incomplete frame, prepended to the next read */
  carry: Uint8Array
}

/** A pre-anchor chunk tagged with the framing it was received under. */
interface PendingChunk {
  bytes: Uint8Array
  session: ReadSession
}

/** One handed-off frame waiting for its echo. */
interface TxRegistration {
  /** loss-timeout handle */
  timer: number
  /** burst that sent it, so a late echo is attributed to its own burst */
  burst: BurstState | null
}

/**
 * Read a run of little-endian u32s from a DataView. Unlike slicing the backing
 * ArrayBuffer this stays correct when the view has a non-zero byteOffset.
 */
function readU32Array(view: DataView, byteOffset: number, count: number): Uint32Array {
  const out = new Uint32Array(count)
  for (let i = 0; i < count; i++) out[i] = view.getUint32(byteOffset + i * 4, true)
  return out
}

/**
 * USB VID/PID pairs the Linux `gs_usb` driver binds. A custom pair from
 * menuconfig is added by the caller; it is not hardcoded here.
 */
export const KERNEL_GS_USB_DEVICES: ReadonlyArray<{ vendorId: number; productId: number }> = [
  { vendorId: 0x1d50, productId: 0x606f }, // Geschwister Schneider / candleLight
  { vendorId: 0x1209, productId: 0x2323 }, // candleLight
]

/** Parse a 1–4 digit hex USB id. Accepts an optional `0x` prefix. */
export function parseUsbId(text: string): number | undefined {
  const hex = text.trim().toLowerCase().replace(/^0x/, "")
  if (!/^[0-9a-f]{1,4}$/.test(hex)) return undefined
  const id = Number.parseInt(hex, 16)
  return id >= 1 && id <= 0xffff ? id : undefined
}

export interface BtConst {
  feature: number
  fclkCan: number
  /** [tseg1_min, tseg1_max, tseg2_min, tseg2_max, sjw_max, brp_min, brp_max, brp_inc] */
  btConst: Uint32Array
  dbtConst: Uint32Array | null
}

export interface BitTiming {
  propSeg: number
  phaseSeg1: number
  phaseSeg2: number
  sjw: number
  brp: number
}

export interface OpenOptions {
  /** CAN channel index on a multi-channel adapter (0-based) */
  channel?: number
  /** arbitration bitrate in bit/s, e.g. 500000 */
  bitrate: number
  /** data-phase bitrate for CAN FD, e.g. 2000000 */
  dataBitrate?: number
  fd: boolean
  listenOnly?: boolean
  loopBack?: boolean
  /** Ignore a missing ACK (TWAI self-test). Does not loop the frame back. */
  presumeAck?: boolean
  oneShot?: boolean
  tripleSample?: boolean
  /** request hardware timestamps from the device */
  hwTimestamp?: boolean
  /**
   * Called once the channel is up and the start-time anchor is known,
   * before any frame is delivered to listeners.
   */
  onStarted?: (anchor: { timestampUs?: number; wallTime: number }) => void
}

export interface GsFrameEvent {
  /** 0 for single-channel adapters */
  channel: number
  /** raw can_id incl. EFF/RTR/ERR flags */
  canId: number
  /** DLC code (0-15), not the byte length */
  dlc: number
  flags: number
  /** payload bytes, already clipped to the DLC length */
  data: Uint8Array
  /** device timestamp in µs when HW_TIMESTAMP was negotiated */
  timestampUs?: number
  /** echo_id: UINT32_MAX for RX, a host cookie for TX confirmations */
  echoId: number
}

export type FrameListener = (frame: GsFrameEvent) => void
/** undefined means the previous USB read error has cleared. */
export type DeviceErrorListener = (message: string | undefined) => void

export interface SendOptions {
  fd: boolean
  brs: boolean
  /** DLC code (0-15) */
  dlc: number
}

/** TX echo accounting: frames handed over and how their echoes resolved. */
export interface TxAckStats {
  /** frames handed to the adapter (transferOut completed) */
  sent: number
  /** echoes received: the frame completed its bus transaction */
  confirmed: number
  /** echoes carrying TX_FAILED: the adapter did not get the frame on the bus */
  failed: number
  /** echoes that never arrived within ECHO_TIMEOUT_MS */
  lost: number
}

/**
 * Echo accounting scoped to one send burst, opened by `beginTxBurst()`. Only
 * frames handed over while the burst was current are counted, so echoes of an
 * earlier burst that are still outstanding resolve into *that* burst: a new
 * one can never inherit confirmations (or failures) it did not cause.
 */
export interface TxBurst {
  /** live counters, updated in place as this burst's echoes resolve */
  readonly stats: TxAckStats
  /** notified once one of this burst's frames is confirmed, failed or lost */
  subscribe(fn: () => void): () => void
  /** stop attributing new sends to this burst */
  close(): void
}

/** Internal state of one open burst. */
interface BurstState {
  stats: TxAckStats
  listeners: Set<() => void>
}

export class GsUsbDevice {
  private stopping = false
  /** Incrementing this invalidates any read loop started under an older value. */
  private generation = 0
  private listeners = new Set<FrameListener>()
  private errorListeners = new Set<DeviceErrorListener>()
  /** Dedupe repeated failures so the UI is not spammed every retry. */
  private lastReadError: string | undefined
  private usbDevice: USBDevice
  private interfaceNumber: number
  private alternateSetting: number
  private endpointIn: USBEndpoint
  private endpointOut: USBEndpoint
  private modeFlags = 0
  /** Channel lifecycle; modeFlags can be zero even while the channel is running. */
  private running = false
  private activeChannel = 0
  private seq = 0
  /** Outstanding TX confirmations: echo_id -> loss timer + owning burst. */
  private txInFlight = new Map<number, TxRegistration>()
  /** Wakeups for send() calls parked on the in-flight window. */
  private txWaiters: Array<() => void> = []
  /** Watchers of the window itself; `waitTxAcks()` uses these to see it drain. */
  private drainListeners = new Set<() => void>()
  /** Burst new sends are attributed to; null outside a send. */
  private currentBurst: BurstState | null = null
  /**
   * Set once an echo was declared lost. The un-echoed window then no longer
   * describes what the hardware is doing — an un-ACKed frame is retransmitted
   * forever (error-passive, not bus-off), so its firmware slot may still be
   * taken. Sends are refused until a channel restart cancels that transmission;
   * releasing the slot on the timeout alone would let the host refill a pool
   * that cannot drain, defeating the in-flight cap.
   */
  private txSuspended = false
  /** Device clock reading (µs) taken at channel start; anchor for relative time. */
  startTimestampUs: number | undefined
  /** Wall clock (ms) taken at channel start; anchor when a device has no HW timestamps. */
  startWallTime: number | undefined
  /**
   * Reassembly state of the running session. A read loop captures its session
   * and only ever parses with that snapshot. A transfer completing after a
   * restart is discarded: it can carry pre-restart bytes, and an equal frame
   * size does not prove which session produced them.
   */
  private session: ReadSession | null = null
  /**
   * Chunks that arrived after the channel was marked running but before the
   * start anchor was published. Each chunk keeps its owning session so a
   * delayed flush cannot re-slice pre-anchor bytes with another stride.
   */
  private preAnchor: PendingChunk[] | null = null
  /** host epoch µs - device µs, from the TIMESTAMP bReq alignment at start */
  private clockOffsetUs: number | undefined
  /** The device's 32-bit µs counter wraps about every 71.6 minutes. */
  private tsEpoch = 0
  private prevRawTs: number | undefined

  btConst: BtConst
  icount: number
  swVersion: number
  hwVersion: number

  private constructor(usbDevice: USBDevice, btConst: BtConst, icount: number, swVersion: number, hwVersion: number) {
    this.usbDevice = usbDevice
    this.btConst = btConst
    this.icount = icount
    this.swVersion = swVersion
    this.hwVersion = hwVersion
    const itf = usbDevice.configuration?.interfaces.find((i) =>
      i.alternates.some((a) => a.endpoints.some((e) => e.direction === "in") && a.endpoints.some((e) => e.direction === "out")),
    )
    if (!itf) throw new Error("No gs_usb interface with bulk IN/OUT endpoints found on this device")
    const alt = itf.alternates.find((a) =>
      a.endpoints.some((e) => e.direction === "in") && a.endpoints.some((e) => e.direction === "out"),
    )!
    const endpointIn = alt.endpoints.find((e) => e.direction === "in" && e.type === "bulk")
    const endpointOut = alt.endpoints.find((e) => e.direction === "out" && e.type === "bulk")
    if (!endpointIn || !endpointOut) throw new Error("gs_usb interface is missing bulk IN/OUT endpoints")
    this.interfaceNumber = itf.interfaceNumber
    this.alternateSetting = alt.alternateSetting
    this.endpointIn = endpointIn
    this.endpointOut = endpointOut
  }

  /**
   * Interface-recipient control transfers and endpoint transfers both require
   * the interface to be claimed, and the endpoints above belong to a specific
   * alternate setting. Do this before the first handshake bReq.
   */
  private async claimInterface(): Promise<void> {
    await this.usbDevice.claimInterface(this.interfaceNumber)
    await this.usbDevice.selectAlternateInterface(this.interfaceNumber, this.alternateSetting)
  }

  static isSupported(): boolean {
    return typeof navigator !== "undefined" && "usb" in navigator
  }

  private static filterPairs(custom?: { vendorId: number; productId: number }) {
    return custom ? [...KERNEL_GS_USB_DEVICES, custom] : [...KERNEL_GS_USB_DEVICES]
  }

  static async requestPair(custom?: { vendorId: number; productId: number }): Promise<GsUsbDevice> {
    if (!this.isSupported()) throw new Error("WebUSB is unavailable. Use Chrome or Edge over HTTPS/localhost.")
    const usbDevice = await navigator.usb.requestDevice({ filters: this.filterPairs(custom) })
    return this.fromUsbDevice(usbDevice)
  }

  /**
   * Reopen a previously granted device without the browser picker: the
   * hot-unplug / page-refresh path, where making the user re-select the only
   * adapter in the list is pure friction. Exactly one matching granted device
   * reconnects directly; several matches, no match, or a failed open (stale
   * grant, device gone) return null so the caller falls back to the picker.
   */
  static async reconnectGranted(custom?: { vendorId: number; productId: number }): Promise<GsUsbDevice | null> {
    if (!this.isSupported()) return null
    const pairs = this.filterPairs(custom)
    const matches = (await navigator.usb.getDevices()).filter((d) =>
      pairs.some((p) => p.vendorId === d.vendorId && p.productId === d.productId),
    )
    if (matches.length !== 1) return null
    try {
      return await this.fromUsbDevice(matches[0])
    } catch {
      return null
    }
  }

  private static async fromUsbDevice(usbDevice: USBDevice): Promise<GsUsbDevice> {
    await usbDevice.open()
    if (usbDevice.configuration === null) await usbDevice.selectConfiguration(1)
    const dev = new GsUsbDevice(
      usbDevice,
      { feature: 0, fclkCan: 0, btConst: new Uint32Array(8), dbtConst: null },
      0,
      0,
      0,
    )
    try {
      await dev.claimInterface()
      // 0x0000beef: byte-order probe written by the Linux gs_usb driver.
      await dev.controlOut(GS_USB_BREQ.HOST_FORMAT, 4, new Uint8Array([0xef, 0xbe, 0x00, 0x00]))
      const cfg = await dev.controlIn(GS_USB_BREQ.DEVICE_CONFIG, 12)
      dev.icount = cfg.getUint8(3)
      dev.swVersion = cfg.getUint32(4, true)
      dev.hwVersion = cfg.getUint32(8, true)

      // Only FD-capable devices implement GET_BT_CONST_EXT. Fall back for
      // classic-only adapters instead of relying on a stalled transfer.
      let btConst: BtConst
      if ((await dev.readFeatures()) & GS_CAN_FEATURE_FD) {
        try {
          const ext = await dev.controlIn(GS_USB_BREQ.GET_BT_CONST_EXT, 72)
          btConst = {
            feature: ext.getUint32(0, true),
            fclkCan: ext.getUint32(4, true),
            btConst: readU32Array(ext, 8, 8),
            dbtConst: readU32Array(ext, 40, 8),
          }
        } catch {
          btConst = await dev.readBasicBtConst()
        }
      } else {
        btConst = await dev.readBasicBtConst()
      }
      dev.btConst = btConst
      return dev
    } catch (e) {
      await usbDevice.close().catch(() => {})
      throw e
    }
  }

  private async readFeatures(): Promise<number> {
    const basic = await this.controlIn(GS_USB_BREQ.GET_BT_CONST, 40)
    return basic.getUint32(0, true)
  }

  private async readBasicBtConst(): Promise<BtConst> {
    const basic = await this.controlIn(GS_USB_BREQ.GET_BT_CONST, 40)
    return {
      feature: basic.getUint32(0, true),
      fclkCan: basic.getUint32(4, true),
      btConst: readU32Array(basic, 8, 8),
      dbtConst: null,
    }
  }

  async disconnect(): Promise<void> {
    this.generation++ // invalidate any in-flight read loop even if it is parked in transferIn
    this.stopping = true
    this.preAnchor = null
    try {
      // A hot-unplugged device can no longer answer MODE RESET; ignore that
      // failure and always release the handle.
      if (this.running) await this.stop().catch(() => {})
    } finally {
      this.running = false
      this.modeFlags = 0
      this.clearTxAcks()
      this.listeners.clear()
      await this.usbDevice.close().catch(() => {})
    }
  }

  get opened(): boolean {
    return this.usbDevice.opened
  }

  get productName(): string {
    return this.usbDevice.productName ?? "gs_usb adapter"
  }

  get serialNumber(): string | undefined {
    return this.usbDevice.serialNumber ?? undefined
  }

  get fdCapable(): boolean {
    return (this.btConst.feature & GS_CAN_FEATURE_FD) !== 0 && this.btConst.dbtConst !== null
  }

  /** Underlying WebUSB device, used by the app to match `usb.disconnect` events. */
  get rawDevice(): USBDevice {
    return this.usbDevice
  }

  /**
   * Host epoch µs minus device µs, computed once when the channel starts.
   * Lets a device HW timestamp be mapped to host wall-clock time.
   */
  get clockOffset(): number | undefined {
    return this.clockOffsetUs
  }

  /**
   * Read the device's SOF µs counter (GS_USB_BREQ_TIMESTAMP). This is the same
   * clock that tags RX frames, so combining it with a host timestamp aligns
   * the two domains. Best-effort: devices without the request simply skip it.
   *
   * `gen` binds the reading to the session that requested it. A newer
   * start()/stop() resets the timestamp epoch and the session anchor while this
   * control transfer is in flight; publishing a superseded reading would
   * overwrite the new session's clock offset and relative-time anchor.
   */
  async alignClock(gen = this.generation): Promise<number | undefined> {
    try {
      const t0 = Date.now() * 1000
      const buf = await this.controlIn(GS_USB_BREQ.TIMESTAMP, 4, this.activeChannel)
      if (gen !== this.generation) return undefined
      const deviceUs = this.extendTimestamp(buf.getUint32(0, true))
      const t1 = Date.now() * 1000
      // Midpoint of the control transfer minimises the round-trip error.
      this.clockOffsetUs = Math.round((t0 + t1) / 2) - deviceUs
      // The device clock reading at channel start, for capture-time anchoring.
      this.startTimestampUs = deviceUs
      return this.clockOffsetUs
    } catch {
      if (gen === this.generation) this.clockOffsetUs = undefined
      return undefined
    }
  }

  /**
   * Turn a raw 32-bit µs counter into a monotonic, extended value. A wrap
   * shows up as a large backward jump; the half-range threshold leaves ample
   * room for the small jitter between consecutive reads.
   */
  private extendTimestamp(raw: number): number {
    if (this.prevRawTs === undefined) {
      this.prevRawTs = raw
      return raw
    }
    if (raw - this.prevRawTs < -0x80000000) this.tsEpoch += 0x100000000
    this.prevRawTs = raw
    return this.tsEpoch + raw
  }

  // -------------------------------------------------------------------------
  // Channel start / stop
  // -------------------------------------------------------------------------
  /** Returns true only when this call committed the channel; superseded setup resolves false. */
  async start(opts: OpenOptions): Promise<boolean> {
    const ch = opts.channel ?? 0
    if (ch < 0 || ch > this.icount) throw new Error(`Channel ${ch} is out of range (device has ${this.icount + 1})`)
    // Claim the session before the first await: stop() can otherwise run
    // during setup, after which this start would allocate a newer generation
    // and resurrect a start that had already been superseded.
    const gen = ++this.generation
    this.activeChannel = ch
    await this.controlOut(
      GS_USB_BREQ.SET_BITTIMING,
      20,
      this.encodeTiming(this.computeTiming(this.btConst, opts.bitrate, false)),
      ch,
    )
    if (gen !== this.generation) return false

    const fd = opts.fd && this.fdCapable
    if (fd && opts.dataBitrate) {
      await this.controlOut(
        GS_USB_BREQ.SET_DATA_BITTIMING,
        20,
        this.encodeTiming(this.computeTiming(this.btConst, opts.dataBitrate, true)),
        ch,
      )
      if (gen !== this.generation) return false
    }

    // Only ask for hardware timestamps when the adapter advertises support;
    // sending an unsupported MODE flag can be rejected or silently ignored,
    // in which case the read loop would mis-frame every received packet.
    const hwTimestamp = opts.hwTimestamp !== false &&
      (this.btConst.feature & GS_CAN_FEATURE_HW_TIMESTAMP) !== 0
    let flags = 0
    if (fd) flags |= GS_CAN_MODE_FD
    if (opts.listenOnly) flags |= GS_CAN_MODE_LISTEN_ONLY
    if (opts.loopBack) flags |= GS_CAN_MODE_LOOP_BACK
    if (opts.presumeAck) flags |= GS_CAN_MODE_PRESUME_ACK
    if (opts.oneShot) flags |= GS_CAN_MODE_ONE_SHOT
    if (opts.tripleSample) flags |= GS_CAN_MODE_TRIPLE_SAMPLE
    if (hwTimestamp) flags |= GS_CAN_MODE_HW_TIMESTAMP

    if (gen !== this.generation) return false
    this.modeFlags = flags
    await this.controlOut(GS_USB_BREQ.MODE, 8, this.encodeMode(GS_CAN_MODE.START, flags), ch)
    // A newer start()/stop() may have won while MODE START was in flight. Do
    // not overwrite its session, anchor or stopping state with this one.
    if (gen !== this.generation) return false
    this.running = true
    this.seq = 0
    this.clearTxAcks()
    this.tsEpoch = 0
    this.prevRawTs = undefined
    this.clockOffsetUs = undefined
    this.session = {
      hwTs: hwTimestamp,
      carry: new Uint8Array(0),
    }
    this.startTimestampUs = undefined
    const wallTime = Date.now()
    this.startWallTime = wallTime
    // Hold frame delivery across the clock-sync await. A superseded IN
    // transfer can complete in that gap, and its echo must not become the
    // relative-time anchor ahead of the channel-start timestamp.
    this.preAnchor = []
    this.stopping = false
    this.reportReadError(undefined)
    // Hardware clock alignment (GS_USB_BREQ_TIMESTAMP) — best effort, must not
    // block capture if a firmware does not implement the request.
    if (hwTimestamp) await this.alignClock(gen)
    // disconnect() or a newer start() won the race during clock sync. A
    // superseded start must not consume or clear a newer session's queue.
    if (this.stopping || gen !== this.generation || !this.session) return false
    const buffered = this.preAnchor ?? []
    this.preAnchor = null
    try {
      opts.onStarted?.({ timestampUs: this.startTimestampUs, wallTime })
    } catch {
      /* a listener error must not skip the read loop */
    }
    for (const chunk of buffered) this.dispatchBytes(chunk.bytes, chunk.session)
    void this.readLoop(gen)
    return true
  }

  /** Returns true only when this call was the operation that stopped the channel. */
  async stop(): Promise<boolean> {
    const gen = ++this.generation
    this.stopping = true
    this.preAnchor = null
    try {
      await this.controlOut(GS_USB_BREQ.MODE, 8, this.encodeMode(GS_CAN_MODE.RESET, 0), this.activeChannel)
    } finally {
      // A newer start() may have won while RESET was in flight; its state must
      // not be cleared by this superseded stop.
      if (gen === this.generation) {
        this.running = false
        this.modeFlags = 0
        this.clearTxAcks()
        this.reportReadError(undefined)
      }
    }
    return gen === this.generation
  }

  async readErrorState(): Promise<{ state: number; rxerr: number; txerr: number }> {
    const buf = await this.controlIn(GS_USB_BREQ.GET_STATE, 12, this.activeChannel)
    return { state: buf.getUint32(0, true), rxerr: buf.getUint32(4, true), txerr: buf.getUint32(8, true) }
  }

  // -------------------------------------------------------------------------
  // Sending
  // -------------------------------------------------------------------------
  async send(canId: number, data: Uint8Array, opts: SendOptions, signal?: AbortSignal): Promise<void> {
    if (!this.running || this.stopping) throw new Error("Channel is not running")
    // Once the channel is in FD mode, every host frame is the 76-byte FD size,
    // including classic frames. The FD flag marks this frame, not the buffer size.
    // A 20-byte classic write never completes the device's reassembly, so nothing is sent.
    const channelFd = (this.modeFlags & GS_CAN_MODE_FD) !== 0
    const frameFd = opts.fd && channelFd
    const maxPayload = frameFd ? 64 : 8
    if (data.length > maxPayload) {
      throw new Error(`Payload of ${data.length} bytes exceeds the ${frameFd ? "CAN FD" : "classic CAN"} limit of ${maxPayload} bytes`)
    }
    // A lost echo means the window no longer describes the hardware's state:
    // refuse instead of queueing behind a frame that may never leave.
    if (this.txSuspended) throw new Error(TX_SUSPENDED_MSG)
    // Echo flow control: park while the un-echoed window is full so sends are
    // paced by bus confirmations instead of overrunning the adapter's TX pool.
    while (this.txInFlight.size >= MAX_TX_IN_FLIGHT) {
      if (signal?.aborted) throw new Error("Send aborted")
      if (this.txSuspended) throw new Error(TX_SUSPENDED_MSG)
      if (!this.running || this.stopping) throw new Error("Channel stopped while waiting for a TX slot")
      await this.waitForTxSlot(signal)
    }
    if (signal?.aborted) throw new Error("Send aborted")
    if (this.txSuspended) throw new Error(TX_SUSPENDED_MSG)
    if (!this.running || this.stopping) throw new Error("Channel is not running")

    const frame = new Uint8Array(channelFd ? GS_HOST_FRAME_FD_SIZE : GS_HOST_FRAME_CLASSIC_SIZE)
    const view = new DataView(frame.buffer)
    const echoId = this.seq++ & 0x7fffffff
    view.setUint32(0, echoId, true)
    view.setUint32(4, canId, true)
    frame[8] = opts.dlc
    frame[9] = this.activeChannel
    frame[10] = (frameFd ? 0x02 : 0) | (frameFd && opts.brs ? 0x04 : 0)
    frame[11] = 0
    frame.set(data.subarray(0, maxPayload), GS_HOST_FRAME_HEADER_SIZE)
    // Capture the burst once, before any await: a `close()` during transferOut
    // must not move this frame's accounting to another burst or to nowhere.
    const burst = this.currentBurst
    // Register the expected echo before the frame leaves: its confirmation can
    // arrive while transferOut is still resolving, and the registration carries
    // the burst so a late echo still lands in the accounting of its own send.
    this.txInFlight.set(echoId, {
      timer: window.setTimeout(() => this.resolveEcho(echoId, "lost"), ECHO_TIMEOUT_MS),
      burst,
    })
    try {
      const result = await this.usbDevice.transferOut(this.endpointOut.endpointNumber, frame)
      if (result.status === "stall") {
        await this.usbDevice.clearHalt("out", this.endpointOut.endpointNumber)
        throw new Error("TX endpoint stalled")
      }
      if (result.status !== "ok" || result.bytesWritten !== frame.length) {
        throw new Error(`TX transfer failed (status=${result.status}, ${result.bytesWritten}/${frame.length} bytes)`)
      }
      if (burst) burst.stats.sent++
    } catch (e) {
      // The frame never reached the adapter; its echo will never arrive.
      this.forgetEcho(echoId)
      throw e
    }
  }

  /**
   * True once an echo was declared lost: the adapter may still hold that frame,
   * so sends stay refused until a channel restart cancels it.
   */
  get txBlocked(): boolean {
    return this.txSuspended
  }

  /**
   * Open an accounting scope for one send burst. Frames handed over until
   * `close()` (or a channel start / stop) are attributed to it, and echoes
   * already outstanding keep resolving into the burst that sent them.
   */
  beginTxBurst(): TxBurst {
    const burst: BurstState = {
      stats: { sent: 0, confirmed: 0, failed: 0, lost: 0 },
      listeners: new Set(),
    }
    this.currentBurst = burst
    return {
      stats: burst.stats,
      subscribe: (fn) => {
        burst.listeners.add(fn)
        return () => burst.listeners.delete(fn)
      },
      close: () => {
        if (this.currentBurst === burst) this.currentBurst = null
      },
    }
  }

  /**
   * Resolves once every handed-off frame has been echoed or timed out, when
   * `signal` aborts, or when the channel is torn down and drops the
   * registrations being waited on — a burst must not sit out the echo timeout
   * for a channel that is already gone.
   */
  waitTxAcks(signal?: AbortSignal, timeoutMs = ECHO_TIMEOUT_MS): Promise<void> {
    if (this.txInFlight.size === 0 || signal?.aborted) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const finish = () => {
        window.clearTimeout(timer)
        this.drainListeners.delete(check)
        signal?.removeEventListener("abort", finish)
        resolve()
      }
      const check = () => {
        if (this.txInFlight.size === 0) finish()
      }
      const timer = window.setTimeout(finish, timeoutMs)
      signal?.addEventListener("abort", finish, { once: true })
      this.drainListeners.add(check)
    })
  }

  /** Park until a TX slot frees, the channel stops, or `signal` aborts. */
  private waitForTxSlot(signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      const wake = () => {
        signal?.removeEventListener("abort", wake)
        resolve()
      }
      this.txWaiters.push(wake)
      signal?.addEventListener("abort", wake, { once: true })
    })
  }

  private releaseTxWaiters(): void {
    const waiters = this.txWaiters
    this.txWaiters = []
    for (const wake of waiters) wake()
  }

  /** Account one outstanding TX confirmation, exactly once. */
  private resolveEcho(echoId: number, outcome: "confirmed" | "failed" | "lost"): void {
    const reg = this.txInFlight.get(echoId)
    if (reg === undefined) return // stale or foreign echo
    window.clearTimeout(reg.timer)
    this.txInFlight.delete(echoId)
    // Suspend *before* waking anyone: a parked sender that resumes must see the
    // blocked TX path, not the slot this registration just vacated.
    if (outcome === "lost") this.txSuspended = true
    if (reg.burst) {
      reg.burst.stats[outcome]++
      this.notifyBurst(reg.burst)
    }
    this.releaseTxWaiters()
    this.notifyDrain()
  }

  /** Drop an echo registration without counting it (transfer never landed). */
  private forgetEcho(echoId: number): void {
    const reg = this.txInFlight.get(echoId)
    if (reg === undefined) return
    window.clearTimeout(reg.timer)
    this.txInFlight.delete(echoId)
    this.releaseTxWaiters()
  }

  /**
   * Forget all outstanding echoes without counting them, and lift a TX
   * suspension. Channel teardown (start / stop / disconnect) sends MODE RESET
   * or START, which is the only thing that cancels a pending hardware
   * transmission — after it the in-flight window is trustworthy again.
   */
  private clearTxAcks(): void {
    for (const reg of this.txInFlight.values()) window.clearTimeout(reg.timer)
    this.txInFlight.clear()
    this.currentBurst = null
    this.txSuspended = false
    this.releaseTxWaiters()
    // The registrations a waitTxAcks() caller watches are gone; let it return
    // now instead of after the echo timeout.
    this.notifyDrain()
  }

  private notifyBurst(burst: BurstState): void {
    for (const fn of burst.listeners) {
      try {
        fn()
      } catch {
        /* a listener error must not kill the read loop */
      }
    }
  }

  private notifyDrain(): void {
    for (const fn of this.drainListeners) {
      try {
        fn()
      } catch {
        /* a listener error must not kill the read loop */
      }
    }
  }

  // -------------------------------------------------------------------------
  // Receiving loop
  // -------------------------------------------------------------------------
  onFrame(fn: FrameListener): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  /** Subscribe to persistent USB read failures and their recovery. */
  onError(fn: DeviceErrorListener): () => void {
    this.errorListeners.add(fn)
    return () => this.errorListeners.delete(fn)
  }

  private reportReadError(message: string | undefined): void {
    if (message === this.lastReadError) return
    this.lastReadError = message
    for (const fn of this.errorListeners) {
      try {
        fn(message)
      } catch {
        /* a listener error must not kill the read loop */
      }
    }
  }

  private async readLoop(gen: number): Promise<void> {
    if (gen !== this.generation) return
    const session = this.session
    if (!session) return
    // Leave room for a complete IN frame and round up to a USB packet boundary.
    const mps = this.endpointIn.packetSize || 64
    const readSize = Math.ceil(GS_HOST_FRAME_FD_TS_SIZE / mps) * mps
    let backoffMs = 200
    while (!this.stopping && this.running && gen === this.generation) {
      try {
        const result = await this.usbDevice.transferIn(this.endpointIn.endpointNumber, readSize)
        // stop()/start() may have superseded this loop while it was parked in
        // transferIn. That completion can carry pre-restart bytes:
        // replaying them would duplicate stale rows or append them to the new
        // capture. Drop the transfer entirely; WebUSB cannot cancel it, and
        // the device clears its IN FIFO at MODE START so the next read is
        // aligned with the new session.
        if (gen !== this.generation || this.stopping) return
        if (result.status === "stall") {
          await this.usbDevice.clearHalt("in", this.endpointIn.endpointNumber)
          continue
        }
        if (result.status !== "ok" || !result.data || result.data.byteLength === 0) continue
        this.reportReadError(undefined)
        backoffMs = 200
        this.dispatchBytes(this.copyData(result.data), session)
      } catch (e) {
        if (this.stopping || gen !== this.generation) return
        const reason = e instanceof Error ? e.message : String(e)
        // Surface the failure instead of letting the capture silently stall.
        // Deduped: one banner update per distinct error, then recovery clears it.
        this.reportReadError(`USB read failed: ${reason} · retrying`)
        await new Promise((r) => setTimeout(r, backoffMs))
        backoffMs = Math.min(backoffMs * 2, 2000)
      }
    }
  }

  /** Copy a USB transfer result out of its (possibly shared) buffer. */
  private copyData(data: DataView): Uint8Array {
    const out = new Uint8Array(data.byteLength)
    out.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
    return out
  }

  /** Append one completed USB read to the reassembly stream of the session
   * that issued it. The owner travels with the bytes through the pre-anchor
   * buffer so a delayed flush uses the original timestamp setting. */
  private dispatchBytes(bytes: Uint8Array, session: ReadSession): void {
    if (this.preAnchor) {
      this.preAnchor.push({ bytes, session })
      return
    }
    let b = bytes
    if (session.carry.length) {
      b = new Uint8Array(session.carry.length + bytes.length)
      b.set(session.carry, 0)
      b.set(bytes, session.carry.length)
    }
    session.carry = this.dispatchFrames(b, session.hwTs)
  }

  /**
   * Parse as many complete IN frames as are present in `bytes` and
   * return the trailing bytes of an incomplete frame for the next transfer.
   * Like Linux gs_usb, choose the timestamp offset from each frame's FD flag,
   * regardless of the channel mode. DLC only selects the meaningful payload.
   */
  private dispatchFrames(bytes: Uint8Array, hwTs: boolean): Uint8Array {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let off = 0
    while (bytes.length - off >= GS_HOST_FRAME_HEADER_SIZE) {
      const flags = view.getUint8(off + 10)
      const fd = (flags & GS_CAN_FLAG_FD) !== 0
      const tsOffset = fd ? GS_HOST_FRAME_FD_SIZE : GS_HOST_FRAME_CLASSIC_SIZE
      const frameSize = tsOffset + (hwTs ? 4 : 0)
      if (bytes.length - off < frameSize) break

      const echoId = view.getUint32(off, true)
      const canId = view.getUint32(off + 4, true)
      const dlc = view.getUint8(off + 8)
      const channel = view.getUint8(off + 9)
      let timestampUs: number | undefined
      if (hwTs) timestampUs = this.extendTimestamp(view.getUint32(off + tsOffset, true))
      const len = fd ? CAN_DLC_TO_LEN[Math.min(dlc, 15)] : Math.min(dlc, 8)
      const data = bytes.slice(off + GS_HOST_FRAME_HEADER_SIZE, off + GS_HOST_FRAME_HEADER_SIZE + len)
      // Settle the echo flow-control window before listeners run, so a send
      // loop woken by this frame sees the updated in-flight count.
      if (echoId !== ECHO_ID_RX) {
        this.resolveEcho(echoId, (flags & GS_CAN_FLAG_TX_FAILED) !== 0 ? "failed" : "confirmed")
      }
      const event: GsFrameEvent = { channel, canId, dlc, flags, data, timestampUs, echoId }
      for (const fn of this.listeners) {
        try {
          fn(event)
        } catch {
          /* a listener error must not kill the read loop */
        }
      }
      off += frameSize
    }
    // Copy into a fresh buffer so the carry-over is a plain ArrayBuffer-backed
    // Uint8Array (the USB view may be backed by a SharedArrayBuffer-like type).
    return new Uint8Array(bytes.subarray(off))
  }

  // -------------------------------------------------------------------------
  // Low-level helpers
  // -------------------------------------------------------------------------
  private async controlIn(breq: GS_USB_BREQ, length: number, value = 0): Promise<DataView> {
    const result = await this.usbDevice.controlTransferIn(
      { requestType: "vendor", recipient: "interface", request: breq, value, index: this.interfaceNumber },
      length,
    )
    if (result.status !== "ok" || !result.data) throw new Error(`Control request ${breqName(breq)} failed (status=${result.status})`)
    return result.data
  }

  private async controlOut(breq: GS_USB_BREQ, length: number, payload?: Uint8Array, value = 0): Promise<void> {
    const data = new Uint8Array(length)
    if (payload) data.set(payload)
    const result = await this.usbDevice.controlTransferOut(
      { requestType: "vendor", recipient: "interface", request: breq, value, index: this.interfaceNumber },
      data,
    )
    // WebUSB resolves stalls instead of rejecting, so inspect the status or a
    // refused bit-timing / MODE request would be reported as success.
    if (result.status !== "ok" || result.bytesWritten !== data.length) {
      throw new Error(
        `The adapter rejected ${breqName(breq)} (status=${result.status})` +
          (breq === GS_USB_BREQ.MODE
            ? " — the channel could not be started/stopped with these settings"
            : ""),
      )
    }
  }

  private encodeTiming(t: BitTiming): Uint8Array {
    const buf = new Uint8Array(20)
    const view = new DataView(buf.buffer)
    view.setUint32(0, t.propSeg, true)
    view.setUint32(4, t.phaseSeg1, true)
    view.setUint32(8, t.phaseSeg2, true)
    view.setUint32(12, t.sjw, true)
    view.setUint32(16, t.brp, true)
    return buf
  }

  private encodeMode(mode: GS_CAN_MODE, flags: number): Uint8Array {
    const buf = new Uint8Array(8)
    const view = new DataView(buf.buffer)
    view.setUint32(0, mode, true)
    view.setUint32(4, flags, true)
    return buf
  }

  /** Derive gs_usb bit-timing quanta the same way the Linux driver does. */
  private computeTiming(bt: BtConst, bitrate: number, dataPhase: boolean): BitTiming {
    const c = dataPhase && bt.dbtConst ? bt.dbtConst : bt.btConst
    const [tseg1Min, tseg1Max, tseg2Min, tseg2Max, sjwMax, brpMin, brpMax, brpInc] = Array.from(c)
    const fclk = bt.fclkCan

    const candidates: Array<{
      brp: number; tseg1: number; tseg2: number; bitrateError: number; samplePoint: number; sampleError: number
    }> = []
    for (let brp = brpMin; brp <= brpMax; brp += Math.max(brpInc, 1)) {
      const tqTotal = Math.round(fclk / (brp * bitrate))
      if (tqTotal < 4) continue
      // tqTotal quantises the clock, so it fixes the actual bus speed.
      const bitrateError = Math.abs(fclk / (brp * tqTotal) - bitrate) / bitrate
      if (bitrateError > MAX_BITRATE_ERROR) continue
      for (let tseg2 = Math.min(tseg2Max, 8); tseg2 >= tseg2Min; tseg2--) {
        const tseg1 = tqTotal - tseg2 - 1
        if (tseg1 < tseg1Min || tseg1 > tseg1Max) continue
        const samplePoint = ((tqTotal - tseg2) / tqTotal) * 100
        candidates.push({ brp, tseg1, tseg2, bitrateError, samplePoint, sampleError: Math.abs(samplePoint - 87.5) })
      }
    }
    // Prefer a conventional sample point over a marginal one at the same
    // bitrate. Fall back to all candidates if the clock cannot provide one,
    // so an unusual bitrate still works instead of refusing to start.
    const conventional = candidates.filter((c) => c.samplePoint >= SAMPLE_POINT_MIN && c.samplePoint <= SAMPLE_POINT_MAX)
    const pool = conventional.length ? conventional : candidates
    let best: (typeof pool)[number] | undefined
    for (const c of pool) {
      if (!best ||
          c.bitrateError < best.bitrateError - 1e-9 ||
          (Math.abs(c.bitrateError - best.bitrateError) <= 1e-9 && c.sampleError < best.sampleError)) {
        best = c
      }
    }
    if (!best) throw new Error(`Cannot compute bit timing within ${MAX_BITRATE_ERROR * 100}% of ${bitrate} bit/s (clock ${fclk} Hz)`)
    return {
      propSeg: 0,
      phaseSeg1: best.tseg1,
      phaseSeg2: best.tseg2,
      sjw: Math.min(sjwMax, best.tseg2, 4),
      brp: best.brp,
    }
  }
}
