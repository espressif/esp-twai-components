/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

// The isotp-c core, compiled with the protocol parameters of its link.
//
// isotp-c takes the block size, STmin, response timeout and wait frame limit
// from the build, while every link of this component carries its own. The four
// configuration macros are bound to the parameters of the link being processed
// here: the core passes that link as `link` to every function reading them.
// Should the core ever read them elsewhere, this fails to compile.
#define ISO_TP_DEFAULT_BLOCK_SIZE          (esp_isotp_core_params(link)->block_size)
#define ISO_TP_DEFAULT_ST_MIN_US           (esp_isotp_core_params(link)->st_min_us)
#define ISO_TP_MAX_WFT_NUMBER              (esp_isotp_core_params(link)->max_wait_frames)
#define ISO_TP_DEFAULT_RESPONSE_TIMEOUT_US (esp_isotp_core_params(link)->response_timeout_us)

#include "isotp_core.h"

#include "../isotp-c/isotp.c"
