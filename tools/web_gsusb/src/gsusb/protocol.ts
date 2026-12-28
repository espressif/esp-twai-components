/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * gs_usb wire protocol constants and structs.
 *
 * Mirrors Linux drivers/net/can/usb/gs_usb.c and the firmware side
 * (esp-idf usb_twai_adapter example, main/gs_usb.h). All multi-byte
 * fields are little-endian on the wire (host byte order).
 */

// ---------------------------------------------------------------------------
// Control request values (bRequest)
// ---------------------------------------------------------------------------
export enum GS_USB_BREQ {
  HOST_FORMAT = 0,
  SET_BITTIMING,
  MODE,
  BERR,
  GET_BT_CONST,
  DEVICE_CONFIG,
  TIMESTAMP,
  IDENTIFY,
  GET_USER_ID,
  SET_USER_ID,
  SET_DATA_BITTIMING,
  GET_BT_CONST_EXT,
  SET_TERMINATION,
  GET_TERMINATION,
  GET_STATE,
  SET_FILTER,
  GET_FILTER,
}

export const enum GS_CAN_MODE {
  RESET = 0,
  START = 1,
}

/** gs_device_mode.flags */
export const GS_CAN_MODE_LISTEN_ONLY = 1 << 0
export const GS_CAN_MODE_LOOP_BACK = 1 << 1
export const GS_CAN_MODE_TRIPLE_SAMPLE = 1 << 2
export const GS_CAN_MODE_ONE_SHOT = 1 << 3
export const GS_CAN_MODE_HW_TIMESTAMP = 1 << 4
export const GS_CAN_MODE_PAD_PKTS_TO_MAX_PKT_SIZE = 1 << 7
export const GS_CAN_MODE_FD = 1 << 8
export const GS_CAN_MODE_BERR_REPORTING = 1 << 12
/** Espressif extension (bit 30). Not in the Linux gs_usb mask. Ignore a missing ACK. */
export const GS_CAN_MODE_PRESUME_ACK = 1 << 30

/** gs_device_bt_const.feature */
export const GS_CAN_FEATURE_LISTEN_ONLY = 1 << 0
export const GS_CAN_FEATURE_LOOP_BACK = 1 << 1
export const GS_CAN_FEATURE_TRIPLE_SAMPLE = 1 << 2
export const GS_CAN_FEATURE_ONE_SHOT = 1 << 3
export const GS_CAN_FEATURE_HW_TIMESTAMP = 1 << 4
export const GS_CAN_FEATURE_IDENTIFY = 1 << 5
export const GS_CAN_FEATURE_USER_ID = 1 << 6
export const GS_CAN_FEATURE_PAD_PKTS_TO_MAX_PKT_SIZE = 1 << 7
export const GS_CAN_FEATURE_FD = 1 << 8
export const GS_CAN_FEATURE_BT_CONST_EXT = 1 << 10
export const GS_CAN_FEATURE_TERMINATION = 1 << 11
export const GS_CAN_FEATURE_BERR_REPORTING = 1 << 12
export const GS_CAN_FEATURE_GET_STATE = 1 << 13
/** Same bit as GS_CAN_MODE_PRESUME_ACK. */
export const GS_CAN_FEATURE_PRESUME_ACK = 1 << 30

/** gs_host_frame.flags */
export const GS_CAN_FLAG_OVERFLOW = 1 << 0
export const GS_CAN_FLAG_FD = 1 << 1
export const GS_CAN_FLAG_BRS = 1 << 2
export const GS_CAN_FLAG_ESI = 1 << 3
/** Espressif adapter extension (device -> host, echo frames only): the echoed
 *  frame did not reach the bus - the adapter driver rejected it, or the
 *  controller finished the attempt without success. The wire field is one byte;
 *  bits 0-3 are all the Linux gs_usb driver knows (its echo path ignores flags
 *  entirely), so the extra bit is harmless there, and the top bit stays clear
 *  of any future sequential upstream assignment. */
export const GS_CAN_FLAG_TX_FAILED = 1 << 7

// ---------------------------------------------------------------------------
// SocketCAN can_id flag bits
// ---------------------------------------------------------------------------
export const CAN_EFF_FLAG = 0x80000000
export const CAN_RTR_FLAG = 0x40000000
export const CAN_ERR_FLAG = 0x20000000
export const CAN_EFF_MASK = 0x1fffffff
export const CAN_SFF_MASK = 0x000007ff
/** Error-frame ID mask (same numeric value as EFF_MASK; omits EFF/RTR/ERR flags) */
export const CAN_ERR_MASK = 0x1fffffff

export const CAN_ERR_DLC = 8

/** Error-frame data[1] when class bit CAN_ERR_CRTL is set */
export const CAN_ERR_CRTL = 0x00000004
export const CAN_ERR_BUSOFF = 0x00000040
export const CAN_ERR_RESTARTED = 0x00000100

export const CAN_ERR_CRTL_RX_OVERFLOW = 0x01
export const CAN_ERR_CRTL_TX_OVERFLOW = 0x02
export const CAN_ERR_CRTL_RX_WARNING = 0x04
export const CAN_ERR_CRTL_TX_WARNING = 0x08
export const CAN_ERR_CRTL_RX_PASSIVE = 0x10
export const CAN_ERR_CRTL_TX_PASSIVE = 0x20
export const CAN_ERR_CRTL_ACTIVE = 0x40

/** echo_id sentinel: frame received from the bus (not a TX confirmation) */
export const ECHO_ID_RX = 0xffffffff

// ---------------------------------------------------------------------------
// Wire struct sizes (packed, little-endian)
// ---------------------------------------------------------------------------
export const GS_HOST_FRAME_HEADER_SIZE = 12 // echo_id + can_id + dlc + channel + flags + reserved
export const GS_HOST_FRAME_CLASSIC_SIZE = GS_HOST_FRAME_HEADER_SIZE + 8
export const GS_HOST_FRAME_FD_SIZE = GS_HOST_FRAME_HEADER_SIZE + 64
export const GS_HOST_FRAME_CLASSIC_TS_SIZE = GS_HOST_FRAME_CLASSIC_SIZE + 4
export const GS_HOST_FRAME_FD_TS_SIZE = GS_HOST_FRAME_FD_SIZE + 4

export const CAN_DLC_TO_LEN: readonly number[] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 20, 24, 32, 48, 64]
