/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Placement math for the product tour's coachmark card. Kept DOM-free so the
 * flip/inside/clamp rules can be unit tested: the component only measures
 * rectangles and hands them in.
 */

export interface AnchorRect {
  top: number
  left: number
  right: number
  bottom: number
  width: number
  height: number
}

export interface Size {
  width: number
  height: number
}

export type Side = "top" | "bottom" | "left" | "right"

export interface Placement {
  /** side of the anchor the card ended up on (may differ from the preferred one) */

  side: Side
  /**
   * The card sits on top of the anchor rather than beside it — the only place
   * left when the anchor fills the screen (the capture pane, say) and no side
   * has room for the whole card. No arrow is drawn then; it would point at
   * nothing.
   */
  inside: boolean
  /** card top-left corner, viewport coordinates */
  top: number
  left: number
}

/** Gap between the anchor's outline and the card. */
export const CARD_GAP = 12
/** Smallest distance the card keeps from the viewport edge. */
export const VIEWPORT_PADDING = 12

export const SIDE_ORDER: readonly Side[] = ["bottom", "top", "right", "left"]

function clamp(v: number, min: number, max: number): number {
  return Math.min(Math.max(v, min), Math.max(min, max))
}

/** Space available between the anchor and the viewport edge on one side. */
function room(side: Side, anchor: AnchorRect, viewport: Size): number {
  switch (side) {
    case "top":
      return anchor.top - CARD_GAP - VIEWPORT_PADDING
    case "bottom":
      return viewport.height - anchor.bottom - CARD_GAP - VIEWPORT_PADDING
    case "left":
      return anchor.left - CARD_GAP - VIEWPORT_PADDING
    case "right":
      return viewport.width - anchor.right - CARD_GAP - VIEWPORT_PADDING
  }
}

function fits(side: Side, anchor: AnchorRect, card: Size, viewport: Size): boolean {
  const needed = side === "top" || side === "bottom" ? card.height : card.width
  return room(side, anchor, viewport) >= needed
}

/** First preferred side that fits the whole card, else `null`. */
function fittingSide(anchor: AnchorRect, card: Size, viewport: Size, preferred: readonly Side[]): Side | null {
  return preferred.find((s) => fits(s, anchor, card, viewport)) ?? null
}

/** The card fits completely within the anchor's box, with a gap all round. */
function fitsInside(anchor: AnchorRect, card: Size): boolean {
  return anchor.width >= card.width + CARD_GAP * 2 && anchor.height >= card.height + CARD_GAP * 2
}

function sidePlacement(side: Side, anchor: AnchorRect, card: Size, viewport: Size): Placement {
  const centeredLeft = anchor.left + anchor.width / 2 - card.width / 2
  const centeredTop = anchor.top + anchor.height / 2 - card.height / 2
  let left: number
  let top: number
  switch (side) {
    case "top":
      left = centeredLeft
      top = anchor.top - CARD_GAP - card.height
      break
    case "bottom":
      left = centeredLeft
      top = anchor.bottom + CARD_GAP
      break
    case "left":
      left = anchor.left - CARD_GAP - card.width
      top = centeredTop
      break
    case "right":
      left = anchor.right + CARD_GAP
      top = centeredTop
      break
  }
  return {
    side,
    inside: false,
    left: clamp(left, VIEWPORT_PADDING, viewport.width - card.width - VIEWPORT_PADDING),
    top: clamp(top, VIEWPORT_PADDING, viewport.height - card.height - VIEWPORT_PADDING),
  }
}

/**
 * Where to put the card for an anchor: the preferred side that fits, the
 * roomiest side if none does, centred over the anchor when even that is off
 * screen, and clamped inside the viewport last.
 */
export function placeCard(
  anchor: AnchorRect,
  card: Size,
  viewport: Size,
  preferred: readonly Side[] = SIDE_ORDER,
): Placement {
  const order = preferred.length > 0 ? preferred : SIDE_ORDER
  const side = fittingSide(anchor, card, viewport, order)
  if (side) return sidePlacement(side, anchor, card, viewport)

  if (fitsInside(anchor, card)) {
    return {
      side: order[0],
      inside: true,
      left: clamp(
        anchor.left + (anchor.width - card.width) / 2,
        VIEWPORT_PADDING,
        viewport.width - card.width - VIEWPORT_PADDING,
      ),
      top: clamp(
        anchor.top + (anchor.height - card.height) / 2,
        VIEWPORT_PADDING,
        viewport.height - card.height - VIEWPORT_PADDING,
      ),
    }
  }

  const roomiest = order.reduce(
    (best, s) => (room(s, anchor, viewport) > room(best, anchor, viewport) ? s : best),
    order[0],
  )
  return sidePlacement(roomiest, anchor, card, viewport)
}

/** Sides to try for a preferred placement: that one first, the mirror next, then the rest. */
export function sidePreference(side: Side): Side[] {
  const mirror: Record<Side, Side> = { top: "bottom", bottom: "top", left: "right", right: "left" }
  return [side, mirror[side], ...SIDE_ORDER.filter((s) => s !== side && s !== mirror[side])]
}
