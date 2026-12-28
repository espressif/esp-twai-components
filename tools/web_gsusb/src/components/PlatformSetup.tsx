/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { Check, ChevronRight, Copy, ExternalLink } from "lucide-react"
import { useEffect, useRef, useState, type ReactNode } from "react"

import { Button } from "@/components/ui/button"
import { parseUsbId } from "@/gsusb/device"
import { setupKind, setupStartsExpanded, setupTitle, type OperatingSystem } from "@/lib/platform"

function usbHex(id: number): string {
  return id.toString(16).padStart(4, "0")
}

const UDEV_RELOAD = "sudo udevadm control --reload-rules && sudo udevadm trigger --subsystem-match=usb"

/** Unloading the in-tree driver frees the candleLight IDs for WebUSB. */
const RMMOD_GS_USB = "sudo rmmod gs_usb"

/** The Zadig release page — used for the WinUSB binding Windows needs. */
const ZADIG_URL = "https://zadig.akeo.ie/"

function udevRule(vendorId: number, productId: number): string {
  return `SUBSYSTEM=="usb", ATTR{idVendor}=="${usbHex(vendorId)}", ATTR{idProduct}=="${usbHex(productId)}", MODE="0660", TAG+="uaccess"`
}

/**
 * A copyable command. Long lines wrap instead of scrolling sideways: a udev
 * rule that has to be dragged to be read is one the user copies half of.
 */
function CopyLine({ text, label }: { text: string; label?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle")
  const timer = useRef<number | undefined>(undefined)

  useEffect(() => () => window.clearTimeout(timer.current), [])

  const copy = async () => {
    window.clearTimeout(timer.current)
    try {
      await navigator.clipboard.writeText(text)
      setState("copied")
    } catch {
      // No Clipboard API (an insecure origin, or a denied permission): say so
      // instead of pretending the click did anything.
      setState("failed")
    }
    timer.current = window.setTimeout(() => setState("idle"), 1500)
  }

  return (
    <div className="mt-1.5 flex items-start gap-1 rounded bg-muted pr-1">
      <pre className="min-w-0 flex-1 px-2 py-1.5 font-mono text-[11px] leading-5 break-words whitespace-pre-wrap text-foreground">
        {text}
      </pre>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="my-0.5 shrink-0"
        onClick={() => void copy()}
        aria-label={
          label ? `${state === "copied" ? "Copied" : "Copy"}: ${label}` : state === "copied" ? "Copied" : "Copy"
        }
      >
        {state === "copied" ? <Check className="size-3.5 text-tx" /> : <Copy className="size-3.5" />}
      </Button>
      <span role="status" className="sr-only">
        {state === "copied" ? "Copied to clipboard" : state === "failed" ? "Copy failed" : ""}
      </span>
      {state === "failed" && <span className="self-center pr-1 text-[10px] text-destructive">copy failed</span>}
    </div>
  )
}

function Step({ n, children }: { n: number; children: ReactNode }) {
  return (
    <li className="flex gap-2">
      <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full bg-muted font-mono text-[10px] text-muted-foreground">
        {n}
      </span>
      <span className="min-w-0 flex-1">{children}</span>
    </li>
  )
}

function LinuxNotes({ vids }: { vids?: { vendorId: number; productId: number } }) {
  return (
    <>
      <p>
        <code className="font-mono">open()</code> fails with <span className="text-foreground">Access denied</span>{" "}
        until the logged-in user may read and write the USB device node. The rule below uses the VID and PID typed next
        to Connect. Save it, reload udev, then replug the adapter:
      </p>
      {vids ? (
        <CopyLine text={udevRule(vids.vendorId, vids.productId)} label="udev rule" />
      ) : (
        <p className="mt-1.5 font-mono text-[11px] text-muted-foreground">
          Enter a VID and PID above to fill in the udev rule.
        </p>
      )}
      <CopyLine text={UDEV_RELOAD} label="udev reload" />
      <p className="mt-2">
        candleLight IDs <code className="font-mono">1d50:606f</code> and <code className="font-mono">1209:2323</code>{" "}
        are claimed by the kernel <code className="font-mono">gs_usb</code> driver, so{" "}
        <code className="font-mono">claimInterface()</code> fails with{" "}
        <span className="text-foreground">Unable to claim interface</span> until the driver is unloaded:
      </p>
      <CopyLine text={RMMOD_GS_USB} label="unload gs_usb driver" />
      <p className="mt-2">A custom pair is left free unless it is one of those two.</p>
    </>
  )
}

function WindowsNotes({ vids }: { vids?: { vendorId: number; productId: number } }) {
  return (
    <>
      <p>
        Windows has no in-box driver for these adapters: WebUSB needs the{" "}
        <span className="text-foreground">WinUSB</span> driver bound to the device, otherwise the browser shows no
        matching device or the connection fails. Bind it once with Zadig:
      </p>
      <ol className="mt-2 list-none space-y-1.5 pl-0">
        <Step n={1}>
          Download{" "}
          <a
            href={ZADIG_URL}
            target="_blank"
            rel="noreferrer"
            className="mx-1 inline-flex items-center gap-1 text-primary underline underline-offset-2"
          >
            Zadig
            <ExternalLink className="size-3" />
          </a>
          and run it as administrator.
        </Step>
        <Step n={2}>
          In Zadig open <span className="text-foreground">Options → List All Devices</span>, uncheck the device classes
          filter.
        </Step>
        <Step n={3}>
          Pick the adapter in the device list — it is listed as its product name with
          {vids ? (
            <>
              {" "}
              <code className="font-mono">
                {usbHex(vids.vendorId)}:{usbHex(vids.productId)}
              </code>
            </>
          ) : (
            <> the VID and PID typed next to Connect</>
          )}
          .
        </Step>
        <Step n={4}>
          Set the target driver to <span className="text-foreground">WinUSB</span> and press{" "}
          <span className="text-foreground">Replace Driver</span>. Replug the adapter afterwards.
        </Step>
      </ol>
      <p className="mt-2">
        If Zadig fails, close every other CAN tool (or vendor utility) holding the adapter, and make sure you are not
        replacing <code className="font-mono">USB Serial</code> on an ESP32 board that also exposes a serial port.
        Binding WinUSB to the wrong interface only affects that port, so check the VID and PID before replacing
        anything.
      </p>
    </>
  )
}

function MacNotes() {
  return (
    <>
      <p>
        No desktop driver or permission setup is needed on this platform: the adapter is claimed by the browser
        directly.
      </p>
      <p className="mt-2">
        If the adapter does not appear in the picker: make sure the page is open in Chrome or Edge over{" "}
        <code className="font-mono">https</code> or <code className="font-mono">localhost</code>, close other CAN tools
        that may hold the device, and replug it.
      </p>
    </>
  )
}

interface PlatformSetupProps {
  /** Detected OS; the caller passes what `detectOs()` reported. */
  os: OperatingSystem
  customVid: string
  customPid: string
  /**
   * The failing adapter's real ids when the browser could report them.
   * Takes precedence over the text fields, which a preset selection leaves
   * empty or pointing at a different adapter.
   */
  deviceIds?: { vendorId: number; productId: number }
}

/**
 * One place for the per-platform first-connect steps, used both by the
 * empty-state disclosure and by the inline hint on connection errors, so the
 * two cannot drift. Which steps are shown follows the detected operating
 * system: Linux needs a udev rule, Windows the WinUSB driver, macOS nothing.
 */
export function PlatformSetup({ os, customVid, customPid, deviceIds }: PlatformSetupProps) {
  const vendorId = parseUsbId(customVid)
  const productId = parseUsbId(customPid)
  const vids = deviceIds ?? (vendorId !== undefined && productId !== undefined ? { vendorId, productId } : undefined)
  const kind = setupKind(os)

  if (kind === "none") return <MacNotes />
  if (kind === "linux") return <LinuxNotes vids={vids} />
  if (kind === "windows") return <WindowsNotes vids={vids} />
  return (
    <>
      <p className="font-medium text-foreground">
        This browser does not report the operating system. The two platforms that need setup:
      </p>
      <p className="mt-2 font-semibold text-foreground">Windows — install the WinUSB driver</p>
      <div className="mt-1">
        <WindowsNotes vids={vids} />
      </div>
      <p className="mt-3 font-semibold text-foreground">Linux — udev rule and driver</p>
      <div className="mt-1">
        <LinuxNotes vids={vids} />
      </div>
    </>
  )
}

/**
 * Empty-state entry point. On the platforms that need setup the steps stay
 * collapsed — the common case, a browser that just works, then sees an empty
 * capture area instead of a wall of commands — except on Windows, where a
 * missing driver shows no error at all and the notes are the only hint
 * (`setupStartsExpanded`). Where no setup is needed the short note is shown
 * outright: there is nothing to expand.
 */
export function FirstConnectNotes({ os, customVid, customPid }: PlatformSetupProps) {
  if (setupKind(os) === "none") {
    return (
      <div className="rounded-md border bg-card/60 px-4 py-3">
        <p className="font-medium text-foreground">{setupTitle(os)}</p>
        <div className="mt-1.5">
          <PlatformSetup os={os} customVid={customVid} customPid={customPid} />
        </div>
      </div>
    )
  }
  return (
    <details open={setupStartsExpanded(os)} className="group rounded-md border bg-card/60 px-4 py-3">
      <summary className="cursor-pointer font-medium text-foreground select-none marker:content-none">
        <span className="inline-flex items-center gap-1.5">
          <ChevronRight className="size-3.5 transition-transform group-open:rotate-90" />
          {setupTitle(os)}
        </span>
      </summary>
      <div className="mt-3">
        <PlatformSetup os={os} customVid={customVid} customPid={customPid} />
      </div>
    </details>
  )
}
