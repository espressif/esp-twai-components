/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Composer history: pure list operations, no React. Kept here so the
 * eviction and ordering rules — which a long capture or a multi-frame
 * sequence hits immediately — are covered by unit tests.
 */
export interface SendHistoryEntry {
  text: string
  favorite: boolean
}

/** Entries kept in the list; favorites are never evicted to make room. */
export const MAX_HISTORY = 30

/**
 * Record one or more sent expressions. The last one sent becomes the front
 * entry, an existing entry is moved to the front (keeping its favorite flag)
 * instead of being duplicated, and the result is trimmed to `max`: favorites
 * first, then the most recently used of the rest.
 */
export function recordHistory(
  history: readonly SendHistoryEntry[],
  entries: readonly string[],
  max = MAX_HISTORY,
): SendHistoryEntry[] {
  let next = [...history]
  for (const raw of entries) {
    const text = raw.trim()
    if (!text) continue
    const existing = next.find((h) => h.text === text)
    next = [existing ?? { text, favorite: false }, ...next.filter((h) => h.text !== text)]
  }
  return trimHistory(next, max)
}

/** Cap the list, evicting recent entries before favorites. */
export function trimHistory(history: readonly SendHistoryEntry[], max = MAX_HISTORY): SendHistoryEntry[] {
  const favorites = history.filter((h) => h.favorite).slice(0, max)
  const room = Math.max(0, max - favorites.length)
  const recent = history.filter((h) => !h.favorite).slice(0, room)
  // Keep the displayed order (most recent first) rather than grouping favorites.
  const kept = new Set([...favorites, ...recent])
  return history.filter((h) => kept.has(h))
}

export function toggleFavorite(history: readonly SendHistoryEntry[], text: string): SendHistoryEntry[] {
  return history.map((h) => (h.text === text ? { ...h, favorite: !h.favorite } : h))
}

export function removeEntry(history: readonly SendHistoryEntry[], text: string): SendHistoryEntry[] {
  return history.filter((h) => h.text !== text)
}
