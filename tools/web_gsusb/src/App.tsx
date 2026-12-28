/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { Usb, TriangleAlert, X, CirclePause, CirclePlay, Activity, FileCode2, Compass } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { CoachmarkTour } from "@/components/CoachmarkTour"
import { DbcManager } from "@/components/DbcManager"
import { DevicePanel, type DeviceInfo } from "@/components/DevicePanel"
import { ErrorBanner } from "@/components/ErrorBanner"
import { FilterBar } from "@/components/FilterBar"
import { FrameTable, DEFAULT_WIDTHS, type ColumnWidths } from "@/components/FrameTable"
import { SendBar, type SendResult, type SendProgress, type SendHistoryEntry } from "@/components/SendBar"
import { ThemeToggle } from "@/components/ThemeToggle"
import { Toolbar, type ChannelConfig } from "@/components/Toolbar"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger, TooltipProvider } from "@/components/ui/tooltip"
import { BUS_OFF, ChannelBusState, type BusStatus } from "@/gsusb/busState"
import { parseDbc, type DbcDatabase } from "@/gsusb/dbc"
import { GsUsbDevice, parseUsbId } from "@/gsusb/device"
import { parseCanutils, requestToIdAndData } from "@/gsusb/parse"
import { GS_CAN_FEATURE_GET_STATE } from "@/gsusb/protocol"
import { useFrameStore } from "@/hooks/useFrameStore"
import { useMediaQuery } from "@/hooks/useMediaQuery"
import { usePersistentState } from "@/hooks/usePersistentState"
import { effectiveConfig } from "@/lib/channelConfig"
import {
  DEFAULT_FILTER,
  DEFAULT_TRIGGER,
  isFilterActive,
  matchesFilter,
  type CaptureFilter,
  type TriggerConfig,
} from "@/lib/filter"
import { detectOs } from "@/lib/platform"
import { applyTheme, DEFAULT_THEME, normalizeThemePreference, resolveTheme, type ThemePreference } from "@/lib/theme"

/** How long a channel may stay silent before the missing-ACK hint fires. */
const NO_ACK_HINT_MS = 5000

/** Menuconfig defaults. A blank pair is not sent to the browser chooser. */
const DEFAULT_USB_ID = { vid: "303a", pid: "4020" }

const DEFAULT_CONFIG: ChannelConfig = {
  channel: 0,
  bitrate: 500000,
  dataBitrate: 2000000,
  fd: false,
  listenOnly: false,
  loopBack: false,
  presumeAck: false,
  oneShot: false,
  tripleSample: false,
  hwTimestamp: true,
}

/** Wait for the next send slot, but wake up immediately when the user stops. */
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const timer = window.setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      window.clearTimeout(timer)
      resolve()
    }
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

export default function App() {
  const [config, setConfig] = usePersistentState<ChannelConfig>("channel", DEFAULT_CONFIG)
  const [customUsbId, setCustomUsbId] = usePersistentState("usbid", DEFAULT_USB_ID)
  const [storedThemePreference, setThemePreference] = usePersistentState<ThemePreference>("theme", DEFAULT_THEME)
  const themePreference = normalizeThemePreference(storedThemePreference)
  const [filter, setFilter] = usePersistentState<CaptureFilter>("filter", DEFAULT_FILTER)
  const [trigger, setTrigger] = usePersistentState<TriggerConfig>("trigger", DEFAULT_TRIGGER)
  const [widths, setWidths] = usePersistentState<ColumnWidths>("colwidths", DEFAULT_WIDTHS)
  const [sendHistory, setSendHistory] = usePersistentState<SendHistoryEntry[]>("sendhistory", [])
  const [dbcText, setDbcText] = usePersistentState<string>("dbc", "", () =>
    showNotice(
      "Storage quota exceeded — the DBC stays loaded for this session but will not survive a reload.",
      10000,
      "dbc",
    ),
  )
  const [dbcFileName, setDbcFileName] = usePersistentState<string>("dbcname", "")
  /** The tour shows itself once; the header button reopens it afterwards. */
  const [tourSeen, setTourSeen] = usePersistentState<boolean>("tourseen", false)
  const [tourOpen, setTourOpen] = useState(false)
  /** Bumped on every open: a click on the header button while the tour is showing starts it over. */
  const [tourRun, setTourRun] = useState(0)

  const [connected, setConnected] = useState(false)
  const [running, setRunning] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** Real ids of the adapter a connection error came from, when recoverable. */
  const [failedIds, setFailedIds] = useState<{ vendorId: number; productId: number } | null>(null)
  const [notice, setNotice] = useState<{ msg: string; icon: "usb" | "dbc" } | null>(null)
  const [deviceInfo, setDeviceInfo] = useState<DeviceInfo | null>(null)
  const [paused, setPaused] = useState(false)
  const [deviceOpen, setDeviceOpen] = useState(false)
  const [clockOffsetUs, setClockOffsetUs] = useState<number | undefined>(undefined)
  const deviceRef = useRef<GsUsbDevice | null>(null)
  const sessionRef = useRef<ChannelBusState | null>(null)
  /** The missing-ACK hint fires at most once per channel session. */
  const noAckHinted = useRef(false)
  /** Active USB read error message, so read recovery only clears its own banner. */
  const readErrorRef = useRef<string | null>(null)
  const [busStatus, setBusStatus] = useState<BusStatus | null>(null)
  /**
   * Capability-masked settings the running session actually uses — what
   * `startOptions()` put in MODE START. The frame store needs these rather than
   * the persisted preference: a saved loopback flag the adapter does not
   * support would keep it discarding TX echoes that really are on the wire.
   */
  const [activeConfig, setActiveConfig] = useState<ChannelConfig | null>(null)
  /** Sending is refused by the driver after a lost echo; needs a restart. */
  const [txStalled, setTxStalled] = useState(false)
  const wide = useMediaQuery("(min-width: 1024px)")
  const systemPrefersDark = useMediaQuery("(prefers-color-scheme: dark)")
  // The header button cycles light → dark → system; its icon shows the stored
  // preference, so "system" stays distinguishable from an explicit pick.
  const theme = resolveTheme(themePreference, systemPrefersDark)
  // The platform never changes while the page is open, so it is read once.
  const os = useMemo(() => detectOs(), [])

  // First visit only. Deferred one frame so the anchored controls — including
  // the device sidebar, which depends on the breakpoint — have been laid out
  // before a step tries to measure them.
  useEffect(() => {
    if (tourSeen) return
    const frame = window.requestAnimationFrame(() => setTourOpen(true))
    return () => window.cancelAnimationFrame(frame)
  }, [tourSeen])

  const closeTour = useCallback(() => {
    setTourOpen(false)
    setTourSeen(true)
  }, [setTourSeen])
  // Only a false → true change resets the tour's step, so a click while it is
  // already open remounts it instead of setting the same state again.
  const openTour = useCallback(() => {
    setTourRun((n) => n + 1)
    setTourOpen(true)
  }, [])

  const dbc = useMemo<DbcDatabase | null>(() => {
    if (!dbcText) return null
    try {
      return parseDbc(dbcText)
    } catch {
      return null
    }
  }, [dbcText])

  const {
    rows,
    stats,
    triggerState,
    push,
    clear,
    seedAnchor,
    setPaused: setFramePaused,
    armTrigger,
  } = useFrameStore({
    trigger,
    dbc,
    config: activeConfig ?? config,
  })

  const filterActive = useMemo(() => isFilterActive(filter), [filter])
  // Filtering is a pure view over the full capture; computed once and shared by
  // the filter bar (count), the table and the "export filtered" action. With no
  // active filter, share the array identity so a render never re-runs it.
  const filteredRows = useMemo(
    () => (filterActive ? rows.filter((r) => matchesFilter(r, filter, r.dbcText)) : rows),
    [rows, filter, filterActive],
  )
  // Stable identity: FrameRowView rows are memoised and a fresh object here
  // would defeat that on every app render.
  const mergedWidths = useMemo(() => ({ ...DEFAULT_WIDTHS, ...widths }), [widths])
  useEffect(() => {
    applyTheme(document, theme)
  }, [theme])

  useEffect(() => {
    if (!deviceOpen) return
    const onKey = (e: KeyboardEvent) => {
      // preventDefault marks the key as taken, so an open tour leaves it here.
      if (e.key === "Escape") {
        e.preventDefault()
        setDeviceOpen(false)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [deviceOpen])

  // The first version stored an empty pair while the boxes only showed placeholders.
  // An empty pair is left out of the chooser, which Chrome reports as no compatible device.
  // Only a saved blank pair is repaired; later edits, including clearing one
  // field, stay as typed. A functional update keeps this free of stale state.
  useEffect(() => {
    setCustomUsbId((prev) => (!prev.vid.trim() && !prev.pid.trim() ? DEFAULT_USB_ID : prev))
  }, [setCustomUsbId])

  const endSession = useCallback(() => {
    sessionRef.current?.close()
    sessionRef.current = null
    setBusStatus(null)
    setActiveConfig(null)
    setTxStalled(false)
    noAckHinted.current = false
  }, [])

  // Transient notices (DBC loaded, invalid VID/PID) fade on their own; the
  // hot-unplug notice stays until dismissed.
  const noticeTimer = useRef<number | undefined>(undefined)
  const showNotice = useCallback((msg: string, autoHideMs?: number, icon: "usb" | "dbc" = "usb") => {
    window.clearTimeout(noticeTimer.current)
    setNotice({ msg, icon })
    noticeTimer.current = autoHideMs ? window.setTimeout(() => setNotice(null), autoHideMs) : undefined
  }, [])
  const hideNotice = useCallback(() => {
    window.clearTimeout(noticeTimer.current)
    setNotice(null)
  }, [])

  const startOptions = useCallback(
    (dev: GsUsbDevice) =>
      effectiveConfig(config, {
        features: dev.btConst.feature,
        fdCapable: dev.fdCapable,
        channels: dev.icount + 1,
      }),
    [config],
  )

  // What the composer offers has to follow the settings that will actually be
  // sent, so it reads the same masked values as startOptions(): an unsupported
  // listen-only / FD checkbox stays visually off while the saved flag is still
  // true, and neither may enable a mode MODE START would have dropped.
  const uiConfig = useMemo(() => (deviceInfo ? effectiveConfig(config, deviceInfo) : null), [config, deviceInfo])

  const resetConnectionState = useCallback(() => {
    endSession()
    // A freeze is a view state of one session. Leaving it set would open the
    // next session frozen, with its frames queued out of sight.
    setPaused(false)
    setFramePaused(false)
    deviceRef.current = null
    readErrorRef.current = null
    setConnected(false)
    setRunning(false)
    setDeviceInfo(null)
    setClockOffsetUs(undefined)
    // A new session must not inherit the previous adapter's capture/stats or
    // channel-start anchor (a plain Clear keeps the latter).
    clear(false)
  }, [clear, endSession, setFramePaused])

  const startChannel = useCallback(
    async (dev: GsUsbDevice) => {
      const options = startOptions(dev)
      if (
        (await dev.start({
          ...options,
          onStarted: ({ timestampUs, wallTime }) => {
            if (deviceRef.current !== dev) return
            endSession()
            sessionRef.current = new ChannelBusState(
              options.channel,
              (dev.btConst.feature & GS_CAN_FEATURE_GET_STATE) !== 0,
            )
            // Runs before any frame from this session can be delivered.
            setActiveConfig(options)
            seedAnchor(timestampUs, wallTime)
          },
        })) &&
        deviceRef.current === dev &&
        sessionRef.current
      ) {
        setRunning(true)
        setClockOffsetUs(dev.clockOffset)
      }
    },
    [endSession, startOptions, seedAnchor],
  )

  const handleConnect = useCallback(
    async (forcePicker = false) => {
      setBusy(true)
      setError(null)
      setFailedIds(null)
      setNotice(null)
      const vendorId = parseUsbId(customUsbId.vid)
      const productId = parseUsbId(customUsbId.pid)
      const custom = vendorId !== undefined && productId !== undefined ? { vendorId, productId } : undefined
      // A malformed pair would otherwise be left out of the picker silently,
      // and the user's adapter "mysteriously" does not appear in the list.
      if (!custom && (customUsbId.vid.trim() || customUsbId.pid.trim())) {
        showNotice(
          `VID "${customUsbId.vid.trim()}" / PID "${customUsbId.pid.trim()}" is not a 1–4 digit hex pair — it was left out of the device picker.`,
          8000,
        )
      }
      let dev: GsUsbDevice | null = null
      try {
        // Skip the browser picker when exactly one granted adapter matches:
        // reconnecting after an unplug or page reload should not require
        // re-selecting the only device in the list.
        if (!forcePicker) dev = await GsUsbDevice.reconnectGranted(custom)
        if (!dev) dev = await GsUsbDevice.requestPair(custom)
        const opened = dev
        opened.onFrame((frame) => {
          if (deviceRef.current !== opened) return
          const session = sessionRef.current
          if (session?.observe(frame)) setBusStatus(session.status)
          push(frame)
        })
        opened.onError((message) => {
          if (deviceRef.current !== opened) return
          if (message) {
            readErrorRef.current = message
            setError(message)
          } else if (readErrorRef.current !== null) {
            const prevReadError = readErrorRef.current
            readErrorRef.current = null
            setError((cur) => (cur === prevReadError ? null : cur))
          }
        })
        deviceRef.current = opened
        setDeviceInfo({
          productName: opened.productName,
          serialNumber: opened.serialNumber,
          swVersion: opened.swVersion,
          hwVersion: opened.hwVersion,
          channels: opened.icount + 1,
          features: opened.btConst.feature,
          fdCapable: opened.fdCapable,
          fclkCan: opened.btConst.fclkCan,
        })
        // Connecting does not start the channel: the capture begins only when
        // the user presses Start, so bus parameters can be set (or fixed)
        // before anything goes on the wire. A start that fails is reported by
        // handleStart without ejecting the device back to the picker.
        setConnected(true)
      } catch (e) {
        if (dev) await dev.disconnect().catch(() => {})
        // Dismissing the browser picker is a user choice, not a failure.
        if (!(e instanceof Error && e.name === "NotFoundError")) {
          setError(e instanceof Error ? e.message : String(e))
          // The picker grant survives a failed open(): recover the adapter's
          // real ids so the fix steps can fill in the udev rule even when the
          // custom fields are empty or describe a different adapter.
          setFailedIds(await GsUsbDevice.grantedIdsIfUnambiguous(custom))
        }
        resetConnectionState()
      } finally {
        setBusy(false)
      }
    },
    [customUsbId.vid, customUsbId.pid, push, resetConnectionState, showNotice],
  )

  const handleDisconnect = useCallback(async () => {
    setBusy(true)
    endSession()
    setRunning(false)
    try {
      await deviceRef.current?.disconnect()
    } finally {
      resetConnectionState()
      setBusy(false)
    }
  }, [endSession, resetConnectionState])

  // Device hot-unplug: clear state and inform the user immediately instead of
  // waiting for the next send/read to fail.
  useEffect(() => {
    if (!connected || !GsUsbDevice.isSupported()) return
    const onUsbDisconnect = (ev: Event) => {
      const detached = (ev as USBConnectionEvent).device
      const dev = deviceRef.current
      if (!dev || dev.rawDevice !== detached) return
      void dev.disconnect().catch(() => {})
      resetConnectionState()
      setError(null)
      showNotice("USB device disconnected — capture stopped. Reconnect the adapter to resume.")
    }
    navigator.usb.addEventListener("disconnect", onUsbDisconnect)
    return () => navigator.usb.removeEventListener("disconnect", onUsbDisconnect)
  }, [connected, resetConnectionState, showNotice])

  const handleStart = useCallback(async () => {
    const dev = deviceRef.current
    if (!dev) return
    setBusy(true)
    setError(null)
    try {
      await startChannel(dev)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }, [startChannel])

  const handleStop = useCallback(async () => {
    const dev = deviceRef.current
    if (!dev) return
    setBusy(true)
    endSession()
    setRunning(false)
    try {
      await dev.stop()
    } catch (e) {
      // The UI is stopped either way, but the adapter may still be streaming
      // into a deaf host — say how to get back to a known state.
      const msg = e instanceof Error ? e.message : String(e)
      setError(`${msg} — the channel may still be active on the adapter; use Disconnect to reset it`)
    } finally {
      setBusy(false)
    }
  }, [endSession])

  // Bus-off recovery in one click (`ip link set can0 restart` equivalent):
  // the controller stays deaf until the channel is started again. A failing
  // RESET is irrelevant here — the START right after re-initialises anyway.
  const handleRestart = useCallback(async () => {
    const dev = deviceRef.current
    if (!dev) return
    setBusy(true)
    setError(null)
    endSession()
    setRunning(false)
    try {
      await dev.stop().catch(() => {})
      await startChannel(dev)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }, [endSession, startChannel])

  const handleSend = useCallback(
    async (
      lines: string[],
      count: number,
      intervalMs: number,
      signal: AbortSignal,
      onProgress: (p: SendProgress) => void,
    ): Promise<SendResult> => {
      let error: string | undefined
      const session = sessionRef.current
      const dev = deviceRef.current
      if (!session || !dev || session.sendSignal.aborted) {
        return { sent: 0, confirmed: 0, failed: 0, unconfirmed: 0, aborted: true, abortReason: "channel" }
      }
      const sendSignal = AbortSignal.any([signal, session.sendSignal])
      const total = count * lines.length
      // Accounting is scoped to this burst. Echoes still outstanding from an
      // earlier, aborted one belong to it, so they can never be reported as
      // confirmations of frames this burst has not sent yet.
      const burst = dev.beginTxBurst()
      const report = () => {
        const s = burst.stats
        // Same measure as the final result: everything handed off that has
        // not resolved either way yet (in flight or timed out). Using only
        // `s.lost` here made the live number jump when the burst ended.
        onProgress({
          sent: s.sent,
          confirmed: s.confirmed,
          failed: s.failed,
          unconfirmed: Math.max(0, s.sent - s.confirmed - s.failed),
          total,
        })
      }
      const offBurst = burst.subscribe(report)
      try {
        // Parse every line up front so a syntax error fails before any frame leaves.
        const reqs = lines.map((line) => {
          const req = parseCanutils(line)
          if (req.isFd && !dev.fdCapable) throw new Error("This adapter does not support CAN FD")
          if (req.isFd && !config.fd) throw new Error("Enable CAN FD on the channel before sending FD frames")
          return { ...requestToIdAndData(req), isFd: req.isFd, brs: req.brs }
        })
        for (let i = 0; i < count && !sendSignal.aborted; i++) {
          for (let j = 0; j < reqs.length && !sendSignal.aborted; j++) {
            const { canId, data, dlc, isFd, brs } = reqs[j]
            await dev.send(canId, data, { fd: isFd, brs, dlc }, sendSignal)
            report()
            if (intervalMs > 0 && (j < reqs.length - 1 || i < count - 1)) await abortableSleep(intervalMs, sendSignal)
          }
        }
        // Do not end the burst while echoes are still outstanding: the final
        // tally should include the last frames' confirmations. Bounded by the
        // device's echo timeout so a silent adapter cannot hang the UI, and cut
        // short by Stop or a channel teardown so the composer follows at once.
        if (!sendSignal.aborted && burst.stats.sent > 0) await dev.waitTxAcks(sendSignal)
        report()
      } catch (e) {
        // Send errors belong next to the composer, not in a page-top banner.
        if (!sendSignal.aborted) error = e instanceof Error ? e.message : String(e)
      } finally {
        offBurst()
        burst.close()
        // A lost echo blocks the TX path until the channel is restarted; show
        // that where the restart button lives.
        setTxStalled(dev.txBlocked)
      }
      const s = burst.stats
      return {
        sent: s.sent,
        confirmed: s.confirmed,
        failed: s.failed,
        // Everything not accounted for by an echo: lost (timed out) or still
        // in flight when the burst was aborted or the channel torn down.
        unconfirmed: Math.max(0, s.sent - s.confirmed - s.failed),
        aborted: sendSignal.aborted,
        abortReason: sendSignal.aborted ? (signal.aborted ? "user" : "channel") : undefined,
        error,
      }
    },
    [config.fd],
  )

  // The most common bench mistake looks exactly like a broken adapter: nothing
  // else on the bus to ACK, so every send waits for an echo that never arrives
  // and the TX path ends up blocked. Say so up front instead of after a 2 s
  // timeout and a forced restart.
  const statsRef = useRef(stats)
  useEffect(() => {
    statsRef.current = stats
  }, [stats])
  useEffect(() => {
    if (!running || !uiConfig || uiConfig.listenOnly || uiConfig.presumeAck) return
    if (noAckHinted.current) return
    const timer = window.setTimeout(() => {
      const s = statsRef.current
      // Error frames are not traffic — an un-ACKed send shows up as one, so
      // counting them as "the bus is alive" would hide this exact case. A
      // confirmed TX echo does prove another node: that node ACKed the frame.
      if (s.rx - s.errors > 0 || s.tx - s.txFailed > 0) return
      noAckHinted.current = true
      showNotice(
        "Nothing has been received since the channel started. If this node is alone on the bus there is nobody to ACK a transmission, so sends will time out and block the TX path. Single-node bench? Stop, enable Presume ACK (and Loopback to see your own frames) under Advanced, then Start.",
        12000,
      )
    }, NO_ACK_HINT_MS)
    return () => window.clearTimeout(timer)
  }, [running, uiConfig, showNotice])

  // A row's resend action fills the composer; the nonce makes resending the
  // same frame twice re-apply instead of being swallowed by an unchanged prop.
  const injectNonce = useRef(0)
  const [composerInject, setComposerInject] = useState<{ text: string; nonce: number } | null>(null)
  const resendFrame = useCallback((text: string) => {
    injectNonce.current++
    setComposerInject({ text, nonce: injectNonce.current })
  }, [])

  useEffect(() => {
    const dev = deviceRef.current
    const session = sessionRef.current
    if (!running || !dev || !session?.canPoll) return
    let active = true
    let timer: number | undefined
    const poll = async () => {
      if (!active || sessionRef.current !== session) return
      const revision = session.revision
      try {
        const status = await dev.readErrorState()
        if (active && sessionRef.current === session && session.applyPoll(status, revision)) {
          setBusStatus(session.status)
        }
      } catch {
        // Keep a known bus-off state if the control request fails.
      } finally {
        if (active && sessionRef.current === session) timer = window.setTimeout(poll, 1000)
      }
    }
    void poll()
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [running, deviceInfo])

  const togglePause = useCallback(
    (p: boolean) => {
      setPaused(p)
      setFramePaused(p)
    },
    [setFramePaused],
  )

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      // The coachmark card is a dialog: Space / Ctrl+L typed there belong to it.
      if (target?.closest("input, textarea, select, button, [contenteditable='true'], [data-slot='coachmark']")) return
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "l") {
        e.preventDefault()
        clear()
      } else if (e.code === "Space" && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey && connected) {
        e.preventDefault()
        togglePause(!paused)
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [clear, togglePause, paused, connected])

  useEffect(() => {
    return () => {
      sessionRef.current?.close()
      window.clearTimeout(noticeTimer.current)
      void deviceRef.current?.disconnect().catch(() => {})
    }
  }, [])

  const handleConfigChange = useCallback(
    (patch: Partial<ChannelConfig>) => {
      setConfig((prev) => ({ ...prev, ...patch }))
    },
    [setConfig],
  )
  const handleCustomIdChange = useCallback(
    (patch: { vid?: string; pid?: string }) => {
      setCustomUsbId((prev) => ({ ...prev, ...patch }))
    },
    [setCustomUsbId],
  )
  const clearFilter = useCallback(() => setFilter(DEFAULT_FILTER), [setFilter])
  const handleClear = useCallback(() => clear(), [clear])
  const handleDismissError = useCallback(() => setError(null), [])
  const handleOpenDevice = useCallback(() => setDeviceOpen(true), [])
  const handleCloseDevice = useCallback(() => setDeviceOpen(false), [])
  const handleDbcLoad = useCallback(
    (parsed: DbcDatabase, name: string, text: string) => {
      setDbcText(text)
      setDbcFileName(name)
      showNotice(
        `DBC loaded: ${parsed.messages.length} messages, ${parsed.messages.reduce((n, m) => n + m.signals.length, 0)} signals`,
        6000,
        "dbc",
      )
    },
    [setDbcText, setDbcFileName, showNotice],
  )
  const handleDbcClear = useCallback(() => {
    setDbcText("")
    setDbcFileName("")
  }, [setDbcText, setDbcFileName])

  /** Every icon button in the header draws its glyph at this size (the base button's default is 16px). */
  const headerIcon = "size-5"
  const panelClass = "flex w-72 shrink-0 flex-col gap-4 overflow-y-auto border-l bg-card p-4"
  const panelProps = { info: deviceInfo, running, busStatus, stats }
  const busOff = busStatus?.state === BUS_OFF
  const listenOnlyActive = uiConfig?.listenOnly ?? false
  const fdActive = uiConfig?.fd ?? false
  const fdHint = !deviceInfo
    ? undefined
    : !deviceInfo.fdCapable
      ? "This adapter does not support CAN FD — FD syntax is disabled"
      : !config.fd
        ? "CAN FD is off on the channel — enable it in the toolbar to send FD frames"
        : undefined

  return (
    <TooltipProvider>
      <div className="flex h-screen flex-col overflow-hidden">
        {/* App bar */}
        <header className="flex h-12 shrink-0 items-center gap-3 border-b bg-card px-3 sm:px-4">
          <img src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" className="size-7 shrink-0 rounded-md" />
          <h1 className="text-sm font-semibold tracking-tight">WebGS-USB</h1>
          <span className="hidden text-xs text-muted-foreground sm:inline">gs_usb CAN / CAN FD analyzer</span>

          <div className="ml-auto flex items-center gap-1.5">
            {running && (
              <span className="hidden items-center gap-1.5 font-mono text-[11px] text-muted-foreground sm:flex">
                <span className="relative flex size-2">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-rx opacity-75" />
                  <span className="relative inline-flex size-2 rounded-full bg-rx" />
                </span>
                CAPTURING
              </span>
            )}
            {paused && (
              <span className="flex items-center gap-1.5 rounded border border-warning/40 bg-warning/8 px-1.5 py-1 font-mono text-[10px] text-warning">
                {running ? "VIEW FROZEN · recording" : "VIEW FROZEN"}
              </span>
            )}
            {connected && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant={paused ? "secondary" : "ghost"}
                    size="icon-sm"
                    onClick={() => togglePause(!paused)}
                    aria-label={paused ? "Resume view (Space)" : "Freeze view (Space)"}
                  >
                    {paused ? <CirclePlay className={headerIcon} /> : <CirclePause className={headerIcon} />}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  {paused
                    ? "Resume view — buffered frames appear now (Space)"
                    : "Freeze view — frames are still recorded and counted (Space)"}
                </TooltipContent>
              </Tooltip>
            )}
            {!wide && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon-sm" onClick={handleOpenDevice} aria-label="Show device panel">
                    <Activity className={headerIcon} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Device & Bus (statistics / TEC / REC)</TooltipContent>
              </Tooltip>
            )}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon-sm" onClick={openTour} aria-label="Show the guided tour">
                  <Compass className={headerIcon} />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Guided tour — what each area of the page does</TooltipContent>
            </Tooltip>
            <ThemeToggle preference={themePreference} applied={theme} onChange={setThemePreference} />
          </div>
        </header>

        {error && (
          <ErrorBanner
            error={error}
            os={os}
            customVid={customUsbId.vid}
            customPid={customUsbId.pid}
            deviceIds={failedIds}
            onDismiss={handleDismissError}
          />
        )}
        {notice && (
          <div className="flex shrink-0 items-center gap-2 border-b bg-warning/8 px-4 py-1.5 text-xs text-warning">
            {notice.icon === "dbc" ? (
              <FileCode2 className="size-3.5 shrink-0" />
            ) : (
              <Usb className="size-3.5 shrink-0" />
            )}
            <span className="flex-1">{notice.msg}</span>
            <Button variant="ghost" size="icon-sm" className="size-6" onClick={hideNotice} aria-label="Dismiss notice">
              <X className="size-3" />
            </Button>
          </div>
        )}
        {running && busOff && (
          <div className="flex shrink-0 items-center gap-2 border-b bg-destructive/10 px-4 py-1.5 text-xs text-destructive">
            <TriangleAlert className="size-3.5 shrink-0" />
            <span className="flex-1">
              Bus-off — the controller stopped participating on the bus. Check wiring, termination and bitrate, then
              restart the channel.
            </span>
            <Button
              variant="outline"
              size="sm"
              className="h-6 shrink-0 border-destructive/40 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
              disabled={busy}
              onClick={() => void handleRestart()}
            >
              Restart channel
            </Button>
          </div>
        )}
        {running && !busOff && txStalled && (
          <div className="flex shrink-0 items-center gap-2 border-b bg-destructive/10 px-4 py-1.5 text-xs text-destructive">
            <TriangleAlert className="size-3.5 shrink-0" />
            <span className="flex-1">
              A sent frame was never echoed — the adapter may still be retransmitting it, so sending stays blocked to
              keep its TX queue from overflowing. If nothing else is on the bus to ACK it, Stop, enable Presume ACK
              (Advanced), then Start again.
            </span>
            <Button
              variant="outline"
              size="sm"
              className="h-6 shrink-0 border-destructive/40 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
              disabled={busy}
              onClick={() => void handleRestart()}
            >
              Restart channel
            </Button>
          </div>
        )}

        <Toolbar
          connected={connected}
          running={running}
          deviceName={deviceInfo?.productName ?? ""}
          features={deviceInfo?.features ?? 0}
          channels={deviceInfo?.channels ?? 1}
          config={config}
          onConfigChange={handleConfigChange}
          customVid={customUsbId.vid}
          customPid={customUsbId.pid}
          onCustomIdChange={handleCustomIdChange}
          onConnect={handleConnect}
          onDisconnect={handleDisconnect}
          onStart={handleStart}
          onStop={handleStop}
          busy={busy}
          dbcManager={
            <DbcManager
              dbc={dbc}
              fileName={dbcFileName}
              onLoad={handleDbcLoad}
              onClear={handleDbcClear}
              onError={setError}
            />
          }
        />

        <FilterBar
          filter={filter}
          onFilterChange={setFilter}
          trigger={trigger}
          onTriggerChange={setTrigger}
          triggerState={triggerState}
          onArmTrigger={armTrigger}
          matched={filteredRows.length}
          total={rows.length}
        />

        <main className="flex min-h-0 flex-1 app-canvas">
          <div className="flex min-w-0 flex-1 flex-col">
            <FrameTable
              rows={filteredRows}
              allRows={rows}
              stats={stats}
              trigger={triggerState}
              onClear={handleClear}
              paused={paused}
              running={running}
              connected={connected}
              customVid={customUsbId.vid}
              customPid={customUsbId.pid}
              dbcLoaded={dbc !== null}
              showChannel={(deviceInfo?.channels ?? 1) > 1}
              filterActive={filterActive}
              widths={mergedWidths}
              onWidthsChange={setWidths}
              clockOffsetUs={clockOffsetUs}
              onResend={resendFrame}
              os={os}
              onClearFilter={clearFilter}
            />
            <SendBar
              fdEnabled={fdActive}
              fdHint={fdHint}
              disabled={!running || listenOnlyActive || busOff}
              hint={
                running && busOff
                  ? "Bus-off — restart the channel to resume sending"
                  : running && listenOnlyActive
                    ? "Listen-only mode — a monitor never transmits, sending is disabled"
                    : undefined
              }
              onSend={handleSend}
              inject={composerInject}
              history={sendHistory}
              onHistoryChange={setSendHistory}
            />
          </div>
          {wide ? (
            <DevicePanel {...panelProps} className={panelClass} />
          ) : (
            deviceOpen && (
              <div className="fixed inset-0 z-40 flex justify-end bg-scrim" onClick={() => setDeviceOpen(false)}>
                <div className="h-full" onClick={(e) => e.stopPropagation()}>
                  <DevicePanel
                    {...panelProps}
                    className={`${panelClass} h-full w-[min(20rem,88vw)] shadow-xl`}
                    onClose={handleCloseDevice}
                  />
                </div>
              </div>
            )
          )}
        </main>

        <CoachmarkTour key={tourRun} open={tourOpen} onClose={closeTour} wide={wide} />
      </div>
    </TooltipProvider>
  )
}
