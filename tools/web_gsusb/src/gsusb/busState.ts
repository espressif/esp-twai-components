/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GsFrameEvent } from "./device"
import {
  CAN_ERR_BUSOFF,
  CAN_ERR_CRTL,
  CAN_ERR_CRTL_ACTIVE,
  CAN_ERR_FLAG,
  CAN_ERR_RESTARTED,
  ECHO_ID_RX,
} from "./protocol"

export const BUS_OFF = 3

export interface BusStatus {
  state: number
  rxerr?: number
  txerr?: number
}

/** Keeps polling and bulk events in sync for a single open channel. */
export class ChannelBusState {
  status: BusStatus | null = null
  revision = 0
  private sends = new AbortController()

  constructor(
    readonly channel: number,
    readonly canPoll: boolean,
  ) {}

  get sendSignal(): AbortSignal {
    return this.sends.signal
  }

  close() {
    this.sends.abort()
  }

  observe(frame: GsFrameEvent): boolean {
    if (frame.channel !== this.channel || frame.echoId !== ECHO_ID_RX || !(frame.canId & CAN_ERR_FLAG)) return false
    if (frame.canId & CAN_ERR_BUSOFF) {
      this.revision++
      this.update({ state: BUS_OFF })
      return true
    }
    // When supported, only a new GET_STATE snapshot can clear bus-off. A
    // bulk recovery event may have been queued before a newer EP0 snapshot.
    const restarted =
      frame.canId & CAN_ERR_RESTARTED || (frame.canId & CAN_ERR_CRTL && (frame.data[1] ?? 0) & CAN_ERR_CRTL_ACTIVE)
    if (!this.canPoll && this.status?.state === BUS_OFF && restarted) {
      this.update({ state: 0 })
      return true
    }
    return false
  }

  applyPoll(status: BusStatus, revision: number): boolean {
    if (revision !== this.revision) return false
    this.update(status)
    return true
  }

  private update(status: BusStatus) {
    const wasOff = this.status?.state === BUS_OFF
    this.status = status
    if (status.state === BUS_OFF) {
      this.sends.abort()
    } else if (wasOff) {
      this.sends = new AbortController()
    }
  }
}
