/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Theme preference, resolved to the single `.dark` class the CSS tokens key
 * on. The default is "system" (follow the OS); the header button cycles
 * light → dark → system. The inline script in index.html applies the same
 * resolution before first paint.
 */
export type Theme = "light" | "dark"
export type ThemePreference = Theme | "system"

export const DEFAULT_THEME: ThemePreference = "system"

/**
 * Browser-chrome colour per theme: the resolved --background from index.css.
 * Keep in step with index.css and the bootstrap in index.html.
 */
export const THEME_COLOR: Record<Theme, string> = { light: "#f5f4f2", dark: "#0f0e0c" }

/** Coerce a persisted value to a supported preference, falling back to DEFAULT_THEME. */
export function normalizeThemePreference(value: unknown): ThemePreference {
  if (value === "light" || value === "dark" || value === "system") return value
  return DEFAULT_THEME
}

/** The theme actually applied: an explicit pick wins, "system" reads the OS. */
export function resolveTheme(preference: ThemePreference, systemPrefersDark: boolean): Theme {
  if (preference === "system") return systemPrefersDark ? "dark" : "light"
  return preference
}

/** The next stop on the header button's cycle: light → dark → system → light. */
export function cycledTheme(preference: ThemePreference): ThemePreference {
  if (preference === "light") return "dark"
  if (preference === "dark") return "system"
  return "light"
}

/** Apply the theme: the class for the tokens, the meta for the address bar. */
export function applyTheme(doc: Document, theme: Theme): void {
  doc.documentElement.classList.toggle("dark", theme === "dark")
  const meta = doc.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  if (meta) meta.content = THEME_COLOR[theme]
}
