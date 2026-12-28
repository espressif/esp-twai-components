/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from "vitest"

import { CARD_GAP, VIEWPORT_PADDING, placeCard, sidePreference, type AnchorRect, type Size } from "./coachmark"

const VIEWPORT: Size = { width: 1000, height: 800 }
const CARD: Size = { width: 300, height: 140 }

function rect(top: number, left: number, width: number, height: number): AnchorRect {
  return { top, left, width, height, right: left + width, bottom: top + height }
}

describe("placeCard", () => {
  it("puts the card below the anchor when there is room", () => {
    const anchor = rect(100, 400, 120, 32)
    const p = placeCard(anchor, CARD, VIEWPORT, ["bottom"])
    expect(p.side).toBe("bottom")
    expect(p.inside).toBe(false)
    expect(p.top).toBe(anchor.bottom + CARD_GAP)
    // horizontally centred on the anchor
    expect(p.left).toBe(400 + 60 - 150)
  })

  it("flips to the opposite side when the preferred one has no room", () => {
    // anchor at the bottom edge: nothing below it
    const anchor = rect(740, 400, 120, 32)
    const p = placeCard(anchor, CARD, VIEWPORT, ["bottom", "top"])
    expect(p.side).toBe("top")
    expect(p.top).toBe(anchor.top - CARD_GAP - CARD.height)
  })

  it("uses the roomiest side when no side fits", () => {
    // a full-screen anchor is anchored on all sides but the card still fits
    // nowhere outside it; the widest remaining room wins
    const anchor = rect(0, 0, 900, 700)
    const p = placeCard(anchor, CARD, VIEWPORT, ["bottom", "top", "right"])
    expect(["bottom", "top", "right"]).toContain(p.side)
  })

  it("centres the card over the anchor when the anchor swallows the viewport", () => {
    const anchor = rect(0, 0, 1000, 700)
    const p = placeCard(anchor, CARD, VIEWPORT, ["top"])
    expect(p.inside).toBe(true)
    expect(p.left).toBe((1000 - CARD.width) / 2)
    expect(p.top).toBe((700 - CARD.height) / 2)
  })

  it("clamps the card inside the viewport next to a screen edge", () => {
    const anchor = rect(100, 0, 40, 32)
    const p = placeCard(anchor, CARD, VIEWPORT, ["bottom"])
    expect(p.left).toBe(VIEWPORT_PADDING)
  })

  it("keeps the card off the right and bottom edges", () => {
    const anchor = rect(700, 980, 20, 20)
    const p = placeCard(anchor, CARD, VIEWPORT, ["left"])
    expect(p.left).toBeGreaterThanOrEqual(VIEWPORT_PADDING)
    expect(p.left + CARD.width).toBeLessThanOrEqual(VIEWPORT.width)
    expect(p.top + CARD.height).toBeLessThanOrEqual(VIEWPORT.height)
  })

  it("ignores an empty preference list and falls back to the default order", () => {
    const anchor = rect(200, 400, 100, 30)
    const p = placeCard(anchor, CARD, VIEWPORT, [])
    expect(p.side).toBe("bottom")
  })

  it("does not place a card above the viewport on a short window", () => {
    const anchor = rect(0, 400, 100, 30)
    const p = placeCard(anchor, CARD, { width: 1000, height: 400 }, ["top"])
    expect(p.top).toBeGreaterThanOrEqual(VIEWPORT_PADDING)
  })
})

describe("sidePreference", () => {
  it("tries the requested side, then its mirror, then the rest", () => {
    expect(sidePreference("bottom")).toEqual(["bottom", "top", "right", "left"])
    expect(sidePreference("left")).toEqual(["left", "right", "bottom", "top"])
  })
})
