import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Usb, TriangleAlert, X, CircleHelp, Sun, Moon, CirclePause, CirclePlay, Activity } from "lucide-react"
import { GsUsbDevice, parseUsbId, type FrameListener } from "@/gsusb/device"
import {
  GS_CAN_FEATURE_HW_TIMESTAMP,
  GS_CAN_FEATURE_LISTEN_ONLY,
  GS_CAN_FEATURE_LOOP_BACK,
  GS_CAN_FEATURE_ONE_SHOT,
  GS_CAN_FEATURE_PRESUME_ACK,
  GS_CAN_FEATURE_TRIPLE_SAMPLE,
} from "@/gsusb/protocol"
import { parseCanutils, requestToIdAndData } from "@/gsusb/parse"
import { parseDbc, type DbcDatabase } from "@/gsusb/dbc"
import { useFrameStore } from "@/hooks/useFrameStore"
import { usePersistentState } from "@/hooks/usePersistentState"
import { useMediaQuery } from "@/hooks/useMediaQuery"
import { Toolbar, type ChannelConfig } from "@/components/Toolbar"
import { FrameTable, DEFAULT_WIDTHS, type ColumnWidths } from "@/components/FrameTable"
import { FilterBar } from "@/components/FilterBar"
import { SendBar, type SendResult, type SendHistoryEntry } from "@/components/SendBar"
import { DevicePanel, type DeviceInfo } from "@/components/DevicePanel"
import { DbcManager } from "@/components/DbcManager"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger, TooltipProvider } from "@/components/ui/tooltip"
import { DEFAULT_FILTER, DEFAULT_TRIGGER, matchesFilter, type CaptureFilter, type TriggerConfig } from "@/lib/filter"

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
  const [theme, setTheme] = usePersistentState<"light" | "dark">("theme", "light")
  const [filter, setFilter] = usePersistentState<CaptureFilter>("filter", DEFAULT_FILTER)
  const [trigger, setTrigger] = usePersistentState<TriggerConfig>("trigger", DEFAULT_TRIGGER)
  const [widths, setWidths] = usePersistentState<ColumnWidths>("colwidths", DEFAULT_WIDTHS)
  const [sendHistory, setSendHistory] = usePersistentState<SendHistoryEntry[]>("sendhistory", [])
  const [dbcText, setDbcText] = usePersistentState<string>("dbc", "")
  const [dbcFileName, setDbcFileName] = usePersistentState<string>("dbcname", "")

  const [connected, setConnected] = useState(false)
  const [running, setRunning] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [deviceInfo, setDeviceInfo] = useState<DeviceInfo | null>(null)
  const [paused, setPaused] = useState(false)
  const [deviceOpen, setDeviceOpen] = useState(false)
  const [clockOffsetUs, setClockOffsetUs] = useState<number | undefined>(undefined)
  const deviceRef = useRef<GsUsbDevice | null>(null)
  const wide = useMediaQuery("(min-width: 1024px)")

  const dbc = useMemo<DbcDatabase | null>(() => {
    if (!dbcText) return null
    try {
      return parseDbc(dbcText)
    } catch {
      return null
    }
  }, [dbcText])

  const { rows, stats, triggerState, push, clear, seedAnchor, setPaused: setFramePaused, armTrigger } = useFrameStore({
    trigger, dbc, config,
  })

  // Filtering is a pure view over the full capture; computed once and shared by
  // the filter bar (count), the table and the "export filtered" action.
  const filteredRows = useMemo(() => rows.filter((r) => matchesFilter(r, filter, r.dbcText)), [rows, filter])

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark")
  }, [theme])

  // The first version stored an empty pair while the boxes only showed placeholders.
  // An empty pair is left out of the chooser, which Chrome reports as no compatible device.
  useEffect(() => {
    if (!customUsbId.vid.trim() && !customUsbId.pid.trim()) setCustomUsbId(DEFAULT_USB_ID)
    // Only repair a saved blank pair. Later edits, including clearing one field, stay as typed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const frameListener = useMemo<FrameListener>(() => (frame) => push(frame), [push])

  const startOptions = useCallback(
    (dev: GsUsbDevice) => {
      // Persisted settings may come from a different adapter. Mask against the
      // connected device's capabilities so MODE START is never sent a flag
      // the firmware does not advertise.
      const f = dev.btConst.feature
      const has = (bit: number) => (f & bit) !== 0
      return {
        channel: config.channel ?? 0,
        bitrate: config.bitrate,
        dataBitrate: config.dataBitrate,
        fd: config.fd && dev.fdCapable,
        listenOnly: config.listenOnly && has(GS_CAN_FEATURE_LISTEN_ONLY),
        loopBack: config.loopBack && has(GS_CAN_FEATURE_LOOP_BACK),
        presumeAck: !!config.presumeAck && has(GS_CAN_FEATURE_PRESUME_ACK),
        oneShot: config.oneShot && has(GS_CAN_FEATURE_ONE_SHOT),
        tripleSample: config.tripleSample && has(GS_CAN_FEATURE_TRIPLE_SAMPLE),
        hwTimestamp: config.hwTimestamp && has(GS_CAN_FEATURE_HW_TIMESTAMP),
      }
    },
    [config],
  )

  const resetConnectionState = useCallback(() => {
    deviceRef.current = null
    setConnected(false)
    setRunning(false)
    setDeviceInfo(null)
    setClockOffsetUs(undefined)
    // A new session must not inherit the previous adapter's capture/stats or
    // channel-start anchor (a plain Clear keeps the latter).
    clear(false)
  }, [clear])

  const handleConnect = useCallback(async () => {
    setBusy(true)
    setError(null)
    setNotice(null)
    let dev: GsUsbDevice | null = null
    try {
      const vendorId = parseUsbId(customUsbId.vid)
      const productId = parseUsbId(customUsbId.pid)
      dev = await GsUsbDevice.requestPair(vendorId !== undefined && productId !== undefined ? { vendorId, productId } : undefined)
      dev.onFrame(frameListener)
      dev.onError((message) => setError(message ?? null))
      deviceRef.current = dev
      setDeviceInfo({
        productName: dev.productName,
        serialNumber: dev.serialNumber,
        swVersion: dev.swVersion,
        hwVersion: dev.hwVersion,
        channels: dev.icount + 1,
        features: dev.btConst.feature,
        fdCapable: dev.fdCapable,
        fclkCan: dev.btConst.fclkCan,
      })
      setConnected(true)
      const started = await dev.start({
        ...startOptions(dev),
        // Runs inside start(), before any frame is delivered. Seeding after
        // the await loses the race to a fast first echo.
        onStarted: ({ timestampUs, wallTime }) => seedAnchor(timestampUs, wallTime),
      })
      // A superseded start resolves without starting a channel; only the
      // committed session may drive the UI state.
      if (started) {
        setRunning(true)
        setClockOffsetUs(dev.clockOffset)
      }
    } catch (e) {
      if (dev) await dev.disconnect().catch(() => {})
      setError(e instanceof Error ? (e.name === "NotFoundError" ? "No device selected" : e.message) : String(e))
      resetConnectionState()
    } finally {
      setBusy(false)
    }
  }, [customUsbId.vid, customUsbId.pid, frameListener, startOptions, resetConnectionState, seedAnchor])

  const handleDisconnect = useCallback(async () => {
    setBusy(true)
    try {
      await deviceRef.current?.disconnect()
    } finally {
      resetConnectionState()
      setBusy(false)
    }
  }, [resetConnectionState])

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
      setNotice("USB device disconnected — capture stopped. Reconnect the adapter to resume.")
    }
    navigator.usb.addEventListener("disconnect", onUsbDisconnect)
    return () => navigator.usb.removeEventListener("disconnect", onUsbDisconnect)
  }, [connected, resetConnectionState])

  const handleStart = useCallback(async () => {
    const dev = deviceRef.current
    if (!dev) return
    setBusy(true)
    setError(null)
    try {
      const started = await dev.start({
        ...startOptions(dev),
        onStarted: ({ timestampUs, wallTime }) => seedAnchor(timestampUs, wallTime),
      })
      if (started) {
        setRunning(true)
        setClockOffsetUs(dev.clockOffset)
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }, [startOptions, seedAnchor])

  const handleStop = useCallback(async () => {
    const dev = deviceRef.current
    if (!dev) return
    setBusy(true)
    try {
      const stopped = await dev.stop()
      // A newer start may have won while RESET was in flight; the device is
      // still running then, so leave the UI state alone.
      if (stopped) setRunning(false)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }, [])

  const handleSend = useCallback(
    async (lines: string[], count: number, intervalMs: number, signal: AbortSignal): Promise<SendResult> => {
      let sent = 0
      try {
        const dev = deviceRef.current
        if (!dev || !running) throw new Error("Channel is not running")
        // Parse every line up front so a syntax error fails before any frame leaves.
        const reqs = lines.map((line) => {
          const req = parseCanutils(line)
          if (req.isFd && !dev.fdCapable) throw new Error("This adapter does not support CAN FD")
          if (req.isFd && !config.fd) throw new Error("Enable CAN FD on the channel before sending FD frames")
          return { ...requestToIdAndData(req), isFd: req.isFd, brs: req.brs }
        })
        for (let i = 0; i < count; i++) {
          if (signal.aborted) break
          for (let j = 0; j < reqs.length; j++) {
            if (signal.aborted) break
            const { canId, data, dlc, isFd, brs } = reqs[j]
            await dev.send(canId, data, { fd: isFd, brs, dlc })
            sent++
            if (intervalMs > 0 && (j < reqs.length - 1 || i < count - 1)) await abortableSleep(intervalMs, signal)
          }
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
      }
      return { sent, aborted: signal.aborted }
    },
    [running, config.fd],
  )

  const getErrorState = useMemo(() => {
    if (!connected) return null
    return () => deviceRef.current!.readErrorState()
  }, [connected])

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
      if (target?.closest("input, textarea, select, button, [contenteditable='true']")) return
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "l") {
        e.preventDefault()
        clear()
      } else if (e.code === "Space" && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault()
        togglePause(!paused)
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [clear, togglePause, paused])

  useEffect(() => {
    return () => {
      void deviceRef.current?.disconnect().catch(() => {})
    }
  }, [])

  const panelClass = "flex w-72 shrink-0 flex-col gap-4 overflow-y-auto border-l bg-card p-4"
  const panelProps = { info: deviceInfo, running, getErrorState, stats }
  // Persisted listen-only is masked by the connected adapter, same as MODE
  // START. An unsupported checkbox stays visually off but the saved flag can
  // still be true; the composer has to follow the flag that was actually sent.
  const listenOnlyActive = config.listenOnly && ((deviceInfo?.features ?? 0) & GS_CAN_FEATURE_LISTEN_ONLY) !== 0
  // Same masking for CAN FD: startOptions() drops the FD mode when the adapter
  // does not advertise it, so the composer must not offer FD syntax either.
  const fdActive = config.fd && (deviceInfo?.fdCapable ?? false)
  const fdHint = config.fd && deviceInfo && !deviceInfo.fdCapable
    ? "This adapter does not support CAN FD — FD syntax is disabled"
    : undefined

  return (
    <TooltipProvider>
      <div className="flex h-screen flex-col overflow-hidden">
        {/* App bar */}
        <header className="flex h-12 shrink-0 items-center gap-3 border-b bg-card px-3 sm:px-4">
          <div className="flex size-7 items-center justify-center rounded-md bg-primary text-primary-foreground">
            <Usb className="size-4" />
          </div>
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
              <span className="flex items-center gap-1.5 rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-1 font-mono text-[10px] text-amber-600 dark:text-amber-400">
                VIEW FROZEN · recording
              </span>
            )}
            {connected && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant={paused ? "secondary" : "ghost"} size="icon-sm" onClick={() => togglePause(!paused)}
                    aria-label={paused ? "Resume view (Space)" : "Freeze view (Space)"}>
                    {paused ? <CirclePlay /> : <CirclePause />}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{paused ? "Resume view — buffered frames appear now (Space)" : "Freeze view — frames are still recorded and counted (Space)"}</TooltipContent>
              </Tooltip>
            )}
            {!wide && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon-sm" onClick={() => setDeviceOpen(true)} aria-label="Show device panel"><Activity /></Button>
                </TooltipTrigger>
                <TooltipContent>Device & Bus (statistics / TEC / REC)</TooltipContent>
              </Tooltip>
            )}
            <Tooltip>
              <TooltipTrigger asChild>
                <a href="https://www.kernel.org/doc/html/latest/networking/can.html" target="_blank" rel="noreferrer"
                  className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground" aria-label="SocketCAN documentation">
                  <CircleHelp />
                </a>
              </TooltipTrigger>
              <TooltipContent>SocketCAN / canutils reference</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon-sm" onClick={() => setTheme(theme === "dark" ? "light" : "dark")} aria-label="Toggle theme">
                  {theme === "dark" ? <Sun /> : <Moon />}
                </Button>
              </TooltipTrigger>
              <TooltipContent>Toggle theme</TooltipContent>
            </Tooltip>
          </div>
        </header>

        {error && (
          <div className="flex shrink-0 items-center gap-2 border-b bg-destructive/10 px-4 py-1.5 text-xs text-destructive">
            <TriangleAlert className="size-3.5 shrink-0" />
            <span className="flex-1">{error}</span>
            <Button variant="ghost" size="icon-sm" className="size-6" onClick={() => setError(null)} aria-label="Dismiss error"><X className="size-3" /></Button>
          </div>
        )}
        {notice && (
          <div className="flex shrink-0 items-center gap-2 border-b bg-amber-500/10 px-4 py-1.5 text-xs text-amber-700 dark:text-amber-300">
            <Usb className="size-3.5 shrink-0" />
            <span className="flex-1">{notice}</span>
            <Button variant="ghost" size="icon-sm" className="size-6" onClick={() => setNotice(null)} aria-label="Dismiss notice"><X className="size-3" /></Button>
          </div>
        )}

        <Toolbar
          connected={connected}
          running={running}
          deviceName={deviceInfo?.productName ?? ""}
          features={deviceInfo?.features ?? 0}
          channels={deviceInfo?.channels ?? 1}
          config={config}
          onConfigChange={(patch) => setConfig((prev) => ({ ...prev, ...patch }))}
          customVid={customUsbId.vid}
          customPid={customUsbId.pid}
          onCustomIdChange={(patch) => setCustomUsbId((prev) => ({ ...prev, ...patch }))}
          onConnect={handleConnect}
          onDisconnect={handleDisconnect}
          onStart={handleStart}
          onStop={handleStop}
          busy={busy}
          dbcManager={
            <DbcManager
              dbc={dbc}
              fileName={dbcFileName}
              onLoad={(parsed, name, text) => { setDbcText(text); setDbcFileName(name); setNotice(`DBC loaded: ${parsed.messages.length} messages, ${parsed.messages.reduce((n, m) => n + m.signals.length, 0)} signals`) }}
              onClear={() => { setDbcText(""); setDbcFileName("") }}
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

        <main className="app-canvas flex min-h-0 flex-1">
          <div className="flex min-w-0 flex-1 flex-col">
            <FrameTable
              rows={filteredRows}
              allRows={rows}
              stats={stats}
              onClear={clear}
              paused={paused}
              running={running}
              connected={connected}
              customVid={customUsbId.vid}
              customPid={customUsbId.pid}
              dbcLoaded={dbc !== null}
              widths={{ ...DEFAULT_WIDTHS, ...widths }}
              onWidthsChange={setWidths}
              clockOffsetUs={clockOffsetUs}
            />
            <SendBar
              fdEnabled={fdActive}
              fdHint={fdHint}
              disabled={!running || listenOnlyActive}
              hint={running && listenOnlyActive ? "Listen-only mode — a monitor never transmits, sending is disabled" : undefined}
              onSend={handleSend}
              history={sendHistory}
              onHistoryChange={setSendHistory}
            />
          </div>
          {wide ? (
            <DevicePanel {...panelProps} className={panelClass} />
          ) : (
            deviceOpen && (
              <div className="fixed inset-0 z-40 flex justify-end bg-black/40" onClick={() => setDeviceOpen(false)}>
                <div className="h-full" onClick={(e) => e.stopPropagation()}>
                  <DevicePanel {...panelProps} className={`${panelClass} h-full w-[min(20rem,88vw)] shadow-xl`} onClose={() => setDeviceOpen(false)} />
                </div>
              </div>
            )
          )}
        </main>
      </div>
    </TooltipProvider>
  )
}
