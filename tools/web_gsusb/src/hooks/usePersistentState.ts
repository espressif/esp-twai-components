/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useRef, useState } from "react"

import { STORAGE_PREFIX } from "@/lib/storageKeys"

/** Bump when a persisted shape changes incompatibly; stale data is then wiped. */
const SCHEMA_VERSION = "1"
const SCHEMA_KEY = STORAGE_PREFIX + "schema"

/**
 * Version-stamp the storage on first use and drop everything persisted under
 * an older schema: half-migrated shapes (a filter missing `dlcMin`, say)
 * would otherwise silently break their predicates. The very first run has no
 * schema key either, so it must be cleaned too — skipping that case would
 * leave pre-versioning data in place on the upgrade this stamp was added for.
 */
function migrateSchema(): void {
  try {
    if (localStorage.getItem(SCHEMA_KEY) === SCHEMA_VERSION) return
    const stale: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k && k.startsWith(STORAGE_PREFIX) && k !== SCHEMA_KEY) stale.push(k)
    }
    for (const k of stale) localStorage.removeItem(k)
    localStorage.setItem(SCHEMA_KEY, SCHEMA_VERSION)
  } catch {
    /* storage unavailable (private mode) */
  }
}
migrateSchema()

/**
 * Writes waiting to reach localStorage, keyed by storage key so the newest
 * value for a key replaces the queued one. A column resize fires per
 * pointermove and a text box per keystroke; persisting each of those
 * synchronously burns main-thread time (and would report one quota failure per
 * event) for a value that is only interesting once the user stops.
 */
const queued = new Map<string, () => void>()
let flushTimer: number | undefined
/** Idle window before a queued write is persisted. */
const FLUSH_DELAY_MS = 250

function flushWrites(): void {
  if (flushTimer !== undefined) {
    window.clearTimeout(flushTimer)
    flushTimer = undefined
  }
  const writes = [...queued.values()]
  queued.clear()
  for (const write of writes) write()
}

function scheduleFlush(): void {
  if (flushTimer !== undefined) return
  flushTimer = window.setTimeout(flushWrites, FLUSH_DELAY_MS)
}

// A tab can be discarded or killed without another timer tick, so the queue is
// also drained on the way out — the last drag or keystroke must not be lost.
window.addEventListener("pagehide", flushWrites)
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") flushWrites()
})

export function usePersistentState<T>(
  key: string,
  initial: T,
  /** Called when persisting fails (quota exceeded / private mode); the in-memory value still applies. */
  onWriteError?: (key: string) => void,
): [T, (value: T | ((prev: T) => T)) => void] {
  const errRef = useRef(onWriteError)
  errRef.current = onWriteError

  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(STORAGE_PREFIX + key)
      return raw !== null ? (JSON.parse(raw) as T) : initial
    } catch {
      return initial
    }
  })

  /**
   * Latest value, tracked outside React's update queue: writing to localStorage
   * is a side effect and must not sit inside a state updater. An updater can run
   * during render (where a caller's callback may still be in its TDZ), twice
   * (StrictMode), or long after the caller's stack — so persistence is resolved
   * and performed here instead. `set` is the only writer of this state, so the
   * mirror cannot drift.
   */
  const current = useRef(value)

  const set = useCallback(
    (next: T | ((prev: T) => T)) => {
      const resolved = typeof next === "function" ? (next as (p: T) => T)(current.current) : next
      current.current = resolved
      setValue(resolved)
      // Latest value for this key wins; the write itself is coalesced.
      queued.set(key, () => {
        try {
          localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(resolved))
        } catch {
          /* storage full or private mode — keep the session value, tell the caller */
          // Deferred to its own task: the caller may still be mid-update (a DBC
          // load both sets this value and posts its own notice), and the
          // persistence warning is the one that has to survive that.
          window.setTimeout(() => errRef.current?.(key), 0)
        }
      })
      scheduleFlush()
    },
    [key],
  )

  return [value, set]
}
