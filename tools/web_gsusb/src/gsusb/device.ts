/**
 * WebUSB driver for gs_usb (candleLight) compatible USB-CAN adapters.
 *
 * Handshake mirrors Linux drivers/net/can/usb/gs_usb.c and the esp-idf
 * `usb_twai_adapter` firmware (main/gs_usb.h):
 *   HOST_FORMAT -> DEVICE_CONFIG -> GET_BT_CONST(_EXT) -> SET_BITTIMING
 *   [SET_DATA_BITTIMING] -> MODE START/RESET -> bulk IN/OUT gs_host_frame
 */

import {
  ECHO_ID_RX,
  GS_CAN_FLAG_TX_FAILED,
  GS_CAN_FEATURE_FD,
  GS_CAN_FEATURE_HW_TIMESTAMP,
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
  GS_HOST_FRAME_HEADER_SIZE,
} from "./protocol"
import { FrameReassembler, maxFrameSize, type WireFrame } from "./framing"
import { bittimingConstFrom, calcBittiming, type Bittiming } from "./bittiming"

/**
 * Outstanding bulk IN transfers per read pipeline. The kernel driver keeps 30
 * URBs in flight (GS_MAX_RX_URBS). WebUSB cannot queue a transfer without
 * JavaScript running to submit it, so this is the only lever against a
 * main-thread stall: a GC pause or a 5,000-row re-render must not leave the
 * adapter's FIFO undrained, because the device can report that it overflowed
 * but never how many frames it dropped. Eight covers a stall of several frame
 * times at a saturated bus without making every read of a quiet bus cost eight
 * round-trips of latency.
 */
const RX_PIPELINE_DEPTH = 8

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

/**
 * Control-request names in user-facing errors, derived from the enum so a
 * newly added bReq cannot be forgotten in a second, hand-written table.
 * Numeric enum members map value -> name; the reverse mapping is filtered out.
 */
const BREQ_NAMES: Readonly<Record<number, string>> = Object.fromEntries(
  Object.entries(GS_USB_BREQ)
    .filter(([, name]) => typeof name === "string")
    .map(([value, name]) => [Number(value), name as string]),
)

function breqName(breq: GS_USB_BREQ): string {
  return BREQ_NAMES[breq] ?? `control request ${breq}`
}

/**
 * Classify a connection error into a short, actionable hint shown with the
 * error in the UI. Linux first-connect failures hide their fix in the README,
 * so bring the next step to where the user actually looks. Matching the
 * browser's own error text (which is locale-independent) rather than a custom
 * code keeps this in one place; the detailed steps live in <LinuxAccess />.
 */
export type ErrorGuidance = "access-denied" | "claim-interface" | "webusb" | null

export function guideForError(message: string): ErrorGuidance {
  if (/access denied/i.test(message)) return "access-denied"
  if (/unable to claim interface|interface is claimed|interface.*busy/i.test(message)) return "claim-interface"
  if (/webusb is unavailable/i.test(message)) return "webusb"
  return null
}

/** Short inline hint; the caller can expand into full, copyable steps. */
export const ERROR_HINT: Record<Exclude<ErrorGuidance, null>, string> = {
  "access-denied": "Linux needs a uaccess udev rule for this adapter. See the steps below.",
  "claim-interface": "The kernel gs_usb driver may hold this interface — try sudo rmmod gs_usb. See the steps below.",
  webusb: "WebUSB needs a Chromium-based browser (Chrome, Edge) over https or localhost.",
}

/** IN-stream reassembly state owned by one read pipeline / configuration. */
interface ReadSession {
  hwTs: boolean
  /** Reassembles frames split across transfers; one instance per session. */
  framer: FrameReassembler
}

/** A pre-anchor chunk tagged with the framing it was received under. */
interface PendingChunk {
  bytes: Uint8Array
  session: ReadSession
}

/** One handed-off frame waiting for its echo. */
interface TxRegistration {
  /** loss-timeout handle */
  timer: ReturnType<typeof setTimeout>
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

/**
 * A decoded bulk frame. Identical to the framing layer's `WireFrame`: the
 * driver adds nothing to it, so the two names describe one shape.
 */
export type GsFrameEvent = WireFrame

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
  /** Identifies the live read pipeline; see readLoop(). */
  private readToken = 0
  /** Backoff between read-pipeline restarts, doubled per consecutive failure. */
  private readBackoffMs = 200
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
   * and only ever parses with that snapshot. A dead pipeline's transfer
   * completing after a restart is adopted once the new session is installed
   * (see flushLate/adoptBytes) — dropping it would strand the new session's
   * TX echoes. A completion resolving before that swap can carry pre-restart
   * bytes, and an equal frame size does not prove which session produced
   * them; the framer resynchronises on header invariants if it is wrong.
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

  /**
   * The USB ids of the single granted adapter matching the filter, or null
   * when zero or several match. After an open() failure the app holds no
   * device instance to read ids from, but the picker grant survives it — this
   * recovers the real ids so the Linux fix steps can fill in the udev rule
   * even when the custom VID/PID fields are empty or name a different adapter.
   */
  static async grantedIdsIfUnambiguous(
    custom?: { vendorId: number; productId: number },
  ): Promise<{ vendorId: number; productId: number } | null> {
    if (!this.isSupported()) return null
    try {
      const pairs = this.filterPairs(custom)
      const matches = (await navigator.usb.getDevices()).filter((d) =>
        pairs.some((p) => p.vendorId === d.vendorId && p.productId === d.productId),
      )
      if (matches.length !== 1) return null
      return { vendorId: matches[0].vendorId, productId: matches[0].productId }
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
      // 0x0000beef: byte-order probe written by the Linux gs_usb driver. wValue
      // is 1 there too (the original USB2CAN firmware reads it), so match it
      // rather than relying on the request being ignored.
      await dev.controlOut(GS_USB_BREQ.HOST_FORMAT, 4, new Uint8Array([0xef, 0xbe, 0x00, 0x00]), 1)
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
    this.readToken++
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
      this.errorListeners.clear()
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
    this.readToken++
    this.activeChannel = ch
    try {
      return await this.beginChannel(opts, ch, gen)
    } catch (e) {
      // The generation bump above already invalidated a running channel's
      // read loop. If the setup then fails — an unreachable bitrate, a
      // refused MODE START — leaving `running` true would show a capturing
      // UI that accepts sends but can never receive again. Fall back to a
      // clean stopped state so settings can be fixed and Start retried.
      if (gen === this.generation) {
        this.running = false
        this.modeFlags = 0
        this.session = null
        this.preAnchor = null
        this.clearTxAcks()
        // The adapter may still be streaming in its previous mode into a
        // deaf host; a best-effort RESET stops it. A failure here changes
        // nothing — the channel is reported stopped either way.
        await this.controlOut(GS_USB_BREQ.MODE, 8, this.encodeMode(GS_CAN_MODE.RESET, 0), ch).catch(() => {})
      }
      throw e
    }
  }

  /** The setup half of start(), running under the generation claimed there. */
  private async beginChannel(opts: OpenOptions, ch: number, gen: number): Promise<boolean> {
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
      framer: new FrameReassembler(hwTimestamp),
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
    this.readToken++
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
      timer: setTimeout(() => this.resolveEcho(echoId, "lost"), ECHO_TIMEOUT_MS),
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
        clearTimeout(timer)
        this.drainListeners.delete(check)
        signal?.removeEventListener("abort", finish)
        resolve()
      }
      const check = () => {
        if (this.txInFlight.size === 0) finish()
      }
      const timer = setTimeout(finish, timeoutMs)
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
    clearTimeout(reg.timer)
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
    clearTimeout(reg.timer)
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
    for (const reg of this.txInFlight.values()) clearTimeout(reg.timer)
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

  /**
   * Keep `RX_PIPELINE_DEPTH` bulk IN transfers outstanding for the life of one
   * session, re-sequenced in submission order.
   *
   * The kernel driver does the same with 30 URBs. A single chained read is
   * enough to keep the endpoint busy *while JavaScript is idle*, but any
   * main-thread stall — a GC pause, a 5,000-row re-render, a background tab —
   * then leaves the adapter's FIFO undrained until we come back, and the device
   * can only tell us it overflowed, never how many frames it dropped.
   *
   * Each pump submits one transfer, parks until its bytes have been parsed in
   * submission order, then submits the next. That bounds memory at
   * `RX_PIPELINE_DEPTH` transfers and keeps ordering — a byte stream parsed
   * out of order is a desynchronised byte stream.
   */
  private async readLoop(gen: number): Promise<void> {
    if (gen !== this.generation) return
    const session = this.session
    if (!session) return
    const device = this.usbDevice
    const endpoint = this.endpointIn.endpointNumber
    // Leave room for a complete IN frame and round up to a USB packet boundary.
    const mps = this.endpointIn.packetSize || 64
    const readSize = Math.ceil(maxFrameSize(session.hwTs) / mps) * mps
    // Identifies this pipeline. A read failure restarts the loop within the
    // same generation, and WebUSB cannot cancel the transfers the dead loop
    // still has outstanding — without this token their completions would
    // park in an ordering queue that no longer drains. flushLate() hands
    // them to the stream owner instead: same bytes, same submission order.
    const token = ++this.readToken

    /**
     * Parse order follows the submission sequence, not a slot rotation: the
     * host fills outstanding IN requests in submission order, so seq order is
     * stream order. A rotation keyed on the submitting pump would desync on
     * any completion that consumes no stream bytes — a zero-length packet, a
     * stall, a refused status — because that pump resubmits outside the
     * rotation and the drain then waits forever for a turn whose bytes went
     * to a later transfer, silently freezing the capture on a quiet bus.
     */
    /** seq -> completed bytes waiting for their turn to be parsed */
    const ready = new Map<number, Uint8Array>()
    /** seqs that completed without stream bytes; their turn is skipped */
    const empty = new Set<number>()
    /** one release per parked seq, called once its bytes were consumed */
    const parked = new Map<number, () => void>()
    let nextSeq = 0
    let nextToParse = 0
    let error: unknown
    /** Set by the first failing pump; later ones must not report or restart again. */
    let failed = false

    const alive = () => !this.stopping && this.running && gen === this.generation && token === this.readToken

    const releaseAll = () => {
      for (const release of parked.values()) release()
      parked.clear()
    }

    /**
     * Dispatch the chunks this pipeline completed but can no longer park —
     * it is unwinding after a read failure, or was superseded by a restart.
     * A recorded turn that consumed no stream bytes (a stall, a zero-length
     * packet, the rejected transfer itself) passes immediately; the flush
     * stops at the first turn not settled yet, so the bytes reach the stream
     * owner in submission order — the one ordering rule the reassembler
     * cannot do without. Parked pumps whose turn is consumed this way are
     * released; they see the pipeline dead and exit instead of resubmitting.
     */
    const flushLate = () => {
      for (;;) {
        if (empty.delete(nextToParse)) {
          nextToParse++
          continue
        }
        const bytes = ready.get(nextToParse)
        if (bytes === undefined) return
        const seq = nextToParse
        ready.delete(seq)
        parked.get(seq)?.()
        parked.delete(seq)
        nextToParse++
        this.adoptBytes(bytes, session, gen)
      }
    }

    const drain = () => {
      for (;;) {
        if (!alive() || error !== undefined) {
          // Superseded mid-drain, or unwinding after a read failure: unpark
          // every pump so they unwind instead of waiting for a parse turn
          // that will never come, then hand the chunks that already
          // completed — in submission order — to whoever owns the stream
          // now. Dropping them would lose frames and can leave the
          // reassembler mid-frame.
          releaseAll()
          flushLate()
          return
        }
        if (empty.delete(nextToParse)) {
          nextToParse++
          continue
        }
        const bytes = ready.get(nextToParse)
        if (bytes === undefined) return
        ready.delete(nextToParse)
        parked.get(nextToParse)?.()
        parked.delete(nextToParse)
        nextToParse++
        this.dispatchBytes(bytes, session)
      }
    }

    /**
     * One slot's read failed. Report and restart without waiting for the
     * other slots' outstanding transfers: WebUSB cannot cancel them, and on
     * a quiet bus waiting for their completions could stall the capture
     * indefinitely with no error shown. Restarting early loses nothing —
     * this pipeline's completions — the ones still outstanding and the ones
     * already parked in the ordering queue — are flushed into the restarted
     * stream (flushLate), in submission order, ahead of the new pipeline's
     * own transfers.
     */
    const fail = async (e: unknown) => {
      if (failed) {
        // A later failing slot: the first one owns reporting and restart.
        // Its recorded hole may have released this queue's backlog.
        drain()
        return
      }
      failed = true
      error = e
      // Unpark every slot, and flush the chunks that completed out of turn
      // into the stream that continues after the restart.
      drain()
      if (!alive()) return
      const reason = e instanceof Error ? e.message : String(e)
      // Surface the failure instead of letting the capture silently stall.
      // Deduped: one banner update per distinct error, then recovery clears it.
      this.reportReadError(`USB read failed: ${reason} · retrying`)
      this.readBackoffMs = Math.min(this.readBackoffMs * 2, 2000)
      await new Promise((r) => setTimeout(r, this.readBackoffMs))
      if (alive()) void this.readLoop(gen)
    }

    const pump = async (): Promise<void> => {
      while (alive() && error === undefined) {
        // Assigned and submitted atomically (no await in between), so seq
        // order is exactly the order the host queued the IN requests.
        const seq = nextSeq++
        let chunk: Uint8Array
        try {
          const result = await device.transferIn(endpoint, readSize)
          if (!alive() || error !== undefined) {
            // Superseded by a restart, or unwinding after a read error.
            // Parking here would hang, and dispatching on the spot would
            // reorder this chunk against its siblings — two dead-pipeline
            // transfers can still complete out of order. Record the turn
            // (bytes, or the fact that none were consumed) and flush
            // whatever is now contiguous: they are still the device's next
            // stream bytes, owed to whoever owns the stream now.
            if (result.status === "ok" && result.data && result.data.byteLength > 0) {
              ready.set(seq, this.copyData(result.data))
            } else {
              empty.add(seq)
            }
            flushLate()
            return
          }
          if (result.status === "stall") {
            // No stream bytes: let the turn advance, then retry the slot.
            empty.add(seq)
            drain()
            await device.clearHalt("in", endpoint)
            continue
          }
          if (result.status !== "ok" || !result.data || result.data.byteLength === 0) {
            // A zero-length completion consumes no stream bytes; skipping
            // its turn keeps parse order aligned with stream order.
            empty.add(seq)
            drain()
            continue
          }
          this.reportReadError(undefined)
          this.readBackoffMs = 200
          // One copy per transfer: the view is only guaranteed valid while the
          // promise settles, and out-of-order completions are held across turns.
          chunk = this.copyData(result.data)
        } catch (e) {
          // A rejected transfer consumed its submission turn without
          // delivering adoptable bytes. Record the hole so completions
          // after it are not stranded behind a turn that never arrives.
          empty.add(seq)
          void fail(e)
          return
        }
        ready.set(seq, chunk)
        await new Promise<void>((resolve) => {
          parked.set(seq, resolve)
          drain()
        })
      }
    }

    await Promise.all(Array.from({ length: RX_PIPELINE_DEPTH }, () => pump()))
  }

  /**
   * One chunk a dead pipeline delivered once its ordering queue flushed
   * (flushLate). WebUSB cannot cancel outstanding transfers, and the host
   * serves requests on an endpoint in submission order — so reads queued
   * before a restart are the ones that receive the new session's first
   * bytes, including its TX echoes. Dropping them would strand those echoes
   * and block the send path after every stop/start, so they are forwarded to
   * the live session.
   *
   * The wire has no session tag, so ownership cannot be proven: if these
   * bytes turn out to be a stale tail, the receiving framer resynchronises
   * on frame-header invariants (see FrameReassembler.plausibleHeader) rather
   * than desynchronising for the rest of the capture. Same-generation
   * read-error restarts keep the session and are always adopted; a plain
   * stop() (not running) drops everything.
   */
  private adoptBytes(bytes: Uint8Array, session: ReadSession, gen: number): void {
    if (this.stopping || !this.running || !this.session) return
    // Same session under a newer generation: start() bumped the generation
    // but has not installed the new session yet, so these bytes can still be
    // the previous capture's tail — drop them.
    if (this.session === session && gen !== this.generation) return
    this.dispatchBytes(bytes, this.session)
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
    session.framer.push(bytes, (frame) => this.emit(frame))
  }

  /** Extend the raw timestamp, settle the echo window, then hand one frame to every listener. */
  private emit(frame: WireFrame): void {
    // The framer decodes the device's raw 32-bit µs counter; extend it here
    // so frames and the session anchor (alignClock extends the same way)
    // share one monotonic epoch across the ~71.6-minute counter wrap.
    if (frame.timestampUs !== undefined) frame.timestampUs = this.extendTimestamp(frame.timestampUs)
    if (frame.echoId !== ECHO_ID_RX) {
      this.resolveEcho(frame.echoId, (frame.flags & GS_CAN_FLAG_TX_FAILED) !== 0 ? "failed" : "confirmed")
    }
    for (const fn of this.listeners) {
      try {
        fn(frame)
      } catch {
        /* a listener error must not kill the read pipeline */
      }
    }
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

  private encodeTiming(t: Bittiming): Uint8Array {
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

  /**
   * Bit timing for a requested bitrate. `calcBittiming` is a port of the
   * kernel's can_calc_bittiming(), so the quanta sent to the adapter are the
   * same ones `ip link set can0 bitrate …` would have produced — including the
   * per-band sample point (87.5 / 80 / 75 %), which a fixed "closest to 87.5"
   * search gets wrong above 500 kbit/s.
   */
  private computeTiming(bt: BtConst, bitrate: number, dataPhase: boolean): Bittiming {
    const words = dataPhase && bt.dbtConst ? bt.dbtConst : bt.btConst
    return calcBittiming(bt.fclkCan, bitrate, bittimingConstFrom(words))
  }
}
