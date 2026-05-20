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
#include "esp_memory_utils.h"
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

/** Upper nibble of the first frame byte, the protocol control information */
enum {
    ESP_ISOTP_PCI_SINGLE_FRAME = 0x00,
    ESP_ISOTP_PCI_FIRST_FRAME = 0x10,
    ESP_ISOTP_PCI_CONSECUTIVE_FRAME = 0x20,
    ESP_ISOTP_PCI_FLOW_CONTROL = 0x30,
};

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

typedef struct esp_isotp_link_t esp_isotp_link_t;
typedef struct esp_isotp_node_t esp_isotp_node_t;

/**
 * @brief A received CAN frame, as handed from the interrupt to the task
 */
typedef struct {
    uint8_t len;                              /**< Payload length */
    bool functional;                          /**< Received on `rx_func_id` instead of `rx_id` */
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
    bool tx_frame_padding;                    /**< The frames of the link shorter than 8 bytes are sent with 8 */
    esp_err_t last_tx_err;                    /**< Driver error behind the last frame that could not be queued */
    bool last_tx_nospace;                     /**< The last send attempt hit ISOTP_RET_NOSPACE */
    esp_err_t poll_error;                     /**< Failure the running esp_isotp_link_poll() reports */
    esp_isotp_rx_record_t rx_held;            /**< Start of the next message, waiting for the previous one to be read */
    bool rx_held_valid;                       /**< `rx_held` holds a frame */
    uint8_t *tx_buffer;                       /**< Payload buffer of the core */
    uint8_t *rx_buffer;                       /**< Reassembly buffer of the core */
    StaticSemaphore_t lock_storage;           /**< Storage of `lock` */
    SemaphoreHandle_t lock;                   /**< Serializes the task-side access, recursive for callbacks */

    uint32_t rx_id;                           /**< Physical identifier received from */
    bool rx_ext_id;                           /**< `rx_id` is a 29-bit identifier */
    uint32_t rx_func_id;                      /**< Functional identifier received from (SF only) */
    bool rx_func_ext_id;                      /**< `rx_func_id` is a 29-bit identifier */
    bool has_rx_func_id;                      /**< `rx_func_id` is active */
    bool send_only;                           /**< The link only sends single frames and receives nothing */
    bool has_deadline;                        /**< `next_deadline_us` holds an active protocol deadline */
    uint32_t next_deadline_us;                /**< Earliest STmin / N_Bs / N_Cr deadline */
    bool waiting_tx_space;                    /**< Link stalled on ISOTP_RET_NOSPACE while sending a multi-frame message */
    bool tx_retry_pending;                    /**< TX space opened up since the last service pass */
    bool rx_paused;                           /**< Polling link stopped draining `rx_queue` until the app consumes a pending message */
    bool rx_resume_pending;                   /**< Pending message was consumed while held/queued frames wait */
    esp_isotp_rx_queue_t rx_queue;            /**< Received frames waiting for the task */
    uint32_t rx_overflow;                     /**< Frames dropped because `rx_queue` was full */
    struct esp_isotp_frame_list_t tx_free_frames; /**< Frames ready to be used */
    uint32_t tx_free_count;                   /**< Length of `tx_free_frames` */
    esp_isotp_frame_t *tx_frames;             /**< Storage of the frame pool */
    uint32_t tx_frame_count;                  /**< Size of the frame pool */
    SLIST_ENTRY(esp_isotp_link_t) next;       /**< Member of esp_isotp_node_t::links */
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
    bool ready;                               /**< The callbacks are registered and the first link is attached */
    bool starting;                            /**< The first link is currently registering callbacks and enabling the node */
    bool releasing;                           /**< The last link is being deleted and the node is about to be released */
    esp_isotp_node_event_callbacks_t node_cbs; /**< Optional application forwarding callbacks (ISR context) */
    void *node_user_data;                     /**< Argument passed to `node_cbs` */
    StaticSemaphore_t wait_sem_storage;       /**< Storage of `wait_sem` */
    SemaphoreHandle_t wait_sem;               /**< Wakes esp_isotp_node_wait() on RX, TX-space, or task-side events */
    struct esp_isotp_link_list_t links;       /**< Links attached to the node */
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

/** @brief Check that the protocol parameters of a link are in the range of the protocol */
static bool esp_isotp_params_valid(const esp_isotp_link_params_t *params)
{
    if (params == NULL) {
        return true;
    }
    // Block size and wait frames take 8 bits on the bus, STmin reaches to 127 ms, a deadline has to stay below 2^31
    return params->block_size <= UINT8_MAX && params->max_wait_frames <= UINT8_MAX
           && params->st_min_us <= ESP_ISOTP_ST_MIN_MAX_US && params->response_timeout_us > 0
           && params->response_timeout_us <= INT32_MAX;
}

/** @brief Check that an identifier fits its frame format */
static esp_err_t esp_isotp_check_id(const esp_isotp_can_id_t *id)
{
    uint32_t max_id = id->extended ? TWAI_EXT_ID_MASK : TWAI_STD_ID_MASK;

    return (id->id <= max_id) ? ESP_OK : ESP_ERR_INVALID_ARG;
}

static inline IRAM_ATTR bool esp_isotp_id_matches(uint32_t id_a, bool ext_a, uint32_t id_b, bool ext_b)
{
    return id_a == id_b && ext_a == ext_b;
}

static bool esp_isotp_node_callbacks_empty(const esp_isotp_node_event_callbacks_t *cbs)
{
    return cbs == NULL || (cbs->on_rx_unclaimed == NULL && cbs->on_tx_done == NULL
                           && cbs->on_state_change == NULL && cbs->on_error == NULL);
}

static esp_err_t esp_isotp_check_node_callbacks(const esp_isotp_node_event_callbacks_t *cbs)
{
    if (cbs == NULL) {
        return ESP_OK;
    }
#if CONFIG_TWAI_ISR_CACHE_SAFE
    ESP_RETURN_ON_FALSE(!cbs->on_rx_unclaimed || esp_ptr_in_iram(cbs->on_rx_unclaimed), ESP_ERR_INVALID_ARG, TAG, "on_rx_unclaimed callback not in IRAM");
    ESP_RETURN_ON_FALSE(!cbs->on_tx_done || esp_ptr_in_iram(cbs->on_tx_done), ESP_ERR_INVALID_ARG, TAG, "on_tx_done callback not in IRAM");
    ESP_RETURN_ON_FALSE(!cbs->on_state_change || esp_ptr_in_iram(cbs->on_state_change), ESP_ERR_INVALID_ARG, TAG, "on_state_change callback not in IRAM");
    ESP_RETURN_ON_FALSE(!cbs->on_error || esp_ptr_in_iram(cbs->on_error), ESP_ERR_INVALID_ARG, TAG, "on_error callback not in IRAM");
#endif
    return ESP_OK;
}

static esp_isotp_node_t *esp_isotp_node_alloc(twai_node_handle_t twai_node)
{
    esp_isotp_node_t *node = heap_caps_calloc(1, sizeof(*node), ESP_ISOTP_ISR_MEM_CAPS);

    if (node == NULL) {
        return NULL;
    }
    node->wait_sem = xSemaphoreCreateBinaryStatic(&node->wait_sem_storage);
    assert(node->wait_sem != NULL);
    node->twai_node = twai_node;
    node->rx_frame.buffer = node->rx_frame_data;
    node->rx_frame.buffer_len = sizeof(node->rx_frame_data);
    return node;
}

static void esp_isotp_node_free(esp_isotp_node_t *node)
{
    if (node != NULL) {
        if (node->wait_sem != NULL) {
            vSemaphoreDelete(node->wait_sem);
        }
        free(node);
    }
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
static inline IRAM_ATTR void esp_isotp_rx_queue_push(esp_isotp_link_t *link, const uint8_t *data, uint8_t len, bool functional)
{
    esp_isotp_rx_queue_t *queue = &link->rx_queue;
    esp_isotp_rx_record_t *record;

    if (queue->head - queue->tail > queue->size_mask) {
        link->rx_overflow++;
        return;
    }
    record = &queue->records[queue->head & queue->size_mask];
    record->len = len;
    record->functional = functional;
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

/** @brief Number of frames of a link that are with the TWAI driver */
static uint32_t esp_isotp_link_in_flight(esp_isotp_link_t *link)
{
    uint32_t in_flight;

    portENTER_CRITICAL(&s_lock);
    in_flight = esp_isotp_frames_in_flight(link);
    portEXIT_CRITICAL(&s_lock);

    return in_flight;
}

/** @brief Free a link and its frame pool, once the driver owns no frame of it any more */
static void esp_isotp_link_free(esp_isotp_link_t *link)
{
    vSemaphoreDelete(link->lock);
    free(link->tx_frames);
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
    esp_isotp_node_rx_callback_t rx_cb = NULL;
    void *rx_ctx = NULL;
    uint32_t raw_len;
    bool isotp_candidate;
    bool claimed = false;
    bool wake = false;
    bool need_yield = false;

    (void)edata;
    if (twai_node_receive_from_isr(twai_node, frame) != ESP_OK) {
        return false;
    }

    // The driver leaves buffer_len at the capacity it was given, so the length comes from the DLC
    if (frame->header.rtr) {
        raw_len = 0;
        isotp_candidate = false;
    } else if (frame->header.fdf) {
        raw_len = (frame->header.dlc <= TWAIFD_FRAME_MAX_DLC) ? twaifd_dlc2len(frame->header.dlc) : sizeof(node->rx_frame_data);
        if (raw_len > sizeof(node->rx_frame_data)) {
            raw_len = sizeof(node->rx_frame_data);
        }
#if ESP_ISOTP_CAN_FD
        isotp_candidate = (frame->header.dlc <= TWAIFD_FRAME_MAX_DLC && raw_len >= 2);
#else
        isotp_candidate = false;
#endif
    } else {
        // Of a classic frame with a DLC above 8, only 8 bytes are on the bus
        raw_len = (frame->header.dlc < TWAI_FRAME_MAX_LEN) ? frame->header.dlc : TWAI_FRAME_MAX_LEN;
        isotp_candidate = (raw_len >= 2 && raw_len <= sizeof(node->rx_frame_data));
    }

    portENTER_CRITICAL_ISR(&s_lock);
    if (isotp_candidate) {
        uint32_t id = frame->header.id;
        bool ext = (frame->header.ide != 0);

        SLIST_FOREACH(link, &node->links, next) {
            if (link->send_only) {
                continue;
            }
            if (esp_isotp_id_matches(link->rx_id, link->rx_ext_id, id, ext)) {
                claimed = true;
                esp_isotp_rx_queue_push(link, frame->buffer, (uint8_t)raw_len, false);
                wake = (!link->rx_paused || (frame->buffer[0] & 0xF0) == ESP_ISOTP_PCI_FLOW_CONTROL);
                if (wake) {
                    link->rx_paused = false;
                }
                break;
            }
            if (link->has_rx_func_id && esp_isotp_id_matches(link->rx_func_id, link->rx_func_ext_id, id, ext)) {
                claimed = true;
                // ISO 15765-2: functional addressing accepts single frames only; ignore FF/CF/FC silently
                if ((frame->buffer[0] & 0xF0) == ESP_ISOTP_PCI_SINGLE_FRAME) {
                    esp_isotp_rx_queue_push(link, frame->buffer, (uint8_t)raw_len, true);
                    wake = !link->rx_paused;
                }
                break;
            }
        }
    }
    if (!claimed) {
        rx_cb = node->node_cbs.on_rx_unclaimed;
        rx_ctx = node->node_user_data;
    }
    portEXIT_CRITICAL_ISR(&s_lock);

    if (wake) {
        BaseType_t woken = pdFALSE;
        xSemaphoreGiveFromISR(node->wait_sem, &woken);
        need_yield |= (woken != pdFALSE);
    }
    if (!claimed && rx_cb != NULL) {
        size_t saved_len = frame->buffer_len;
        frame->buffer_len = raw_len;
        need_yield |= rx_cb(twai_node, frame, rx_ctx);
        frame->buffer_len = saved_len;
    }

    return need_yield;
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
    esp_isotp_link_t *link = NULL;
    esp_isotp_link_t *waiter;
    esp_isotp_frame_t *frame;
    esp_isotp_node_tx_callback_t tx_cb = NULL;
    void *tx_ctx = NULL;
    bool wake = false;
    bool need_yield = false;

    if (edata == NULL) {
        return false;
    }

    portENTER_CRITICAL_ISR(&s_lock);
    if (edata->done_tx_frame != NULL) {
        link = esp_isotp_frame_pool_of(node, edata->done_tx_frame);
        if (link != NULL) {
            frame = (esp_isotp_frame_t *)edata->done_tx_frame;
            SLIST_INSERT_HEAD(&link->tx_free_frames, frame, next);
            link->tx_free_count++;
        }
    }
    if (link == NULL) {
        tx_cb = node->node_cbs.on_tx_done;
        tx_ctx = node->node_user_data;
    }
    // Any completed frame frees driver queue space, waking links stalled on ISOTP_RET_NOSPACE
    SLIST_FOREACH(waiter, &node->links, next) {
        if (waiter->waiting_tx_space) {
            waiter->waiting_tx_space = false;
            waiter->tx_retry_pending = true;
            wake = true;
        }
    }
    portEXIT_CRITICAL_ISR(&s_lock);

    if (wake) {
        BaseType_t woken = pdFALSE;
        xSemaphoreGiveFromISR(node->wait_sem, &woken);
        need_yield |= (woken != pdFALSE);
    }
    if (tx_cb != NULL) {
        need_yield |= tx_cb(twai_node, edata, tx_ctx);
    }

    return need_yield;
}

static IRAM_ATTR bool esp_isotp_on_state_change(twai_node_handle_t twai_node, const twai_state_change_event_data_t *edata, void *user_ctx)
{
    esp_isotp_node_t *node = (esp_isotp_node_t *)user_ctx;
    esp_isotp_node_state_callback_t state_cb;
    void *state_ctx;

    portENTER_CRITICAL_ISR(&s_lock);
    state_cb = node->node_cbs.on_state_change;
    state_ctx = node->node_user_data;
    portEXIT_CRITICAL_ISR(&s_lock);

    return (state_cb != NULL) ? state_cb(twai_node, edata, state_ctx) : false;
}

static IRAM_ATTR bool esp_isotp_on_error(twai_node_handle_t twai_node, const twai_error_event_data_t *edata, void *user_ctx)
{
    esp_isotp_node_t *node = (esp_isotp_node_t *)user_ctx;
    esp_isotp_node_error_callback_t err_cb;
    void *err_ctx;

    portENTER_CRITICAL_ISR(&s_lock);
    err_cb = node->node_cbs.on_error;
    err_ctx = node->node_user_data;
    portEXIT_CRITICAL_ISR(&s_lock);

    return (err_cb != NULL) ? err_cb(twai_node, edata, err_ctx) : false;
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
        if (link->send_only) {
            continue;
        }
        if (esp_isotp_id_matches(link->rx_id, link->rx_ext_id, rx_id, rx_ext_id)) {
            return true;
        }
        if (link->has_rx_func_id && esp_isotp_id_matches(link->rx_func_id, link->rx_func_ext_id, rx_id, rx_ext_id)) {
            return true;
        }
    }
    return false;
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
    esp_err_t ret;

    (void)arbitration_id;
    // Validate before taking a frame, so that no frame leaves the pool in vain
    if (link == NULL || data == NULL || size == 0 || size > ESP_ISOTP_FRAME_MAX_LEN) {
        return ISOTP_RET_ERROR;
    }

    frame = esp_isotp_frame_alloc(link);
    if (frame == NULL) {
        // Every frame is still with the driver, or was never reported by it
        esp_isotp_frames_drain(link, 0);
        frame = esp_isotp_frame_alloc(link);
    }
    if (frame == NULL) {
        link->last_tx_nospace = true;
        return ISOTP_RET_NOSPACE;    // every frame is still with the driver, try again later
    }
    // Every frame of the link goes out on its identifier, the core is given no other one
    frame->twai_frame.header.id = link->tx_id;
    frame->twai_frame.header.ide = link->tx_ext_id;
#if ESP_ISOTP_CAN_FD
    // Every frame of a CAN FD link is a CAN FD frame, a short one as well, so the format comes
    // from the link and not from the length of the frame
    frame->twai_frame.header.fdf = (flags & ISOTP_CAN_FRAME_FLAG_FD) ? 1 : 0;
    frame->twai_frame.header.brs = (frame->twai_frame.header.fdf != 0 && link->tx_bitrate_switch) ? 1 : 0;
#else
    (void)flags;
#endif
    // The driver derives the DLC from the length
    uint8_t len = size;

    memcpy(frame->data, data, size);
    if (link->tx_frame_padding && len < TWAI_FRAME_MAX_LEN) {
        // Some networks want every frame at the length of a classic CAN frame. The frames above that length,
        // the CAN FD ones in particular, have the next data length the format allows already
        memset(&frame->data[len], ISO_TP_FRAME_PADDING_VALUE, TWAI_FRAME_MAX_LEN - len);
        len = TWAI_FRAME_MAX_LEN;
    }
    frame->twai_frame.buffer_len = len;

    ret = twai_node_transmit(link->node->twai_node, &frame->twai_frame, 0);
    if (ret == ESP_OK) {
        return ISOTP_RET_OK;
    }
    esp_isotp_frame_free(link, frame);

    if (ret == ESP_ERR_TIMEOUT) {
        link->last_tx_nospace = true;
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
    link->callbacks.on_received(link, data, size, false, link->user_data);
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

/**
 * @brief Translate the result of an aborted transmission into an error code
 *
 * Without a protocol result the transmission ended because the TWAI driver
 * refused a frame, and the error of the driver says why.
 */
static esp_err_t esp_isotp_tx_result_to_error(const esp_isotp_link_t *link)
{
    switch (link->core.send_protocol_result) {
    case ISOTP_PROTOCOL_RESULT_TIMEOUT_BS:   return ESP_ERR_TIMEOUT;
    case ISOTP_PROTOCOL_RESULT_WFT_OVRN:     return ESP_ERR_INVALID_RESPONSE;
    case ISOTP_PROTOCOL_RESULT_INVALID_FS:   return ESP_ERR_INVALID_RESPONSE;
    case ISOTP_PROTOCOL_RESULT_BUFFER_OVFLW: return ESP_ERR_NO_MEM;
    default:                                 return link->last_tx_err;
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

/** @brief Report a transmission that has just ended, `was_sending` tells whether one was in progress */
static void esp_isotp_link_collect_send(esp_isotp_link_t *link, bool was_sending)
{
    if (was_sending && link->core.send_status != ISOTP_SEND_STATUS_INPROGRESS) {
        // The message is over, one way or the other
        if (link->core.send_status == ISOTP_SEND_STATUS_ERROR) {
            esp_isotp_link_report(link, esp_isotp_tx_result_to_error(link), true);
        }
    }
}

/**
 * @brief Hand one received frame to the core and report what it caused
 *
 * The core has no way to report a failure, it only leaves a result code behind
 * that stays until another one overwrites it. So the result is read right
 * after the call that produced it, together with the frame fed and the state
 * before, which tells every failure apart: a second one of the same kind
 * right behind the first is seen as well.
 *
 * @note The caller holds the lock of the link.
 */
static void esp_isotp_link_feed(esp_isotp_link_t *link, const esp_isotp_rx_record_t *record)
{
    bool was_receiving = (link->core.receive_status == ISOTP_RECEIVE_STATUS_INPROGRESS);
    bool was_sending = (link->core.send_status == ISOTP_SEND_STATUS_INPROGRESS);

    isotp_on_can_message(&link->core, record->data, record->len);

    switch (record->data[0] & 0xF0) {
    case ESP_ISOTP_PCI_SINGLE_FRAME:
    case ESP_ISOTP_PCI_FIRST_FRAME:
        if (link->core.receive_protocol_result == ISOTP_PROTOCOL_RESULT_BUFFER_OVFLW) {
            // A message that does not fit is refused before a reception starts, only its result tells
            esp_isotp_link_report(link, ESP_ERR_NO_MEM, false);
        } else if (was_receiving) {
            // The peer started another message, the one being received is gone
            esp_isotp_link_report(link, ESP_ERR_INVALID_RESPONSE, false);
        }
        break;
    case ESP_ISOTP_PCI_CONSECUTIVE_FRAME:
        if (was_receiving && link->core.receive_protocol_result == ISOTP_PROTOCOL_RESULT_WRONG_SN) {
            esp_isotp_link_report(link, ESP_ERR_INVALID_RESPONSE, false);
        }
        break;
    default:
        break;    // a flow control frame belongs to a transmission of the link
    }

    esp_isotp_link_collect_send(link, was_sending);
}

/**
 * @brief Parse an ISO-TP single frame (classic or CAN FD escape format)
 */
static bool esp_isotp_parse_sf(const uint8_t *data, uint8_t len, const uint8_t **payload, uint32_t *payload_len)
{
    uint32_t sf_dl;
    uint32_t max_dl;

    if (len < 2) {
        return false;
    }
    if ((data[0] & 0x0F) == 0) {
        // ISO 15765-2:2016: CAN FD frames > 8 bytes carry SF_DL >= 8 in byte 1
        if (len <= TWAI_FRAME_MAX_LEN) {
            return false;
        }
        sf_dl = data[1];
        max_dl = (uint32_t)len - 2u;
        if (sf_dl < TWAI_FRAME_MAX_LEN || sf_dl > max_dl) {
            return false;
        }
        *payload = &data[2];
    } else {
        sf_dl = data[0] & 0x0F;
        max_dl = (uint32_t)len - 1u;
        if (sf_dl > max_dl) {
            return false;
        }
        *payload = &data[1];
    }
    *payload_len = sf_dl;
    return true;
}

/**
 * @brief Deliver a single frame received on `rx_func_id` without touching core reassembly or sending flow control
 */
static void esp_isotp_link_feed_functional(esp_isotp_link_t *link, const esp_isotp_rx_record_t *record)
{
    const uint8_t *payload = NULL;
    uint32_t payload_len = 0;

    if (!esp_isotp_parse_sf(record->data, record->len, &payload, &payload_len)) {
        return;
    }
    if (payload_len > link->core.receive_buf_size) {
        esp_isotp_link_report(link, ESP_ERR_NO_MEM, false);
        return;
    }
    link->callback_depth++;
    link->callbacks.on_received(link, payload, payload_len, true, link->user_data);
    link->callback_depth--;
}

/**
 * @brief Publish the link's next protocol deadline and TX-space wait state for esp_isotp_node_wait()
 *
 * @note The caller holds the lock of the link.
 */
static void esp_isotp_link_update_wait_state(esp_isotp_link_t *link, bool waiting_tx_space, bool notify)
{
    bool has_deadline = false;
    uint32_t deadline_us = 0;

    if (link->core.send_status == ISOTP_SEND_STATUS_INPROGRESS) {
        has_deadline = true;
        deadline_us = link->core.send_timer_bs;
        if ((link->core.send_bs_remain == ISOTP_INVALID_BS || link->core.send_bs_remain > 0)
                && link->core.send_st_min_us > 0
                && (int32_t)(link->core.send_timer_st - deadline_us) < 0) {
            deadline_us = link->core.send_timer_st;
        }
    }
    if (link->core.receive_status == ISOTP_RECEIVE_STATUS_INPROGRESS && link->core.receive_timer_cr > 0) {
        if (!has_deadline || (int32_t)(link->core.receive_timer_cr - deadline_us) < 0) {
            has_deadline = true;
            deadline_us = link->core.receive_timer_cr;
        }
    }

    portENTER_CRITICAL(&s_lock);
    link->has_deadline = has_deadline;
    link->next_deadline_us = deadline_us;
    link->waiting_tx_space = (link->core.send_status == ISOTP_SEND_STATUS_INPROGRESS) && waiting_tx_space;
    portEXIT_CRITICAL(&s_lock);

    if (notify) {
        xSemaphoreGive(link->node->wait_sem);
    }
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
    link->rx_resume_pending = false;
    link->tx_retry_pending = false;
    portEXIT_CRITICAL(&s_lock);
    if (overflow != 0) {
        ESP_LOGW(TAG, "Receive queue overflowed, %" PRIu32 " frame(s) dropped", overflow);
        esp_isotp_link_report(link, ESP_ERR_NO_MEM, false);
    }

    // Two queue lengths worth of frames per call: one for what is queued, one for what arrives
    // while this call runs. Frames beyond that are left for the next call, so that a peer flooding
    // the link cannot keep the caller in this loop
    budget = 2 * (link->rx_queue.size_mask + 1);
    while (budget-- > 0) {
        if (link->rx_held_valid) {
            record = link->rx_held;
            link->rx_held_valid = false;
        } else if (!esp_isotp_rx_queue_pop(link, &record)) {
            break;
        }
        if (record.functional) {
            esp_isotp_link_feed_functional(link, &record);
            continue;
        }
        // Without a receive callback a message occupies the receive buffer until the application
        // reads it. The next message waits, but flow control frames pass: they belong to a
        // transmission of this link and must not be held up by a pending reception.
        if (link->callbacks.on_received == NULL && link->core.receive_status == ISOTP_RECEIVE_STATUS_FULL
                && (record.data[0] & 0xF0) != ESP_ISOTP_PCI_FLOW_CONTROL) {
            link->rx_held = record;
            link->rx_held_valid = true;
            portENTER_CRITICAL(&s_lock);
            link->rx_paused = true;
            portEXIT_CRITICAL(&s_lock);
            break;
        }

        esp_isotp_link_feed(link, &record);
    }

    // The core sends at most one consecutive frame per call, so keep calling it
    // while it makes progress; it stops by itself at the block size or at STmin.
    while (true) {
        bool was_receiving = (link->core.receive_status == ISOTP_RECEIVE_STATUS_INPROGRESS);
        bool was_sending = (link->core.send_status == ISOTP_SEND_STATUS_INPROGRESS);
        uint32_t offset = link->core.send_offset;

        link->last_tx_nospace = false;
        isotp_poll(&link->core);
        // Outside of a timeout the core ends a reception only when a frame is fed
        if (was_receiving && link->core.receive_status != ISOTP_RECEIVE_STATUS_INPROGRESS) {
            esp_isotp_link_report(link, ESP_ERR_TIMEOUT, false);
        }
        esp_isotp_link_collect_send(link, was_sending);
        if (link->core.send_offset == offset) {
            break;
        }
    }

    esp_isotp_link_update_wait_state(link, link->last_tx_nospace, false);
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
    uint32_t rx_buffer_size;
    uint32_t pool_size;
    const esp_isotp_link_params_t *params = NULL;
    bool send_only;
    bool has_rx_func_id;
    bool node_exists;
    bool node_created = false;
    bool node_needs_start = false;
    bool attached = false;

    ESP_RETURN_ON_FALSE(twai_node && config && ret_link, ESP_ERR_INVALID_ARG, TAG, "invalid argument");
    params = config->params;
    send_only = config->send_only;
    has_rx_func_id = config->has_rx_func_id;
    ESP_RETURN_ON_ERROR(esp_isotp_check_id(&config->tx_id), TAG, "tx_id exceeds the range of its frame format");
    ESP_RETURN_ON_FALSE(!send_only || config->callbacks.on_received == NULL, ESP_ERR_INVALID_ARG, TAG, "a send-only link receives nothing, leave on_received unset");
    ESP_RETURN_ON_FALSE(!send_only || !has_rx_func_id, ESP_ERR_INVALID_ARG, TAG, "a send-only link cannot enable has_rx_func_id");
    ESP_RETURN_ON_FALSE(!has_rx_func_id || config->callbacks.on_received != NULL, ESP_ERR_INVALID_ARG, TAG, "has_rx_func_id requires on_received");
    if (!send_only) {
        ESP_RETURN_ON_ERROR(esp_isotp_check_id(&config->rx_id), TAG, "rx_id exceeds the range of its frame format");
        if (has_rx_func_id) {
            ESP_RETURN_ON_ERROR(esp_isotp_check_id(&config->rx_func_id), TAG, "rx_func_id exceeds the range of its frame format");
            ESP_RETURN_ON_FALSE(!esp_isotp_id_matches(config->rx_id.id, config->rx_id.extended,
                                                      config->rx_func_id.id, config->rx_func_id.extended),
                                ESP_ERR_INVALID_ARG, TAG, "rx_func_id must differ from rx_id");
        }
    }
    ESP_RETURN_ON_FALSE(config->tx_buffer_size > 0 && (send_only || config->rx_buffer_size > 0), ESP_ERR_INVALID_SIZE, TAG,
                        "tx_buffer_size and rx_buffer_size must be greater than 0");
    ESP_RETURN_ON_ERROR(esp_isotp_check_frame_len(config->tx_frame_len), TAG,
                        "tx_frame_len is not a payload length a CAN frame can have, or asks for CAN FD frames without CONFIG_ISO_TP_ENABLE_CAN_FD");
    ESP_RETURN_ON_FALSE(esp_isotp_params_valid(params), ESP_ERR_INVALID_ARG, TAG, "protocol parameter out of range");
    ESP_ISOTP_RETURN_NOT_IN_ISR();
    *ret_link = NULL;

    pool_size = esp_isotp_or_default(config->tx_frame_pool_size, ESP_ISOTP_DEFAULT_TX_FRAME_POOL_SIZE);
    // A send-only link receives nothing, so it has no receive buffer and no receive queue
    rx_buffer_size = send_only ? 0 : config->rx_buffer_size;
    rx_queue_size = 0;
    if (!send_only) {
        // A block of consecutive frames can arrive back-to-back, so the queue holds the longest block a
        // link can ask for, the default one for a block size of 0 that asks for no flow control at all
        rx_queue_size = ESP_ISOTP_DEFAULT_BLOCK_SIZE;
        if (params != NULL && params->block_size > rx_queue_size) {
            rx_queue_size = params->block_size;
        }
        rx_queue_size += ESP_ISOTP_RX_QUEUE_MARGIN;
        if (rx_queue_size < ESP_ISOTP_RX_QUEUE_MIN) {
            rx_queue_size = ESP_ISOTP_RX_QUEUE_MIN;
        }
        rx_queue_size = esp_isotp_round_up_pow2(rx_queue_size);
    }

    portENTER_CRITICAL(&s_lock);
    node_exists = (esp_isotp_node_find(twai_node) != NULL);
    portEXIT_CRITICAL(&s_lock);

    // The buffers of the core can live anywhere, everything else is touched by the TWAI interrupt
    link = heap_caps_calloc(1, sizeof(*link), ESP_ISOTP_ISR_MEM_CAPS);
    if (!node_exists) {
        node_candidate = esp_isotp_node_alloc(twai_node);
    }
    ESP_GOTO_ON_FALSE(link && (node_exists || node_candidate != NULL), ESP_ERR_NO_MEM, err, TAG, "link allocation failed");
    link->tx_buffer = calloc(1, config->tx_buffer_size);
    if (rx_buffer_size != 0) {
        link->rx_buffer = calloc(1, rx_buffer_size);
    }
    link->tx_frames = heap_caps_calloc(pool_size, sizeof(*link->tx_frames), ESP_ISOTP_ISR_MEM_CAPS);
    if (rx_queue_size != 0) {
        link->rx_queue.records = heap_caps_calloc(rx_queue_size, sizeof(*link->rx_queue.records), ESP_ISOTP_ISR_MEM_CAPS);
    }
    ESP_GOTO_ON_FALSE(link->tx_buffer && (rx_buffer_size == 0 || link->rx_buffer != NULL) && link->tx_frames
                      && (rx_queue_size == 0 || link->rx_queue.records != NULL),
                      ESP_ERR_NO_MEM, err, TAG, "buffer allocation failed");

    link->lock = xSemaphoreCreateRecursiveMutexStatic(&link->lock_storage);
    assert(link->lock != NULL);

    link->send_only = send_only;
    if (!send_only) {
        link->rx_id = config->rx_id.id;
        link->rx_ext_id = config->rx_id.extended;
        link->has_rx_func_id = has_rx_func_id;
        if (has_rx_func_id) {
            link->rx_func_id = config->rx_func_id.id;
            link->rx_func_ext_id = config->rx_func_id.extended;
        }
        link->rx_queue.size_mask = rx_queue_size - 1;
    }

    link->tx_frame_count = pool_size;
    for (uint32_t i = 0; i < pool_size; i++) {
        frame = &link->tx_frames[i];
        frame->twai_frame.buffer = frame->data;
        frame->twai_frame.buffer_len = sizeof(frame->data);
        SLIST_INSERT_HEAD(&link->tx_free_frames, frame, next);
    }
    link->tx_free_count = pool_size;

    // A link without parameters takes every one of the defaults
    link->params.block_size = (params != NULL) ? params->block_size : ESP_ISOTP_DEFAULT_BLOCK_SIZE;
    link->params.st_min_us = (params != NULL) ? params->st_min_us : ESP_ISOTP_DEFAULT_ST_MIN_US;
    link->params.response_timeout_us = (params != NULL) ? params->response_timeout_us : ESP_ISOTP_DEFAULT_RESPONSE_TIMEOUT_US;
    link->params.max_wait_frames = (params != NULL) ? params->max_wait_frames : ESP_ISOTP_DEFAULT_MAX_WAIT_FRAMES;

    isotp_init_link(&link->core, config->tx_id.id, link->tx_buffer, config->tx_buffer_size, link->rx_buffer, rx_buffer_size);
    link->core.user_send_can_arg = link;
    link->poll_error = ESP_OK;

    // A frame length above 8 makes every frame of the link a CAN FD frame
    link->tx_frame_len = (config->tx_frame_len != 0) ? (uint8_t)config->tx_frame_len : TWAI_FRAME_MAX_LEN;
#if ESP_ISOTP_CAN_FD
    link->tx_bitrate_switch = config->tx_bitrate_switch;
    if (config->tx_frame_len > TWAI_FRAME_MAX_LEN) {
        ESP_GOTO_ON_FALSE(isotp_set_tx_dl(&link->core, (uint8_t)config->tx_frame_len) == ISOTP_RET_OK, ESP_ERR_INVALID_ARG, err, TAG, "the core refused tx_frame_len");
    }
#endif
    link->tx_frame_padding = config->tx_frame_padding;

    // Every frame of the link goes out on this identifier, the core is given no other one
    link->tx_id = config->tx_id.id;
    link->tx_ext_id = config->tx_id.extended;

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
        if (node_candidate == NULL) {
            // Node was deleted between the pre-check and now; retry allocation path cleanly
            ret = ESP_ERR_NO_MEM;
        } else {
            // First link on this node: take the new binding, marked starting until callbacks are registered and enabled
            node = node_candidate;
            node_candidate = NULL;
            node->starting = true;
            SLIST_INSERT_HEAD(&s_nodes, node, next);
            node_created = true;
            node_needs_start = true;
        }
    } else if (!node->ready && !node->starting && !node->releasing && SLIST_EMPTY(&node->links)) {
        // Pre-registered node binding created by esp_isotp_node_set_callbacks()
        node->starting = true;
        node_needs_start = true;
    } else if (!node->ready || node->starting || node->releasing) {
        node = NULL;    // the first link of this node is being attached, or the last one deleted
    } else if (!send_only && (esp_isotp_rx_id_in_use(node, link->rx_id, link->rx_ext_id)
                              || (has_rx_func_id && esp_isotp_rx_id_in_use(node, link->rx_func_id, link->rx_func_ext_id)))) {
        // A send-only link receives from nothing and claims no identifier
        node = NULL;
        ret = ESP_ERR_INVALID_ARG;
    }
    if (node != NULL) {
        link->node = node;
        SLIST_INSERT_HEAD(&node->links, link, next);
        attached = true;
    }
    portEXIT_CRITICAL(&s_lock);
    esp_isotp_node_free(node_candidate);
    node_candidate = NULL;
    if (!attached) {
        if (ret == ESP_OK) {
            ret = ESP_ERR_INVALID_STATE;
        }
        if (ret == ESP_ERR_INVALID_ARG) {
            ESP_LOGW(TAG, "another link already receives from rx_id or rx_func_id");
        } else {
            ESP_LOGW(TAG, "cannot attach the link to the TWAI node: %s", esp_err_to_name(ret));
        }
        goto err;
    }
    if (node_needs_start) {
        // Only possible while the node is stopped
        twai_event_callbacks_t cbs = {
            .on_rx_done = esp_isotp_on_rx_done,
            .on_tx_done = esp_isotp_on_tx_done,
            .on_state_change = esp_isotp_on_state_change,
            .on_error = esp_isotp_on_error,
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
        node->starting = false;
        node->ready = true;
        portEXIT_CRITICAL(&s_lock);
    }

    *ret_link = link;
    return ESP_OK;

rollback:
    // The callbacks of the node were never registered, or have just been released again
    portENTER_CRITICAL(&s_lock);
    SLIST_REMOVE(&node->links, link, esp_isotp_link_t, next);
    node->starting = false;
    if (node_created) {
        SLIST_REMOVE(&s_nodes, node, esp_isotp_node_t, next);
    }
    portEXIT_CRITICAL(&s_lock);
    if (node_created) {
        esp_isotp_node_free(node);
    }

err:
    esp_isotp_node_free(node_candidate);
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

esp_err_t esp_isotp_link_send(esp_isotp_link_handle_t link, const uint8_t *data, uint32_t size)
{
    esp_err_t ret;
    int core_ret;

    ESP_RETURN_ON_FALSE(link && data && size > 0, ESP_ERR_INVALID_ARG, TAG, "invalid argument");
    ESP_ISOTP_RETURN_NOT_IN_ISR();

    if (link->send_only) {
        // Several nodes listen to a functional identifier, and every one of them would answer a
        // multi-frame message with flow control frames
        uint32_t sf_max = (link->tx_frame_len > TWAI_FRAME_MAX_LEN) ? link->tx_frame_len - 2 : TWAI_FRAME_MAX_LEN - 1;
        ESP_RETURN_ON_FALSE(size <= sf_max, ESP_ERR_INVALID_ARG, TAG, "a send-only link sends single frames only");
    } else {
        // The length field of a first frame carries 4095 at most, a longer message needs the CAN FD format
        ESP_RETURN_ON_FALSE(link->tx_frame_len > TWAI_FRAME_MAX_LEN || size <= ESP_ISOTP_CLASSIC_MAX_PAYLOAD, ESP_ERR_NOT_SUPPORTED, TAG,
                            "messages longer than 4095 bytes need CAN FD frames");
    }

    xSemaphoreTakeRecursive(link->lock, portMAX_DELAY);
    link->last_tx_err = ESP_FAIL;
    link->last_tx_nospace = false;
    core_ret = isotp_send(&link->core, data, size);

    switch (core_ret) {
    case ISOTP_RET_OK:         ret = ESP_OK; break;
    case ISOTP_RET_INPROGRESS: ret = ESP_ERR_NOT_FINISHED; break;
    case ISOTP_RET_OVERFLOW:   ret = ESP_ERR_NO_MEM; break;
    case ISOTP_RET_NOSPACE:    ret = ESP_ERR_TIMEOUT; break;
    case ISOTP_RET_ERROR:      ret = link->last_tx_err; break;
    default:                   ret = ESP_FAIL; break;
    }
    if (ret == ESP_OK && link->core.send_status == ISOTP_SEND_STATUS_INPROGRESS) {
        esp_isotp_link_update_wait_state(link, false, link->callback_depth == 0);
    }
    if (ret != ESP_OK && ret != ESP_ERR_NOT_FINISHED && ret != ESP_ERR_TIMEOUT) {
        ESP_LOGW(TAG, "send failed: %s", esp_err_to_name(ret));
    }
    xSemaphoreGiveRecursive(link->lock);

    return ret;
}

esp_err_t esp_isotp_link_receive(esp_isotp_link_handle_t link, uint8_t *data, uint32_t size, uint32_t *received_size)
{
    esp_err_t ret;
    bool wake = false;

    // A buffer is needed to fetch a message, not to drop one
    ESP_RETURN_ON_FALSE(link && received_size && (data == NULL || size > 0), ESP_ERR_INVALID_ARG, TAG, "invalid argument");
    ESP_ISOTP_RETURN_NOT_IN_ISR();
    *received_size = 0;

    xSemaphoreTakeRecursive(link->lock, portMAX_DELAY);
    if (link->send_only || link->callbacks.on_received != NULL) {
        // A send-only link receives nothing; with the callback the core hands every message to the application itself
        ret = ESP_ERR_INVALID_STATE;
    } else if (link->core.receive_status != ISOTP_RECEIVE_STATUS_FULL) {
        ret = ESP_ERR_NOT_FOUND;
    } else if (data == NULL) {
        // The message is only consumed, and a copy of zero bytes needs no buffer
        *received_size = link->core.receive_size;
        ret = (isotp_receive(&link->core, NULL, 0, NULL) == ISOTP_RET_OK) ? ESP_OK : ESP_FAIL;
    } else if (link->core.receive_size > size) {
        // Handing the message over would cut it and consume it, so it is left in the link and the
        // application can come back with a buffer that fits
        *received_size = link->core.receive_size;
        ret = ESP_ERR_INVALID_SIZE;
    } else {
        switch (isotp_receive(&link->core, data, size, received_size)) {
        case ISOTP_RET_OK:      ret = ESP_OK; break;
        default:                ret = ESP_FAIL; break;
        }
    }
    if (ret == ESP_OK) {
        portENTER_CRITICAL(&s_lock);
        link->rx_paused = false;
        if (link->rx_held_valid || link->rx_queue.tail != link->rx_queue.head) {
            link->rx_resume_pending = true;
            wake = true;
        }
        portEXIT_CRITICAL(&s_lock);
        if (wake) {
            xSemaphoreGive(link->node->wait_sem);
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
    if (link->send_only) {
        // Its single frames are queued by esp_isotp_link_send(), the link has nothing to service
        ret = ESP_OK;
    } else if (link->callback_depth != 0) {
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

esp_err_t esp_isotp_node_set_callbacks(twai_node_handle_t twai_node, const esp_isotp_node_event_callbacks_t *callbacks, void *user_data)
{
    esp_isotp_node_t *node;
    esp_isotp_node_t *candidate = NULL;
    bool empty;

    ESP_RETURN_ON_FALSE(twai_node != NULL, ESP_ERR_INVALID_ARG, TAG, "invalid argument");
    ESP_ISOTP_RETURN_NOT_IN_ISR();
    ESP_RETURN_ON_ERROR(esp_isotp_check_node_callbacks(callbacks), TAG, "node callback not in IRAM");

    empty = esp_isotp_node_callbacks_empty(callbacks);
    if (empty) {
        esp_isotp_node_t *to_free = NULL;

        portENTER_CRITICAL(&s_lock);
        node = esp_isotp_node_find(twai_node);
        if (node != NULL && node->releasing) {
            portEXIT_CRITICAL(&s_lock);
            return ESP_ERR_INVALID_STATE;
        }
        if (node != NULL) {
            if (!node->ready && !node->starting && SLIST_EMPTY(&node->links)) {
                SLIST_REMOVE(&s_nodes, node, esp_isotp_node_t, next);
                to_free = node;
            } else {
                node->node_cbs = (esp_isotp_node_event_callbacks_t) {
                    0
                };
                node->node_user_data = NULL;
            }
        }
        portEXIT_CRITICAL(&s_lock);
        esp_isotp_node_free(to_free);
        return ESP_OK;
    }

    portENTER_CRITICAL(&s_lock);
    node = esp_isotp_node_find(twai_node);
    if (node != NULL) {
        if (node->releasing) {
            portEXIT_CRITICAL(&s_lock);
            return ESP_ERR_INVALID_STATE;
        }
        node->node_cbs = *callbacks;
        node->node_user_data = user_data;
        portEXIT_CRITICAL(&s_lock);
        return ESP_OK;
    }
    portEXIT_CRITICAL(&s_lock);

    candidate = esp_isotp_node_alloc(twai_node);
    ESP_RETURN_ON_FALSE(candidate != NULL, ESP_ERR_NO_MEM, TAG, "node allocation failed");

    portENTER_CRITICAL(&s_lock);
    node = esp_isotp_node_find(twai_node);
    if (node != NULL) {
        if (node->releasing) {
            portEXIT_CRITICAL(&s_lock);
            esp_isotp_node_free(candidate);
            return ESP_ERR_INVALID_STATE;
        }
        node->node_cbs = *callbacks;
        node->node_user_data = user_data;
        portEXIT_CRITICAL(&s_lock);
        esp_isotp_node_free(candidate);
        return ESP_OK;
    }
    candidate->node_cbs = *callbacks;
    candidate->node_user_data = user_data;
    SLIST_INSERT_HEAD(&s_nodes, candidate, next);
    portEXIT_CRITICAL(&s_lock);

    return ESP_OK;
}

esp_err_t esp_isotp_node_wait(twai_node_handle_t twai_node, int timeout_ms)
{
    esp_isotp_node_t *node;
    esp_isotp_link_t *link;
    SemaphoreHandle_t wait_sem = NULL;
    bool ready = false;
    bool has_deadline = false;
    bool bounded_by_deadline = false;
    int32_t min_remain_us = 0;
    uint32_t now_us;
    TickType_t wait_ticks = portMAX_DELAY;

    ESP_RETURN_ON_FALSE(twai_node != NULL, ESP_ERR_INVALID_ARG, TAG, "invalid argument");
    ESP_ISOTP_RETURN_NOT_IN_ISR();

    portENTER_CRITICAL(&s_lock);
    node = esp_isotp_node_find(twai_node);
    if (node != NULL && node->ready && !node->releasing) {
        wait_sem = node->wait_sem;
    }
    portEXIT_CRITICAL(&s_lock);
    if (wait_sem == NULL) {
        return ESP_ERR_INVALID_STATE;
    }

    // Consume any stale token before inspecting state so events arriving after
    // inspection still wake the take below.
    (void)xSemaphoreTake(wait_sem, 0);
    now_us = (uint32_t)esp_timer_get_time();

    portENTER_CRITICAL(&s_lock);
    node = esp_isotp_node_find(twai_node);
    if (node == NULL || !node->ready || node->releasing) {
        portEXIT_CRITICAL(&s_lock);
        return ESP_ERR_INVALID_STATE;
    }
    SLIST_FOREACH(link, &node->links, next) {
        if (link->send_only) {
            continue;
        }
        if ((link->rx_queue.tail != link->rx_queue.head && !link->rx_paused)
                || link->rx_overflow != 0
                || link->rx_resume_pending
                || link->tx_retry_pending) {
            ready = true;
            break;
        }
        if (link->has_deadline) {
            int32_t remain_us = (int32_t)(link->next_deadline_us - now_us);
            if (remain_us <= 0) {
                ready = true;
                break;
            }
            if (!has_deadline || remain_us < min_remain_us) {
                has_deadline = true;
                min_remain_us = remain_us;
            }
        }
    }
    portEXIT_CRITICAL(&s_lock);

    if (ready) {
        return ESP_OK;
    }
    if (timeout_ms == 0) {
        return ESP_ERR_TIMEOUT;
    }

    if (timeout_ms > 0) {
        int64_t timeout_us = (int64_t)timeout_ms * 1000;
        if (has_deadline && (int64_t)min_remain_us <= timeout_us) {
            uint32_t dl_ms = (uint32_t)((min_remain_us + 999) / 1000);
            wait_ticks = pdMS_TO_TICKS(dl_ms);
            if (wait_ticks == 0) {
                wait_ticks = 1;
            }
            bounded_by_deadline = true;
        } else {
            wait_ticks = pdMS_TO_TICKS((uint32_t)timeout_ms);
            if (wait_ticks == 0) {
                wait_ticks = 1;
            }
        }
    } else if (has_deadline) {
        uint32_t dl_ms = (uint32_t)((min_remain_us + 999) / 1000);
        wait_ticks = pdMS_TO_TICKS(dl_ms);
        if (wait_ticks == 0) {
            wait_ticks = 1;
        }
        bounded_by_deadline = true;
    }

    if (xSemaphoreTake(wait_sem, wait_ticks) == pdTRUE) {
        return ESP_OK;
    }
    return bounded_by_deadline ? ESP_OK : ESP_ERR_TIMEOUT;
}

esp_err_t esp_isotp_link_abort(esp_isotp_link_handle_t link)
{
    bool wake = false;

    ESP_RETURN_ON_FALSE(link != NULL, ESP_ERR_INVALID_ARG, TAG, "invalid argument");
    ESP_ISOTP_RETURN_NOT_IN_ISR();

    xSemaphoreTakeRecursive(link->lock, portMAX_DELAY);
    if (!link->send_only) {
        link->core.send_status = ISOTP_SEND_STATUS_IDLE;
        link->core.send_size = 0;
        link->core.send_offset = 0;
        link->core.send_sn = 0;
        link->core.send_bs_remain = 0;
        link->core.send_st_min_us = 0;
        link->core.send_wtf_count = 0;
        link->core.send_timer_st = 0;
        link->core.send_timer_bs = 0;
        link->core.send_protocol_result = ISOTP_PROTOCOL_RESULT_OK;

        link->core.receive_status = ISOTP_RECEIVE_STATUS_IDLE;
        link->core.receive_size = 0;
        link->core.receive_offset = 0;
        link->core.receive_sn = 0;
        link->core.receive_bs_count = 0;
        link->core.receive_timer_cr = 0;
        link->core.receive_protocol_result = ISOTP_PROTOCOL_RESULT_OK;

        link->poll_error = ESP_OK;
        link->last_tx_err = ESP_OK;
        link->last_tx_nospace = false;
        link->rx_held_valid = false;

        portENTER_CRITICAL(&s_lock);
        link->rx_queue.tail = link->rx_queue.head;
        link->rx_overflow = 0;
        link->rx_paused = false;
        link->rx_resume_pending = false;
        link->tx_retry_pending = false;
        link->waiting_tx_space = false;
        wake = (link->has_deadline && link->callback_depth == 0);
        link->has_deadline = false;
        link->next_deadline_us = 0;
        portEXIT_CRITICAL(&s_lock);

        if (wake) {
            xSemaphoreGive(link->node->wait_sem);
        }
    }
    xSemaphoreGiveRecursive(link->lock);

    return ESP_OK;
}

esp_err_t esp_isotp_link_delete(esp_isotp_link_handle_t link)
{
    esp_isotp_node_t *node;
    esp_err_t ret;
    bool last_link;

    ESP_RETURN_ON_FALSE(link != NULL, ESP_ERR_INVALID_ARG, TAG, "invalid argument");
    ESP_ISOTP_RETURN_NOT_IN_ISR();

    xSemaphoreTakeRecursive(link->lock, portMAX_DELAY);
    if (link->callback_depth != 0) {
        // The core would continue with the link after the callback, freed by now
        xSemaphoreGiveRecursive(link->lock);
        ESP_LOGW(TAG, "a link cannot be deleted from its own callback");
        return ESP_ERR_INVALID_STATE;
    }

    // A frame the driver still owns lives in the pool of the link: it can only be freed once the
    // driver has reported it. Give it a moment to finish what is queued.
    if (esp_isotp_link_in_flight(link) != 0) {
        esp_isotp_frames_drain(link, ESP_ISOTP_TX_DRAIN_TIMEOUT_MS);
    }
    if (esp_isotp_link_in_flight(link) != 0) {
        // The bus is dead or the node is stopped, so the frames cannot finish; their memory is the
        // pool of the link, which the driver still reads, so the link stays for a later attempt
        xSemaphoreGiveRecursive(link->lock);
        ESP_LOGW(TAG, "frames are still with the TWAI driver, the link cannot be deleted now");
        return ESP_ERR_INVALID_STATE;
    }

    portENTER_CRITICAL(&s_lock);
    node = link->node;
    SLIST_REMOVE(&node->links, link, esp_isotp_link_t, next);
    last_link = SLIST_EMPTY(&node->links);
    // No new link may attach while the last one is going, the node is about to be released
    node->releasing = last_link;
    portEXIT_CRITICAL(&s_lock);

    if (last_link) {
        ret = esp_isotp_node_release(node);
        if (ret != ESP_OK) {
            // Nothing has been released, put the link back
            ESP_LOGW(TAG, "cannot release the TWAI node: %s", esp_err_to_name(ret));
            portENTER_CRITICAL(&s_lock);
            SLIST_INSERT_HEAD(&node->links, link, next);
            node->releasing = false;
            portEXIT_CRITICAL(&s_lock);
            xSemaphoreGiveRecursive(link->lock);
            return ret;
        }
        portENTER_CRITICAL(&s_lock);
        SLIST_REMOVE(&s_nodes, node, esp_isotp_node_t, next);
        portEXIT_CRITICAL(&s_lock);
        esp_isotp_node_free(node);
    }

    free(link->rx_buffer);
    free(link->tx_buffer);
    free(link->rx_queue.records);
    xSemaphoreGiveRecursive(link->lock);
    esp_isotp_link_free(link);

    return ESP_OK;
}
