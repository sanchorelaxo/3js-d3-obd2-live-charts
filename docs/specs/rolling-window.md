# Rolling window vs all-time

## Problem

The dashboard always shows a recording's full extent. There is no way to watch
the last N seconds of each drive with the tail pinned to "now" and the body
scrolling left as new samples land. A user mid- or post-drive wants a moving
time window, not the whole history.

## Goal

Add a two-position mode control to the HUD: `all-time` (today's behavior) and
`rolling` (a moving time window). In rolling mode the visible time range is
pinned to the latest sample of every session, and the range advances with
time, so the chart body appears to slide left as new time entries arrive.

Rules that came out of clarification:

- Both renderers get the mode, and they must keep matching. No divergence.
- "Pinned to latest" is per-session: each session shows its own tail of the
  last N seconds, aligned at its own latest sample. No shared wall-clock axis
  across sessions.
- The window size is user-adjustable from the menu, expressed in the same
  units the chart's x-axis uses (seconds).

## HUD layout (approved change)

The control bar must stay a slim horizontal bar pinned to the top in BOTH
renderers. Today `#hud` is a floating panel at top-left in three.js mode and a
full-width top toolbar only under `body[data-render="d3"]`. Unify on the top
toolbar: remove the floating-panel layout as the default so the menu no longer
changes between renderers. New `mode` and `window` controls join that one top
bar and read the same in both modes.

## Non-goals

- A linked "focus" window with a d3.brush viewport (the extra feature in the
  referenced gist). Only the moving window is in scope.
- Pausing the window or scrubbing history. The window always tracks "now".
- Changing how samples are recorded or stored. The pipeline already stamps
  UTC `ts` on every sample; this feature only stops throwing it away.

## Current state that blocks this

- The frontend throws timestamps away. `DataManager._load()` maps sample points
  to `finiteOrNull(point.value)` and drops `point.ts`; the live `/ws` `sample`
  frame is reduced to `frame[signalKey]` the same way. So `series` holds
  `{startedAt, values: {key: number[]}}` with no time axis at all.
- The REST API already returns per-sample `ts` (`GET /api/sessions/{id}/samples`
  yields `[{ts: iso, value}]` ascending), and the WS `sample` frame carries
  `ts` as an ISO string. Nothing needs to change server-side.
- The three.js terrain treats X as "one column per sample index, stretched to
  fit the whole recording" (`sampleValue(values, column, columns)` indexes into
  the array). There is no time domain in the renderer.

## Design

### 1. Thread time through the data layer

`DataManager` keeps a parallel time axis. A series becomes:

```js
{ startedAt, ts: number[], values: { key: number[] } }
```

where `ts[i]` is the epoch-ms of `values[key][i]`. `_load()` reads `point.ts`
(parsing the ISO string once, guarding non-finite) alongside `point.value`;
the WS handler appends `Date.parse(frame.ts)` alongside the signal value.
`ts` and `values` stay the same length by construction. Null/non-finite values
still become `null` so the renderers' existing `sampleValue` finite-guard keeps
working; a null value still occupies its time slot.

Pure helpers land in `d3project.js` (already the no-DOM math home shared by both
renderers) so `node --test` can exercise them:

- `latestTs(series)` -> the max finite `ts`, or null.
- `windowStart(latestTs, seconds)` -> latest - seconds*1000.
- `trimToWindow(series, seconds)` -> the slice of `ts`/`values` whose `ts`
  is `>= latest - seconds*1000`, or the whole series when `seconds` is null
  or the series is shorter than the window. Preserves the pair.

This is the one real behavior change in `data.js`, and it is additive: when the
mode is `all-time`, `windowStart` is passed `null` and nothing is trimmed.

### 2. Mode and window state

Two new HUD controls inside `.controls`, so both renderers share them:

- A `select#mode` with `all-time` (default) and `rolling`.
- An `input#window` (number, seconds, default 60, `min=5 max=86400 step=5`).
  Visible/enabled in rolling mode; hidden in all-time. The range is not
  decoration: `clampWindow` accepts only what the field can produce and falls
  back to the default otherwise. A window under 5s can hold a single sample, and
  one point is not a line, so the d3 band would go blank while three.js still
  drew a column; a window over a day squeezes every sample into the right edge
  of the axis. `tests/test_static.py` pins the two ranges together.

State lives in a small module (or on `DataManager`) as
`{ mode: 'all-time' | 'rolling', windowSeconds: number }`, persisted like the
renderer choice under `obd.mode` / `obd.windowSeconds`. The renderer asks the
data layer for windowed series rather than reaching into state, so both
renderers read the same trimmed data and cannot diverge.

### 3. Renderers

Both renderers stop assuming "X = sample index over the full array" in a rolling
window. They receive series that are already trimmed to the window, and they
place each sample by its timestamp on the window axis rather than by its index:
in rolling mode the right edge is "now", the left edge is "now minus the
window", for every session, with a session holding less than a full window
occupying only its own fraction of the band.

In all-time mode both keep the old index-based stretch, so nothing changes where
there is no window to place things on.

- d3: `D3Visualizer._refresh()` (and its empty/axis paths) uses the windowed
  series. No new scale is needed; the x-axis already spans the plotted data.
- three.js: `TerrainVisualizer` keeps its fixed `SEGMENTS`, but it places each
  column **by timestamp** on the same window axis the d3 view uses, rather than
  spreading the columns evenly across the whole width. A session that holds less
  than a full window of samples therefore occupies only its own fraction of the
  band, with its right edge at its newest sample, which is what makes the two
  renderers agree (finding: at first the ribbon covered the full width while the
  d3 line covered a fraction). `setWindow(seconds)` gives the renderer the axis
  (`null` in all-time mode, where the whole session is the axis) and
  `timeFraction(at, axis)` / `valueAtTime(values, times, at)` in `d3project.js`
  do the placement and the resampling, so `node --test` covers both. The span
  the columns spread over comes from `valueSpan(values, times)`: the first and
  last moment that actually holds a value. A leading or trailing run of gaps is
  therefore left blank, as d3 leaves it, instead of the ribbon stretching to the
  band edge and holding the nearest value flat across a stretch the other
  renderer never draws. Gaps in the middle stay inside the span, where both
  renderers bridge them.

The "scroll left" appearance falls out of re-rendering as new samples arrive:
the window advances, the oldest sample leaves the left edge, the newest enters
the right.

### 3a. One place that trims

`DataManager._publish()` hands every series to both renderers and then re-applies
the max-slices limit, because a renderer rebuilds a slice it is handed. Without
the trim after it, the next control change (mode, window or signal) would undo
the max-slices control and bring dropped sessions back. The republish also
carries each session's `startedAt`, so a redrawn slice is labelled and sorted by
its real start instead of falling back to `live`, and the start a session is
listed with is remembered when it arrives (the samples for a session load before
the session list does).

### 3b. Axis labels

The rolling ticks are the window at 100, 75, 50, 25 and 0 percent, read as
offsets from each session's own newest sample. One axis is labelled in one
unit: `labelUnit(seconds)` picks minutes only when a quarter of the window is a
whole number of minutes too, because otherwise the same line reads "-10m, -450s,
-5m, -150s, now". Seconds divide evenly at every quarter, so they are the
fallback, and a 240s or 480s window still reads in minutes. `offsetLabel`
takes the unit as an argument; with none it keeps its old per-tick guess.

### 4. How "now" advances

The live stream already delivers `ts` on every sample frame, so the window
follows real wall-clock time while recording. For the short age-out visual
between samples, the renderer can re-center its time axis on `Date.now()` on
each refresh (the gist's 200ms `setInterval`), but the data boundary (what is
trimmed) is driven by the arriving sample `ts`, not by a timer. In practice the
simplest correct version is: re-trim and re-render on each WS frame, and let a
per-render `Date.now()` drift the axis between frames only if it is cheap. The
first cut does the re-render on frames only; the axis-drift between frames is a
possible follow-up, not the core.

## Acceptance criteria

1. HUD shows a `mode` control (all-time default) and a `window` control
   (seconds, visible/enabled in rolling mode).
2. In all-time mode, both renderers behave exactly as today (regression).
3. In rolling mode (60s window, 6 sessions), every session shows at most the
   last 60s of its own samples; the right edge is that session's latest sample.
4. Both renderers show the same trimmed data: switching renderers mid-rolling
   does not change which samples are visible.
5. When a live sample arrives, the window advances; the oldest point leaves and
   the newest appears, so the body scrolls left.
6. Choosing a larger/smaller window widens/narrows what is visible in both
   renderers by the same amount.

## Risks and open items

- The `ts` parse must be cheap and correct; `Date.parse` is fine at 1 Hz even
  over a long recording (a 600s window is ~600 points).
- Duplicate `ts` (the index is deliberately non-unique) must not break the
  trim; `>=` comparison handles it, and equal-timestamp points stay together.
- Non-monotonic `ts` on a live frame is treated as a display artifact, not
  an error: the trim is a filter, never a reordering.
