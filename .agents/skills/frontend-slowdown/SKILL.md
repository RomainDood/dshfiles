---
name: frontend-slowdown
description: Explain a past slowdown of the DSH browser tab from the frontend-traces journal (long frames, slow requests, idle redraw loops, machine load), a DevTools trace, and the Host traces, then name the plugin, file and function to fix. Use when the user reports that DSH was slow or froze at a given time, attaches a Chrome Performance trace, or asks the dshfiles-debug agent to investigate.
---

# Frontend slowdown

The user notes the time of a slowdown and asks after it is over. The browser kept a journal meanwhile
(`@dshfiles/frontend-traces`); this skill turns it into a cause: page code (which plugin, file, function), rendering,
the browser's request queue, the Host, or a saturated machine.

## 1. Read the window

Ask nothing first: the user gave a time (or "just now"). Times are Europe/Paris unless they say otherwise.

```sh
cd <dshfiles checkout>   # the one DSH runs from: `node tooling/dshx/packages/dshx/dist/cli/bin.js status` names it
node plugins/@dshfiles/frontend-traces/scripts/report.mjs --at 18:02            # 5 min before → 2 min after, today
node plugins/@dshfiles/frontend-traces/scripts/report.mjs --at 18:02 --date 2026-11-30 --before 10 --after 5
node plugins/@dshfiles/frontend-traces/scripts/report.mjs --at 18:02 --json     # every resolved event
```

`frontend_traces_window` (agent tool) gives the same raw events without source mapping. An empty window: check the
plugin is installed and enabled (`dsh --profile web --dump-config | grep frontend-traces`, Settings → Frontend
traces), that a DSH tab was visible (hidden tabs record nothing), and widen `--before/--after`.

## 2. Classify, machine first

1. **Machine.** Load ≥ 1.5 × cores, or one non-DSH process near 100 %: the browser was starved. Long frames with no
   script ≥ 5 ms in them confirm it. Name the busiest processes; do not blame a plugin for it.
2. **Page code.** Long frames whose scripts resolve to a plugin: name `plugin source:line function`, the invoker
   (`FrameRequestCallback` = an animation frame callback, `MutationObserver`, `ResizeObserver`, an event handler), and
   forced layout (a script reading layout after writing it).
3. **Rendering.** Frames whose time is rendering, not scripts: a large DOM or style recalculation.
4. **Idle redraw loop** (`frame-churn`): the restyled element and the frame requester. A repainting infinite
   animation (anything but `transform`/`opacity`) is a fix in that component (precedent: ShimmerText,
   [performance.md](../../../docs/performance.md#idle-tab-redrew-every-frame-while-an-agent-worked-2026-11-30)).
5. **Requests.** `queue > server`: too many requests in flight (six per origin). `server ≥ queue`: the Host; read
   its traces for the same window:
   `traces_search { operation: "host event-loop stall", fromMs, toMs }`, then `traces_search { minDurationMs: 250, fromMs, toMs }`
   and `traces_get` on the slowest. A stall of seconds there explains every request at that time.

Convert times with `date -j -f "%Y-%m-%d %H:%M" "2026-11-30 18:02" +%s` (×1000 for ms).

## 3. A DevTools trace

When the user attaches one (a `Trace-*.json.gz`), copy nothing into the repository and run:

```sh
node plugins/@dshfiles/frontend-traces/scripts/devtools-trace.mjs <trace> --window <from>:<to>
```

Ignore the first long task when it is flagged as the profiler starting. If it prints the WARNING that function names
moved, a plugin was rebuilt since the trace: trust owners like the shell, extensions and native work, not the
plugin lines. Say so, and offer to rebuild at the trace's commit or to wait for the next recording.

## 4. Answer

Short, in the user's language:

- **Cause** with numbers: "1.8 s in 9 frames, 1.4 s of it `@dshfiles/chat annotation-marks.tsx:81` (MutationObserver,
  forced layout 0.9 s); load 3.1 on 8 cores, so not the machine."
- **Owner and fix**: the plugin and the smallest change, per the repository's rules (owned plugin, native fork, or a
  Host gap with numbers). Offer to fix; do not change code unless asked.
- **Not verified**: what the journal cannot show (scripts under 5 ms, a library's captured `requestAnimationFrame`,
  a hidden tab).

Before planning a fix, the `live-performance-audit` skill's probes give before/after numbers.

## Traps

- Every long frame during a thread switch or a reload includes boot work; compare with a quiet minute.
- A stale tab left open on an old bundle records positions in that bundle: if the report warns about rebuilt bundles,
  ask for a reload and the next occurrence.
- Never print the launch URL or its token; the scripts never do.
