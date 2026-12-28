/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from "vitest"

import type { Stats } from "@/hooks/useFrameStore"

import { sameStats } from "./stats"

const base: Stats = {
  rx: 10,
  tx: 2,
  txFailed: 0,
  errors: 0,
  overflows: 0,
  total: 12,
  dropped: 0,
  frameRate: 0,
  busLoad: 0,
  errorRate: 0,
  byId: [],
  idsCapped: false,
}

describe("sameStats", () => {
  it("treats an identical snapshot as equal", () => {
    expect(sameStats(base, { ...base })).toBe(true)
  })

  it("detects any counter or anchor change", () => {
    const changes: Partial<Stats>[] = [
      { rx: 11 },
      { tx: 3 },
      { txFailed: 1 },
      { errors: 1 },
      { overflows: 1 },
      { total: 13 },
      { dropped: 1 },
      { frameRate: 5 },
      { busLoad: 12.5 },
      { errorRate: 1 },
      { byId: [{ id: "123", count: 1, isExtended: false }] },
      { idsCapped: true },
      { anchorWallTime: 1000 },
      { anchorHwTimestampUs: 42 },
    ]
    for (const patch of changes) {
      expect(sameStats(base, { ...base, ...patch })).toBe(false)
    }
  })
})
