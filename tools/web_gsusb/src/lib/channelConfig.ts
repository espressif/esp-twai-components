/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChannelConfig } from "@/components/Toolbar"
import {
  GS_CAN_FEATURE_HW_TIMESTAMP,
  GS_CAN_FEATURE_LISTEN_ONLY,
  GS_CAN_FEATURE_LOOP_BACK,
  GS_CAN_FEATURE_ONE_SHOT,
  GS_CAN_FEATURE_PRESUME_ACK,
  GS_CAN_FEATURE_TRIPLE_SAMPLE,
} from "@/gsusb/protocol"

/** What the connected adapter can do, as far as channel settings care. */
export interface AdapterCaps {
  /** GS_CAN_FEATURE_* mask from GET_BT_CONST(_EXT) */
  features: number
  fdCapable: boolean
  /** number of CAN channels the device reports */
  channels: number
}

/**
 * Fold a persisted channel preference down to what the connected adapter can
 * actually do. This is the single place the two meet: MODE START must never
 * carry a flag the firmware does not advertise, and the UI must never reason
 * about a setting that was silently dropped on the way there.
 *
 * Channel is clamped like everything else. A persisted channel from a
 * multi-channel adapter would otherwise make a single-channel one refuse to
 * start — and since the channel selector is only rendered for multi-channel
 * devices, the user would have no control left to fix it with.
 */
export function effectiveConfig(config: ChannelConfig, caps: AdapterCaps): ChannelConfig {
  const has = (bit: number) => (caps.features & bit) !== 0
  const maxChannel = Math.max(0, caps.channels - 1)
  return {
    channel: Math.min(Math.max(config.channel ?? 0, 0), maxChannel),
    bitrate: config.bitrate,
    dataBitrate: config.dataBitrate,
    fd: config.fd && caps.fdCapable,
    listenOnly: config.listenOnly && has(GS_CAN_FEATURE_LISTEN_ONLY),
    loopBack: config.loopBack && has(GS_CAN_FEATURE_LOOP_BACK),
    presumeAck: !!config.presumeAck && has(GS_CAN_FEATURE_PRESUME_ACK),
    oneShot: config.oneShot && has(GS_CAN_FEATURE_ONE_SHOT),
    tripleSample: config.tripleSample && has(GS_CAN_FEATURE_TRIPLE_SAMPLE),
    hwTimestamp: config.hwTimestamp && has(GS_CAN_FEATURE_HW_TIMESTAMP),
  }
}
