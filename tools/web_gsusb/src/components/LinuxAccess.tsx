import { useState } from "react"
import { Check, Copy } from "lucide-react"
import { Button } from "@/components/ui/button"
import { parseUsbId } from "@/gsusb/device"

function usbHex(id: number): string {
  return id.toString(16).padStart(4, "0")
}

const UDEV_RELOAD = "sudo udevadm control --reload-rules && sudo udevadm trigger --subsystem-match=usb"

function udevRule(vendorId: number, productId: number): string {
  return `SUBSYSTEM=="usb", ATTR{idVendor}=="${usbHex(vendorId)}", ATTR{idProduct}=="${usbHex(productId)}", MODE="0660", TAG+="uaccess"`
}

function CopyLine({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      return
    }
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1500)
  }
  return (
    <div className="mt-1.5 flex items-stretch gap-1 rounded bg-muted pr-1">
      <pre className="min-w-0 flex-1 overflow-x-auto px-2 py-1.5 font-mono text-[11px] leading-5 text-foreground">{text}</pre>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="my-0.5 shrink-0"
        onClick={() => void copy()}
        aria-label={copied ? "Copied" : "Copy"}
      >
        {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      </Button>
    </div>
  )
}

/**
 * One place for the Linux first-connect steps, used both by the empty-state
 * disclosure and by the inline hint on connection errors. If either message
 * changes, both entry points stay in sync.
 */
export function LinuxAccess({ customVid, customPid, deviceIds }: {
  customVid: string
  customPid: string
  /**
   * The failing adapter's real ids when the browser could report them.
   * Takes precedence over the text fields, which a preset selection leaves
   * empty or pointing at a different adapter.
   */
  deviceIds?: { vendorId: number; productId: number }
}) {
  const vendorId = parseUsbId(customVid)
  const productId = parseUsbId(customPid)
  const pair = deviceIds ?? (vendorId !== undefined && productId !== undefined ? { vendorId, productId } : undefined)
  return (
    <>
      <p>On Linux, <code className="font-mono">open()</code> fails with <span className="text-foreground">Access denied</span> until the logged-in user can read and write the USB device node. Type the menuconfig VID and PID next to Connect. The udev rule uses those values. Save it, reload udev, and replug:</p>
      {pair ? <CopyLine text={udevRule(pair.vendorId, pair.productId)} /> : <p className="mt-1.5 font-mono text-[11px] text-muted-foreground">Enter a VID and PID to fill the udev rule.</p>}
      <CopyLine text={UDEV_RELOAD} />
      <p className="mt-2">candleLight IDs <code className="font-mono">1d50:606f</code> and <code className="font-mono">1209:2323</code> are claimed by the kernel <code className="font-mono">gs_usb</code> driver, so <code className="font-mono">claimInterface()</code> fails with <span className="text-foreground">Unable to claim interface</span> until you run <code className="font-mono">sudo rmmod gs_usb</code>. A custom pair is left free unless it is one of those two.</p>
    </>
  )
}
