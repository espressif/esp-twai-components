/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from "vitest"

import { computeRange, ROW_HEIGHT } from "./useVirtualRows"

const VIEWPORT = 30 * ROW_HEIGHT

describe("computeRange", () => {
  it("renders the rows in view plus an overscan band on both sides", () => {
    const r = computeRange(5000, 2000 * ROW_HEIGHT, VIEWPORT)
    // Row 2000 is the first in view; 12 rows of overscan sit above it and 12
    // below the 30 visible ones.
    expect(r.start).toBe(1988)
    expect(r.end).toBe(2042)
    expect(r.padTop).toBe(1988 * ROW_HEIGHT)
  })

  it("clamps the overscan band at the top of the list", () => {
    expect(computeRange(5000, 3 * ROW_HEIGHT, VIEWPORT).start).toBe(0)
    expect(computeRange(5000, 0, VIEWPORT).start).toBe(0)
  })

  it("always covers the viewport, at every scroll position", () => {
    for (const scrollTop of [0, 1, 999, 28, 29, 100_000, 139_000, 139_972]) {
      const r = computeRange(5000, scrollTop, VIEWPORT)
      expect(r.padTop, `top @${scrollTop}`).toBeLessThanOrEqual(scrollTop)
      expect(r.padTop + (r.end - r.start) * ROW_HEIGHT, `bottom @${scrollTop}`).toBeGreaterThanOrEqual(
        Math.min(r.totalHeight, scrollTop + VIEWPORT),
      )
    }
  })

  it("accounts for every pixel of the scroll height", () => {
    for (const scrollTop of [0, 500, 20_000, 139_000]) {
      const r = computeRange(5000, scrollTop, VIEWPORT)
      const rendered = (r.end - r.start) * ROW_HEIGHT
      expect(r.padTop + rendered + r.padBottom, `@${scrollTop}`).toBe(r.totalHeight)
    }
  })

  it("reports the plain row height for an unexpanded list", () => {
    expect(computeRange(100, 0, VIEWPORT).totalHeight).toBe(100 * ROW_HEIGHT)
  })

  it("never renders more rows than exist", () => {
    for (const count of [0, 1, 5, 40, 55]) {
      const r = computeRange(count, 0, VIEWPORT)
      expect(r.end).toBeLessThanOrEqual(count)
      expect(r.start).toBeLessThanOrEqual(r.end)
      expect(r.padTop).toBe(0)
    }
  })

  it("handles an empty list", () => {
    const r = computeRange(0, 0, VIEWPORT)
    expect(r).toMatchObject({ start: 0, end: 0, padTop: 0, padBottom: 0, totalHeight: 0 })
  })

  it("grows the scroll height by an expanded row's measured height", () => {
    const plain = computeRange(1000, 0, VIEWPORT)
    const expanded = computeRange(1000, 0, VIEWPORT, new Map([[10, 180]]))
    expect(expanded.totalHeight).toBe(plain.totalHeight + 180)
  })

  it("keeps the viewport covered when the expansion is above the window", () => {
    // Scrolled past an expanded row: the window must shift up by its height so
    // the rows actually in view are the ones rendered.
    const extra = new Map([[0, 200]])
    const scrollTop = 60 * ROW_HEIGHT
    const r = computeRange(1000, scrollTop, VIEWPORT, extra)
    expect(r.padTop).toBeLessThanOrEqual(scrollTop)
    const renderedBottom = r.padTop + (r.end - r.start) * ROW_HEIGHT + 200
    expect(renderedBottom).toBeGreaterThanOrEqual(scrollTop + VIEWPORT)
  })

  it("does not shift the window when the expansion is below it", () => {
    const plain = computeRange(1000, 0, VIEWPORT)
    const below = computeRange(1000, 0, VIEWPORT, new Map([[900, 200]]))
    expect(below.start).toBe(plain.start)
    expect(below.padTop).toBe(plain.padTop)
    expect(below.totalHeight).toBe(plain.totalHeight + 200)
  })

  it("accounts for an expansion inside the rendered window", () => {
    const r = computeRange(1000, 0, VIEWPORT, new Map([[5, 120]]))
    // padTop is 0, the window contains row 5's extra height, so the bottom pad
    // is the full height minus the rows *and* that expansion.
    expect(r.padTop).toBe(0)
    expect(r.padBottom).toBe(r.totalHeight - (r.end - r.start) * ROW_HEIGHT - 120)
  })

  it("sums several expansions", () => {
    const r = computeRange(
      100,
      0,
      VIEWPORT,
      new Map([
        [1, 100],
        [2, 50],
        [3, 25],
      ]),
    )
    expect(r.totalHeight).toBe(100 * ROW_HEIGHT + 175)
  })

  it("renders fewer rows when a sticky header covers the top of the viewport", () => {
    const inset = 34
    const plain = computeRange(5000, 1000 * ROW_HEIGHT, VIEWPORT)
    const inset_ = computeRange(5000, 1000 * ROW_HEIGHT, VIEWPORT, undefined, inset)
    // The header hides 34 px of the viewport, so one fewer row is visible.
    expect(inset_.end).toBe(plain.end - 1)
  })

  it("clamps to the last row at the bottom of a long list", () => {
    const r = computeRange(5000, 5000 * ROW_HEIGHT, VIEWPORT)
    expect(r.end).toBe(5000)
    expect(r.padBottom).toBe(0)
  })
})
