# @dshfiles/frontend-traces

A flight recorder for the DSH browser tab. Every open tab writes its slow moments to a local journal, with no DevTools
open, so a slowdown can be explained after it is over: note the time, then ask an agent (`@{dshfiles-debug}`) to look.

## What it records

| Event          | When                                                                              | What it keeps                                                                                                                                                                                                                                                                      |
| -------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `long-frame`   | An animation frame takes ≥ `longFrameMs` (100 ms)                                 | Duration, blocking time, rendering time, whether input was waiting, and up to 8 scripts of ≥ 5 ms with what started each (`FrameRequestCallback`, `MutationObserver`, a click…), its function and position, and the layout it forced (Long Animation Frames API, Chrome/Edge 123+) |
| `slow-request` | A same-origin fetch/XHR whose browser queue + server time ≥ `slowRequestMs` (1 s) | Path (no query string), queue, server and download time, status; streams are left out                                                                                                                                                                                              |
| `frame-churn`  | Once a minute, visible tab, nobody used it for 10 s: one 1 s sample               | Style/class writes per second and the elements written, `requestAnimationFrame` calls per second with sampled callers, running animations that repaint every frame                                                                                                                 |

The Host appends each batch (sent every 10 s) to `$DSH_HOME/frontend-traces/journal-YYYY-MM-DD.jsonl` (UTC day), with
the machine at that moment: load average against the core count, free memory, and the eight busiest processes by
name. At most 30 events of each kind per minute are kept; the batch counts the rest. Nothing leaves the machine; no
query string, launch token, process argument or page content is stored. A hidden tab records nothing.

Measured cost (headless Chromium, 3,000-row page, 10 s twice): main thread 2.3 ms/s without, 1.9–3.0 ms/s with the
recorders, inside the run-to-run noise. The once-a-minute sample observes mutations for one second.

## Settings

Settings → Frontend traces (row `dshfiles-frontend-traces`); every change applies live in every open tab, no reload.

| Key                              | Default         | Effect                                                                                     |
| -------------------------------- | --------------- | ------------------------------------------------------------------------------------------ |
| `enabled`                        | `true`          | Off stops every recorder in every tab, and the Host stores nothing a stale tab still sends |
| `longFrames` / `longFrameMs`     | `true` / `100`  | Long frames, and the shortest one kept (50–5000 ms)                                        |
| `slowRequests` / `slowRequestMs` | `true` / `1000` | Slow requests, and the shortest one kept (100–60000 ms)                                    |
| `frameChurn`                     | `true`          | The once-a-minute idle redraw sample                                                       |
| `retentionDays`                  | `7`             | Days of journal kept (1–90)                                                                |

Installing or removing the plugin needs a DSH restart (it has a Host half); its settings never do.

## Reading the journal

```sh
# What happened around 18:02 today (5 min before to 2 min after), mapped to plugins and source files:
node plugins/@dshfiles/frontend-traces/scripts/report.mjs --at 18:02
node plugins/@dshfiles/frontend-traces/scripts/report.mjs --from 2026-11-30T17:55:00+01:00 --to 2026-11-30T18:05:00+01:00 --json
# A DevTools Performance trace (.json or .json.gz), same attribution:
node plugins/@dshfiles/frontend-traces/scripts/devtools-trace.mjs Trace-20261130T175416.json.gz --window 2.5:14.5
```

Agents also have `frontend_traces_window` (read-only): the raw events of a window.

The scripts read the bundles and source maps the running DSH serves (through `~/.dsh/runtime/web-url`, cached under
`$TMPDIR/frontend-traces-bundles`) and map each position to `plugin source:line`. A plugin rebuilt after the
recording moves its positions: both scripts check that the recorded function names are still at their positions and
print a WARNING instead of trusting a shifted map. `--offline` skips the bundle reads.

## Limits

- Long Animation Frames name scripts of 5 ms and more; a frame of many tiny callbacks shows its total only. 60
  frames a second of 5 ms each (the 2026-11-30 idle redraw) is what `frame-churn` is for.
- A library that captured `requestAnimationFrame` before this plugin loaded (Motion does) is not counted in
  `rafCallsPerSecond`; its style writes still are.
- A full sampled profile inside the page (JS Self-Profiling) needs a `Document-Policy` header only DSH core can send.
  Record a DevTools trace for that and run `devtools-trace.mjs`.
- Safari and Firefox have no Long Animation Frames: they record slow requests and redraw loops only.
