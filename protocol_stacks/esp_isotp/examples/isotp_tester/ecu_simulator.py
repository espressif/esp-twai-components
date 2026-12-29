#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
# SPDX-License-Identifier: Unlicense OR CC0-1.0
"""Play the two ECUs of the ISO-TP tester example on a PC with a CAN adapter.

The tester example has to be built without "Simulate the ECUs on the same
board" (EXAMPLE_ISO_TP_LOOPBACK). Requires a PC on the same bus as the ESP,
for example through a USB-CAN adapter:

    pip install python-can 'can-isotp>=2.0'
    sudo ip link set can0 up type can bitrate 500000
    python3 ecu_simulator.py [interface]
"""

import argparse
import time

import can
import isotp

REQUEST_IDS = (0x7E0, 0x7E1)
RESPONSE_IDS = (0x7E8, 0x7E9)
FUNCTIONAL_ID = 0x7DF
VINS = (b"WVWZZZ3CZWE689725", b"WBA5A5C55FD520395")
ROUTINE_TIME_S = 0.3  # how long the routine of ECU 1 takes
POLL_S = 0.001

# UDS services and codes the example uses
READ_DTC_INFORMATION = 0x19
READ_DATA_BY_ID = 0x22
ROUTINE_CONTROL = 0x31
TESTER_PRESENT = 0x3E
SUPPRESS_POSITIVE_RESPONSE = 0x80
NEGATIVE_RESPONSE = 0x7F
NRC_SERVICE_NOT_SUPPORTED = 0x11
NRC_SUB_FUNCTION_NOT_SUPPORTED = 0x12
NRC_REQUEST_OUT_OF_RANGE = 0x31
NRC_RESPONSE_PENDING = 0x78


def make_stack(channel, tx_id, rx_id):
    """An ISO-TP stack answering on `tx_id` and listening to `rx_id`.

    Every stack gets a bus of its own: a frame is delivered to one reader of a bus only.
    """
    return isotp.CanStack(
        bus=can.Bus(channel=channel, interface="socketcan", receive_own_messages=False),
        address=isotp.Address(
            isotp.AddressingMode.Normal_11bits, txid=tx_id, rxid=rx_id
        ),
        params={"blocksize": 8, "stmin": 0},
    )


def negative(request, nrc):
    return bytes([NEGATIVE_RESPONSE, request[0], nrc])


def serve(ecu, request, pending):
    """The answer of an ECU to a request, or None when it stays silent.

    A routine that takes a while is answered with "response pending" here and
    put into `pending` as (ecu, due time, final answer) for the main loop.
    """
    if not request:
        return None
    service = request[0]

    if service == TESTER_PRESENT:
        # The sub-function carries the bit that suppresses the positive response
        if len(request) >= 2 and request[1] & SUPPRESS_POSITIVE_RESPONSE:
            return None
        return bytes([TESTER_PRESENT + 0x40, request[1] & ~SUPPRESS_POSITIVE_RESPONSE])

    if service == READ_DATA_BY_ID:
        if request[1:3] == b"\xf1\x90":
            # The vehicle identification number has 17 characters, a multi-frame answer
            return b"\x62\xf1\x90" + VINS[ecu]
        return negative(request, NRC_REQUEST_OUT_OF_RANGE)

    if service == READ_DTC_INFORMATION:
        if len(request) >= 3 and request[1] == 0x02:
            # reportDTCByStatusMask: the statuses the ECU can report, how many trouble codes match, then their records
            answer = bytearray([0x59, 0x02, 0xFF, 0, 0, 1 if ecu == 0 else 0])
            if ecu == 0:
                answer += bytes([0x01, 0x23, 0x45, request[2]])
            return bytes(answer)
        return negative(request, NRC_SUB_FUNCTION_NOT_SUPPORTED)

    if service == ROUTINE_CONTROL:
        if len(request) >= 4 and request[1] == 0x01:  # startRoutine
            answer = b"\x71" + request[1:4]
            if ecu == 0:
                # ECU 1 is busy for a while: it says so within P2 and answers when the routine has run
                pending.append((ecu, time.monotonic() + ROUTINE_TIME_S, answer))
                return negative(request, NRC_RESPONSE_PENDING)
            return answer
        return negative(request, NRC_SUB_FUNCTION_NOT_SUPPORTED)

    return negative(request, NRC_SERVICE_NOT_SUPPORTED)


class Ecus:
    """The two ECUs on a bus. Call process() in a loop."""

    def __init__(self, channel):
        # Every ECU listens to its request identifier, and to the functional one with a stack of its own
        self.physical = [
            make_stack(channel, RESPONSE_IDS[i], REQUEST_IDS[i])
            for i in range(len(REQUEST_IDS))
        ]
        self.functional = [
            make_stack(channel, RESPONSE_IDS[i], FUNCTIONAL_ID)
            for i in range(len(REQUEST_IDS))
        ]
        self.pending = []  # routines still running: (ecu, due time, final answer)

    def process(self):
        for ecu, stack in enumerate(self.physical):
            stack.process()
            request = stack.recv(block=False)
            if request is not None:
                answer = serve(ecu, bytes(request), self.pending)
                if answer is not None:
                    stack.send(answer)
        for ecu, stack in enumerate(self.functional):
            # A functional request reaches every ECU. The answer goes out through the physical stack of the ECU, the
            # one the tester sends its flow control frames to: the flow control of a multi-frame answer arrives on
            # the request identifier, however the request was addressed
            stack.process()
            request = stack.recv(block=False)
            if request is not None:
                answer = serve(ecu, bytes(request), self.pending)
                if answer is not None:
                    self.physical[ecu].send(answer)
        now = time.monotonic()
        for item in self.pending[:]:
            if now >= item[1]:
                self.pending.remove(item)
                print(f"ECU {item[0] + 1}: the routine has run")
                self.physical[item[0]].send(item[2])

    def shutdown(self):
        for stack in self.physical + self.functional:
            stack.bus.shutdown()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "interface", nargs="?", default="can0", help="SocketCAN interface"
    )
    args = parser.parse_args()

    ecus = Ecus(args.interface)
    print(
        f"ECU 1 and ECU 2 on {args.interface}: requests on {REQUEST_IDS}, answers on {RESPONSE_IDS}, functional {hex(FUNCTIONAL_ID)}"
    )
    try:
        while True:
            ecus.process()
            time.sleep(POLL_S)
    except KeyboardInterrupt:
        print()
    finally:
        ecus.shutdown()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
