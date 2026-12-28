/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ArrowDownToLine,
  Trash2,
  ChevronRight,
  Pause,
  ChevronDown,
  Send,
  TriangleAlert,
  Copy,
  Check,
} from "lucide-react"
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"

import { FirstConnectNotes } from "@/components/PlatformSetup"
import { Button } from "@/components/ui/button"
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { GsUsbDevice } from "@/gsusb/device"
import { exportText, exportBlf, exportFilename, type ExportFormat } from "@/gsusb/export"
import { frameToCanutils, type FrameKind, type ParsedFrame } from "@/gsusb/parse"
import { CAN_DLC_TO_LEN } from "@/gsusb/protocol"
import { MAX_ROWS, type FrameRow, type Stats, type TriggerState } from "@/hooks/useFrameStore"
import { ROW_HEIGHT, useVirtualRows } from "@/hooks/useVirtualRows"
import type { OperatingSystem } from "@/lib/platform"
import { cn, download, formatRelative, formatTimestamp } from "@/lib/utils"

/**
 * Frame-type chips. Classic frames stay plain muted chips; anything else
 * (extended ID, CAN FD, FD with bit-rate switch, remote, error) gets an
 * outline and/or extra weight, because bg-accent and bg-muted were close
 * enough that FD and STD read as the same chip.
 */
const KIND_STYLE: Record<FrameKind, string> = {
  STD: "bg-muted text-muted-foreground",
  EXT: "border border-foreground/25 bg-muted text-foreground",
  FD: "border border-foreground/45 bg-card font-semibold text-foreground",
  "FD-BRS": "border border-foreground/45 bg-foreground/10 font-semibold text-foreground",
  RTR: "border border-dashed border-foreground/35 bg-muted text-foreground",
  ERR: "border border-destructive/40 bg-destructive/10 text-destructive",
}

export type TimeMode = "relative" | "wall" | "device"

/** Human labels for the time column mode — never the raw value as display text. */
const TIME_MODE_LABEL: Record<TimeMode, string> = {
  relative: "Relative",
  wall: "Wall clock",
  device: "Device µs",
}

/** Columns whose widths can be resized and persisted. */
export const COLUMNS = [
  { key: "chev", default: 16, label: "" },
  { key: "time", default: 104, label: "Time" },
  { key: "dt", default: 72, label: "Δt" },
  { key: "ch", default: 40, label: "Ch" },
  { key: "dir", default: 28, label: "Dir" },
  { key: "type", default: 68, label: "Type" },
  { key: "id", default: 76, label: "ID" },
  { key: "name", default: 130, label: "Message" },
  { key: "dlc", default: 36, label: "Len" },
] as const

/** Payload byte count (what candump shows); DLC-code fallback for RTR/error.
 *  A classic frame never carries more than 8 bytes, even when an RTR asks
 *  with an oversized DLC code. */
function byteLen(p: ParsedFrame): number {
  if (p.dataText) return p.dataText.length / 2
  const len = CAN_DLC_TO_LEN[Math.min(p.dlc, 15)] ?? p.dlc
  return p.isFd ? len : Math.min(len, 8)
}

export type ColumnWidths = Record<string, number>

export const DEFAULT_WIDTHS: ColumnWidths = Object.fromEntries(COLUMNS.map((c) => [c.key, c.default]))

function timeText(row: FrameRow, timeMode: TimeMode, anchorWall?: number, anchorHw?: number): string {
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
function deltaMs(cur: FrameRow, prev: FrameRow | undefined): number | undefined {
  if (!prev) return undefined
  if (cur.hwTimestampUs !== undefined && prev.hwTimestampUs !== undefined) {
    return (cur.hwTimestampUs - prev.hwTimestampUs) / 1000
  }
  return cur.wallTime - prev.wallTime
}

function deltaText(ms: number | undefined): string {
  if (ms === undefined) return "—"
  const sign = ms < 0 ? "−" : "+"
  const a = Math.abs(ms)
  if (a < 1) return `${sign}${(a * 1000).toFixed(0)} µs`
  if (a < 1000) return `${sign}${a.toFixed(2)} ms`
  return `${sign}${(a / 1000).toFixed(2)} s`
}

interface FrameRowViewProps {
  row: FrameRow
  /** previous displayed row, for the Δt column */
  prev: FrameRow | undefined
  /** zebra banding, taken from the position in the displayed list: the
   *  sequence number stops alternating once a filter thins the list */
  striped: boolean
  selected: boolean
  timeMode: TimeMode
  anchorWall: number | undefined
  anchorHw: number | undefined
  showName: boolean
  /** multi-channel adapter: tag each row with its source channel */
  showChannel: boolean
  /** a display filter changes what Δt means — mark the column */
  filterActive: boolean
  widths: ColumnWidths
  clockOffsetUs: number | undefined
  onToggle: (seq: number) => void
  /** put this row's cansend text back into the composer */
  onResend: (text: string) => void
  /** report this row's measured height when it is expanded, so the windowed
   *  list can keep its scroll height exact */
  onMeasure: (seq: number, extra: number) => void
}

/**
 * One capture row. Memoised so a flush of new frames re-renders only the rows
 * actually appended (plus the one whose Δt neighbour changed) instead of every
 * row in the window.
 */
const FrameRowView = memo(function FrameRowView({
  row,
  prev,
  striped,
  selected,
  timeMode,
  anchorWall,
  anchorHw,
  showName,
  showChannel,
  filterActive,
  widths,
  clockOffsetUs,
  onToggle,
  onResend,
  onMeasure,
}: FrameRowViewProps) {
  const p = row.parsed
  const w = (key: string) => widths[key] ?? 100
  const time = timeText(row, timeMode, anchorWall, anchorHw)
  const dt = deltaText(deltaMs(row, prev))
  const rowRef = useRef<HTMLDivElement>(null)
  /** Read by the cleanup below, which must tell a collapse — the row stays
   *  in the list, its measured extra must go — from an unmount of a row that
   *  is still expanded and merely scrolled out of the virtual window. */
  const selectedRef = useRef(selected)
  selectedRef.current = selected

  // An expanded detail panel is the only thing that breaks the fixed row
  // height, so it is measured and reported upward. Collapsing reports 0;
  // being virtualized away must not — the row is still expanded, and
  // forgetting its height shrinks the scroll range under the scrollbar only
  // to grow it back, a visible jump, when the row re-enters the window. A
  // ResizeObserver also catches what the deps cannot: the detail panel
  // rewrapping when the viewport crosses a layout breakpoint or resizes.
  useLayoutEffect(() => {
    const el = rowRef.current
    if (!el || !selected) return
    const report = () => {
      const extra = el.offsetHeight - ROW_HEIGHT
      if (extra > 0) onMeasure(row.seq, extra)
    }
    report()
    const ro = new ResizeObserver(report)
    ro.observe(el)
    return () => {
      ro.disconnect()
      if (!selectedRef.current) onMeasure(row.seq, 0)
    }
  }, [selected, row.seq, row.parsed, onMeasure])

  return (
    <div ref={rowRef}>
      <button
        type="button"
        onClick={() => onToggle(row.seq)}
        className={cn(
          "flex h-7 w-full items-center gap-3 border-b border-border/40 px-4 text-left transition-colors hover:bg-accent",
          // `odd:` never alternated, because every row is the first child of
          // its own div, and the sequence number stops alternating under a
          // filter: the stripe follows the position in the displayed list.
          striped && "bg-row-stripe",
          // The highlights must stay after the stripe: twMerge keeps only the
          // last background class, and the stylesheet itself sorts
          // .bg-row-stripe after them.
          selected && "bg-accent",
          p.isError && "bg-destructive/5",
          row.txFailed && "bg-destructive/5",
        )}
      >
        <span className="flex shrink-0 justify-center" style={{ width: w("chev") }}>
          <ChevronRight className={cn("size-3 text-muted-foreground transition-transform", selected && "rotate-90")} />
        </span>
        <span className="shrink-0 text-muted-foreground tabular-nums" style={{ width: w("time") }}>
          {time}
        </span>
        <span
          className="shrink-0 text-muted-foreground tabular-nums"
          style={{ width: w("dt") }}
          title={
            filterActive
              ? "Time since the previous visible row — a filter is active, so not the bus interframe gap"
              : "Interframe time: distance to the previous displayed frame"
          }
        >
          {dt}
        </span>
        {showChannel && (
          <span className="shrink-0 text-[10px] text-muted-foreground" style={{ width: w("ch") }}>
            can{row.channel}
          </span>
        )}
        <span
          className={cn(
            "shrink-0 text-center font-semibold",
            row.isEcho ? (row.txFailed ? "text-destructive" : "text-tx") : "text-rx",
          )}
          style={{ width: w("dir") }}
          title={row.txFailed ? "TX failed: frame did not reach the bus" : undefined}
        >
          {row.isEcho ? (row.txFailed ? "TX✗" : "TX") : "RX"}
        </span>
        <span className="shrink-0" style={{ width: w("type") }}>
          <span
            className={cn("inline-flex rounded px-1.5 py-0.5 text-[10px] leading-none font-medium", KIND_STYLE[p.kind])}
          >
            {p.kind}
          </span>
        </span>
        <span className="shrink-0 font-semibold" style={{ width: w("id") }}>
          {p.idText}
        </span>
        {showName && (
          <span
            className="shrink-0 truncate text-[11px] text-muted-foreground"
            style={{ width: w("name") }}
            title={row.messageName ?? ""}
          >
            {row.messageName ?? "—"}
          </span>
        )}
        <span
          className="shrink-0 text-right text-muted-foreground tabular-nums"
          style={{ width: w("dlc") }}
          title={`DLC code ${p.dlc}`}
        >
          {byteLen(p)}
        </span>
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
              {row.decodedSignals.length > 3 && (
                <span className="text-muted-foreground">+{row.decodedSignals.length - 3}…</span>
              )}
            </span>
          ) : p.dataText ? (
            <span className="tracking-wide">{p.dataText.replace(/(..)/g, "$1 ").trim()}</span>
          ) : (
            <span className="text-muted-foreground">—</span>
          )}
        </span>
      </button>
      {selected && <FrameDetail row={row} timeText={time} clockOffsetUs={clockOffsetUs} onResend={onResend} />}
    </div>
  )
})

interface FrameTableProps {
  /** rows already filtered by the parent */
  rows: FrameRow[]
  /** full capture, used for "export all" */
  allRows: FrameRow[]
  stats: Stats
  /** trigger phase, so an armed-but-silent capture explains itself */
  trigger: TriggerState
  onClear: () => void
  paused: boolean
  running: boolean
  connected: boolean
  /** Hex text from the toolbar. Both must parse before a custom device is offered. */
  customVid: string
  customPid: string
  dbcLoaded: boolean
  /** multi-channel adapter: add the source-channel column */
  showChannel: boolean
  /** a display filter is active: Δt means "previous visible row" */
  filterActive: boolean
  widths: ColumnWidths
  onWidthsChange: (update: (prev: ColumnWidths) => ColumnWidths) => void
  clockOffsetUs?: number
  /** put a captured frame back into the composer */
  onResend: (text: string) => void
  /** detected platform, so the setup notes match the machine */
  os: OperatingSystem
  /** drop every filter condition, offered when a filter hides the whole capture */
  onClearFilter?: () => void
}

export const FrameTable = memo(function FrameTable({
  rows,
  allRows,
  stats,
  trigger,
  onClear,
  paused,
  running,
  connected,
  customVid,
  customPid,
  dbcLoaded,
  showChannel,
  filterActive,
  widths,
  onWidthsChange,
  clockOffsetUs,
  onResend,
  os,
  onClearFilter,
}: FrameTableProps) {
  const [autoScroll, setAutoScroll] = useState(true)
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(() => new Set())
  const [timeMode, setTimeMode] = useState<TimeMode>("relative")
  const [exportOpen, setExportOpen] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const headerRef = useRef<HTMLDivElement>(null)
  const exportRef = useRef<HTMLDivElement>(null)
  /** seq -> measured height an expanded detail panel adds at that row. */
  const [extraHeights, setExtraHeights] = useState<ReadonlyMap<number, number>>(() => new Map())

  const anchorWall = stats.anchorWallTime
  const anchorHw = stats.anchorHwTimestampUs
  const showName = dbcLoaded

  const reportMeasure = useCallback((seq: number, extra: number) => {
    setExtraHeights((prev) => {
      if ((prev.get(seq) ?? 0) === extra) return prev
      const next = new Map(prev)
      if (extra > 0) next.set(seq, extra)
      else next.delete(seq)
      return next
    })
  }, [])

  // Row indices, not sequence numbers: the window arithmetic is positional.
  // Measurements count only while their row is still expanded — that is what
  // lets an off-window row keep its measurement across unmounts (above)
  // without stale heights surviving a collapse, a clear, or a trimmed row.
  const extraByIndex = useMemo(() => {
    if (extraHeights.size === 0) return extraHeights
    const byIndex = new Map<number, number>()
    rows.forEach((r, i) => {
      if (!expanded.has(r.seq)) return
      const h = extraHeights.get(r.seq)
      if (h !== undefined) byIndex.set(i, h)
    })
    return byIndex
  }, [rows, extraHeights, expanded])

  // The column header is sticky inside the scroll container, so it covers the
  // top of the viewport. The window has to be computed against the area below
  // it, otherwise the first visible row is rendered one header-height too low.
  const [headerHeight, setHeaderHeight] = useState(0)
  useLayoutEffect(() => {
    const el = headerRef.current
    if (!el) return
    const report = () => setHeaderHeight(el.offsetHeight)
    report()
    const ro = new ResizeObserver(report)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const { range, onScroll: onVirtualScroll } = useVirtualRows(scrollRef, rows.length, extraByIndex, headerHeight)

  useEffect(() => {
    if (autoScroll && !paused && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight
    }
  }, [rows, autoScroll, paused, range.totalHeight])

  const onScroll = () => {
    onVirtualScroll()
    const el = scrollRef.current
    if (!el) return
    setAutoScroll(el.scrollHeight - el.scrollTop - el.clientHeight < 40)
  }

  const toggleExpanded = useCallback((seq: number) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(seq)) next.delete(seq)
      else next.add(seq)
      return next
    })
  }, [])

  // Clear does not reset sequence numbers, so drop stale expansion state when
  // the capture itself is emptied.
  useEffect(() => {
    if (allRows.length !== 0) return
    setExpanded((prev) => (prev.size === 0 ? prev : new Set()))
    setExtraHeights((prev) => (prev.size === 0 ? prev : new Map()))
  }, [allRows.length])

  useEffect(() => {
    if (!exportOpen) return
    const onDown = (e: PointerEvent) => {
      if (exportRef.current && !exportRef.current.contains(e.target as Node)) setExportOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      // preventDefault marks the key as taken, so an open tour leaves it here.
      if (e.key === "Escape") {
        e.preventDefault()
        setExportOpen(false)
      }
    }
    window.addEventListener("pointerdown", onDown)
    window.addEventListener("keydown", onKey)
    return () => {
      window.removeEventListener("pointerdown", onDown)
      window.removeEventListener("keydown", onKey)
    }
  }, [exportOpen])

  const doExport = (fmt: ExportFormat, useFiltered: boolean) => {
    const data = useFiltered ? rows : allRows
    if (data.length === 0) return
    const baseTs = data[0].wallTime
    // Name an incomplete capture after what it holds, so the file itself says
    // it is the tail of the session rather than all of it.
    const name = exportFilename(fmt, stats.dropped > 0 ? `last${MAX_ROWS}` : undefined)
    if (fmt === "blf") {
      const bytes = exportBlf(data, baseTs)
      download(
        name,
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
        "application/octet-stream",
      )
    } else {
      download(
        name,
        exportText(data, fmt, baseTs),
        fmt === "csv" ? "text/csv;charset=utf-8" : "text/plain;charset=utf-8",
      )
    }
    setExportOpen(false)
  }

  // Resizable column headers: drag the right edge. Pointer capture keeps the
  // move/up events coming to the handle even when the cursor leaves it, and
  // gives one place to clean up — window listeners left behind by an unmount
  // mid-drag would otherwise keep firing against a gone component.
  const dragCleanup = useRef<(() => void) | null>(null)
  useEffect(() => () => dragCleanup.current?.(), [])

  const startResize = (key: string, e: React.PointerEvent<HTMLSpanElement>) => {
    e.preventDefault()
    const handle = e.currentTarget
    const startX = e.clientX
    const startW = widths[key] ?? 100
    handle.setPointerCapture(e.pointerId)
    const onMove = (ev: PointerEvent) => {
      const next = Math.max(40, startW + ev.clientX - startX)
      // Read the latest widths through the updater, not the closure: another
      // column may have been resized while this drag was in flight.
      onWidthsChange((prev) => ({ ...prev, [key]: next }))
    }
    const end = () => {
      handle.removeEventListener("pointermove", onMove)
      handle.removeEventListener("pointerup", end)
      handle.removeEventListener("pointercancel", end)
      handle.removeEventListener("lostpointercapture", end)
      dragCleanup.current = null
    }
    handle.addEventListener("pointermove", onMove)
    handle.addEventListener("pointerup", end)
    handle.addEventListener("pointercancel", end)
    handle.addEventListener("lostpointercapture", end)
    dragCleanup.current = end
  }

  const w = (key: string) => widths[key] ?? 100
  const fixedCols = COLUMNS.filter((c) => (c.key !== "name" || showName) && (c.key !== "ch" || showChannel))
  const minWidth = fixedCols.reduce((n, c) => n + w(c.key) + 12, 0) + 240

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-coachmark="capture">
      {/* An adapter FIFO overflow is the only proof that the capture is missing
          frames the device actually received. Everything else in this page can
          be reconstructed; this cannot, so it gets a banner rather than a
          number buried in the status bar. */}
      {stats.overflows > 0 && (
        <div className="flex shrink-0 items-center gap-2 border-b bg-destructive/10 px-4 py-1.5 text-xs text-destructive">
          <TriangleAlert className="size-3.5 shrink-0" />
          <span className="flex-1">
            The adapter reported <b>{stats.overflows.toLocaleString()}</b> receive overflow
            {stats.overflows === 1 ? "" : "s"} — its buffer filled before this page could drain it, so frames were lost
            on the device. The capture is incomplete and no export can recover them.
          </span>
        </div>
      )}
      {/* The list and its empty state are siblings rather than nested. The list
          is as wide as the column layout (it scrolls sideways on a narrow
          pane), so a message centred inside it centres on that hidden width
          instead of on the pane the user is actually looking at. */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={scrollRef}
          onScroll={onScroll}
          className={cn(
            "min-h-0 flex-1 capture-surface font-mono text-xs",
            rows.length > 0 ? "overflow-auto" : "overflow-hidden",
          )}
        >
          <div className="min-h-full" style={{ minWidth }}>
            <div
              ref={headerRef}
              className="sticky top-0 z-10 flex items-center gap-3 border-b border-border/80 bg-card px-4 py-2 text-[10px] font-medium tracking-wider text-muted-foreground uppercase"
            >
              {fixedCols.map((c) => (
                <div key={c.key} className="relative shrink-0" style={{ width: w(c.key) }}>
                  {c.label && (
                    <span
                      className={cn(c.key === "dlc" && "block text-right")}
                      title={
                        c.key === "dt" && filterActive
                          ? "Filter active: Δt is the distance to the previous visible row, not the previous frame on the bus"
                          : c.key === "dlc"
                            ? "Payload byte count (hover a row value for the wire DLC code)"
                            : undefined
                      }
                    >
                      {c.key === "dt" && filterActive ? "Δt*" : c.label}
                    </span>
                  )}
                  {c.key !== "chev" && (
                    <span
                      onPointerDown={(e) => startResize(c.key, e)}
                      className="absolute top-0 -right-1.5 h-full w-3 cursor-col-resize touch-none"
                      title="Drag to resize"
                    />
                  )}
                </div>
              ))}
              <span className="min-w-0 flex-1">Data / Signals</span>
            </div>
            {rows.length > 0 && (
              <div>
                {/* The rows outside the window are replaced by two spacers, so the
                    scroll height stays exact while the DOM holds only what is
                    near the viewport. */}
                {range.padTop > 0 && <div style={{ height: range.padTop }} aria-hidden />}
                {rows.slice(range.start, range.end).map((row, i) => {
                  const idx = range.start + i
                  return (
                    <FrameRowView
                      key={row.seq}
                      row={row}
                      prev={idx > 0 ? rows[idx - 1] : undefined}
                      striped={idx % 2 === 1}
                      selected={expanded.has(row.seq)}
                      timeMode={timeMode}
                      anchorWall={anchorWall}
                      anchorHw={anchorHw}
                      showName={showName}
                      showChannel={showChannel}
                      filterActive={filterActive}
                      widths={widths}
                      clockOffsetUs={clockOffsetUs}
                      onToggle={toggleExpanded}
                      onResend={onResend}
                      onMeasure={reportMeasure}
                    />
                  )
                })}
                {range.padBottom > 0 && <div style={{ height: range.padBottom }} aria-hidden />}
              </div>
            )}
          </div>
        </div>

        {/* Empty state, laid over the list rather than inside it, so it centres
            on the visible pane no matter how wide the column layout gets. It
            starts below the sticky header and scrolls on its own: min-h-full
            keeps the message centred while it fits, and once the setup notes
            make it taller it starts at the top, where a scroll can reach it. */}
        {rows.length === 0 && (
          <div className="absolute inset-x-0 bottom-0 overflow-y-auto" style={{ top: headerHeight }}>
            <div className="pointer-events-none flex min-h-full flex-col items-center justify-center gap-2 px-4 pt-3 pb-10 text-center text-muted-foreground">
              <p className="font-sans text-sm">
                {allRows.length === 0
                  ? trigger.phase === "waiting"
                    ? `Trigger armed · ${trigger.buffered} buffered — frames are recorded only after it fires`
                    : running
                      ? "Waiting for frames…"
                      : "Connect a device and start the channel to see live traffic"
                  : "No frames match the filter"}
              </p>
              {allRows.length === 0 && !running && !connected && (
                <div className="pointer-events-auto mt-2 w-full max-w-xl font-sans text-xs leading-relaxed">
                  {!GsUsbDevice.isSupported() ? (
                    <div className="rounded-md border border-warning/50 bg-warning/10 px-3 py-2 text-foreground">
                      <p className="font-semibold">This browser cannot open the adapter</p>
                      <p className="mt-0.5 text-muted-foreground">
                        The page needs WebUSB, which only Chromium-based browsers provide. Open it in Chrome or Edge,
                        over <code className="font-mono">https</code> or <code className="font-mono">localhost</code>.
                      </p>
                    </div>
                  ) : (
                    // First-connect setup, collapsed on the platforms that need
                    // it, and a one-line all-clear on the ones that do not.
                    <FirstConnectNotes os={os} customVid={customVid} customPid={customPid} />
                  )}
                </div>
              )}
              {allRows.length > 0 && rows.length === 0 && (
                <div className="pointer-events-auto flex flex-col items-center gap-2 font-sans text-xs text-muted-foreground">
                  <p>
                    {allRows.length.toLocaleString()} frame{allRows.length === 1 ? "" : "s"} captured, all hidden by the
                    current filter.
                  </p>
                  {onClearFilter && (
                    <Button variant="outline" size="sm" className="h-8 text-xs" onClick={onClearFilter}>
                      Clear filter
                    </Button>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Status + export bar */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-t bg-card px-4 py-2">
        <div className="flex items-center gap-1.5">
          <span className="text-[11px] text-muted-foreground">Time</span>
          <Select value={timeMode} onValueChange={(v) => setTimeMode(v as TimeMode)}>
            <SelectTrigger className="h-7 w-28 text-[11px]" size="sm">
              <span className="truncate">{TIME_MODE_LABEL[timeMode]}</span>
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(TIME_MODE_LABEL) as TimeMode[]).map((m) => (
                <SelectItem key={m} value={m} className={m === "wall" ? "font-mono" : undefined}>
                  {TIME_MODE_LABEL[m]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant={autoScroll ? "secondary" : "outline"}
              size="icon-sm"
              onClick={() => setAutoScroll((v) => !v)}
              aria-label="Toggle auto-scroll"
            >
              <ArrowDownToLine />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{autoScroll ? "Auto-scroll on" : "Auto-scroll paused"}</TooltipContent>
        </Tooltip>

        <div className="relative" ref={exportRef}>
          <Button
            variant="outline"
            size="sm"
            className="h-8 gap-1.5 text-xs"
            onClick={() => setExportOpen((v) => !v)}
            disabled={allRows.length === 0}
            aria-expanded={exportOpen}
            aria-haspopup="menu"
          >
            Export <ChevronDown className="size-3" />
          </Button>
          {exportOpen && (
            <div className="absolute bottom-full left-0 z-30 mb-1 w-52 rounded-md border bg-popover p-1 shadow-md">
              {(["candump", "csv", "asc", "blf"] as ExportFormat[]).map((fmt) => (
                <div
                  key={fmt}
                  className="flex items-center justify-between gap-1 rounded px-2 py-1 text-xs hover:bg-accent"
                >
                  <span className="font-mono uppercase">{fmt === "candump" ? "candump .log" : `.${fmt}`}</span>
                  <span className="flex gap-1">
                    <button
                      type="button"
                      className="cursor-pointer rounded bg-muted px-1.5 py-0.5 text-[10px] hover:bg-primary hover:text-primary-foreground disabled:cursor-not-allowed disabled:opacity-40"
                      onClick={() => doExport(fmt, false)}
                      title="Export all captured frames"
                    >
                      All
                    </button>
                    <button
                      type="button"
                      className="cursor-pointer rounded bg-muted px-1.5 py-0.5 text-[10px] hover:bg-primary hover:text-primary-foreground disabled:cursor-not-allowed disabled:opacity-40"
                      onClick={() => doExport(fmt, true)}
                      disabled={!filterActive || rows.length === 0}
                      title={
                        filterActive
                          ? "Export only frames matching the current filter"
                          : "Enable a filter to export a subset"
                      }
                    >
                      Filtered
                    </button>
                  </span>
                </div>
              ))}
              {stats.dropped > 0 && (
                <p className="px-2 py-1 text-[10px] leading-relaxed text-warning">
                  The list only kept the most recent {MAX_ROWS.toLocaleString()} frames —{" "}
                  {stats.dropped.toLocaleString()} older ones are gone, so no export can contain them.
                </p>
              )}
              <p className="px-2 py-1 text-[10px] leading-relaxed text-muted-foreground">
                candump .log / CSV / Vector ASC / Vector BLF. "Filtered" exports the current filter result
                {filterActive ? "." : " — no filter is active, so use All."}
              </p>
            </div>
          )}
        </div>

        <div className="ml-auto flex items-center gap-3 font-mono text-xs text-muted-foreground tabular-nums">
          <span>
            RX <b className="text-rx">{stats.rx.toLocaleString()}</b>
          </span>
          <span>
            TX <b className="text-tx">{stats.tx.toLocaleString()}</b>
          </span>
          <span>
            ERR <b className={cn(stats.errors > 0 && "text-destructive")}>{stats.errors.toLocaleString()}</b>
          </span>
          {stats.overflows > 0 && (
            <span
              className="text-destructive"
              title="Receive overflows reported by the adapter: frames it received but could not hand over"
            >
              OVF <b>{stats.overflows.toLocaleString()}</b>
            </span>
          )}
          {stats.dropped > 0 && (
            <span
              className="cursor-help"
              title={`The list keeps the most recent ${MAX_ROWS.toLocaleString()} frames — ${stats.dropped.toLocaleString()} older ones were dropped from it. RX/TX/ERR counters still include every frame.`}
            >
              trimmed <b>{stats.dropped.toLocaleString()}</b>
            </span>
          )}
          {paused && (
            <span
              className="flex items-center gap-1 text-warning"
              title={running ? "View frozen: incoming frames are still recorded" : "View frozen"}
            >
              <Pause className="size-3" /> frozen
            </span>
          )}
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon-sm" onClick={onClear} aria-label="Clear list">
                <Trash2 />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Clear list (Ctrl/Cmd + L)</TooltipContent>
          </Tooltip>
        </div>
      </div>
    </div>
  )
})

/** Copy a frame's cansend text. The icon swaps to a check for a moment —
 *  the clipboard API gives no other feedback, and the expanded panel has
 *  several near-identical buttons. */
function CopyFrame({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      className="size-6 shrink-0"
      title="Copy this frame's cansend text"
      aria-label="Copy frame text"
      onClick={() => {
        // Timed from the moment the copy is confirmed, so a slow clipboard
        // cannot cut the check mark short.
        void navigator.clipboard.writeText(text).then(
          () => {
            window.clearTimeout(timer.current)
            setCopied(true)
            timer.current = window.setTimeout(() => setCopied(false), 1200)
          },
          () => setCopied(false),
        )
      }}
    >
      {copied ? <Check className="size-3 text-tx" /> : <Copy className="size-3" />}
    </Button>
  )
}

function FrameDetail({
  row,
  timeText,
  clockOffsetUs,
  onResend,
}: {
  row: FrameRow
  timeText: string
  clockOffsetUs?: number
  onResend: (text: string) => void
}) {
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
        <dd>
          0x{p.idText} {p.isExtended ? "(29-bit extended)" : "(11-bit standard)"}
        </dd>
        {row.messageName && (
          <>
            <dt className="text-muted-foreground">DBC message</dt>
            <dd className="font-sans font-medium">{row.messageName}</dd>
          </>
        )}
        <dt className="text-muted-foreground">Frame</dt>
        <dd>{p.isFd ? `CAN FD${p.brs ? " · bit-rate switch" : ""}` : p.isRtr ? "Remote request" : "Classic CAN"}</dd>
        <dt className="text-muted-foreground">DLC</dt>
        <dd>
          {p.dlc} ({bytes.length} bytes)
        </dd>
        <dt className="text-muted-foreground">Direction</dt>
        <dd className={row.isEcho ? (row.txFailed ? "text-destructive" : "text-tx") : "text-rx"}>
          {row.isEcho ? (row.txFailed ? "TX echo — send failed, frame did not reach the bus" : "TX echo") : "RX"}
        </dd>
        <dt className="text-muted-foreground">Timestamp</dt>
        <dd>
          {timeText}
          {clockOffsetUs !== undefined && row.hwTimestampUs !== undefined
            ? ` · host-aligned ${new Date((clockOffsetUs + row.hwTimestampUs) / 1000).toISOString()}`
            : ""}
        </dd>
        <dt className="text-muted-foreground">Flags</dt>
        <dd>
          {[p.esi && "ESI", p.overflow && "OVERFLOW", row.txFailed && "TX FAILED"].filter(Boolean).join(", ") || "—"}
        </dd>
        <dt className="text-muted-foreground">candump</dt>
        <dd className="flex min-w-0 items-center gap-1.5">
          <span className="truncate">{frameToCanutils(p)}</span>
          <CopyFrame text={frameToCanutils(p)} />
          {!p.isError && (
            <Button
              variant="ghost"
              size="icon-sm"
              className="size-6 shrink-0"
              title="Put this frame back in the composer"
              aria-label="Resend this frame"
              onClick={() => onResend(frameToCanutils(p))}
            >
              <Send className="size-3" />
            </Button>
          )}
        </dd>
      </dl>
      <div>
        {row.decodedSignals && row.decodedSignals.length > 0 && (
          <div className="mb-3">
            <p className="mb-1.5 text-muted-foreground">Signals · physical values</p>
            <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1">
              {row.decodedSignals.map((s) => (
                <div key={s.name} className="col-span-2 flex justify-between gap-3">
                  <dt className="truncate text-muted-foreground" title={s.name}>
                    {s.name}
                  </dt>
                  <dd className="shrink-0 font-semibold text-foreground">
                    {s.display}
                    {s.enumText ? ` · ${s.enumText}` : ""}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        )}
        <p className="mb-1.5 text-muted-foreground">Payload · hex</p>
        {bytes.length ? (
          <div className="grid grid-cols-[repeat(8,minmax(0,1fr))] gap-x-2 gap-y-1">
            {bytes.map((b, i) => (
              <span key={i} className="tabular-nums">
                {b}
              </span>
            ))}
          </div>
        ) : (
          <p className="text-muted-foreground">{p.isError ? p.errorText : "No payload"}</p>
        )}
      </div>
    </div>
  )
}
