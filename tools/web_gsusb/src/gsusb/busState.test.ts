/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from "vitest"

import { BUS_OFF, ChannelBusState } from "./busState"
import type { GsFrameEvent } from "./device"
import {
  CAN_ERR_BUSOFF,
  CAN_ERR_CRTL,
  CAN_ERR_CRTL_ACTIVE,
  CAN_ERR_FLAG,
  CAN_ERR_RESTARTED,
  ECHO_ID_RX,
} from "./protocol"

function frame(canId: number, data: number[] = [], opts: Partial<GsFrameEvent> = {}): GsFrameEvent {
  return {
    echoId: ECHO_ID_RX,
    canId,
    dlc: data.length,
    channel: 0,
    flags: 0,
    data: new Uint8Array(data),
    ...opts,
  }
}

const busOff = frame(CAN_ERR_FLAG | CAN_ERR_BUSOFF, [0, 0, 0, 0, 0, 0, 0, 0])
const restarted = frame(CAN_ERR_FLAG | CAN_ERR_RESTARTED, [0, 0, 0, 0, 0, 0, 0, 0])
const errorActive = frame(CAN_ERR_FLAG | CAN_ERR_CRTL, [0, CAN_ERR_CRTL_ACTIVE])

describe("ChannelBusState.observe", () => {
  it("ignores ordinary traffic and TX echoes", () => {
    const s = new ChannelBusState(0, true)
    expect(s.observe(frame(0x123, [1, 2]))).toBe(false)
    expect(s.observe(frame(0x123, [1, 2], { echoId: 7 }))).toBe(false)
    expect(s.status).toBeNull()
  })

  it("ignores an error frame from another channel", () => {
    const s = new ChannelBusState(0, true)
    expect(s.observe({ ...busOff, channel: 1 })).toBe(false)
    expect(s.status).toBeNull()
  })

  it("enters bus-off and aborts pending sends", () => {
    const s = new ChannelBusState(0, true)
    expect(s.sendSignal.aborted).toBe(false)
    expect(s.observe(busOff)).toBe(true)
    expect(s.status?.state).toBe(BUS_OFF)
    expect(s.sendSignal.aborted).toBe(true)
  })

  it("re-arms the send signal once the controller leaves bus-off", () => {
    const s = new ChannelBusState(0, true)
    s.observe(busOff)
    const first = s.sendSignal
    s.applyPoll({ state: 0, rxerr: 0, txerr: 0 }, s.revision)
    expect(s.sendSignal).not.toBe(first)
    expect(s.sendSignal.aborted).toBe(false)
  })

  it("keeps sends aborted while the poll still reports bus-off", () => {
    const s = new ChannelBusState(0, true)
    s.observe(busOff)
    const first = s.sendSignal
    s.applyPoll({ state: BUS_OFF, rxerr: 0, txerr: 0 }, s.revision)
    expect(s.sendSignal).toBe(first)
    expect(s.sendSignal.aborted).toBe(true)
  })

  it("recovers from a bulk event when the device cannot be polled", () => {
    const s = new ChannelBusState(0, false)
    s.observe(busOff)
    expect(s.observe(restarted)).toBe(true)
    expect(s.status?.state).toBe(0)
  })

  it("recovers on an error-active event when the device cannot be polled", () => {
    const s = new ChannelBusState(0, false)
    s.observe(busOff)
    expect(s.observe(errorActive)).toBe(true)
    expect(s.status?.state).toBe(0)
  })

  it("leaves recovery to GET_STATE when the device can be polled", () => {
    // A bulk recovery event may have been queued before a newer EP0 snapshot,
    // so a pollable device must not clear bus-off from the stream alone.
    const s = new ChannelBusState(0, true)
    s.observe(busOff)
    expect(s.observe(restarted)).toBe(false)
    expect(s.status?.state).toBe(BUS_OFF)
  })

  it("does not read data[1] off a short error frame", () => {
    const s = new ChannelBusState(0, false)
    s.observe(busOff)
    expect(() => s.observe(frame(CAN_ERR_FLAG | CAN_ERR_CRTL, []))).not.toThrow()
  })
})

describe("ChannelBusState.applyPoll", () => {
  it("applies a snapshot taken at the current revision", () => {
    const s = new ChannelBusState(0, true)
    expect(s.applyPoll({ state: 1, rxerr: 96, txerr: 0 }, s.revision)).toBe(true)
    expect(s.status).toEqual({ state: 1, rxerr: 96, txerr: 0 })
  })

  it("drops a snapshot that a bus-off event has superseded", () => {
    const s = new ChannelBusState(0, true)
    const revision = s.revision
    s.observe(busOff)
    expect(s.applyPoll({ state: 0, rxerr: 0, txerr: 0 }, revision)).toBe(false)
    expect(s.status?.state).toBe(BUS_OFF)
  })

  it("close() aborts pending sends", () => {
    const s = new ChannelBusState(0, true)
    s.close()
    expect(s.sendSignal.aborted).toBe(true)
  })
})
