/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { ArrowLeft, ArrowRight, X } from "lucide-react"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"

import { Button } from "@/components/ui/button"
import { Coachmark } from "@/components/ui/coachmark"
import { bodySpans, stepLabel, tourSteps } from "@/lib/tour"

const TITLE_ID = "coachmark-tour-title"
const BODY_ID = "coachmark-tour-body"
/** With the caret in one of these, the arrow keys are editing keys, not navigation. */
const TEXT_ENTRY = "input, textarea, select, [contenteditable='true']"

interface CoachmarkTourProps {
  open: boolean
  /** called for every way the tour ends — Finish, Close, Escape, or no anchor left to point at */
  onClose: () => void
  /** whether the wide layout (with the device sidebar) is on screen */
  wide: boolean
}

function anchorFor(id: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-coachmark="${id}"]`)
}

/** Nearest step at or after `from` whose anchor is on the page, else -1. */
function nextResolvable(steps: readonly { id: string }[], from: number): number {
  for (let i = from; i < steps.length; i++) if (anchorFor(steps[i].id)) return i
  return -1
}

/**
 * The first-run product tour. Steps point at `[data-coachmark]` anchors in the
 * app chrome; a step whose anchor is not on the page is skipped rather than
 * pointing at nothing. Advancing is manual — a bench tool that moves on by
 * itself moves on while the reader is still wiring up the adapter.
 */
export function CoachmarkTour({ open, onClose, wide }: CoachmarkTourProps) {
  const steps = useMemo(() => tourSteps(wide), [wide])
  const [index, setIndex] = useState(0)
  // Restart from the top on each opening, adjusted during render so the
  // anchor lookup below never runs against the previous run's step number.
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) setIndex(0)
  }

  // A window resize can drop a step (the device sidebar only exists on the
  // wide layout), leaving `index` past the end of the list.
  const at = Math.min(index, steps.length - 1)
  const step = open ? steps[at] : undefined
  const anchor = step ? anchorFor(step.id) : null

  // An anchor can disappear mid-tour (a step pointing at a control that only
  // exists in some states): move on, and end the tour when none is left.
  useEffect(() => {
    if (!open || !step) return
    const found = nextResolvable(steps, at)
    if (found < 0) onClose()
    else if (found !== at) setIndex(found)
  }, [open, step, steps, at, onClose])

  const advance = useCallback(() => setIndex((i) => Math.min(i + 1, steps.length - 1)), [steps.length])
  const back = useCallback(() => setIndex((i) => Math.max(0, i - 1)), [])

  const finish = useCallback(() => {
    if (at >= steps.length - 1) onClose()
    else advance()
  }, [at, steps.length, advance, onClose])

  useEffect(() => {
    if (!open) return
    let escape: number | undefined
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // Whatever is open on top of the page — a dropdown, the quick filter,
        // the device drawer — closes on this key too and marks the event when
        // it takes it. Those listeners and this one share the window, so which
        // of them runs first is registration order: the decision waits until
        // all of them have run, and one Escape takes away one thing.
        window.clearTimeout(escape)
        escape = window.setTimeout(() => {
          if (!e.defaultPrevented) onClose()
        }, 0)
        return
      }
      // A step that says "filter by ID" is meant to be tried while it is open:
      // with the caret in a text field, ← / → belong to the field.
      if (e.target instanceof Element && e.target.closest(TEXT_ENTRY)) return
      if (e.key === "ArrowRight") {
        e.preventDefault()
        finish()
      } else if (e.key === "ArrowLeft") {
        e.preventDefault()
        back()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => {
      window.removeEventListener("keydown", onKey)
      window.clearTimeout(escape)
    }
  }, [open, finish, back, onClose])

  // Hand focus back to whatever opened the tour (normally the header button).
  // A layout effect: the card focuses itself in a (child-first) effect, which
  // would otherwise be the element captured here.
  const openerRef = useRef<Element | null>(null)
  useLayoutEffect(() => {
    if (!open) return
    openerRef.current = document.activeElement
    const opener = openerRef.current
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus()
    }
  }, [open])

  if (!open || !step) return null
  const last = at === steps.length - 1

  return (
    <Coachmark anchor={anchor} side={step.side} open labelledBy={TITLE_ID} describedBy={BODY_ID}>
      <div className="flex items-start gap-2">
        <p id={TITLE_ID} className="flex-1 text-sm font-semibold tracking-tight">
          {step.title}
        </p>
        <span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
          {stepLabel(at, steps.length)}
        </span>
        <Button
          variant="ghost"
          size="icon-sm"
          className="-mt-1 -mr-1.5 size-6 shrink-0"
          onClick={onClose}
          aria-label="Close the tour"
        >
          <X className="size-3.5" />
        </Button>
      </div>

      <p id={BODY_ID} className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
        {bodySpans(step.body).map((s, i) =>
          s.code ? (
            <code key={i} className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">
              {s.text}
            </code>
          ) : (
            <span key={i}>{s.text}</span>
          ),
        )}
      </p>

      <div className="mt-3 flex items-center gap-1.5">
        <div className="flex items-center gap-1" aria-hidden>
          {steps.map((s, i) => (
            <span
              key={s.id}
              className={`h-1 rounded-full transition-all ${i === at ? "w-4 bg-primary" : "w-1 bg-border"}`}
            />
          ))}
        </div>
        <div className="ml-auto flex items-center gap-1.5">
          {at > 0 && (
            <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={back}>
              <ArrowLeft className="size-3" /> Back
            </Button>
          )}
          {!last && (
            <Button variant="ghost" size="sm" className="h-7 px-2 text-xs text-muted-foreground" onClick={onClose}>
              Skip tour
            </Button>
          )}
          <Button variant="default" size="sm" className="h-7 px-2.5 text-xs" onClick={finish}>
            {last ? "Finish" : "Next"}
            {!last && <ArrowRight className="size-3" />}
          </Button>
        </div>
      </div>
    </Coachmark>
  )
}
