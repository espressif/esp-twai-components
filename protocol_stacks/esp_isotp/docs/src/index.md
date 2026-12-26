# ISO-TP Programming Guide

`esp_isotp` implements ISO 15765-2 (ISO-TP) on top of a TWAI node created with `esp_driver_twai`. It carries messages of up to 4095 bytes over classic CAN by splitting them into single, first and consecutive frames, with flow control between sender and receiver.

The API reference generated from headers is available at [API Reference](api.md).

## How It Is Organized

A **link** is the connection to one peer. It is described by the identifier used to send to the peer (`tx_id`) and the identifier the peer answers on (`rx_id`). A TWAI node has a single set of event callbacks, so all links attached to the same node share one handler: the interrupt hands every received frame to the link waiting for its identifier and only queues it there. The protocol itself runs in the task that services the link.

```mermaid
flowchart LR
    bus["TWAI bus"] --> isr["TWAI interrupt<br/>receive handler"]
    isr -->|"frame queued for the matching link"| queue["Receive queue<br/>of the link"]
    queue -->|"esp_isotp_link_poll()"| core["ISO-TP link<br/>reassembly, timers, segmentation"]
    app["Application"] -->|"esp_isotp_link_send()<br/>esp_isotp_link_receive()"| core
    core -->|"callbacks or esp_isotp_link_receive()"| app
    core -->|"CAN frames"| driver["TWAI driver"]
    driver --> bus
```

This split keeps the interrupt short and free of application code: callbacks run in the task that calls `esp_isotp_link_poll()`, and they may log, take mutexes or send a reply.

Every function of the API is for task context only. Called from an interrupt, it returns `ESP_ERR_NOT_ALLOWED` without doing anything.

## Identifiers

An identifier is a value together with its frame format, `esp_isotp_can_id_t`:

```c
esp_isotp_can_id_t request = { .id = 0x7E0 };                         // 11-bit standard frame
esp_isotp_can_id_t response = { .id = 0x18DA10F1, .extended = true }; // 29-bit extended frame
```

The format is stated explicitly because the same value means a different frame in the other format: `0x100` as a standard identifier and `0x100` as an extended one are two different frames, and two links on one node can receive from each of them.

## Bring-Up Checklist

1. Create a TWAI node with the desired bitrate, pins and queue depth.
2. Configure the acceptance filters of the node while it is still stopped. Every frame the node accepts is inspected by the receive handler, so let it accept the response identifiers of the links only.
3. Create one link per peer with [`esp_isotp_new_link()`](api.md#function-esp_isotp_new_link).
4. Call [`esp_isotp_link_poll()`](api.md#function-esp_isotp_link_poll) for every link on a regular basis.
5. Delete the links before deleting the TWAI node.

## TWAI Node Lifecycle

Creating the first link of a node registers the ISO-TP handlers on the node and starts it. This is only possible while the node is stopped, so the links are created right after the node and its filters:

```c
#include "esp_isotp.h"
#include "esp_twai_onchip.h"

static esp_isotp_link_handle_t ecu1;
static esp_isotp_link_handle_t ecu2;

void create_links(twai_node_handle_t twai_node)
{
    /* Responses of the two ECUs only; has to happen while the node is stopped */
    uint32_t accepted[] = { 0x7E8, 0x7E9 };
    twai_mask_filter_config_t acceptance_filter = {
        .id_list = accepted,
        .num_of_ids = 2,
        .mask = TWAI_STD_ID_MASK,
    };
    ESP_ERROR_CHECK(twai_node_config_mask_filter(twai_node, 0, &acceptance_filter));

    /* The first link registers the handlers and starts the node */
    esp_isotp_link_config_t config = {
        .tx_id = { .id = 0x7E0 },
        .rx_id = { .id = 0x7E8 },
        .tx_buffer_size = 4095,
        .rx_buffer_size = 4095,
    };
    ESP_ERROR_CHECK(esp_isotp_new_link(twai_node, &config, &ecu1));

    /* Further links join the running node */
    config.tx_id.id = 0x7E1;
    config.rx_id.id = 0x7E9;
    ESP_ERROR_CHECK(esp_isotp_new_link(twai_node, &config, &ecu2));
}
```

Deleting the last link of a node stops the node and releases its callbacks, so the application regains full control over it:

```c
ESP_ERROR_CHECK(esp_isotp_link_delete(ecu1));
ESP_ERROR_CHECK(esp_isotp_link_delete(ecu2));   // stops the node
ESP_ERROR_CHECK(twai_node_delete(twai_node));
```

Creating the first link on a node that is already started fails with `ESP_ERR_INVALID_STATE`. While links are attached, the application may still transmit its own frames with `twai_node_transmit()`, but it cannot register its own receive callback on the node.

## Servicing the Links

`esp_isotp_link_poll()` is the engine of the component. Each call feeds the frames received since the previous call into the protocol, checks the timeouts and transmits the consecutive frames that are due. Without it, nothing is received or transmitted beyond the first frame of a message.

```c
static void service(esp_isotp_link_handle_t link, const char *name)
{
    /* Without an error callback a failure is reported here, once per failure */
    esp_err_t err = esp_isotp_link_poll(link);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "%s: %s", name, esp_err_to_name(err));
    }
}

static void isotp_task(void *arg)
{
    while (1) {
        service(ecu1, "ECU 1");
        service(ecu2, "ECU 2");
        vTaskDelay(pdMS_TO_TICKS(1));
    }
}
```

A link is idle most of the time; servicing an idle link takes a few microseconds. Each call transmits as many consecutive frames as the block size and the STmin requested by the peer allow, so a short period gives a high throughput. Poll every millisecond or less to approach the bus rate, every few milliseconds is enough for diagnostics traffic. A period above the response timeout of the link starves the protocol.

STmin bounds the throughput of a transmission by itself. A link keeps at least its own STmin between two consecutive frames, whatever the peer asks for. With the default of 1000 µs one consecutive frame goes out per millisecond and a 4095-byte message takes about 600 ms; with 0 the poll period and the bus rate are the only limits.

## Events

What happens on a link is reported one of two ways, chosen per event through the callbacks of [`esp_isotp_link_event_callbacks_t`](api.md#struct-esp_isotp_link_event_callbacks_t):

| Event | Callback set | Callback not set |
|-------|--------------|------------------|
| A message was received | `on_received` is called | The message waits for `esp_isotp_link_receive()` |
| A message was handed to the driver completely | `on_sent` is called | Not reported |
| A transmission or reception failed | `on_error` is called | `esp_isotp_link_poll()` returns the error |

Each failure is reported exactly once, in one of the two ways. The callbacks run in the task that calls `esp_isotp_link_poll()` or `esp_isotp_link_send()`, with the link locked. Keep them short: other tasks calling into the link wait until they return. A callback may send on the same link, for example to reply to the message it just received. It must not delete or service its own link; both calls return `ESP_ERR_INVALID_STATE` there.

### Receiving with a Callback

```c
static void on_message(esp_isotp_link_handle_t link, const uint8_t *data, uint32_t size, void *user_data)
{
    ESP_LOGI(TAG, "%" PRIu32 " bytes received", size);
    ESP_ERROR_CHECK(esp_isotp_link_send(link, data, size));   /* echo */
}

esp_isotp_link_config_t config = {
    /* ... */
    .callbacks = { .on_received = on_message },
};
```

The payload is only valid until the callback returns; copy it if it has to outlive the call. With `on_received` set, `esp_isotp_link_receive()` returns `ESP_ERR_INVALID_STATE`.

### Receiving by Polling

Leave `on_received` unset and fetch complete messages with [`esp_isotp_link_receive()`](api.md#function-esp_isotp_link_receive). A message that is not read stays in the link, and the next message of the link waits until it has been read, so nothing is lost as long as `esp_isotp_link_receive()` is called after each `esp_isotp_link_poll()`. Flow control frames are never held back: an unread message does not slow down a transmission. A message longer than the buffer passed to `esp_isotp_link_receive()` is cut to the buffer and reported with `ESP_ERR_INVALID_SIZE`.

```c
uint8_t buffer[64];
uint32_t size;

esp_isotp_link_poll(ecu1);
if (esp_isotp_link_receive(ecu1, buffer, sizeof(buffer), &size) == ESP_OK) {
    /* `size` bytes are in `buffer` */
}
```

Both ways can be combined per link: a link that fetches its messages by polling can still have an `on_error` callback.

## Sending

[`esp_isotp_link_send()`](api.md#function-esp_isotp_link_send) copies the payload and queues the first frame; for a multi-frame message the remaining frames go out from `esp_isotp_link_poll()`. One message can be in flight per link at a time, a second call returns `ESP_ERR_NOT_FINISHED` until it is done. `on_sent` reports when a message has been handed completely to the TWAI driver.

Messages larger than 7 bytes are sent as several frames and cannot be used on a functional identifier, where flow control is impossible. Functional requests are sent with [`esp_isotp_link_send_with_id()`](api.md#function-esp_isotp_link_send_with_id):

```c
/* UDS Tester Present to all ECUs on the bus: service 0x3E with the positive response suppressed */
static const uint8_t tester_present[] = { 0x3E, 0x80 };
esp_isotp_can_id_t functional = { .id = 0x7DF };
esp_isotp_link_send_with_id(ecu1, &functional, tester_present, sizeof(tester_present));
```

## Errors and Recovery

A failure is reported to `on_error`, with the direction it happened in, or returned by `esp_isotp_link_poll()`:

| Error | Meaning |
|-------|---------|
| `ESP_ERR_TIMEOUT` | The peer did not answer in time: no flow control for a message being sent, or a reception that stalled |
| `ESP_ERR_INVALID_RESPONSE` | The peer violated the protocol: wrong sequence number, too many wait frames, or another message before the current one was complete |
| `ESP_ERR_NO_MEM` | A received message did not fit into `rx_buffer_size`, or frames were dropped because the link was not serviced |
| `ESP_FAIL` | A frame could not be handed to the TWAI driver |

A link that reports an error needs no reset. Only a dropped-frames error is a hint to service the link more often.

## Protocol Parameters

Each link has its own protocol parameters, [`esp_isotp_link_params_t`](api.md#struct-esp_isotp_link_params_t). A parameter left at 0 takes the default from the menu (`Component config` → `ISO-TP Protocol`).

| Parameter | Effect | Default |
|-----------|--------|---------|
| `block_size` | Consecutive frames the link asks for with each flow control frame it sends | 8 |
| `st_min_us` | Gap the link asks for, and keeps itself between consecutive frames | 1000 µs |
| `response_timeout_us` | Time the peer gets for a flow control frame or for the next consecutive frame | 100 ms |
| `max_wait_frames` | Flow control wait frames the link accepts in a row | 1 |

```c
/* A link to an ECU that answers slowly while it is being flashed */
esp_isotp_link_config_t config = {
    /* ... */
    .params = {
        .block_size = 16,
        .response_timeout_us = 1000000,
        .max_wait_frames = 3,
    },
};
```

Frame padding is a property of the network rather than of a link; it stays in the menu.

## Configuration and Memory

A link allocates its memory when it is created:

- two payload buffers of `tx_buffer_size` and `rx_buffer_size` bytes, the largest messages that can be sent and received,
- a pool of CAN frames waiting for transmission, `tx_frame_pool_size` frames or the default from the menu, which the TWAI driver holds until they are on the bus,
- a receive queue sized from the block size, holding at least 32 frames or one block, whatever is more, that arrive between two calls of `esp_isotp_link_poll()`.

A message that does not fit the buffers is refused: on the sending side with `ESP_ERR_NO_MEM`, on the receiving side with a flow control overflow frame and `ESP_ERR_NO_MEM` from the next `esp_isotp_link_poll()`.

## Limits

- CAN FD is not supported; CAN FD frames are ignored and the payload of a message is at most 4095 bytes.
- All links attached to a TWAI node share its event callbacks; the application cannot register its own receive callback on that node in the meantime.
- The delete of a link waits up to 100 ms for frames still owned by the TWAI driver. If the bus is dead or the node is stopped, their memory is kept and a warning is printed instead.

## Run the Test App

The component includes tests at:

- `protocol_stacks/esp_isotp/test_apps/test_esp_isotp`

The test app runs a TWAI node in loopback mode and needs no other node on the bus. It covers the link lifecycle, links sharing a node, both frame formats, single-frame and multi-frame messages, events, per-link parameters, timeouts, protocol violations, buffer limits and concurrent access. Any free GPIOs serve; adjust the pins in `main/test_esp_isotp.c` if GPIO 4 and 5 are not available on your board.
