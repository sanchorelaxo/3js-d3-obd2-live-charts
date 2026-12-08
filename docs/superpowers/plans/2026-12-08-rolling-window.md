# Implementation Plan: Rolling-window mode + unified top-bar HUD

Spec: docs/specs/rolling-window.md (plus the approved "HUD layout" change)
Depends on: docs/superpowers/plans/2026-12-08-d3-time-series.md (must land first)
Execution method: TBD — see "Execution method" note at the bottom.

## Why this plan exists

The dashboard always shows a recording's full extent. There is no way to watch
the last N seconds of each drive with the tail pinned to "now" and the body
scrolling left as new samples land. The user wants a two-position `mode`
control (`all-time` | `rolling`) and a user-adjustable `window` size in seconds,
in BOTH renderers, keeping them matched. Simultaneously, the menu must become a
single slim horizontal bar pinned to the top in BOTH renderers (today it is a
floating panel in three.js and a top toolbar only under `body[data-render="d3"]`).

## Non-goals (explicit)

- The gist's draggable "focus" brush viewport.
- Pausing or scrubbing the window; the window always tracks "now".
- Any server-side change: REST and WS already carry UTC `ts`; only the frontend
  throws it away.

## Design (from the spec, with grounded names)

### 1. Thread time through the data layer

`DataManager` keeps a parallel time axis. A series becomes:

    { startedAt, ts: number[], values: { key: number[] } }

`ts[i]` is the epoch-ms of `values[key][i]`. `_load()` reads `point.ts`
(parsed once from the ISO string, non-finite guarded) alongside `point.value`;
the WS `sample` handler in `handleFrame()` appends `Date.parse(frame.ts)`
alongside `finiteOrNull(frame[this.signalKey])`. `ts` and `values` stay equal
length by construction; a null value still occupies its time slot.

Pure, node-testable helpers land in `d3project.js` (already the no-DOM math home
both renderers import):

- `latestTs(ts)` -> the max finite epoch-ms, or null.
- `windowStart(latestTs, seconds)` -> `latestTs - seconds * 1000`; null if
  `latestTs` is null.
- `trimToWindow({ ts, values }, seconds)` -> the trailing slice of both arrays
  where `ts[i] >= latestTs - seconds*1000`; returns the whole series when
  `seconds` is null or the series is shorter than the window. Preserves the
  pair. Tolerates duplicate/non-monotonic `ts` via `>=` comparison (a filter,
  never a reorder).

### 2. Mode and window state

A `mode` (default `all-time`) and a `windowSeconds` (default 60) live on
`DataManager`, persisted like the renderer choice under `obd.mode` /
`obd.windowSeconds`. The renderers never read state directly: the data layer
hands them already-trimmed series via a single accessor, so both renderers draw
identical data and cannot diverge.

`DataManager` gains `setMode(mode)` and `setWindow(seconds)`, both of which
re-run `_applyWindow()` (below) and republish every slice to the terrain, then
`invalidate()`.

### 3. Windowed series accessor

`DataManager.valuesFor(id)` is the single place renderers get values today
(used by `flush()`, `setSignal()`, `hydrate()`). It becomes window-aware: when
mode is `rolling`, it returns `trimToWindow(series, windowSeconds).values[signalKey]`
instead of the raw array; in `all-time` it returns the full array. Because both
`TerrainVisualizer` and `D3Visualizer` receive everything through
`build/update` with values that came out of `valuesFor`, trimming propagates to
both without touching either renderer's drawing code.

For the D3 view to keep its per-session "pinned to latest" x alignment, it
needs the time axis, not just trimmed values. Add a sibling accessor
`timesFor(id)` returning the trimmed `ts` array. `D3Visualizer.build/update`
already take `{ id, startedAt, values }`; Plan A's D3 renderer computes x from
position `i/(n-1)`. In rolling mode the D3 view uses `timesFor(id)` to drive a
real time axis (right edge = latest, left edge = now minus window); in all-time
it keeps position `[0,1]`. See Design 5.

### 4. HUD unification (the approved change)

`#hud` becomes a single slim horizontal top bar in BOTH renderers. Concretely,
in `index.html`:

- Delete the floating-panel default block for `#hud` (the `position: fixed;
  top: 16px; left: 16px; width: 268px; ...` rule) and replace it with the
  toolbar rules currently under `body[data-render="d3"] #hud`, made the default.
- Remove the `body[data-render="d3"]` wrapper around the `#hud` toolbar rules
  (the toolbar is now unconditional). Keep `body[data-render="d3"] #d3-scene {
  flex: 1 1 auto }` so the SVG fills below the bar.
- `#scene` (the canvas) fills the space below the bar in three.js mode.

Two new controls join `.controls`, read the same in both modes:

- `<select id="mode">` with `all-time` (default) and `rolling`.
- `<select id="window">` with seconds: 30, 60, 120, 300, 600; disabled (or
  hidden) in all-time.

The inline pre-paint script still tags `data-render` (that drives the scene, not
the panel); the HUD no longer changes shape between renderers.

### 5. Renderers — "scroll left" in rolling mode

- three.js: `TerrainVisualizer` keeps its fixed `SEGMENTS`; it already samples
  `values` by index over `[0, width)`. With the windowed values from
  `valuesFor`, it simply renders a shorter/narrower slice of the recording. It
  needs no code change beyond what Plan A introduced.
- d3: `D3Visualizer` draws x from `timesFor(id)` in rolling mode: a linear time
  scale from `windowStart .. latestTs` (per session, latest right-aligned) so
  every session's right edge is its own "now". As new WS samples arrive and
  `valuesFor`/`timesFor` return the advanced window, the line slides left.

The "scroll left" appearance is re-render driven, not timer driven: the data
boundary is the arriving sample `ts`; each WS frame re-trims and re-renders. The
spec allows a `Date.now()` axis drift between frames only as a cheap follow-up,
not the first cut.

## Files and interfaces

### static/js/data.js (DataManager)

- `series` shape gains `ts: number[]`; `_remember()` initializes `ts: []`.
- `_load(id, key)`: parse `point.ts` into `epochMs` alongside `point.value`;
  store `series.ts[key] = (points||[]).map(p => parseTs(p.ts))`. Keep the
  existing `values` map untouched otherwise.
- `handleFrame()` sample branch: `series.ts[this.signalKey] ||= []`, push
  `parseTs(frame.ts)`; `values.push(...)` as today.
- New pure helper (local or in d3project.js): `parseTs(iso)` -> finite
  epoch-ms or null.
- `valuesFor(id)`: window-aware (Design 3).
- `timesFor(id)`: returns the trimmed `ts` array.
- `setMode(mode)` / `setWindow(seconds)`: clamp/validate, persist under
  `obd.mode` / `obd.windowSeconds`, then republish and invalidate.
- `flush()` and `setSignal()` keep calling `valuesFor`, so windowing is
  transparent to them.

### static/js/d3project.js

Add `latestTs(ts)`, `windowStart(latestTs, seconds)`, `trimToWindow({ ts,
values }, seconds)`, and `parseTs(iso)` (or keep parseTs local to data.js — the
window math is what must be node-testable).

### static/js/d3view.js

- `build`/`update` accept an optional `times` alongside `values` (guarded, so
  the all-time path and Plan A tests keep working). Store it on the slice.
- In rolling mode, x = time scale from `timesFor`; in all-time, x = `[0,1]`
  (Plan A behavior). The renderer needs to know the mode or simply branch on
  whether `times` is present and the mode flag passed through — cleanest is a
  `setMode(mode)` / `setWindow(seconds)` mirroring the terrain surface but only
  affecting x mapping. Exact shape is an implementation detail; the parity
  contract is that `debug()` keeps its five keys.

### static/js/app.js

- Read and wire `#mode` and `#window` controls; persist under `obd.mode` /
  `obd.windowSeconds` (mirror the `obd.render` pattern with `readRenderMode`).
- The HUD hint stays renderer-specific (unchanged from Plan A).
- Pass mode/window changes to `manager.setMode` / `manager.setWindow`.

### static/index.html

- Unify `#hud` as the always-on top bar (Design 4).
- Add `<select id="mode">` and `<select id="window">` to `.controls`.

### tests

- `tests/test_data_manager.mjs`: new cases for `ts` retention on `_load`,
  `ts` append on `handleFrame` sample frames, `valuesFor`/`timesFor` window
  trimming (all-time vs rolling), `setMode`/`setWindow` persistence/clamp.
- `tests/test_d3view.mjs`: add describe blocks for `latestTs`, `windowStart`,
  `trimToWindow`, `parseTs` (equal-length invariant, `>=` duplicate tolerance,
  short-series passthrough, null-window passthrough).
- `tests/test_ui.py`: add assertions that `#mode` and `#window` controls exist
  in `index.html`, are wired in `app.js` (`setMode`, `setWindow` strings), and
  that the HUD top-bar rules are unconditional (no longer gated behind
  `body[data-render="d3"] #hud`; assert the default `#hud` rule is a bar, not
  `position: fixed`).
- `tests/test_static.py`: add a source-contract check that `data.js` reads
  `point.ts`/`frame.ts` (timestamps are no longer dropped) and that both
  renderers still report the five `debug()` keys.

## Tech stack / commands

Same as Plan A: vanilla JS, no bundler; `node --test tests/test_d3view.mjs` and
`node --test tests/test_data_manager.mjs`; backend
`env -u PYTHONPATH uv run pytest`.

## Dependency order

    1 ──► 2 ──► 3 ──► 4 ──► 5

Task 1 (time axis) is the data foundation; 2 (state + windowing) builds on it;
3 (renderer x-axis) needs 2; 4 (HUD) is independent of 1-3 and can run in
parallel; 5 (e2e) verifies all of them together.

## Task 1 — thread the time axis through the data layer (RED first)

- `data.js`: add `ts` to the series shape and populate it in `_load` and
  `handleFrame`.
- `d3project.js`: add `latestTs`, `windowStart`, `trimToWindow`, `parseTs`.
- RED: `node --test` cases for the four helpers (fail: not exported yet) and the
  `test_data_manager.mjs` ts-retention cases. Run to confirm red.
- GREEN: implement; both node suites green; `pytest` green (no regression).

## Task 2 — mode/window state + windowed accessors (RED first)

- `data.js`: `mode`, `windowSeconds`, `setMode`, `setWindow`, window-aware
  `valuesFor`, new `timesFor`, `_applyWindow()`.
- RED: `test_data_manager.mjs` cases for trimming (all-time vs rolling, per
  session latest alignment, equal-length invariant).
- GREEN: implement; suites green.

## Task 3 — rolling x-axis in D3 (RED first)

- `d3view.js`: carry `times` through build/update; in rolling mode map x to the
  per-session time window (latest right-aligned).
- Update `test_d3view.mjs` if the x mapping is exposed as pure math (otherwise
  the node suite covers only the helpers; the renderer is covered by the browser
  parity check in Task 5).
- Confirm `window.dashboard.debug()` keeps its five keys in both modes.

## Task 4 — unified top-bar HUD + controls (RED first)

- `index.html` + `app.js`: unify the top bar and wire `#mode`/`#window`.
- RED: `test_ui.py` (HUD unconditional bar, controls present, `setMode`/
  `setWindow` wired) and any `test_static.py` addition. Confirm red.
- GREEN: implement; `pytest` green.

## Task 5 — end-to-end rolling vs all-time parity

With a seeded Mongo and a live synthetic feed, in BOTH renderers:

- all-time: identical to pre-plan behavior (regression).
- rolling 60s: every session shows at most its own last 60s, right edge at its
  own latest sample; switching renderers mid-rolling shows the same samples; a
  live sample advances the window (oldest leaves, newest enters, body scrolls
  left); a larger/smaller window widens/narrows both renderers by the same
  amount.
- `window.dashboard.debug()` returns matching `domain`/`order`/`sessions`
  across the two renderers in rolling mode.

## Out of scope (explicit)

- Focus/brush viewport; pause/scrub; `Date.now()` axis drift between frames
  (possible follow-up only).

## Execution method

Recommendation: subagent-driven OR native both work here; the surface is wider
than Plan A (data layer + both renderers + HUD + two test files). But the
window-math core (Task 1-2) is a tight TDD loop best done by a single author
against `node --test`, and the HUD (Task 4) is an independent seam. A pragmatic
split is: Tasks 1-3 native by the default profile (cohesive data+renderer TDD),
Task 4 as a parallel subagent on the DOM/CSS + harness. Decision left to the
user at execution time.
