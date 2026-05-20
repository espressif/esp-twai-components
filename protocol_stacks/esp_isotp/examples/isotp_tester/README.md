# ISO-TP Tester Example

This example builds the tester side of a diagnostic setup (UDS, ISO 14229) on `esp_isotp`. Two ECUs are addressed physically, with one link each, and functionally, with one send-only link. Every request waits for its answer with the P2 time of UDS, and a functional request collects the answers of all ECUs.

By default the two ECUs are simulated on the same board, so the example runs on a bare board with its TWAI pins shorted. With the simulation turned off, the tester talks to real ECUs, or to `ecu_simulator.py` on a PC with a CAN adapter.

The example uses TWAI TX GPIO 4, RX GPIO 5 and 500 kbit/s. Adjust them in `main/isotp_tester_main.c` if your board differs.

## What the Example Shows

1. **One link per ECU**: requests go to the request identifier of the ECU (`0x7E0`, `0x7E1`), answers come from its response identifier (`0x7E8`, `0x7E9`).
2. **One send-only link for functional requests**: `send_only` sends single frames on `0x7DF` to every ECU at once. It receives nothing, needs no receive buffer and is never busy.
3. **Request and response matching**: one request per link at a time, the next message on the link is its answer. An answer that arrives while nobody asks is dropped before the next request.
4. **P2 and P2\***: an ECU gets 50 ms for an answer. One that answers `0x7F <SID> 0x78` (response pending) gets another 5000 ms.
5. **A functional request with several answers**: the answers of the ECUs arrive independently on their links, each within P2 of the request.

## Run It on a Bare Board

The default configuration simulates both ECUs on the same board. The TWAI node talks to itself in loopback mode, so short GPIO 4 and GPIO 5 and nothing else is needed:

```bash
idf.py -DIDF_TARGET=esp32s3 flash monitor
```

One round of requests, as printed by the ESP32-S3 the example was written on:

```text
I (265) isotp_tester: to every ECU: Tester Present, no answer expected
I (275) isotp_tester: ECU 1: read the vehicle identification number
I (285) isotp_tester: ECU 1: answer of 20 bytes: 62 F1 90 57 56 57 5A 5A 5A 33 43 5A 57 45 36 38 39 37 32 35
I (285) isotp_tester: ECU 1: vehicle identification number WVWZZZ3CZWE689725
I (295) isotp_tester: ECU 2: read the vehicle identification number
I (305) isotp_tester: ECU 2: answer of 20 bytes: 62 F1 90 57 42 41 35 41 35 43 35 35 46 44 35 32 30 33 39 35
I (315) isotp_tester: ECU 2: vehicle identification number WBA5A5C55FD520395
I (315) isotp_tester: ECU 1: start routine 0x0203
I (325) isotp_tester: ECU 1: answer pending, the ECU gets another 5000 ms
I (625) isotp_tester: ECU 1: the routine has run
I (625) isotp_tester: ECU 1: answer of 4 bytes: 71 01 02 03
I (625) isotp_tester: ECU 2: start routine 0x0203
I (625) isotp_tester: ECU 2: answer of 4 bytes: 71 01 02 03
I (635) isotp_tester: to every ECU: read the trouble codes
I (635) isotp_tester: ECU 1: answer of 10 bytes: 59 02 FF 00 00 01 01 23 45 09
I (645) isotp_tester: ECU 2: answer of 6 bytes: 59 02 FF 00 00 00
I (645) isotp_tester: 2 of 2 ECUs answered
```

The round repeats every three seconds. The vehicle identification number has 17 characters, so its answer takes three frames; the trouble codes of ECU 1 take two, while ECU 2 answers in a single frame.

The simulated ECUs are ISO-TP links of their own on the same node. Only one link of a TWAI node can receive an identifier, so one link receives the functional requests of both ECUs here and answers through the links of the ECUs. A real ECU has a listener on `0x7DF` of its own.

## Talk to Real ECUs

Turn the simulation off in `idf.py menuconfig`, under `ISO-TP Tester Example`, and connect a transceiver to the bus:

```bash
sudo ip link set can0 up type can bitrate 500000       # on a PC with a CAN adapter, to watch
candump can0
```

The node then only accepts the response identifiers of the ECUs. Without any ECU on the bus every request ends with `no answer: ESP_ERR_TIMEOUT` after P2, and the tester carries on.

## Play the ECUs on a PC

`ecu_simulator.py` uses [python-can](https://python-can.readthedocs.io/en/stable/bus.html) and [can-isotp](https://github.com/hardbyte/python-can-isotp) to answer as both ECUs. It requires a PC on the same bus as the ESP, through a USB-CAN adapter for example, and the example built without the simulation:

```bash
pip install python-can "can-isotp>=2.0"
sudo ip link set can0 up type can bitrate 500000
python3 ecu_simulator.py            # uses can0
python3 ecu_simulator.py can1       # another interface
```

Each ECU listens on its request identifier and, with a stack of its own, on the functional identifier, like a real ECU. The answer to a functional request goes out through the physical stack of the ECU, which is where the tester sends its flow control frames, however the request was addressed.

## What the ECUs Answer

| Request | ECU 1 | ECU 2 |
|---------|-------|-------|
| `3E 80` Tester Present (functional) | nothing, the response is suppressed | nothing |
| `22 F1 90` read the vehicle identification number | `62 F1 90` and 17 characters | `62 F1 90` and 17 other characters |
| `31 01 02 03` start routine `0x0203` | `7F 31 78` pending, then `71 01 02 03` after 300 ms | `71 01 02 03` |
| `19 02 09` read the trouble codes (functional) | `59 02 FF 00 00 01 01 23 45 09`: one trouble code | `59 02 FF 00 00 00`: none |
| `3E 00` Tester Present | `7E 00` | `7E 00` |
| Anything else | `7F <SID> 11` service not supported, `7F <SID> 12` or `7F <SID> 31` for an unknown identifier or sub-function | the same |

## How the Tester Works

The links are serviced in `service()`, which polls every link that receives. The send-only link needs no servicing: `esp_isotp_link_send()` queues its single frame right away.

`request_from_ecu()` sends a physical request and waits in `wait_for_answer()`, where the P2 time runs. A pending answer moves the deadline to P2\*. `request_from_every_ecu()` sends a functional request and then waits on every link of an ECU, all with the same deadline, the request plus P2.

An answer is matched to its request by the link it arrives on. `drop_unexpected_answers()` calls `esp_isotp_link_receive(link, NULL, 0, &size)` on every link before a request goes out, which drops whatever arrived unsolicited, a late answer for example.
