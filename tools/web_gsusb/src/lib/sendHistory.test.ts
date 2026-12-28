/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from "vitest"

import {
  MAX_HISTORY,
  recordHistory,
  removeEntry,
  toggleFavorite,
  trimHistory,
  type SendHistoryEntry,
} from "./sendHistory"

const entry = (text: string, favorite = false): SendHistoryEntry => ({ text, favorite })

describe("recordHistory", () => {
  it("puts the newest expression first", () => {
    expect(recordHistory([], ["123#AA"]).map((h) => h.text)).toEqual(["123#AA"])
    expect(recordHistory([entry("123#AA")], ["123#BB"]).map((h) => h.text)).toEqual(["123#BB", "123#AA"])
  })

  it("records every line of a sequence, last sent first", () => {
    // A multi-frame sequence used to record only its final line, because each
    // line was recorded against the same stale list.
    const out = recordHistory([entry("111#01")], ["123#AA", "456#BB", "789#CC"])
    expect(out.map((h) => h.text)).toEqual(["789#CC", "456#BB", "123#AA", "111#01"])
  })

  it("moves a repeated expression to the front without duplicating it", () => {
    const out = recordHistory([entry("123#AA"), entry("456#BB")], ["456#BB"])
    expect(out.map((h) => h.text)).toEqual(["456#BB", "123#AA"])
  })

  it("keeps the favorite flag of a repeated expression", () => {
    const out = recordHistory([entry("123#AA", true), entry("456#BB")], ["123#AA"])
    expect(out[0]).toEqual({ text: "123#AA", favorite: true })
  })

  it("ignores blank expressions and trims the rest", () => {
    expect(recordHistory([], ["  ", "123#AA\t", ""]).map((h) => h.text)).toEqual(["123#AA"])
  })

  it("evicts recent entries but never favorites", () => {
    const history = [entry("fav", true), ...Array.from({ length: MAX_HISTORY - 1 }, (_, i) => entry(`f${i}`))]
    const out = recordHistory(history, ["new"])
    expect(out).toHaveLength(MAX_HISTORY)
    expect(out.map((h) => h.text)).toContain("fav")
    expect(out.map((h) => h.text)).toContain("new")
    expect(out.map((h) => h.text)).not.toContain(`f${MAX_HISTORY - 2}`)
  })

  it("caps favorites too, so the list cannot grow past the limit", () => {
    const favorites = Array.from({ length: MAX_HISTORY + 5 }, (_, i) => entry(`fav${i}`, true))
    expect(trimHistory(favorites)).toHaveLength(MAX_HISTORY)
  })
})

describe("toggleFavorite and removeEntry", () => {
  it("toggles only the matching entry", () => {
    const out = toggleFavorite([entry("a"), entry("b")], "b")
    expect(out).toEqual([entry("a"), entry("b", true)])
    expect(toggleFavorite(out, "b")).toEqual([entry("a"), entry("b")])
  })

  it("removes only the matching entry", () => {
    expect(removeEntry([entry("a"), entry("b")], "a")).toEqual([entry("b")])
  })
})
