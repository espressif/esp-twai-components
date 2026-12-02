import { useCallback, useEffect, useRef, useState } from "react"
import { Send, LoaderCircle, Square, Clock3, Star, ListPlus, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"

export interface SendResult {
  sent: number
  aborted: boolean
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
  /** lines = one or more cansend expressions (a sequence when > 1) */
  onSend: (lines: string[], count: number, intervalMs: number, signal: AbortSignal) => Promise<SendResult>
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

/** cansend-style composer with history, favorites and multi-frame sequences. */
export function SendBar({ fdEnabled, fdHint, disabled, hint, onSend, history, onHistoryChange }: SendBarProps) {
  const [text, setText] = useState("123#DEADBEEF")
  const [sequenceMode, setSequenceMode] = useState(false)
  const [repeat, setRepeat] = useState("1")
  const [interval, setIntervalMs] = useState("100")
  const [sending, setSending] = useState(false)
  const [sent, setSent] = useState(0)
  const [historyOpen, setHistoryOpen] = useState(false)
  const abortRef = useRef<AbortController | null>(null)

  useEffect(() => () => abortRef.current?.abort(), [])

  const stop = useCallback(() => abortRef.current?.abort(), [])

  const remember = (entry: string) => {
    const clean = entry.trim()
    if (!clean) return
    const existing = history.find((h) => h.text === clean)
    const next = existing
      ? history.map((h) => (h.text === clean ? { ...h } : h))
      : [{ text: clean, favorite: false }, ...history].slice(0, MAX_HISTORY)
    // Move the used entry to the front (keeping favorite flag).
    const item = next.find((h) => h.text === clean)!
    onHistoryChange([item, ...next.filter((h) => h.text !== clean)])
  }

  const toggleFavorite = (target: string) => {
    onHistoryChange(history.map((h) => (h.text === target ? { ...h, favorite: !h.favorite } : h)))
  }

  const removeHistory = (target: string) => {
    onHistoryChange(history.filter((h) => h.text !== target))
  }

  const submit = async () => {
    if (disabled || sending || !text.trim()) return
    const lines = sequenceMode
      ? text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))
      : [text.trim()]
    if (lines.length === 0) return
    const count = Math.max(1, Math.min(1000, parseInt(repeat) || 1))
    const gap = Math.max(0, Math.min(60000, parseInt(interval) || 0))
    const controller = new AbortController()
    abortRef.current = controller
    setSent(0)
    setSending(true)
    try {
      const result = await onSend(lines, count, gap, controller.signal)
      setSent(result.sent)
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
          CAN frame · cansend syntax {sequenceMode && <span className="text-primary">· one frame per line (sequence)</span>}
          {sequenceMode ? (
            <textarea
              className="h-16 w-full resize-y rounded-md border border-input bg-transparent px-3 py-1.5 font-mono text-sm shadow-xs outline-none focus-visible:ring-[3px]"
              placeholder={"123#DEADBEEF\n456#0011\n1F334455#AA"}
              value={text}
              disabled={disabled}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => (e.ctrlKey || e.metaKey) && e.key === "Enter" && submit()}
              aria-label="CAN frame sequence (cansend syntax, one per line)"
            />
          ) : (
            <Input
              className="h-9 font-mono text-sm"
              placeholder="123#DEADBEEF"
              value={text}
              disabled={disabled}
              onChange={(e) => setText(e.target.value)}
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
            onChange={(e) => setRepeat(e.target.value)} aria-label="Repeat count" />
        </Label>
        <Label className="gap-1 text-[11px] text-muted-foreground">
          Interval · ms
          <Input className="h-9 w-24 font-mono" type="number" min={0} step={10} value={interval} disabled={disabled}
            onChange={(e) => setIntervalMs(e.target.value)} aria-label="Interval (ms)" />
        </Label>
        {sending ? (
          <Button className="h-9" variant="destructive" onClick={stop}><Square className="size-3.5" />Stop</Button>
        ) : (
          <Button className="h-9" onClick={submit} disabled={disabled}><Send />Send</Button>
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
          <span className="font-medium text-destructive">{hint}</span>
        )}
        {sending && (
          <span className="ml-auto font-mono text-muted-foreground"><LoaderCircle className="mr-1 inline size-3 animate-spin" />Sending {sent}…</span>
        )}
        {!sending && sent > 0 && (
          <span className="ml-auto font-mono text-muted-foreground">Last send: {sent} frame{sent === 1 ? "" : "s"}</span>
        )}
      </div>
    </div>
  )
}
