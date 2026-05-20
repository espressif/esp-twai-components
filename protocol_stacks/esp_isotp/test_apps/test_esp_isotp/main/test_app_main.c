/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: CC0-1.0
 */

#include "unity_test_utils.h"
#include "unity_test_runner.h"
#include "unity_test_utils_memory.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_twai.h"
#include "esp_twai_onchip.h"

#define LEAKS (100)

/* Any free pins serve, the node is never started here */
#define WARM_UP_TX_GPIO 4
#define WARM_UP_RX_GPIO 5

/**
 * Logging and the TWAI driver take memory for good when they are used for the first time. Do that
 * before the first test, where it would count as a leak.
 */
static void warm_up(void)
{
    twai_onchip_node_config_t node_config = {
        .io_cfg.tx = WARM_UP_TX_GPIO,
        .io_cfg.rx = WARM_UP_RX_GPIO,
        .bit_timing.bitrate = 500000,
        .tx_queue_depth = 2,
    };
    twai_node_handle_t node = NULL;

    ESP_LOGI("test", "warm-up");
    if (twai_new_node_onchip(&node_config, &node) == ESP_OK) {
        (void)twai_node_enable(node);
        (void)twai_node_disable(node);
        (void)twai_node_delete(node);
    }
}

void setUp(void)
{
    unity_utils_record_free_mem();
}

void tearDown(void)
{
    esp_reent_cleanup();
    unity_utils_evaluate_leaks_direct(LEAKS);
}

void app_main(void)
{
    warm_up();
    unity_run_menu();
}
