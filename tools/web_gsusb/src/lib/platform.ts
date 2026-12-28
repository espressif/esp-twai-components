/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Platform detection and the first-connect guidance that depends on it.
 *
 * The page can only tell the user what to install if it knows which machine it
 * is running on: Linux needs a udev rule, Windows needs the WinUSB driver bound
 * with Zadig, macOS needs nothing. WebUSB only exists in Chromium, so
 * `navigator.userAgentData.platform` (the recommended replacement for the
 * deprecated `navigator.platform`) is available in practice; `platform` and the
 * user-agent string are the fallback for browsers that do not implement it.
 *
 * Detection is driven by a plain hints object, so every branch is testable
 * without a browser.
 */
import type { ErrorGuidance } from "@/gsusb/device"

export type OperatingSystem = "linux" | "windows" | "macos" | "chromeos" | "android" | "other"

/** Where the detection gets its data from, so it can be faked in tests. */
export interface PlatformHints {
  /** `navigator.userAgentData.platform`: "Windows", "macOS", "Linux", "Chrome OS", "Android" */
  userAgentDataPlatform?: string
  /** `navigator.platform`: "Win32", "MacIntel", "Linux x86_64", … */
  platform?: string
  /** `navigator.userAgent` */
  userAgent?: string
}

function readNavigator(): PlatformHints {
  if (typeof navigator === "undefined") return {}
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } }
  return {
    userAgentDataPlatform: nav.userAgentData?.platform,
    platform: nav.platform,
    userAgent: nav.userAgent,
  }
}

/** Exact values `userAgentData.platform` is specified to report. */
const DECLARED: Readonly<Record<string, OperatingSystem>> = {
  windows: "windows",
  macos: "macos",
  linux: "linux",
  "chrome os": "chromeos",
  chromeos: "chromeos",
  android: "android",
}

/**
 * Fallback patterns for `platform` / the user-agent. CrOS and Android agents
 * both spell out "Linux", and macOS agents contain "Mac OS X", so the order
 * here is part of the contract.
 */
const PATTERNS: ReadonlyArray<readonly [OperatingSystem, RegExp]> = [
  ["chromeos", /cros/i],
  ["android", /android/i],
  ["windows", /windows|win32|win64/i],
  ["macos", /macintosh|mac os x|macintel|macppc/i],
  ["linux", /linux|x11/i],
]

export function detectOs(hints: PlatformHints = readNavigator()): OperatingSystem {
  const declared = DECLARED[(hints.userAgentDataPlatform ?? "").trim().toLowerCase()]
  if (declared) return declared
  // Both fallbacks are read together: `platform` is the more direct signal but
  // it says "Linux x86_64" on a Chromebook and an Android tablet, so the more
  // specific tags from the user agent have to win. The order in PATTERNS
  // (CrOS → Android → Windows → macOS → Linux) is what makes that work.
  const text = [hints.platform, hints.userAgent].filter(Boolean).join(" ")
  if (!text) return "other"
  for (const [os, pattern] of PATTERNS) {
    if (pattern.test(text)) return os
  }
  return "other"
}

/**
 * Which first-connect instructions make sense here. `both` is the honest
 * answer for an OS we could not identify: Linux and Windows steps are the only
 * actionable ones, and guessing wrong would send the user to a fix that cannot
 * apply.
 */
export type SetupKind = "linux" | "windows" | "none" | "both"

export function setupKind(os: OperatingSystem): SetupKind {
  switch (os) {
    case "linux":
      return "linux"
    case "windows":
      return "windows"
    case "macos":
    case "chromeos":
    case "android":
      return "none"
    default:
      return "both"
  }
}

/** Label of the empty-state disclosure, naming the platform that was detected. */
export function setupTitle(os: OperatingSystem): string {
  switch (setupKind(os)) {
    case "linux":
      return "Adapter not showing up? Linux permissions and driver notes"
    case "windows":
      return "Adapter not showing up? Windows driver notes (WinUSB via Zadig)"
    case "none":
      return "Adapter not showing up? No driver or permission setup is needed here"
    default:
      return "Adapter not showing up? Driver and permission notes for Windows and Linux"
  }
}

/**
 * Whether the notes should be shown open rather than behind a disclosure. On
 * Windows a missing WinUSB binding produces no error at all — the adapter just
 * never appears in the picker — so nothing else on the page would tell the user
 * what to do; the other platforms fail with a message that reaches the error
 * banner, or need nothing at all.
 */
export function setupStartsExpanded(os: OperatingSystem): boolean {
  return setupKind(os) === "windows"
}

/**
 * Short inline hint for a classified connection error, per platform. The
 * detailed, copyable steps live in <PlatformSetup />; this is the one line
 * shown next to the error itself.
 */
export function errorHint(kind: Exclude<ErrorGuidance, null>, os: OperatingSystem): string {
  if (kind === "webusb") return "WebUSB needs a Chromium-based browser (Chrome, Edge) over https or localhost."
  return ERROR_HINTS[kind][setupKind(os)]
}

const ERROR_HINTS: Record<"access-denied" | "claim-interface", Record<SetupKind, string>> = {
  "access-denied": {
    linux: "Linux needs a uaccess udev rule for this adapter — see the steps below.",
    windows: "Windows needs the WinUSB driver for this adapter — install it with Zadig, see the steps below.",
    none: "No driver is needed on this system, so another program is probably holding the adapter. See the notes below.",
    both: "Grant device access: a udev rule on Linux, the WinUSB driver on Windows. See the steps below.",
  },
  "claim-interface": {
    linux: "The kernel gs_usb driver may hold this interface — try sudo rmmod gs_usb. See the steps below.",
    windows:
      "Another program or driver holds this interface — close other CAN tools and bind WinUSB with Zadig. See the steps below.",
    none: "Another program is already using the adapter — close it, replug the device. See the notes below.",
    both: "Something else holds the interface: gs_usb on Linux, another app or driver on Windows. See the steps below.",
  },
}
