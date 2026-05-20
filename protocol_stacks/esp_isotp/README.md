# ESP-IDF ISO-TP Component

[![Component Registry](https://components.espressif.com/components/espressif/esp_isotp/badge.svg)](https://components.espressif.com/components/espressif/esp_isotp)

ISO 15765-2 (ISO-TP) for ESP-IDF: sends and receives messages of up to 4095 bytes over classic CAN, and more over CAN FD, by splitting them into single, first and consecutive frames, with flow control between sender and receiver.

## Key Features

- Segmentation and flow control for messages larger than 7 bytes
- Several links on one TWAI node, each talking to its own peer
- Non-blocking API: nothing waits for the bus
- Events delivered to callbacks, or fetched by polling
- Timeouts, sequence number checks and error reporting
- 11-bit and 29-bit identifiers, physical and functional addressing
- Protocol parameters per link: block size, STmin, timeouts
- CAN FD: 64-byte frames and messages above 4095 bytes, chosen per link
- UDS/OBD-II friendly

## Installation

To add this component to your project, run the following command from your project's root directory:

```bash
idf.py add-dependency espressif/esp_isotp
```

## Configuration

Protocol parameters such as block size, STmin and timeouts have defaults that are configured in the project configuration menu:

```bash
idf.py menuconfig
```

Navigate to `Component config` → `ISO-TP Protocol`. The defaults apply to every link that does not set its own parameters. `Enable CAN FD` is offered for targets whose TWAI controller supports CAN FD, see [CAN FD](#can-fd).

## Quick Start Guide

A link carries the messages exchanged with one peer. It is described by the identifier used to send to the peer (`tx_id`) and the identifier the peer answers on (`rx_id`). The frame format, 11-bit standard or 29-bit extended, is part of an identifier.

```c
#include <inttypes.h>

#include "esp_isotp.h"
#include "esp_twai_onchip.h"

void app_main(void)
{
    // 1) Create the TWAI node. Configure its acceptance filters now, while it is stopped.
    twai_onchip_node_config_t twai_config = {
        .io_cfg.tx = GPIO_NUM_5,
        .io_cfg.rx = GPIO_NUM_4,
        .bit_timing.bitrate = 500000,
        .tx_queue_depth = 16,
    };
    twai_node_handle_t twai_node;
    ESP_ERROR_CHECK(twai_new_node_onchip(&twai_config, &twai_node));

    // 2) Create a link. The first link registers the ISO-TP handlers on the node and starts it.
    esp_isotp_link_config_t link_config = {
        .tx_id = { .id = 0x7E0 },            // requests to the ECU, 11-bit
        .rx_id = { .id = 0x7E8 },            // responses from the ECU, 11-bit
        .tx_buffer_size = 4095,              // largest message to send
        .rx_buffer_size = 4095,              // largest message to receive
    };
    esp_isotp_link_handle_t link;
    ESP_ERROR_CHECK(esp_isotp_new_link(twai_node, &link_config, &link));

    // 3) Service the link. This is the engine of the component, call it regularly!
    static uint8_t buffer[4095];
    uint32_t received_size;
    while (1) {
        esp_err_t err = esp_isotp_link_poll(link);
        if (err != ESP_OK) {
            printf("ISO-TP: %s\n", esp_err_to_name(err));   // reported once per failure
        }

        if (esp_isotp_link_receive(link, buffer, sizeof(buffer), &received_size) == ESP_OK) {
            printf("Received %" PRIu32 " bytes\n", received_size);
            esp_isotp_link_send(link, buffer, received_size);   // echo it back
        }

        vTaskDelay(pdMS_TO_TICKS(1));
    }
}
```

`esp_isotp_link_poll()` is the only place where received frames are processed, timeouts are checked and consecutive frames are transmitted. Without regular calls nothing is received or transmitted beyond the first frame of a message.

## TWAI Node Lifecycle

A TWAI node has a single set of event callbacks, so the component manages them for all of its links:

1. Create the TWAI node and configure its acceptance filters while it is still stopped.
2. Create the links with `esp_isotp_new_link()`. The first link has to be created while the node is stopped; it registers the callbacks and starts the node. Further links can be added at any time.
3. Delete the links with `esp_isotp_link_delete()` before deleting the node. Deleting the last link stops the node and releases its callbacks.

While links are attached, the application can still transmit its own frames with `twai_node_transmit()`, but it cannot register its own receive callback on the node.

## Several Links on One Node

One TWAI controller usually talks to several peers. Create one link per peer on the same node, each with its own `rx_id`, and service all of them:

```c
esp_isotp_link_config_t config = {
    .tx_id = { .id = 0x7E0 }, .rx_id = { .id = 0x7E8 },
    .tx_buffer_size = 4095, .rx_buffer_size = 4095,
};
ESP_ERROR_CHECK(esp_isotp_new_link(twai_node, &config, &ecu1));

config.tx_id.id = 0x7E1;
config.rx_id.id = 0x7E9;
ESP_ERROR_CHECK(esp_isotp_new_link(twai_node, &config, &ecu2));
```

See `examples/isotp_echo` for a complete example.

## Identifiers and Frame Formats

An identifier carries its frame format. The same value is a different frame as a 29-bit extended identifier than as an 11-bit standard one, and both can be in use on the same bus.

```c
// 29-bit identifiers, as used by SAE J1939 and its diagnostics
esp_isotp_link_config_t config = {
    .tx_id = { .id = 0x18DAF110, .extended = true },
    .rx_id = { .id = 0x18DA10F1, .extended = true },
    .tx_buffer_size = 4095,
    .rx_buffer_size = 4095,
};
```

Requests to a functional identifier such as the UDS broadcast `0x7DF` go through `esp_isotp_link_send_with_id()`:

```c
static const uint8_t tester_present[] = { 0x3E, 0x80 };   // suppress the positive response
esp_isotp_can_id_t functional = { .id = 0x7DF };
esp_isotp_link_send_with_id(link, &functional, tester_present, sizeof(tester_present));
```

Keep such messages short enough for a single frame, 7 bytes with classic CAN frames: flow control is not possible when several nodes receive the same message.

## CAN FD

A link sends CAN FD frames once it is given their payload length, `tx_frame_len`: 12, 16, 20, 24, 32, 48 or 64 bytes instead of the 8 of classic CAN. Every frame of the link is then a CAN FD frame, a short single frame included. A single frame carries up to two bytes less than the frame length, and messages of more than 4095 bytes, which classic CAN frames cannot transport, become possible.

```c
twai_onchip_node_config_t twai_config = {
    /* ... */
    .bit_timing.bitrate = 500000,
    .data_timing.bitrate = 2000000,         // the bitrate switch needs the data phase timing
};

esp_isotp_link_config_t link_config = {
    /* ... */
    .tx_buffer_size = 8192,
    .rx_buffer_size = 8192,
    .tx_frame_len = 64,                     // CAN FD frames of 64 bytes
    .tx_bitrate_switch = true,              // send them at the data phase bitrate
};
```

Three things come together:

1. `Component config` → `ISO-TP Protocol` → `Enable CAN FD` is on. It needs a target whose TWAI controller supports CAN FD, ESP32-C5 for example. Without it, a link with a frame length above 8 is refused with `ESP_ERR_NOT_SUPPORTED`.
2. The TWAI node has its data phase timing configured (`data_timing`) when a link uses the bitrate switch. Otherwise the driver refuses the frames of the link, and sending reports `ESP_ERR_NOT_SUPPORTED`.
3. The links that talk to a CAN FD peer get their frame length; the links to a peer with classic CAN frames keep the default. Both share a node.

What a link receives does not depend on its own frame length: the peer decides, the length of the frames of a message is taken from its first frame.

With CAN FD enabled, the frames of every link are buffered with their largest length, which costs memory for the links with classic CAN frames as well. Leave the option off for networks of classic CAN frames only.

## Events

What happens on a link is reported one of two ways, chosen per event:

| Event | Callback | Otherwise |
|-------|----------|-----------|
| A message was received | `on_received` | Fetched with `esp_isotp_link_receive()` |
| A message was handed to the driver completely | `on_sent` | Not reported |
| A transmission or reception failed | `on_error` | Returned by `esp_isotp_link_poll()` |

The callbacks are set in `esp_isotp_link_config_t::callbacks`. They run in the task that calls `esp_isotp_link_poll()` or `esp_isotp_link_send()`, never in an interrupt, and may send a reply on the same link.

```c
static void on_message(esp_isotp_link_handle_t link, const uint8_t *data, uint32_t size, void *user_data)
{
    ESP_LOGI(TAG, "%" PRIu32 " bytes received", size);
    ESP_ERROR_CHECK(esp_isotp_link_send(link, data, size));   // echo
}

static void on_error(esp_isotp_link_handle_t link, esp_err_t error, bool transmitting, void *user_data)
{
    ESP_LOGW(TAG, "%s: %s", transmitting ? "sending failed" : "receiving failed", esp_err_to_name(error));
}

esp_isotp_link_config_t config = {
    /* ... */
    .callbacks = {
        .on_received = on_message,
        .on_error = on_error,
    },
};
```

## Protocol Parameters per Link

Block size, STmin, the response timeout and the wait frame limit are set per link. A parameter left at 0 takes its default from the menu:

```c
esp_isotp_link_config_t config = {
    /* ... */
    .params = {
        .block_size = 16,              // consecutive frames per flow control frame
        .st_min_us = 500,              // 100 to 900 select 100 microsecond steps, the rest is in milliseconds
        .response_timeout_us = 1000000, // a peer that answers slowly, e.g. while flashing
        .max_wait_frames = 3,
    },
};
```

## Throughput

Each call of `esp_isotp_link_poll()` handles all frames received since the previous call and transmits as many consecutive frames as the block size and the STmin of the peer allow. Two things bound the throughput of a transmission:

- **STmin**: with the default of 1000 µs (menuconfig, `ISO-TP Protocol`) one consecutive frame goes out per millisecond, so a 4095-byte message takes about 600 ms. Set `Default STmin` to 0, or the STmin of the link, to transmit at the bus rate.
- **Poll period**: with STmin 0, every call sends a burst of consecutive frames, so call `esp_isotp_link_poll()` every millisecond or less to approach the bus rate.

The memory of a link is fixed at creation: two payload buffers of the configured size, a small pool of CAN frames (`tx_frame_pool_size`, 0 selects the default) and a receive queue that holds at least 32 frames.

## Errors

A failed transmission or reception is reported exactly once, by `on_error` when the link has one and otherwise by `esp_isotp_link_poll()`. The link needs no reset afterwards.

- `ESP_ERR_TIMEOUT`: the peer did not answer in time.
- `ESP_ERR_INVALID_RESPONSE`: the peer violated the protocol: wrong sequence number, too many wait frames, or a new message before the previous one was complete.
- `ESP_ERR_NO_MEM`: a message did not fit into `rx_buffer_size`, or frames were dropped because the link was not serviced often enough.
- `ESP_ERR_NOT_SUPPORTED`: a message of more than 4095 bytes on a link with classic CAN frames, or the bitrate switch on a TWAI node without data phase timing.
- `ESP_FAIL`: a frame could not be handed to the TWAI driver.

`esp_isotp_link_send()` answers directly: `ESP_ERR_NOT_FINISHED` while a multi-frame message is still being transmitted, `ESP_ERR_NO_MEM` when the payload does not fit into `tx_buffer_size`, `ESP_ERR_TIMEOUT` when the transmit queue of the TWAI driver is full, `ESP_ERR_INVALID_STATE` when the node is stopped or bus-off, `ESP_ERR_NOT_SUPPORTED` when the message needs CAN FD frames the link does not send.

The full list is in `esp_isotp.h`.

## Checklist

- The TWAI node is stopped when the first link is created, and its acceptance filters are configured beforehand.
- Every identifier states its frame format: `extended` is false for 11-bit and true for 29-bit.
- `tx_buffer_size` and `rx_buffer_size` are at least as large as the messages sent and received; a message that does not fit is refused.
- For CAN FD: `Enable CAN FD` is on in the menu, the links to CAN FD peers have their `tx_frame_len`, and the TWAI node has its data phase timing when they use the bitrate switch.
- `esp_isotp_link_poll()` is called for every link every few milliseconds.
- Links are deleted before the TWAI node is deleted.

## Test App

The component includes a test app at `test_apps/test_esp_isotp`. It runs a TWAI node in loopback mode and needs no other node on the bus. On a target whose TWAI controller supports CAN FD, the tests of the CAN FD frames run as well:

```bash
idf.py -C test_apps/test_esp_isotp flash monitor
```

## Documentation

For detailed information about the esp_isotp component, including API reference and user guides, please visit:

- **Programming Guide & API Reference**: [esp_isotp Documentation](https://espressif.github.io/esp-twai-components/latest/protocol_stacks/esp_isotp/index.html)
