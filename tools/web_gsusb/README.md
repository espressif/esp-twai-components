<div align="center">

<img src="public/favicon.svg" alt="WebGS-USB logo" width="88" />

# WebGS-USB

**A CAN bus workbench that runs entirely in your browser — no application or backend install required.**

Plug in a compatible USB-CAN adapter, pick it from the page, and start watching your CAN network — no application or backend install, no account.

Windows may require a one-time USB driver setup for the adapter.

</div>

## What it is

WebGS-USB turns a supported USB-CAN adapter into a graphical tool for working with CAN and CAN FD buses. It is the browser-based counterpart to the familiar Linux `candump` and `cansend` commands: you can watch live traffic, send frames, decode signals, filter the stream and export a capture for later analysis.

Everything happens locally in your browser. Nothing is uploaded, and there is no backend to run.

It is designed to work with the [`usb_twai_adapter`](https://github.com/espressif/esp-idf/tree/master/examples/peripherals/twai/usb_twai_adapter) example, where an ESP32-series chip acts as the adapter, as well as with candleLight-style `gs_usb` adapters.

## What you can do

- **See live traffic** in a Wireshark-style list: timestamps, direction, frame type, ID, payload and decoded signals. Click a row to expand its full details and resend it.
- **Send frames** with familiar `cansend`-style text such as `123#DEADBEEF`, including CAN FD, remote frames, repeated or cyclic sends and multi-frame sequences. The input is checked as you type so mistakes never reach the bus.
- **Decode your signals** by importing a DBC file. Message names and physical signal values appear right alongside the raw data.
- **Find the frames you care about** with filters on ID, data, direction, type and more, or arm a trigger to capture only what happens around an event.
- **Watch bus health** with live bus load, frame and error rates, and the adapter's own receive-overflow and transmit-failure reports.
- **Save your work** by exporting captures to candump, CSV, Vector ASC or Vector BLF — ready to open in other CAN tools.
- **Pick up where you left off**: channel settings, filters, your DBC and send history are remembered by the browser.

## Before you start

You need:

- **A supported adapter** — a `gs_usb`-compatible USB-CAN device. candleLight adapters (`1d50:606f` and `1209:2323`) have been tested. An ESP32 running the `usb_twai_adapter` example works too; use the VID and PID you configured in its menuconfig (the page lets you enter a custom pair).
- **A compatible browser** — Chrome, Edge, Opera or another Chromium-based browser with WebUSB, opened over `https://` or `localhost`.
- **A CAN bus to connect to**, with correct wiring and termination.

> [!NOTE]
> **The page detects your operating system** and shows only that platform's first-connect steps, both in the empty capture area and behind a **Fix steps** button next to a connection error.
>
> - **Windows** — one-time driver binding: install the **WinUSB** driver with [Zadig](https://zadig.akeo.ie/) for the adapter's VID/PID, then replug.
> - **Linux** — grant your user access to the USB device (a `uaccess` udev rule), and unload the kernel `gs_usb` driver if it claims the interface (`sudo rmmod gs_usb`).
> - **macOS** — nothing to install; the adapter is claimed by the browser directly.

## Getting started

1. Open the WebGS-USB page in a supported browser.
2. Connect your adapter, then choose it from the device picker and click **Connect**. The page reads the adapter's capabilities automatically.
3. Set the bus parameters you need — bitrate, CAN FD, and any advanced modes — then start the channel.
4. Watch frames arrive in the capture list. Use the toolbar and filter bar to look at what matters, and the composer to send your own frames.

A few tips:

- **The page walks you through it.** On a first visit a short tour points at the controls in the order a session uses them — connect, bus settings, start, filter, capture list, composer, device panel. It shows once and can be reopened from the compass button in the header. `→` / `←` step through it, `Esc` leaves.

- A single node with nothing else on the bus cannot get an ACK, so it may not receive its own frames. Enable **Presume ACK** (under Advanced) for a one-node setup — the option is only available when the adapter advertises the Espressif `PRESUME_ACK` feature; older firmware ignores it.
- If capture is incomplete, check the receive-overflow banner: the adapter is telling you its buffer filled up faster than the page could read it.
- The capture list keeps the most recent 5,000 frames. Export if you need to keep a longer record.

## Interface overview

| Area | What it does |
| --- | --- |
| **Toolbar** | Connect / disconnect the adapter, start / stop the channel, set bitrate and modes, manage DBC files |
| **Capture list** | Live frames; click a row to expand details, copy data or resend |
| **Filter bar** | Narrow the capture by text, ID, direction and more; arm a trigger |
| **Composer** | Type and send `cansend`-style frames, sequences and cyclic sends |
| **Device & bus panel** | Adapter information, error counters, bus load and traffic statistics |

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| `Space` | Freeze / resume the capture list (frames keep being recorded) |
| `Ctrl` / `Cmd` + `L` | Clear the capture list |
| `Enter` | Send the composed frame |
| `Ctrl` / `Cmd` + `Enter` | Send a multi-frame sequence |
| `Esc` | Close the open popover, the tour, or clear the quick filter |
| `→` / `←` | Next / previous step of the open tour |

## Privacy

WebGS-USB is a static web page. Captures, DBC files and settings stay in your browser; there is no account and no server involved. Anything you export is saved to your own machine.

## Contributors

Looking to build from source, run the tests, or understand the protocol and wire format? See the [Development guide](DEVELOPMENT.md).
