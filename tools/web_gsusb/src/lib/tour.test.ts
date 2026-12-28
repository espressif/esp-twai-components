/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from "vitest"

import { bodySpans, stepLabel, tourSteps } from "./tour"

/** Component sources as text; the glob is resolved at transform time, nothing is executed. */
const SOURCES = import.meta.glob<string>("../**/*.tsx", { eager: true, query: "?raw", import: "default" })

/** Every `data-coachmark` value the components declare. */
function anchorIds(): string[] {
  const ids = new Set<string>()
  for (const source of Object.values(SOURCES)) {
    for (const m of source.matchAll(/data-coachmark="([^"]+)"/g)) ids.add(m[1])
  }
  return [...ids]
}

describe("tourSteps", () => {
  it("keeps the device step only on the wide layout — it is a drawer button elsewhere", () => {
    expect(tourSteps(true).map((s) => s.id)).toContain("device")
    expect(tourSteps(false).map((s) => s.id)).not.toContain("device")
  })

  it("points every step at an anchor the components render", () => {
    // A renamed anchor would drop its step without a word — and, were no anchor
    // left, mark the tour as seen.
    const ids = anchorIds()
    for (const step of tourSteps(true)) expect(ids, `step "${step.id}"`).toContain(step.id)
  })

  it("has unique ids and non-empty copy", () => {
    const steps = tourSteps(true)
    expect(new Set(steps.map((s) => s.id)).size).toBe(steps.length)
    for (const s of steps) {
      expect(s.title.trim()).not.toBe("")
      expect(s.body.trim()).not.toBe("")
    }
  })
})

describe("stepLabel", () => {
  it("is 1-based and clamps an out-of-range index", () => {
    expect(stepLabel(0, 7)).toBe("1 / 7")
    expect(stepLabel(6, 7)).toBe("7 / 7")
    expect(stepLabel(9, 7)).toBe("7 / 7")
  })
})

describe("bodySpans", () => {
  it("splits backtick spans out as code", () => {
    expect(bodySpans("press `Enter` now")).toEqual([
      { code: false, text: "press " },
      { code: true, text: "Enter" },
      { code: false, text: " now" },
    ])
  })

  it("keeps an unterminated backtick as literal text", () => {
    expect(bodySpans("press `Enter now")).toEqual([
      { code: false, text: "press " },
      { code: false, text: "Enter now" },
    ])
  })

  it("returns nothing for an empty body", () => {
    expect(bodySpans("")).toEqual([])
  })
})
