/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */
import { useState, type ReactNode } from "react"
import { Usb, Play, Square, Settings2, ChevronDown } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Checkbox } from "@/components/ui/checkbox"
import { Switch } from "@/components/ui/switch"
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select"
import { Separator } from "@/components/ui/separator"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import {
  GS_CAN_FEATURE_FD,
  GS_CAN_FEATURE_HW_TIMESTAMP,
  GS_CAN_FEATURE_LISTEN_ONLY,
  GS_CAN_FEATURE_LOOP_BACK,
  GS_CAN_FEATURE_ONE_SHOT,
  GS_CAN_FEATURE_PRESUME_ACK,
  GS_CAN_FEATURE_TRIPLE_SAMPLE,
} from "@/gsusb/protocol"
import { parseUsbId } from "@/gsusb/device"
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
  const locked = !connected || running
  const has = (bit: number) => (features & bit) !== 0
  const fdCapable = has(GS_CAN_FEATURE_FD)

  return (
    <div className="shrink-0 border-b bg-card">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5">
        <div className="flex items-center gap-1">
          <Button variant={connected ? "outline" : "default"} onClick={connected ? () => onDisconnect() : () => onConnect()} disabled={busy}>
            <Usb />
            {connected ? "Disconnect" : "Connect"}
          </Button>
          {!connected && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon-sm" onClick={() => onConnect(true)} disabled={busy}
                  aria-label="Choose a device in the browser picker">
                  <ChevronDown className="size-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Always show the browser device picker — e.g. to switch to another adapter</TooltipContent>
            </Tooltip>
          )}
        </div>
        <UsbIdField label="VID" value={customVid} onChange={(vid) => onCustomIdChange({ vid })} />
        <UsbIdField label="PID" value={customPid} onChange={(pid) => onCustomIdChange({ pid })} />

        <Separator orientation="vertical" className="h-6" />

        {channels > 1 && (
          <div className="flex items-center gap-2">
            <Label className="text-xs text-muted-foreground">Channel</Label>
            <Select
              value={String(config.channel ?? 0)}
              onValueChange={(v) => onConfigChange({ channel: Number(v) })}
              disabled={locked}
            >
              <SelectTrigger className="w-24 font-mono" size="sm">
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

        <div className="flex items-center gap-2">
          <Label className="text-xs text-muted-foreground">Arbitration</Label>
          <Select value={String(config.bitrate)} onValueChange={(v) => onConfigChange({ bitrate: Number(v) })} disabled={locked}>
            <SelectTrigger className="w-36 font-mono" size="sm">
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
          <Label className="text-xs text-muted-foreground">Data phase</Label>
          <Select
            value={String(config.dataBitrate)}
            onValueChange={(v) => onConfigChange({ dataBitrate: Number(v) })}
            disabled={locked || !config.fd}
          >
            <SelectTrigger className="w-36 font-mono" size="sm">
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

        <Tooltip>
          <TooltipTrigger asChild>
            <Label className="gap-2 text-xs text-muted-foreground">
              <Switch
                checked={config.fd && fdCapable}
                onCheckedChange={(v) => onConfigChange({ fd: v })}
                disabled={locked || !fdCapable}
                aria-label="CAN FD"
              />
              CAN FD
            </Label>
          </TooltipTrigger>
          <TooltipContent>{fdCapable ? "Enable CAN FD (dual bit rate)" : "This device does not support CAN FD"}</TooltipContent>
        </Tooltip>

        <div className="ml-auto flex items-center gap-2">
          {dbcManager}
          {connected && (
            <Badge variant="secondary" className="gap-1.5 font-normal">
              <Usb className="size-3" />
              <span className="max-w-40 truncate">{deviceName}</span>
            </Badge>
          )}
          {running ? (
            <Button variant="outline" size="sm" onClick={onStop} disabled={busy}>
              <Square className="size-3.5" />
              Stop
            </Button>
          ) : (
            <Button size="sm" onClick={onStart} disabled={!connected || busy}>
              <Play className="size-3.5" />
              Start
            </Button>
          )}
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant={advanced ? "secondary" : "ghost"} size="sm" onClick={() => setAdvanced((v) => !v)} aria-label="Advanced options" aria-expanded={advanced} className="gap-1 px-2">
                <Settings2 />
                <ChevronDown className={cn("size-3 text-muted-foreground transition-transform", advanced && "rotate-180")} />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Advanced options</TooltipContent>
          </Tooltip>
        </div>
      </div>

      {advanced && (
        <div className="flex flex-wrap items-center gap-x-6 gap-y-3 border-t bg-muted/40 px-4 py-3">
          <AdvancedCheck label="Listen-only" checked={config.listenOnly} supported={has(GS_CAN_FEATURE_LISTEN_ONLY)} disabled={locked} onChange={(v) => onConfigChange({ listenOnly: v })} />
          <AdvancedCheck label="Loopback" hint="Receive this node's own frames. Another node must still ACK." checked={config.loopBack} supported={has(GS_CAN_FEATURE_LOOP_BACK)} disabled={locked} onChange={(v) => onConfigChange({ loopBack: v })} />
          <AdvancedCheck label="Presume ACK" hint="Ignore a missing ACK. Together with Loopback, this is a single-node test." checked={config.presumeAck ?? false} supported={has(GS_CAN_FEATURE_PRESUME_ACK)} disabled={locked} onChange={(v) => onConfigChange({ presumeAck: v })} />
          <AdvancedCheck label="One-shot" checked={config.oneShot} supported={has(GS_CAN_FEATURE_ONE_SHOT)} disabled={locked} onChange={(v) => onConfigChange({ oneShot: v })} />
          <AdvancedCheck label="Triple sampling" checked={config.tripleSample} supported={has(GS_CAN_FEATURE_TRIPLE_SAMPLE)} disabled={locked} onChange={(v) => onConfigChange({ tripleSample: v })} />
          <AdvancedCheck label="HW timestamps" checked={config.hwTimestamp} supported={has(GS_CAN_FEATURE_HW_TIMESTAMP)} disabled={locked} onChange={(v) => onConfigChange({ hwTimestamp: v })} />
          <Separator orientation="vertical" className="h-6" />
          <NumericField label="Custom arb." value={config.bitrate} disabled={locked} onChange={(v) => onConfigChange({ bitrate: v })} />
          <NumericField label="Custom data" value={config.dataBitrate} disabled={locked || !config.fd} onChange={(v) => onConfigChange({ dataBitrate: v })} />
        </div>
      )}
    </div>
  )
}

function UsbIdField({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  const invalid = value.trim() !== "" && parseUsbId(value) === undefined
  return (
    <Label className="gap-1.5 text-xs text-muted-foreground">
      {label}
      <Input
        className={cn("h-8 w-20 font-mono text-xs", invalid && "border-destructive")}
        placeholder="hex"
        spellCheck={false}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-label={`Custom USB ${label}`}
        title="Hex ID from menuconfig. Both boxes must contain a value before this pair is added to the device list. A gray hint is not a value."
      />
    </Label>
  )
}

function AdvancedCheck({
  label,
  hint,
  checked,
  supported,
  disabled,
  onChange,
}: {
  label: string
  hint?: string
  checked: boolean
  supported: boolean
  disabled: boolean
  onChange: (v: boolean) => void
}) {
  return (
    <Label
      className={cn("gap-2 text-xs font-normal", supported ? "cursor-pointer" : "cursor-not-allowed opacity-50")}
      title={supported ? hint : "Not supported by this adapter"}
    >
      <Checkbox checked={checked && supported} disabled={disabled || !supported} onCheckedChange={(v) => onChange(v === true)} />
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
  return (
    <Label className="gap-2 text-xs font-normal text-muted-foreground">
      {label}
      <Input
        type="number"
        min={5000}
        step={1000}
        className="h-8 w-28 font-mono"
        value={value}
        disabled={disabled}
        onChange={(e) => {
          const v = Number(e.target.value)
          if (v > 0) onChange(v)
        }}
      />
    </Label>
  )
}
