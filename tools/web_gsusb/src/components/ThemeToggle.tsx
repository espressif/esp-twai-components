/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { Monitor, Moon, Sun, type LucideIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { cycledTheme, type Theme, type ThemePreference } from "@/lib/theme"

const ICONS: Record<ThemePreference, LucideIcon> = { light: Sun, dark: Moon, system: Monitor }

/** The header's theme selector: the icon shows the stored preference, a click cycles it. */
export function ThemeToggle({
  preference,
  applied,
  onChange,
}: {
  preference: ThemePreference
  applied: Theme
  onChange: (preference: ThemePreference) => void
}) {
  const Icon = ICONS[preference]
  const next = cycledTheme(preference)
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon-sm" onClick={() => onChange(next)} aria-label="Cycle theme">
          <Icon className="size-5" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>
        Theme: {preference}
        {preference === "system" ? ` (${applied})` : ""} — click for {next}
      </TooltipContent>
    </Tooltip>
  )
}
