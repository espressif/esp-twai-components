/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: CC0-1.0
 *
 * ISO-TP tester example
 *
 * A diagnostic tester (UDS, ISO 14229) talks to two ECUs over ISO-TP:
 *
 * - One link per ECU carries the physical requests to the ECU and the
 *   answers back. A request waits for its answer with the P2 time of UDS,
 *   which an ECU that is not ready extends to P2* with a "response pending"
 *   answer.
 * - One send-only link carries the functional requests, addressed to every
 *   ECU on the bus at once. The answers arrive on the physical links, one
 *   per ECU, within P2 of the request.
 *
 * An answer is matched to its request by the link it arrives on, one request
 * per link at a time. What arrives on a link while nobody asks, a late
 * answer for example, is dropped before the next request goes out.
 *
 * With EXAMPLE_ISO_TP_LOOPBACK the two ECUs are played by links of their own
 * on the same TWAI node, which talks to itself: short the TX and RX pins and
 * the example runs on a bare board. Without it, ecu_simulator.py on a PC
 * with a CAN adapter plays the ECUs.
 */

#include <inttypes.h>
#include <string.h>

#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "esp_twai.h"
#include "esp_twai_onchip.h"

#include "esp_isotp.h"

static const char *TAG = "isotp_tester";

enum {
    EXAMPLE_TWAI_TX_GPIO = 4,               /* Adjust to your transceiver */
    EXAMPLE_TWAI_RX_GPIO = 5,
    EXAMPLE_BITRATE = 500000,
    EXAMPLE_POLL_PERIOD_MS = 1,
    EXAMPLE_ECU_NUM = 2,
    EXAMPLE_CYCLE_PERIOD_MS = 3000,         /* Pause between two rounds of requests */
    EXAMPLE_P2_SERVER_MS = 50,              /* Time an ECU gets for its first answer (ISO 14229-2) */
    EXAMPLE_P2_STAR_MS = 5000,              /* Time it gets for its final answer after a pending one */
    EXAMPLE_RESPONSE_MAX = 64,              /* Largest answer the tester takes */
    EXAMPLE_FUNCTIONAL_ID = 0x7DF,          /* UDS functional identifier, every ECU listens here */
    EXAMPLE_ROUTINE_TIME_MS = 300,          /* How long the routine of the simulated ECU 1 takes */
};

/* Services and codes of UDS (ISO 14229-1) that the example uses */
enum {
    UDS_READ_DTC_INFORMATION = 0x19,
    UDS_READ_DATA_BY_ID = 0x22,
    UDS_ROUTINE_CONTROL = 0x31,
    UDS_TESTER_PRESENT = 0x3E,
    UDS_POSITIVE_RESPONSE_OFFSET = 0x40,
    UDS_SUPPRESS_POSITIVE_RESPONSE = 0x80,
    UDS_NEGATIVE_RESPONSE = 0x7F,
    UDS_NRC_SERVICE_NOT_SUPPORTED = 0x11,
    UDS_NRC_SUB_FUNCTION_NOT_SUPPORTED = 0x12,
    UDS_NRC_REQUEST_OUT_OF_RANGE = 0x31,
    UDS_NRC_RESPONSE_PENDING = 0x78,
};

/* Physical identifiers of the ECUs, 11-bit: where a request goes and where the answer comes from */
static const uint32_t s_request_ids[EXAMPLE_ECU_NUM] = { 0x7E0, 0x7E1 };
static const uint32_t s_response_ids[EXAMPLE_ECU_NUM] = { 0x7E8, 0x7E9 };

/* --------------------------------------------------------- The simulated ECUs -------------------------------------------------------- */

#ifdef CONFIG_EXAMPLE_ISO_TP_LOOPBACK

/* A link per ECU for its physical requests, and one link for the functional requests of both: only one link of a
 * TWAI node can receive an identifier, where a real ECU listens there with a link of its own */
static esp_isotp_link_handle_t s_ecu[EXAMPLE_ECU_NUM];
static esp_isotp_link_handle_t s_ecu_functional;
static int64_t s_routine_finished_us[EXAMPLE_ECU_NUM];   /* 0: no routine is running, otherwise when its answer is due */

static void ecu_answer(int ecu, const uint8_t *answer, uint32_t size)
{
    ESP_ERROR_CHECK(esp_isotp_link_send(s_ecu[ecu], answer, size));
}

/* What an ECU does with a request, sent on its response identifier */
static void ecu_serve(int ecu, const uint8_t *request, uint32_t size)
{
    uint8_t answer[EXAMPLE_RESPONSE_MAX];
    uint32_t answer_size = 0;

    if (size == 0) {
        return;
    }
    switch (request[0]) {
    case UDS_TESTER_PRESENT:
        /* The sub-function carries the bit that suppresses the positive response */
        if (size >= 2 && (request[1] & UDS_SUPPRESS_POSITIVE_RESPONSE) == 0) {
            answer[0] = UDS_TESTER_PRESENT + UDS_POSITIVE_RESPONSE_OFFSET;
            answer[1] = request[1] & ~UDS_SUPPRESS_POSITIVE_RESPONSE;
            answer_size = 2;
        }
        break;
    case UDS_READ_DATA_BY_ID:
        if (size >= 3 && request[1] == 0xF1 && request[2] == 0x90) {
            /* The vehicle identification number has 17 characters, two more than a single frame carries */
            static const char s_vin[EXAMPLE_ECU_NUM][18] = { "WVWZZZ3CZWE689725", "WBA5A5C55FD520395" };

            answer[0] = UDS_READ_DATA_BY_ID + UDS_POSITIVE_RESPONSE_OFFSET;
            answer[1] = 0xF1;
            answer[2] = 0x90;
            memcpy(&answer[3], s_vin[ecu], 17);
            answer_size = 20;
        } else {
            answer[0] = UDS_NEGATIVE_RESPONSE;
            answer[1] = request[0];
            answer[2] = UDS_NRC_REQUEST_OUT_OF_RANGE;
            answer_size = 3;
        }
        break;
    case UDS_READ_DTC_INFORMATION:
        if (size >= 3 && request[1] == 0x02) {
            /* reportDTCByStatusMask: the statuses the ECU can report, how many trouble codes match, then their
             * records of three bytes trouble code and one byte status */
            answer[0] = UDS_READ_DTC_INFORMATION + UDS_POSITIVE_RESPONSE_OFFSET;
            answer[1] = 0x02;
            answer[2] = 0xFF;                              /* every status can be reported */
            answer[3] = 0;
            answer[4] = 0;
            answer[5] = (ecu == 0) ? 1 : 0;                /* ECU 1 has one trouble code, ECU 2 none */
            answer_size = 6;
            if (ecu == 0) {
                answer[6] = 0x01;
                answer[7] = 0x23;
                answer[8] = 0x45;
                answer[9] = request[2];                    /* the status that was asked for */
                answer_size = 10;
            }
        } else {
            answer[0] = UDS_NEGATIVE_RESPONSE;
            answer[1] = request[0];
            answer[2] = UDS_NRC_SUB_FUNCTION_NOT_SUPPORTED;
            answer_size = 3;
        }
        break;
    case UDS_ROUTINE_CONTROL:
        if (size >= 4 && request[1] == 0x01) {             /* startRoutine */
            if (ecu == 0) {
                /* ECU 1 is busy for a while: it says so within P2 and answers when the routine has run */
                static const uint8_t s_pending[] = { UDS_NEGATIVE_RESPONSE, UDS_ROUTINE_CONTROL, UDS_NRC_RESPONSE_PENDING };

                s_routine_finished_us[ecu] = esp_timer_get_time() + (int64_t)EXAMPLE_ROUTINE_TIME_MS * 1000;
                ecu_answer(ecu, s_pending, sizeof(s_pending));
                return;
            }
            answer[0] = UDS_ROUTINE_CONTROL + UDS_POSITIVE_RESPONSE_OFFSET;
            memcpy(&answer[1], &request[1], 3);            /* the routine identifier is echoed */
            answer_size = 4;
        } else {
            answer[0] = UDS_NEGATIVE_RESPONSE;
            answer[1] = request[0];
            answer[2] = UDS_NRC_SUB_FUNCTION_NOT_SUPPORTED;
            answer_size = 3;
        }
        break;
    default:
        answer[0] = UDS_NEGATIVE_RESPONSE;
        answer[1] = request[0];
        answer[2] = UDS_NRC_SERVICE_NOT_SUPPORTED;
        answer_size = 3;
        break;
    }
    if (answer_size != 0) {
        ecu_answer(ecu, answer, answer_size);
    }
}

static void ecu_on_request(esp_isotp_link_handle_t link, const uint8_t *data, uint32_t size, bool functional, void *user_data)
{
    (void)link;
    (void)functional;
    ecu_serve((int)(intptr_t)user_data, data, size);
}

/* Every ECU on the bus hears a functional request and decides on its own whether to answer */
static void ecu_on_functional_request(esp_isotp_link_handle_t link, const uint8_t *data, uint32_t size, bool functional, void *user_data)
{
    (void)link;
    (void)functional;
    (void)user_data;
    for (int i = 0; i < EXAMPLE_ECU_NUM; i++) {
        ecu_serve(i, data, size);
    }
}

/* The ECUs are addressed on the request identifiers and on the functional identifier, and answer on their response ones */
static void ecu_sim_create(twai_node_handle_t twai_node)
{
    esp_isotp_link_config_t config = {
        .tx_buffer_size = EXAMPLE_RESPONSE_MAX,
        .rx_buffer_size = 32,
        .callbacks = {
            .on_received = ecu_on_request,
        },
    };

    for (int i = 0; i < EXAMPLE_ECU_NUM; i++) {
        config.tx_id = ESP_ISOTP_ID_STD(s_response_ids[i]);
        config.rx_id = ESP_ISOTP_ID_STD(s_request_ids[i]);
        config.user_data = (void *)(intptr_t)i;
        ESP_ERROR_CHECK(esp_isotp_new_link(twai_node, &config, &s_ecu[i]));
    }
    config.tx_id = ESP_ISOTP_ID_STD(s_response_ids[0]);
    config.rx_id = ESP_ISOTP_ID_STD(EXAMPLE_FUNCTIONAL_ID);
    config.callbacks.on_received = ecu_on_functional_request;
    config.user_data = NULL;
    ESP_ERROR_CHECK(esp_isotp_new_link(twai_node, &config, &s_ecu_functional));
    ESP_LOGI(TAG, "ECU 1 and ECU 2 are simulated on this board");
}

/* Services the links of the ECUs, and lets them answer once their routine has run */
static void ecu_sim_service(void)
{
    static const uint8_t s_routine_finished[] = { UDS_ROUTINE_CONTROL + UDS_POSITIVE_RESPONSE_OFFSET, 0x01, 0x02, 0x03 };

    for (int i = 0; i < EXAMPLE_ECU_NUM; i++) {
        esp_err_t err = esp_isotp_link_poll(s_ecu[i]);

        if (err != ESP_OK) {
            ESP_LOGW(TAG, "ECU %d: %s", i + 1, esp_err_to_name(err));
        }
        if (s_routine_finished_us[i] != 0 && esp_timer_get_time() >= s_routine_finished_us[i]) {
            s_routine_finished_us[i] = 0;
            ESP_LOGI(TAG, "ECU %d: the routine has run", i + 1);
            ecu_answer(i, s_routine_finished, sizeof(s_routine_finished));
        }
    }
    esp_err_t err = esp_isotp_link_poll(s_ecu_functional);

    if (err != ESP_OK) {
        ESP_LOGW(TAG, "ECU 1 and ECU 2, functional link: %s", esp_err_to_name(err));
    }
}

#else

static inline void ecu_sim_create(twai_node_handle_t twai_node)
{
    (void)twai_node;
}

static inline void ecu_sim_service(void)
{
}

#endif // CONFIG_EXAMPLE_ISO_TP_LOOPBACK

/* ------------------------------------------------------------- The tester ------------------------------------------------------------ */

/* One link per ECU, and one for the functional requests */
static esp_isotp_link_handle_t s_tester[EXAMPLE_ECU_NUM];
static esp_isotp_link_handle_t s_functional;

static void tester_create(twai_node_handle_t twai_node)
{
    /* A link per ECU: requests go to the request identifier, answers come from the response identifier */
    esp_isotp_link_config_t config = {
        .tx_buffer_size = EXAMPLE_RESPONSE_MAX,
        .rx_buffer_size = EXAMPLE_RESPONSE_MAX,
    };

    for (int i = 0; i < EXAMPLE_ECU_NUM; i++) {
        config.tx_id = ESP_ISOTP_ID_STD(s_request_ids[i]);
        config.rx_id = ESP_ISOTP_ID_STD(s_response_ids[i]);
        ESP_ERROR_CHECK(esp_isotp_new_link(twai_node, &config, &s_tester[i]));
    }

    /* The functional link only sends single frames, so it needs no receive buffer. It has a state of its own and is
     * never busy, whatever the links to the ECUs are doing */
    config.tx_id = ESP_ISOTP_ID_STD(EXAMPLE_FUNCTIONAL_ID);
    config.send_only = true;
    config.tx_buffer_size = 7;
    ESP_ERROR_CHECK(esp_isotp_new_link(twai_node, &config, &s_functional));
}

/* Keeps every link going while the tester waits for an answer */
static void service(void)
{
    for (int i = 0; i < EXAMPLE_ECU_NUM; i++) {
        esp_err_t err = esp_isotp_link_poll(s_tester[i]);

        if (err != ESP_OK) {
            /* Reported once per failure, the link carries on by itself */
            ESP_LOGW(TAG, "link of ECU %d: %s", i + 1, esp_err_to_name(err));
        }
    }
    ecu_sim_service();    /* nothing to do without EXAMPLE_ISO_TP_LOOPBACK */
}

/* An answer that nobody waited for does not belong to the next request */
static void drop_unexpected_answers(void)
{
    uint32_t size;

    for (int i = 0; i < EXAMPLE_ECU_NUM; i++) {
        while (esp_isotp_link_receive(s_tester[i], NULL, 0, &size) == ESP_OK) {
            ESP_LOGW(TAG, "ECU %d: dropping an answer of %" PRIu32 " bytes that nobody waits for", i + 1, size);
        }
    }
}

/* Waits for the answer of one ECU until the deadline, which a pending answer moves to P2* from there on */
static esp_err_t wait_for_answer(int ecu, int64_t deadline_us, uint8_t *answer, uint32_t *answer_size)
{
    while (true) {
        service();
        esp_err_t err = esp_isotp_link_receive(s_tester[ecu], answer, EXAMPLE_RESPONSE_MAX, answer_size);

        if (err == ESP_OK) {
            if (*answer_size >= 3 && answer[0] == UDS_NEGATIVE_RESPONSE && answer[2] == UDS_NRC_RESPONSE_PENDING) {
                ESP_LOGI(TAG, "ECU %d: answer pending, the ECU gets another %d ms", ecu + 1, EXAMPLE_P2_STAR_MS);
                deadline_us = esp_timer_get_time() + (int64_t)EXAMPLE_P2_STAR_MS * 1000;
                continue;
            }
            return ESP_OK;
        }
        if (err == ESP_ERR_INVALID_SIZE) {
            /* Too long for the buffer: drop it, or it would hold the link up */
            esp_isotp_link_receive(s_tester[ecu], NULL, 0, answer_size);
            ESP_LOGW(TAG, "ECU %d: an answer of %" PRIu32 " bytes is too long, dropped", ecu + 1, *answer_size);
            return err;
        }
        if (esp_timer_get_time() >= deadline_us) {
            return ESP_ERR_TIMEOUT;
        }
        vTaskDelay(pdMS_TO_TICKS(EXAMPLE_POLL_PERIOD_MS));
    }
}

/* A physical request to one ECU, answered within P2 */
static esp_err_t request_from_ecu(int ecu, const uint8_t *request, uint32_t size, uint8_t *answer, uint32_t *answer_size)
{
    drop_unexpected_answers();
    esp_err_t err = esp_isotp_link_send(s_tester[ecu], request, size);

    if (err != ESP_OK) {
        return err;
    }
    return wait_for_answer(ecu, esp_timer_get_time() + (int64_t)EXAMPLE_P2_SERVER_MS * 1000, answer, answer_size);
}

/* A functional request to every ECU; the answers are collected one by one, `answer_sizes` stays 0 where none came.
 * Returns how many ECUs answered */
static uint32_t request_from_every_ecu(const uint8_t *request, uint32_t size, uint8_t answers[][EXAMPLE_RESPONSE_MAX],
                                       uint32_t answer_sizes[])
{
    int64_t deadline_us = esp_timer_get_time() + (int64_t)EXAMPLE_P2_SERVER_MS * 1000;
    uint32_t count = 0;

    drop_unexpected_answers();
    ESP_ERROR_CHECK(esp_isotp_link_send(s_functional, request, size));

    /* The answers are independent of each other: every ECU has P2 from the request, not from the previous answer */
    for (int i = 0; i < EXAMPLE_ECU_NUM; i++) {
        answer_sizes[i] = 0;
        if (wait_for_answer(i, deadline_us, answers[i], &answer_sizes[i]) == ESP_OK) {
            count++;
        }
    }
    return count;
}

/* One line per answer: the ECU, the length and the bytes */
static void log_answer(int ecu, const uint8_t *answer, uint32_t size)
{
    char text[3 * EXAMPLE_RESPONSE_MAX + 1];
    uint32_t shown = (size < EXAMPLE_RESPONSE_MAX) ? size : EXAMPLE_RESPONSE_MAX;

    for (uint32_t i = 0; i < shown; i++) {
        snprintf(&text[3 * i], 4, "%02X ", answer[i]);
    }
    text[3 * shown] = '\0';
    ESP_LOGI(TAG, "ECU %d: answer of %" PRIu32 " bytes: %s", ecu + 1, size, text);
    if (size >= 3 && answer[0] == UDS_READ_DATA_BY_ID + UDS_POSITIVE_RESPONSE_OFFSET && answer[1] == 0xF1 && answer[2] == 0x90) {
        ESP_LOGI(TAG, "ECU %d: vehicle identification number %.*s", ecu + 1, (int)(size - 3), (const char *)&answer[3]);
    }
}

static void tester_task(void *arg)
{
    static uint8_t s_answers[EXAMPLE_ECU_NUM][EXAMPLE_RESPONSE_MAX];
    static uint8_t s_answer[EXAMPLE_RESPONSE_MAX];
    uint32_t answer_sizes[EXAMPLE_ECU_NUM];
    uint32_t answer_size;
    uint8_t request[4];
    esp_err_t err;

    (void)arg;
    while (true) {
        /* Functional: Tester Present to every ECU, with the positive response suppressed */
        request[0] = UDS_TESTER_PRESENT;
        request[1] = UDS_SUPPRESS_POSITIVE_RESPONSE;
        ESP_LOGI(TAG, "to every ECU: Tester Present, no answer expected");
        ESP_ERROR_CHECK(esp_isotp_link_send(s_functional, request, 2));

        /* Physical: the vehicle identification number of every ECU, a multi-frame answer */
        request[0] = UDS_READ_DATA_BY_ID;
        request[1] = 0xF1;
        request[2] = 0x90;
        for (int i = 0; i < EXAMPLE_ECU_NUM; i++) {
            ESP_LOGI(TAG, "ECU %d: read the vehicle identification number", i + 1);
            err = request_from_ecu(i, request, sizeof(request), s_answer, &answer_size);
            if (err == ESP_OK) {
                log_answer(i, s_answer, answer_size);
            } else {
                ESP_LOGW(TAG, "ECU %d: no answer: %s", i + 1, esp_err_to_name(err));
            }
        }

        /* Physical: a routine that takes a while on ECU 1, which buys its time with a pending answer */
        request[0] = UDS_ROUTINE_CONTROL;
        request[1] = 0x01;                               /* startRoutine */
        request[2] = 0x02;
        request[3] = 0x03;
        for (int i = 0; i < EXAMPLE_ECU_NUM; i++) {
            ESP_LOGI(TAG, "ECU %d: start routine 0x0203", i + 1);
            err = request_from_ecu(i, request, sizeof(request), s_answer, &answer_size);
            if (err == ESP_OK) {
                log_answer(i, s_answer, answer_size);
            } else {
                ESP_LOGW(TAG, "ECU %d: no answer: %s", i + 1, esp_err_to_name(err));
            }
        }

        /* Functional: the trouble codes of every ECU; each answer arrives on the link of its ECU */
        request[0] = UDS_READ_DTC_INFORMATION;
        request[1] = 0x02;                               /* reportDTCByStatusMask */
        request[2] = 0x09;                               /* confirmed, and the test failed */
        ESP_LOGI(TAG, "to every ECU: read the trouble codes");
        uint32_t count = request_from_every_ecu(request, sizeof(request), s_answers, answer_sizes);

        for (int i = 0; i < EXAMPLE_ECU_NUM; i++) {
            if (answer_sizes[i] != 0) {
                log_answer(i, s_answers[i], answer_sizes[i]);
            } else {
                ESP_LOGI(TAG, "ECU %d: nothing to report", i + 1);
            }
        }
        ESP_LOGI(TAG, "%" PRIu32 " of %d ECUs answered", count, EXAMPLE_ECU_NUM);

        vTaskDelay(pdMS_TO_TICKS(EXAMPLE_CYCLE_PERIOD_MS));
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
#ifdef CONFIG_EXAMPLE_ISO_TP_LOOPBACK
        /* The node talks to itself: it receives its own frames and needs no acknowledgment from the bus */
        .flags.enable_loopback = true,
        .flags.enable_self_test = true,
#endif
    };
    twai_node_handle_t twai_node;

#ifdef CONFIG_EXAMPLE_ISO_TP_LOOPBACK
    ESP_LOGI(TAG, "TWAI node on TX GPIO %d and RX GPIO %d at %d bit/s, talking to itself: short the two pins",
             EXAMPLE_TWAI_TX_GPIO, EXAMPLE_TWAI_RX_GPIO, EXAMPLE_BITRATE);
#else
    ESP_LOGI(TAG, "TWAI node on TX GPIO %d, RX GPIO %d at %d bit/s, run ecu_simulator.py on a PC on the same bus",
             EXAMPLE_TWAI_TX_GPIO, EXAMPLE_TWAI_RX_GPIO, EXAMPLE_BITRATE);
#endif
    ESP_ERROR_CHECK(twai_new_node_onchip(&twai_config, &twai_node));

#ifndef CONFIG_EXAMPLE_ISO_TP_LOOPBACK
    /* Only the answers of the ECUs have to reach the node, 0x7E8 and 0x7E9: the filter leaves their last bit open.
     * A filter has to be set before the first link starts the node */
    twai_mask_filter_config_t acceptance_filter = {
        .id = s_response_ids[0],
        .mask = TWAI_STD_ID_MASK & ~1U,
    };
    ESP_ERROR_CHECK(twai_node_config_mask_filter(twai_node, 0, &acceptance_filter));
#endif

    /* Creating the first link registers the ISO-TP handlers on the node and starts it */
    tester_create(twai_node);
#ifdef CONFIG_EXAMPLE_ISO_TP_LOOPBACK
    ecu_sim_create(twai_node);
#endif

    xTaskCreate(tester_task, "isotp_tester", 4096, NULL, 5, NULL);
}
