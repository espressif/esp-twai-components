/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { ChevronDown, ChevronRight, TriangleAlert, X } from "lucide-react"
import { useState } from "react"

import { PlatformSetup } from "@/components/PlatformSetup"
import { Button } from "@/components/ui/button"
import { guideForError } from "@/gsusb/device"
import { errorHint, type OperatingSystem } from "@/lib/platform"

interface ErrorBannerProps {
  error: string
  /** Detected platform, so the hint names the right fix. */
  os: OperatingSystem
  customVid: string
  customPid: string
  /** Real ids of the adapter that failed to connect, when known. */
  deviceIds?: { vendorId: number; productId: number } | null
  onDismiss: () => void
}

/**
 * A connection error with its next step attached. Permission and driver
 * failures hide their fix in the README, so the banner carries a short hint
 * and an expandable, copyable version of the exact steps where the user is
 * looking — for the platform the page detected.
 */
export function ErrorBanner({ error, os, customVid, customPid, deviceIds, onDismiss }: ErrorBannerProps) {
  const [open, setOpen] = useState(false)
  const guidance = guideForError(error)
  const hint = guidance ? errorHint(guidance, os) : null
  const hasSteps = guidance === "access-denied" || guidance === "claim-interface"
  return (
    <div className="flex shrink-0 flex-col border-b bg-destructive/10 text-xs text-destructive">
      <div className="flex items-center gap-2 px-4 py-1.5">
        <TriangleAlert className="size-3.5 shrink-0" />
        <span className="flex-1">
          {error}
          {hint && !hasSteps && <span className="ml-2 opacity-90">{hint}</span>}
        </span>
        {hasSteps && (
          <Button
            variant="ghost"
            size="sm"
            className="h-6 shrink-0 gap-1 text-xs text-destructive hover:text-destructive"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
          >
            {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
            Fix steps
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          className="size-6 shrink-0"
          onClick={onDismiss}
          aria-label="Dismiss error"
        >
          <X className="size-3" />
        </Button>
      </div>
      {hasSteps && open && (
        <div className="border-t border-destructive/20 px-4 py-3 font-sans leading-relaxed">
          <p className="font-medium">{hint}</p>
          <div className="mt-2 text-foreground">
            <PlatformSetup os={os} customVid={customVid} customPid={customPid} deviceIds={deviceIds ?? undefined} />
          </div>
        </div>
      )}
    </div>
  )
}
