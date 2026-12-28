# WebGS-USB — Development guide

This guide is for contributors and anyone who wants to understand how the tool speaks to the adapter. For installation, using the interface and troubleshooting, see the [README](README.md).

## Getting started

```bash
npm install
npm run dev           # dev server
npm test              # unit tests (protocol layer, no hardware needed)
npm run test:coverage # same, with per-module coverage floors
npm run typecheck     # tsc -b
npm run lint          # oxlint (correctness rules, TS/unicorn/import/vitest plugins)
npm run fmt           # oxfmt: writes formatting, import order and Tailwind class order
npm run fmt:check     # same, report only (what CI runs)
npm run build         # typecheck + production bundle in dist/
npm run preview       # serve the production bundle
npm run check         # typecheck + lint + format check + tests + build
```

`oxfmt` is the formatter and `oxlint` the linter, both in `.oxfmtrc.json` / `.oxlintrc.json`.
Formatting is not a matter of taste here: `sortTailwindcss` orders `class`/`className` (and the
`cn`/`cva` calls) against `src/index.css`, and `sortImports` orders import statements — so
`npm run fmt` rewrites both. The oxlint React plugin is deliberately off: its React Compiler rules
(such as `refs` and `set-state-in-effect`) fire on patterns this code uses on purpose (`useFrameStore`
and `useVirtualRows` read refs during render as an external store, the coachmark card derives state
in an effect), so it stays out until that refactor is on the table.

The test suite is the fastest way to check a protocol change: `src/gsusb` has no React and no DOM dependency, so framing, bit timing, cansend parsing, DBC decoding, bus-load accounting and all four exporters are exercised as plain functions. `device.test.ts` drives the whole driver against a scripted `USBDevice` stand-in, which is how the read pipeline's concurrency, out-of-order completions, split frames, stale-completion forwarding and echo confirmation across a restart are verified without an adapter.

The build is fully static. Vite uses a relative `base` (`"./"`), so `dist/` can be dropped on any static host or served from a local folder. Asset URLs are resolved against `index.html`'s own directory, which also works when the tool is published at a nested path such as `/esp-twai-components/latest/tools/web_gsusb/` on GitHub Pages.

`BASE_URL` can override the base if you deliberately need an absolute deploy path, but the docs build keeps the relative default: the CI link checker resolves built pages under `docs_build_output`, and absolute `/...` URLs would point to a non-existent path there.

CI (`.github/workflows/web_gsusb.yml`) runs typecheck → lint → format check → test → coverage. The build and the relative-base property are covered by the docs deploy workflow (`deploy_gh_pages.yml`), which builds the tool and runs its link checker over every built page under `docs_build_output` — an absolute `/assets/...` URL would fail there.

## Architecture

```
src/
├── gsusb/          # protocol layer — no React, no DOM
│   ├── protocol.ts # wire constants & struct sizes (mirrors main/gs_usb.h)
│   ├── device.ts   # WebUSB driver: control transfers, bulk I/O, bit timing,
│   │               # TIMESTAMP clock alignment, hot-unplug-safe disconnect
│   ├── framing.ts  # byte-stream reassembly across USB transfers
│   ├── bittiming.ts# kernel can_calc_bittiming() port
│   ├── busState.ts # channel bus state / error counters
│   ├── parse.ts    # canutils text <-> frame, frame description
│   ├── dbc.ts      # DBC parser + signal decoder (Intel/Motorola, VAL_, mux)
│   └── export.ts   # candump / CSV / Vector ASC / Vector BLF exporters
├── hooks/          # frame buffer (rAF batching, stats, trigger), persisted state
├── components/     # Toolbar / FilterBar / FrameTable / SendBar / DevicePanel / DbcManager
│   │               # CoachmarkTour (first-run tour; steps in lib/tour.ts),
│   │               # ThemeToggle (light/dark/system selector)
│   └── ui/         # shadcn/ui primitives (Radix + Tailwind) + coachmark.tsx
├── lib/            # filter.ts, busLoad.ts, channelConfig.ts, platform.ts,
│                   # sendHistory.ts, coachmark.ts (card placement), tour.ts,
│                   # theme.ts (light/dark resolution), utils.ts
└── App.tsx         # composition & connection state machine
```

The protocol layer is intentionally framework-free. `device.ts` owns the USB device and emits decoded frame events; React only renders them. Incoming frames are buffered and flushed once per animation frame, with a 5,000-row rolling window, so a saturated bus does not stall the UI.

Two rules keep the page's overlays out of each other's way. The guided tour's layer is `z-15`: above the capture list's sticky header (`z-10`) and below everything that pops up (`z-20` and up), so a control a tour step points at stays usable while the tour is open — a new popup goes at `z-20` or higher. And an overlay that closes on Escape calls `preventDefault()` on the key it takes: the tour closes on an Escape only when nothing else did, so one key dismisses one layer.

## Protocol handshake

Mirrors `drivers/net/can/usb/gs_usb.c`:

1. `HOST_FORMAT` — declare host byte order (`0x0000beef`).
2. `DEVICE_CONFIG` — channel count, firmware / hardware version.
3. `GET_BT_CONST` — then `GET_BT_CONST_EXT` when the FD feature bit is set, to obtain arbitration and data-phase timing limits.
4. `SET_BITTIMING` (and `SET_DATA_BITTIMING` for FD) — bit timing is computed with the kernel's algorithm.
5. `MODE START / RESET` — open or close the channel.
6. Bulk IN/OUT — `gs_host_frame` exchange; `echo_id` distinguishes TX confirmations from received frames.

Control-request names in errors are derived at runtime from the `GS_USB_BREQ` enum (`device.ts`), so a newly added bReq cannot be forgotten in a second, hand-written name table.

## Wire-format notes

These are the protocol quirks the implementation relies on. Most are pinned by unit tests.

- DLC values on the wire are DLC codes, not byte counts (codes 9–15 map to 12–64 bytes). Both the send and receive paths use `CAN_DLC_TO_LEN`.
- Devices without the FD feature bit do not implement `GET_BT_CONST_EXT`; the driver falls back to the classic-only constants.
- On bulk IN, each frame's FD flag selects its layout, even on an FD channel: Classic timestamps are at byte 20, FD timestamps at byte 76. Bulk OUT padding still follows the channel mode. Update older ESP adapters that used a fixed FD layout for all IN frames before using mixed Classic/FD captures.
- Multi-channel control requests pass the channel index in `wValue` (as the Linux driver does); `wIndex` carries the USB interface number.
- Bulk IN frames are reassembled across transfer boundaries, so a frame split between USB packets is not lost. Transfers are kept outstanding in a pipeline of eight and re-sequenced in submission order before parsing — a byte stream parsed out of order is a desynchronised byte stream, and a single chained read would leave the IN endpoint idle for the duration of any main-thread stall.
- WebUSB cannot cancel outstanding transfers, so a completion from the previous channel can land after a stop/restart. Those bytes are **forwarded** to the new session: the host serves bulk IN requests in submission order, so the reads queued before the restart are the ones that receive the new session's TX echoes — dropping them would strand every echo and block the send path after each stop/start. The wire has no session tag, so if a forwarded chunk is actually a stale tail the receiving framer resynchronises on frame-header invariants (`plausibleHeader` in `framing.ts`) instead of desynchronising for the rest of the capture. A same-generation read-error restart keeps the session and adopts its bytes normally, since the device stream was never reset.
- Bit timing is a port of the kernel's `can_calc_bittiming()`, including its per-band sample point (87.5 % up to 500 kbit/s, 80 % above, 75 % above 800 kbit/s). The quanta sent to the adapter are therefore the same ones `ip link set can0 bitrate …` would produce.
- `HOST_FORMAT` is sent with `wValue = 1` as the kernel does. candleLight ignores it; the original Geschwister Schneider USB2CAN reads it to decide the byte order.
- Error frames export in canonical candump form: `<8-digit error ID>#<data hex>`, e.g. `20000004#0000000000000000`.
- Real hardware validation requires a board flashed with `usb_twai_adapter`.

## Analysis details

- **DBC**: the parser implements the widely used `BO_` / `SG_` / `VAL_` subset. IDs in a DBC are decimal (bit 31 marks an extended ID); signal start bits follow the DBC convention — LSB for Intel (`@1`), MSB for Motorola (`@0`, sawtooth). Physical value = `raw * factor + offset`. Multiplexed signals (`mN`) are only decoded when the `M` multiplexor matches. A minimal signal line without `[min|max]` or a quoted unit is accepted.
- **Statistics**: bus load is the share of the trailing 1-second window during which the bus was busy, computed from each frame's approximate on-wire duration. The bit model is centralised in `lib/busLoad.ts` (`BIT_MODEL`) and covered by `busLoad.test.ts`: classic frames at the arbitration rate, FD frames split between the arbitration rate (header up to BRS) and the data rate (payload + CRC) — an FD frame without BRS stays at the arbitration rate throughout. Frame rate and load decay to zero when the bus goes silent. Failed TX echoes never reached the bus and are excluded; in loopback the adapter feeds each TX frame back as an RX copy, so the echo is not sampled twice. A 29-bit classic ID costs 20 more bits than an 11-bit one (SRR, IDE and the 18-bit extension), the same delta the FD header model uses. *Top IDs by traffic* tracks the first 2,048 distinct IDs and marks itself `capped` beyond that, so a fuzzed bus cannot grow the panel without bound; RX/TX/ERR totals always count every frame.
- **Trigger**: while armed, frames are buffered in a ring of `preTrigger` length and are not shown until the trigger fires; the frame that fires the trigger is included. Counters and statistics are computed from every received frame regardless.
- **Export layouts**: ASC/BLF were cross-checked against `python-can` (`can/io/asc.py`, `can/io/blf.py`). BLF is written as a single uncompressed log container (method 0), so readers do not need zlib support. Export times are relative to the first captured frame, unlike the UI's relative column, which is anchored at channel start for a fresh capture.

## Theming

Colour lives in `src/index.css` only. `:root` and `.dark` each define a full set of tokens and
`@theme inline` maps them to Tailwind's `--color-*`, so a component writes `bg-card` and gets the
right value in both themes. Two consequences for component code:

- No `dark:` variants. No component writes one — a component that needs two values per theme is
  asking for a token (`--scrim`, `--row-stripe`). `@custom-variant dark (&:is(.dark *))` stays in
  `index.css` so that if one is ever written it follows the `.dark` class rather than Tailwind's
  default `prefers-color-scheme` media query, which would ignore an explicit override.
- No fixed palette colours (`bg-white`, `text-amber-500`, `bg-black/40`). Use the semantic token
  (`bg-primary-foreground`, `text-warning`, `bg-scrim`): white on `.dark`'s near-white `--primary`
  is 1.3:1, and amber-400 on a white card is 1.7:1 — both invisible where it counts.

The theme preference is `lib/theme.ts`: `"system"` by default, resolved through
`prefers-color-scheme` and applied as a `.dark` class on `<html>`; the header's `ThemeToggle`
cycles light → dark → system, so an explicit pick can always be handed back to the OS. The inline
script in `index.html` applies the same resolution before first paint — class and `theme-color`
meta together — so neither the page nor the address bar flashes; `applyTheme` redoes it after
mount and on every later change. The script reads the preference through a key that
`vite.config.ts` injects from `lib/storageKeys.ts` — the same constant `usePersistentState` writes
under — so the bootstrap cannot drift from the hook.
