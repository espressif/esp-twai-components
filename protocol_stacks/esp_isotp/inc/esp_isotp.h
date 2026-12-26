/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#pragma once
/**
 * @file esp_isotp.h
 * @brief ISO-TP (ISO 15765-2) links on top of a TWAI node
 *
 * ISO-TP carries payloads of up to 4095 bytes over classic CAN, and more over
 * CAN FD, by splitting them into Single Frame (SF), First Frame (FF) and
 * Consecutive Frame (CF) messages, with Flow Control (FC) messages exchanged
 * between sender and receiver.
 *
 * A *link* is the connection to one peer, given by the identifier its
 * messages are sent to and the identifier its messages arrive on. Several
 * links can share a single TWAI node, so one controller serves several peers.
 *
 * ## CAN FD
 *
 * A link sends classic CAN frames until it is given the payload length of
 * CAN FD frames (esp_isotp_link_config_t::tx_frame_len), which needs
 * CONFIG_ISO_TP_ENABLE_CAN_FD. A message of more than 4095 bytes can only be
 * sent over CAN FD frames. Whatever a link sends, it receives in both frame
 * formats, the length of the frames of a message is taken from its first
 * frame.
 *
 * ## Lifecycle
 *
 * 1. Create a TWAI node and configure its acceptance filters while it is
 *    still stopped.
 * 2. Create one link per peer with esp_isotp_new_link(). The first link
 *    registers the ISO-TP event callbacks on the node and starts it; the
 *    other links join the running node.
 * 3. Service every link with esp_isotp_link_poll() on a regular basis. It is
 *    the only place where received frames are processed, timers are checked
 *    and consecutive frames are transmitted.
 * 4. Delete the links with esp_isotp_link_delete() before deleting the TWAI
 *    node. Deleting the last link stops the node and releases its callbacks.
 *
 * ## Events
 *
 * What happens on a link is reported one of two ways, chosen per event:
 *
 * - A received message goes to the `on_received` callback, or is fetched with
 *   esp_isotp_link_receive() when that callback is not set.
 * - A completed transmission goes to the `on_sent` callback, when set.
 * - A failed transmission or reception goes to the `on_error` callback, or is
 *   returned by esp_isotp_link_poll() when that callback is not set.
 *
 * Callbacks run in the task that calls esp_isotp_link_poll() or
 * esp_isotp_link_send(), never in an interrupt.
 *
 * Every function of this API is for task context only; called from an
 * interrupt it returns ESP_ERR_NOT_ALLOWED without doing anything.
 *
 * ## Minimum example
 *
 * ```c
 * twai_node_handle_t twai_node;
 * ESP_ERROR_CHECK(twai_new_node_onchip(&twai_config, &twai_node));
 *
 * esp_isotp_link_config_t config = {
 *     .tx_id = { .id = 0x7E0 },          // requests to the ECU
 *     .rx_id = { .id = 0x7E8 },          // responses from the ECU
 *     .tx_buffer_size = 4095,
 *     .rx_buffer_size = 4095,
 * };
 * esp_isotp_link_handle_t link;
 * ESP_ERROR_CHECK(esp_isotp_new_link(twai_node, &config, &link));
 *
 * while (1) {
 *     esp_err_t err = esp_isotp_link_poll(link);
 *     if (err != ESP_OK) {
 *         ESP_LOGW(TAG, "%s", esp_err_to_name(err));   // reported once per failure
 *     }
 *     uint8_t buffer[64];
 *     uint32_t size;
 *     if (esp_isotp_link_receive(link, buffer, sizeof(buffer), &size) == ESP_OK) {
 *         // handle the received message
 *     }
 *     vTaskDelay(pdMS_TO_TICKS(1));
 * }
 * ```
 */

#include <stdbool.h>
#include <stdint.h>

#include "esp_err.h"
#include "esp_twai.h"
#include "esp_twai_types.h"

#ifdef __cplusplus
extern "C" {
#endif

/**
 * @brief Handle of an ISO-TP link
 */
typedef struct esp_isotp_link_t *esp_isotp_link_handle_t;

/**
 * @brief A CAN identifier together with its frame format
 *
 * The same numeric value is a different frame as a 29-bit extended identifier
 * than as an 11-bit standard one, so the format is always stated explicitly.
 */
typedef struct {
    uint32_t id;      /*!< Identifier value, at most 0x7FF for a standard frame and 0x1FFFFFFF for an extended one */
    bool extended;    /*!< Frame format: false for an 11-bit standard frame, true for a 29-bit extended frame */
} esp_isotp_can_id_t;

/**
 * @brief Protocol parameters of a link
 *
 * A member left at 0 takes the default from the menu
 * (`Component config` -> `ISO-TP Protocol`).
 */
typedef struct {
    uint32_t block_size;          /*!< Number of consecutive frames the peer may send before it has to wait for another flow control frame, 1 to 255 */
    uint32_t st_min_us;           /*!< Minimum gap between two consecutive frames in microseconds, up to 127000. It is requested from the peer in every flow control frame and kept as the lower limit when the peer asks for a shorter gap */
    uint32_t response_timeout_us; /*!< Time the peer gets for a flow control frame or for the next consecutive frame */
    uint32_t max_wait_frames;     /*!< Flow control wait frames the peer may send in a row, 1 to 255 */
} esp_isotp_link_params_t;

/**
 * @brief Called when a complete message has been received on a link
 *
 * The callback runs in the task that called esp_isotp_link_poll(), with the
 * link locked. Keep it short; other tasks calling into this link wait until
 * it returns. It may call esp_isotp_link_send() or esp_isotp_link_send_with_id()
 * on the same link, for example to send a reply.
 *
 * @param[in] link Link that received the message
 * @param[in] data Message payload, only valid until the callback returns
 * @param[in] size Payload length in bytes
 * @param[in] user_data Value of esp_isotp_link_config_t::user_data
 */
typedef void (*esp_isotp_received_callback_t)(esp_isotp_link_handle_t link, const uint8_t *data, uint32_t size, void *user_data);

/**
 * @brief Called when a message has been handed to the TWAI driver completely
 *
 * For single-frame messages the callback is invoked from the task that
 * called esp_isotp_link_send(); for multi-frame messages it is invoked from
 * the task that calls esp_isotp_link_poll() once the last consecutive frame
 * has been queued. A transmission that fails is reported by `on_error`
 * instead.
 *
 * @param[in] link Link that transmitted the message
 * @param[in] size Payload length in bytes
 * @param[in] user_data Value of esp_isotp_link_config_t::user_data
 */
typedef void (*esp_isotp_sent_callback_t)(esp_isotp_link_handle_t link, uint32_t size, void *user_data);

/**
 * @brief Called when a transmission or reception on a link failed
 *
 * Each failure is reported exactly once. A link needs no reset after a
 * failure, it is ready for the next message right away.
 *
 * @param[in] link Link the failure happened on
 * @param[in] error ESP_ERR_TIMEOUT: the peer did not answer in time;
 *                  ESP_ERR_INVALID_RESPONSE: the peer violated the protocol;
 *                  ESP_ERR_NO_MEM: a message did not fit into a buffer, or
 *                  frames were dropped because the link was not serviced
 *                  often enough; ESP_FAIL: a frame could not be handed to
 *                  the TWAI driver
 * @param[in] transmitting true while a message of this link was being sent,
 *                  false while a message was being received
 * @param[in] user_data Value of esp_isotp_link_config_t::user_data
 */
typedef void (*esp_isotp_error_callback_t)(esp_isotp_link_handle_t link, esp_err_t error, bool transmitting, void *user_data);

/**
 * @brief Event callbacks of a link, every one of them optional
 */
typedef struct {
    esp_isotp_received_callback_t on_received; /*!< Set to have received messages delivered, leave unset to fetch them with esp_isotp_link_receive() */
    esp_isotp_sent_callback_t on_sent;         /*!< Set to learn when a message has been handed to the driver completely */
    esp_isotp_error_callback_t on_error;       /*!< Set to have failures reported here, leave unset to get them from esp_isotp_link_poll() */
} esp_isotp_link_event_callbacks_t;

/**
 * @brief Configuration of an ISO-TP link
 */
typedef struct {
    esp_isotp_can_id_t tx_id;                  /*!< Identifier the messages of the link are sent with */
    esp_isotp_can_id_t rx_id;                  /*!< Identifier the link receives from */
    uint32_t tx_buffer_size;                   /*!< Largest payload that can be sent, in bytes (> 0) */
    uint32_t rx_buffer_size;                   /*!< Largest payload that can be received, in bytes (> 0) */
    uint32_t tx_frame_pool_size;               /*!< Number of CAN frames the link may keep queued in the TWAI driver at once, 0 for the default (CONFIG_ISO_TP_TX_FRAME_POOL_SIZE) */
    uint32_t tx_frame_len;                     /*!< Payload length of the CAN frames the link sends: 0 (classic CAN frames of 8 bytes) or, with CONFIG_ISO_TP_ENABLE_CAN_FD, one of 12, 16, 20, 24, 32, 48, 64 for CAN FD frames */
    bool tx_bitrate_switch;                    /*!< Send the CAN FD frames of the link with the bitrate switch; the TWAI node then needs its data phase timing configured. Without effect on classic CAN frames */
    esp_isotp_link_params_t params;            /*!< Protocol parameters, a member left at 0 takes its default */
    esp_isotp_link_event_callbacks_t callbacks; /*!< Event callbacks, see esp_isotp_link_event_callbacks_t */
    void *user_data;                           /*!< Argument passed to the callbacks */
} esp_isotp_link_config_t;

/**
 * @brief Create an ISO-TP link on a TWAI node
 *
 * The node must still be stopped when the first link is created, because the
 * ISO-TP event callbacks have to be registered on it; the node is started
 * before this function returns. Further links can be added to the same node
 * at any time and share its event callbacks.
 *
 * @note Configure the acceptance filters of the node before creating the
 *       first link; every accepted frame is inspected by the ISO-TP receive
 *       handler.
 *
 * @param[in] twai_node TWAI node to create the link on
 * @param[in] config Link configuration
 * @param[out] ret_link Handle of the created link
 * @return
 *     - ESP_OK: Link created
 *     - ESP_ERR_INVALID_ARG: Invalid argument, an identifier out of range, a
 *             protocol parameter out of range, `tx_frame_len` is not a
 *             payload length a CAN frame can have, or another link on this
 *             node already receives from `rx_id`
 *     - ESP_ERR_INVALID_SIZE: `tx_buffer_size` or `rx_buffer_size` is 0
 *     - ESP_ERR_INVALID_STATE: The TWAI node is already started
 *     - ESP_ERR_NOT_SUPPORTED: `tx_frame_len` asks for CAN FD frames, but
 *             CONFIG_ISO_TP_ENABLE_CAN_FD is off
 *     - ESP_ERR_NO_MEM: Memory allocation failed
 *     - ESP_ERR_NOT_ALLOWED: Called from an interrupt
 */
esp_err_t esp_isotp_new_link(twai_node_handle_t twai_node, const esp_isotp_link_config_t *config, esp_isotp_link_handle_t *ret_link);

/**
 * @brief Send a message on a link
 *
 * Single-frame messages are queued immediately. For multi-frame messages only
 * the first frame is queued here; the remaining frames are transmitted by
 * esp_isotp_link_poll(). The payload is copied, so `data` can be reused as
 * soon as the function returns.
 *
 * @note Only one message can be in flight per link at a time.
 *
 * @note A message of more than 4095 bytes needs a link that sends CAN FD
 *       frames (`tx_frame_len` above 8).
 *
 * @param[in] link Link to send on
 * @param[in] data Payload to send
 * @param[in] size Payload length in bytes (1 to `tx_buffer_size`)
 * @return
 *     - ESP_OK: Message accepted for transmission
 *     - ESP_ERR_INVALID_ARG: Invalid argument
 *     - ESP_ERR_NOT_FINISHED: A multi-frame message is still being transmitted
 *     - ESP_ERR_NO_MEM: `size` exceeds `tx_buffer_size`
 *     - ESP_ERR_TIMEOUT: The transmit queue of the TWAI driver is full, try again later
 *     - ESP_ERR_INVALID_STATE: The TWAI node is stopped or bus-off
 *     - ESP_ERR_NOT_SUPPORTED: `size` is above 4095 bytes on a link that sends
 *             classic CAN frames, or the link uses the bitrate switch while
 *             the TWAI node has no data phase timing configured
 *     - ESP_ERR_NOT_ALLOWED: Called from an interrupt
 *     - ESP_FAIL: The frame could not be handed to the TWAI driver for another reason
 */
esp_err_t esp_isotp_link_send(esp_isotp_link_handle_t link, const uint8_t *data, uint32_t size);

/**
 * @brief Send a message on a link with another identifier
 *
 * Same as esp_isotp_link_send(), but the message goes out with `id` instead
 * of the configured `tx_id`. This serves functional addressing (for example
 * UDS requests to 0x7DF), where several nodes listen to the same identifier.
 * Keep such messages short enough for a single frame: flow control is not
 * possible when several nodes receive the same message, so multi-frame
 * messages do not suit functional addressing. A single frame carries 7 bytes
 * over classic CAN frames and `tx_frame_len` minus 2 bytes over CAN FD frames.
 * The link does not enforce this.
 *
 * @param[in] link Link to send on
 * @param[in] id Identifier and frame format to send with
 * @param[in] data Payload to send
 * @param[in] size Payload length in bytes (1 to `tx_buffer_size`)
 * @return Same values as esp_isotp_link_send()
 */
esp_err_t esp_isotp_link_send_with_id(esp_isotp_link_handle_t link, const esp_isotp_can_id_t *id, const uint8_t *data, uint32_t size);

/**
 * @brief Fetch a received message
 *
 * Returns the most recently reassembled message and marks it as consumed.
 * Only usable when the link was created without an `on_received` callback.
 * A message that is not read stays in the link, and the next message of the
 * link waits until it has been read.
 *
 * @param[in] link Link to read from
 * @param[out] data Buffer to copy the payload to; a message longer than the
 *                  buffer is cut to `size` bytes
 * @param[in] size Size of `data` in bytes
 * @param[out] received_size Number of bytes copied to `data`, 0 when no message was available
 * @return
 *     - ESP_OK: A message was copied to `data` in full
 *     - ESP_ERR_INVALID_SIZE: The message was longer than `size`; its first
 *             `size` bytes were copied and the message is consumed all the same
 *     - ESP_ERR_NOT_FOUND: No complete message is available
 *     - ESP_ERR_INVALID_ARG: Invalid argument
 *     - ESP_ERR_INVALID_STATE: The link has an `on_received` callback, which delivers messages itself
 *     - ESP_ERR_NOT_ALLOWED: Called from an interrupt
 */
esp_err_t esp_isotp_link_receive(esp_isotp_link_handle_t link, uint8_t *data, uint32_t size, uint32_t *received_size);

/**
 * @brief Service a link
 *
 * This function drives the link: it feeds the frames received so far into the
 * protocol, checks the timeouts and transmits the consecutive frames that are
 * due. Without regular calls nothing is received or transmitted beyond the
 * first frame of a message.
 *
 * Call it frequently from a task. Each call handles all pending received
 * frames and transmits as many consecutive frames as the peer's block size
 * and STmin allow, so a short call period gives a higher throughput.
 *
 * @param[in] link Link to service
 * @return
 *     - ESP_OK: Link serviced; nothing failed, or the failure went to the `on_error` callback
 *     - ESP_ERR_TIMEOUT: A transmission or reception timed out, and no `on_error` callback is set
 *     - ESP_ERR_INVALID_RESPONSE: The peer violated the protocol, and no `on_error` callback is set
 *     - ESP_ERR_NO_MEM: A message did not fit into `rx_buffer_size` or frames arrived faster than the link was serviced, and no `on_error` callback is set
 *     - ESP_FAIL: Handing a frame to the TWAI driver failed, and no `on_error` callback is set
 *     - ESP_ERR_INVALID_ARG: Invalid argument
 *     - ESP_ERR_INVALID_STATE: Called from a callback of the same link
 *     - ESP_ERR_NOT_ALLOWED: Called from an interrupt
 */
esp_err_t esp_isotp_link_poll(esp_isotp_link_handle_t link);

/**
 * @brief Delete an ISO-TP link and release its resources
 *
 * The link stops receiving immediately. Frames that the TWAI driver has not
 * finished transmitting are waited for (up to 100 ms); if the bus is dead or
 * the node is stopped they cannot complete, and their memory is kept instead
 * of being freed, which is reported with a warning.
 *
 * When the last link of a TWAI node is deleted, the node is stopped and its
 * event callbacks are released, so the application regains full control over
 * it. Delete all links before deleting the node.
 *
 * @param[in] link Link to delete
 * @return
 *     - ESP_OK: Link deleted
 *     - ESP_ERR_INVALID_ARG: Invalid argument
 *     - ESP_ERR_INVALID_STATE: Called from a callback of this link, or the
 *             TWAI node is running and could not be stopped; in both cases
 *             the link is left untouched
 *     - ESP_ERR_NOT_ALLOWED: Called from an interrupt
 */
esp_err_t esp_isotp_link_delete(esp_isotp_link_handle_t link);

#ifdef __cplusplus
}
#endif
