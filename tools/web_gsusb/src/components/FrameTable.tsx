import { useEffect, useMemo, useRef, useState } from "react"
import { ArrowDownToLine, Trash2, ChevronRight, Pause, ChevronDown, Copy, Check } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { cn, download, formatRelative, formatTimestamp } from "@/lib/utils"
import { parseUsbId } from "@/gsusb/device"
import { frameToCanutils, type FrameKind } from "@/gsusb/parse"
import { exportText, exportBlf, exportFilename, type ExportFormat } from "@/gsusb/export"
import type { FrameRow, Stats } from "@/hooks/useFrameStore"

const KIND_STYLE: Record<FrameKind, string> = {
  STD: "bg-muted text-muted-foreground",
  EXT: "bg-muted text-muted-foreground",
  FD: "bg-muted text-foreground",
  "FD-BRS": "bg-muted text-foreground",
  RTR: "bg-muted text-foreground",
  ERR: "bg-destructive/10 text-destructive",
}

export type TimeMode = "relative" | "wall" | "device"

/** Columns whose widths can be resized and persisted. */
export const COLUMNS = [
  { key: "chev", default: 16, label: "" },
  { key: "time", default: 104, label: "Time" },
  { key: "dt", default: 72, label: "Δt" },
  { key: "dir", default: 28, label: "Dir" },
  { key: "type", default: 68, label: "Type" },
  { key: "id", default: 76, label: "ID" },
  { key: "name", default: 130, label: "Message" },
  { key: "dlc", default: 32, label: "DLC" },
] as const

export type ColumnWidths = Record<string, number>

export const DEFAULT_WIDTHS: ColumnWidths = Object.fromEntries(COLUMNS.map((c) => [c.key, c.default]))

function usbHex(id: number): string {
  return id.toString(16).padStart(4, "0")
}

const UDEV_RELOAD = "sudo udevadm control --reload-rules && sudo udevadm trigger --subsystem-match=usb"

function udevRule(vendorId: number, productId: number): string {
  return `SUBSYSTEM=="usb", ATTR{idVendor}=="${usbHex(vendorId)}", ATTR{idProduct}=="${usbHex(productId)}", MODE="0660", TAG+="uaccess"`
}

function LinuxAccess({ customVid, customPid }: { customVid: string; customPid: string }) {
  const vendorId = parseUsbId(customVid)
  const productId = parseUsbId(customPid)
  const pair = vendorId !== undefined && productId !== undefined ? { vendorId, productId } : undefined
  return (
    <>
      <p>On Linux, <code className="font-mono">open()</code> fails with <span className="text-foreground">Access denied</span> until the logged-in user can read and write the USB device node. Type the menuconfig VID and PID next to Connect. The udev rule uses those values. Save it, reload udev, and replug:</p>
      {pair ? <CopyLine text={udevRule(pair.vendorId, pair.productId)} /> : <p className="mt-1.5 font-mono text-[11px] text-muted-foreground">Enter a VID and PID to fill the udev rule.</p>}
      <CopyLine text={UDEV_RELOAD} />
      <p className="mt-2">candleLight IDs <code className="font-mono">1d50:606f</code> and <code className="font-mono">1209:2323</code> are claimed by the kernel <code className="font-mono">gs_usb</code> driver, so <code className="font-mono">claimInterface()</code> fails with <span className="text-foreground">Unable to claim interface</span> until you run <code className="font-mono">sudo rmmod gs_usb</code>. A custom pair is left free unless it is one of those two.</p>
    </>
  )
}

function CopyLine({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      return
    }
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1500)
  }
  return (
    <div className="mt-1.5 flex items-stretch gap-1 rounded bg-muted pr-1">
      <pre className="min-w-0 flex-1 overflow-x-auto px-2 py-1.5 font-mono text-[11px] leading-5 text-foreground">{text}</pre>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="my-0.5 shrink-0"
        onClick={() => void copy()}
        aria-label={copied ? "Copied" : "Copy"}
      >
        {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      </Button>
    </div>
  )
}

interface FrameTableProps {
  /** rows already filtered by the parent */
  rows: FrameRow[]
  /** full capture, used for "export all" */
  allRows: FrameRow[]
  stats: Stats
  onClear: () => void
  paused: boolean
  running: boolean
  connected: boolean
  /** Hex text from the toolbar. Both must parse before a custom device is offered. */
  customVid: string
  customPid: string
  dbcLoaded: boolean
  widths: ColumnWidths
  onWidthsChange: (w: ColumnWidths) => void
  clockOffsetUs?: number
}

export function FrameTable({
  rows, allRows, stats, onClear, paused, running, connected, customVid, customPid, dbcLoaded, widths, onWidthsChange, clockOffsetUs,
}: FrameTableProps) {
  const [autoScroll, setAutoScroll] = useState(true)
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(() => new Set())
  const [timeMode, setTimeMode] = useState<TimeMode>("relative")
  const [exportOpen, setExportOpen] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const exportRef = useRef<HTMLDivElement>(null)

  const anchorWall = stats.anchorWallTime
  const anchorHw = stats.anchorHwTimestampUs
  const showName = dbcLoaded

  const timeText = (row: FrameRow): string => {
    if (timeMode === "relative") {
      if (row.hwTimestampUs !== undefined && anchorHw !== undefined) {
        return formatRelative((row.hwTimestampUs - anchorHw) / 1000)
      }
      return formatRelative(row.wallTime - (anchorWall ?? row.wallTime))
    }
    if (timeMode === "device") {
      return row.hwTimestampUs !== undefined ? `${row.hwTimestampUs} µs` : formatTimestamp(row.wallTime)
    }
    return formatTimestamp(row.wallTime)
  }

  // Interframe time, like CANoe's interframe column: distance to the previous
  // row in the displayed (filtered) list. Device µs when both rows carry it
  // (sub-millisecond precision), wall clock otherwise.
  const deltaMs = (cur: FrameRow, prev: FrameRow | undefined): number | undefined => {
    if (!prev) return undefined
    if (cur.hwTimestampUs !== undefined && prev.hwTimestampUs !== undefined) {
      return (cur.hwTimestampUs - prev.hwTimestampUs) / 1000
    }
    return cur.wallTime - prev.wallTime
  }
  const deltaText = (ms: number | undefined): string => {
    if (ms === undefined) return "—"
    const sign = ms < 0 ? "−" : "+"
    const a = Math.abs(ms)
    if (a < 1) return `${sign}${(a * 1000).toFixed(0)} µs`
    if (a < 1000) return `${sign}${a.toFixed(2)} ms`
    return `${sign}${(a / 1000).toFixed(2)} s`
  }

  useEffect(() => {
    if (autoScroll && !paused && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight
    }
  }, [rows, autoScroll, paused])

  const onScroll = () => {
    const el = scrollRef.current
    if (!el) return
    setAutoScroll(el.scrollHeight - el.scrollTop - el.clientHeight < 40)
  }

  useEffect(() => {
    if (!exportOpen) return
    const onDown = (e: PointerEvent) => {
      if (exportRef.current && !exportRef.current.contains(e.target as Node)) setExportOpen(false)
    }
    window.addEventListener("pointerdown", onDown)
    return () => window.removeEventListener("pointerdown", onDown)
  }, [exportOpen])

  const doExport = (fmt: ExportFormat, useFiltered: boolean) => {
    const data = useFiltered ? rows : allRows
    if (data.length === 0) return
    const baseTs = data[0].wallTime
    if (fmt === "blf") {
      const bytes = exportBlf(data, baseTs)
      download(exportFilename(fmt), bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, "application/octet-stream")
    } else {
      download(exportFilename(fmt), exportText(data, fmt, baseTs), fmt === "csv" ? "text/csv;charset=utf-8" : "text/plain;charset=utf-8")
    }
    setExportOpen(false)
  }

  // Resizable column headers: drag the right edge.
  const startResize = (key: string, e: React.PointerEvent) => {
    e.preventDefault()
    const startX = e.clientX
    const startW = widths[key] ?? 100
    const onMove = (ev: PointerEvent) => {
      const w = Math.max(40, startW + ev.clientX - startX)
      onWidthsChange({ ...widths, [key]: w })
    }
    const onUp = () => {
      window.removeEventListener("pointermove", onMove)
      window.removeEventListener("pointerup", onUp)
    }
    window.addEventListener("pointermove", onMove)
    window.addEventListener("pointerup", onUp)
  }

  const w = (key: string) => widths[key] ?? 100
  const fixedCols = COLUMNS.filter((c) => c.key !== "name" || showName)
  const minWidth = fixedCols.reduce((n, c) => n + w(c.key) + 12, 0) + 240

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div ref={scrollRef} onScroll={onScroll} className="capture-surface min-h-0 flex-1 overflow-auto font-mono text-xs">
        <div className="min-h-full" style={{ minWidth }}>
          <div className="sticky top-0 z-10 flex items-center gap-3 border-b bg-card px-4 py-2 text-[11px] tracking-wide text-muted-foreground">
            {fixedCols.map((c) => (
              <div key={c.key} className="relative shrink-0" style={{ width: w(c.key) }}>
                {c.label && <span className={cn(c.key === "dlc" && "block text-right")}>{c.label}</span>}
                {c.key !== "chev" && (
                  <span
                    onPointerDown={(e) => startResize(c.key, e)}
                    className="absolute -right-1.5 top-0 h-full w-3 cursor-col-resize touch-none"
                    title="Drag to resize"
                  />
                )}
              </div>
            ))}
            <span className="min-w-0 flex-1">Data / Signals</span>
          </div>
          {rows.length === 0 ? (
            <div className="flex min-h-full flex-col items-center justify-center gap-2 px-4 py-8 text-muted-foreground">
              <p className="font-sans text-sm">
                {allRows.length === 0
                  ? running ? "Waiting for frames…" : "Connect a device and start the channel to see live traffic"
                  : "No frames match the filter"}
              </p>
              {allRows.length === 0 && !running && !connected && (
                <div className="mt-2 w-full max-w-xl rounded-md border bg-card/60 px-4 py-3 font-sans text-xs leading-relaxed">
                  <div className="mb-3 rounded-md border border-amber-500/50 bg-amber-500/15 px-3 py-2 text-foreground">
                    <p className="font-semibold">Chrome or Edge only</p>
                    <p className="mt-0.5 text-muted-foreground">This page needs WebUSB. Firefox, Safari, and other browsers cannot open the adapter. Use Chrome or Edge on <code className="font-mono">https</code> or <code className="font-mono">localhost</code>.</p>
                  </div>
                  <p className="mb-2 font-medium text-foreground">Before you connect</p>
                  <LinuxAccess customVid={customVid} customPid={customPid} />
                </div>
              )}
              {allRows.length === 0 && !running && <p className="font-mono text-[11px] opacity-70">candump · one frame per line</p>}
            </div>
          ) : (
            <div>
              {rows.map((row, idx) => {
                const p = row.parsed
                const isSelected = expanded.has(row.seq)
                const dt = deltaText(deltaMs(row, idx > 0 ? rows[idx - 1] : undefined))
                return (
                  <div key={row.seq}>
                    <button
                      type="button"
                      onClick={() => setExpanded((prev) => {
                        const next = new Set(prev)
                        if (next.has(row.seq)) next.delete(row.seq)
                        else next.add(row.seq)
                        return next
                      })}
                      className={cn(
                        "flex w-full items-center gap-3 border-b border-border/40 px-4 py-1 text-left transition-colors hover:bg-accent/60",
                        isSelected && "bg-accent",
                        p.isError && "bg-destructive/5",
                        row.txFailed && "bg-destructive/5",
                      )}
                    >
                      <span className="flex shrink-0 justify-center" style={{ width: w("chev") }}>
                        <ChevronRight className={cn("size-3 text-muted-foreground transition-transform", isSelected && "rotate-90")} />
                      </span>
                      <span className="shrink-0 tabular-nums text-muted-foreground" style={{ width: w("time") }}>{timeText(row)}</span>
                      <span className="shrink-0 tabular-nums text-muted-foreground" style={{ width: w("dt") }} title="Interframe time: distance to the previous displayed frame">{dt}</span>
                      <span className={cn("shrink-0 text-center font-semibold", row.isEcho ? (row.txFailed ? "text-destructive" : "text-tx") : "text-rx")} style={{ width: w("dir") }} title={row.txFailed ? "TX failed: frame did not reach the bus" : undefined}>
                        {row.isEcho ? (row.txFailed ? "TX✗" : "TX") : "RX"}
                      </span>
                      <span className="shrink-0" style={{ width: w("type") }}>
                        <span className={cn("inline-flex rounded px-1.5 py-0.5 text-[10px] font-medium leading-none", KIND_STYLE[p.kind])}>{p.kind}</span>
                      </span>
                      <span className="shrink-0 font-semibold" style={{ width: w("id") }}>{p.idText}</span>
                      {showName && (
                        <span className="shrink-0 truncate text-[11px] text-muted-foreground" style={{ width: w("name") }} title={row.messageName ?? ""}>
                          {row.messageName ?? "—"}
                        </span>
                      )}
                      <span className="shrink-0 text-right tabular-nums text-muted-foreground" style={{ width: w("dlc") }}>{p.dlc}</span>
                      <span className="min-w-0 flex-1 truncate">
                        {p.isError ? (
                          <span className="text-destructive">{p.errorText}</span>
                        ) : row.decodedSignals && row.decodedSignals.length ? (
                          <span className="text-[11px]">
                            {row.decodedSignals.slice(0, 3).map((s) => (
                              <span key={s.name} className="mr-2 inline-flex gap-1">
                                <span className="text-muted-foreground">{s.name}</span>
                                <span className="font-semibold text-foreground">{s.display}</span>
                              </span>
                            ))}
                            {row.decodedSignals.length > 3 && <span className="text-muted-foreground">+{row.decodedSignals.length - 3}…</span>}
                          </span>
                        ) : p.dataText ? (
                          <span className="tracking-wide">{p.dataText.replace(/(..)/g, "$1 ").trim()}</span>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </span>
                    </button>
                    {isSelected && <FrameDetail row={row} timeText={timeText(row)} clockOffsetUs={clockOffsetUs} />}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>

      {/* Status + export bar */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-t bg-card px-4 py-2">
        <div className="flex items-center gap-1.5">
          <span className="text-[11px] text-muted-foreground">Time</span>
          <Select value={timeMode} onValueChange={(v) => setTimeMode(v as TimeMode)}>
            <SelectTrigger className="h-7 w-28 font-mono text-[11px]" size="sm"><span className="truncate">{timeMode}</span></SelectTrigger>
            <SelectContent>
              <SelectItem value="relative">Relative</SelectItem>
              <SelectItem value="wall">Wall clock</SelectItem>
              <SelectItem value="device">Device µs</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant={autoScroll ? "secondary" : "outline"} size="icon-sm" onClick={() => setAutoScroll((v) => !v)} aria-label="Toggle auto-scroll">
              <ArrowDownToLine />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{autoScroll ? "Auto-scroll on" : "Auto-scroll paused"}</TooltipContent>
        </Tooltip>

        <div className="relative" ref={exportRef}>
          <Button variant="outline" size="sm" className="h-8 gap-1.5 text-xs" onClick={() => setExportOpen((v) => !v)} disabled={allRows.length === 0}>
            Export <ChevronDown className="size-3" />
          </Button>
          {exportOpen && (
            <div className="absolute bottom-full left-0 z-30 mb-1 w-52 rounded-md border bg-popover p-1 shadow-md">
              {(["candump", "csv", "asc", "blf"] as ExportFormat[]).map((fmt) => (
                <div key={fmt} className="flex items-center justify-between gap-1 rounded px-2 py-1 text-xs hover:bg-accent">
                  <span className="font-mono uppercase">{fmt === "candump" ? "candump .log" : `.${fmt}`}</span>
                  <span className="flex gap-1">
                    <button type="button" className="rounded bg-muted px-1.5 py-0.5 text-[10px] hover:bg-primary hover:text-primary-foreground"
                      onClick={() => doExport(fmt, false)} title="Export all captured frames">All</button>
                    <button type="button" className="rounded bg-muted px-1.5 py-0.5 text-[10px] hover:bg-primary hover:text-primary-foreground"
                      onClick={() => doExport(fmt, true)} disabled={rows.length === 0} title="Export only frames matching the current filter">Filtered</button>
                  </span>
                </div>
              ))}
              <p className="px-2 py-1 text-[10px] leading-relaxed text-muted-foreground">
                candump .log / CSV / Vector ASC / Vector BLF. "Filtered" exports the current filter result.
              </p>
            </div>
          )}
        </div>

        <div className="ml-auto flex items-center gap-3 font-mono text-xs tabular-nums text-muted-foreground">
          <span>RX <b className="text-rx">{stats.rx.toLocaleString()}</b></span>
          <span>TX <b className="text-tx">{stats.tx.toLocaleString()}</b></span>
          <span>ERR <b className={cn(stats.errors > 0 && "text-destructive")}>{stats.errors.toLocaleString()}</b></span>
          {paused && (
            <span className="flex items-center gap-1 text-amber-600 dark:text-amber-400" title="View frozen: incoming frames are still recorded">
              <Pause className="size-3" /> frozen
            </span>
          )}
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon-sm" onClick={onClear} aria-label="Clear list"><Trash2 /></Button>
            </TooltipTrigger>
            <TooltipContent>Clear list (Ctrl/Cmd + L)</TooltipContent>
          </Tooltip>
        </div>
      </div>
    </div>
  )
}

function FrameDetail({ row, timeText, clockOffsetUs }: { row: FrameRow; timeText: string; clockOffsetUs?: number }) {
  const p = row.parsed
  const bytes = useMemo(() => {
    const out: string[] = []
    for (let i = 0; i < p.dataText.length; i += 2) out.push(p.dataText.slice(i, i + 2))
    return out
  }, [p.dataText])

  return (
    <div className="grid gap-4 border-b bg-card px-4 py-3 font-mono text-[11px] sm:grid-cols-2">
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
        <dt className="text-muted-foreground">CAN ID</dt>
        <dd>0x{p.idText} {p.isExtended ? "(29-bit extended)" : "(11-bit standard)"}</dd>
        {row.messageName && <><dt className="text-muted-foreground">DBC message</dt><dd className="font-sans font-medium">{row.messageName}</dd></>}
        <dt className="text-muted-foreground">Frame</dt>
        <dd>{p.isFd ? `CAN FD${p.brs ? " · bit-rate switch" : ""}` : p.isRtr ? "Remote request" : "Classic CAN"}</dd>
        <dt className="text-muted-foreground">DLC</dt>
        <dd>{p.dlc} ({bytes.length} bytes)</dd>
        <dt className="text-muted-foreground">Direction</dt>
        <dd className={row.isEcho ? (row.txFailed ? "text-destructive" : "text-tx") : "text-rx"}>
          {row.isEcho ? (row.txFailed ? "TX echo — send failed, frame did not reach the bus" : "TX echo") : "RX"}
        </dd>
        <dt className="text-muted-foreground">Timestamp</dt>
        <dd>{timeText}{clockOffsetUs !== undefined && row.hwTimestampUs !== undefined ? ` · host-aligned ${new Date((clockOffsetUs + row.hwTimestampUs) / 1000).toISOString()}` : ""}</dd>
        <dt className="text-muted-foreground">Flags</dt>
        <dd>{[p.esi && "ESI", p.overflow && "OVERFLOW", row.txFailed && "TX FAILED"].filter(Boolean).join(", ") || "—"}</dd>
        <dt className="text-muted-foreground">candump</dt>
        <dd className="truncate">{frameToCanutils(p)}</dd>
      </dl>
      <div>
        {row.decodedSignals && row.decodedSignals.length > 0 && (
          <div className="mb-3">
            <p className="mb-1.5 text-muted-foreground">Signals · physical values</p>
            <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1">
              {row.decodedSignals.map((s) => (
                <div key={s.name} className="col-span-2 flex justify-between gap-3">
                  <dt className="truncate text-muted-foreground" title={s.name}>{s.name}</dt>
                  <dd className="shrink-0 font-semibold text-foreground">{s.display}{s.enumText ? ` · ${s.enumText}` : ""}</dd>
                </div>
              ))}
            </dl>
          </div>
        )}
        <p className="mb-1.5 text-muted-foreground">Payload · hex</p>
        {bytes.length ? (
          <div className="grid grid-cols-[repeat(8,minmax(0,1fr))] gap-x-2 gap-y-1">
            {bytes.map((b, i) => <span key={i} className="tabular-nums">{b}</span>)}
          </div>
        ) : (
          <p className="text-muted-foreground">{p.isError ? p.errorText : "No payload"}</p>
        )}
      </div>
    </div>
  )
}
