import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

export function formatTimestamp(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number, w = 2) => n.toString().padStart(w, "0")
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
}

export function formatBitrate(bps: number): string {
  return bps >= 1_000_000 ? `${bps / 1_000_000} Mbit/s` : `${bps / 1000} kbit/s`
}

export function download(filename: string, content: BlobPart, mime = "text/plain;charset=utf-8") {
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = filename
  a.click()
  // Revoke on the next tick so the browser has time to start the download.
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

/** Relative time since the first frame, `s.ffffff` (6 fractional digits). */
export function formatRelative(ms: number): string {
  // Split sign before flooring: Math.floor()/`%` on negatives would render
  // -1.5 s as "-2.-500000" (floor toward -inf plus sign kept by remainder).
  const neg = ms < 0
  const totalUs = Math.round(Math.abs(ms) * 1000)
  const s = Math.floor(totalUs / 1_000_000)
  const us = totalUs % 1_000_000
  return `${neg ? "-" : ""}${s}.${us.toString().padStart(6, "0")}`
}
