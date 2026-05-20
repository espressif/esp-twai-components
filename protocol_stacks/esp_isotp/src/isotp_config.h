/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

// Configuration of the isotp-c core, derived from the Kconfig options of the component.
//
// This file is force-included into every translation unit of the component
// (see CMakeLists.txt). Its include guard deliberately matches the guard of
// the stock isotp_config.h of isotp-c: that header is included later on by
// isotp.h and turns into a no-op, so the options below are the only ones in
// effect. Do not rename the guard, and keep the list complete when isotp-c
// grows new options.
//
// The block size, STmin, response timeout and wait frame limit are not set
// here: every link carries its own, see isotp_core.c. Neither is the padding
// of frames shorter than 8 bytes, which every link decides for itself in
// esp_isotp.c, so ISO_TP_FRAME_PADDING stays undefined.

#ifndef ISOTPC_CONFIG_H
#define ISOTPC_CONFIG_H

#include "sdkconfig.h"

/* The maximum amount of data bytes a single CAN frame may carry (CAN_DL).
 * CAN FD is enabled in the menu and needs a target whose TWAI controller
 * supports it; the frames of every link are then buffered with this length
 */
#ifdef CONFIG_ISO_TP_ENABLE_CAN_FD
#define ISO_TP_MAX_CAN_FRAME_SIZE 64
#else
#define ISO_TP_MAX_CAN_FRAME_SIZE 8
#endif

/* The CAN_DL used by a freshly initialised link. Every link sets its own
 * length, classic CAN frames until it is given a CAN FD one
 */
#define ISO_TP_DEFAULT_TX_DL 8

/* Tells isotp_user_send_can() which frames have to go out as CAN FD frames.
 * The format is a property of the link, not of the frame: a short frame of a
 * CAN FD link is a CAN FD frame as well, so the length alone does not tell.
 * The bitrate switch is decided by the link itself, ISO_TP_CAN_FD_USE_BRS
 * stays undefined
 */
#define ISO_TP_USER_SEND_CAN_FLAGS

/* The byte that CAN FD frames above 8 bytes are filled with up to the next data length the format allows,
 * which the core does on its own. The port pads the frames below 8 bytes of a link that asks for it with
 * the same byte, taken from the menu
 */
#ifdef CONFIG_ISO_TP_FRAME_PADDING_VALUE
#define ISO_TP_FRAME_PADDING_VALUE CONFIG_ISO_TP_FRAME_PADDING_VALUE
#else
#define ISO_TP_FRAME_PADDING_VALUE 0xAA
#endif

/* Always enable the additional user_data argument in isotp_user_send_can function */
#define ISO_TP_USER_SEND_CAN_ARG

/* Always enable the transmission complete callback */
#define ISO_TP_TRANSMIT_COMPLETE_CALLBACK

/* Always enable the receive complete callback */
#define ISO_TP_RECEIVE_COMPLETE_CALLBACK

#endif // ISOTPC_CONFIG_H
