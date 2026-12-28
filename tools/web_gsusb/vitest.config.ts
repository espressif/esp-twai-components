/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */
import { fileURLToPath, URL } from "node:url"

import { defineConfig } from "vitest/config"

// The protocol layer is framework-free and DOM-free, so the suite needs no
// jsdom and no setup file: everything under src/gsusb and src/lib is exercised
// as plain functions.
export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    coverage: {
      provider: "v8",
      // Per-glob floors on the modules a regression would hurt most, rather
      // than one global number diluted by React components and DOM helpers.
      // The read pipeline and TX echo window in device.ts are where a dropped
      // frame would come from, so they carry a floor too; the pure protocol
      // modules are held to a higher one.
      thresholds: {
        "src/gsusb/bittiming.ts": { statements: 100, branches: 100, functions: 100, lines: 100 },
        "src/gsusb/framing.ts": { statements: 100, branches: 90, functions: 100, lines: 100 },
        "src/gsusb/busState.ts": { statements: 100, branches: 100, functions: 100, lines: 100 },
        "src/gsusb/protocol.ts": { statements: 100, branches: 100, functions: 100, lines: 100 },
        "src/gsusb/parse.ts": { statements: 85, branches: 80, functions: 100, lines: 90 },
        "src/gsusb/dbc.ts": { statements: 90, branches: 80, functions: 100, lines: 90 },
        "src/gsusb/export.ts": { statements: 95, branches: 80, functions: 100, lines: 100 },
        "src/gsusb/device.ts": { statements: 70, branches: 55, functions: 60, lines: 75 },
        "src/lib/filter.ts": { statements: 100, branches: 95, functions: 100, lines: 100 },
        "src/lib/platform.ts": { statements: 85, branches: 85, functions: 75, lines: 85 },
        "src/lib/sendHistory.ts": { statements: 100, branches: 100, functions: 100, lines: 100 },
        "src/lib/busLoad.ts": { statements: 100, branches: 100, functions: 100, lines: 100 },
      },
    },
  },
})
