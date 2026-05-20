#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
# SPDX-License-Identifier: Unlicense OR CC0-1.0
"""Check the ISO-TP echo example.

Every message sent to one of the two links of the example has to come back on
the same link. Requires a PC on the same bus as the ESP, for example through a
USB-CAN adapter:

    pip install python-can 'can-isotp>=2.0'
    sudo ip link set can0 up type can bitrate 500000
    python3 test_isotp_echo.py [interface]

With --fd the example is expected to be built with CAN FD frames
(EXAMPLE_ISO_TP_CAN_FD), and the adapter and the bus have to support CAN FD:

    sudo ip link set can0 up type can bitrate 500000 dbitrate 2000000 fd on
    python3 test_isotp_echo.py --fd [interface]
"""

import argparse
import sys
import time

import can
import isotp

BITRATE = 500000
LINKS = {"ECU 1": (0x7E0, 0x7E8), "ECU 2": (0x7E1, 0x7E9)}  # request id, response id
SIZES = [1, 7, 8, 16, 100, 1024, 4095]
# With CAN FD: the longest single frame, the shortest multi-frame message, and more than classic CAN carries
SIZES_FD = [1, 7, 8, 62, 63, 100, 4095, 4096, 8192]
TIMEOUT_S = 10


def make_stack(bus, request_id, response_id, can_fd):
    """A tester stack talking to one link; needs can-isotp 2.0 or newer."""
    params = {"blocksize": 8, "stmin": 1}
    if can_fd:
        params |= {
            "can_fd": True,
            "tx_data_length": 64,
            "bitrate_switch": True,
            "max_frame_size": 8192,
        }
    return isotp.CanStack(
        bus=bus,
        address=isotp.Address(
            isotp.AddressingMode.Normal_11bits, txid=request_id, rxid=response_id
        ),
        params=params,
    )


def echo_once(stack, payload):
    """Send a message and return what comes back within TIMEOUT_S."""
    deadline = time.monotonic() + TIMEOUT_S
    stack.send(payload)
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return None
        received = stack.recv(block=True, timeout=remaining)
        if received is not None:
            return bytes(received)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "interface", nargs="?", default="can0", help="SocketCAN interface"
    )
    parser.add_argument(
        "--fd",
        action="store_true",
        help="the example sends CAN FD frames (EXAMPLE_ISO_TP_CAN_FD)",
    )
    args = parser.parse_args()

    bus = can.Bus(
        interface="socketcan", channel=args.interface, bitrate=BITRATE, fd=args.fd
    )
    failures = 0
    try:
        for name, (request_id, response_id) in LINKS.items():
            stack = make_stack(bus, request_id, response_id, args.fd)
            stack.start()
            try:
                for size in SIZES_FD if args.fd else SIZES:
                    payload = bytes((i * 7 + size) & 0xFF for i in range(size))
                    echo = echo_once(stack, payload)
                    if echo == payload:
                        print(f"{name}: {size:4d} bytes echoed")
                    else:
                        failures += 1
                        print(
                            f"{name}: {size:4d} bytes FAILED, got "
                            + (
                                "nothing"
                                if echo is None
                                else f"{len(echo)} different bytes"
                            )
                        )
            finally:
                stack.stop()
    finally:
        bus.shutdown()

    print("PASS" if failures == 0 else f"FAIL ({failures} messages)")
    return 0 if failures == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
