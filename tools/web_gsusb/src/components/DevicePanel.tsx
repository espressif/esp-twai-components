/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { Activity, X, Gauge, Radio, TriangleAlert } from "lucide-react"
import type { ReactNode } from "react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Separator } from "@/components/ui/separator"
import type { BusStatus } from "@/gsusb/busState"
import { GS_CAN_FEATURE_GET_STATE } from "@/gsusb/protocol"
import { MAX_TRACKED_IDS, type Stats } from "@/hooks/useFrameStore"
import { cn } from "@/lib/utils"

export interface DeviceInfo {
  productName: string
  serialNumber?: string
  swVersion: number
  hwVersion: number
  channels: number
  /** GS_CAN_FEATURE_* mask reported by GET_BT_CONST(_EXT) */
  features: number
  fdCapable: boolean
  fclkCan: number
}

interface DevicePanelProps {
  info: DeviceInfo | null
  running: boolean
  busStatus: BusStatus | null
  stats: Stats
  /** Caller controls responsive visibility; defaults to the wide-screen layout. */
  className?: string
  onClose?: () => void
}

const STATE_NAMES = ["Error active", "Error warning", "Error passive", "Bus-off", "Stopped", "Sleeping"] as const

export function DevicePanel({
  info,
  running,
  busStatus,
  stats,
  className = "hidden w-72 shrink-0 flex-col gap-4 overflow-y-auto border-l bg-card p-4 lg:flex",
  onClose,
}: DevicePanelProps) {
  if (!info) {
    return (
      <aside className={className} data-coachmark="device">
        <PanelTitle onClose={onClose} />
        <p className="text-xs leading-relaxed text-muted-foreground">
          Connect a gs_usb-compatible USB-CAN adapter to see device details and bus state here.
        </p>
        <div className="rounded-lg border border-dashed p-3 text-xs leading-relaxed text-muted-foreground">
          <p className="mb-2 font-medium text-foreground">Supported adapters</p>
          <ul className="space-y-1.5 font-mono text-[11px]">
            <li>
              custom VID/PID <span className="text-muted-foreground">typed next to Connect</span>
            </li>
            <li>
              candleLight <span className="text-muted-foreground">1d50:606f · 1209:2323</span>
            </li>
          </ul>
        </div>
      </aside>
    )
  }

  const stateName = busStatus ? (STATE_NAMES[busStatus.state] ?? `State ${busStatus.state}`) : null

  return (
    <aside className={className} data-coachmark="device">
      <PanelTitle onClose={onClose} />

      <section className="space-y-2.5">
        <SectionTitle>Device</SectionTitle>
        <Row label="Product" value={info.productName} />
        {info.serialNumber && <Row label="Serial" value={info.serialNumber} mono />}
        <Row label="Firmware" value={formatVersion(info.swVersion)} mono />
        <Row label="Hardware" value={`v${info.hwVersion}`} mono />
        <Row label="Channels" value={String(info.channels)} />
        <Row label="CAN clock" value={`${(info.fclkCan / 1e6).toFixed(0)} MHz`} mono />
        <div className="flex items-center gap-2">
          <span className="w-20 shrink-0 text-xs text-muted-foreground">CAN FD</span>
          <Badge variant={info.fdCapable ? "secondary" : "outline"} className="border-border">
            {info.fdCapable ? "Supported" : "Not supported"}
          </Badge>
        </div>
      </section>

      <Separator />

      <section className="space-y-2.5">
        <SectionTitle>Bus state</SectionTitle>
        {!running ? (
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            <Activity className="size-3.5" />
            Channel stopped
          </p>
        ) : busStatus ? (
          <>
            <div className="flex items-center gap-2">
              <span className="w-20 shrink-0 text-xs text-muted-foreground">Controller</span>
              <Badge variant={stateVariant(busStatus.state)}>{stateName}</Badge>
            </div>
            {busStatus.txerr !== undefined && <ErrorBar label="TEC" value={busStatus.txerr} />}
            {busStatus.rxerr !== undefined && <ErrorBar label="REC" value={busStatus.rxerr} />}
          </>
        ) : (
          <p className="text-xs text-muted-foreground">
            {info.features & GS_CAN_FEATURE_GET_STATE ? "Reading…" : "Waiting for bus state events"}
          </p>
        )}
      </section>

      <Separator />

      <section className="space-y-2.5">
        <SectionTitle>Bus statistics</SectionTitle>
        <div className="grid grid-cols-2 gap-2">
          {/* Rate cards read "—" while the channel is stopped: 0.0% and 0 fps
              are measurements, and there is nothing measuring yet. */}
          <StatCard
            icon={<Gauge className="size-3.5" />}
            label="Bus load"
            value={running ? `${stats.busLoad.toFixed(1)}%` : "—"}
            highlight={running && stats.busLoad > 70}
          />
          <StatCard
            icon={<Radio className="size-3.5" />}
            label="Frame rate"
            value={running ? `${stats.frameRate.toFixed(0)} fps` : "—"}
          />
          <StatCard
            icon={<TriangleAlert className="size-3.5" />}
            label="Error rate"
            value={running ? `${stats.errorRate.toFixed(1)}%` : "—"}
            highlight={running && stats.errorRate > 0}
          />
          <StatCard label="Total" value={stats.total.toLocaleString()} />
          <StatCard
            icon={<TriangleAlert className="size-3.5" />}
            label="TX failures"
            value={stats.txFailed.toLocaleString()}
            highlight={stats.txFailed > 0}
            title="Host frames the adapter could not put on the bus (shown as TX✗ in the trace)"
          />
          <StatCard
            icon={<TriangleAlert className="size-3.5" />}
            label="RX overflows"
            value={stats.overflows.toLocaleString()}
            highlight={stats.overflows > 0}
            title="Times the adapter's receive buffer filled before this page could drain it. Frames were lost on the device and cannot be recovered."
          />
        </div>
        {stats.byId.length > 0 && (
          <div>
            <p className="mb-1.5 flex items-center gap-1 text-[11px] text-muted-foreground">
              Top IDs by traffic
              {stats.idsCapped && (
                <span
                  className="cursor-help"
                  title={`More than ${MAX_TRACKED_IDS.toLocaleString()} distinct IDs were seen. Counts are capped so a long capture cannot grow without bound; these are the first ${MAX_TRACKED_IDS.toLocaleString()} IDs, and the RX/TX/ERR totals still count every frame.`}
                >
                  capped
                </span>
              )}
            </p>
            <div className="space-y-1">
              {stats.byId.slice(0, 8).map((it) => {
                const pct = stats.total ? (it.count / stats.total) * 100 : 0
                return (
                  <div key={`${it.isExtended}-${it.id}`} className="flex items-center gap-2">
                    <span className="w-16 shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
                      {it.id}
                      {it.isExtended ? " E" : ""}
                    </span>
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                      <div className="h-full rounded-full bg-foreground/45" style={{ width: `${pct}%` }} />
                    </div>
                    <span className="w-12 shrink-0 text-right font-mono text-[10px] text-muted-foreground tabular-nums">
                      {it.count}
                    </span>
                  </div>
                )
              })}
            </div>
          </div>
        )}
      </section>
    </aside>
  )
}

function StatCard({
  icon,
  label,
  value,
  highlight,
  className,
  title,
}: {
  icon?: ReactNode
  label: string
  value: string
  highlight?: boolean
  className?: string
  title?: string
}) {
  return (
    <div
      className={cn("rounded-lg border p-2", highlight && "border-destructive/40 bg-destructive/5", className)}
      title={title}
    >
      <p className="flex items-center gap-1 text-[10px] text-muted-foreground">
        {icon}
        {label}
      </p>
      <p className={cn("mt-0.5 font-mono text-sm font-semibold tabular-nums", highlight && "text-destructive")}>
        {value}
      </p>
    </div>
  )
}

function formatVersion(v: number): string {
  return `${(v / 10000) | 0}.${((v / 100) | 0) % 100}.${v % 100}`
}

function stateVariant(state: number): "default" | "secondary" | "destructive" | "outline" {
  if (state === 0) return "secondary"
  if (state === 3) return "destructive"
  if (state === 1 || state === 2) return "outline"
  return "secondary"
}

function PanelTitle({ onClose }: { onClose?: () => void }) {
  return (
    <div className="flex items-center gap-2 text-sm font-semibold">
      <Activity className="size-4 text-muted-foreground" />
      Device & Bus
      {onClose && (
        <Button variant="ghost" size="icon-sm" className="ml-auto" onClick={onClose} aria-label="Close device panel">
          <X className="size-4" />
        </Button>
      )}
    </div>
  )
}

function SectionTitle({ children }: { children: ReactNode }) {
  return <p className="text-[11px] font-medium tracking-wider text-muted-foreground uppercase">{children}</p>
}

function Row({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex items-center gap-2">
      <span className="w-20 shrink-0 text-xs text-muted-foreground">{label}</span>
      <span className={cn("min-w-0 truncate text-xs", mono && "font-mono")}>{value}</span>
    </div>
  )
}

function ErrorBar({ label, value }: { label: string; value: number }) {
  const pct = Math.min(100, (value / 256) * 100)
  // Same thresholds as the error states: <96 active (green), 96..127 warning
  // (amber), >=128 passive / bus-off (red).
  const color = value < 96 ? "bg-tx" : value < 128 ? "bg-warning" : "bg-destructive"
  return (
    <div className="flex items-center gap-2">
      <span className="w-20 shrink-0 text-xs text-muted-foreground">{label}</span>
      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
        <div className={cn("h-full rounded-full transition-all", color)} style={{ width: `${pct}%` }} />
      </div>
      <span className="w-8 text-right font-mono text-[10px] text-muted-foreground tabular-nums">{value}</span>
    </div>
  )
}
