/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from "react"

/** Fixed row height in px. Every capture row is one line; only an expanded
 *  detail panel adds height, and that is measured. */
export const ROW_HEIGHT = 28
/** Rows rendered above and below the viewport, so a fast scroll never shows a gap. */
const OVERSCAN = 12

export interface VirtualRange {
  /** index of the first rendered row */
  start: number
  /** one past the last rendered row */
  end: number
  /** spacer height above the first rendered row */
  padTop: number
  /** spacer height below the last rendered row */
  padBottom: number
  /** total scrollable height */
  totalHeight: number
}

const EMPTY_EXTRA: ReadonlyMap<number, number> = new Map()

/**
 * Which rows to render for a scroll position. Pure, so the arithmetic — the
 * part that decides whether a fast scroll shows a blank band — is testable
 * without a DOM.
 *
 * `extraHeights` maps a row index to the measured height an expanded detail
 * panel adds there; those are folded into every offset so the scrollbar stays
 * honest wherever the expanded row sits.
 */
export function computeRange(
  count: number,
  scrollTop: number,
  viewport: number,
  extraHeights: ReadonlyMap<number, number> = EMPTY_EXTRA,
  /** Height of a sticky header overlapping the top of the scroll viewport. */
  stickyInset = 0,
): VirtualRange {
  let extraTotal = 0
  for (const h of extraHeights.values()) extraTotal += h
  /** Height the expanded rows add above `index`. */
  const extraAbove = (index: number) => {
    let sum = 0
    for (const [i, h] of extraHeights) if (i < index) sum += h
    return sum
  }
  const offsetOf = (index: number) => index * ROW_HEIGHT + extraAbove(index)
  const totalHeight = count * ROW_HEIGHT + extraTotal

  // First row whose top edge is at or below the viewport top. Estimate from the
  // row height alone, then correct for the expansions in between; expanded rows
  // are rare, so this settles in an iteration or two.
  let first = Math.min(count, Math.max(0, Math.floor(scrollTop / ROW_HEIGHT)))
  while (first > 0 && offsetOf(first) > scrollTop) first--
  while (first < count - 1 && offsetOf(first + 1) <= scrollTop) first++

  const start = Math.max(0, first - OVERSCAN)
  const visible = Math.ceil(Math.max(0, viewport - stickyInset) / ROW_HEIGHT)
  const end = Math.min(count, first + visible + OVERSCAN)
  const padTop = offsetOf(start)
  const rendered = (end - start) * ROW_HEIGHT + (extraAbove(end) - extraAbove(start))
  return { start, end, padTop, padBottom: Math.max(0, totalHeight - padTop - rendered), totalHeight }
}

/**
 * Windowed rendering for the capture list.
 *
 * The list holds up to MAX_ROWS frames and every one used to be a live DOM
 * node, leaning on `content-visibility` to keep the off-screen ones out of
 * layout. That bounds paint work but not the DOM size: 5,000 rows of nested
 * spans is a few hundred thousand nodes, and a saturated bus appends to them at
 * 60 Hz. This renders only the rows near the viewport and pads the rest, so the
 * DOM is the same size whether the capture holds 10 frames or 5,000.
 *
 * Rows are a fixed height, so the window is arithmetic. The one exception is an
 * expanded detail panel: `extraHeights` maps a row index to its measured extra
 * height, and those are folded into the offsets so the scrollbar stays honest
 * wherever the expanded row sits.
 */
export function useVirtualRows(
  scrollRef: React.RefObject<HTMLDivElement | null>,
  count: number,
  extraHeights: ReadonlyMap<number, number> = EMPTY_EXTRA,
  stickyInset = 0,
) {
  const [range, setRange] = useState<VirtualRange>({
    start: 0,
    end: Math.min(count, 60),
    padTop: 0,
    padBottom: 0,
    totalHeight: count * ROW_HEIGHT,
  })
  const raf = useRef(0)
  /** Read inside rAF callbacks, which run after the render that changed it. */
  const extraRef = useRef(extraHeights)
  extraRef.current = extraHeights

  const measure = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    const next = computeRange(count, el.scrollTop, el.clientHeight, extraRef.current, stickyInset)
    setRange((prev) =>
      prev.start === next.start &&
      prev.end === next.end &&
      prev.padTop === next.padTop &&
      prev.padBottom === next.padBottom &&
      prev.totalHeight === next.totalHeight
        ? prev
        : next,
    )
  }, [scrollRef, count, stickyInset])

  const schedule = useCallback(() => {
    if (raf.current) return
    raf.current = requestAnimationFrame(() => {
      raf.current = 0
      measure()
    })
  }, [measure])

  useEffect(() => {
    measure()
  }, [measure, extraHeights])

  // The window tracks the container's height, not just its scroll position.
  // Without this, a resized window or a responsive layout swap leaves the
  // arithmetic on the old viewport — an unrendered band at the bottom that
  // only scrolls away when the user moves the thumb.
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const ro = new ResizeObserver(() => schedule())
    ro.observe(el)
    return () => ro.disconnect()
  }, [scrollRef, schedule])

  useEffect(() => () => cancelAnimationFrame(raf.current), [])

  return { range, onScroll: schedule, measure }
}
