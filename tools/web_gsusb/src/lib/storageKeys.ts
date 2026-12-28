/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The localStorage namespace, shared by the persistence hook and the build.
 * Dependency-free on purpose: vite.config.ts imports THEME_STORAGE_KEY and
 * injects it into the inline bootstrap in index.html, so the script reads the
 * exact key usePersistentState writes instead of a hardcoded copy that could
 * drift.
 */
export const STORAGE_PREFIX = "webgsusb."

/** Where usePersistentState("theme", …) keeps the theme preference. */
export const THEME_STORAGE_KEY = STORAGE_PREFIX + "theme"
