/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from "vitest"

import { applyTheme, cycledTheme, DEFAULT_THEME, normalizeThemePreference, resolveTheme, THEME_COLOR } from "./theme"

describe("normalizeThemePreference", () => {
  it("keeps supported preferences and falls back to DEFAULT_THEME otherwise", () => {
    expect(normalizeThemePreference("light")).toBe("light")
    expect(normalizeThemePreference("dark")).toBe("dark")
    expect(normalizeThemePreference("system")).toBe("system")
    expect(normalizeThemePreference(null)).toBe(DEFAULT_THEME)
    expect(normalizeThemePreference(undefined)).toBe(DEFAULT_THEME)
    expect(normalizeThemePreference("auto")).toBe(DEFAULT_THEME)
    expect(normalizeThemePreference(123)).toBe(DEFAULT_THEME)
    expect(normalizeThemePreference({})).toBe(DEFAULT_THEME)
  })
})

describe("resolveTheme", () => {
  it("defaults to following the system preference", () => {
    expect(DEFAULT_THEME).toBe("system")
    expect(resolveTheme("system", true)).toBe("dark")
    expect(resolveTheme("system", false)).toBe("light")
  })

  it("keeps an explicit choice regardless of the system", () => {
    expect(resolveTheme("dark", false)).toBe("dark")
    expect(resolveTheme("light", true)).toBe("light")
  })
})

describe("cycledTheme", () => {
  it("walks light → dark → system and back to light", () => {
    expect(cycledTheme("light")).toBe("dark")
    expect(cycledTheme("dark")).toBe("system")
    expect(cycledTheme("system")).toBe("light")
  })
})

describe("applyTheme", () => {
  /** Just enough of a document for applyTheme: <html class> plus the meta. */
  function fakeDocument() {
    const classes = new Set<string>()
    const meta = { content: "" }
    const doc = {
      documentElement: {
        classList: {
          toggle: (name: string, force: boolean) => (force ? classes.add(name) : classes.delete(name)),
          contains: (name: string) => classes.has(name),
        },
      },
      querySelector: () => meta,
    }
    return { doc: doc as unknown as Document, meta }
  }

  it("toggles the .dark class the tokens key on", () => {
    const { doc } = fakeDocument()
    applyTheme(doc, "dark")
    expect(doc.documentElement.classList.contains("dark")).toBe(true)
    applyTheme(doc, "light")
    expect(doc.documentElement.classList.contains("dark")).toBe(false)
  })

  it("points the theme-color meta at the applied theme", () => {
    const { doc, meta } = fakeDocument()
    applyTheme(doc, "dark")
    expect(meta.content).toBe(THEME_COLOR.dark)
    applyTheme(doc, "light")
    expect(meta.content).toBe(THEME_COLOR.light)
  })
})
