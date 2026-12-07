import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Send, LoaderCircle, Square, Clock3, Star, ListPlus, X } from "lucide-react"
import { parseCanutils, type SendRequest } from "@/gsusb/parse"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"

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

export interface SendHistoryEntry {
  text: string
  favorite: boolean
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
  onHistoryChange: (h: SendHistoryEntry[]) => void
}

const SYNTAX = [
  { token: "123#DEADBEEF", label: "Classic" },
  { token: "1F334455#0011", label: "Extended ID" },
  { token: "123##0DEADBEEF", label: "FD", fd: true },
  { token: "123##1DEADBEEF01020304", label: "BRS", fd: true },
  { token: "123#R8", label: "Remote" },
] as const

const MAX_HISTORY = 30

function clampInt(v: string, min: number, max: number): number {
  const n = parseInt(v, 10)
  if (Number.isNaN(n)) return min
  return Math.max(min, Math.min(max, n))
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

  // Live parse of the composer: what will actually go on the bus, or why the
  // expression does not parse. Catches mistakes where the user is looking,
  // instead of at send time in a banner across the page.
  const preview = useMemo<Preview | null>(() => {
    const lines = sequenceMode
      ? text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))
      : [text.trim()].filter((l) => l !== "")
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
    return { kind: "ok", text: `${parts.length} frames · ${parts.slice(0, 2).join(" · ")}${parts.length > 2 ? " …" : ""}` }
  }, [text, sequenceMode, fdEnabled, fdHint])

  useEffect(() => () => abortRef.current?.abort(), [])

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

  const remember = (entry: string) => {
    const clean = entry.trim()
    if (!clean) return
    const existing = history.find((h) => h.text === clean)
    const next = existing
      ? history.map((h) => (h.text === clean ? { ...h } : h))
      : [{ text: clean, favorite: false }, ...history]
    // Move the used entry to the front (keeping favorite flag).
    const item = next.find((h) => h.text === clean)!
    const reordered = [item, ...next.filter((h) => h.text !== clean)]
    // Trim to MAX_HISTORY, but only recent entries overflow — a favorite the
    // user explicitly starred is never silently evicted.
    const favorites = reordered.filter((h) => h.favorite)
    const room = Math.max(0, MAX_HISTORY - favorites.length)
    const kept = new Set<SendHistoryEntry>([
      ...favorites,
      ...reordered.filter((h) => !h.favorite).slice(0, room),
    ])
    onHistoryChange(reordered.filter((h) => kept.has(h)))
  }

  const toggleFavorite = (target: string) => {
    onHistoryChange(history.map((h) => (h.text === target ? { ...h, favorite: !h.favorite } : h)))
  }

  const removeHistory = (target: string) => {
    onHistoryChange(history.filter((h) => h.text !== target))
  }

  const submit = async () => {
    if (disabled || abortRef.current || !text.trim()) return
    const lines = sequenceMode
      ? text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))
      : [text.trim()]
    if (lines.length === 0) return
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
      if (result.sent > 0) lines.forEach(remember)
    } finally {
      abortRef.current = null
      setSending(false)
    }
  }

  const favorites = history.filter((h) => h.favorite)
  const recent = history.slice(0, 8)

  return (
    <div className="shrink-0 border-t bg-card px-3 py-3 sm:px-4">
      <div className="flex flex-wrap items-end gap-2">
        <Label className="relative min-w-48 flex-1 gap-1 text-[11px] text-muted-foreground">
          CAN frame · cansend syntax {sequenceMode && <span className="text-primary">· one frame per line · Ctrl+Enter sends · # lines ignored</span>}
          {sequenceMode ? (
            <textarea
              className="h-16 w-full resize-y rounded-md border border-input bg-transparent px-3 py-1.5 font-mono text-sm shadow-xs outline-none focus-visible:ring-[3px]"
              placeholder={"123#DEADBEEF\n456#0011\n1F334455#AA"}
              value={text}
              disabled={disabled}
              onChange={(e) => { setText(e.target.value); setLastError(null) }}
              onKeyDown={(e) => (e.ctrlKey || e.metaKey) && e.key === "Enter" && submit()}
              aria-label="CAN frame sequence (cansend syntax, one per line)"
            />
          ) : (
            <Input
              className="h-9 font-mono text-sm"
              placeholder="123#DEADBEEF"
              value={text}
              disabled={disabled}
              onChange={(e) => { setText(e.target.value); setLastError(null) }}
              onKeyDown={(e) => e.key === "Enter" && submit()}
              aria-label="CAN frame (cansend syntax)"
            />
          )}
          {history.length > 0 && (
            <div className="absolute right-1 top-0 z-20">
              <Button variant="ghost" size="icon-sm" className="size-7" onClick={() => setHistoryOpen((v) => !v)} aria-label="Recent frames">
                <Clock3 className="size-3.5" />
              </Button>
              {historyOpen && (
                <div className="absolute bottom-full right-0 mb-1 w-72 rounded-md border bg-popover p-1.5 shadow-md">
                  <div className="flex items-center gap-1 px-1 pb-1 text-[11px] text-muted-foreground">
                    <Clock3 className="size-3" /> Recent & favorites
                    <button type="button" className="ml-auto" onClick={() => setHistoryOpen(false)} aria-label="Close"><X className="size-3" /></button>
                  </div>
                  {[...favorites, ...recent.filter((r) => !favorites.includes(r))].map((h) => (
                    <div key={h.text} className="group flex items-center gap-1 rounded px-1 py-0.5 hover:bg-accent">
                      <button type="button" className="shrink-0" onClick={() => toggleFavorite(h.text)} aria-label="Toggle favorite">
                        <Star className={cn("size-3", h.favorite ? "fill-amber-400 text-amber-400" : "text-muted-foreground")} />
                      </button>
                      <button type="button" className="min-w-0 flex-1 truncate text-left font-mono text-[11px]"
                        onClick={() => { setText(h.text); setHistoryOpen(false) }} title={h.text}>
                        {h.text}
                      </button>
                      <button type="button" className="shrink-0 opacity-0 group-hover:opacity-100" onClick={() => removeHistory(h.text)} aria-label="Remove">
                        <X className="size-3 text-muted-foreground" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </Label>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant={sequenceMode ? "secondary" : "outline"} size="icon" className="h-9 w-9"
              onClick={() => setSequenceMode((v) => !v)} aria-label="Toggle sequence mode" aria-pressed={sequenceMode}>
              <ListPlus />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Multi-frame sequence — one cansend expression per line, sent in order</TooltipContent>
        </Tooltip>
        <Label className="gap-1 text-[11px] text-muted-foreground">
          Repeat ×
          <Input className="h-9 w-20 font-mono" type="number" min={1} max={1000} value={repeat} disabled={disabled}
            onChange={(e) => setRepeat(e.target.value)}
            onBlur={(e) => setRepeat(String(clampInt(e.target.value, 1, 1000)))}
            title="1–1000; the field normalises when it loses focus" aria-label="Repeat count" />
        </Label>
        <Label className="gap-1 text-[11px] text-muted-foreground">
          Interval · ms
          <Input className="h-9 w-24 font-mono" type="number" min={0} step={10} value={interval} disabled={disabled}
            onChange={(e) => setIntervalMs(e.target.value)}
            onBlur={(e) => setIntervalMs(String(clampInt(e.target.value, 0, 60000)))}
            title="0–60000 ms between frames; the field normalises when it loses focus" aria-label="Interval (ms)" />
        </Label>
        {sending ? (
          <Button className="h-9" variant="destructive" onClick={stop}><Square className="size-3.5" />Stop</Button>
        ) : (
          <Button className="h-9" onClick={submit} disabled={disabled || !text.trim()}><Send />Send</Button>
        )}
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-[11px] text-muted-foreground">
        <span className="mr-1 font-medium uppercase tracking-wider">Syntax</span>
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
              onClick={() => setText(s.token)}
              title={needsFd ? (fdHint ?? `Enable CAN FD to send ${s.token}`) : `Use ${s.token}`}
              className={cn(
                "group inline-flex items-center overflow-hidden rounded-md border border-border/70 transition-colors hover:border-foreground/50 hover:text-foreground",
                needsFd && "opacity-60",
              )}
            >
              <span className="bg-muted px-1.5 py-0.5 font-mono text-[10px] text-foreground transition-colors group-hover:bg-accent">{s.token}</span>
              <span className="px-1.5 py-0.5">{s.label}</span>
            </button>
          )
        })}
        {favorites.length > 0 && (
          <span className="flex items-center gap-1"><Star className="size-3 fill-amber-400 text-amber-400" />{favorites.length} favorite{favorites.length > 1 ? "s" : ""}</span>
        )}
        {hint && (
          <span role="status" className="font-medium text-destructive">{hint}</span>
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
              preview.kind === "warn" && "text-amber-600 dark:text-amber-400",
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
              {progress.unconfirmed > 0 && <b className="text-amber-600 dark:text-amber-400"> · no echo {progress.unconfirmed}</b>}
            </span>
          )}
          {!sending && lastError && (
            <span role="alert" className="text-destructive">✗ {lastError}</span>
          )}
          {!sending && lastResult && lastResult.sent > 0 && (
            <span className="text-muted-foreground" title="acked = adapter echo confirmed the frame on the bus; TX✗ = echoed as failed; no echo = handed off but never echoed">
              Last send: {lastResult.sent} frame{lastResult.sent === 1 ? "" : "s"} · acked {lastResult.confirmed}
              {lastResult.failed > 0 && <b className="text-destructive"> · TX✗ {lastResult.failed}</b>}
              {lastResult.unconfirmed > 0 && <b className="text-amber-600 dark:text-amber-400"> · no echo {lastResult.unconfirmed}</b>}
              {lastResult.aborted && (
                <b className="text-amber-600 dark:text-amber-400"> · {lastResult.abortReason === "user" ? "stopped" : "aborted (channel stopped / bus-off)"}</b>
              )}
            </span>
          )}
        </span>
      </div>
    </div>
  )
}
