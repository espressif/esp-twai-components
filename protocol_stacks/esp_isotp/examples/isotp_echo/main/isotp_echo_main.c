/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: CC0-1.0
 *
 * ISO-TP echo example
 *
 * Two ISO-TP links share one TWAI node, the way a tester that talks to two
 * ECUs would set them up. Every message received on a link is sent back on
 * the same link.
 *
 * The first link gets everything through its event callbacks: the message,
 * the completion of the echo, and failures. The second one is driven by
 * polling: its messages come from esp_isotp_link_receive() and its failures
 * from the return value of esp_isotp_link_poll(). Either way suits a link.
 *
 * With EXAMPLE_ISO_TP_CAN_FD the links send CAN FD frames of 64 bytes with
 * the bitrate switch, which shows what a link and its TWAI node need for
 * CAN FD. Without it, everything goes over classic CAN frames.
 */

#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_log.h"
#include "esp_twai.h"
#include "esp_twai_onchip.h"

#include "esp_isotp.h"

static const char *TAG = "isotp_echo";

enum {
    EXAMPLE_TWAI_TX_GPIO = 4,       /* Adjust to your transceiver */
    EXAMPLE_TWAI_RX_GPIO = 5,
    EXAMPLE_BITRATE = 500000,
    EXAMPLE_POLL_PERIOD_MS = 1,     /* Short period, high throughput */
#ifdef CONFIG_EXAMPLE_ISO_TP_CAN_FD
    EXAMPLE_MAX_MESSAGE = 8192,     /* Above 4095, which only CAN FD frames can carry */
#else
    EXAMPLE_MAX_MESSAGE = 4095,     /* The largest message of classic CAN frames */
#endif
    EXAMPLE_LINK_NUM = 2,
#ifdef CONFIG_EXAMPLE_ISO_TP_CAN_FD
    EXAMPLE_FRAME_LEN = 64,         /* CAN FD frames of the links */
    EXAMPLE_DATA_BITRATE = CONFIG_EXAMPLE_ISO_TP_DATA_BITRATE,
#endif
};

/* Request/response pairs of the two simulated ECUs, 11-bit identifiers */
static const uint32_t s_request_ids[EXAMPLE_LINK_NUM] = { 0x7E0, 0x7E1 };
static const uint32_t s_response_ids[EXAMPLE_LINK_NUM] = { 0x7E8, 0x7E9 };

static esp_isotp_link_handle_t s_links[EXAMPLE_LINK_NUM];

/* Link 1: the message is delivered here, and the echo goes out from the same place */
static void echo_on_message(esp_isotp_link_handle_t link, const uint8_t *data, uint32_t size, void *user_data)
{
    esp_err_t err = esp_isotp_link_send(link, data, size);

    (void)user_data;
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "link 1: cannot echo %lu bytes: %s", (unsigned long)size, esp_err_to_name(err));
    }
}

static void echo_on_sent(esp_isotp_link_handle_t link, uint32_t size, void *user_data)
{
    (void)link;
    (void)user_data;
    ESP_LOGI(TAG, "link 1: echoed %lu bytes", (unsigned long)size);
}

/* Reported once per failed transmission or reception, the link carries on by itself */
static void echo_on_error(esp_isotp_link_handle_t link, esp_err_t error, bool transmitting, void *user_data)
{
    (void)link;
    (void)user_data;
    ESP_LOGW(TAG, "link 1: %s: %s", transmitting ? "sending failed" : "receiving failed", esp_err_to_name(error));
}

static void report_poll(esp_isotp_link_handle_t link, esp_err_t err)
{
    uint32_t index = (link == s_links[0]) ? 1 : 2;

    if (err != ESP_OK) {
        ESP_LOGW(TAG, "link %lu: %s", (unsigned long)index, esp_err_to_name(err));
    }
}

static void isotp_task(void *arg)
{
    static uint8_t buffer[EXAMPLE_MAX_MESSAGE];
    uint32_t size;

    (void)arg;
    while (true) {
        /* Servicing the links is what keeps the protocol running */
        report_poll(s_links[0], esp_isotp_link_poll(s_links[0]));    // failures go to echo_on_error()
        report_poll(s_links[1], esp_isotp_link_poll(s_links[1]));    // failures come back here

        /* Link 2: fetch the message and echo it */
        if (esp_isotp_link_receive(s_links[1], buffer, sizeof(buffer), &size) == ESP_OK) {
            ESP_LOGI(TAG, "link 2: echoing %lu bytes", (unsigned long)size);
            report_poll(s_links[1], esp_isotp_link_send(s_links[1], buffer, size));
        }

        vTaskDelay(pdMS_TO_TICKS(EXAMPLE_POLL_PERIOD_MS));
    }
}

void app_main(void)
{
    twai_onchip_node_config_t twai_config = {
        .io_cfg.tx = EXAMPLE_TWAI_TX_GPIO,
        .io_cfg.rx = EXAMPLE_TWAI_RX_GPIO,
        .io_cfg.quanta_clk_out = GPIO_NUM_NC,
        .io_cfg.bus_off_indicator = GPIO_NUM_NC,
        .bit_timing.bitrate = EXAMPLE_BITRATE,
        .tx_queue_depth = 16,
#ifdef CONFIG_EXAMPLE_ISO_TP_CAN_FD
        /* The bitrate switch of CAN FD frames needs the timing of the data phase */
        .data_timing.bitrate = EXAMPLE_DATA_BITRATE,
#endif
    };
    twai_node_handle_t twai_node;

#ifdef CONFIG_EXAMPLE_ISO_TP_CAN_FD
    ESP_LOGI(TAG, "TWAI node on TX GPIO %d, RX GPIO %d at %d bit/s, CAN FD with %d bit/s in the data phase",
             EXAMPLE_TWAI_TX_GPIO, EXAMPLE_TWAI_RX_GPIO, EXAMPLE_BITRATE, EXAMPLE_DATA_BITRATE);
#else
    ESP_LOGI(TAG, "TWAI node on TX GPIO %d, RX GPIO %d at %d bit/s", EXAMPLE_TWAI_TX_GPIO, EXAMPLE_TWAI_RX_GPIO, EXAMPLE_BITRATE);
#endif
    ESP_ERROR_CHECK(twai_new_node_onchip(&twai_config, &twai_node));

    /* Only the responses of the two ECUs reach the node. Filters have to be set before the first link starts it. */
    uint32_t accepted_ids[EXAMPLE_LINK_NUM] = { s_response_ids[0], s_response_ids[1] };
    twai_mask_filter_config_t acceptance_filter = {
        .id_list = accepted_ids,
        .num_of_ids = EXAMPLE_LINK_NUM,
        .mask = TWAI_STD_ID_MASK,
    };
    ESP_ERROR_CHECK(twai_node_config_mask_filter(twai_node, 0, &acceptance_filter));

    /* Creating the first link registers the ISO-TP handlers on the node and starts it */
    esp_isotp_link_config_t link_config = {
        .tx_id = { .id = s_request_ids[0] },
        .rx_id = { .id = s_response_ids[0] },
        .tx_buffer_size = EXAMPLE_MAX_MESSAGE,
        .rx_buffer_size = EXAMPLE_MAX_MESSAGE,
#ifdef CONFIG_EXAMPLE_ISO_TP_CAN_FD
        /* A frame length above 8 makes every frame of the link a CAN FD frame */
        .tx_frame_len = EXAMPLE_FRAME_LEN,
        .tx_bitrate_switch = true,
#endif
        .callbacks = {
            .on_received = echo_on_message,
            .on_sent = echo_on_sent,
            .on_error = echo_on_error,
        },
    };
    ESP_ERROR_CHECK(esp_isotp_new_link(twai_node, &link_config, &s_links[0]));

    /* The second link joins the running node, with the defaults and without callbacks */
    link_config.tx_id.id = s_request_ids[1];
    link_config.rx_id.id = s_response_ids[1];
    link_config.callbacks = (esp_isotp_link_event_callbacks_t) {
        0
    };
    ESP_ERROR_CHECK(esp_isotp_new_link(twai_node, &link_config, &s_links[1]));

    xTaskCreate(isotp_task, "isotp", 4096, NULL, 5, NULL);
}
