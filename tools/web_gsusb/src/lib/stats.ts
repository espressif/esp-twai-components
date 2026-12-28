/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Stats } from "@/hooks/useFrameStore"

/** Compare two published stats snapshots field by field. */
export function sameStats(a: Stats, b: Stats): boolean {
  return (
    a.rx === b.rx &&
    a.tx === b.tx &&
    a.txFailed === b.txFailed &&
    a.errors === b.errors &&
    a.overflows === b.overflows &&
    a.total === b.total &&
    a.dropped === b.dropped &&
    a.frameRate === b.frameRate &&
    a.busLoad === b.busLoad &&
    a.errorRate === b.errorRate &&
    a.byId === b.byId &&
    a.idsCapped === b.idsCapped &&
    a.anchorWallTime === b.anchorWallTime &&
    a.anchorHwTimestampUs === b.anchorHwTimestampUs
  )
}
