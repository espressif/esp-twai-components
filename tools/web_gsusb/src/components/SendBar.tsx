/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { Send, LoaderCircle, Square, Clock3, Star, ListPlus, X } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { parseCanutils, type SendRequest } from "@/gsusb/parse"
import {
  recordHistory,
  removeEntry,
  toggleFavorite as toggleFavoriteEntry,
  type SendHistoryEntry,
} from "@/lib/sendHistory"
import { cn } from "@/lib/utils"

export type { SendHistoryEntry }

export interface SendResult {
  /** frames handed to the adapter */
  sent: number
  /** adapter echoes: the frame completed its bus transaction */
  confirmed: number
  /** echoes carrying TX_FAILED: the frame did not reach the bus */
  failed: number
  /** handed off but never echoed (echo timeout, adapter drop, or channel stop) */
  unconfirmed: number
  aborted: boolean
  /** who aborted: the Stop button, or the channel (stop / bus-off / disconnect) */
  abortReason?: "user" | "channel"
  /** parse or device error from this burst, shown inline next to the input */
  error?: string
}

/** Live burst counters, reported by the app while `onSend` runs. */
export interface SendProgress {
  sent: number
  confirmed: number
  failed: number
  /** handed off but not echoed yet (in flight or timed out) — same measure as SendResult */
  unconfirmed: number
  /** planned frames of the whole burst */
  total: number
}

interface SendBarProps {
  fdEnabled: boolean
  /** why FD syntax is unavailable, e.g. the adapter has no FD support */
  fdHint?: string
  disabled: boolean
  /** short notice shown next to the syntax chips, e.g. why sending is blocked */
  hint?: string
  /** fills the composer from elsewhere, e.g. a captured row's resend action */
  inject?: { text: string; nonce: number } | null
  /** lines = one or more cansend expressions (a sequence when > 1) */
  onSend: (
    lines: string[],
    count: number,
    intervalMs: number,
    signal: AbortSignal,
    onProgress: (p: SendProgress) => void,
  ) => Promise<SendResult>
  history: SendHistoryEntry[]
  onHistoryChange: (next: SendHistoryEntry[] | ((prev: SendHistoryEntry[]) => SendHistoryEntry[])) => void
}

const SYNTAX = [
  { token: "123#DEADBEEF", label: "Classic" },
  { token: "1F334455#0011", label: "Extended ID" },
  { token: "123##0DEADBEEF", label: "FD", fd: true },
  { token: "123##1DEADBEEF01020304", label: "BRS", fd: true },
  { token: "123#R8", label: "Remote" },
] as const

function clampInt(v: string, min: number, max: number): number {
  const n = parseInt(v, 10)
  if (Number.isNaN(n)) return min
  return Math.max(min, Math.min(max, n))
}

function composerLines(text: string, sequenceMode: boolean): string[] {
  if (!sequenceMode) {
    const trimmed = text.trim()
    return trimmed ? [trimmed] : []
  }
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
}

/** One-line summary of a parsed cansend expression, e.g. `0x1F334455 EXT 2 B`. */
function describeReq(req: SendRequest): string {
  const id = req.idText.padStart(req.isExtended ? 8 : 3, "0")
  const kind = req.isFd ? (req.brs ? "FD·BRS" : "FD") : req.isRtr ? "RTR" : req.isExtended ? "EXT" : "STD"
  if (req.isRtr) return `0x${id} ${kind}${req.rtrDlc ? ` ${req.rtrDlc} B` : ""}`
  return `0x${id} ${kind} ${req.dataText.length / 2} B`
}

type Preview = { kind: "ok" | "warn" | "error"; text: string }

/** cansend-style composer with history, favorites and multi-frame sequences. */
export function SendBar({ fdEnabled, fdHint, disabled, hint, onSend, inject, history, onHistoryChange }: SendBarProps) {
  const [text, setText] = useState("")
  const [sequenceMode, setSequenceMode] = useState(false)
  const [repeat, setRepeat] = useState("1")
  const [interval, setIntervalMs] = useState("100")
  const [sending, setSending] = useState(false)
  const [progress, setProgress] = useState<SendProgress | null>(null)
  const [lastResult, setLastResult] = useState<SendResult | null>(null)
  const [lastError, setLastError] = useState<string | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const abortRef = useRef<AbortController | null>(null)

  const lines = useMemo(() => composerLines(text, sequenceMode), [text, sequenceMode])

  // Live parse of the composer: what will actually go on the bus, or why the
  // expression does not parse. Catches mistakes where the user is looking,
  // instead of at send time in a banner across the page.
  const preview = useMemo<Preview | null>(() => {
    if (lines.length === 0) return null
    let hasFd = false
    const parts: string[] = []
    for (let i = 0; i < lines.length; i++) {
      try {
        const req = parseCanutils(lines[i])
        if (req.isFd) hasFd = true
        parts.push(describeReq(req))
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        return { kind: "error", text: `${lines.length > 1 ? `line ${i + 1}: ` : ""}${msg}` }
      }
    }
    if (hasFd && !fdEnabled) {
      return { kind: "warn", text: fdHint ?? "CAN FD is off — this frame needs FD enabled on the channel" }
    }
    if (parts.length === 1) return { kind: "ok", text: parts[0] }
    return {
      kind: "ok",
      text: `${parts.length} frames · ${parts.slice(0, 2).join(" · ")}${parts.length > 2 ? " …" : ""}`,
    }
  }, [lines, fdEnabled, fdHint])

  useEffect(() => () => abortRef.current?.abort(), [])

  const historyRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!historyOpen) return
    const onDown = (e: PointerEvent) => {
      if (historyRef.current && !historyRef.current.contains(e.target as Node)) setHistoryOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      // preventDefault marks the key as taken, so an open tour leaves it here.
      if (e.key === "Escape") {
        e.preventDefault()
        setHistoryOpen(false)
      }
    }
    window.addEventListener("pointerdown", onDown)
    window.addEventListener("keydown", onKey)
    return () => {
      window.removeEventListener("pointerdown", onDown)
      window.removeEventListener("keydown", onKey)
    }
  }, [historyOpen])

  // Resending a captured frame refills the composer. In sequence mode it is
  // appended as another line instead of replacing the sequence being built.
  const injectNonce = inject?.nonce ?? 0
  useEffect(() => {
    if (!inject) return
    setText((prev) => (sequenceMode && prev.trim() ? `${prev.replace(/\s+$/, "")}\n${inject.text}` : inject.text))
    setLastError(null)
    // Only the nonce is a dependency: resending the same frame must re-apply,
    // and `inject` is read from the render that changed it.
  }, [injectNonce])

  const stop = useCallback(() => abortRef.current?.abort(), [])

  /** `entries` is the whole burst: a sequence records every line, not just the last. */
  const remember = (entries: string[]) => {
    onHistoryChange((prev) => recordHistory(prev, entries))
  }

  const toggleFavorite = (target: string) => {
    onHistoryChange((prev) => toggleFavoriteEntry(prev, target))
  }

  const removeHistory = (target: string) => {
    onHistoryChange((prev) => removeEntry(prev, target))
  }

  const submit = async () => {
    if (disabled || abortRef.current || lines.length === 0) return
    const count = clampInt(repeat, 1, 1000)
    const gap = clampInt(interval, 0, 60000)
    const controller = new AbortController()
    abortRef.current = controller
    setProgress({ sent: 0, confirmed: 0, failed: 0, unconfirmed: 0, total: count * lines.length })
    setLastError(null)
    setSending(true)
    try {
      const result = await onSend(lines, count, gap, controller.signal, setProgress)
      setLastResult(result)
      if (result.error) setLastError(result.error)
      if (result.sent > 0) remember(lines)
    } finally {
      abortRef.current = null
      setSending(false)
    }
  }

  const favorites = history.filter((h) => h.favorite)
  const recent = history.slice(0, 8)

  return (
    <div className="shrink-0 border-t bg-card px-3 pt-2.5 pb-3 sm:px-4" data-coachmark="composer">
      <div className="flex flex-wrap items-end gap-2.5">
        <div className="min-w-48 flex-1">
          <div className="mb-1.5 flex items-center gap-2">
            <Label htmlFor="can-frame-input" className="text-[11px] font-medium text-muted-foreground">
              CAN frame · cansend syntax
            </Label>
            {sequenceMode && (
              <span className="text-[11px] text-muted-foreground">
                · one frame per line · <kbd className="font-mono text-foreground">Ctrl+Enter</kbd> sends · # lines
                ignored
              </span>
            )}
          </div>
          <div className="relative">
            {sequenceMode ? (
              <Textarea
                id="can-frame-input"
                className="h-16 resize-y py-1.5 pr-11 font-mono text-sm"
                placeholder={"123#DEADBEEF\n456#0011\n1F334455#AA"}
                value={text}
                disabled={disabled}
                onChange={(e) => {
                  setText(e.target.value)
                  setLastError(null)
                }}
                onKeyDown={(e) => (e.ctrlKey || e.metaKey) && e.key === "Enter" && submit()}
                aria-label="CAN frame sequence (cansend syntax, one per line)"
              />
            ) : (
              <Input
                id="can-frame-input"
                className="h-9 pr-11 font-mono text-sm"
                placeholder="123#DEADBEEF"
                value={text}
                disabled={disabled}
                onChange={(e) => {
                  setText(e.target.value)
                  setLastError(null)
                }}
                onKeyDown={(e) => e.key === "Enter" && submit()}
                aria-label="CAN frame (cansend syntax)"
              />
            )}
            {/* z-20 lifts the popover over the capture list's sticky header. Kept to the open
                state: on a closed history it would also lift the button over the tour's scrim. */}
            <div
              ref={historyRef}
              className={cn(
                "absolute",
                historyOpen && "z-20",
                sequenceMode ? "top-1 right-6" : "top-1/2 right-1 -translate-y-1/2",
              )}
            >
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className={cn(
                      "size-7 rounded-md text-muted-foreground hover:bg-muted hover:text-foreground",
                      historyOpen && "bg-muted text-foreground",
                    )}
                    onClick={() => setHistoryOpen((v) => !v)}
                    aria-label="Recent frames"
                    aria-expanded={historyOpen}
                    aria-haspopup="true"
                  >
                    <Clock3 className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">
                  {history.length > 0
                    ? "Recent & favorite frames"
                    : "Recent frames — an expression is remembered after it has been sent"}
                </TooltipContent>
              </Tooltip>
              {historyOpen && (
                <div
                  role="dialog"
                  aria-label="Recent and favorite frames"
                  className="absolute right-0 bottom-full mb-1.5 w-80 rounded-lg border bg-popover p-1.5 text-popover-foreground shadow-lg"
                >
                  <div className="flex items-center gap-1.5 px-1.5 py-1 text-[11px] font-medium text-muted-foreground">
                    <Clock3 className="size-3" /> Recent &amp; favorites
                    <button
                      type="button"
                      className="ml-auto rounded p-0.5 hover:bg-muted hover:text-foreground"
                      onClick={() => setHistoryOpen(false)}
                      aria-label="Close history"
                    >
                      <X className="size-3.5" />
                    </button>
                  </div>
                  <div className="max-h-64 overflow-y-auto">
                    {history.length === 0 && (
                      <p className="px-1.5 py-2 text-xs leading-relaxed text-muted-foreground">
                        Nothing sent yet. An expression lands here after its first successful send, and can be starred
                        to keep it at the top.
                      </p>
                    )}
                    {[...favorites, ...recent.filter((r) => !favorites.includes(r))].map((h) => (
                      <div
                        key={h.text}
                        className="group flex items-center gap-1.5 rounded-md px-1.5 py-1 hover:bg-accent"
                      >
                        <button
                          type="button"
                          className="shrink-0 rounded p-0.5 hover:bg-background/80"
                          onClick={() => toggleFavorite(h.text)}
                          aria-label="Toggle favorite"
                          title={h.favorite ? "Unfavorite" : "Favorite"}
                        >
                          <Star
                            className={cn(
                              "size-3.5",
                              h.favorite ? "fill-warning text-warning" : "text-muted-foreground",
                            )}
                          />
                        </button>
                        <button
                          type="button"
                          className="min-w-0 flex-1 truncate py-0.5 text-left font-mono text-xs"
                          onClick={() => {
                            setText(h.text)
                            setLastError(null)
                            setHistoryOpen(false)
                          }}
                          title={h.text}
                        >
                          {h.text}
                        </button>
                        <button
                          type="button"
                          className="shrink-0 rounded p-0.5 text-muted-foreground opacity-60 transition-opacity group-hover:opacity-100 hover:bg-background/80 hover:text-foreground focus-visible:opacity-100"
                          onClick={() => removeHistory(h.text)}
                          aria-label="Remove"
                        >
                          <X className="size-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant={sequenceMode ? "secondary" : "outline"}
              size="icon"
              className={cn("h-9 w-9", sequenceMode && "border-foreground/30")}
              onClick={() => setSequenceMode((v) => !v)}
              aria-label="Toggle sequence mode"
              aria-pressed={sequenceMode}
            >
              <ListPlus />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Multi-frame sequence — one cansend expression per line, sent in order</TooltipContent>
        </Tooltip>
        <div className="flex flex-col gap-1">
          <Label htmlFor="send-repeat" className="text-[11px] font-medium text-muted-foreground">
            Repeat ×
          </Label>
          <Input
            id="send-repeat"
            className="h-9 w-20 font-mono text-xs"
            type="number"
            min={1}
            max={1000}
            value={repeat}
            disabled={disabled}
            onChange={(e) => setRepeat(e.target.value)}
            onBlur={(e) => setRepeat(String(clampInt(e.target.value, 1, 1000)))}
            title="1–1000; the field normalises when it loses focus"
            aria-label="Repeat count"
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="send-interval" className="text-[11px] font-medium text-muted-foreground">
            Interval · ms
          </Label>
          <Input
            id="send-interval"
            className="h-9 w-24 font-mono text-xs"
            type="number"
            min={0}
            step={10}
            value={interval}
            disabled={disabled}
            onChange={(e) => setIntervalMs(e.target.value)}
            onBlur={(e) => setIntervalMs(String(clampInt(e.target.value, 0, 60000)))}
            title="0–60000 ms between frames; the field normalises when it loses focus"
            aria-label="Interval (ms)"
          />
        </div>
        {sending ? (
          <Button className="h-9" variant="destructive" onClick={stop}>
            <Square className="size-3.5 fill-current" />
            Stop
          </Button>
        ) : (
          <Button variant="default" className="h-9 px-4" onClick={submit} disabled={disabled || lines.length === 0}>
            <Send />
            Send
          </Button>
        )}
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-[11px] text-muted-foreground">
        <span className="mr-1 font-medium tracking-wider uppercase">Syntax</span>
        {SYNTAX.map((s) => {
          const needsFd = "fd" in s && s.fd && !fdEnabled
          return (
            // One bordered chip per example: the tinted mono segment is the
            // token, the plain segment is its description. A shared border
            // keeps the pair together so labels can't be misread as belonging
            // to the next token.
            <button
              key={s.token}
              type="button"
              onClick={() => {
                setText(s.token)
                setLastError(null)
              }}
              title={needsFd ? (fdHint ?? `Enable CAN FD to send ${s.token}`) : `Use ${s.token}`}
              className={cn(
                "group inline-flex items-center overflow-hidden rounded-md border border-border bg-card transition-colors hover:border-foreground/40 hover:bg-muted",
                needsFd && "border-dashed opacity-70",
              )}
            >
              <span className="bg-muted px-1.5 py-0.5 font-mono text-[10px] font-medium text-foreground group-hover:bg-accent">
                {s.token}
              </span>
              <span className="px-1.5 py-0.5 text-muted-foreground group-hover:text-foreground">{s.label}</span>
            </button>
          )
        })}
        {favorites.length > 0 && (
          <span className="flex items-center gap-1">
            <Star className="size-3 fill-warning text-warning" />
            {favorites.length} favorite{favorites.length > 1 ? "s" : ""}
          </span>
        )}
        {hint && (
          <span role="status" className="font-medium text-destructive">
            {hint}
          </span>
        )}
        {/* Two independent slots. The preview describes what the composer
            currently holds, the status line what the last burst did: chaining
            them hid every transmission outcome behind the still-valid
            expression, because the composer keeps its text after a send. */}
        {!sending && preview && (
          <span
            className={cn(
              "font-mono",
              preview.kind === "error" && "text-destructive",
              preview.kind === "warn" && "text-warning",
              preview.kind === "ok" && "text-muted-foreground",
            )}
          >
            {preview.kind === "ok" ? "✓" : preview.kind === "error" ? "✗" : "⚠"} {preview.text}
          </span>
        )}
        <span className="ml-auto flex flex-wrap items-center justify-end gap-x-2.5 font-mono">
          {sending && progress && (
            <span className="text-muted-foreground">
              <LoaderCircle className="mr-1 inline size-3 animate-spin" />
              Sending {progress.sent}/{progress.total} · acked {progress.confirmed}
              {progress.failed > 0 && <b className="text-destructive"> · TX✗ {progress.failed}</b>}
              {progress.unconfirmed > 0 && <b className="text-warning"> · no echo {progress.unconfirmed}</b>}
            </span>
          )}
          {!sending && lastError && (
            <span role="alert" className="text-destructive">
              ✗ {lastError}
            </span>
          )}
          {!sending && lastResult && lastResult.sent > 0 && (
            <span
              className="text-muted-foreground"
              title="acked = adapter echo confirmed the frame on the bus; TX✗ = echoed as failed; no echo = handed off but never echoed"
            >
              Last send: {lastResult.sent} frame{lastResult.sent === 1 ? "" : "s"} · acked {lastResult.confirmed}
              {lastResult.failed > 0 && <b className="text-destructive"> · TX✗ {lastResult.failed}</b>}
              {lastResult.unconfirmed > 0 && <b className="text-warning"> · no echo {lastResult.unconfirmed}</b>}
              {lastResult.aborted && (
                <b className="text-warning">
                  {" "}
                  · {lastResult.abortReason === "user" ? "stopped" : "aborted (channel stopped / bus-off)"}
                </b>
              )}
            </span>
          )}
        </span>
      </div>
    </div>
  )
}
