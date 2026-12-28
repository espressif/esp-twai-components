/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { Usb, Play, Square, Settings2, ChevronDown } from "lucide-react"
import { useState, type ReactNode } from "react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select"
import { Separator } from "@/components/ui/separator"
import { Switch } from "@/components/ui/switch"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { parseUsbId } from "@/gsusb/device"
import {
  GS_CAN_FEATURE_FD,
  GS_CAN_FEATURE_HW_TIMESTAMP,
  GS_CAN_FEATURE_LISTEN_ONLY,
  GS_CAN_FEATURE_LOOP_BACK,
  GS_CAN_FEATURE_ONE_SHOT,
  GS_CAN_FEATURE_PRESUME_ACK,
  GS_CAN_FEATURE_TRIPLE_SAMPLE,
} from "@/gsusb/protocol"
import { cn, formatBitrate } from "@/lib/utils"

export const BITRATE_PRESETS = [125000, 250000, 500000, 800000, 1000000]
export const DATA_BITRATE_PRESETS = [500000, 1000000, 2000000, 4000000, 5000000, 8000000]

export interface ChannelConfig {
  /** selected CAN channel on a multi-channel adapter (0-based) */
  channel: number
  bitrate: number
  dataBitrate: number
  fd: boolean
  listenOnly: boolean
  loopBack: boolean
  presumeAck: boolean
  oneShot: boolean
  tripleSample: boolean
  hwTimestamp: boolean
}

interface ToolbarProps {
  connected: boolean
  running: boolean
  deviceName: string
  /** GS_CAN_FEATURE_* mask reported by the connected adapter */
  features: number
  channels: number
  config: ChannelConfig
  onConfigChange: (patch: Partial<ChannelConfig>) => void
  /** menuconfig VID, hex text. Empty until the user types it. */
  customVid: string
  customPid: string
  onCustomIdChange: (patch: { vid?: string; pid?: string }) => void
  /** Connect, reusing a granted device when possible; true forces the picker. */
  onConnect: (forcePicker?: boolean) => void
  onDisconnect: () => void
  onStart: () => void
  onStop: () => void
  busy: boolean
  /** DBC import control, rendered in the toolbar's right cluster */
  dbcManager?: ReactNode
}

export function Toolbar({
  connected,
  running,
  deviceName,
  features,
  channels,
  config,
  onConfigChange,
  customVid,
  customPid,
  onCustomIdChange,
  onConnect,
  onDisconnect,
  onStart,
  onStop,
  busy,
  dbcManager,
}: ToolbarProps) {
  const [advanced, setAdvanced] = useState(false)
  // Capabilities are only known after Connect. Before that the bus settings
  // stay usable, so the channel can be pre-configured; effectiveConfig() masks
  // whatever the adapter turns out not to support when it is connected.
  const locked = running
  const has = (bit: number) => !connected || (features & bit) !== 0
  const fdCapable = has(GS_CAN_FEATURE_FD)
  const fdOn = config.fd && fdCapable
  const unknownCaps = !connected

  return (
    <div className="shrink-0 border-b bg-card">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5">
        <div className="flex items-center gap-1" data-coachmark="connect">
          <Button
            variant={connected ? "outline" : "default"}
            className="h-9"
            onClick={connected ? () => onDisconnect() : () => onConnect()}
            disabled={busy}
          >
            <Usb />
            {connected ? "Disconnect" : "Connect"}
          </Button>
          {!connected && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="outline"
                  size="icon"
                  className="h-9 w-9 px-0"
                  onClick={() => onConnect(true)}
                  disabled={busy}
                  aria-label="Choose a device in the browser picker"
                >
                  <ChevronDown className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Always show the browser device picker — e.g. to switch to another adapter</TooltipContent>
            </Tooltip>
          )}
        </div>

        <UsbIdField
          label="VID"
          value={customVid}
          onChange={(vid) => onCustomIdChange({ vid })}
          disabled={connected || running}
        />
        <UsbIdField
          label="PID"
          value={customPid}
          onChange={(pid) => onCustomIdChange({ pid })}
          disabled={connected || running}
        />

        <Separator orientation="vertical" className="mx-1 h-8" />

        {channels > 1 && (
          <div className="flex items-center gap-2">
            <Label htmlFor="channel-select" className="text-xs text-muted-foreground">
              Channel
            </Label>
            <Select
              value={String(config.channel ?? 0)}
              onValueChange={(v) => onConfigChange({ channel: Number(v) })}
              disabled={locked}
            >
              <SelectTrigger id="channel-select" className="h-8 w-24 font-mono text-xs" size="sm">
                <span className="truncate">CH {config.channel ?? 0}</span>
              </SelectTrigger>
              <SelectContent>
                {Array.from({ length: channels }, (_, i) => (
                  <SelectItem key={i} value={String(i)} className="font-mono">
                    Channel {i}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}

        <div className="flex items-center gap-2" data-coachmark="bitrate">
          <Label htmlFor="arb-bitrate" className="text-xs text-muted-foreground">
            Arbitration
          </Label>
          <Select
            value={String(config.bitrate)}
            onValueChange={(v) => onConfigChange({ bitrate: Number(v) })}
            disabled={running}
          >
            <SelectTrigger id="arb-bitrate" className="h-8 w-32 font-mono text-xs" size="sm">
              <span className="truncate">{formatBitrate(config.bitrate)}</span>
            </SelectTrigger>
            <SelectContent>
              {BITRATE_PRESETS.map((b) => (
                <SelectItem key={b} value={String(b)} className="font-mono">
                  {formatBitrate(b)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="flex items-center gap-2">
          <Label htmlFor="data-bitrate" className="text-xs text-muted-foreground">
            Data phase
          </Label>
          <Select
            value={String(config.dataBitrate)}
            onValueChange={(v) => onConfigChange({ dataBitrate: Number(v) })}
            disabled={running || !fdOn}
          >
            <SelectTrigger id="data-bitrate" className="h-8 w-32 font-mono text-xs" size="sm">
              <span className="truncate">{formatBitrate(config.dataBitrate)}</span>
            </SelectTrigger>
            <SelectContent>
              {DATA_BITRATE_PRESETS.map((b) => (
                <SelectItem key={b} value={String(b)} className="font-mono">
                  {formatBitrate(b)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <Label
          className={cn(
            "gap-2 text-xs",
            fdOn ? "font-medium text-foreground" : "text-muted-foreground",
            running || !fdCapable ? "cursor-not-allowed" : "cursor-pointer",
          )}
          title={fdCapable ? "Enable CAN FD (dual bit rate)" : "This device does not support CAN FD"}
        >
          <Switch
            checked={fdOn}
            onCheckedChange={(v) => onConfigChange({ fd: v })}
            disabled={running || !fdCapable}
            aria-label="CAN FD"
          />
          CAN FD
          {fdOn && (
            <span className="rounded-sm bg-primary px-1 py-0.5 text-[10px] leading-none font-semibold text-primary-foreground">
              ON
            </span>
          )}
        </Label>

        <div className="ml-auto flex items-center gap-2">
          {dbcManager}
          {connected && (
            <Badge variant="secondary" className="h-8 gap-1.5 border border-border px-2.5 font-normal">
              <Usb className="size-3" />
              <span className="max-w-40 truncate">{deviceName}</span>
            </Badge>
          )}
          <div className="flex items-center" data-coachmark="start">
            {running ? (
              <Button variant="outline" className="h-9" onClick={onStop} disabled={busy}>
                <Square className="size-3.5 fill-current" />
                Stop
              </Button>
            ) : (
              <Button variant="default" className="h-9" onClick={onStart} disabled={!connected || busy}>
                <Play className="size-3.5 fill-current" />
                Start
              </Button>
            )}
          </div>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant={advanced ? "secondary" : "outline"}
                size="icon"
                className="h-9 w-9"
                onClick={() => setAdvanced((v) => !v)}
                aria-label="Advanced options"
                aria-expanded={advanced}
              >
                <Settings2 className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Advanced options</TooltipContent>
          </Tooltip>
        </div>
      </div>

      {advanced && (
        <div className="flex flex-wrap items-center gap-x-6 gap-y-3 border-t bg-muted/50 px-4 py-3">
          <p className="w-full text-[11px] text-muted-foreground">
            {unknownCaps
              ? "Adapter capabilities are read when you connect — options your adapter does not support are disabled then, and never sent."
              : "Options this adapter does not support are disabled and never sent."}
          </p>
          <AdvancedCheck
            label="Listen-only"
            unknownCaps={unknownCaps}
            checked={config.listenOnly}
            supported={has(GS_CAN_FEATURE_LISTEN_ONLY)}
            disabled={running}
            onChange={(v) => onConfigChange({ listenOnly: v })}
          />
          <AdvancedCheck
            label="Loopback"
            hint="Receive this node's own frames. Another node must still ACK."
            unknownCaps={unknownCaps}
            checked={config.loopBack}
            supported={has(GS_CAN_FEATURE_LOOP_BACK)}
            disabled={running}
            onChange={(v) => onConfigChange({ loopBack: v })}
          />
          <AdvancedCheck
            label="Presume ACK"
            hint="Ignore a missing ACK. Together with Loopback, this is a single-node test."
            unknownCaps={unknownCaps}
            checked={config.presumeAck ?? false}
            supported={has(GS_CAN_FEATURE_PRESUME_ACK)}
            disabled={running}
            onChange={(v) => onConfigChange({ presumeAck: v })}
          />
          <AdvancedCheck
            label="One-shot"
            unknownCaps={unknownCaps}
            checked={config.oneShot}
            supported={has(GS_CAN_FEATURE_ONE_SHOT)}
            disabled={running}
            onChange={(v) => onConfigChange({ oneShot: v })}
          />
          <AdvancedCheck
            label="Triple sampling"
            unknownCaps={unknownCaps}
            checked={config.tripleSample}
            supported={has(GS_CAN_FEATURE_TRIPLE_SAMPLE)}
            disabled={running}
            onChange={(v) => onConfigChange({ tripleSample: v })}
          />
          <AdvancedCheck
            label="HW timestamps"
            unknownCaps={unknownCaps}
            checked={config.hwTimestamp}
            supported={has(GS_CAN_FEATURE_HW_TIMESTAMP)}
            disabled={running}
            onChange={(v) => onConfigChange({ hwTimestamp: v })}
          />
          <Separator orientation="vertical" className="h-6" />
          <NumericField
            label="Custom arb."
            value={config.bitrate}
            disabled={running}
            onChange={(v) => onConfigChange({ bitrate: v })}
          />
          <NumericField
            label="Custom data"
            value={config.dataBitrate}
            disabled={running || !fdOn}
            onChange={(v) => onConfigChange({ dataBitrate: v })}
          />
        </div>
      )}
    </div>
  )
}

function UsbIdField({
  label,
  value,
  onChange,
  disabled,
}: {
  label: string
  value: string
  onChange: (v: string) => void
  disabled?: boolean
}) {
  const invalid = value.trim() !== "" && parseUsbId(value) === undefined
  const id = `usb-${label.toLowerCase()}`
  return (
    <div className="flex items-center gap-2">
      <Label htmlFor={id} className={cn("text-xs", disabled ? "text-muted-foreground/70" : "text-muted-foreground")}>
        {label}
      </Label>
      <Input
        id={id}
        className={cn("h-8 w-20 font-mono text-xs", invalid && "border-destructive focus-visible:border-destructive")}
        placeholder="hex"
        spellCheck={false}
        value={value}
        disabled={disabled}
        aria-invalid={invalid}
        onChange={(e) => onChange(e.target.value)}
        aria-label={`Custom USB ${label}`}
        // These only filter the browser's device picker, so they are locked
        // while an adapter is open — editing them there would change nothing
        // until the next Connect and reads as a live control.
        title={
          disabled
            ? "Only used by the device picker — disconnect to change it"
            : "Hex ID from menuconfig. Both boxes must contain a value before this pair is added to the device list. A gray hint is not a value."
        }
      />
    </div>
  )
}

function AdvancedCheck({
  label,
  hint,
  checked,
  supported,
  unknownCaps,
  disabled,
  onChange,
}: {
  label: string
  hint?: string
  checked: boolean
  supported: boolean
  /** capabilities are not known yet (no adapter connected) */
  unknownCaps?: boolean
  disabled: boolean
  onChange: (v: boolean) => void
}) {
  const id = `adv-${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`
  return (
    <Label
      htmlFor={id}
      className={cn(
        "gap-2 text-xs font-normal",
        disabled || !supported ? "cursor-not-allowed opacity-50" : "cursor-pointer",
      )}
      title={
        supported
          ? unknownCaps
            ? [hint, "Applied only if the connected adapter supports it."].filter(Boolean).join(" ")
            : hint
          : "Not supported by this adapter"
      }
    >
      <Checkbox
        id={id}
        checked={checked && supported}
        disabled={disabled || !supported}
        onCheckedChange={(v) => onChange(v === true)}
      />
      {label}
    </Label>
  )
}

function NumericField({
  label,
  value,
  disabled,
  onChange,
}: {
  label: string
  value: number
  disabled: boolean
  onChange: (v: number) => void
}) {
  const id = `num-${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id} className="text-[11px] text-muted-foreground">
        {label}
      </Label>
      <Input
        id={id}
        type="number"
        min={5000}
        step={1000}
        className="h-8 w-28 font-mono text-xs"
        value={value}
        disabled={disabled}
        onChange={(e) => {
          const v = Number(e.target.value)
          if (v > 0) onChange(v)
        }}
      />
    </div>
  )
}
