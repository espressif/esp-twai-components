<div align="center">

<img src="public/favicon.svg" alt="WebGS-USB logo" width="88" />

# WebGS-USB

</div>

A browser-based host for **gs_usb** (candleLight) USB-CAN adapters. It speaks the same wire protocol as the Linux `gs_usb` kernel driver, but entirely in the browser over **WebUSB** — no driver, no install, no account. Open the page, pick a device, and you have a graphical `candump` + `cansend` for CAN and CAN FD.

This is the companion tool for the [`usb_twai_adapter`](https://cnb.cool/esp-code/esp-idf/-/blob/main/examples/peripherals/twai/usb_twai_adapter/README.md) example, where an ESP32-Series chip emulates a gs_usb adapter.

## Requirements

- A Chromium-based browser with WebUSB (Chrome, Edge, Opera), served over `https://` or `localhost`.
- A gs_usb-compatible adapter. The picker includes candleLight `1d50:606f` and `1209:2323`, which have been tested. Type any other VID/PID — the one chosen in the `usb_twai_adapter` menuconfig — into the fields next to Connect. Those two values are stored in the browser and added to the picker, so a firmware ID change does not require a new build of this page.

> The candleLight IDs are claimed by `gs_usb`. Detach that driver first (`sudo rmmod gs_usb`), or the browser cannot claim the interface. A custom pair is not claimed unless it is one of those two.
>
> On Linux, WebUSB also needs read-write access to the usbfs node. A udev rule with `TAG+="uaccess"` for the adapter's VID/PID grants it to the active local session. Without that, `USBDevice.open()` fails with `Access denied`.

## Features

- **Connect & go** — selecting a device reads its capabilities and starts the channel in one step. Arbitration / data bitrates (presets or custom), CAN FD, listen-only, loopback, presume-ack, one-shot, triple sampling and hardware timestamps. Loopback receives this node's own frames and still needs another node to ACK. Presume ACK ignores a missing ACK; a single node checks both. It is an Espressif extension (mode bit 30) implemented by `usb_twai_adapter`, not by the Linux `gs_usb` driver.
- **Wireshark-style capture list** — one row per frame, growing downwards: timestamp (relative to channel start on a fresh capture, wall clock, or device µs), interframe Δt (marked `Δt*` while a filter is active, since it then measures to the previous *visible* row), source channel on multi-channel adapters, TX/RX direction, frame type, ID, payload byte count (the wire DLC code is a hover tooltip) and hex payload. A failed host send is tinted red and shown as `TX✗`: the adapter echoed it with `GS_CAN_FLAG_TX_FAILED`, so the frame never reached the bus. Click a row to expand its fields and hex dump (the detail view also reports `TX FAILED`); each row toggles on its own, so several can stay open. The detail view also offers **Resend**, which puts that frame's cansend text back into the composer — appended as another line in sequence mode, so a captured frame can be replayed into a sequence. Error frames are decoded into readable summaries (bus-off, error passive, …). Column widths are resizable and persisted.
- **DBC signal decoding** — import a `.dbc` file to map IDs to message names and decode payloads into named signals with physical values and units. Intel and Motorola byte order, signed values, scale/offset, value tables (`VAL_`) and multiplexed signals are supported; the database is persisted in `localStorage`. Decoded values appear inline in the list, in the detail view and in CSV exports.
- **Advanced filtering** — free text (ID / data / type / DBC name / signal), ID range, ID mask + value, direction, DLC range, and exclusion (invert) filtering. The display filter re-evaluates the whole capture, and "Export · Filtered" writes only matching frames.
- **Trigger capture** — arm a match trigger (fire on the first hit) or a count trigger (fire after N hits), optionally constrained by ID, data prefix and direction. Frames are held in a pre-trigger ring and only recorded once the trigger fires — useful for intermittent faults. Statistics always reflect the full bus.
- **Bus statistics** — live bus load, frame rate, error rate, TX failure count and a Top-N list of IDs by traffic, alongside TEC/REC counters and controller state in the device panel. TX failures count host frames the adapter could not put on the bus; they still count as TX rows but are not bus errors.
- **Time synchronisation** — the device SOF µs counter is read via the `GS_USB_BREQ_TIMESTAMP` control request when the channel starts. Relative time is anchored at channel start for a fresh capture, so a frame sent long after start does not display as ~0.0; an uncleared capture keeps its original anchor, and clearing an active capture restores the channel-start anchor instead of letting the next frame define t=0. Hardware timestamps can also be aligned to host wall-clock time.
- **cansend-style composer** — `123#DEADBEEF`, `1F334455#0011`, `123##1DEADBEEF` (FD + BRS), `123#R8` (remote), with repeat count and interval. Expressions are parsed live as you type: the bar shows the decoded ID, kind and payload size — or the exact parse error — before anything can reach the bus. FD syntax is only offered when the connected adapter advertises CAN FD, and listen-only mode disables sending entirely — a monitor never transmits. Cyclic sends are **interruptible** (Stop button, also aborts the interval wait), recent frames are reusable from a dropdown with favorites, and a **multi-frame sequence** sends one expression per line in order. Sends are paced by the adapter's **echo confirmations** through a bounded in-flight window (like the Linux driver's echo contexts), so a fast burst cannot overrun the adapter's TX queue; the live counter reports sent / acked / TX✗ / no-echo, and a frame whose echo never arrives is counted, not silently believed. Each burst is tallied on its own, so the echo of a frame from an earlier, stopped burst can never be credited to the one you just sent. A missing echo can also mean the controller is still retransmitting it — an un-ACKed frame retries forever without going bus-off — so the driver then refuses further sends and offers **Restart channel** instead of refilling a TX queue that cannot drain; restarting cancels the pending transmission and clears the block. Because a lone node is the usual cause, the app warns a few seconds after start when nothing has been received and Presume ACK is off, rather than letting the first send time out.
- **Export** — candump (`.log`), CSV, Vector ASC (`.asc`) and Vector BLF (`.blf`). candump labels each frame with its source channel as `can<n>`; ASC/BLF use the 1-based source channel. Failed TX echoes never reached the bus, so candump/ASC/BLF omit them while CSV keeps them with a `Result` column (`failed` / `sent`); CSV also carries the source `Channel` like the other formats. Error frames keep the `<8-digit err ID>#<data>` encoding, and ASC/BLF are layout-compatible with `python-can` / Vector tools. Each format can export all frames or only the current filter result. The list keeps the most recent 5,000 frames; when older ones were dropped, the export menu says how many and the file is named `…-last5000.<ext>` so a partial capture cannot be mistaken for the whole session.
- **Device & bus panel** — product / serial, firmware and hardware versions, CAN clock, FD capability, TEC/REC counters, controller state (polled every second via `GET_STATE`) and the statistics above.
- **Multi-channel adapters** — when a device reports more than one channel, a channel selector appears in the toolbar. All bit-timing, mode and state control transfers use the selected channel, and RX frames are tagged with their source channel.
- **Hot-unplug** — `navigator.usb` `disconnect` events clear the connection state and show a notice immediately, instead of failing on the next send.
- **Persistence** — channel settings, filters, trigger config, column widths, recent/favorite send frames, the imported DBC and the theme are all stored in `localStorage`.
- Light/dark theme, zero backend.

## Getting started

```bash
npm install
npm run dev        # dev server
npm run build      # typecheck + production bundle in dist/
npm run preview    # serve the production bundle
```

The build is fully static. Vite uses a relative `base` (`"./"`), so `dist/` can be dropped on any static host or served from a local folder. Asset URLs are resolved against `index.html`'s own directory, which also works when the tool is published at a nested path such as `/esp-twai-components/latest/tools/web_gsusb/` on GitHub Pages.

`BASE_URL` can override the base if you deliberately need an absolute deploy path, but the docs build keeps the relative default: the CI link checker resolves built pages under `docs_build_output`, and absolute `/...` URLs would point to a non-existent path there.

## Architecture

```
src/
├── gsusb/          # protocol layer — no React, no DOM
│   ├── protocol.ts # wire constants & struct sizes (mirrors main/gs_usb.h)
│   ├── device.ts   # WebUSB driver: control transfers, bulk I/O, bit timing,
│   │               # TIMESTAMP clock alignment, hot-unplug-safe disconnect
│   ├── parse.ts     # canutils text <-> frame, frame description
│   ├── dbc.ts       # DBC parser + signal decoder (Intel/Motorola, VAL_, mux)
│   └── export.ts    # candump / CSV / Vector ASC / Vector BLF exporters
├── hooks/          # frame buffer (rAF batching, stats, trigger), persisted state
├── components/    # Toolbar / FilterBar / FrameTable / SendBar / DevicePanel / DbcManager
│   └── ui/         # shadcn/ui primitives (Radix + Tailwind)
├── lib/            # filter.ts (filter + trigger matching), utils.ts (formatting)
└── App.tsx         # composition & connection state machine
```

The protocol layer is intentionally framework-free. `device.ts` owns the USB device and emits decoded frame events; React only renders them. Incoming frames are buffered and flushed once per animation frame, with a 5,000-row rolling window, so a saturated bus does not stall the UI.

## Protocol handshake

Mirrors `drivers/net/can/usb/gs_usb.c`:

1. `HOST_FORMAT` — declare host byte order (`0x0000beef`).
2. `DEVICE_CONFIG` — channel count, firmware / hardware version.
3. `GET_BT_CONST` — then `GET_BT_CONST_EXT` when the FD feature bit is set, to obtain arbitration and data-phase timing limits.
4. `SET_BITTIMING` (and `SET_DATA_BITTIMING` for FD) — bit timing is computed with the kernel's algorithm, targeting an 87.5% sample point.
5. `MODE START / RESET` — open or close the channel.
6. Bulk IN/OUT — `gs_host_frame` exchange; `echo_id` distinguishes TX confirmations from received frames.

## Notes

- DLC values on the wire are DLC codes, not byte counts (codes 9–15 map to 12–64 bytes). Both the send and receive paths use `CAN_DLC_TO_LEN`.
- Devices without the FD feature bit do not implement `GET_BT_CONST_EXT`; the driver falls back to the classic-only constants.
- On bulk IN, each frame's FD flag selects its layout, even on an FD channel: Classic timestamps are at byte 20, FD timestamps at byte 76. Bulk OUT padding still follows the channel mode. Update older ESP adapters that used a fixed FD layout for all IN frames before using mixed Classic/FD captures.
- Multi-channel control requests pass the channel index in `wValue` (as the Linux driver does); `wIndex` carries the USB interface number.
- Bulk IN frames are reassembled across transfer boundaries with a carry-over buffer, so a frame split between USB packets is not lost.
- Error frames export in canonical candump form: `<8-digit error ID>#<data hex>`, e.g. `20000004#0000000000000000`.
- Real hardware validation requires a board flashed with `usb_twai_adapter`.

## Analysis features

- **DBC**: the parser implements the widely used `BO_` / `SG_` / `VAL_` subset. IDs in a DBC are decimal (bit 31 marks an extended ID); signal start bits follow the DBC convention — LSB for Intel (`@1`), MSB for Motorola (`@0`, sawtooth). Physical value = `raw * factor + offset`. Multiplexed signals (`mN`) are only decoded when the `M` multiplexor matches. A minimal signal line without `[min|max]` or a quoted unit is accepted.
- **Statistics**: bus load is the share of the trailing 1-second window during which the bus was busy, computed from each frame's approximate on-wire duration: classic frames at the arbitration bitrate, FD frames split between the arbitration rate (header up to BRS) and the data rate (payload + CRC) — an FD frame without BRS stays at the arbitration rate throughout. Frame rate and load decay to zero when the bus goes silent. Failed TX echoes never reached the bus and are excluded; in loopback the adapter feeds each TX frame back as an RX copy, so the echo is not sampled twice. A 29-bit classic ID costs 20 more bits than an 11-bit one (SRR, IDE and the 18-bit extension), the same delta the FD header model uses. *Top IDs by traffic* tracks the first 2,048 distinct IDs and marks itself `capped` beyond that, so a fuzzed bus cannot grow the panel without bound; RX/TX/ERR totals always count every frame.
- **Trigger**: while armed, frames are buffered in a ring of `preTrigger` length and are not shown until the trigger fires; the frame that fires the trigger is included. Counters and statistics are computed from every received frame regardless.
- **Export layouts**: ASC/BLF were cross-checked against `python-can` (`can/io/asc.py`, `can/io/blf.py`). BLF is written as a single uncompressed log container (method 0), so readers do not need zlib support. Export times are relative to the first captured frame, unlike the UI's relative column, which is anchored at channel start for a fresh capture.
