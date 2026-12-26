# ISO-TP Echo Example

This example attaches two ISO-TP links to a single TWAI node, the way a tester that talks to two ECUs would set them up, and echoes every message back on the link it arrived on. The first link delivers its messages to a callback, the second one is read by polling, so both ways of using the component are shown.

The example uses TWAI TX GPIO 4, RX GPIO 5 and 500 kbit/s. Adjust them in `main/isotp_echo_main.c` if your board differs.

## Lifecycle Shown by the Example

1. Create the TWAI node and configure its acceptance filter while it is still stopped.
2. Create the first link with `esp_isotp_new_link()`. It registers the ISO-TP handlers on the node and starts the node.
3. Create further links on the same node at any time.
4. Call `esp_isotp_link_poll()` for every link on a regular basis. Nothing is received or transmitted beyond the first frame of a message without it.

The first link is driven by its event callbacks (`on_received`, `on_sent`, `on_error`), the second one by polling: `esp_isotp_link_receive()` for messages and the return value of `esp_isotp_link_poll()` for failures.

## Quick Check With can-utils

Bring up a CAN adapter on the same bus, for example a CandleLight/GSUSB adapter, at 500 kbit/s:

```bash
sudo ip link set can0 up type can bitrate 500000
```

Open one terminal to watch the responses:

```bash
candump can0,7E8:7FF,7E9:7FF
```

Send a single-frame request to either ECU. The payload is echoed on the response identifier:

```bash
cansend can0 7E0#03C0FFEE    # 3 bytes to ECU 1, answered on 0x7E8
cansend can0 7E1#04DEADBEEF  # 4 bytes to ECU 2, answered on 0x7E9
```

Multi-frame messages need flow control on the tester side, use the Python script below for those.

## CAN FD

The example can send CAN FD frames of 64 bytes with the bitrate switch, which also carries messages of more than 4095 bytes (8192 with the example):

```bash
idf.py menuconfig                        # ISO-TP Echo Example -> Send CAN FD frames
idf.py -DIDF_TARGET=esp32c5 build        # needs a target whose TWAI controller supports CAN FD
```

The option depends on `Component config` -> `ISO-TP Protocol` -> `Enable CAN FD`, which is only offered for such targets. Three things change in `main/isotp_echo_main.c` then, each guarded by `CONFIG_EXAMPLE_ISO_TP_CAN_FD`:

1. The TWAI node gets the bitrate of its data phase (`data_timing`), which the bitrate switch needs.
2. Every link gets `tx_frame_len = 64`, which makes all its frames CAN FD frames.
3. Every link gets `tx_bitrate_switch = true`.

Bring up the CAN adapter with the data bitrate and run the script with `--fd`:

```bash
sudo ip link set can0 up type can bitrate 500000 dbitrate 2000000 fd on
python3 test_isotp_echo.py --fd
```

## Test With SocketCAN

`test_isotp_echo.py` uses [python-can](https://python-can.readthedocs.io/) and [can-isotp](https://github.com/hardbyte/python-can-isotp) to send single-frame and multi-frame messages of several sizes to both links and to check that the echo matches. It requires a PC connected to the same bus through a USB-CAN adapter.

```bash
pip install python-can "can-isotp>=2.0"
python3 test_isotp_echo.py            # uses can0
python3 test_isotp_echo.py can1       # another interface
python3 test_isotp_echo.py --fd       # the example built with CAN FD
```
