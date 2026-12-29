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
 * ## Functional addressing
 *
 * A message that addresses several nodes at once, such as a UDS request to
 * the functional identifier 0x7DF, goes through a link created with
 * esp_isotp_link_config_t::send_only. Such a link only sends, and only single
 * frames: every node receiving a multi-frame message answers it with flow
 * control frames, so a functional message has to fit into one. The nodes that
 * have something to say answer on their own identifier, where a link of their
 * own is waiting.
 *
 * ## Frame padding
 *
 * Some networks want every frame at the full length of a CAN frame. A link
 * created with esp_isotp_link_config_t::tx_frame_padding sends its frames
 * shorter than 8 bytes with 8 bytes, the rest filled with the padding byte
 * of the menu (CONFIG_ISO_TP_FRAME_PADDING_VALUE). CAN FD frames longer than
 * 8 bytes go out at the next data length the format allows in any case.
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
 *    node, once nothing of theirs is on the bus any more. Deleting the last
 *    link stops the node and releases its callbacks.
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

/** @brief An 11-bit standard identifier */
#define ESP_ISOTP_ID_STD(value)    ((esp_isotp_can_id_t) { .id = (value), .extended = false })

/** @brief A 29-bit extended identifier */
#define ESP_ISOTP_ID_EXT(value)    ((esp_isotp_can_id_t) { .id = (value), .extended = true })

/** @brief Consecutive frames a link asks for with each flow control frame when it gives no block size */
#define ESP_ISOTP_DEFAULT_BLOCK_SIZE 8

/** @brief Gap a link asks for between two consecutive frames when it gives no STmin: none */
#define ESP_ISOTP_DEFAULT_ST_MIN_US 0

/** @brief Time a link gives its peer for a flow control frame or for the next consecutive frame when it gives no response timeout, in microseconds */
#define ESP_ISOTP_DEFAULT_RESPONSE_TIMEOUT_US 100000

/** @brief Flow control wait frames a link accepts in a row when it gives no limit */
#define ESP_ISOTP_DEFAULT_MAX_WAIT_FRAMES 1

/** @brief Frames a link keeps queued in the TWAI driver at once when it gives no pool size */
#define ESP_ISOTP_DEFAULT_TX_FRAME_POOL_SIZE 8

/**
 * @brief Protocol parameters of a link
 *
 * Every member is taken as it is, zero included: a block size of 0 lets the
 * peer send all of its consecutive frames without waiting for another flow
 * control frame, an STmin of 0 asks for no gap at all between them. A link
 * that gives no parameters (esp_isotp_link_config_t::params is NULL) takes
 * the ESP_ISOTP_DEFAULT_* values.
 */
typedef struct {
    uint32_t block_size;          /*!< Number of consecutive frames the peer may send before it has to wait for another flow control frame, 0 to 255; 0: all of them, then the receive queue of the link has to be serviced before it fills up */
    uint32_t st_min_us;           /*!< Minimum gap between two consecutive frames in microseconds, 0 to 127000; 0: no gap. It is requested from the peer in every flow control frame and kept as the lower limit when the peer asks for a shorter gap, rounded down to a value the protocol can encode */
    uint32_t response_timeout_us; /*!< Time the peer gets for a flow control frame or for the next consecutive frame, greater than 0 */
    uint32_t max_wait_frames;     /*!< Flow control wait frames the peer may send in a row, 0 to 255 */
} esp_isotp_link_params_t;

/**
 * @brief Called when a complete message has been received on a link
 *
 * The callback runs in the task that called esp_isotp_link_poll(), with the
 * link locked. Keep it short; other tasks calling into this link wait until
 * it returns. It may call esp_isotp_link_send() on the same link, for
 * example to send a reply.
 *
 * @param[in] link Link that received the message
 * @param[in] data Message payload, only valid until the callback returns
 * @param[in] size Payload length in bytes
 * @param[in] functional true when the message arrived on `rx_func_id`, false
 *                       when it arrived on `rx_id`
 * @param[in] user_data Value of esp_isotp_link_config_t::user_data
 */
typedef void (*esp_isotp_received_callback_t)(esp_isotp_link_handle_t link, const uint8_t *data, uint32_t size, bool functional, void *user_data);

/**
 * @brief Called when the last frame of a message has been queued into the TWAI driver
 *
 * For single-frame messages the callback is invoked from the task that
 * called esp_isotp_link_send(); for multi-frame messages it is invoked from
 * the task that calls esp_isotp_link_poll() once the last consecutive frame
 * has been queued. The frames are not necessarily on the bus yet: they may
 * still wait in the transmit queue of the driver. A frame the driver refuses
 * in esp_isotp_link_send() is reported by its return value; a transmission
 * that fails afterwards is reported by `on_error` instead.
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
 * @param[in] error ESP_ERR_TIMEOUT: the peer did not answer in time, or the
 *                  TWAI driver could not take the frames of a transmission
 *                  for as long; ESP_ERR_INVALID_RESPONSE: the peer violated
 *                  the protocol, or started another message before the one
 *                  being received was complete; ESP_ERR_NO_MEM: a message did
 *                  not fit into a buffer, or frames were dropped because the
 *                  link was not serviced often enough;
 *                  ESP_ERR_INVALID_STATE and ESP_ERR_NOT_SUPPORTED: the TWAI
 *                  driver refused a frame of a transmission, for the reasons
 *                  esp_isotp_link_send() lists; ESP_FAIL: a frame could not
 *                  be handed to the TWAI driver for another reason
 * @param[in] transmitting true while a message of this link was being sent,
 *                  false while a message was being received
 * @param[in] user_data Value of esp_isotp_link_config_t::user_data
 */
typedef void (*esp_isotp_error_callback_t)(esp_isotp_link_handle_t link, esp_err_t error, bool transmitting, void *user_data);

/**
 * @brief Called in interrupt context when a received frame is not claimed by any link
 *
 * The frame has already been read from the TWAI driver with
 * twai_node_receive_from_isr(); do not call that function again. `frame` and
 * `frame->buffer` are only valid until the callback returns. `frame->buffer_len`
 * holds the payload byte length clamped to the receive buffer capacity (0 for
 * RTR frames).
 *
 * When CONFIG_TWAI_ISR_CACHE_SAFE is enabled, the callback must be placed in
 * IRAM (IRAM_ATTR).
 *
 * @param[in] twai_node TWAI node handle
 * @param[in] frame Received frame not claimed by any link
 * @param[in] user_data Value passed to esp_isotp_node_set_callbacks()
 * @return true if a higher priority task was woken and a context switch is needed
 */
typedef bool (*esp_isotp_node_rx_callback_t)(twai_node_handle_t twai_node, const twai_frame_t *frame, void *user_data);

/**
 * @brief Called in interrupt context when a frame transmitted by the application finishes
 *
 * Completions of frames belonging to an ISO-TP link's own pool are consumed
 * internally and are not forwarded here.
 *
 * When CONFIG_TWAI_ISR_CACHE_SAFE is enabled, the callback must be placed in
 * IRAM (IRAM_ATTR).
 *
 * @param[in] twai_node TWAI node handle
 * @param[in] edata Completion event data from the TWAI driver
 * @param[in] user_data Value passed to esp_isotp_node_set_callbacks()
 * @return true if a higher priority task was woken and a context switch is needed
 */
typedef bool (*esp_isotp_node_tx_callback_t)(twai_node_handle_t twai_node, const twai_tx_done_event_data_t *edata, void *user_data);

/**
 * @brief Called in interrupt context when the TWAI node changes error state (including bus-off)
 *
 * When CONFIG_TWAI_ISR_CACHE_SAFE is enabled, the callback must be placed in
 * IRAM (IRAM_ATTR).
 *
 * @param[in] twai_node TWAI node handle
 * @param[in] edata State change event data from the TWAI driver
 * @param[in] user_data Value passed to esp_isotp_node_set_callbacks()
 * @return true if a higher priority task was woken and a context switch is needed
 */
typedef bool (*esp_isotp_node_state_callback_t)(twai_node_handle_t twai_node, const twai_state_change_event_data_t *edata, void *user_data);

/**
 * @brief Called in interrupt context when the TWAI driver reports a bus error
 *
 * When CONFIG_TWAI_ISR_CACHE_SAFE is enabled, the callback must be placed in
 * IRAM (IRAM_ATTR).
 *
 * @param[in] twai_node TWAI node handle
 * @param[in] edata Error event data from the TWAI driver
 * @param[in] user_data Value passed to esp_isotp_node_set_callbacks()
 * @return true if a higher priority task was woken and a context switch is needed
 */
typedef bool (*esp_isotp_node_error_callback_t)(twai_node_handle_t twai_node, const twai_error_event_data_t *edata, void *user_data);

/**
 * @brief Node-level TWAI event forwarding callbacks, all optional and invoked in interrupt context
 */
typedef struct {
    esp_isotp_node_rx_callback_t on_rx_unclaimed;    /*!< Frames not claimed by any ISO-TP link (including RTR, short frames, and non-matching IDs) */
    esp_isotp_node_tx_callback_t on_tx_done;         /*!< TX completions for frames not owned by any ISO-TP link */
    esp_isotp_node_state_callback_t on_state_change; /*!< Node error-state transitions, including bus-off */
    esp_isotp_node_error_callback_t on_error;        /*!< Bus errors reported by the TWAI driver */
} esp_isotp_node_event_callbacks_t;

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
    esp_isotp_can_id_t rx_id;                  /*!< Physical identifier the link receives from, ignored when `send_only` is set */
    esp_isotp_can_id_t rx_func_id;             /*!< Optional functional identifier for single-frame-only requests, used when `has_rx_func_id` is set and `send_only` is false. Non-single frames (FF, CF, FC) on this identifier are silently ignored and never answered with flow control */
    bool has_rx_func_id;                       /*!< Listen on `rx_func_id` in addition to `rx_id` (cannot be combined with `send_only`; requires `callbacks.on_received`) */
    bool send_only;                            /*!< The link only sends single frames on `tx_id`, for functional addressing; it receives nothing, and `rx_id`, `rx_func_id`, `has_rx_func_id` (must be false), and `rx_buffer_size` are ignored/unused */
    uint32_t tx_buffer_size;                   /*!< Largest payload that can be sent, in bytes (> 0) */
    uint32_t rx_buffer_size;                   /*!< Largest payload that can be received, in bytes (> 0), ignored when `send_only` is set */
    uint32_t tx_frame_pool_size;               /*!< Number of CAN frames the link may keep queued in the TWAI driver at once, 0 for ESP_ISOTP_DEFAULT_TX_FRAME_POOL_SIZE */
    uint32_t tx_frame_len;                     /*!< Payload length of the CAN frames the link sends: 0 (classic CAN frames of 8 bytes) or, with CONFIG_ISO_TP_ENABLE_CAN_FD, one of 12, 16, 20, 24, 32, 48, 64 for CAN FD frames */
    bool tx_bitrate_switch;                    /*!< Send the CAN FD frames of the link with the bitrate switch; the TWAI node then needs its data phase timing configured. Without effect on classic CAN frames */
    bool tx_frame_padding;                     /*!< Send the frames of the link shorter than 8 bytes with 8 bytes, the rest filled with CONFIG_ISO_TP_FRAME_PADDING_VALUE, as some networks want. CAN FD frames longer than 8 bytes go out at the next data length the format allows whatever this is set to */
    const esp_isotp_link_params_t *params;     /*!< Protocol parameters, copied by esp_isotp_new_link(); NULL takes the ESP_ISOTP_DEFAULT_* values */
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
 *             payload length a CAN frame can have, `send_only` is combined
 *             with `on_received` or `has_rx_func_id`, `has_rx_func_id` is set
 *             without `on_received`, `rx_func_id` equals `rx_id`, or another
 *             link on this node already receives from `rx_id` or `rx_func_id`
 *     - ESP_ERR_INVALID_SIZE: `tx_buffer_size` is 0, or `rx_buffer_size` is 0
 *             on a link that receives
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
 * @note A send-only link sends single frames only: 7 bytes over classic CAN
 *       frames, `tx_frame_len` minus 2 bytes over CAN FD frames. A longer
 *       message is refused with ESP_ERR_INVALID_ARG.
 *
 * @param[in] link Link to send on
 * @param[in] data Payload to send
 * @param[in] size Payload length in bytes (1 to `tx_buffer_size`)
 * @return
 *     - ESP_OK: Message accepted for transmission
 *     - ESP_ERR_INVALID_ARG: Invalid argument, or a message longer than a
 *             single frame on a send-only link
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
 * @brief Fetch the received message and mark it as consumed
 *
 * Only usable when the link was created without an `on_received` callback.
 * Messages are kept in the order they arrived: a message that is not read
 * stays in the link, and the next message of the link waits until it has been
 * read.
 *
 * A message the application cannot handle is dropped by calling this function
 * with `data` set to NULL: `size` is ignored then, and `received_size` tells
 * the length of the dropped message.
 *
 * @param[in] link Link to read from
 * @param[out] data Buffer to copy the payload to, NULL to drop the message
 * @param[in] size Size of `data` in bytes, ignored when `data` is NULL
 * @param[out] received_size On ESP_OK the number of bytes copied to `data`, on
 *                  ESP_ERR_INVALID_SIZE the length of the message that is
 *                  waiting, 0 when no message is available
 * @return
 *     - ESP_OK: A message was copied to `data`, or dropped, and consumed
 *     - ESP_ERR_INVALID_SIZE: The message is longer than `size`; nothing was
 *             copied and the message stays in the link, so the call can be
 *             repeated with a larger buffer
 *     - ESP_ERR_NOT_FOUND: No complete message is available
 *     - ESP_ERR_INVALID_ARG: Invalid argument
 *     - ESP_ERR_INVALID_STATE: The link has an `on_received` callback, which
 *             delivers messages itself, or is send-only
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
 * A send-only link has nothing to service; the call returns ESP_OK.
 *
 * @param[in] link Link to service
 * @return
 *     - ESP_OK: Link serviced; nothing failed, or the failure went to the `on_error` callback
 *     - ESP_ERR_TIMEOUT: A transmission or reception timed out, the TWAI driver could not take the frames of a transmission for as long, and no `on_error` callback is set
 *     - ESP_ERR_INVALID_RESPONSE: The peer violated the protocol or started another message before the one being received was complete, and no `on_error` callback is set
 *     - ESP_ERR_NO_MEM: A message did not fit into `rx_buffer_size` or frames arrived faster than the link was serviced, and no `on_error` callback is set
 *     - ESP_ERR_INVALID_STATE, ESP_ERR_NOT_SUPPORTED: The TWAI driver refused a frame of a transmission, for the reasons esp_isotp_link_send() lists, and no `on_error` callback is set
 *     - ESP_FAIL: Handing a frame to the TWAI driver failed, and no `on_error` callback is set
 *     - ESP_ERR_INVALID_ARG: Invalid argument
 *     - ESP_ERR_INVALID_STATE: Called from a callback of the same link
 *     - ESP_ERR_NOT_ALLOWED: Called from an interrupt
 */
esp_err_t esp_isotp_link_poll(esp_isotp_link_handle_t link);

/**
 * @brief Register, replace, or clear node-level TWAI event forwarding callbacks
 *
 * May be called before the first esp_isotp_new_link() on `twai_node` so no
 * frame or state transition is missed when the first link enables the node,
 * or while links are attached. Callbacks run in interrupt context just like
 * the native TWAI driver callbacks; keep them short and non-blocking.
 *
 * Passing `callbacks` as NULL clears all forwarded callbacks. If called before
 * any link has been created, clearing also releases the pre-registered node
 * binding (call this if you decide not to create a link before deleting
 * `twai_node`). Deleting the last link stops the node, unregisters the driver
 * callbacks, and frees the node binding together with its forwarded callbacks.
 *
 * Ensure `user_data` remains valid while any forwarded callback can still run.
 *
 * @param[in] twai_node TWAI node handle
 * @param[in] callbacks Forwarding callbacks, or NULL to clear
 * @param[in] user_data Argument passed to the callbacks
 * @return
 *     - ESP_OK: Callbacks updated (or pre-registered binding released)
 *     - ESP_ERR_INVALID_ARG: `twai_node` is NULL, or CONFIG_TWAI_ISR_CACHE_SAFE
 *             is enabled and a non-NULL callback is not in IRAM
 *     - ESP_ERR_INVALID_STATE: The last link on `twai_node` is currently being deleted
 *     - ESP_ERR_NO_MEM: Memory allocation failed while creating the node binding
 *     - ESP_ERR_NOT_ALLOWED: Called from an interrupt
 */
esp_err_t esp_isotp_node_set_callbacks(twai_node_handle_t twai_node, const esp_isotp_node_event_callbacks_t *callbacks, void *user_data);

/**
 * @brief Block until a link on the TWAI node needs servicing or the timeout elapses
 *
 * Wakes when a frame is queued for a link, when a link waiting for transmit
 * space can retry, when another task starts a transmission, consumes a message
 * that unblocks a held frame, or aborts a link, or when the earliest active
 * protocol timer (STmin, N_Bs, or N_Cr) is due. After returning ESP_OK, call
 * esp_isotp_link_poll() on the links attached to `twai_node`.
 *
 * @note Timer wake granularity is bounded by the FreeRTOS tick period; STmin
 *       values shorter than one tick may be delayed up to one tick.
 * @note Do not call this function concurrently with deleting the last link on
 *       `twai_node`.
 * @note Intended for a single servicing task per TWAI node.
 *
 * @param[in] twai_node TWAI node handle with at least one link attached
 * @param[in] timeout_ms Maximum time to wait in milliseconds; 0 polls without
 *                       blocking, negative waits indefinitely (still waking on
 *                       active protocol deadlines)
 * @return
 *     - ESP_OK: One or more links need servicing (or a protocol deadline is due)
 *     - ESP_ERR_TIMEOUT: `timeout_ms` elapsed with nothing to service
 *     - ESP_ERR_INVALID_ARG: `twai_node` is NULL
 *     - ESP_ERR_INVALID_STATE: No link is currently attached to `twai_node`,
 *             or the last link is being deleted
 *     - ESP_ERR_NOT_ALLOWED: Called from an interrupt
 */
esp_err_t esp_isotp_node_wait(twai_node_handle_t twai_node, int timeout_ms);

/**
 * @brief Abort any in-progress transmission and reception on a link
 *
 * Resets the transmit and receive protocol state machines to idle, discards
 * queued received frames and any unread held frame, and clears pending poll
 * error state. No `on_error`, `on_sent`, or `on_received` callback is invoked.
 *
 * @note Frames already handed to the TWAI driver cannot be cancelled and will
 *       still finish on the bus; they return to the link's frame pool via
 *       the driver's TX-done interrupt as usual.
 *
 * @param[in] link Link to abort
 * @return
 *     - ESP_OK: Link reset to idle (also on a send-only link)
 *     - ESP_ERR_INVALID_ARG: `link` is NULL
 *     - ESP_ERR_NOT_ALLOWED: Called from an interrupt
 */
esp_err_t esp_isotp_link_abort(esp_isotp_link_handle_t link);

/**
 * @brief Delete an ISO-TP link and release its resources
 *
 * Frames the link handed to the TWAI driver live in its frame pool, which is
 * released here, so the link is only deleted once the driver has finished
 * them. The call waits up to 100 ms for that. While the bus is dead or the
 * node is stopped the frames cannot finish, and the call returns
 * ESP_ERR_INVALID_STATE with the link untouched, to be repeated later.
 *
 * When the last link of a TWAI node is deleted, the node is stopped and its
 * event callbacks are released, so the application regains full control over
 * it. Delete all links before deleting the node.
 *
 * @param[in] link Link to delete
 * @return
 *     - ESP_OK: Link deleted
 *     - ESP_ERR_INVALID_ARG: Invalid argument
 *     - ESP_ERR_INVALID_STATE: Called from a callback of this link, frames of
 *             the link are still with the TWAI driver, or the TWAI node is
 *             running and could not be stopped; in every case the link is
 *             left untouched
 *     - ESP_ERR_NOT_ALLOWED: Called from an interrupt
 */
esp_err_t esp_isotp_link_delete(esp_isotp_link_handle_t link);

#ifdef __cplusplus
}
#endif
