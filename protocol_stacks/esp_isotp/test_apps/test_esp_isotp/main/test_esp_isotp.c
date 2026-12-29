/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: CC0-1.0
 *
 * ISO-TP test application
 *
 * The tests run a TWAI node in loopback mode and attach links that receive
 * their own transmissions (tx_id == rx_id). That way the whole protocol,
 * segmentation, flow control in both directions and reassembly, is exercised
 * through the real TWAI driver without a second node on the bus. Raw frames
 * injected on the same node play the role of a peer.
 *
 * The same source can be run on a host against a fake TWAI driver, which is
 * how the CAN FD cases are exercised without CAN FD hardware. That harness
 * is not part of the repository.
 */

#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>

#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_attr.h"
#include "esp_timer.h"
#include "esp_twai.h"
#include "esp_twai_onchip.h"
#include "unity.h"

#include "esp_isotp.h"

/* Any free GPIOs serve, the node only talks to itself */
#define TEST_TX_GPIO        4
#define TEST_RX_GPIO        5
#define TEST_BITRATE        500000
#define TEST_MAX_MESSAGE    4095
#define TEST_TIMEOUT_MS     3000
#define TEST_LONG_MESSAGE   8192

#ifdef CONFIG_ISO_TP_ENABLE_CAN_FD
#define TEST_FD_FRAME_LEN   64
#define TEST_FD_DATA_BITRATE 2000000
#endif

enum { TEST_SELF_ID_BASE = 0x120, TEST_LINK_NUM = 3, TEST_STRESS_MESSAGES = 20 };

typedef struct {
    uint32_t rx_sizes[4];     // Size of every received message
    uint32_t rx_count;
    uint32_t tx_count;
} test_isotp_callback_ctx_t;

typedef struct {
    esp_isotp_link_handle_t link;
    uint32_t messages;
    atomic_bool driver_done;
    atomic_bool interferer_done;
    atomic_bool ok;
} test_isotp_stress_ctx_t;

/* Scratch buffers of the sequential tests */
static uint8_t s_tx[TEST_MAX_MESSAGE];
static uint8_t s_rx[TEST_MAX_MESSAGE];

/* ----------------------------------------------------------------- helpers ------------------------------------------------------------------ */

/** A node talking to itself; with_data_timing configures the data phase, which the bitrate switch needs */
static twai_node_handle_t test_isotp_create_node(bool with_data_timing)
{
    twai_onchip_node_config_t node_config = {
        .io_cfg.tx = TEST_TX_GPIO,
        .io_cfg.rx = TEST_RX_GPIO,
        .io_cfg.quanta_clk_out = GPIO_NUM_NC,
        .io_cfg.bus_off_indicator = GPIO_NUM_NC,
        .bit_timing.bitrate = TEST_BITRATE,
        .tx_queue_depth = 16,
        // Self test: no other node acknowledges the frames of the loopback
        .flags.enable_loopback = true,
        .flags.enable_self_test = true,
    };
    twai_node_handle_t node = NULL;

#ifdef CONFIG_ISO_TP_ENABLE_CAN_FD
    if (with_data_timing) {
        node_config.data_timing.bitrate = TEST_FD_DATA_BITRATE;
    }
#else
    (void)with_data_timing;
#endif
    TEST_ESP_OK(twai_new_node_onchip(&node_config, &node));
    return node;
}

static twai_node_handle_t test_isotp_create_loopback_node(void)
{
    return test_isotp_create_node(false);
}

/** An identifier of the tests: standard, unless the value does not fit the 11 bits */
static esp_isotp_can_id_t test_isotp_id(uint32_t id)
{
    esp_isotp_can_id_t can_id = {
        .id = id,
        .extended = id > 0x7FF,
    };
    return can_id;
}

static esp_isotp_link_config_t test_isotp_config(esp_isotp_can_id_t tx_id, esp_isotp_can_id_t rx_id, uint32_t buffer_size)
{
    esp_isotp_link_config_t config = {
        .tx_id = tx_id,
        .rx_id = rx_id,
        .tx_buffer_size = buffer_size,
        .rx_buffer_size = buffer_size,
    };
    return config;
}

static esp_isotp_link_config_t test_isotp_std_config(uint32_t tx_id, uint32_t rx_id, uint32_t buffer_size)
{
    return test_isotp_config(test_isotp_id(tx_id), test_isotp_id(rx_id), buffer_size);
}

static void test_isotp_fill(uint8_t *data, uint32_t size, uint8_t seed)
{
    for (uint32_t i = 0; i < size; i++) {
        data[i] = (uint8_t)(seed + i * 7);
    }
}

static bool test_isotp_matches(const uint8_t *data, uint32_t size, uint8_t seed)
{
    for (uint32_t i = 0; i < size; i++) {
        if (data[i] != (uint8_t)(seed + i * 7)) {
            return false;
        }
    }
    return true;
}

static int64_t test_isotp_deadline(uint32_t timeout_ms)
{
    return esp_timer_get_time() + (int64_t)timeout_ms * 1000;
}

/** Send a raw frame as a peer would, and wait until it is on the bus */
static void test_isotp_send_raw(twai_node_handle_t node, uint32_t id, bool ext_id, const uint8_t *data, uint8_t len)
{
    twai_frame_t frame = {
        .header.id = id,
        .header.ide = ext_id,
        .buffer = (uint8_t *)data,
        .buffer_len = len,
    };

    TEST_ESP_OK(twai_node_transmit(node, &frame, pdMS_TO_TICKS(100)));
    TEST_ESP_OK(twai_node_transmit_wait_all_done(node, pdMS_TO_TICKS(1000)));
}

/** Service the link for the given time, the first error seen is returned */
static esp_err_t test_isotp_pump(esp_isotp_link_handle_t link, uint32_t duration_ms)
{
    esp_err_t first_error = ESP_OK;
    int64_t deadline_us = test_isotp_deadline(duration_ms);

    do {
        esp_err_t err = esp_isotp_link_poll(link);

        if (first_error == ESP_OK) {
            first_error = err;
        }
        vTaskDelay(pdMS_TO_TICKS(1));
    } while (esp_timer_get_time() < deadline_us);
    return first_error;
}

/** Service the link until it reports an error, ESP_OK when it does not within the timeout */
static esp_err_t test_isotp_pump_until_error(esp_isotp_link_handle_t link, uint32_t timeout_ms)
{
    esp_err_t err = ESP_OK;
    int64_t deadline_us = test_isotp_deadline(timeout_ms);

    while (err == ESP_OK && esp_timer_get_time() < deadline_us) {
        err = esp_isotp_link_poll(link);
        vTaskDelay(pdMS_TO_TICKS(1));
    }
    return err;
}

/** Read the next message, servicing the link until it arrives */
static void test_isotp_read(esp_isotp_link_handle_t link, uint8_t *data, uint32_t size, uint32_t *received)
{
    int64_t deadline_us = test_isotp_deadline(TEST_TIMEOUT_MS);

    while (esp_isotp_link_receive(link, data, size, received) != ESP_OK) {
        TEST_ESP_OK(esp_isotp_link_poll(link));
        vTaskDelay(pdMS_TO_TICKS(1));
        TEST_ASSERT_MESSAGE(esp_timer_get_time() < deadline_us, "message was not received in time");
    }
}

/** Send a message on a self-receiving link and read it back */
static void test_isotp_self_transfer(esp_isotp_link_handle_t link, uint32_t size, uint8_t seed)
{
    uint32_t received = 0;

    test_isotp_fill(s_tx, size, seed);
    TEST_ESP_OK(esp_isotp_link_send(link, s_tx, size));
    test_isotp_read(link, s_rx, sizeof(s_rx), &received);
    TEST_ASSERT_EQUAL_UINT32(size, received);
    TEST_ASSERT_MESSAGE(test_isotp_matches(s_rx, received, seed), "received payload differs from the sent one");
}

/* Scratch buffers for messages above TEST_MAX_MESSAGE, which only CAN FD frames can carry */
static uint8_t s_long_tx[TEST_LONG_MESSAGE];
static uint8_t s_long_rx[TEST_LONG_MESSAGE];

/** Send a message of up to TEST_LONG_MESSAGE bytes on a self-receiving link and read it back */
static void test_isotp_self_transfer_long(esp_isotp_link_handle_t link, uint32_t size, uint8_t seed)
{
    uint32_t received = 0;

    test_isotp_fill(s_long_tx, size, seed);
    TEST_ESP_OK(esp_isotp_link_send(link, s_long_tx, size));
    test_isotp_read(link, s_long_rx, sizeof(s_long_rx), &received);
    TEST_ASSERT_EQUAL_UINT32(size, received);
    TEST_ASSERT_MESSAGE(test_isotp_matches(s_long_rx, received, seed), "received payload differs from the sent one");
}

#ifdef CONFIG_ISO_TP_ENABLE_CAN_FD
/** A self-receiving link that sends CAN FD frames */
static esp_isotp_link_config_t test_isotp_fd_config(uint32_t id, uint32_t buffer_size)
{
    esp_isotp_link_config_t config = test_isotp_std_config(id, id, buffer_size);

    config.tx_frame_len = TEST_FD_FRAME_LEN;
    return config;
}

/** Send a raw CAN FD frame as a peer would, and wait until it is on the bus */
static void test_isotp_send_raw_fd(twai_node_handle_t node, uint32_t id, const uint8_t *data, uint8_t len)
{
    twai_frame_t frame = {
        .header.id = id,
        .header.fdf = 1,
        .buffer = (uint8_t *)data,
        .buffer_len = len,
    };

    TEST_ASSERT_MESSAGE(len <= TEST_FD_FRAME_LEN, "CAN FD frame too long for the test");
    TEST_ESP_OK(twai_node_transmit(node, &frame, pdMS_TO_TICKS(100)));
    TEST_ESP_OK(twai_node_transmit_wait_all_done(node, pdMS_TO_TICKS(1000)));
}
#endif

static void test_isotp_on_rx(esp_isotp_link_handle_t link, const uint8_t *data, uint32_t size, bool functional, void *user_arg)
{
    test_isotp_callback_ctx_t *ctx = (test_isotp_callback_ctx_t *)user_arg;
    static const uint8_t reply[] = { 0xA5, 0x5A };

    (void)functional;

    if (ctx->rx_count < sizeof(ctx->rx_sizes) / sizeof(ctx->rx_sizes[0])) {
        ctx->rx_sizes[ctx->rx_count] = size;
    }
    ctx->rx_count++;
    // Answer from within the callback, but do not answer the answer
    if (size != sizeof(reply) || memcmp(data, reply, sizeof(reply)) != 0) {
        ESP_ERROR_CHECK(esp_isotp_link_send(link, reply, sizeof(reply)));
    }
}

typedef struct {
    esp_err_t delete_result;  // Result of the delete attempt made from a callback
    esp_err_t poll_result;    // Result of the poll attempt made from a callback
    uint32_t rx_count;
} test_isotp_delete_ctx_t;

typedef struct {
    uint32_t rx_count;
    uint32_t rx_sizes[4];     // Size of every received message
    uint32_t sent_count;
    uint32_t sent_sizes[4];   // Size of every sent message
    struct {
        esp_err_t error;      // Code reported
        bool transmitting;    // Direction reported
    } errors[4];
    uint32_t error_count;
} test_isotp_events_ctx_t;

static void test_isotp_on_rx_event(esp_isotp_link_handle_t link, const uint8_t *data, uint32_t size, bool functional, void *user_data)
{
    test_isotp_events_ctx_t *ctx = (test_isotp_events_ctx_t *)user_data;

    (void)link;
    (void)data;
    (void)functional;
    if (ctx->rx_count < sizeof(ctx->rx_sizes) / sizeof(ctx->rx_sizes[0])) {
        ctx->rx_sizes[ctx->rx_count] = size;
    }
    ctx->rx_count++;
}

static void test_isotp_on_sent(esp_isotp_link_handle_t link, uint32_t size, void *user_data)
{
    test_isotp_events_ctx_t *ctx = (test_isotp_events_ctx_t *)user_data;

    (void)link;
    if (ctx->sent_count < sizeof(ctx->sent_sizes) / sizeof(ctx->sent_sizes[0])) {
        ctx->sent_sizes[ctx->sent_count] = size;
    }
    ctx->sent_count++;
}

static void test_isotp_on_error(esp_isotp_link_handle_t link, esp_err_t error, bool transmitting, void *user_data)
{
    test_isotp_events_ctx_t *ctx = (test_isotp_events_ctx_t *)user_data;

    (void)link;
    if (ctx->error_count < sizeof(ctx->errors) / sizeof(ctx->errors[0])) {
        ctx->errors[ctx->error_count].error = error;
        ctx->errors[ctx->error_count].transmitting = transmitting;
    }
    ctx->error_count++;
}

/** Service the link until an event count is reached; polling has to stay clean all along */
static void test_isotp_pump_until(esp_isotp_link_handle_t link, const uint32_t *count, uint32_t target)
{
    int64_t deadline_us = test_isotp_deadline(TEST_TIMEOUT_MS);

    while (*count < target) {
        TEST_ESP_OK(esp_isotp_link_poll(link));
        vTaskDelay(pdMS_TO_TICKS(1));
        TEST_ASSERT_MESSAGE(esp_timer_get_time() < deadline_us, "events were not delivered in time");
    }
}

static void test_isotp_on_tx_delete(esp_isotp_link_handle_t link, uint32_t tx_size, void *user_arg);

/* Answers the first message, so that the transmit callback runs nested in this one */
static void test_isotp_on_rx_delete(esp_isotp_link_handle_t link, const uint8_t *data, uint32_t size, bool functional, void *user_arg)
{
    test_isotp_delete_ctx_t *ctx = (test_isotp_delete_ctx_t *)user_arg;
    static const uint8_t reply[] = { 0x5A };

    (void)data;
    (void)size;
    (void)functional;
    ctx->rx_count++;
    if (ctx->rx_count == 1) {
        ESP_ERROR_CHECK(esp_isotp_link_send(link, reply, sizeof(reply)));
    }
    ctx->delete_result = esp_isotp_link_delete(link);
    ctx->poll_result = esp_isotp_link_poll(link);
}

static void test_isotp_on_tx_delete(esp_isotp_link_handle_t link, uint32_t tx_size, void *user_arg)
{
    test_isotp_delete_ctx_t *ctx = (test_isotp_delete_ctx_t *)user_arg;

    (void)tx_size;
    ctx->delete_result = esp_isotp_link_delete(link);
}

static void test_isotp_on_tx(esp_isotp_link_handle_t link, uint32_t tx_size, void *user_arg)
{
    test_isotp_callback_ctx_t *ctx = (test_isotp_callback_ctx_t *)user_arg;

    (void)link;
    (void)tx_size;
    ctx->tx_count++;
}

/** Send messages on a link and verify what comes back */
static void test_isotp_stress_driver(void *arg)
{
    test_isotp_stress_ctx_t *ctx = (test_isotp_stress_ctx_t *)arg;
    uint8_t *tx = malloc(512);
    uint8_t *rx = malloc(512);

    atomic_store(&ctx->ok, tx != NULL && rx != NULL);
    for (uint32_t i = 0; atomic_load(&ctx->ok) && i < ctx->messages; i++) {
        uint32_t size = 1 + (i * 37) % 400;
        uint8_t seed = (uint8_t)(i * 11);
        uint32_t received = 0;
        int64_t deadline_us = test_isotp_deadline(TEST_TIMEOUT_MS);

        test_isotp_fill(tx, size, seed);
        if (esp_isotp_link_send(ctx->link, tx, size) != ESP_OK) {
            continue;    // busy, try the next one
        }
        while (esp_isotp_link_receive(ctx->link, rx, 512, &received) != ESP_OK) {
            atomic_store(&ctx->ok, (esp_isotp_link_poll(ctx->link) == ESP_OK) && (esp_timer_get_time() < deadline_us));
            if (!atomic_load(&ctx->ok)) {
                goto out;
            }
            vTaskDelay(pdMS_TO_TICKS(1));
        }
        atomic_store(&ctx->ok, (received == size) && test_isotp_matches(rx, received, seed));
    }

out:
    free(tx);
    free(rx);
    atomic_store(&ctx->driver_done, true);
    vTaskDelete(NULL);
}

/** Hammer a link with service calls while its driver task uses it */
static void test_isotp_stress_interferer(void *arg)
{
    test_isotp_stress_ctx_t *ctx = (test_isotp_stress_ctx_t *)arg;

    while (!atomic_load(&ctx->driver_done)) {
        (void)esp_isotp_link_poll(ctx->link);
        vTaskDelay(pdMS_TO_TICKS(1));
    }
    atomic_store(&ctx->interferer_done, true);
    vTaskDelete(NULL);
}

/* ------------------------------------------------------------------- tests ------------------------------------------------------------------- */

TEST_CASE("link rejects invalid arguments", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x123, 0x123, 32);
    esp_isotp_link_handle_t link = NULL;
    esp_isotp_link_handle_t other = NULL;
    uint8_t data[8] = { 0 };
    uint32_t received = 0;

    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_new_link(node, &config, NULL));
    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_new_link(node, NULL, &link));
    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_new_link(NULL, &config, &link));

    esp_isotp_link_config_t no_rx_buffer = config;
    no_rx_buffer.rx_buffer_size = 0;
    TEST_ESP_ERR(ESP_ERR_INVALID_SIZE, esp_isotp_new_link(node, &no_rx_buffer, &link));

    esp_isotp_link_config_t bad_id = config;
    bad_id.tx_id = (esp_isotp_can_id_t) {
        .id = 0x20000000, .extended = true
    };
    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_new_link(node, &bad_id, &link));

    // The frame pool size is optional, 0 selects the default
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));
    // Only one link may receive from an identifier
    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_new_link(node, &config, &other));

    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_link_send(link, data, 0));
    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_link_send(NULL, data, 1));
    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_link_receive(link, data, 0, &received));
    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_link_receive(link, data, 4, NULL));
    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_link_poll(NULL));
    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_link_delete(NULL));

    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("first link needs a stopped node and starts it", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x123, 0x123, 256);
    esp_isotp_link_handle_t link = NULL;
    esp_isotp_link_handle_t other = NULL;

    // The event callbacks cannot be registered on a running node
    TEST_ESP_OK(twai_node_enable(node));
    TEST_ESP_ERR(ESP_ERR_INVALID_STATE, esp_isotp_new_link(node, &config, &link));
    TEST_ESP_OK(twai_node_disable(node));

    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));
    TEST_ESP_ERR(ESP_ERR_INVALID_STATE, twai_node_enable(node));

    // Further links attach while the node is running
    config.tx_id = test_isotp_id(0x124);
    config.rx_id = test_isotp_id(0x124);
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &other));

    // Deleting one of two links leaves the node running
    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_ERR(ESP_ERR_INVALID_STATE, twai_node_enable(node));
    test_isotp_self_transfer(other, 64, 1);

    // Deleting the last link stops the node
    TEST_ESP_OK(esp_isotp_link_delete(other));
    TEST_ESP_ERR(ESP_ERR_INVALID_STATE, twai_node_disable(node));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("links on one node only see their own traffic", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_handle_t links[TEST_LINK_NUM];
    uint32_t received = 0;

    for (uint32_t i = 0; i < TEST_LINK_NUM; i++) {
        esp_isotp_link_config_t config = test_isotp_std_config(TEST_SELF_ID_BASE + i, TEST_SELF_ID_BASE + i, 64);

        TEST_ESP_OK(esp_isotp_new_link(node, &config, &links[i]));
    }

    // One distinct single-frame message per link
    for (uint32_t i = 0; i < TEST_LINK_NUM; i++) {
        s_tx[0] = (uint8_t)i;
        TEST_ESP_OK(esp_isotp_link_send(links[i], s_tx, 7));
    }
    // A standard identifier is not the same as an extended one of the same value
    uint8_t stranger[7] = { 0xEE, 0xEE, 0xEE, 0xEE, 0xEE, 0xEE, 0xEE };
    test_isotp_send_raw(node, TEST_SELF_ID_BASE, true, stranger, sizeof(stranger));

    for (uint32_t i = 0; i < TEST_LINK_NUM; i++) {
        test_isotp_read(links[i], s_rx, sizeof(s_rx), &received);
        TEST_ASSERT_EQUAL_UINT32(7, received);
        TEST_ASSERT_EQUAL_HEX8(i, s_rx[0]);
    }

    // Nothing else was delivered, in particular not the extended frame
    for (uint32_t i = 0; i < TEST_LINK_NUM; i++) {
        TEST_ESP_OK(test_isotp_pump(links[i], 20));
        TEST_ESP_ERR(ESP_ERR_NOT_FOUND, esp_isotp_link_receive(links[i], s_rx, sizeof(s_rx), &received));
    }

    for (uint32_t i = 0; i < TEST_LINK_NUM; i++) {
        TEST_ESP_OK(esp_isotp_link_delete(links[i]));
    }
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("single-frame messages of every length arrive", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    // 29-bit identifiers
    esp_isotp_link_config_t config = test_isotp_std_config(0x18DAF110, 0x18DAF110, 64);
    esp_isotp_link_handle_t link = NULL;

    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));
    for (uint32_t size = 1; size <= 7; size++) {
        test_isotp_self_transfer(link, size, (uint8_t)size);
    }

    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("multi-frame messages are reassembled intact", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x7E0, 0x7E0, TEST_MAX_MESSAGE);
    esp_isotp_link_handle_t link = NULL;
    static const uint32_t sizes[] = { 8, 9, 15, 16, 100 };
    int64_t start_us;
    uint32_t elapsed_ms;

    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));
    for (uint32_t i = 0; i < sizeof(sizes) / sizeof(sizes[0]); i++) {
        test_isotp_self_transfer(link, sizes[i], (uint8_t)(i + 1));
    }

    // The largest message goes over the default link without any gap: with one of 1 ms per frame it
    // would take about 600 ms
    start_us = esp_timer_get_time();
    test_isotp_self_transfer(link, TEST_MAX_MESSAGE, 0x5A);
    elapsed_ms = (uint32_t)((esp_timer_get_time() - start_us) / 1000);
    TEST_ASSERT_LESS_THAN_MESSAGE(450, elapsed_ms, "the default link kept a gap between the consecutive frames");

    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("a link that pads its frames carries its messages all the same", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x12B, 0x12B, 256);
    esp_isotp_link_handle_t link = NULL;
    // Single frames, and multi-frame messages whose last consecutive frame is short or fills the frame
    static const uint32_t sizes[] = { 1, 6, 7, 8, 14, 15, 20, 100 };

    // Every frame below 8 bytes goes out with 8, and the flow control frames do as well; the receiver
    // takes no notice of the padding
    config.tx_frame_padding = true;
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));
    for (uint32_t i = 0; i < sizeof(sizes) / sizeof(sizes[0]); i++) {
        test_isotp_self_transfer(link, sizes[i], (uint8_t)(0x60 + i));
    }

    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("a send-only link carries functional requests", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    // The tester asks all nodes on 0x7DF, and one of them listens there
    esp_isotp_link_config_t config = test_isotp_std_config(0x7DF, 0, 64);
    esp_isotp_link_handle_t functional = NULL;
    esp_isotp_link_handle_t listener = NULL;
    uint32_t received = 0;

    config.send_only = true;
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &functional));
    config = test_isotp_std_config(0x7E0, 0x7DF, 64);
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &listener));

    // Sent on the functional identifier, where the other link listens
    TEST_ESP_OK(esp_isotp_link_send(functional, (const uint8_t *)"query", 5));
    test_isotp_read(listener, s_rx, sizeof(s_rx), &received);
    TEST_ASSERT_EQUAL_UINT32(5, received);
    TEST_ASSERT_EQUAL_MEMORY("query", s_rx, 5);

    // The send-only link receives nothing of it, not even what comes back on its own identifier
    TEST_ESP_OK(esp_isotp_link_poll(functional));
    TEST_ESP_ERR(ESP_ERR_INVALID_STATE, esp_isotp_link_receive(functional, s_rx, sizeof(s_rx), &received));
    TEST_ESP_ERR(ESP_ERR_INVALID_STATE, esp_isotp_link_receive(functional, NULL, 0, &received));

    // Only single frames, whatever the transmit buffer holds: several nodes would answer a functional
    // multi-frame message with flow control frames for it, so a longer message is refused before
    // anything is sent
    test_isotp_fill(s_tx, 8, 0x5B);
    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_link_send(functional, s_tx, 8));
    TEST_ESP_OK(test_isotp_pump(listener, 20));
    TEST_ESP_ERR(ESP_ERR_NOT_FOUND, esp_isotp_link_receive(listener, s_rx, sizeof(s_rx), &received));
    TEST_ESP_OK(esp_isotp_link_send(functional, s_tx, 7));
    test_isotp_read(listener, s_rx, sizeof(s_rx), &received);
    TEST_ASSERT_EQUAL_UINT32(7, received);
    TEST_ASSERT_MESSAGE(test_isotp_matches(s_rx, 7, 0x5B), "the functional frame arrived altered");

    TEST_ESP_OK(esp_isotp_link_delete(functional));
    TEST_ESP_OK(esp_isotp_link_delete(listener));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("a send-only link ignores what comes back on its own identifier", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    // A send-only link configured like a self-receiving one, the identifier it sends on is its receive one
    esp_isotp_link_config_t config = test_isotp_std_config(0x7EA, 0x7EA, 7);
    esp_isotp_link_handle_t functional = NULL;
    esp_isotp_link_handle_t listener = NULL;
    uint32_t received = 0;
    uint8_t request[6] = { 'p', 'i', 'n', 'g', '!', '!' };

    config.send_only = true;
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &functional));

    // The frame comes back on the loopback and finds nobody waiting for it, the send-only link least of all
    TEST_ESP_OK(esp_isotp_link_send(functional, request, sizeof(request)));
    TEST_ESP_OK(test_isotp_pump(functional, 20));
    TEST_ESP_ERR(ESP_ERR_INVALID_STATE, esp_isotp_link_receive(functional, NULL, 0, &received));

    // A link that receives may take the identifier all the same
    config.send_only = false;
    config.rx_buffer_size = 64;
    config.tx_id = test_isotp_id(0x7EB);
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &listener));
    TEST_ESP_OK(esp_isotp_link_send(functional, request, sizeof(request)));
    test_isotp_read(listener, s_rx, sizeof(s_rx), &received);
    TEST_ASSERT_EQUAL_UINT32(sizeof(request), received);
    TEST_ASSERT_EQUAL_MEMORY(request, s_rx, sizeof(request));

    TEST_ESP_OK(esp_isotp_link_delete(functional));
    TEST_ESP_OK(esp_isotp_link_delete(listener));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("a send-only link neither takes nor blocks the identifier zero", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    // Identifier zero is a valid one to receive from
    esp_isotp_link_config_t config = test_isotp_std_config(0x7EB, 0, 64);
    esp_isotp_link_handle_t listener = NULL;
    esp_isotp_link_handle_t functional = NULL;
    uint32_t received = 0;
    uint8_t frame[6] = { 0x05, 'z', 'e', 'r', 'o', '!' };

    TEST_ESP_OK(esp_isotp_new_link(node, &config, &listener));

    // The send-only link joins after it and takes nothing away from it
    config.send_only = true;
    config.tx_id = test_isotp_id(0x7EA);
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &functional));
    test_isotp_send_raw(node, 0, false, frame, sizeof(frame));
    test_isotp_read(listener, s_rx, sizeof(s_rx), &received);
    TEST_ASSERT_EQUAL_UINT32(5, received);
    TEST_ASSERT_EQUAL_MEMORY("zero!", s_rx, 5);

    TEST_ESP_OK(esp_isotp_link_delete(functional));
    TEST_ESP_OK(esp_isotp_link_delete(listener));
    TEST_ESP_OK(twai_node_delete(node));

    // The other way round: a link may receive from identifier zero while a send-only link exists
    node = test_isotp_create_loopback_node();
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &functional));
    config.send_only = false;
    config.rx_id = test_isotp_id(0);
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &listener));
    test_isotp_send_raw(node, 0, false, frame, sizeof(frame));
    test_isotp_read(listener, s_rx, sizeof(s_rx), &received);
    TEST_ASSERT_EQUAL_UINT32(5, received);
    TEST_ASSERT_EQUAL_MEMORY("zero!", s_rx, 5);

    TEST_ESP_OK(esp_isotp_link_delete(functional));
    TEST_ESP_OK(esp_isotp_link_delete(listener));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("a send-only link needs no receive configuration and is never busy", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    // The tester talks to an ECU on 0x7E8, to all nodes on 0x7DF, and one node listens there
    esp_isotp_link_config_t config = test_isotp_std_config(0x7DF, 0x7DF, 7);
    esp_isotp_link_handle_t functional = NULL;
    esp_isotp_link_handle_t ecu = NULL;
    esp_isotp_link_handle_t listener = NULL;
    uint32_t received = 0;
    uint8_t request[6] = { 'h', 'e', 'l', 'l', 'o', '!' };

    // A send-only link receives nothing: its receive identifier is not looked at and its receive
    // buffer is not needed, while a receive callback contradicts it
    config.send_only = true;
    config.rx_id = (esp_isotp_can_id_t) {
        .id = 0x20000000, .extended = true
    };
    config.rx_buffer_size = 0;
    config.callbacks.on_received = test_isotp_on_rx_event;
    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_new_link(node, &config, &functional));
    config.callbacks.on_received = NULL;
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &functional));

    // It does not claim the identifier: links that receive may use it
    config = test_isotp_std_config(0x7E8, 0x7E8, 1024);
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &ecu));
    config = test_isotp_std_config(0x7E0, 0x7DF, 64);
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &listener));

    // The ECU link is busy with a multi-frame message, the send-only link is not
    test_isotp_fill(s_tx, 1000, 0x61);
    TEST_ESP_OK(esp_isotp_link_send(ecu, s_tx, 1000));
    TEST_ESP_ERR(ESP_ERR_NOT_FINISHED, esp_isotp_link_send(ecu, request, sizeof(request)));
    TEST_ESP_OK(esp_isotp_link_send(functional, request, sizeof(request)));
    test_isotp_read(listener, s_rx, sizeof(s_rx), &received);
    TEST_ASSERT_EQUAL_UINT32(sizeof(request), received);
    TEST_ASSERT_EQUAL_MEMORY(request, s_rx, sizeof(request));

    // The transmission of the ECU link was not disturbed
    test_isotp_read(ecu, s_rx, sizeof(s_rx), &received);
    TEST_ASSERT_EQUAL_UINT32(1000, received);
    TEST_ASSERT_MESSAGE(test_isotp_matches(s_rx, received, 0x61), "the message in flight arrived altered");

    TEST_ESP_OK(esp_isotp_link_delete(functional));
    TEST_ESP_OK(esp_isotp_link_delete(ecu));
    TEST_ESP_OK(esp_isotp_link_delete(listener));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("callbacks deliver messages and allow replying", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x123, 0x123, 512);
    test_isotp_callback_ctx_t ctx = { 0 };
    esp_isotp_link_handle_t link = NULL;
    uint32_t received = 0;
    int64_t deadline_us = test_isotp_deadline(TEST_TIMEOUT_MS);

    config.callbacks.on_received = test_isotp_on_rx;
    config.callbacks.on_sent = test_isotp_on_tx;
    config.user_data = &ctx;
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));

    // With a callback the messages are delivered there only, dropping them is not offered either
    TEST_ESP_ERR(ESP_ERR_INVALID_STATE, esp_isotp_link_receive(link, s_rx, sizeof(s_rx), &received));
    TEST_ESP_ERR(ESP_ERR_INVALID_STATE, esp_isotp_link_receive(link, NULL, 0, &received));

    test_isotp_fill(s_tx, 300, 0x5A);
    TEST_ESP_OK(esp_isotp_link_send(link, s_tx, 300));
    // The message and the reply sent from the callback, both received and transmitted
    while (ctx.rx_count < 2 || ctx.tx_count < 2) {
        TEST_ESP_OK(esp_isotp_link_poll(link));
        vTaskDelay(pdMS_TO_TICKS(1));
        TEST_ASSERT_MESSAGE(esp_timer_get_time() < deadline_us, "callbacks were not invoked in time");
    }

    TEST_ASSERT_EQUAL_UINT32(2, ctx.tx_count);
    TEST_ASSERT_EQUAL_UINT32(2, ctx.rx_count);
    TEST_ASSERT_EQUAL_UINT32(300, ctx.rx_sizes[0]);
    TEST_ASSERT_EQUAL_UINT32(2, ctx.rx_sizes[1]);

    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("send reports a busy link and an oversized payload", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x123, 0x123, 1024);
    esp_isotp_link_handle_t link = NULL;
    uint32_t received = 0;

    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));

    test_isotp_fill(s_tx, 400, 0x11);
    TEST_ESP_OK(esp_isotp_link_send(link, s_tx, 400));
    TEST_ESP_ERR(ESP_ERR_NOT_FINISHED, esp_isotp_link_send(link, s_tx, 400));
    TEST_ESP_ERR(ESP_ERR_NO_MEM, esp_isotp_link_send(link, s_tx, 1025));

    // The message in flight is not disturbed
    test_isotp_read(link, s_rx, sizeof(s_rx), &received);
    TEST_ASSERT_EQUAL_UINT32(400, received);
    TEST_ASSERT_MESSAGE(test_isotp_matches(s_rx, received, 0x11), "received payload differs from the sent one");

    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("transmission times out without flow control", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x200, 0x201, 256);
    esp_isotp_link_handle_t link = NULL;
    int64_t start_us;
    int64_t elapsed_ms;

    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));

    // Nobody answers the first frame
    test_isotp_fill(s_tx, 64, 0x22);
    TEST_ESP_OK(esp_isotp_link_send(link, s_tx, 64));
    start_us = esp_timer_get_time();
    TEST_ASSERT_EQUAL(ESP_ERR_TIMEOUT, test_isotp_pump_until_error(link, TEST_TIMEOUT_MS));
    elapsed_ms = (esp_timer_get_time() - start_us) / 1000;
    TEST_ASSERT_GREATER_OR_EQUAL((ESP_ISOTP_DEFAULT_RESPONSE_TIMEOUT_US / 1000) - 20, elapsed_ms);

    // Reported once, then the link is idle again
    TEST_ESP_OK(test_isotp_pump(link, 20));
    test_isotp_fill(s_tx, 7, 0x33);
    TEST_ESP_OK(esp_isotp_link_send(link, s_tx, 7));

    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("reception aborts on a wrong sequence number", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x123, 0x123, 64);
    esp_isotp_link_handle_t link = NULL;
    uint8_t stray_consecutive[8] = { 0x21, 7, 8, 9, 10, 11, 12, 13 };
    uint8_t first_frame[8] = { 0x10, 0x14, 1, 2, 3, 4, 5, 6 };
    uint8_t bad_consecutive[8] = { 0x22, 7, 8, 9, 10, 11, 12, 13 };

    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));

    // A consecutive frame with nobody sending is ignored
    test_isotp_send_raw(node, 0x123, false, stray_consecutive, sizeof(stray_consecutive));
    TEST_ESP_OK(test_isotp_pump(link, 20));

    // 20 bytes are announced, but the next frame carries sequence number 2
    test_isotp_send_raw(node, 0x123, false, first_frame, sizeof(first_frame));
    test_isotp_send_raw(node, 0x123, false, bad_consecutive, sizeof(bad_consecutive));
    TEST_ASSERT_EQUAL(ESP_ERR_INVALID_RESPONSE, test_isotp_pump_until_error(link, TEST_TIMEOUT_MS));

    // The link recovers
    test_isotp_self_transfer(link, 30, 0x44);

    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("message larger than the receive buffer is refused", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x123, 0x123, 16);
    esp_isotp_link_handle_t link = NULL;
    uint8_t first_frame[8] = { 0x10, 0x20, 1, 2, 3, 4, 5, 6 };

    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));

    test_isotp_send_raw(node, 0x123, false, first_frame, sizeof(first_frame));
    TEST_ASSERT_EQUAL(ESP_ERR_NO_MEM, test_isotp_pump_until_error(link, TEST_TIMEOUT_MS));

    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("receive queue overflow is reported", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x123, 0x123, 256);
    esp_isotp_link_handle_t link = NULL;
    uint8_t frame[8] = { 0x10, 0xC8, 1, 2, 3, 4, 5, 6 };

    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));

    // A message arrives without being serviced: more frames than the link can queue
    test_isotp_send_raw(node, 0x123, false, frame, sizeof(frame));
    for (uint32_t i = 0; i < 96; i++) {
        frame[0] = (uint8_t)(0x20 | ((i + 1) % 16));
        test_isotp_send_raw(node, 0x123, false, frame, sizeof(frame));
    }
    TEST_ASSERT_EQUAL(ESP_ERR_NO_MEM, test_isotp_pump(link, 5));

    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("pending message is kept until it is read", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x123, 0x123, 64);
    esp_isotp_link_handle_t link = NULL;
    uint32_t received = 0;
    uint8_t first[6] = { 0x05, 'f', 'i', 'r', 's', 't' };
    uint8_t second[7] = { 0x06, 's', 'e', 'c', 'o', 'n', 'd' };

    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));

    test_isotp_send_raw(node, 0x123, false, first, sizeof(first));
    test_isotp_send_raw(node, 0x123, false, second, sizeof(second));

    // The second message waits until the first one has been read, however often the link is serviced
    TEST_ESP_OK(esp_isotp_link_poll(link));
    TEST_ESP_OK(esp_isotp_link_poll(link));
    TEST_ESP_OK(esp_isotp_link_poll(link));
    TEST_ESP_OK(esp_isotp_link_receive(link, s_rx, sizeof(s_rx), &received));
    TEST_ASSERT_EQUAL_UINT32(5, received);
    TEST_ASSERT_EQUAL_MEMORY("first", s_rx, 5);

    TEST_ESP_OK(esp_isotp_link_poll(link));
    TEST_ESP_OK(esp_isotp_link_receive(link, s_rx, sizeof(s_rx), &received));
    TEST_ASSERT_EQUAL_UINT32(6, received);
    TEST_ASSERT_EQUAL_MEMORY("second", s_rx, 6);
    TEST_ESP_ERR(ESP_ERR_NOT_FOUND, esp_isotp_link_receive(link, s_rx, sizeof(s_rx), &received));

    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("pending message does not stall a transmission", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    // The ECU listens on 0x7E8 and answers on 0x7E9, the tester sends on 0x7E8 and listens on 0x7E9
    esp_isotp_link_config_t config = test_isotp_std_config(0x7E9, 0x7E8, 256);
    esp_isotp_link_handle_t ecu = NULL;
    esp_isotp_link_handle_t tester = NULL;
    uint32_t received = 0;
    int64_t deadline_us = test_isotp_deadline(TEST_TIMEOUT_MS);
    uint8_t note[6] = { 0x05, 'n', 'o', 't', 'e', '!' };

    TEST_ESP_OK(esp_isotp_new_link(node, &config, &ecu));
    config.tx_id = test_isotp_id(0x7E8);
    config.rx_id = test_isotp_id(0x7E9);
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &tester));

    // A request goes to the identifier the ECU listens to, and a short message for the tester
    // arrives before the flow control frames of the ECU do
    test_isotp_fill(s_tx, 40, 0x55);
    TEST_ESP_OK(esp_isotp_link_send(tester, s_tx, 40));
    test_isotp_send_raw(node, 0x7E9, false, note, sizeof(note));

    // The unread message must not hold the transmission up
    while (esp_isotp_link_receive(ecu, s_rx, sizeof(s_rx), &received) != ESP_OK) {
        TEST_ESP_OK(esp_isotp_link_poll(tester));
        TEST_ESP_OK(esp_isotp_link_poll(ecu));
        vTaskDelay(pdMS_TO_TICKS(1));
        TEST_ASSERT_MESSAGE(esp_timer_get_time() < deadline_us, "request did not reach the ECU");
    }
    TEST_ASSERT_EQUAL_UINT32(40, received);
    TEST_ASSERT_MESSAGE(test_isotp_matches(s_rx, received, 0x55), "request arrived altered");

    // The note was kept all along
    TEST_ESP_OK(esp_isotp_link_receive(tester, s_rx, sizeof(s_rx), &received));
    TEST_ASSERT_EQUAL_UINT32(5, received);
    TEST_ASSERT_EQUAL_MEMORY("note!", s_rx, 5);

    TEST_ESP_OK(esp_isotp_link_delete(ecu));
    TEST_ESP_OK(esp_isotp_link_delete(tester));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("a message longer than the buffer is kept and reported", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x123, 0x123, 256);
    esp_isotp_link_handle_t link = NULL;
    uint32_t received = 0;

    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));

    test_isotp_fill(s_tx, 100, 0x77);
    TEST_ESP_OK(esp_isotp_link_send(link, s_tx, 100));

    // Service the link until the message has arrived
    int64_t deadline_us = test_isotp_deadline(TEST_TIMEOUT_MS);
    esp_err_t err;
    while ((err = esp_isotp_link_receive(link, s_rx, 40, &received)) == ESP_ERR_NOT_FOUND) {
        TEST_ESP_OK(esp_isotp_link_poll(link));
        vTaskDelay(pdMS_TO_TICKS(1));
        TEST_ASSERT_MESSAGE(esp_timer_get_time() < deadline_us, "message was not received in time");
    }

    // A buffer of 40 bytes is too short: nothing is copied, the length is reported, the message stays
    TEST_ESP_ERR(ESP_ERR_INVALID_SIZE, err);
    TEST_ASSERT_EQUAL_UINT32(100, received);
    TEST_ESP_OK(esp_isotp_link_poll(link));
    TEST_ESP_ERR(ESP_ERR_INVALID_SIZE, esp_isotp_link_receive(link, s_rx, 40, &received));

    // With a buffer that fits, the whole message is handed over and consumed
    TEST_ESP_OK(esp_isotp_link_receive(link, s_rx, sizeof(s_rx), &received));
    TEST_ASSERT_EQUAL_UINT32(100, received);
    TEST_ASSERT_MESSAGE(test_isotp_matches(s_rx, 100, 0x77), "the received message differs");
    TEST_ESP_ERR(ESP_ERR_NOT_FOUND, esp_isotp_link_receive(link, s_rx, sizeof(s_rx), &received));

    // The link carries on
    test_isotp_self_transfer(link, 64, 0x88);

    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("a message can be dropped instead of read", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x127, 0x127, 256);
    esp_isotp_link_handle_t link = NULL;
    uint32_t received = 0;
    uint8_t first[6] = { 0x05, 'f', 'i', 'r', 's', 't' };
    uint8_t second[7] = { 0x06, 's', 'e', 'c', 'o', 'n', 'd' };

    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));

    // Nothing to drop, and a buffer of zero length is no way to fetch a message
    TEST_ESP_ERR(ESP_ERR_NOT_FOUND, esp_isotp_link_receive(link, NULL, 0, &received));
    TEST_ASSERT_EQUAL_UINT32(0, received);
    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_link_receive(link, s_rx, 0, &received));

    test_isotp_send_raw(node, 0x127, false, first, sizeof(first));
    test_isotp_send_raw(node, 0x127, false, second, sizeof(second));
    TEST_ESP_OK(esp_isotp_link_poll(link));

    // The first message is dropped without any buffer; its length is still told
    TEST_ESP_OK(esp_isotp_link_receive(link, NULL, 0, &received));
    TEST_ASSERT_EQUAL_UINT32(5, received);
    TEST_ESP_ERR(ESP_ERR_NOT_FOUND, esp_isotp_link_receive(link, s_rx, sizeof(s_rx), &received));

    // The second message was kept and arrives with the next poll
    TEST_ESP_OK(esp_isotp_link_poll(link));
    TEST_ESP_OK(esp_isotp_link_receive(link, s_rx, sizeof(s_rx), &received));
    TEST_ASSERT_EQUAL_UINT32(6, received);
    TEST_ASSERT_EQUAL_MEMORY("second", s_rx, 6);
    TEST_ESP_ERR(ESP_ERR_NOT_FOUND, esp_isotp_link_receive(link, NULL, 0, &received));

    // A multi-frame message the application has no buffer for is dropped the same way
    test_isotp_fill(s_tx, 100, 0x78);
    TEST_ESP_OK(esp_isotp_link_send(link, s_tx, 100));
    int64_t deadline_us = test_isotp_deadline(TEST_TIMEOUT_MS);
    esp_err_t err;
    while ((err = esp_isotp_link_receive(link, s_rx, 40, &received)) == ESP_ERR_NOT_FOUND) {
        TEST_ESP_OK(esp_isotp_link_poll(link));
        vTaskDelay(pdMS_TO_TICKS(1));
        TEST_ASSERT_MESSAGE(esp_timer_get_time() < deadline_us, "message was not received in time");
    }
    TEST_ESP_ERR(ESP_ERR_INVALID_SIZE, err);
    TEST_ESP_OK(esp_isotp_link_receive(link, NULL, 0, &received));
    TEST_ASSERT_EQUAL_UINT32(100, received);

    // The link is free again
    test_isotp_self_transfer(link, 64, 0x79);

    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("a link cannot be deleted or serviced from its own callback", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x125, 0x125, 64);
    test_isotp_delete_ctx_t ctx = { .delete_result = ESP_OK, .poll_result = ESP_OK };
    esp_isotp_link_handle_t link = NULL;
    int64_t deadline_us = test_isotp_deadline(TEST_TIMEOUT_MS);

    config.callbacks.on_received = test_isotp_on_rx_delete;
    config.callbacks.on_sent = test_isotp_on_tx_delete;
    config.user_data = &ctx;
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));

    // The core is in the middle of the link while the callbacks run, the
    // transmit callback even nested in the receive callback
    test_isotp_fill(s_tx, 7, 1);
    TEST_ESP_OK(esp_isotp_link_send(link, s_tx, 7));
    while (ctx.rx_count < 2) {
        TEST_ESP_OK(esp_isotp_link_poll(link));
        vTaskDelay(pdMS_TO_TICKS(1));
        TEST_ASSERT_MESSAGE(esp_timer_get_time() < deadline_us, "callbacks were not invoked in time");
    }
    TEST_ESP_ERR(ESP_ERR_INVALID_STATE, ctx.delete_result);
    TEST_ESP_ERR(ESP_ERR_INVALID_STATE, ctx.poll_result);

    // The link survived and works
    ctx.delete_result = ESP_OK;
    ctx.poll_result = ESP_OK;
    test_isotp_fill(s_tx, 7, 2);
    TEST_ESP_OK(esp_isotp_link_send(link, s_tx, 7));
    TEST_ESP_OK(test_isotp_pump(link, 20));
    TEST_ESP_ERR(ESP_ERR_INVALID_STATE, ctx.delete_result);
    TEST_ESP_ERR(ESP_ERR_INVALID_STATE, ctx.poll_result);

    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("a reception cut short by another message is reported", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x123, 0x123, 64);
    esp_isotp_link_handle_t link = NULL;
    uint32_t received = 0;
    uint8_t first_frame[8] = { 0x10, 0x14, 1, 2, 3, 4, 5, 6 };
    uint8_t stray[6] = { 0x05, 's', 't', 'r', 'a', 'y' };

    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));

    // 20 bytes are announced, but a single frame arrives before the consecutive frames
    test_isotp_send_raw(node, 0x123, false, first_frame, sizeof(first_frame));
    test_isotp_send_raw(node, 0x123, false, stray, sizeof(stray));
    TEST_ASSERT_EQUAL(ESP_ERR_INVALID_RESPONSE, esp_isotp_link_poll(link));

    // The message that cut the reception short is delivered
    TEST_ESP_OK(esp_isotp_link_receive(link, s_rx, sizeof(s_rx), &received));
    TEST_ASSERT_EQUAL_UINT32(5, received);
    TEST_ASSERT_EQUAL_MEMORY("stray", s_rx, 5);
    TEST_ESP_ERR(ESP_ERR_NOT_FOUND, esp_isotp_link_receive(link, s_rx, sizeof(s_rx), &received));

    // Reported once, the link carries on
    TEST_ESP_OK(test_isotp_pump(link, 20));
    test_isotp_self_transfer(link, 30, 0x99);

    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("a message that replaces a reception in progress is reported at once", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x124, 0x124, 64);
    esp_isotp_link_handle_t link = NULL;
    uint32_t received = 0;
    uint8_t first_frame[8] = { 0x10, 0x1E, 1, 2, 3, 4, 5, 6 };    // 30 bytes announced
    uint8_t shorter[8] = { 0x10, 0x0E, 1, 2, 3, 4, 5, 6 };        // 14 bytes, announced by another first frame
    uint8_t consecutive[8] = { 0x21, 7, 8, 9, 10, 11, 12, 13 };
    uint8_t last[2] = { 0x22, 14 };

    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));

    // The first message is abandoned as soon as the second one starts
    test_isotp_send_raw(node, 0x124, false, first_frame, sizeof(first_frame));
    TEST_ESP_OK(esp_isotp_link_poll(link));
    test_isotp_send_raw(node, 0x124, false, shorter, sizeof(shorter));
    TEST_ASSERT_EQUAL(ESP_ERR_INVALID_RESPONSE, esp_isotp_link_poll(link));

    // The second message is delivered without a second report
    test_isotp_send_raw(node, 0x124, false, consecutive, sizeof(consecutive));
    test_isotp_send_raw(node, 0x124, false, last, sizeof(last));
    TEST_ESP_OK(esp_isotp_link_poll(link));
    TEST_ESP_OK(esp_isotp_link_receive(link, s_rx, sizeof(s_rx), &received));
    TEST_ASSERT_EQUAL_UINT32(14, received);
    TEST_ASSERT_EQUAL_MEMORY(shorter + 2, s_rx, 6);
    TEST_ASSERT_EQUAL_MEMORY(consecutive + 1, s_rx + 6, 7);
    TEST_ASSERT_EQUAL_UINT8(14, s_rx[13]);
    TEST_ESP_ERR(ESP_ERR_NOT_FOUND, esp_isotp_link_receive(link, s_rx, sizeof(s_rx), &received));

    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("every message that does not fit is reported", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    // Five bytes fit into a frame, but not into a receive buffer of four bytes
    esp_isotp_link_config_t config = test_isotp_std_config(0x125, 0x125, 4);
    test_isotp_events_ctx_t ctx = { 0 };
    esp_isotp_link_handle_t link = NULL;
    uint8_t single[6] = { 0x05, 1, 2, 3, 4, 5 };
    uint8_t first_frame[8] = { 0x10, 0x20, 1, 2, 3, 4, 5, 6 };    // 32 bytes announced

    // With the error callback
    config.callbacks.on_error = test_isotp_on_error;
    config.user_data = &ctx;
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));
    for (uint32_t i = 0; i < 3; i++) {
        test_isotp_send_raw(node, 0x125, false, single, sizeof(single));
        TEST_ESP_OK(esp_isotp_link_poll(link));
    }
    TEST_ASSERT_EQUAL_UINT32(3, ctx.error_count);
    TEST_ASSERT_EQUAL(ESP_ERR_NO_MEM, ctx.errors[0].error);
    TEST_ASSERT_FALSE(ctx.errors[0].transmitting);
    TEST_ESP_OK(esp_isotp_link_delete(link));

    // Without it, by the poll of every single one
    config = test_isotp_std_config(0x126, 0x126, 16);
    config.callbacks = (esp_isotp_link_event_callbacks_t) {
        0
    };
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));
    for (uint32_t i = 0; i < 3; i++) {
        test_isotp_send_raw(node, 0x126, false, first_frame, sizeof(first_frame));
        TEST_ASSERT_EQUAL(ESP_ERR_NO_MEM, esp_isotp_link_poll(link));
    }
    // Nothing is left behind once a message fits again
    test_isotp_self_transfer(link, 7, 0x51);

    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("standard and extended identifiers of the same value are different links", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_config((esp_isotp_can_id_t) {
        .id = 0x100
    }, (esp_isotp_can_id_t) {
        .id = 0x100
    }, 64);
    esp_isotp_link_handle_t standard = NULL;
    esp_isotp_link_handle_t extended = NULL;
    uint32_t received = 0;
    uint8_t first[6] = { 0x05, 'f', 'i', 'r', 's', 't' };
    uint8_t other[6] = { 0x05, 'o', 't', 'h', 'e', 'r' };

    TEST_ESP_OK(esp_isotp_new_link(node, &config, &standard));
    config.tx_id.extended = true;
    config.rx_id.extended = true;
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &extended));

    // The same value in the two frame formats, each link sees its frames only
    test_isotp_send_raw(node, 0x100, false, first, sizeof(first));
    test_isotp_send_raw(node, 0x100, true, other, sizeof(other));
    test_isotp_read(standard, s_rx, sizeof(s_rx), &received);
    TEST_ASSERT_EQUAL_UINT32(5, received);
    TEST_ASSERT_EQUAL_MEMORY("first", s_rx, 5);
    test_isotp_read(extended, s_rx, sizeof(s_rx), &received);
    TEST_ASSERT_EQUAL_UINT32(5, received);
    TEST_ASSERT_EQUAL_MEMORY("other", s_rx, 5);
    TEST_ESP_ERR(ESP_ERR_NOT_FOUND, esp_isotp_link_receive(standard, s_rx, sizeof(s_rx), &received));
    TEST_ESP_ERR(ESP_ERR_NOT_FOUND, esp_isotp_link_receive(extended, s_rx, sizeof(s_rx), &received));

    // What a link sends keeps its format and comes back on the same link
    test_isotp_self_transfer(standard, 20, 1);
    test_isotp_self_transfer(extended, 20, 2);

    TEST_ESP_OK(esp_isotp_link_delete(standard));
    TEST_ESP_OK(esp_isotp_link_delete(extended));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("identifiers and protocol parameters out of range are rejected", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x101, 0x101, 32);
    esp_isotp_link_config_t bad = config;
    esp_isotp_link_handle_t link = NULL;

    // 0x800 does not fit an 11-bit identifier, 0x20000000 does not fit a 29-bit one
    bad.tx_id.id = 0x800;
    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_new_link(node, &bad, &link));
    bad = config;
    bad.rx_id.id = 0x800;
    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_new_link(node, &bad, &link));
    bad = config;
    bad.rx_id = (esp_isotp_can_id_t) {
        .id = 0x20000000, .extended = true
    };
    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_new_link(node, &bad, &link));

    // Block size and wait frames take 8 bits on the bus, STmin reaches to 127 ms, a deadline has to stay below 2^31
    esp_isotp_link_params_t params = { 0 };
    bad = config;
    bad.params = &params;
    params.block_size = 256;
    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_new_link(node, &bad, &link));
    params.block_size = 8;
    params.max_wait_frames = 256;
    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_new_link(node, &bad, &link));
    params.max_wait_frames = 1;
    params.st_min_us = 127001;
    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_new_link(node, &bad, &link));
    params.st_min_us = 1000;
    params.response_timeout_us = 0x80000000;
    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_new_link(node, &bad, &link));
    params.response_timeout_us = 0;    // a link would never give its peer up
    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_new_link(node, &bad, &link));
    TEST_ASSERT_NULL(link);

    // The first rejected call did not leave a binding behind
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));
    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("events report received and sent messages", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x150, 0x150, 512);
    test_isotp_events_ctx_t ctx = { 0 };
    esp_isotp_link_handle_t link = NULL;
    uint32_t received = 0;

    config.callbacks.on_received = test_isotp_on_rx_event;
    config.callbacks.on_sent = test_isotp_on_sent;
    config.user_data = &ctx;
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));

    // With the callback the messages are delivered there only
    TEST_ESP_ERR(ESP_ERR_INVALID_STATE, esp_isotp_link_receive(link, s_rx, sizeof(s_rx), &received));

    // A single frame is sent by the send call itself, and received by the next polls
    test_isotp_fill(s_tx, 5, 0x31);
    TEST_ESP_OK(esp_isotp_link_send(link, s_tx, 5));
    TEST_ASSERT_EQUAL_UINT32(1, ctx.sent_count);
    TEST_ASSERT_EQUAL_UINT32(0, ctx.rx_count);
    test_isotp_pump_until(link, &ctx.rx_count, 1);

    // A multi-frame message is sent as well as received by the polls
    test_isotp_fill(s_tx, 300, 0x32);
    TEST_ESP_OK(esp_isotp_link_send(link, s_tx, 300));
    TEST_ASSERT_EQUAL_UINT32(1, ctx.sent_count);
    test_isotp_pump_until(link, &ctx.rx_count, 2);

    TEST_ASSERT_EQUAL_UINT32(2, ctx.sent_count);
    TEST_ASSERT_EQUAL_UINT32(5, ctx.sent_sizes[0]);
    TEST_ASSERT_EQUAL_UINT32(300, ctx.sent_sizes[1]);
    TEST_ASSERT_EQUAL_UINT32(5, ctx.rx_sizes[0]);
    TEST_ASSERT_EQUAL_UINT32(300, ctx.rx_sizes[1]);
    TEST_ASSERT_EQUAL_UINT32(0, ctx.error_count);

    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("errors go to the error callback once, with their direction", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x160, 0x161, 256);
    test_isotp_events_ctx_t ctx = { 0 };
    esp_isotp_link_handle_t link = NULL;
    uint8_t first_frame[8] = { 0x10, 0x14, 1, 2, 3, 4, 5, 6 };

    config.callbacks.on_error = test_isotp_on_error;
    config.user_data = &ctx;
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));

    // Nobody answers the first frame: the transmission times out
    test_isotp_fill(s_tx, 64, 0x41);
    TEST_ESP_OK(esp_isotp_link_send(link, s_tx, 64));
    test_isotp_pump_until(link, &ctx.error_count, 1);
    TEST_ASSERT_EQUAL(ESP_ERR_TIMEOUT, ctx.errors[0].error);
    TEST_ASSERT_TRUE(ctx.errors[0].transmitting);

    // Reported exactly once, and not by the poll as well
    TEST_ESP_OK(test_isotp_pump(link, 20));
    TEST_ASSERT_EQUAL_UINT32(1, ctx.error_count);

    // A reception that stalls is reported the same way, as a reception
    test_isotp_send_raw(node, 0x161, false, first_frame, sizeof(first_frame));
    test_isotp_pump_until(link, &ctx.error_count, 2);
    TEST_ASSERT_EQUAL(ESP_ERR_TIMEOUT, ctx.errors[1].error);
    TEST_ASSERT_FALSE(ctx.errors[1].transmitting);

    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("a link pulls its messages and gets its errors pushed", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x163, 0x163, 256);
    test_isotp_events_ctx_t ctx = { 0 };
    esp_isotp_link_handle_t link = NULL;
    uint8_t first_frame[8] = { 0x10, 0x14, 1, 2, 3, 4, 5, 6 };

    // No callback for received messages, one for errors
    config.callbacks.on_error = test_isotp_on_error;
    config.user_data = &ctx;
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));

    test_isotp_send_raw(node, 0x163, false, first_frame, sizeof(first_frame));
    test_isotp_pump_until(link, &ctx.error_count, 1);
    TEST_ASSERT_EQUAL(ESP_ERR_TIMEOUT, ctx.errors[0].error);
    TEST_ASSERT_FALSE(ctx.errors[0].transmitting);

    // Messages are still there to be fetched
    test_isotp_self_transfer(link, 48, 0x52);

    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("the response timeout is set per link", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    uint32_t short_timeout_us = ESP_ISOTP_DEFAULT_RESPONSE_TIMEOUT_US / 4;
    esp_isotp_link_config_t config = test_isotp_std_config(0x170, 0x171, 256);
    esp_isotp_link_handle_t quick = NULL;
    esp_isotp_link_handle_t slow = NULL;
    int64_t start_us;
    uint32_t quick_ms;
    uint32_t slow_ms;

    esp_isotp_link_params_t params = {
        .block_size = ESP_ISOTP_DEFAULT_BLOCK_SIZE,
        .st_min_us = ESP_ISOTP_DEFAULT_ST_MIN_US,
        .max_wait_frames = ESP_ISOTP_DEFAULT_MAX_WAIT_FRAMES,
        .response_timeout_us = short_timeout_us,
    };

    config.params = &params;
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &quick));
    config = test_isotp_std_config(0x172, 0x173, 256);
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &slow));

    // Nobody answers either first frame; the links give up after their own timeout
    test_isotp_fill(s_tx, 64, 0x61);
    TEST_ESP_OK(esp_isotp_link_send(quick, s_tx, 64));
    start_us = esp_timer_get_time();
    TEST_ASSERT_EQUAL(ESP_ERR_TIMEOUT, test_isotp_pump_until_error(quick, TEST_TIMEOUT_MS));
    quick_ms = (esp_timer_get_time() - start_us) / 1000;

    TEST_ESP_OK(esp_isotp_link_send(slow, s_tx, 64));
    start_us = esp_timer_get_time();
    TEST_ASSERT_EQUAL(ESP_ERR_TIMEOUT, test_isotp_pump_until_error(slow, TEST_TIMEOUT_MS));
    slow_ms = (esp_timer_get_time() - start_us) / 1000;

    TEST_ASSERT_GREATER_OR_EQUAL_MESSAGE(short_timeout_us / 1000 - 10, quick_ms, "the link gave up before its timeout");
    TEST_ASSERT_LESS_THAN_MESSAGE(ESP_ISOTP_DEFAULT_RESPONSE_TIMEOUT_US / 1000 - 20, quick_ms, "the link waited for the default timeout");
    TEST_ASSERT_GREATER_OR_EQUAL_MESSAGE(ESP_ISOTP_DEFAULT_RESPONSE_TIMEOUT_US / 1000 - 20, slow_ms, "the default link gave up early");

    TEST_ESP_OK(esp_isotp_link_delete(quick));
    TEST_ESP_OK(esp_isotp_link_delete(slow));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("the wait frame limit is set per link", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x180, 0x181, 256);
    esp_isotp_link_handle_t patient = NULL;
    esp_isotp_link_handle_t strict = NULL;
    uint8_t wait_frame[8] = { 0x31, 0x00, 0 };

    esp_isotp_link_params_t params = {
        .block_size = ESP_ISOTP_DEFAULT_BLOCK_SIZE,
        .st_min_us = ESP_ISOTP_DEFAULT_ST_MIN_US,
        .response_timeout_us = ESP_ISOTP_DEFAULT_RESPONSE_TIMEOUT_US,
        .max_wait_frames = 2,
    };

    config.params = &params;
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &patient));
    config = test_isotp_std_config(0x182, 0x183, 256);
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &strict));

    // Both first frames are left waiting for flow control
    test_isotp_fill(s_tx, 64, 0x71);
    TEST_ESP_OK(esp_isotp_link_send(patient, s_tx, 64));
    TEST_ESP_OK(esp_isotp_link_send(strict, s_tx, 64));

    // Flow control "wait" on the identifier each link receives from
    test_isotp_send_raw(node, 0x181, false, wait_frame, sizeof(wait_frame));
    TEST_ESP_OK(esp_isotp_link_poll(patient));
    test_isotp_send_raw(node, 0x183, false, wait_frame, sizeof(wait_frame));
    TEST_ESP_OK(esp_isotp_link_poll(strict));

    // The second wait frame is one too many for the default limit of one
    test_isotp_send_raw(node, 0x181, false, wait_frame, sizeof(wait_frame));
    TEST_ESP_OK(esp_isotp_link_poll(patient));
    test_isotp_send_raw(node, 0x183, false, wait_frame, sizeof(wait_frame));
    TEST_ASSERT_EQUAL(ESP_ERR_INVALID_RESPONSE, esp_isotp_link_poll(strict));

    // The third one is one too many for a limit of two
    test_isotp_send_raw(node, 0x181, false, wait_frame, sizeof(wait_frame));
    TEST_ASSERT_EQUAL(ESP_ERR_INVALID_RESPONSE, esp_isotp_link_poll(patient));

    TEST_ESP_OK(esp_isotp_link_delete(patient));
    TEST_ESP_OK(esp_isotp_link_delete(strict));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("a block size and an STmin of zero reach the bus as they are", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x128, 0x128, TEST_MAX_MESSAGE);
    esp_isotp_link_handle_t link = NULL;
    esp_isotp_link_handle_t paced = NULL;
    int64_t start_us;
    uint32_t elapsed_ms;
    uint32_t paced_ms;

    // Neither value is replaced by a default: no further flow control frame and no gap
    esp_isotp_link_params_t params = {
        .block_size = 0,
        .st_min_us = 0,
        .response_timeout_us = ESP_ISOTP_DEFAULT_RESPONSE_TIMEOUT_US,
        .max_wait_frames = ESP_ISOTP_DEFAULT_MAX_WAIT_FRAMES,
    };

    config.params = &params;
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));

    // The same message over a link that asks for a gap of 1 ms between its consecutive frames
    esp_isotp_link_params_t pacing = {
        .block_size = ESP_ISOTP_DEFAULT_BLOCK_SIZE,
        .st_min_us = 1000,
        .response_timeout_us = ESP_ISOTP_DEFAULT_RESPONSE_TIMEOUT_US,
        .max_wait_frames = ESP_ISOTP_DEFAULT_MAX_WAIT_FRAMES,
    };

    config = test_isotp_std_config(0x129, 0x129, TEST_MAX_MESSAGE);
    config.params = &pacing;
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &paced));

    // A 4095 byte message takes about 600 ms with a gap of 1 ms per frame, and far less without any
    start_us = esp_timer_get_time();
    test_isotp_self_transfer(paced, TEST_MAX_MESSAGE, 0x5B);
    paced_ms = (uint32_t)((esp_timer_get_time() - start_us) / 1000);
    TEST_ASSERT_GREATER_OR_EQUAL_MESSAGE(500, paced_ms, "the STmin of the link was not kept");

    start_us = esp_timer_get_time();
    test_isotp_self_transfer(link, TEST_MAX_MESSAGE, 0x5A);
    elapsed_ms = (uint32_t)((esp_timer_get_time() - start_us) / 1000);
    TEST_ASSERT_LESS_THAN_MESSAGE(450, elapsed_ms, "the link kept a gap between the consecutive frames");

    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(esp_isotp_link_delete(paced));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("link can be deleted during a transmission", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x130, 0x130, TEST_MAX_MESSAGE);
    esp_isotp_link_handle_t link = NULL;
    esp_isotp_link_handle_t other = NULL;

    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));
    config.tx_id = test_isotp_id(0x131);
    config.rx_id = test_isotp_id(0x131);
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &other));

    // The frames already queued are left to the driver, the rest of the message is dropped
    test_isotp_fill(s_tx, 2000, 0x66);
    TEST_ESP_OK(esp_isotp_link_send(link, s_tx, 2000));
    TEST_ESP_OK(esp_isotp_link_poll(link));
    TEST_ESP_OK(esp_isotp_link_delete(link));

    // The node keeps serving the remaining link
    test_isotp_self_transfer(other, 300, 0x77);
    TEST_ESP_OK(esp_isotp_link_delete(other));

    // The node is stopped and can be deleted
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("concurrent tasks do not disturb the links", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x140, 0x140, 512);
    test_isotp_stress_ctx_t stress[2] = { 0 };
    int64_t deadline_us = test_isotp_deadline(TEST_TIMEOUT_MS);

    for (uint32_t i = 0; i < 2; i++) {
        config.tx_id = test_isotp_id(0x140 + i);
        config.rx_id = test_isotp_id(0x140 + i);
        TEST_ESP_OK(esp_isotp_new_link(node, &config, &stress[i].link));
        stress[i].messages = TEST_STRESS_MESSAGES;
        TEST_ASSERT_EQUAL(pdPASS, xTaskCreate(test_isotp_stress_interferer, "isotp_poll", 3072, &stress[i], 4, NULL));
        TEST_ASSERT_EQUAL(pdPASS, xTaskCreate(test_isotp_stress_driver, "isotp_send", 4096, &stress[i], 5, NULL));
    }

    // Every task returns on its own
    deadline_us = test_isotp_deadline(4 * TEST_TIMEOUT_MS);
    while (!(atomic_load(&stress[0].driver_done) && atomic_load(&stress[0].interferer_done)
             && atomic_load(&stress[1].driver_done) && atomic_load(&stress[1].interferer_done))) {
        vTaskDelay(pdMS_TO_TICKS(1));
        TEST_ASSERT_MESSAGE(esp_timer_get_time() < deadline_us, "stress tasks did not finish in time");
    }
    TEST_ASSERT_MESSAGE(atomic_load(&stress[0].ok), "first link failed under concurrent access");
    TEST_ASSERT_MESSAGE(atomic_load(&stress[1].ok), "second link failed under concurrent access");

    for (uint32_t i = 0; i < 2; i++) {
        TEST_ESP_OK(esp_isotp_link_delete(stress[i].link));
    }
    TEST_ESP_OK(twai_node_delete(node));
}

/* ------------------------------------------------------- A–D feature helpers & tests ------------------------------------------------------- */

typedef struct {
    atomic_uint_least32_t rx_count;
    atomic_uint_least32_t last_rx_id;
    atomic_uint_least32_t last_rx_len;
    atomic_bool last_rx_rtr;
    atomic_uint_least32_t tx_done_count;
    atomic_bool last_tx_ok;
    atomic_uint_least32_t state_count;
    atomic_uint_least32_t error_count;
} test_isotp_node_cb_ctx_t;

static IRAM_ATTR bool test_isotp_node_on_rx(twai_node_handle_t twai_node, const twai_frame_t *frame, void *user_data)
{
    test_isotp_node_cb_ctx_t *ctx = (test_isotp_node_cb_ctx_t *)user_data;

    (void)twai_node;
    atomic_store(&ctx->last_rx_id, frame->header.id);
    atomic_store(&ctx->last_rx_len, (uint32_t)frame->buffer_len);
    atomic_store(&ctx->last_rx_rtr, frame->header.rtr != 0);
    atomic_fetch_add(&ctx->rx_count, 1);
    return false;
}

static IRAM_ATTR bool test_isotp_node_on_tx(twai_node_handle_t twai_node, const twai_tx_done_event_data_t *edata, void *user_data)
{
    test_isotp_node_cb_ctx_t *ctx = (test_isotp_node_cb_ctx_t *)user_data;

    (void)twai_node;
    atomic_store(&ctx->last_tx_ok, edata->is_tx_success);
    atomic_fetch_add(&ctx->tx_done_count, 1);
    return false;
}

static IRAM_ATTR bool test_isotp_node_on_state(twai_node_handle_t twai_node, const twai_state_change_event_data_t *edata, void *user_data)
{
    test_isotp_node_cb_ctx_t *ctx = (test_isotp_node_cb_ctx_t *)user_data;

    (void)twai_node;
    (void)edata;
    atomic_fetch_add(&ctx->state_count, 1);
    return false;
}

static IRAM_ATTR bool test_isotp_node_on_err(twai_node_handle_t twai_node, const twai_error_event_data_t *edata, void *user_data)
{
    test_isotp_node_cb_ctx_t *ctx = (test_isotp_node_cb_ctx_t *)user_data;

    (void)twai_node;
    (void)edata;
    atomic_fetch_add(&ctx->error_count, 1);
    return false;
}

typedef struct {
    uint32_t rx_count;
    uint32_t rx_sizes[8];
    bool rx_functional[8];
    uint8_t rx_first_byte[8];
    uint32_t sent_count;
    uint32_t error_count;
    esp_err_t last_error;
} test_isotp_func_ctx_t;

static void test_isotp_func_on_rx(esp_isotp_link_handle_t link, const uint8_t *data, uint32_t size, bool functional, void *user_data)
{
    test_isotp_func_ctx_t *ctx = (test_isotp_func_ctx_t *)user_data;

    (void)link;
    if (ctx->rx_count < 8) {
        ctx->rx_sizes[ctx->rx_count] = size;
        ctx->rx_functional[ctx->rx_count] = functional;
        ctx->rx_first_byte[ctx->rx_count] = (size > 0) ? data[0] : 0;
    }
    ctx->rx_count++;
}

static void test_isotp_func_on_sent(esp_isotp_link_handle_t link, uint32_t size, void *user_data)
{
    test_isotp_func_ctx_t *ctx = (test_isotp_func_ctx_t *)user_data;

    (void)link;
    (void)size;
    ctx->sent_count++;
}

static void test_isotp_func_on_error(esp_isotp_link_handle_t link, esp_err_t error, bool transmitting, void *user_data)
{
    test_isotp_func_ctx_t *ctx = (test_isotp_func_ctx_t *)user_data;

    (void)link;
    (void)transmitting;
    ctx->last_error = error;
    ctx->error_count++;
}

typedef struct {
    twai_node_handle_t node;
    esp_isotp_link_handle_t link;
    atomic_bool started_wait;
    atomic_bool woken;
    esp_err_t wait_result;
} test_isotp_wait_ctx_t;

static void test_isotp_wait_task(void *arg)
{
    test_isotp_wait_ctx_t *ctx = (test_isotp_wait_ctx_t *)arg;

    atomic_store(&ctx->started_wait, true);
    ctx->wait_result = esp_isotp_node_wait(ctx->node, -1);
    atomic_store(&ctx->woken, true);
    vTaskDelete(NULL);
}

TEST_CASE("node forwarding callbacks receive unclaimed RX and app TX completions", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    test_isotp_node_cb_ctx_t cb_ctx = { 0 };
    esp_isotp_node_event_callbacks_t node_cbs = {
        .on_rx_unclaimed = test_isotp_node_on_rx,
        .on_tx_done = test_isotp_node_on_tx,
        .on_state_change = test_isotp_node_on_state,
        .on_error = test_isotp_node_on_err,
    };
    esp_isotp_link_config_t config = test_isotp_std_config(0x320, 0x320, 64);
    esp_isotp_link_handle_t link = NULL;
    uint8_t payload[5] = { 0x04, 1, 2, 3, 4 };
    uint8_t short_frame[1] = { 0xAA };
    twai_frame_t rtr_frame = {
        .header.id = 0x333,
        .header.rtr = 1,
        .buffer = short_frame,
        .buffer_len = 0,
    };

    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_node_set_callbacks(NULL, &node_cbs, &cb_ctx));

    // Pre-register and clear before creating any link (must not leak)
    TEST_ESP_OK(esp_isotp_node_set_callbacks(node, &node_cbs, &cb_ctx));
    TEST_ESP_OK(esp_isotp_node_set_callbacks(node, NULL, NULL));

    // Pre-register again; failing to start on an enabled node must keep the callbacks registered
    TEST_ESP_OK(esp_isotp_node_set_callbacks(node, &node_cbs, &cb_ctx));
    TEST_ESP_OK(twai_node_enable(node));
    TEST_ESP_ERR(ESP_ERR_INVALID_STATE, esp_isotp_new_link(node, &config, &link));
    TEST_ESP_OK(twai_node_disable(node));

    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));

    // ISO-TP link traffic is claimed and must NOT trigger on_rx_unclaimed or on_tx_done
    test_isotp_self_transfer(link, 20, 0x11);
    TEST_ASSERT_EQUAL_UINT32(0, atomic_load(&cb_ctx.rx_count));
    TEST_ASSERT_EQUAL_UINT32(0, atomic_load(&cb_ctx.tx_done_count));

    // Non-matching frame: both app TX completion and unclaimed RX are forwarded
    test_isotp_send_raw(node, 0x331, false, payload, sizeof(payload));
    TEST_ASSERT_EQUAL_UINT32(1, atomic_load(&cb_ctx.tx_done_count));
    TEST_ASSERT_TRUE(atomic_load(&cb_ctx.last_tx_ok));
    TEST_ASSERT_EQUAL_UINT32(1, atomic_load(&cb_ctx.rx_count));
    TEST_ASSERT_EQUAL_HEX32(0x331, atomic_load(&cb_ctx.last_rx_id));
    TEST_ASSERT_EQUAL_UINT32(5, atomic_load(&cb_ctx.last_rx_len));
    TEST_ASSERT_FALSE(atomic_load(&cb_ctx.last_rx_rtr));

    // 1-byte short frame is forwarded with buffer_len == 1
    test_isotp_send_raw(node, 0x332, false, short_frame, 1);
    TEST_ASSERT_EQUAL_UINT32(2, atomic_load(&cb_ctx.rx_count));
    TEST_ASSERT_EQUAL_HEX32(0x332, atomic_load(&cb_ctx.last_rx_id));
    TEST_ASSERT_EQUAL_UINT32(1, atomic_load(&cb_ctx.last_rx_len));

    // RTR frame is forwarded with rtr == true and buffer_len == 0
    TEST_ESP_OK(twai_node_transmit(node, &rtr_frame, pdMS_TO_TICKS(100)));
    TEST_ESP_OK(twai_node_transmit_wait_all_done(node, pdMS_TO_TICKS(1000)));
    TEST_ASSERT_EQUAL_UINT32(3, atomic_load(&cb_ctx.rx_count));
    TEST_ASSERT_EQUAL_HEX32(0x333, atomic_load(&cb_ctx.last_rx_id));
    TEST_ASSERT_EQUAL_UINT32(0, atomic_load(&cb_ctx.last_rx_len));
    TEST_ASSERT_TRUE(atomic_load(&cb_ctx.last_rx_rtr));

    // Clearing callbacks dynamically stops further forwarding
    TEST_ESP_OK(esp_isotp_node_set_callbacks(node, NULL, NULL));
    test_isotp_send_raw(node, 0x334, false, payload, sizeof(payload));
    TEST_ASSERT_EQUAL_UINT32(3, atomic_load(&cb_ctx.rx_count));
    TEST_ASSERT_EQUAL_UINT32(3, atomic_load(&cb_ctx.tx_done_count));

    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("functional RX ID accepts SF only, never sends FC, and tags callback", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    test_isotp_node_cb_ctx_t mon_ctx = { 0 };
    esp_isotp_node_event_callbacks_t mon_cbs = {
        .on_rx_unclaimed = test_isotp_node_on_rx,
    };
    test_isotp_func_ctx_t ctx = { 0 };
    esp_isotp_link_config_t config = test_isotp_std_config(0x7E8, 0x7E0, 64);
    esp_isotp_link_handle_t ecu = NULL;
    esp_isotp_link_handle_t other = NULL;

    // Invalid configurations involving rx_func_id
    config.has_rx_func_id = true;
    config.rx_func_id = ESP_ISOTP_ID_STD(0x7DF);
    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_new_link(node, &config, &ecu));    // missing on_received
    config.callbacks.on_received = test_isotp_func_on_rx;
    config.rx_func_id = ESP_ISOTP_ID_STD(0x7E0);
    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_new_link(node, &config, &ecu));
    config.rx_func_id = ESP_ISOTP_ID_STD(0x800);
    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_new_link(node, &config, &ecu));
    config.send_only = true;
    config.callbacks.on_received = NULL;
    config.rx_func_id = ESP_ISOTP_ID_STD(0x7DF);
    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_new_link(node, &config, &ecu));

    // Valid ECU link: responds on 0x7E8, listens on physical 0x7E0 and functional 0x7DF
    config.send_only = false;
    config.callbacks.on_received = test_isotp_func_on_rx;
    config.rx_func_id = ESP_ISOTP_ID_STD(0x7DF);
    config.callbacks.on_error = test_isotp_func_on_error;
    config.user_data = &ctx;

    TEST_ESP_OK(esp_isotp_node_set_callbacks(node, &mon_cbs, &mon_ctx));
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &ecu));

    // Duplicate functional ID and collision with another link's rx_id are rejected
    esp_isotp_link_config_t dup = test_isotp_std_config(0x7E9, 0x7DF, 32);
    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_new_link(node, &dup, &other));
    dup = test_isotp_std_config(0x7E9, 0x7E1, 32);
    dup.has_rx_func_id = true;
    dup.rx_func_id = ESP_ISOTP_ID_STD(0x7DF);
    dup.callbacks.on_received = test_isotp_func_on_rx;
    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_new_link(node, &dup, &other));

    // Multi-frame FF (both fitting and oversized), CF, and FC on 0x7DF must be ignored with NO FC on 0x7E8 and NO error
    uint8_t ff_fits[8] = { 0x10, 0x14, 1, 2, 3, 4, 5, 6 };
    uint8_t ff_big[8] = { 0x10, 0x80, 1, 2, 3, 4, 5, 6 };
    uint8_t cf[8] = { 0x21, 7, 8, 9, 10, 11, 12, 13 };
    uint8_t fc[8] = { 0x30, 0, 0, 0, 0, 0, 0, 0 };
    test_isotp_send_raw(node, 0x7DF, false, ff_fits, sizeof(ff_fits));
    test_isotp_send_raw(node, 0x7DF, false, ff_big, sizeof(ff_big));
    test_isotp_send_raw(node, 0x7DF, false, cf, sizeof(cf));
    test_isotp_send_raw(node, 0x7DF, false, fc, sizeof(fc));
    TEST_ESP_OK(test_isotp_pump(ecu, 20));
    TEST_ASSERT_EQUAL_UINT32(0, ctx.rx_count);
    TEST_ASSERT_EQUAL_UINT32(0, ctx.error_count);
    // In loopback mode, any FC emitted on 0x7E8 would show up in mon_ctx.rx_count
    TEST_ASSERT_EQUAL_UINT32(0, atomic_load(&mon_ctx.rx_count));

    // Physical multi-frame reception interrupted by a functional SF must complete intact, with distinct functional flags
    uint8_t phys_ff[8] = { 0x10, 0x0D, 0x22, 0xF1, 0x90, 1, 2, 3 };
    uint8_t func_sf[3] = { 0x02, 0x3E, 0x80 };
    uint8_t phys_cf[8] = { 0x21, 4, 5, 6, 7, 8, 9, 10 };
    test_isotp_send_raw(node, 0x7E0, false, phys_ff, sizeof(phys_ff));
    TEST_ESP_OK(esp_isotp_link_poll(ecu));
    // Wait for the FC emitted on 0x7E8 by the physical FF before resetting the monitor counter
    TEST_ESP_OK(twai_node_transmit_wait_all_done(node, pdMS_TO_TICKS(1000)));
    atomic_store(&mon_ctx.rx_count, 0);
    test_isotp_send_raw(node, 0x7DF, false, func_sf, sizeof(func_sf));
    test_isotp_send_raw(node, 0x7E0, false, phys_cf, sizeof(phys_cf));
    TEST_ESP_OK(esp_isotp_link_poll(ecu));

    TEST_ASSERT_EQUAL_UINT32(2, ctx.rx_count);
    TEST_ASSERT_EQUAL_UINT32(0, ctx.error_count);
    TEST_ASSERT_EQUAL_UINT32(0, atomic_load(&mon_ctx.rx_count));
    TEST_ASSERT_TRUE(ctx.rx_functional[0]);
    TEST_ASSERT_EQUAL_UINT32(2, ctx.rx_sizes[0]);
    TEST_ASSERT_EQUAL_HEX8(0x3E, ctx.rx_first_byte[0]);
    TEST_ASSERT_FALSE(ctx.rx_functional[1]);
    TEST_ASSERT_EQUAL_UINT32(13, ctx.rx_sizes[1]);
    TEST_ASSERT_EQUAL_HEX8(0x22, ctx.rx_first_byte[1]);

    // Functional ID 0x000 works when explicitly enabled
    esp_isotp_link_config_t zero_cfg = test_isotp_std_config(0x7EA, 0x7EB, 32);
    test_isotp_func_ctx_t zero_ctx = { 0 };
    esp_isotp_link_handle_t zero_link = NULL;
    zero_cfg.has_rx_func_id = true;
    zero_cfg.rx_func_id = ESP_ISOTP_ID_STD(0);
    zero_cfg.callbacks.on_received = test_isotp_func_on_rx;
    zero_cfg.user_data = &zero_ctx;
    TEST_ESP_OK(esp_isotp_new_link(node, &zero_cfg, &zero_link));
    test_isotp_send_raw(node, 0, false, func_sf, sizeof(func_sf));
    TEST_ESP_OK(esp_isotp_link_poll(zero_link));
    TEST_ASSERT_EQUAL_UINT32(1, zero_ctx.rx_count);
    TEST_ASSERT_TRUE(zero_ctx.rx_functional[0]);

    TEST_ESP_OK(esp_isotp_link_delete(zero_link));
    TEST_ESP_OK(esp_isotp_link_delete(ecu));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("node_wait wakes on RX, timers, and cross-task send without busy spinning", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x410, 0x410, 512);
    esp_isotp_link_params_t params = {
        .block_size = ESP_ISOTP_DEFAULT_BLOCK_SIZE,
        .st_min_us = 0,
        .response_timeout_us = 40000,
        .max_wait_frames = ESP_ISOTP_DEFAULT_MAX_WAIT_FRAMES,
    };
    esp_isotp_link_handle_t link = NULL;
    uint32_t received = 0;

    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_node_wait(NULL, 10));
    TEST_ESP_ERR(ESP_ERR_INVALID_STATE, esp_isotp_node_wait(node, 10));

    config.params = &params;
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));

    // Idle node times out promptly
    TEST_ESP_ERR(ESP_ERR_TIMEOUT, esp_isotp_node_wait(node, 0));
    TEST_ESP_ERR(ESP_ERR_TIMEOUT, esp_isotp_node_wait(node, 20));

    // Multi-frame transfer driven solely by esp_isotp_node_wait()
    test_isotp_fill(s_tx, 300, 0x42);
    TEST_ESP_OK(esp_isotp_link_send(link, s_tx, 300));
    int64_t deadline_us = test_isotp_deadline(TEST_TIMEOUT_MS);
    while (esp_isotp_link_receive(link, s_rx, sizeof(s_rx), &received) != ESP_OK) {
        TEST_ESP_OK(esp_isotp_node_wait(node, -1));
        TEST_ESP_OK(esp_isotp_link_poll(link));
        TEST_ASSERT_MESSAGE(esp_timer_get_time() < deadline_us, "event-driven transfer timed out");
    }
    TEST_ASSERT_EQUAL_UINT32(300, received);
    TEST_ASSERT_TRUE(test_isotp_matches(s_rx, 300, 0x42));

    // Pending unread message with a held frame must not busy-spin node_wait()
    uint8_t sf1[3] = { 0x02, 0x11, 0x01 };
    uint8_t sf2[3] = { 0x02, 0x11, 0x02 };
    test_isotp_send_raw(node, 0x410, false, sf1, sizeof(sf1));
    test_isotp_send_raw(node, 0x410, false, sf2, sizeof(sf2));
    TEST_ESP_OK(esp_isotp_link_poll(link));
    TEST_ESP_ERR(ESP_ERR_TIMEOUT, esp_isotp_node_wait(node, 20));
    TEST_ESP_OK(esp_isotp_link_receive(link, s_rx, sizeof(s_rx), &received));
    TEST_ASSERT_EQUAL_UINT32(2, received);
    TEST_ASSERT_EQUAL_HEX8(0x01, s_rx[1]);
    TEST_ESP_OK(esp_isotp_node_wait(node, 0));
    TEST_ESP_OK(esp_isotp_link_poll(link));
    TEST_ESP_OK(esp_isotp_link_receive(link, s_rx, sizeof(s_rx), &received));
    TEST_ASSERT_EQUAL_UINT32(2, received);
    TEST_ASSERT_EQUAL_HEX8(0x02, s_rx[1]);

    // Infinite wait still wakes for a protocol deadline (N_Cr)
    // On a self-receiving link the FC emitted for orphan_ff loops back once before N_Cr expires
    uint8_t orphan_ff[8] = { 0x10, 0x20, 1, 2, 3, 4, 5, 6 };
    test_isotp_send_raw(node, 0x410, false, orphan_ff, sizeof(orphan_ff));
    TEST_ESP_OK(esp_isotp_link_poll(link));
    int64_t start_us = esp_timer_get_time();
    esp_err_t poll_err = ESP_OK;
    uint32_t wakes = 0;
    while (poll_err == ESP_OK) {
        TEST_ESP_OK(esp_isotp_node_wait(node, -1));
        wakes++;
        TEST_ASSERT_LESS_OR_EQUAL_UINT32(3, wakes);
        poll_err = esp_isotp_link_poll(link);
    }
    TEST_ASSERT_EQUAL(ESP_ERR_TIMEOUT, poll_err);
    int64_t elapsed_ms = (esp_timer_get_time() - start_us) / 1000;
    TEST_ASSERT_GREATER_OR_EQUAL(25, elapsed_ms);

    // Cross-task send wakes a task blocked indefinitely in esp_isotp_node_wait()
    TEST_ESP_OK(esp_isotp_link_delete(link));
    config.tx_id = ESP_ISOTP_ID_STD(0x411);
    config.rx_id = ESP_ISOTP_ID_STD(0x412);
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));

    test_isotp_wait_ctx_t wait_ctx = { .node = node, .link = link };
    TEST_ASSERT_EQUAL(pdPASS, xTaskCreate(test_isotp_wait_task, "isotp_wait", 3072, &wait_ctx, 5, NULL));
    while (!atomic_load(&wait_ctx.started_wait)) {
        vTaskDelay(pdMS_TO_TICKS(1));
    }
    vTaskDelay(pdMS_TO_TICKS(10));
    TEST_ASSERT_FALSE(atomic_load(&wait_ctx.woken));
    TEST_ESP_OK(esp_isotp_link_send(link, s_tx, 64));
    deadline_us = test_isotp_deadline(1000);
    while (!atomic_load(&wait_ctx.woken)) {
        TEST_ASSERT_MESSAGE(esp_timer_get_time() < deadline_us, "wait task did not wake on send");
        vTaskDelay(pdMS_TO_TICKS(1));
    }
    TEST_ESP_OK(wait_ctx.wait_result);

    TEST_ESP_OK(esp_isotp_link_abort(link));
    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("abort resets active TX and RX without firing callbacks", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    test_isotp_func_ctx_t ctx = { 0 };
    esp_isotp_link_config_t config = test_isotp_std_config(0x510, 0x511, 256);
    esp_isotp_link_handle_t link = NULL;
    esp_isotp_link_handle_t send_only = NULL;
    uint32_t received = 0;

    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_link_abort(NULL));

    config.callbacks.on_sent = test_isotp_func_on_sent;
    config.callbacks.on_error = test_isotp_func_on_error;
    config.user_data = &ctx;
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));

    // Abort an in-progress multi-frame TX: no error/sent callback, immediate reuse allowed
    test_isotp_fill(s_tx, 100, 0x51);
    TEST_ESP_OK(esp_isotp_link_send(link, s_tx, 100));
    TEST_ESP_ERR(ESP_ERR_NOT_FINISHED, esp_isotp_link_send(link, s_tx, 100));
    TEST_ESP_OK(esp_isotp_link_abort(link));
    TEST_ESP_OK(test_isotp_pump(link, 120));
    TEST_ASSERT_EQUAL_UINT32(0, ctx.error_count);
    TEST_ASSERT_EQUAL_UINT32(0, ctx.sent_count);
    TEST_ESP_OK(esp_isotp_link_send(link, s_tx, 64));
    TEST_ESP_OK(esp_isotp_link_abort(link));

    // Abort a pending RX and queued stale frames in polling mode
    TEST_ESP_OK(esp_isotp_link_delete(link));
    config = test_isotp_std_config(0x512, 0x512, 256);
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));

    uint8_t ff[8] = { 0x10, 0x20, 1, 2, 3, 4, 5, 6 };
    test_isotp_send_raw(node, 0x512, false, ff, sizeof(ff));
    TEST_ESP_OK(esp_isotp_link_poll(link));
    TEST_ESP_OK(esp_isotp_link_abort(link));
    TEST_ESP_OK(test_isotp_pump(link, 120));
    TEST_ESP_ERR(ESP_ERR_NOT_FOUND, esp_isotp_link_receive(link, s_rx, sizeof(s_rx), &received));
    test_isotp_self_transfer(link, 40, 0x52);

    // Send-only link accepts abort as a no-op
    config = test_isotp_std_config(0x7DF, 0, 7);
    config.send_only = true;
    config.rx_buffer_size = 0;
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &send_only));
    TEST_ESP_OK(esp_isotp_link_abort(send_only));

    TEST_ESP_OK(esp_isotp_link_delete(send_only));
    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

/* ------------------------------------------------------------------ CAN FD ------------------------------------------------------------------ */

TEST_CASE("messages above 4095 bytes are refused on classic CAN frames", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x190, 0x190, TEST_LONG_MESSAGE);
    esp_isotp_link_handle_t link = NULL;
    uint32_t received = 0;

    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));

    // The largest message a first frame can announce on classic CAN frames
    test_isotp_self_transfer_long(link, TEST_MAX_MESSAGE, 0x91);

    // More needs CAN FD frames, however large the buffer is
    test_isotp_fill(s_long_tx, 4096, 0x92);
    TEST_ESP_ERR(ESP_ERR_NOT_SUPPORTED, esp_isotp_link_send(link, s_long_tx, 4096));
    TEST_ESP_ERR(ESP_ERR_NOT_SUPPORTED, esp_isotp_link_send(link, s_long_tx, TEST_LONG_MESSAGE));

    // Nothing was started, the link is free
    TEST_ESP_OK(test_isotp_pump(link, 20));
    TEST_ESP_ERR(ESP_ERR_NOT_FOUND, esp_isotp_link_receive(link, s_rx, sizeof(s_rx), &received));
    test_isotp_self_transfer(link, 100, 0x93);

    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

#ifdef CONFIG_ISO_TP_ENABLE_CAN_FD

TEST_CASE("CAN FD links carry long single frames and messages above 4095 bytes", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_fd_config(0x1A0, TEST_LONG_MESSAGE);
    esp_isotp_link_handle_t link = NULL;
    // The shortest, the longest single frame, the shortest multi-frame message, several blocks, the last short
    // and the first long first frame
    static const uint32_t sizes[] = { 1, 7, 8, TEST_FD_FRAME_LEN - 2, TEST_FD_FRAME_LEN - 1, 3 * TEST_FD_FRAME_LEN, TEST_MAX_MESSAGE, 4096, TEST_LONG_MESSAGE };

    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));
    for (uint32_t i = 0; i < sizeof(sizes) / sizeof(sizes[0]); i++) {
        test_isotp_self_transfer_long(link, sizes[i], (uint8_t)(i + 1));
    }

    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("every CAN FD frame length carries its messages", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    static const uint32_t lengths[] = { 12, 16, 20, 24, 32, 48, 64 };

    for (uint32_t i = 0; i < sizeof(lengths) / sizeof(lengths[0]); i++) {
        esp_isotp_link_config_t config = test_isotp_std_config(TEST_SELF_ID_BASE + i, TEST_SELF_ID_BASE + i, 4 * lengths[i]);
        esp_isotp_link_handle_t link = NULL;

        config.tx_frame_len = lengths[i];
        TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));
        // The longest single frame, the shortest multi-frame message, and a message of several blocks
        test_isotp_self_transfer(link, lengths[i] - 2, 1);
        test_isotp_self_transfer(link, lengths[i] - 1, 2);
        test_isotp_self_transfer(link, 4 * lengths[i], 3);
        TEST_ESP_OK(esp_isotp_link_delete(link));
    }
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("frame lengths that are no CAN data lengths are rejected", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x1B0, 0x1B0, 64);
    esp_isotp_link_handle_t link = NULL;
    static const uint32_t bad[] = { 1, 7, 9, 10, 11, 13, 33, 63, 65, 4096 };

    for (uint32_t i = 0; i < sizeof(bad) / sizeof(bad[0]); i++) {
        config.tx_frame_len = bad[i];
        TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_new_link(node, &config, &link));
    }
    TEST_ASSERT_NULL(link);

    // 8 is the length of a classic frame, left at 0 or spelled out
    config.tx_frame_len = 8;
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));
    test_isotp_self_transfer(link, 7, 1);
    TEST_ESP_OK(esp_isotp_link_delete(link));

    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("classic and CAN FD links share a node and read the other frame format", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x1A1, 0x1A1, 512);
    esp_isotp_link_handle_t classic = NULL;
    esp_isotp_link_handle_t fd = NULL;
    uint32_t received = 0;
    // 100 bytes announced by a CAN FD first frame of 64 bytes, completed by one more 64-byte frame
    uint8_t fd_first[TEST_FD_FRAME_LEN] = { 0x10, 0x64 };
    uint8_t fd_last[TEST_FD_FRAME_LEN] = { 0x21 };
    // 20 bytes announced by a classic first frame, completed by two classic consecutive frames
    uint8_t first_frame[8] = { 0x10, 0x14, 1, 2, 3, 4, 5, 6 };
    uint8_t consecutive[8] = { 0x21, 7, 8, 9, 10, 11, 12, 13 };
    uint8_t last[8] = { 0x22, 14, 15, 16, 17, 18, 19, 20 };

    for (uint32_t i = 2; i < sizeof(fd_first); i++) {
        fd_first[i] = (uint8_t)i;
    }
    for (uint32_t i = 1; i < sizeof(fd_last); i++) {
        fd_last[i] = (uint8_t)(62 + i);
    }

    TEST_ESP_OK(esp_isotp_new_link(node, &config, &classic));
    config = test_isotp_fd_config(0x1A2, 512);
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &fd));

    // Each link receives what it sends
    test_isotp_self_transfer(classic, 100, 1);
    test_isotp_self_transfer(fd, 500, 2);

    // The peer decides the format of what a link receives
    test_isotp_send_raw_fd(node, 0x1A1, fd_first, sizeof(fd_first));
    test_isotp_send_raw_fd(node, 0x1A1, fd_last, sizeof(fd_last));
    test_isotp_read(classic, s_rx, sizeof(s_rx), &received);
    TEST_ASSERT_EQUAL_UINT32(100, received);
    TEST_ASSERT_EQUAL_MEMORY(fd_first + 2, s_rx, 62);
    TEST_ASSERT_EQUAL_MEMORY(fd_last + 1, s_rx + 62, 38);

    test_isotp_send_raw(node, 0x1A2, false, first_frame, sizeof(first_frame));
    test_isotp_send_raw(node, 0x1A2, false, consecutive, sizeof(consecutive));
    test_isotp_send_raw(node, 0x1A2, false, last, sizeof(last));
    test_isotp_read(fd, s_rx, sizeof(s_rx), &received);
    TEST_ASSERT_EQUAL_UINT32(20, received);
    TEST_ASSERT_EQUAL_MEMORY(first_frame + 2, s_rx, 6);
    TEST_ASSERT_EQUAL_MEMORY(consecutive + 1, s_rx + 6, 7);
    TEST_ASSERT_EQUAL_MEMORY(last + 1, s_rx + 13, 7);

    TEST_ESP_OK(esp_isotp_link_delete(classic));
    TEST_ESP_OK(esp_isotp_link_delete(fd));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("single frames in both formats of ISO 15765-2:2016 are accepted", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_std_config(0x1A3, 0x1A3, 64);
    esp_isotp_link_handle_t link = NULL;
    uint32_t received = 0;
    // A length that fits a 1-byte header, in a classic frame and in a CAN FD frame
    uint8_t classic[6] = { 0x05, 'c', 'l', 'a', 's', 's' };
    uint8_t short_fd[6] = { 0x05, 's', 'h', 'o', 'r', 't' };
    // A length of 8 or more needs the 2-byte header of CAN FD, sent in a 12-byte frame
    uint8_t escape[12] = { 0x00, 0x0A, '0', '1', '2', '3', '4', '5', '6', '7', '8', '9' };

    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));

    test_isotp_send_raw(node, 0x1A3, false, classic, sizeof(classic));
    test_isotp_send_raw_fd(node, 0x1A3, short_fd, sizeof(short_fd));
    test_isotp_send_raw_fd(node, 0x1A3, escape, sizeof(escape));

    test_isotp_read(link, s_rx, sizeof(s_rx), &received);
    TEST_ASSERT_EQUAL_UINT32(5, received);
    TEST_ASSERT_EQUAL_MEMORY("class", s_rx, 5);
    test_isotp_read(link, s_rx, sizeof(s_rx), &received);
    TEST_ASSERT_EQUAL_UINT32(5, received);
    TEST_ASSERT_EQUAL_MEMORY("short", s_rx, 5);
    test_isotp_read(link, s_rx, sizeof(s_rx), &received);
    TEST_ASSERT_EQUAL_UINT32(10, received);
    TEST_ASSERT_EQUAL_MEMORY("0123456789", s_rx, 10);
    TEST_ESP_OK(test_isotp_pump(link, 20));
    TEST_ESP_ERR(ESP_ERR_NOT_FOUND, esp_isotp_link_receive(link, s_rx, sizeof(s_rx), &received));

    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("a send-only link sends CAN FD single frames", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    // The tester asks all nodes on 0x7DF in CAN FD frames, and one of them listens there
    esp_isotp_link_config_t config = test_isotp_fd_config(0x7DF, TEST_FD_FRAME_LEN - 2);
    esp_isotp_link_handle_t functional = NULL;
    esp_isotp_link_handle_t listener = NULL;
    uint32_t received = 0;

    config.send_only = true;
    config.rx_buffer_size = 0;
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &functional));
    config = test_isotp_std_config(0x7E0, 0x7DF, TEST_FD_FRAME_LEN);
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &listener));

    // A CAN FD single frame carries two bytes less than the frame length, the escape sequence needs them
    test_isotp_fill(s_tx, TEST_FD_FRAME_LEN - 1, 0xC1);
    TEST_ESP_ERR(ESP_ERR_INVALID_ARG, esp_isotp_link_send(functional, s_tx, TEST_FD_FRAME_LEN - 1));
    TEST_ESP_OK(esp_isotp_link_send(functional, s_tx, TEST_FD_FRAME_LEN - 2));
    test_isotp_read(listener, s_rx, sizeof(s_rx), &received);
    TEST_ASSERT_EQUAL_UINT32(TEST_FD_FRAME_LEN - 2, received);
    TEST_ASSERT_MESSAGE(test_isotp_matches(s_rx, received, 0xC1), "the functional frame arrived altered");

    TEST_ESP_OK(esp_isotp_link_delete(functional));
    TEST_ESP_OK(esp_isotp_link_delete(listener));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("a CAN FD link that pads its frames carries its messages all the same", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    esp_isotp_link_config_t config = test_isotp_fd_config(0x1A5, 1024);
    esp_isotp_link_handle_t link = NULL;
    // Single frames below and above the length of a classic frame, a message ending in a short frame, one ending
    // between two data lengths, and a longer one
    static const uint32_t sizes[] = { 1, 7, 8, 62, 63, 67, 100, 300 };

    // The frames below 8 bytes are brought up to 8, the ones above keep the data length the format needs
    config.tx_frame_padding = true;
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));
    for (uint32_t i = 0; i < sizeof(sizes) / sizeof(sizes[0]); i++) {
        test_isotp_self_transfer(link, sizes[i], (uint8_t)(0xD0 + i));
    }

    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("the bitrate switch needs the data phase timing of the node", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_node(false);
    esp_isotp_link_config_t config = test_isotp_fd_config(0x1A4, 512);
    esp_isotp_link_handle_t link = NULL;

    config.tx_bitrate_switch = true;
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));
    // The node has no data phase timing, so the driver refuses every frame of the link
    test_isotp_fill(s_tx, 300, 0xA4);
    TEST_ESP_ERR(ESP_ERR_NOT_SUPPORTED, esp_isotp_link_send(link, s_tx, 300));
    test_isotp_fill(s_tx, 5, 0xA5);
    TEST_ESP_ERR(ESP_ERR_NOT_SUPPORTED, esp_isotp_link_send(link, s_tx, 5));
    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));

    // With the timing configured, the same link works
    node = test_isotp_create_node(true);
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));
    test_isotp_self_transfer(link, 300, 0xA6);
    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

TEST_CASE("CAN FD functional RX accepts FD escape SF and ignores FD FF without FC", "[isotp]")
{
    twai_node_handle_t node = test_isotp_create_loopback_node();
    test_isotp_node_cb_ctx_t mon_ctx = { 0 };
    esp_isotp_node_event_callbacks_t mon_cbs = {
        .on_rx_unclaimed = test_isotp_node_on_rx,
    };
    test_isotp_func_ctx_t ctx = { 0 };
    esp_isotp_link_config_t config = test_isotp_fd_config(0x7E8, 128);
    esp_isotp_link_handle_t link = NULL;
    uint8_t escape_sf[12] = { 0x00, 0x0A, '0', '1', '2', '3', '4', '5', '6', '7', '8', '9' };
    uint8_t bad_escape[12] = { 0x00, 0x07, 1, 2, 3, 4, 5, 6, 7, 0, 0, 0 };
    uint8_t fd_ff[TEST_FD_FRAME_LEN] = { 0x10, 0x64 };

    config.rx_id = ESP_ISOTP_ID_STD(0x7E0);
    config.has_rx_func_id = true;
    config.rx_func_id = ESP_ISOTP_ID_STD(0x7DF);
    config.callbacks.on_received = test_isotp_func_on_rx;
    config.callbacks.on_error = test_isotp_func_on_error;
    config.user_data = &ctx;

    TEST_ESP_OK(esp_isotp_node_set_callbacks(node, &mon_cbs, &mon_ctx));
    TEST_ESP_OK(esp_isotp_new_link(node, &config, &link));

    test_isotp_send_raw_fd(node, 0x7DF, bad_escape, sizeof(bad_escape));
    test_isotp_send_raw_fd(node, 0x7DF, fd_ff, sizeof(fd_ff));
    test_isotp_send_raw_fd(node, 0x7DF, escape_sf, sizeof(escape_sf));
    TEST_ESP_OK(test_isotp_pump(link, 20));

    TEST_ASSERT_EQUAL_UINT32(1, ctx.rx_count);
    TEST_ASSERT_TRUE(ctx.rx_functional[0]);
    TEST_ASSERT_EQUAL_UINT32(10, ctx.rx_sizes[0]);
    TEST_ASSERT_EQUAL_UINT32(0, ctx.error_count);
    TEST_ASSERT_EQUAL_UINT32(0, atomic_load(&mon_ctx.rx_count));

    TEST_ESP_OK(esp_isotp_link_delete(link));
    TEST_ESP_OK(twai_node_delete(node));
}

#endif // CONFIG_ISO_TP_ENABLE_CAN_FD
