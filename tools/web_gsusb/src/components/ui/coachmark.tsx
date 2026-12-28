/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 *
 * shadcn/ui ships no coachmark primitive, so this follows the same recipe the
 * rest of this folder does — Tailwind theme tokens, no extra dependency — and
 * keeps the placement math in lib/coachmark.ts where it can be tested without
 * a DOM. A tour library would have brought its own stylesheet and colours,
 * which is exactly what the bench-instrument palette cannot absorb.
 */

import * as React from "react"
import { createPortal } from "react-dom"

import { placeCard, sidePreference, type AnchorRect, type Side } from "@/lib/coachmark"
import { cn } from "@/lib/utils"

function toRect(r: DOMRect): AnchorRect {
  return { top: r.top, left: r.left, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
}

function sameRect(a: AnchorRect | null, b: AnchorRect): boolean {
  return a !== null && a.top === b.top && a.left === b.left && a.width === b.width && a.height === b.height
}

/**
 * Follows an element's viewport rectangle. The page itself does not scroll,
 * but a coachmark has to keep up with everything that moves its anchor: the
 * toolbar wraps, a banner appears, a panel unfolds, the window is resized.
 * A banner shifts the anchor without changing its size or the document's, so
 * no observer would report it — the rectangle is read once per animation frame
 * instead, for as long as the coachmark is open. The state only changes when
 * it has actually moved.
 */
function useAnchorRect(anchor: HTMLElement | null, enabled: boolean): AnchorRect | null {
  const [rect, setRect] = React.useState<AnchorRect | null>(null)

  React.useLayoutEffect(() => {
    if (!anchor || !enabled) {
      setRect(null)
      return
    }
    const measure = () => {
      const next = anchor.isConnected ? toRect(anchor.getBoundingClientRect()) : null
      setRect((prev) => (next && sameRect(prev, next) ? prev : next))
    }
    measure()
    let frame = window.requestAnimationFrame(function track() {
      measure()
      frame = window.requestAnimationFrame(track)
    })
    return () => window.cancelAnimationFrame(frame)
  }, [anchor, enabled])

  return rect
}

export interface CoachmarkProps {
  /** element to point at; the card stays hidden until its rectangle is known */
  anchor: HTMLElement | null
  /** preferred side of the anchor — flipped automatically when it does not fit */
  side?: Side
  open: boolean
  /** id of the element carrying the card's title */
  labelledBy?: string
  /** id of the element carrying the card's body */
  describedBy?: string
  className?: string
  children: React.ReactNode
}

/** Border sides of the arrow that read as its outline for a given card side. */
const ARROW_BORDER: Record<Side, string> = {
  // card below the anchor: arrow points up, its two upper edges are the outline
  bottom: "border-t border-l",
  top: "border-r border-b",
  // card left of the anchor: arrow points right
  left: "border-t border-r",
  right: "border-b border-l",
}

/**
 * Spotlight + card.
 *
 * The scrim is four panes around the anchor rather than one full-screen veil
 * with a hole: the highlighted control stays clickable, and no clip-path
 * arithmetic is needed. Nothing here blocks the page — the reader can try the
 * control the step just described without having to dismiss the tour first,
 * and whatever opens from it comes up over the card, not under it: the layer
 * sits below every popup.
 */
export function Coachmark({
  anchor,
  side = "bottom",
  open,
  labelledBy,
  describedBy,
  className,
  children,
}: CoachmarkProps) {
  const rect = useAnchorRect(anchor, open)
  const cardRef = React.useRef<HTMLDivElement>(null)
  const [cardSize, setCardSize] = React.useState<{ width: number; height: number } | null>(null)

  // Measure the card before placing it. A layout effect runs before paint, so
  // the unpositioned first render is never shown. Step changes alter the
  // card's height, which the ResizeObserver reports. offsetWidth/Height is the
  // layout box: getBoundingClientRect would return the entrance animation's
  // scaled size on mount, and a transform is nothing the observer reports.
  React.useLayoutEffect(() => {
    if (!open) {
      setCardSize(null)
      return
    }
    const el = cardRef.current
    if (!el) return
    const update = () => {
      const next = { width: el.offsetWidth, height: el.offsetHeight }
      setCardSize((prev) => (prev && prev.width === next.width && prev.height === next.height ? prev : next))
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [open])

  // Focus the card once it has been placed, so its Next / Close buttons are
  // reachable from the keyboard without clicking first. Advancing keeps the
  // element mounted, so focus stays on the button the reader just used.
  const placed = open && rect !== null && cardSize !== null
  React.useEffect(() => {
    if (placed) cardRef.current?.focus({ preventScroll: true })
  }, [placed])

  if (!open || typeof document === "undefined") return null

  const viewport = { width: window.innerWidth, height: window.innerHeight }
  const placement = rect && cardSize ? placeCard(rect, cardSize, viewport, sidePreference(side)) : null

  // Arrow: slid along the card edge to line up with the anchor's centre and
  // clamped so it never hangs off a rounded corner. None while the card sits
  // over the anchor — an arrow there would point at the card itself.
  const arrow = (() => {
    if (!rect || !placement || !cardSize || placement.inside) return null
    const vertical = placement.side === "top" || placement.side === "bottom"
    const along = vertical ? rect.left + rect.width / 2 - placement.left : rect.top + rect.height / 2 - placement.top
    const span = vertical ? cardSize.width : cardSize.height
    return {
      side: placement.side,
      left: vertical
        ? Math.min(Math.max(along, 16), Math.max(span - 16, 16))
        : placement.side === "left"
          ? cardSize.width
          : 0,
      top: vertical
        ? placement.side === "bottom"
          ? 0
          : cardSize.height
        : Math.min(Math.max(along, 16), Math.max(span - 16, 16)),
    }
  })()

  // The veil reads as dimming over a light canvas and needs more weight over a
  // dark one; the --scrim token carries both strengths, so no dark: variant.
  const scrim = "pointer-events-none absolute bg-scrim"

  return createPortal(
    // Above the page (the capture list's sticky header is z-10) and below
    // everything that pops up (z-20 and up), so a control the reader tries
    // from a step stays usable while the tour is open.
    <div data-slot="coachmark" className="pointer-events-none fixed inset-0 z-15">
      {rect && (
        <>
          <div className={scrim} style={{ top: 0, left: 0, right: 0, height: Math.max(0, rect.top) }} aria-hidden />
          <div className={scrim} style={{ top: rect.bottom, left: 0, right: 0, bottom: 0 }} aria-hidden />
          <div
            className={scrim}
            style={{ top: rect.top, left: 0, width: Math.max(0, rect.left), height: rect.height }}
            aria-hidden
          />
          <div
            className={scrim}
            style={{ top: rect.top, left: rect.right, right: 0, height: rect.height }}
            aria-hidden
          />
          {/* Highlight ring: the same ring token focus-visible uses, so the tour
              reads as part of the instrument rather than as another product. */}
          <div
            className="pointer-events-none absolute rounded-[var(--radius)] ring-2 ring-ring ring-offset-2 ring-offset-background transition-[top,left,width,height] duration-150 motion-reduce:transition-none"
            style={{ top: rect.top - 2, left: rect.left - 2, width: rect.width + 4, height: rect.height + 4 }}
            aria-hidden
          />
        </>
      )}

      <div
        ref={cardRef}
        role="dialog"
        aria-modal="false"
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        tabIndex={-1}
        className={cn(
          "pointer-events-auto absolute w-[min(22rem,calc(100vw-1.5rem))] rounded-lg border bg-popover p-4 text-popover-foreground shadow-lg outline-none",
          "animate-in duration-150 fade-in-0 zoom-in-95 motion-reduce:animate-none",
          // Glides after the anchor between steps, in step with the ring.
          "transition-[left,top] motion-reduce:transition-none",
          className,
        )}
        // The first render has no measurements yet; it is kept unfocusable and
        // see-through rather than unmounted, because the card is what gets
        // measured in the first place. Opacity (not visibility) is what hides
        // it: a visibility: hidden element cannot take focus, and this one
        // takes focus on the very commit that positions it.
        style={placement ? { top: placement.top, left: placement.left, opacity: 1 } : { top: 0, left: 0, opacity: 0 }}
      >
        {arrow && (
          <span
            aria-hidden
            className={cn(
              "absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rotate-45 border bg-popover",
              ARROW_BORDER[arrow.side],
            )}
            style={{ left: arrow.left, top: arrow.top }}
          />
        )}
        {children}
      </div>
    </div>,
    document.body,
  )
}
