/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#include <assert.h>
#include <inttypes.h>
#include <stdarg.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/queue.h>

#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"

#include "esp_check.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "esp_twai.h"

#include "esp_isotp.h"
#include "isotp.h"
#include "isotp_core.h"

static const char *TAG = "esp_isotp";

/** @brief Refuse a call from an interrupt, where the lock of a link cannot be taken */
#define ESP_ISOTP_RETURN_NOT_IN_ISR() ESP_RETURN_ON_FALSE(!xPortInIsrContext(), ESP_ERR_NOT_ALLOWED, TAG, "not allowed in an interrupt")

/** Time given to the TWAI driver to complete queued frames when a link is deleted */
#define ESP_ISOTP_TX_DRAIN_TIMEOUT_MS 100

/** Receive queue slots reserved per link on top of one block of consecutive frames */
#define ESP_ISOTP_RX_QUEUE_MARGIN 4

/** Receive queue slots of a link at least: messages can arrive faster than the task consumes them */
#define ESP_ISOTP_RX_QUEUE_MIN 32

/** Largest STmin the protocol can encode, 127 ms */
#define ESP_ISOTP_ST_MIN_MAX_US 127000

/** CAN FD support is compiled in for the targets whose TWAI controller has it */
#ifdef CONFIG_ISO_TP_ENABLE_CAN_FD
#define ESP_ISOTP_CAN_FD 1
#else
#define ESP_ISOTP_CAN_FD 0
#endif

/** Largest payload a single CAN frame can carry in this build */
#define ESP_ISOTP_FRAME_MAX_LEN (ESP_ISOTP_CAN_FD ? TWAIFD_FRAME_MAX_LEN : TWAI_FRAME_MAX_LEN)

/** Largest message that goes over classic CAN frames; the length field of a first frame has 12 bits */
#define ESP_ISOTP_CLASSIC_MAX_PAYLOAD 4095

/** Memory that the TWAI interrupt is allowed to touch */
#define ESP_ISOTP_ISR_MEM_CAPS (MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT)

enum {
    ESP_ISOTP_PCI_CONSECUTIVE_FRAME = 0x20, /**< Protocol control information of a consecutive frame */
    ESP_ISOTP_PCI_FLOW_CONTROL = 0x30,     /**< Protocol control information of a flow control frame */
};

typedef struct esp_isotp_link_t esp_isotp_link_t;
typedef struct esp_isotp_node_t esp_isotp_node_t;

/**
 * @brief A received CAN frame, as handed from the interrupt to the task
 */
typedef struct {
    uint8_t len;                              /**< Payload length */
    uint8_t data[ESP_ISOTP_FRAME_MAX_LEN];     /**< Payload */
} esp_isotp_rx_record_t;

/**
 * @brief Ring buffer of received frames, filled by the interrupt and drained by the task
 */
typedef struct {
    esp_isotp_rx_record_t *records;           /**< Slot storage */
    uint32_t size_mask;                       /**< Capacity minus one; the capacity is a power of two */
    uint32_t head;                            /**< Next slot to write */
    uint32_t tail;                            /**< Next slot to read */
} esp_isotp_rx_queue_t;

/**
 * @brief A CAN frame handed to the TWAI driver
 *
 * The driver keeps the frame until it reports the transmission, so the frame
 * carries its payload and is returned to its link afterwards.
 */
typedef struct esp_isotp_frame_t {
    twai_frame_t twai_frame;                  /**< Frame seen by the driver, its buffer points to data */
    uint8_t data[ESP_ISOTP_FRAME_MAX_LEN];    /**< Payload */
    SLIST_ENTRY(esp_isotp_frame_t) next;      /**< Member of the free list of its link */
} esp_isotp_frame_t;

// The frame of the driver is the first member, so both share the same address
_Static_assert(offsetof(esp_isotp_frame_t, twai_frame) == 0, "twai_frame has to be the first member");

SLIST_HEAD(esp_isotp_frame_list_t, esp_isotp_frame_t);
SLIST_HEAD(esp_isotp_link_list_t, esp_isotp_link_t);

/**
 * @brief An ISO-TP link
 *
 * The protocol state is only touched by the task holding `lock`. The members
 * after `rx_id` are additionally accessed by the TWAI interrupt and are
 * guarded by `s_lock`.
 */
struct esp_isotp_link_t {
    IsoTpLink core;                           /**< Protocol state of the core */
    esp_isotp_node_t *node;                   /**< TWAI node the link is attached to */
    esp_isotp_link_event_callbacks_t callbacks; /**< Application callbacks, all optional */
    void *user_data;                          /**< Argument of the callbacks */
    uint32_t callback_depth;                  /**< Application callbacks of the link being run */
    esp_isotp_core_params_t params;           /**< Protocol parameters, read by the core */
    uint32_t tx_id;                           /**< Identifier the messages of the link go out with */
    bool tx_ext_id;                           /**< `tx_id` is a 29-bit identifier */
    uint8_t tx_frame_len;                     /**< Payload length of the frames the link sends, above 8 for CAN FD frames */
    bool tx_bitrate_switch;                   /**< The CAN FD frames of the link go out with the bitrate switch */
    uint32_t send_id;                         /**< Identifier the message in flight goes out with */
    bool send_ext_id;                         /**< `send_id` is a 29-bit identifier */
    bool send_other_id;                       /**< The message in flight goes out with another identifier than `tx_id` */
    esp_err_t last_tx_err;                    /**< Driver error behind the last frame that could not be queued */
    uint8_t send_status_seen;                 /**< Core send status at the last check */
    uint8_t receive_status_seen;              /**< Core receive status at the last check */
    int receive_result_seen;                  /**< Core receive result at the last check */
    esp_err_t poll_error;                     /**< Failure the running esp_isotp_link_poll() reports */
    esp_isotp_rx_record_t rx_held;            /**< Start of the next message, waiting for the previous one to be read */
    bool rx_held_valid;                       /**< `rx_held` holds a frame */
    uint8_t *tx_buffer;                       /**< Payload buffer of the core */
    uint8_t *rx_buffer;                       /**< Reassembly buffer of the core */
    StaticSemaphore_t lock_storage;           /**< Storage of `lock` */
    SemaphoreHandle_t lock;                   /**< Serializes the task-side access, recursive for callbacks */

    uint32_t rx_id;                           /**< Identifier received from */
    bool rx_ext_id;                           /**< `rx_id` is a 29-bit identifier */
    bool detached;                            /**< The link is being deleted, no frames are queued for it */
    esp_isotp_rx_queue_t rx_queue;            /**< Received frames waiting for the task */
    uint32_t rx_overflow;                     /**< Frames dropped because `rx_queue` was full */
    struct esp_isotp_frame_list_t tx_free_frames; /**< Frames ready to be used */
    uint32_t tx_free_count;                   /**< Length of `tx_free_frames` */
    esp_isotp_frame_t *tx_frames;             /**< Storage of the frame pool */
    uint32_t tx_frame_count;                  /**< Size of the frame pool */
    SLIST_ENTRY(esp_isotp_link_t) next;       /**< Member of esp_isotp_node_t::links */
    SLIST_ENTRY(esp_isotp_link_t) retired_next; /**< Member of esp_isotp_node_t::retired_links */
};

// The core finds the parameters of its link through the first member
_Static_assert(offsetof(esp_isotp_link_t, core) == 0, "core has to be the first member");

/**
 * @brief Binding of the ISO-TP layer to one TWAI node
 *
 * A TWAI node has a single set of event callbacks, so all links attached to
 * the node share the callbacks registered here and a received frame is handed
 * to the link waiting for its identifier.
 */
struct esp_isotp_node_t {
    twai_node_handle_t twai_node;             /**< Node the callbacks are registered on */
    bool node_started;                        /**< The node was started together with the first link */
    bool ready;                               /**< The callbacks are registered and the first link is attached */
    bool releasing;                           /**< The last link is being deleted and the node is about to be released */
    struct esp_isotp_link_list_t links;              /**< Links attached to the node */
    struct esp_isotp_link_list_t retired_links;      /**< Deleted links whose frames are still owned by the driver */
    twai_frame_t rx_frame;                    /**< Scratch frame of the receive handler */
    uint8_t rx_frame_data[ESP_ISOTP_FRAME_MAX_LEN]; /**< Payload of `rx_frame` */
    SLIST_ENTRY(esp_isotp_node_t) next;       /**< Member of `s_nodes` */
};

SLIST_HEAD(esp_isotp_node_list_t, esp_isotp_node_t);

/**
 * Guards everything the TWAI interrupt touches: the node list, the link lists,
 * the receive queues and the frame pools.
 */
static portMUX_TYPE s_lock = portMUX_INITIALIZER_UNLOCKED;
static struct esp_isotp_node_list_t s_nodes = SLIST_HEAD_INITIALIZER(s_nodes);

/** @brief Smallest power of two that is not smaller than `value` */
static uint32_t esp_isotp_round_up_pow2(uint32_t value)
{
    uint32_t size = 1;

    while (size < value) {
        size <<= 1;
    }
    return size;
}

/** @brief A value of 0 stands for the default */
static uint32_t esp_isotp_or_default(uint32_t value, uint32_t default_value)
{
    return (value != 0) ? value : default_value;
}

/** @brief Check that an identifier fits its frame format */
static esp_err_t esp_isotp_check_id(const esp_isotp_can_id_t *id)
{
    uint32_t max_id = id->extended ? TWAI_EXT_ID_MASK : TWAI_STD_ID_MASK;

    return (id->id <= max_id) ? ESP_OK : ESP_ERR_INVALID_ARG;
}

/**
 * @brief Check that a frame payload length can be put on the bus
 *
 * 0 and 8 are classic CAN frames, the other lengths are CAN FD frames, which
 * need CAN FD to be compiled in.
 */
static esp_err_t esp_isotp_check_frame_len(uint32_t len)
{
    switch (len) {
    case 0:
    case TWAI_FRAME_MAX_LEN:
        return ESP_OK;
    case 12:
    case 16:
    case 20:
    case 24:
    case 32:
    case 48:
    case TWAIFD_FRAME_MAX_LEN:
        return ESP_ISOTP_CAN_FD ? ESP_OK : ESP_ERR_NOT_SUPPORTED;
    default:
        return ESP_ERR_INVALID_ARG;
    }
}

/* ------------------------------------------------ Frame pool and receive queue ------------------------------------------------ */

/**
 * @brief Put a received frame into the receive queue of a link
 *
 * @note Interrupt context, `s_lock` must be held.
 */
static inline IRAM_ATTR void esp_isotp_rx_queue_push(esp_isotp_link_t *link, const uint8_t *data, uint8_t len)
{
    esp_isotp_rx_queue_t *queue = &link->rx_queue;
    esp_isotp_rx_record_t *record;

    if (queue->head - queue->tail > queue->size_mask) {
        link->rx_overflow++;
        return;
    }
    record = &queue->records[queue->head & queue->size_mask];
    record->len = len;
    memcpy(record->data, data, len);
    queue->head++;
}

/** @brief Take the oldest received frame out of the receive queue of a link */
static bool esp_isotp_rx_queue_pop(esp_isotp_link_t *link, esp_isotp_rx_record_t *record)
{
    esp_isotp_rx_queue_t *queue = &link->rx_queue;
    bool has_record = false;

    portENTER_CRITICAL(&s_lock);
    if (queue->tail != queue->head) {
        *record = queue->records[queue->tail & queue->size_mask];
        queue->tail++;
        has_record = true;
    }
    portEXIT_CRITICAL(&s_lock);

    return has_record;
}

/** @brief Take a frame out of the pool of a link, NULL when every frame is with the driver */
static esp_isotp_frame_t *esp_isotp_frame_alloc(esp_isotp_link_t *link)
{
    esp_isotp_frame_t *frame = NULL;

    portENTER_CRITICAL(&s_lock);
    frame = SLIST_FIRST(&link->tx_free_frames);
    if (frame != NULL) {
        SLIST_REMOVE_HEAD(&link->tx_free_frames, next);
        link->tx_free_count--;
    }
    portEXIT_CRITICAL(&s_lock);

    return frame;
}

/** @brief Put a frame back into the pool of its link */
static void esp_isotp_frame_free(esp_isotp_link_t *link, esp_isotp_frame_t *frame)
{
    portENTER_CRITICAL(&s_lock);
    SLIST_INSERT_HEAD(&link->tx_free_frames, frame, next);
    link->tx_free_count++;
    portEXIT_CRITICAL(&s_lock);
}

/** @brief Number of frames of a link that are with the TWAI driver, `s_lock` must be held */
static inline uint32_t esp_isotp_frames_in_flight(const esp_isotp_link_t *link)
{
    return link->tx_frame_count - link->tx_free_count;
}

/** @brief Free a link and its frame pool, once the driver owns no frame of it any more */
static void esp_isotp_link_free(esp_isotp_link_t *link)
{
    vSemaphoreDelete(link->lock);
    free(link->tx_frames);
    free(link);
}

/**
 * @brief Drop a link whose frames the driver will never report
 *
 * The driver may still read those frames if the application starts the node
 * again, so their storage is kept for good.
 *
 * @param[in] link Link to drop, not attached to its node any more
 * @param[in] in_flight Frames of the link the driver still holds
 */
static void esp_isotp_link_abandon(esp_isotp_link_t *link, uint32_t in_flight)
{
    ESP_LOGW(TAG, "%" PRIu32 " frame(s) are still owned by the TWAI driver, their memory is kept", in_flight);
    vSemaphoreDelete(link->lock);
    free(link);
}

/**
 * @brief Wait for the frames the driver still holds and take back the ones it never reports
 *
 * A frame whose transmission is aborted, for example by a bus-off or a stopped
 * node, is not reported by the driver and would be missing from the free list
 * of its link for good. Once the driver is idle it cannot report anything any
 * more, so every frame missing from the free list belongs to the link again.
 *
 * @note The caller holds the lock of the link.
 */
static void esp_isotp_frames_drain(esp_isotp_link_t *link, int timeout_ms)
{
    esp_isotp_frame_t *frame;
    uint32_t missing;

    if (twai_node_transmit_wait_all_done(link->node->twai_node, timeout_ms) != ESP_OK) {
        return;    // still transmitting, or the node is stopped or bus-off
    }
    portENTER_CRITICAL(&s_lock);
    missing = esp_isotp_frames_in_flight(link);
    if (missing != 0) {
        SLIST_INIT(&link->tx_free_frames);
        for (uint32_t i = 0; i < link->tx_frame_count; i++) {
            frame = &link->tx_frames[i];
            SLIST_INSERT_HEAD(&link->tx_free_frames, frame, next);
        }
        link->tx_free_count = link->tx_frame_count;
    }
    portEXIT_CRITICAL(&s_lock);
    if (missing != 0) {
        ESP_LOGW(TAG, "%" PRIu32 " frame(s) were not reported by the TWAI driver and are taken back", missing);
    }
}

/** @brief Tell whether a frame lies in the pool of a link, `s_lock` must be held */
static inline IRAM_ATTR bool esp_isotp_frame_in_pool(const esp_isotp_link_t *link, const twai_frame_t *twai_frame)
{
    uintptr_t frame = (uintptr_t)twai_frame;
    uintptr_t first = (uintptr_t)link->tx_frames;

    return frame >= first && frame < first + link->tx_frame_count * sizeof(esp_isotp_frame_t);
}

/**
 * @brief Find the link whose pool a transmitted frame belongs to
 *
 * @note Interrupt context, `s_lock` must be held. Returns NULL for frames of
 *       the application.
 */
static inline IRAM_ATTR esp_isotp_link_t *esp_isotp_frame_pool_of(const esp_isotp_node_t *node, const twai_frame_t *twai_frame)
{
    esp_isotp_link_t *link;

    SLIST_FOREACH(link, &node->links, next) {
        if (esp_isotp_frame_in_pool(link, twai_frame)) {
            return link;
        }
    }
    SLIST_FOREACH(link, &node->retired_links, retired_next) {
        if (esp_isotp_frame_in_pool(link, twai_frame)) {
            return link;
        }
    }
    return NULL;
}

/* ------------------------------------------------------- TWAI interrupt ------------------------------------------------------ */

/**
 * @brief Hand a received TWAI frame to the link waiting for its identifier
 *
 * @note Runs in interrupt context. The frame is only queued here, the protocol
 *       is run by the task calling esp_isotp_link_poll().
 */
static IRAM_ATTR bool esp_isotp_on_rx_done(twai_node_handle_t twai_node, const twai_rx_done_event_data_t *edata, void *user_ctx)
{
    esp_isotp_node_t *node = (esp_isotp_node_t *)user_ctx;
    twai_frame_t *frame = &node->rx_frame;
    esp_isotp_link_t *link;
    uint32_t len;

    (void)edata;
    if (twai_node_receive_from_isr(twai_node, frame) != ESP_OK) {
        return false;
    }

    // Remote frames carry no data
    if (frame->header.rtr) {
        return false;
    }
    // The driver leaves buffer_len at the capacity it was given, so the length comes from the DLC
#if ESP_ISOTP_CAN_FD
    if (frame->header.dlc > TWAIFD_FRAME_MAX_DLC) {
        return false;
    }
    if (frame->header.fdf) {
        len = twaifd_dlc2len(frame->header.dlc);
    } else {
        // Of a classic frame with a DLC above 8, only 8 bytes are on the bus
        len = (frame->header.dlc < TWAI_FRAME_MAX_LEN) ? frame->header.dlc : TWAI_FRAME_MAX_LEN;
    }
#else
    if (frame->header.fdf || frame->header.dlc > TWAI_FRAME_MAX_DLC) {
        return false;    // CAN FD frames are not enabled, a classic DLC above 8 still means 8 bytes
    }
    len = frame->header.dlc;
#endif
    if (len < 2 || len > sizeof(node->rx_frame_data)) {
        return false;    // too short to carry a protocol control information
    }

    portENTER_CRITICAL_ISR(&s_lock);
    SLIST_FOREACH(link, &node->links, next) {
        if (!link->detached && link->rx_id == frame->header.id && link->rx_ext_id == (frame->header.ide != 0)) {
            esp_isotp_rx_queue_push(link, frame->buffer, (uint8_t)len);
            break;
        }
    }
    portEXIT_CRITICAL_ISR(&s_lock);

    return false;
}

/**
 * @brief Return a transmitted frame to the pool of its link
 *
 * The completion is reported for every frame of the node, also for the frames
 * the application sends itself, so the frame is looked up in the pools first.
 *
 * @note Runs in interrupt context.
 */
static IRAM_ATTR bool esp_isotp_on_tx_done(twai_node_handle_t twai_node, const twai_tx_done_event_data_t *edata, void *user_ctx)
{
    esp_isotp_node_t *node = (esp_isotp_node_t *)user_ctx;
    esp_isotp_link_t *link;
    esp_isotp_frame_t *frame;

    (void)twai_node;
    if (edata->done_tx_frame == NULL) {
        return false;
    }

    portENTER_CRITICAL_ISR(&s_lock);
    link = esp_isotp_frame_pool_of(node, edata->done_tx_frame);
    if (link != NULL) {
        frame = (esp_isotp_frame_t *)edata->done_tx_frame;
        SLIST_INSERT_HEAD(&link->tx_free_frames, frame, next);
        link->tx_free_count++;
    }
    portEXIT_CRITICAL_ISR(&s_lock);

    return false;
}

/* --------------------------------------------------------- Node binding ------------------------------------------------------ */

/** @brief Find the binding of a TWAI node, `s_lock` must be held */
static esp_isotp_node_t *esp_isotp_node_find(twai_node_handle_t twai_node)
{
    esp_isotp_node_t *node;

    SLIST_FOREACH(node, &s_nodes, next) {
        if (node->twai_node == twai_node) {
            return node;
        }
    }
    return NULL;
}

/** @brief Tell whether a link of the node already receives from the identifier, `s_lock` must be held */
static bool esp_isotp_rx_id_in_use(const esp_isotp_node_t *node, uint32_t rx_id, bool rx_ext_id)
{
    esp_isotp_link_t *link;

    SLIST_FOREACH(link, &node->links, next) {
        if (!link->detached && link->rx_id == rx_id && link->rx_ext_id == rx_ext_id) {
            return true;
        }
    }
    return false;
}

/**
 * @brief Free the retired links of a node whose frames have all been reported
 *
 * A link deleted while the TWAI driver still owns frames of it is kept until
 * the driver reports those frames. They are collected here whenever the node
 * is touched from a task.
 */
static void esp_isotp_collect_retired(esp_isotp_node_t *node)
{
    struct esp_isotp_link_list_t collected = SLIST_HEAD_INITIALIZER(collected);
    esp_isotp_link_t *link;
    esp_isotp_link_t *next;
    esp_isotp_link_t *to_free;

    portENTER_CRITICAL(&s_lock);
    link = SLIST_FIRST(&node->retired_links);
    while (link != NULL) {
        next = SLIST_NEXT(link, retired_next);
        if (esp_isotp_frames_in_flight(link) == 0) {
            SLIST_REMOVE(&node->retired_links, link, esp_isotp_link_t, retired_next);
            SLIST_INSERT_HEAD(&collected, link, retired_next);
        }
        link = next;
    }
    portEXIT_CRITICAL(&s_lock);

    link = SLIST_FIRST(&collected);
    while (link != NULL) {
        to_free = link;
        link = SLIST_NEXT(link, retired_next);
        esp_isotp_link_free(to_free);
    }
}

/**
 * @brief Drop the retired links of a node whose callbacks have been released
 *
 * Nothing will report their frames any more. Unlike esp_isotp_collect_retired()
 * this takes the links whether or not the driver still holds frames of them.
 *
 * @note The node is not used by the interrupt any more. Its list of retired
 *       links is left empty.
 */
static void esp_isotp_retired_abandon(esp_isotp_node_t *node)
{
    struct esp_isotp_link_list_t retired = SLIST_HEAD_INITIALIZER(retired);
    esp_isotp_link_t *link;
    esp_isotp_link_t *next;
    uint32_t in_flight;

    portENTER_CRITICAL(&s_lock);
    retired = node->retired_links;
    SLIST_INIT(&node->retired_links);
    portEXIT_CRITICAL(&s_lock);

    link = SLIST_FIRST(&retired);
    while (link != NULL) {
        next = SLIST_NEXT(link, retired_next);
        portENTER_CRITICAL(&s_lock);
        in_flight = esp_isotp_frames_in_flight(link);
        portEXIT_CRITICAL(&s_lock);
        esp_isotp_link_abandon(link, in_flight);
        link = next;
    }
}

/**
 * @brief Stop the node and release its event callbacks
 *
 * Called when the last link of a node is deleted. A node that is enabled but
 * bus-off refuses to be disabled; its callbacks can still be released, and the
 * node then keeps running under the control of the application.
 */
static esp_err_t esp_isotp_node_release(esp_isotp_node_t *node)
{
    esp_err_t ret = twai_node_disable(node->twai_node);
    twai_event_callbacks_t no_callbacks = { 0 };

    // ESP_ERR_INVALID_STATE: the node is stopped already, or is bus-off and keeps running
    if (ret != ESP_OK && ret != ESP_ERR_INVALID_STATE) {
        return ret;
    }
    return twai_node_register_event_callbacks(node->twai_node, &no_callbacks, NULL);
}

/* ---------------------------------------------------------- Port of the core ------------------------------------------------- */

const esp_isotp_core_params_t *esp_isotp_core_params(const IsoTpLink *core)
{
    return &((const esp_isotp_link_t *)core)->params;
}

uint32_t isotp_user_get_us(void)
{
    return (uint32_t)esp_timer_get_time();
}

int isotp_user_send_can(const uint32_t arbitration_id, const uint8_t *data, const uint8_t size, const uint8_t flags, void *user_data)
{
    esp_isotp_link_t *link = (esp_isotp_link_t *)user_data;
    esp_isotp_frame_t *frame;
    uint32_t frame_id;
    bool frame_ext_id;
    esp_err_t ret;

    (void)arbitration_id;
    // Validate before taking a frame, so that no frame leaves the pool in vain
    if (link == NULL || data == NULL || size == 0 || size > ESP_ISOTP_FRAME_MAX_LEN) {
        return ISOTP_RET_ERROR;
    }
    frame_id = link->tx_id;
    frame_ext_id = link->tx_ext_id;
    // The core sends the first frame of a message with the identifier of esp_isotp_link_send_with_id(),
    // but its consecutive frames with the configured one. A message goes out on one identifier, so
    // the frames of the link come from here; flow control frames belong to a reception and keep the
    // configured identifier.
    if (link->send_other_id && (data[0] & 0xF0) != ESP_ISOTP_PCI_FLOW_CONTROL) {
        frame_id = link->send_id;
        frame_ext_id = link->send_ext_id;
    }

    frame = esp_isotp_frame_alloc(link);
    if (frame == NULL) {
        // Every frame is still with the driver, or was never reported by it
        esp_isotp_frames_drain(link, 0);
        frame = esp_isotp_frame_alloc(link);
    }
    if (frame == NULL) {
        return ISOTP_RET_NOSPACE;    // every frame is still with the driver, try again later
    }
    frame->twai_frame.header.id = frame_id;
    frame->twai_frame.header.ide = frame_ext_id;
#if ESP_ISOTP_CAN_FD
    // Every frame of a CAN FD link is a CAN FD frame, a short one as well, so the format comes
    // from the link and not from the length of the frame
    frame->twai_frame.header.fdf = (flags & ISOTP_CAN_FRAME_FLAG_FD) ? 1 : 0;
    frame->twai_frame.header.brs = (frame->twai_frame.header.fdf != 0 && link->tx_bitrate_switch) ? 1 : 0;
#else
    (void)flags;
#endif
    // The driver derives the DLC from the length
    frame->twai_frame.buffer_len = size;
    memcpy(frame->data, data, size);

    ret = twai_node_transmit(link->node->twai_node, &frame->twai_frame, 0);
    if (ret == ESP_OK) {
        return ISOTP_RET_OK;
    }
    esp_isotp_frame_free(link, frame);

    if (ret == ESP_ERR_TIMEOUT) {
        return ISOTP_RET_NOSPACE;    // transmit queue of the driver is full, try again later
    }
    if (ret == ESP_ERR_INVALID_ARG) {
        // The driver refuses the bitrate switch as long as the node has no data phase timing
        ret = ESP_ERR_NOT_SUPPORTED;
    }
    link->last_tx_err = ret;
    return ISOTP_RET_ERROR;
}

void isotp_user_debug(const char *message, ...)
{
    va_list args;

    va_start(args, message);
    esp_log_writev(ESP_LOG_DEBUG, TAG, message, args);
    va_end(args);
}

static void esp_isotp_link_received(void *core, const uint8_t *data, uint32_t size, void *user_arg)
{
    esp_isotp_link_t *link = (esp_isotp_link_t *)user_arg;

    (void)core;
    link->callback_depth++;
    link->callbacks.on_received(link, data, size, link->user_data);
    link->callback_depth--;
}

static void esp_isotp_link_sent(void *core, uint32_t tx_size, void *user_arg)
{
    esp_isotp_link_t *link = (esp_isotp_link_t *)user_arg;

    (void)core;
    link->callback_depth++;
    link->callbacks.on_sent(link, tx_size, link->user_data);
    link->callback_depth--;
}

/* ------------------------------------------------------- Link servicing ----------------------------------------------------- */

/** @brief Translate the result of an aborted transmission into an error code */
static esp_err_t esp_isotp_tx_result_to_error(int result)
{
    switch (result) {
    case ISOTP_PROTOCOL_RESULT_TIMEOUT_BS:   return ESP_ERR_TIMEOUT;
    case ISOTP_PROTOCOL_RESULT_WFT_OVRN:     return ESP_ERR_INVALID_RESPONSE;
    case ISOTP_PROTOCOL_RESULT_INVALID_FS:   return ESP_ERR_INVALID_RESPONSE;
    case ISOTP_PROTOCOL_RESULT_BUFFER_OVFLW: return ESP_ERR_NO_MEM;
    default:                                 return ESP_FAIL;
    }
}

/** @brief Translate the result of an aborted reception into an error code */
static esp_err_t esp_isotp_rx_result_to_error(int result)
{
    switch (result) {
    case ISOTP_PROTOCOL_RESULT_TIMEOUT_CR:   return ESP_ERR_TIMEOUT;
    case ISOTP_PROTOCOL_RESULT_WRONG_SN:     return ESP_ERR_INVALID_RESPONSE;
    case ISOTP_PROTOCOL_RESULT_UNEXP_PDU:    return ESP_ERR_INVALID_RESPONSE;
    case ISOTP_PROTOCOL_RESULT_BUFFER_OVFLW: return ESP_ERR_NO_MEM;
    default:                                 return ESP_FAIL;
    }
}

/**
 * @brief Report a failed transmission or reception exactly once
 *
 * The failure goes to the error callback of the link; without one it is
 * returned by the esp_isotp_link_poll() running.
 */
static void esp_isotp_link_report(esp_isotp_link_t *link, esp_err_t error, bool transmitting)
{
    if (link->callbacks.on_error != NULL) {
        link->callback_depth++;
        link->callbacks.on_error(link, error, transmitting, link->user_data);
        link->callback_depth--;
    } else if (link->poll_error == ESP_OK) {
        link->poll_error = error;
    }
}

/**
 * @brief Look out for a transmission or reception that just ended
 *
 * The core keeps a result code but has no way to report it, so its statuses
 * and results are compared with the ones seen at the previous call.
 *
 * @note The caller holds the lock of the link.
 */
static void esp_isotp_link_collect_result(esp_isotp_link_t *link)
{
    int receive_result = link->core.receive_protocol_result;

    // A message that does not fit is refused before a reception starts, only its result tells
    if (receive_result != link->receive_result_seen && receive_result == ISOTP_PROTOCOL_RESULT_BUFFER_OVFLW) {
        esp_isotp_link_report(link, ESP_ERR_NO_MEM, false);
    }
    link->receive_result_seen = receive_result;

    if (link->receive_status_seen == ISOTP_RECEIVE_STATUS_INPROGRESS && link->core.receive_status != ISOTP_RECEIVE_STATUS_INPROGRESS) {
        // Over: completed, aborted, or cut short by an unexpected message
        if (receive_result != ISOTP_PROTOCOL_RESULT_OK && receive_result != ISOTP_PROTOCOL_RESULT_BUFFER_OVFLW) {
            esp_isotp_link_report(link, esp_isotp_rx_result_to_error(receive_result), false);
        }
    }
    link->receive_status_seen = link->core.receive_status;

    if (link->send_status_seen == ISOTP_SEND_STATUS_INPROGRESS && link->core.send_status != ISOTP_SEND_STATUS_INPROGRESS) {
        // The message is over, one way or the other; the frames of the link use the configured identifier again
        link->send_other_id = false;
        if (link->core.send_status == ISOTP_SEND_STATUS_ERROR) {
            esp_isotp_link_report(link, esp_isotp_tx_result_to_error(link->core.send_protocol_result), true);
        }
    }
    link->send_status_seen = link->core.send_status;
}

/**
 * @brief Run the protocol of a link until it makes no further progress
 *
 * Feeds the queued frames to the core, then services its timers and transmits
 * the consecutive frames that are due.
 *
 * @note The caller holds the lock of the link.
 */
static void esp_isotp_link_service(esp_isotp_link_t *link)
{
    esp_isotp_rx_record_t record;
    uint32_t overflow;
    uint32_t budget;

    // Dropped frames are the root cause of whatever follows, report them first
    portENTER_CRITICAL(&s_lock);
    overflow = link->rx_overflow;
    link->rx_overflow = 0;
    portEXIT_CRITICAL(&s_lock);
    if (overflow != 0) {
        ESP_LOGW(TAG, "Receive queue overflowed, %" PRIu32 " frame(s) dropped", overflow);
        esp_isotp_link_report(link, ESP_ERR_NO_MEM, false);
    }

    // Leave frames that keep arriving during this call for the next one
    budget = 2 * (link->rx_queue.size_mask + 1);
    while (budget-- > 0) {
        if (link->rx_held_valid) {
            record = link->rx_held;
            link->rx_held_valid = false;
        } else if (!esp_isotp_rx_queue_pop(link, &record)) {
            break;
        }
        // Without a receive callback a message occupies the receive buffer until the application
        // reads it. The next message waits, but flow control frames pass: they belong to a
        // transmission of this link and must not be held up by a pending reception.
        if (link->callbacks.on_received == NULL && link->core.receive_status == ISOTP_RECEIVE_STATUS_FULL
                && (record.data[0] & 0xF0) != ESP_ISOTP_PCI_FLOW_CONTROL) {
            link->rx_held = record;
            link->rx_held_valid = true;
            break;
        }

        isotp_on_can_message(&link->core, record.data, record.len);
        esp_isotp_link_collect_result(link);
    }

    // The core sends at most one consecutive frame per call, so keep calling it
    // while it makes progress; it stops by itself at the block size or at STmin.
    while (true) {
        uint32_t offset = link->core.send_offset;

        isotp_poll(&link->core);
        esp_isotp_link_collect_result(link);
        if (link->core.send_offset == offset) {
            break;
        }
    }
}

/* ----------------------------------------------------------- Public API ------------------------------------------------------ */

esp_err_t esp_isotp_new_link(twai_node_handle_t twai_node, const esp_isotp_link_config_t *config, esp_isotp_link_handle_t *ret_link)
{
    esp_err_t ret = ESP_OK;
    esp_isotp_link_t *link = NULL;
    esp_isotp_node_t *node = NULL;
    esp_isotp_node_t *node_candidate = NULL;
    esp_isotp_frame_t *frame;
    uint32_t rx_queue_size;
    uint32_t pool_size;
    bool node_created = false;
    bool attached = false;

    ESP_RETURN_ON_FALSE(twai_node && config && ret_link, ESP_ERR_INVALID_ARG, TAG, "invalid argument");
    ESP_RETURN_ON_ERROR(esp_isotp_check_id(&config->tx_id), TAG, "tx_id exceeds the range of its frame format");
    ESP_RETURN_ON_ERROR(esp_isotp_check_id(&config->rx_id), TAG, "rx_id exceeds the range of its frame format");
    ESP_RETURN_ON_FALSE(config->tx_buffer_size > 0 && config->rx_buffer_size > 0, ESP_ERR_INVALID_SIZE, TAG, "tx_buffer_size and rx_buffer_size must be greater than 0");
    ESP_RETURN_ON_FALSE(esp_isotp_check_frame_len(config->tx_frame_len) != ESP_ERR_NOT_SUPPORTED, ESP_ERR_NOT_SUPPORTED, TAG,
                        "tx_frame_len asks for CAN FD frames, enable CONFIG_ISO_TP_ENABLE_CAN_FD first");
    ESP_RETURN_ON_ERROR(esp_isotp_check_frame_len(config->tx_frame_len), TAG, "tx_frame_len is not a payload length a CAN frame can have");
    ESP_RETURN_ON_FALSE(config->params.block_size <= UINT8_MAX && config->params.max_wait_frames <= UINT8_MAX
                        && config->params.st_min_us <= ESP_ISOTP_ST_MIN_MAX_US
                        && config->params.response_timeout_us <= INT32_MAX,
                        ESP_ERR_INVALID_ARG, TAG, "protocol parameter out of range");
    ESP_ISOTP_RETURN_NOT_IN_ISR();
    *ret_link = NULL;

    pool_size = esp_isotp_or_default(config->tx_frame_pool_size, CONFIG_ISO_TP_TX_FRAME_POOL_SIZE);
    // A block of consecutive frames can arrive back-to-back, the queue has to hold it entirely
    rx_queue_size = CONFIG_ISO_TP_DEFAULT_BLOCK_SIZE + ESP_ISOTP_RX_QUEUE_MARGIN;
    if (rx_queue_size < ESP_ISOTP_RX_QUEUE_MIN) {
        rx_queue_size = ESP_ISOTP_RX_QUEUE_MIN;
    }
    rx_queue_size = esp_isotp_round_up_pow2(rx_queue_size);

    // The buffers of the core can live anywhere, everything else is touched by the TWAI interrupt
    link = heap_caps_calloc(1, sizeof(*link), ESP_ISOTP_ISR_MEM_CAPS);
    node_candidate = heap_caps_calloc(1, sizeof(*node_candidate), ESP_ISOTP_ISR_MEM_CAPS);
    ESP_GOTO_ON_FALSE(link && node_candidate, ESP_ERR_NO_MEM, err, TAG, "link allocation failed");
    link->tx_buffer = calloc(1, config->tx_buffer_size);
    link->rx_buffer = calloc(1, config->rx_buffer_size);
    link->tx_frames = heap_caps_calloc(pool_size, sizeof(*link->tx_frames), ESP_ISOTP_ISR_MEM_CAPS);
    link->rx_queue.records = heap_caps_calloc(rx_queue_size, sizeof(*link->rx_queue.records), ESP_ISOTP_ISR_MEM_CAPS);
    ESP_GOTO_ON_FALSE(link->tx_buffer && link->rx_buffer && link->tx_frames && link->rx_queue.records, ESP_ERR_NO_MEM, err, TAG, "buffer allocation failed");

    link->lock = xSemaphoreCreateRecursiveMutexStatic(&link->lock_storage);
    assert(link->lock != NULL);

    link->rx_id = config->rx_id.id;
    link->rx_ext_id = config->rx_id.extended;
    link->rx_queue.size_mask = rx_queue_size - 1;

    link->tx_frame_count = pool_size;
    for (uint32_t i = 0; i < pool_size; i++) {
        frame = &link->tx_frames[i];
        frame->twai_frame.buffer = frame->data;
        frame->twai_frame.buffer_len = sizeof(frame->data);
        SLIST_INSERT_HEAD(&link->tx_free_frames, frame, next);
    }
    link->tx_free_count = pool_size;

    // Parameters left at 0 take the defaults of the menu
    link->params.block_size = esp_isotp_or_default(config->params.block_size, CONFIG_ISO_TP_DEFAULT_BLOCK_SIZE);
    link->params.st_min_us = esp_isotp_or_default(config->params.st_min_us, CONFIG_ISO_TP_DEFAULT_ST_MIN_US);
    link->params.response_timeout_us = esp_isotp_or_default(config->params.response_timeout_us, CONFIG_ISO_TP_DEFAULT_RESPONSE_TIMEOUT_US);
    link->params.max_wait_frames = esp_isotp_or_default(config->params.max_wait_frames, CONFIG_ISO_TP_MAX_WFT_NUMBER);

    isotp_init_link(&link->core, config->tx_id.id, link->tx_buffer, config->tx_buffer_size, link->rx_buffer, config->rx_buffer_size);
    link->core.receive_arbitration_id = config->rx_id.id;
    link->core.user_send_can_arg = link;
    link->send_status_seen = link->core.send_status;
    link->receive_status_seen = link->core.receive_status;
    link->receive_result_seen = link->core.receive_protocol_result;
    link->poll_error = ESP_OK;

    // A frame length above 8 makes every frame of the link a CAN FD frame
    link->tx_frame_len = (config->tx_frame_len != 0) ? (uint8_t)config->tx_frame_len : TWAI_FRAME_MAX_LEN;
#if ESP_ISOTP_CAN_FD
    link->tx_bitrate_switch = config->tx_bitrate_switch;
    if (config->tx_frame_len > TWAI_FRAME_MAX_LEN) {
        ESP_GOTO_ON_FALSE(isotp_set_tx_dl(&link->core, (uint8_t)config->tx_frame_len) == ISOTP_RET_OK, ESP_ERR_INVALID_ARG, err, TAG, "the core refused tx_frame_len");
    }
#endif

    link->tx_id = config->tx_id.id;
    link->tx_ext_id = config->tx_id.extended;
    link->send_id = config->tx_id.id;
    link->send_ext_id = config->tx_id.extended;

    link->callbacks = config->callbacks;
    link->user_data = config->user_data;
    if (link->callbacks.on_received != NULL) {
        isotp_set_rx_done_cb(&link->core, esp_isotp_link_received, link);
    }
    if (link->callbacks.on_sent != NULL) {
        isotp_set_tx_done_cb(&link->core, esp_isotp_link_sent, link);
    }

    portENTER_CRITICAL(&s_lock);
    node = esp_isotp_node_find(twai_node);
    if (node == NULL) {
        // First link on this node: take the new binding, marked as not ready until the callbacks are registered
        node = node_candidate;
        node_candidate = NULL;
        node->twai_node = twai_node;
        node->rx_frame.buffer = node->rx_frame_data;
        node->rx_frame.buffer_len = sizeof(node->rx_frame_data);
        SLIST_INSERT_HEAD(&s_nodes, node, next);
        node_created = true;
    } else if (!node->ready || node->releasing) {
        node = NULL;    // the first link of this node is being attached, or the last one deleted
    } else if (esp_isotp_rx_id_in_use(node, link->rx_id, link->rx_ext_id)) {
        node = NULL;
        ret = ESP_ERR_INVALID_ARG;
    }
    if (node != NULL) {
        link->node = node;
        SLIST_INSERT_HEAD(&node->links, link, next);
        attached = true;
    }
    portEXIT_CRITICAL(&s_lock);
    free(node_candidate);
    node_candidate = NULL;
    if (!attached) {
        if (ret == ESP_OK) {
            ret = ESP_ERR_INVALID_STATE;
        }
        ESP_LOGW(TAG, "cannot attach the link (rx_id 0x%" PRIx32 "%s): %s", config->rx_id.id, config->rx_id.extended ? " extended" : "",
                 esp_err_to_name(ret));
        goto err;
    }
    if (!node_created) {
        esp_isotp_collect_retired(node);
    }

    if (node_created) {
        // Only possible while the node is stopped
        twai_event_callbacks_t cbs = {
            .on_rx_done = esp_isotp_on_rx_done,
            .on_tx_done = esp_isotp_on_tx_done,
        };
        ret = twai_node_register_event_callbacks(twai_node, &cbs, node);
        if (ret != ESP_OK) {
            ESP_LOGW(TAG, "cannot register on the TWAI node: %s. Create the ISO-TP links before starting the node", esp_err_to_name(ret));
            goto rollback;
        }
        ret = twai_node_enable(twai_node);
        if (ret != ESP_OK) {
            ESP_LOGW(TAG, "cannot start the TWAI node: %s", esp_err_to_name(ret));
            twai_event_callbacks_t no_callbacks = { 0 };
            (void)twai_node_register_event_callbacks(twai_node, &no_callbacks, NULL);
            goto rollback;
        }
        portENTER_CRITICAL(&s_lock);
        node->node_started = true;
        node->ready = true;
        portEXIT_CRITICAL(&s_lock);
    }

    *ret_link = link;
    return ESP_OK;

rollback:
    // The callbacks of the node were never registered, or have just been released again
    portENTER_CRITICAL(&s_lock);
    SLIST_REMOVE(&node->links, link, esp_isotp_link_t, next);
    SLIST_REMOVE(&s_nodes, node, esp_isotp_node_t, next);
    portEXIT_CRITICAL(&s_lock);
    free(node);

err:
    if (link != NULL) {
        if (link->lock != NULL) {
            vSemaphoreDelete(link->lock);
        }
        free(link->rx_queue.records);
        free(link->tx_frames);
        free(link->rx_buffer);
        free(link->tx_buffer);
        free(link);
    }
    return ret;
}

esp_err_t esp_isotp_link_send_with_id(esp_isotp_link_handle_t link, const esp_isotp_can_id_t *id, const uint8_t *data, uint32_t size)
{
    esp_err_t ret;
    int core_ret;

    ESP_RETURN_ON_FALSE(link && id && data && size > 0, ESP_ERR_INVALID_ARG, TAG, "invalid argument");
    ESP_RETURN_ON_ERROR(esp_isotp_check_id(id), TAG, "id exceeds the range of its frame format");
    // The length field of a first frame carries 4095 at most, a longer message needs the CAN FD format
    ESP_RETURN_ON_FALSE(link->tx_frame_len > TWAI_FRAME_MAX_LEN || size <= ESP_ISOTP_CLASSIC_MAX_PAYLOAD, ESP_ERR_NOT_SUPPORTED, TAG,
                        "messages longer than 4095 bytes need CAN FD frames");
    ESP_ISOTP_RETURN_NOT_IN_ISR();

    xSemaphoreTakeRecursive(link->lock, portMAX_DELAY);
    link->last_tx_err = ESP_FAIL;
    // The frames of a multi-frame message go out from esp_isotp_link_poll() with the identifier and
    // format kept here until the message is over, see esp_isotp_link_collect_result()
    link->send_id = id->id;
    link->send_ext_id = id->extended;
    link->send_other_id = id->id != link->tx_id || id->extended != link->tx_ext_id;

    core_ret = isotp_send_with_id(&link->core, id->id, data, size);
    if (link->core.send_status != ISOTP_SEND_STATUS_INPROGRESS) {
        // A single frame, or nothing at all
        link->send_other_id = false;
    }

    switch (core_ret) {
    case ISOTP_RET_OK:         ret = ESP_OK; break;
    case ISOTP_RET_INPROGRESS: ret = ESP_ERR_NOT_FINISHED; break;
    case ISOTP_RET_OVERFLOW:   ret = ESP_ERR_NO_MEM; break;
    case ISOTP_RET_NOSPACE:    ret = ESP_ERR_TIMEOUT; break;
    case ISOTP_RET_ERROR:      ret = link->last_tx_err; break;
    default:                   ret = ESP_FAIL; break;
    }
    if (ret != ESP_OK && ret != ESP_ERR_NOT_FINISHED && ret != ESP_ERR_TIMEOUT) {
        ESP_LOGW(TAG, "send failed: %s", esp_err_to_name(ret));
    }
    esp_isotp_link_collect_result(link);
    xSemaphoreGiveRecursive(link->lock);

    return ret;
}

esp_err_t esp_isotp_link_send(esp_isotp_link_handle_t link, const uint8_t *data, uint32_t size)
{
    ESP_RETURN_ON_FALSE(link != NULL, ESP_ERR_INVALID_ARG, TAG, "invalid argument");

    esp_isotp_can_id_t id = {
        .id = link->tx_id,
        .extended = link->tx_ext_id,
    };
    return esp_isotp_link_send_with_id(link, &id, data, size);
}

esp_err_t esp_isotp_link_receive(esp_isotp_link_handle_t link, uint8_t *data, uint32_t size, uint32_t *received_size)
{
    esp_err_t ret;

    ESP_RETURN_ON_FALSE(link && data && size > 0 && received_size, ESP_ERR_INVALID_ARG, TAG, "invalid argument");
    ESP_ISOTP_RETURN_NOT_IN_ISR();
    *received_size = 0;

    xSemaphoreTakeRecursive(link->lock, portMAX_DELAY);
    if (link->callbacks.on_received != NULL) {
        // With the callback the core hands every message to the application itself
        ret = ESP_ERR_INVALID_STATE;
    } else {
        // The core copies what fits and hands the message over, so a short buffer has to be reported
        bool truncated = link->core.receive_size > size;

        switch (isotp_receive(&link->core, data, size, received_size)) {
        case ISOTP_RET_OK:      ret = truncated ? ESP_ERR_INVALID_SIZE : ESP_OK; break;
        case ISOTP_RET_NO_DATA: ret = ESP_ERR_NOT_FOUND; break;
        default:                ret = ESP_FAIL; break;
        }
    }
    xSemaphoreGiveRecursive(link->lock);

    return ret;
}

esp_err_t esp_isotp_link_poll(esp_isotp_link_handle_t link)
{
    esp_err_t ret;

    ESP_RETURN_ON_FALSE(link != NULL, ESP_ERR_INVALID_ARG, TAG, "invalid argument");
    ESP_ISOTP_RETURN_NOT_IN_ISR();

    xSemaphoreTakeRecursive(link->lock, portMAX_DELAY);
    if (link->callback_depth != 0) {
        // Servicing the link from its own callback would run the protocol on top of itself
        ESP_LOGW(TAG, "a link cannot be serviced from its own callback");
        ret = ESP_ERR_INVALID_STATE;
    } else {
        link->poll_error = ESP_OK;
        esp_isotp_link_service(link);
        ret = link->poll_error;
    }
    xSemaphoreGiveRecursive(link->lock);

    return ret;
}

esp_err_t esp_isotp_link_delete(esp_isotp_link_handle_t link)
{
    esp_isotp_node_t *node;
    esp_err_t ret;
    bool last_link;
    uint32_t in_flight;

    ESP_RETURN_ON_FALSE(link != NULL, ESP_ERR_INVALID_ARG, TAG, "invalid argument");
    ESP_ISOTP_RETURN_NOT_IN_ISR();

    xSemaphoreTakeRecursive(link->lock, portMAX_DELAY);
    if (link->callback_depth != 0) {
        // The core would continue with the link after the callback, freed by now
        xSemaphoreGiveRecursive(link->lock);
        ESP_LOGW(TAG, "a link cannot be deleted from its own callback");
        return ESP_ERR_INVALID_STATE;
    }

    // From now on the receive handler queues no frames for the link. It stays attached until the
    // driver has reported its frames, the transmit handler looks the link up there.
    portENTER_CRITICAL(&s_lock);
    node = link->node;
    link->detached = true;
    in_flight = esp_isotp_frames_in_flight(link);
    portEXIT_CRITICAL(&s_lock);

    if (in_flight > 0 && node->node_started) {
        // Give the driver the chance to finish the frames it still owns
        esp_isotp_frames_drain(link, ESP_ISOTP_TX_DRAIN_TIMEOUT_MS);
    }

    portENTER_CRITICAL(&s_lock);
    SLIST_REMOVE(&node->links, link, esp_isotp_link_t, next);
    last_link = SLIST_EMPTY(&node->links);
    // No new link may attach while the last one is going, the node is about to be released
    node->releasing = last_link;
    in_flight = esp_isotp_frames_in_flight(link);
    if (in_flight != 0 && !last_link) {
        // The driver reads these frames when it resumes and reports them here, collected once it has
        SLIST_INSERT_HEAD(&node->retired_links, link, retired_next);
    }
    portEXIT_CRITICAL(&s_lock);

    if (last_link) {
        ret = esp_isotp_node_release(node);
        if (ret != ESP_OK) {
            // Nothing has been released, put the link back
            ESP_LOGW(TAG, "cannot release the TWAI node: %s", esp_err_to_name(ret));
            portENTER_CRITICAL(&s_lock);
            SLIST_INSERT_HEAD(&node->links, link, next);
            link->detached = false;
            node->releasing = false;
            portEXIT_CRITICAL(&s_lock);
            xSemaphoreGiveRecursive(link->lock);
            return ret;
        }
        portENTER_CRITICAL(&s_lock);
        SLIST_REMOVE(&s_nodes, node, esp_isotp_node_t, next);
        portEXIT_CRITICAL(&s_lock);
    }

    free(link->rx_buffer);
    free(link->tx_buffer);
    free(link->rx_queue.records);
    xSemaphoreGiveRecursive(link->lock);
    if (in_flight == 0) {
        esp_isotp_link_free(link);
    } else if (last_link) {
        // The callbacks are gone, the driver will never report the frames
        esp_isotp_link_abandon(link, in_flight);
    } else {
        // Retired above: the driver reads these frames when it resumes, so their memory has to stay valid
        ESP_LOGW(TAG, "%" PRIu32 " frame(s) are still owned by the TWAI driver", in_flight);
    }

    // Retired links whose frames have come back in the meantime can go as well
    esp_isotp_collect_retired(node);
    if (last_link) {
        // With the callbacks gone the frames of the others will never be reported
        esp_isotp_retired_abandon(node);
        free(node);
    }

    return ESP_OK;
}
