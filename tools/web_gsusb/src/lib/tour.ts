/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Side } from "./coachmark"

/** One stop of the product tour: which element to point at, and what to say. */
export interface TourStep {
  /** stable id, also used as the `data-coachmark` value of the anchor */
  id: string
  title: string
  /** plain text; backtick-delimited spans render as inline code */
  body: string
  /** preferred side of the anchor, flipped when the card does not fit */
  side: Side
}

/**
 * The guided introduction, in the order a bench session actually happens:
 * connect → match the bus → start → look at the traffic → send → watch health.
 *
 * Anchors are `data-coachmark` values, not CSS selectors, so restyling a
 * control cannot silently orphan a step.
 */
export function tourSteps(wide: boolean): TourStep[] {
  const steps: TourStep[] = [
    {
      id: "connect",
      title: "Plug in and connect",
      body:
        "Choose your USB-CAN adapter with Connect — the browser picker only lists devices it can open. " +
        "VID / PID narrow that list to your own board (an ESP32 running `usb_twai_adapter`, say); leave them alone for candleLight adapters.",
      side: "bottom",
    },
    {
      id: "bitrate",
      title: "Match the bus",
      body:
        "Set the arbitration bitrate to the value the rest of the bus runs at. Switch CAN FD on for a dual-rate network; " +
        "the channel is configured when you connect.",
      side: "bottom",
    },
    {
      id: "start",
      title: "Start the channel",
      body:
        "Start opens the channel and traffic begins to appear in the capture list. Stop closes the channel but keeps the adapter connected, " +
        "so bitrate and modes can be changed before the next start.",
      side: "bottom",
    },
    {
      id: "filter",
      title: "Find what matters",
      body:
        "Filter by ID, payload, direction or DBC message name. Arm a trigger to record only what happens around the event you are chasing, " +
        "so a noisy bus does not scroll the interesting frame past you.",
      side: "bottom",
    },
    {
      id: "capture",
      title: "Read the traffic",
      body:
        "A Wireshark-style list: time, direction, type, ID, payload and decoded signals. Click a row for its details, copy the frame or resend it. " +
        "Import a DBC from the toolbar to see message names and physical signal values. `Space` freezes the view, `Ctrl+L` clears it.",
      side: "top",
    },
    {
      id: "composer",
      title: "Send a frame",
      body:
        "Type in `cansend` syntax — `123#DEADBEEF` — and press `Enter`. The line is parsed as you type, so a mistake never reaches the bus. " +
        "Repeat and Interval give you a cyclic send; the clock button keeps your recent and starred frames.",
      side: "top",
    },
    {
      id: "device",
      title: "Watch bus health",
      body:
        "Bus load, frame and error rates, the adapter's error counters and its identity live here. Export the capture to candump, CSV, " +
        "Vector ASC or BLF from the capture bar. Replay this tour any time from the compass in the header.",
      side: "left",
    },
  ]
  // The device panel is a sidebar only on wide screens; on narrow it is a
  // drawer behind the activity button, which is not where the tour is looking.
  return wide ? steps : steps.filter((s) => s.id !== "device")
}

/** `"3 / 7"` progress label; the count is 1-based for the reader. */
export function stepLabel(index: number, total: number): string {
  return `${Math.min(index + 1, total)} / ${total}`
}

export interface TextSpan {
  /** render as inline code */
  code: boolean
  text: string
}

/**
 * Split a step body on backticks so key names and frame syntax can be styled
 * as code without hard-coding markup in the copy. An unterminated backtick is
 * left as literal text rather than swallowing the rest of the sentence.
 */
export function bodySpans(body: string): TextSpan[] {
  const spans: TextSpan[] = []
  const parts = body.split("`")
  for (let i = 0; i < parts.length; i++) {
    const text = parts[i]
    if (!text) continue
    // An odd number of parts ends inside an unclosed backtick: keep its tail
    // as prose so no text disappears.
    const code = i % 2 === 1 && i !== parts.length - 1
    spans.push({ code, text })
  }
  return spans
}
