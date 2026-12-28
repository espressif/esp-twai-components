/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { SlidersHorizontal, ChevronDown, Crosshair, RotateCcw, X, Search } from "lucide-react"
import { useState } from "react"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select"
import { Separator } from "@/components/ui/separator"
import { Switch } from "@/components/ui/switch"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { TriggerState } from "@/hooks/useFrameStore"
import type { CaptureFilter, TriggerConfig, Direction } from "@/lib/filter"
import { DEFAULT_FILTER, isFilterActive } from "@/lib/filter"
import { cn } from "@/lib/utils"

interface FilterBarProps {
  filter: CaptureFilter
  onFilterChange: (f: CaptureFilter) => void
  trigger: TriggerConfig
  onTriggerChange: (t: TriggerConfig) => void
  triggerState: TriggerState
  onArmTrigger: () => void
  matched: number
  total: number
}

const DIR_OPTIONS: Array<{ value: Direction; label: string }> = [
  { value: "all", label: "Both" },
  { value: "rx", label: "RX only" },
  { value: "tx", label: "TX only" },
]

const MODE_OPTIONS: Array<{ value: TriggerConfig["mode"]; label: string }> = [
  { value: "match", label: "On first hit" },
  { value: "count", label: "After N hits" },
]

/** The trigger button shows the label of the current value, never the raw
 *  internal token ("all", "match") the Select is keyed on. */
function labelOf<T extends string>(options: ReadonlyArray<{ value: T; label: string }>, value: T): string {
  return options.find((o) => o.value === value)?.label ?? value
}

export function FilterBar({
  filter,
  onFilterChange,
  trigger,
  onTriggerChange,
  triggerState,
  onArmTrigger,
  matched,
  total,
}: FilterBarProps) {
  const [open, setOpen] = useState(false)
  const patchFilter = (p: Partial<CaptureFilter>) => onFilterChange({ ...filter, ...p })
  const patchTrigger = (p: Partial<TriggerConfig>) => onTriggerChange({ ...trigger, ...p })
  const active = isFilterActive(filter)

  return (
    <div className="shrink-0 border-b bg-card" data-coachmark="filter">
      <div className="flex flex-wrap items-center gap-2 px-4 py-2">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            className={cn("h-8 w-72 pl-8 font-mono text-xs", filter.text && "border-foreground/40 pr-7")}
            placeholder="Filter ID / data / type / DBC name…"
            value={filter.text}
            onChange={(e) => patchFilter({ text: e.target.value })}
            onKeyDown={(e) => {
              // Esc is the standard way out of a search box, and the × is a
              // small target. Only clears the text, not the advanced fields.
              if (e.key === "Escape" && filter.text) {
                e.preventDefault()
                patchFilter({ text: "" })
              }
            }}
            aria-label="Quick filter"
          />
          {filter.text && (
            <button
              type="button"
              onClick={() => patchFilter({ text: "" })}
              aria-label="Clear quick filter"
              className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <X className="size-3" />
            </button>
          )}
        </div>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant={open ? "secondary" : "outline"}
              size="sm"
              onClick={() => setOpen((v) => !v)}
              aria-label="Advanced filter & trigger"
              aria-expanded={open}
              className="h-8 gap-1.5 px-2.5 text-xs"
            >
              <SlidersHorizontal />
              <ChevronDown className={cn("size-3 text-muted-foreground transition-transform", open && "rotate-180")} />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Advanced filter, trigger capture</TooltipContent>
        </Tooltip>
        {active && (
          <Button
            variant="ghost"
            size="sm"
            className="h-8 gap-1 text-xs"
            onClick={() => onFilterChange(DEFAULT_FILTER)}
          >
            <X className="size-3" /> Clear filter
          </Button>
        )}
        {trigger.enabled && <TriggerBadge state={triggerState} onArm={onArmTrigger} />}
        <span className="ml-auto rounded-md bg-muted px-2 py-1 font-mono text-[11px] text-muted-foreground tabular-nums">
          {active
            ? `${matched.toLocaleString()} / ${total.toLocaleString()} frames`
            : `${total.toLocaleString()} frames`}
        </span>
      </div>

      {open && (
        <div className="space-y-3 border-t bg-muted/50 px-4 py-3.5">
          {/* Display filter */}
          <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
            <span className="w-full text-[11px] font-medium tracking-wider text-muted-foreground uppercase">
              Display filter
            </span>
            <HexField
              id="filter-id-min"
              label="ID min"
              value={filter.idMin}
              onChange={(v) => patchFilter({ idMin: v })}
              placeholder="000"
            />
            <HexField
              id="filter-id-max"
              label="ID max"
              value={filter.idMax}
              onChange={(v) => patchFilter({ idMax: v })}
              placeholder="7FF"
            />
            <HexField
              id="filter-id-mask"
              label="ID mask"
              value={filter.idMask}
              onChange={(v) => patchFilter({ idMask: v })}
              placeholder="7F0"
            />
            <HexField
              id="filter-id-value"
              label="Mask value"
              value={filter.idValue}
              onChange={(v) => patchFilter({ idValue: v })}
              placeholder="120"
            />
            <div className="flex flex-col gap-1">
              <Label htmlFor="filter-direction" className="text-[11px] font-medium text-muted-foreground">
                Direction
              </Label>
              <Select value={filter.direction} onValueChange={(v) => patchFilter({ direction: v as Direction })}>
                <SelectTrigger id="filter-direction" className="h-8 w-28 text-xs" size="sm">
                  <span className="truncate">{labelOf(DIR_OPTIONS, filter.direction)}</span>
                </SelectTrigger>
                <SelectContent>
                  {DIR_OPTIONS.map((o) => (
                    <SelectItem key={o.value} value={o.value}>
                      {o.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1">
              <Label className="text-[11px] font-medium text-muted-foreground">DLC</Label>
              <div className="flex items-center gap-1">
                <Input
                  type="number"
                  min={0}
                  max={15}
                  aria-label="DLC min"
                  className="h-8 w-14 font-mono text-xs"
                  value={filter.dlcMin}
                  onChange={(e) => patchFilter({ dlcMin: clampDlc(e.target.value) })}
                />
                <span className="text-xs text-muted-foreground">–</span>
                <Input
                  type="number"
                  min={0}
                  max={15}
                  aria-label="DLC max"
                  className="h-8 w-14 font-mono text-xs"
                  value={filter.dlcMax}
                  onChange={(e) => patchFilter({ dlcMax: clampDlc(e.target.value) })}
                />
              </div>
            </div>
            <Label htmlFor="filter-exclude" className="h-8 cursor-pointer gap-2 text-xs font-normal">
              <Checkbox
                id="filter-exclude"
                checked={filter.exclude}
                onCheckedChange={(v) => patchFilter({ exclude: v === true })}
              />
              Exclude matches
            </Label>
          </div>

          <Separator />

          {/* Trigger capture */}
          <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
            <span className="flex w-full items-center gap-2 text-[11px] font-medium tracking-wider text-muted-foreground uppercase">
              <Crosshair className="size-3.5" /> Trigger capture
              <Label
                htmlFor="trigger-armed"
                className="ml-auto cursor-pointer gap-2 text-xs font-normal tracking-normal normal-case"
              >
                <Switch
                  id="trigger-armed"
                  checked={trigger.enabled}
                  onCheckedChange={(v) => patchTrigger({ enabled: v })}
                  aria-label="Enable trigger"
                />
                Armed
              </Label>
            </span>
            <div className="flex flex-col gap-1">
              <Label htmlFor="trigger-mode" className="text-[11px] font-medium text-muted-foreground">
                Mode
              </Label>
              <Select
                value={trigger.mode}
                onValueChange={(v) => patchTrigger({ mode: v as TriggerConfig["mode"] })}
                disabled={!trigger.enabled}
              >
                <SelectTrigger id="trigger-mode" className="h-8 w-32 text-xs" size="sm">
                  <span className="truncate">{labelOf(MODE_OPTIONS, trigger.mode)}</span>
                </SelectTrigger>
                <SelectContent>
                  {MODE_OPTIONS.map((o) => (
                    <SelectItem key={o.value} value={o.value}>
                      {o.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <HexField
              id="trigger-id"
              label="Trigger ID"
              value={trigger.idHex}
              disabled={!trigger.enabled}
              onChange={(v) => patchTrigger({ idHex: v })}
              placeholder="any"
            />
            <HexField
              id="trigger-data"
              label="Data prefix"
              value={trigger.dataHex}
              disabled={!trigger.enabled}
              onChange={(v) => patchTrigger({ dataHex: v })}
              placeholder="any"
              wide
            />
            <div className="flex flex-col gap-1">
              <Label htmlFor="trigger-direction" className="text-[11px] font-medium text-muted-foreground">
                Direction
              </Label>
              <Select
                value={trigger.direction}
                onValueChange={(v) => patchTrigger({ direction: v as Direction })}
                disabled={!trigger.enabled}
              >
                <SelectTrigger id="trigger-direction" className="h-8 w-28 text-xs" size="sm">
                  <span className="truncate">{labelOf(DIR_OPTIONS, trigger.direction)}</span>
                </SelectTrigger>
                <SelectContent>
                  {DIR_OPTIONS.map((o) => (
                    <SelectItem key={o.value} value={o.value}>
                      {o.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {trigger.mode === "count" && (
              <NumField
                id="trigger-hits"
                label="Hits"
                value={trigger.count}
                min={1}
                max={100000}
                onChange={(v) => patchTrigger({ count: v })}
              />
            )}
            <NumField
              id="trigger-pre"
              label="Pre-trigger frames"
              value={trigger.preTrigger}
              min={0}
              max={1000}
              onChange={(v) => patchTrigger({ preTrigger: v })}
            />
          </div>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            When armed, frames are buffered in a ring and only recorded once the trigger fires. Statistics still reflect
            the full bus. Disabling the trigger discards the buffered frames and records everything again.
          </p>
        </div>
      )}
    </div>
  )
}

function TriggerBadge({ state, onArm }: { state: TriggerState; onArm: () => void }) {
  const label =
    state.phase === "fired" ? "TRIGGERED" : state.phase === "waiting" ? `ARMED · ${state.buffered} buffered` : "OFF"
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          className={cn(
            "h-8 gap-1.5 font-mono text-[11px]",
            state.phase === "waiting" && "border-warning/50 bg-warning/8 text-warning",
            state.phase === "fired" && "border-destructive/50 bg-destructive/10 text-destructive",
          )}
          onClick={onArm}
        >
          <Crosshair className="size-3" />
          {label}
          {state.phase === "fired" && <RotateCcw className="size-3" />}
        </Button>
      </TooltipTrigger>
      <TooltipContent>
        {state.phase === "fired" ? "Click to re-arm the trigger" : "Trigger is armed; click to reset"}
      </TooltipContent>
    </Tooltip>
  )
}

function clampDlc(v: string): number {
  const n = parseInt(v, 10)
  if (Number.isNaN(n)) return 0
  return Math.max(0, Math.min(15, n))
}

function HexField({
  id,
  label,
  value,
  onChange,
  placeholder,
  disabled,
  wide,
}: {
  id: string
  label: string
  value: string
  onChange: (v: string) => void
  placeholder?: string
  disabled?: boolean
  wide?: boolean
}) {
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id} className="text-[11px] font-medium text-muted-foreground">
        {label}
      </Label>
      <Input
        id={id}
        className={cn("h-8 font-mono text-xs", wide ? "w-32" : "w-20")}
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        title="Hexadecimal, 0x prefix optional — “10” means 0x10 (sixteen), not ten"
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  )
}

function NumField({
  id,
  label,
  value,
  min,
  max,
  onChange,
}: {
  id: string
  label: string
  value: number
  min: number
  max: number
  onChange: (v: number) => void
}) {
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id} className="text-[11px] font-medium text-muted-foreground">
        {label}
      </Label>
      <Input
        id={id}
        type="number"
        min={min}
        max={max}
        className="h-8 w-24 font-mono text-xs"
        value={value}
        onChange={(e) => onChange(Math.max(min, Math.min(max, parseInt(e.target.value, 10) || min)))}
        aria-label={label}
      />
    </div>
  )
}
