/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from "vitest"

import { detectOs, errorHint, setupKind, setupStartsExpanded, setupTitle, type OperatingSystem } from "./platform"

describe("detectOs", () => {
  it("uses the declared platform from userAgentData when available", () => {
    expect(detectOs({ userAgentDataPlatform: "Windows", platform: "MacIntel" })).toBe("windows")
    expect(detectOs({ userAgentDataPlatform: "macOS", platform: "Win32" })).toBe("macos")
    expect(detectOs({ userAgentDataPlatform: "Linux" })).toBe("linux")
    expect(detectOs({ userAgentDataPlatform: "Chrome OS" })).toBe("chromeos")
    expect(detectOs({ userAgentDataPlatform: "Android" })).toBe("android")
  })

  it("is case-insensitive about the declared platform", () => {
    expect(detectOs({ userAgentDataPlatform: " WINDOWS " })).toBe("windows")
    expect(detectOs({ userAgentDataPlatform: "macos" })).toBe("macos")
  })

  it("falls back to navigator.platform", () => {
    expect(detectOs({ platform: "Win32" })).toBe("windows")
    expect(detectOs({ platform: "MacIntel" })).toBe("macos")
    expect(detectOs({ platform: "Linux x86_64" })).toBe("linux")
  })

  it("falls back to the user agent as a last resort", () => {
    expect(detectOs({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" })).toBe("windows")
    expect(detectOs({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" })).toBe("macos")
    expect(detectOs({ userAgent: "Mozilla/5.0 (X11; Linux x86_64)" })).toBe("linux")
  })

  it("does not mistake ChromeOS or Android for Linux, though their agents say Linux", () => {
    const cros = "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36"
    const android = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36"
    expect(detectOs({ userAgent: cros })).toBe("chromeos")
    expect(detectOs({ userAgent: android })).toBe("android")
    // navigator.platform is the literal "Linux x86_64" on both, so the agent
    // has to settle it — ChromeOS is decided by the CrOS tag.
    expect(detectOs({ platform: "Linux x86_64", userAgent: cros })).toBe("chromeos")
  })

  it("answers other when nothing identifies the platform", () => {
    expect(detectOs({})).toBe("other")
    expect(detectOs({ platform: "SunOS", userAgent: "SomeBot/1.0" })).toBe("other")
  })
})

describe("detectOs reading the live navigator", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("prefers navigator.userAgentData.platform, like a real Chromium", () => {
    vi.stubGlobal("navigator", { userAgentData: { platform: "Windows" }, platform: "Win32", userAgent: "Chrome" })
    expect(detectOs()).toBe("windows")
  })

  it("reads navigator.platform and userAgent when userAgentData is missing", () => {
    vi.stubGlobal("navigator", { platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh)" })
    expect(detectOs()).toBe("macos")
  })
})

describe("setup guidance per platform", () => {
  it("maps each OS to the setup it needs", () => {
    expect(setupKind("linux")).toBe("linux")
    expect(setupKind("windows")).toBe("windows")
    expect(setupKind("macos")).toBe("none")
    expect(setupKind("chromeos")).toBe("none")
    expect(setupKind("other")).toBe("both")
    expect(setupKind("android")).toBe("none")
  })

  it("names the detected platform in the disclosure title", () => {
    expect(setupTitle("linux")).toMatch(/Linux/)
    expect(setupTitle("windows")).toMatch(/Windows/)
    expect(setupTitle("windows")).toMatch(/Zadig/)
    expect(setupTitle("macos")).toMatch(/No driver or permission setup/)
    expect(setupTitle("android")).toMatch(/No driver or permission setup/)
    expect(setupTitle("other")).toMatch(/Windows and Linux/)
  })

  it("shows the Windows notes open, since a missing driver produces no error", () => {
    expect(setupStartsExpanded("windows")).toBe(true)
    expect(setupStartsExpanded("linux")).toBe(false)
    expect(setupStartsExpanded("macos")).toBe(false)
    expect(setupStartsExpanded("android")).toBe(false)
    expect(setupStartsExpanded("other")).toBe(false)
  })

  it("mentions WinUSB/Zadig on Windows and udev on Linux, and never on macOS", () => {
    expect(errorHint("access-denied", "windows")).toMatch(/WinUSB/)
    expect(errorHint("access-denied", "windows")).toMatch(/Zadig/)
    expect(errorHint("claim-interface", "windows")).toMatch(/Zadig/)
    expect(errorHint("access-denied", "linux")).toMatch(/udev/)
    expect(errorHint("claim-interface", "linux")).toMatch(/rmmod gs_usb/)
    for (const kind of ["access-denied", "claim-interface"] as const) {
      const mac = errorHint(kind, "macos")
      expect(mac).not.toMatch(/udev|WinUSB|Zadig|rmmod/)
      const android = errorHint(kind, "android")
      expect(android).not.toMatch(/udev|WinUSB|Zadig|rmmod/)
    }
  })

  it("covers both setups when the platform is unknown", () => {
    const hint = errorHint("access-denied", "other")
    expect(hint).toMatch(/udev/)
    expect(hint).toMatch(/WinUSB/)
  })

  it("keeps the browser hint platform-independent", () => {
    const oses: OperatingSystem[] = ["linux", "windows", "macos", "other"]
    for (const os of oses) expect(errorHint("webusb", os)).toBe(errorHint("webusb", "linux"))
    expect(errorHint("webusb", "linux")).toMatch(/Chrome/)
  })
})
