/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

#pragma once

#include "isotp.h"

#ifdef __cplusplus
extern "C" {
#endif

/**
 * @brief Protocol parameters of a link, with the defaults applied
 *
 * isotp-c takes these from the build. The core is compiled through
 * isotp_core.c, which binds its configuration macros to the parameters of the
 * link being processed.
 */
typedef struct {
    uint32_t block_size;          /**< Consecutive frames asked for with each flow control frame */
    uint32_t st_min_us;           /**< Minimum gap between consecutive frames */
    uint32_t max_wait_frames;     /**< Flow control wait frames accepted in a row */
    uint32_t response_timeout_us; /**< Time the peer gets for a flow control or consecutive frame */
} esp_isotp_core_params_t;

/** @brief Parameters of the link a core belongs to */
const esp_isotp_core_params_t *esp_isotp_core_params(const IsoTpLink *core);

#ifdef __cplusplus
}
#endif
