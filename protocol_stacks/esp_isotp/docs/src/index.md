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
    /* Responses of the two ECUs only: 0x7E8 and 0x7E9 differ in the last bit, which the filter leaves open.
       Has to happen while the node is stopped */
    twai_mask_filter_config_t acceptance_filter = {
        .id = 0x7E8,
        .mask = TWAI_STD_ID_MASK & ~1U,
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

A link is deleted once the frames it handed to the TWAI driver have gone out. The call waits up to 100 ms for them; while the bus is dead or the node is stopped they cannot finish, and it returns `ESP_ERR_INVALID_STATE` with the link untouched, to be repeated later.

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

STmin bounds the throughput of a transmission by itself. A link keeps at least its own STmin between two consecutive frames, whatever the peer asks for. The default is 0, no gap, so the poll period and the bus rate are the only limits; an STmin of 1000 µs lets one consecutive frame go out per millisecond and makes a 4095-byte message take well over 600 ms.

## Events

What happens on a link is reported one of two ways, chosen per event through the callbacks of [`esp_isotp_link_event_callbacks_t`](api.md#struct-esp_isotp_link_event_callbacks_t):

| Event | Callback set | Callback not set |
|-------|--------------|------------------|
| A message was received | `on_received` is called | The message waits for `esp_isotp_link_receive()` |
| A message was handed to the driver completely | `on_sent` is called | Not reported |
| A transmission or reception failed | `on_error` is called | `esp_isotp_link_poll()` returns the error |

Each failure is reported exactly once, in one of the two ways. The callbacks run in the task that calls `esp_isotp_link_poll()` or `esp_isotp_link_send()`, with the link locked. Keep them short: other tasks calling into the link wait until they return. A callback may send on the same link, for example to reply to the message it just received. It must not delete or service its own link; both calls return `ESP_ERR_INVALID_STATE` there.

`on_sent` means that the last frame of the message is queued in the TWAI driver, not that it is on the bus: the frames may still wait in the transmit queue of the driver. A frame the driver refuses in `esp_isotp_link_send()` is reported by its return value, a transmission that fails afterwards by `on_error`.

### Receiving with a Callback

```c
static void on_message(esp_isotp_link_handle_t link, const uint8_t *data, uint32_t size, bool functional, void *user_data)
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

Leave `on_received` unset and fetch complete messages with [`esp_isotp_link_receive()`](api.md#function-esp_isotp_link_receive). A message that is not read stays in the link, and the next message of the link waits until it has been read, so nothing is lost as long as `esp_isotp_link_receive()` is called after each `esp_isotp_link_poll()`. Flow control frames are never held back: an unread message does not slow down a transmission. The first frame of the next message is held back instead, so its sender waits for flow control; further frames pile up in the receive queue of the link, 32 at the least, and are reported as dropped with `ESP_ERR_NO_MEM` only when the application does not read for that long. A request-response application, which has to match every answer to its request, is better off with the callback: it never waits for a read.

A message longer than the buffer passed to `esp_isotp_link_receive()` is not copied: the call answers `ESP_ERR_INVALID_SIZE`, `received_size` tells the length of the waiting message, and the message stays in the link for a second call with a buffer that fits.

A message the application cannot handle is dropped by calling `esp_isotp_link_receive()` with `data` set to `NULL`. `size` is ignored then, the call answers `ESP_OK`, and `received_size` tells the length of the dropped message. The next message of the link, held back until now, arrives with the following `esp_isotp_link_poll()`.

```c
esp_isotp_link_poll(ecu1);
esp_err_t err = esp_isotp_link_receive(ecu1, buffer, sizeof(buffer), &size);
if (err == ESP_ERR_INVALID_SIZE) {
    ESP_LOGW(TAG, "%" PRIu32 " bytes are too much for this request, dropped", size);
    esp_isotp_link_receive(ecu1, NULL, 0, &size);
} else if (err == ESP_OK) {
    /* `size` bytes are in `buffer` */
}
```

Both ways can be combined per link: a link that fetches its messages by polling can still have an `on_error` callback.

## Sending

[`esp_isotp_link_send()`](api.md#function-esp_isotp_link_send) copies the payload and queues the first frame; for a multi-frame message the remaining frames go out from `esp_isotp_link_poll()`. One message can be in flight per link at a time, a second call returns `ESP_ERR_NOT_FINISHED` until it is done. `on_sent` reports when a message has been handed completely to the TWAI driver.

## Functional Addressing

A request on a functional identifier reaches every node on the bus, for example a UDS request to `0x7DF`. Such a request goes through a link created with `send_only`: it sends single frames on its `tx_id`, receives nothing, and needs neither `rx_id` nor `rx_buffer_size`.

```c
/* Requests to every ECU on the bus */
esp_isotp_link_config_t config = {
    .tx_id = { .id = 0x7DF },
    .send_only = true,
    .tx_buffer_size = 7,
};
ESP_ERROR_CHECK(esp_isotp_new_link(twai_node, &config, &functional));

/* UDS Tester Present to all ECUs: service 0x3E with the positive response suppressed */
static const uint8_t tester_present[] = { 0x3E, 0x80 };
ESP_ERROR_CHECK(esp_isotp_link_send(functional, tester_present, sizeof(tester_present)));
```

Only single frames are possible there, 7 bytes with classic CAN frames and two bytes less than `tx_frame_len` with CAN FD frames: every node receiving a multi-frame message would answer it with flow control frames, and they would collide. A longer message is refused with `ESP_ERR_INVALID_ARG`.

The send-only link has a protocol state of its own and is never busy: a functional request goes out even while another link of the node is in the middle of a multi-frame transmission. The nodes that answer do so on their physical identifier, where the links to them are waiting. `esp_isotp_link_poll()` on a send-only link does nothing, `esp_isotp_link_receive()` answers `ESP_ERR_INVALID_STATE`, and a failure of `esp_isotp_link_send()` is reported by its return value alone.

## Errors and Recovery

A failure is reported to `on_error`, with the direction it happened in, or returned by `esp_isotp_link_poll()`:

| Error | Meaning |
|-------|---------|
| `ESP_ERR_TIMEOUT` | The peer did not answer in time: no flow control for a message being sent, or a reception that stalled. While sending, also when the TWAI driver could not take the frames of the link for that long: its transmit queue stayed full, for example because nothing on the bus acknowledges |
| `ESP_ERR_INVALID_RESPONSE` | The peer violated the protocol: wrong sequence number, too many wait frames, or another message before the one being received was complete. Reported as soon as that other message starts |
| `ESP_ERR_NO_MEM` | A received message did not fit into `rx_buffer_size`, or frames were dropped because the link was not serviced |
| `ESP_ERR_INVALID_STATE`, `ESP_ERR_NOT_SUPPORTED` | The TWAI driver refused a frame of a transmission, for the reasons `esp_isotp_link_send()` lists: the node is stopped or bus-off, or the bitrate switch is used without the data phase timing |
| `ESP_FAIL` | A frame could not be handed to the TWAI driver for another reason |

A link that reports an error needs no reset. Only a dropped-frames error is a hint to service the link more often. Every failed message is reported, one report per message: three messages in a row that do not fit into the buffer give three errors.

## Protocol Parameters

Each link has its own protocol parameters, [`esp_isotp_link_params_t`](api.md#struct-esp_isotp_link_params_t), given by the pointer in `esp_isotp_link_config_t::params`. A link that gives none of them, `params` left at `NULL`, takes every one of the `ESP_ISOTP_DEFAULT_*` values below. Every member of a given set is taken as it is, zero included: a block size of 0 lets the peer send all of its consecutive frames without waiting for another flow control frame, an STmin of 0 asks for no gap between them. `response_timeout_us` has to be greater than 0.

The receive queue of a link holds one block of it, so with a block size of 0 the peer may send more than the queue holds between two calls of `esp_isotp_link_poll()`: service the link often enough, or frames are dropped and reported with `ESP_ERR_NO_MEM`.

| Parameter | Effect | Default |
|-----------|--------|---------|
| `block_size` | Consecutive frames the link asks for with each flow control frame it sends | `ESP_ISOTP_DEFAULT_BLOCK_SIZE`, 8 |
| `st_min_us` | Gap the link asks for, and keeps itself between consecutive frames | `ESP_ISOTP_DEFAULT_ST_MIN_US`, 0 |
| `response_timeout_us` | Time the peer gets for a flow control frame or for the next consecutive frame | `ESP_ISOTP_DEFAULT_RESPONSE_TIMEOUT_US`, 100 ms |
| `max_wait_frames` | Flow control wait frames the link accepts in a row | `ESP_ISOTP_DEFAULT_MAX_WAIT_FRAMES`, 1 |

```c
/* A link to an ECU that answers slowly while it is being flashed */
esp_isotp_link_params_t params = {
    .block_size = 16,
    .st_min_us = 1000,
    .response_timeout_us = 1000000,
    .max_wait_frames = 3,
};
esp_isotp_link_config_t config = {
    /* ... */
    .params = &params,
};
```

STmin is encoded in steps the protocol can express, 0 to 127 ms and 100 to 900 µs in 100 µs steps, so a value in between is rounded down: 750 µs becomes 700 µs, 1500 µs becomes 1 ms.

## Frame Padding

Some networks want every frame at the full length of a CAN frame. A link created with `tx_frame_padding` sends its frames shorter than 8 bytes with 8 bytes, single frames and flow control frames alike:

```c
esp_isotp_link_config_t config = {
    /* ... */
    .tx_frame_padding = true,
};
```

The byte the rest of the frame is filled with is a property of the bus: `Frame Padding Value` in the menu (`CONFIG_ISO_TP_FRAME_PADDING_VALUE`, 0xAA by default), the only build-wide setting next to the CAN FD switch. CAN FD frames longer than 8 bytes go out at the next data length the format allows in any case, filled with the same byte, so `tx_frame_padding` only adds the frames below 8 bytes. What a link receives is taken no notice of padding.

## Configuration and Memory

A link allocates its memory when it is created:

- two payload buffers of `tx_buffer_size` and `rx_buffer_size` bytes, the largest messages that can be sent and received; a send-only link has no receive buffer,
- a pool of CAN frames waiting for transmission, `tx_frame_pool_size` frames or `ESP_ISOTP_DEFAULT_TX_FRAME_POOL_SIZE`, which the TWAI driver holds until they are on the bus,
- a receive queue sized from the block size of the link, holding at least 32 frames or one block of the link, whatever is more, that arrive between two calls of `esp_isotp_link_poll()`; a send-only link has none.

A message that does not fit the buffers is refused: on the sending side with `ESP_ERR_NO_MEM`, on the receiving side with a flow control overflow frame and `ESP_ERR_NO_MEM` from the next `esp_isotp_link_poll()`.

## Limits

- Classic CAN frames carry a payload of at most 4095 bytes; longer messages need CAN FD frames (`tx_frame_len` above 8 with `Enable CAN FD` on).
- All links attached to a TWAI node share its event callbacks; the application cannot register its own receive callback on that node in the meantime.
- The delete of a link waits up to 100 ms for frames still owned by the TWAI driver. While the bus is dead or the node is stopped they cannot finish, and the call returns `ESP_ERR_INVALID_STATE` with the link untouched, to be repeated later.

## Run the Test App

The component includes tests at:

- `protocol_stacks/esp_isotp/test_apps/test_esp_isotp`

The test app runs a TWAI node in loopback mode and needs no other node on the bus. It covers the link lifecycle, links sharing a node, both frame formats, single-frame and multi-frame messages, events, per-link parameters, timeouts, protocol violations, buffer limits and concurrent access. Any free GPIOs serve; adjust the pins in `main/test_esp_isotp.c` if GPIO 4 and 5 are not available on your board.
