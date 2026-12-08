# Implementation Plan: D3 time-series renderer (match three.js)

Spec: docs/specs/obd-dashboard.md (Intent: time-series per session)
Execution method: TBD — see "Execution method" note at the bottom (single author,
native, recommended).

## Why this plan exists

The three.js terrain is a time series: X is time (one column per sample), Y is
the signal value, one ribbon per session, newest nearest the camera. The D3 view
is NOT a time series: it is a ridgeline / kernel-density joyplot, where X is the
signal value and Y is a density estimate. The two renderers therefore draw
completely different shapes for the same data (`?render=d3` vs `?render=three`),
which the user flagged as a bug.

This plan converts D3 to the same time-series shape as three.js: value over
time, one filled band per session, newest at the front/bottom, colored by the
session mean through the shared ramp. Both renderers keep reading the shared
fitted value domain (`domain.js` fitDomain) so they stay matched.

## Non-goals (explicit)

- The rolling-window mode and HUD unification. Those are the follow-up plan
  `2026-12-08-rolling-window.md`, which depends on this one.
- The gist's draggable "focus" brush viewport.
- Restoring the old oblique fake-3D polygon stack (commit `13a6587`) — it read
  as mud and was deliberately replaced.
- Consolidating the duplicated `heightToColor` (terrain.js vs d3project.js). It
  is already pinned numerically; this plan only adds a shared value normalization.

## Design

### Time-series geometry (plain 2D, no oblique projection)

D3 renders one filled line area per session, newest at the bottom:

- X = position along the sample axis, `[0, 1]`. Each session's samples are
  stretched across the full width exactly the way three.js does (
  `sampleValue(values, column, columns)` maps a column to
  `(column/columns) * values.length`). This is what keeps the two renderers
  visually matched: a full-width ribbon in both.
- Y = the normalized signal value within that session's band. Mapping is the
  SAME clamp terrain.js uses in `_applyHeights`:
  `t = clamp((raw - min) / (max - min), 0, 1)`.

To guarantee byte-identical normalization in both renderers, the clamp becomes
a shared helper `normalizeValue(raw, { min, max })` in `d3project.js`, and
`terrain.js` is changed to call it instead of inlining `t`.

### Band layout (no overlap)

The current `ridgeLayout` is KDE-only (its `OVERLAP=0.5` makes peaks intrude
into the row above). It is replaced by `bandLayout(count, height)` that divides
the plot into `count` equal, non-overlapping bands; `slot 0` is the bottom
(newest), and `bandHeight = height / count`, `baseline(slot) = height - slot *
bandHeight`.

### Depth cue and color (unchanged in spirit)

- `ridgeOpacity(index, count)` stays: front (newest) band is near-opaque, back
  rows fade, so the stack still reads front-to-back.
- `meanColor(values, domain)` stays: band fill is the session mean through the
  shared blue-to-red ramp, identical to how three.js colors the session.

### Parity hook (debug())

Both renderers keep reporting the same five keys. The only change: `heights.
maxFraction` now means "largest normalized value across all visible samples
(= max t)" in BOTH renderers, so it finally compares like-for-like. three.js
already computes exactly this (`maxVertexHeight / maxHeight == max t`); D3 is
changed from "largest ridge peak / row height" (density) to "max t".

## Files and interfaces

### static/js/d3project.js (pure math, no DOM)

Remove (KDE-only):
- `OVERLAP`, `GRID_POINTS`
- `kernelEpanechnikov`, `kernelDensityEstimator`, `densityGrid`,
  `bandwidthFor`, `estimateDensity`, `sharedDensityPeak`, `normaliseHeight`

Replace:
- `ridgeLayout(count, height, overlap)` -> `bandLayout(count, height)` returning
  `[{ slot, baseline, bandHeight, top }]`, `slot 0` bottom/newest, no overlap.

Add:
- `normalizeValue(raw, { min, max })` -> `t` in `[0, 1]`, clamped; non-finite or
  degenerate span returns `0`. This is the single source both renderers use.
- `maxFraction(values)` -> the largest `normalizeValue` over a list of sample
  arrays (helper for both debug() methods to stay identical). Opt: fold into
  debug() directly; but a shared helper keeps them honest.

Keep (unchanged): `FRONT_OPACITY`, `BACK_OPACITY`, `ridgeOpacity`, `meanOf`,
`heightToColor`, `meanColor`, `rgbString`, `formatHm`, `sessionLabel`,
`disambiguateLabels`, `startedAtKey`, `sortNewestFirst`.

### static/js/terrain.js

Change `_applyHeights` to call `normalizeValue(raw, this._domain)` instead of the
inline `Math.min(1, Math.max(0, (raw - min) / span))`. Import `normalizeValue`
from `./d3project.js`. No other behavior change; geometry stays identical.

### static/js/d3view.js (D3Visualizer)

- Update import from `./d3project.js`: drop the KDE symbols, add `bandLayout`,
  `normalizeValue` (and keep `meanColor`, `rgbString`, `ridgeOpacity`,
  `disambiguateLabels`, `sessionLabel`, `sortNewestFirst`, `meanOf`).
- Keep `fitDomain` from `./domain.js` (unchanged).
- Keep the public surface exactly: `build`, `update`, `trim`, `setRange`,
  `invalidate`, `setLive`, `clear`, `remove`, `get layerCount`, `get nodeCount`,
  `get ridgeCount`, `debug()`. Do not rename these.
- Replace the density cache (`_density`, `estimateDensity`, `densityGrid`,
  `bandwidthFor`, `sharedDensityPeak`, `normaliseHeight`) with a per-slice point
  cache: `[{ x, y }]` where `x = i / (n - 1)` (or 0 for n<=1) and
  `y = value`, finite samples only. Cache key stays `{ for, key }` on the domain.
- `_render()`: replace `ridgeLayout` with `bandLayout(rows.length || 1, area)`;
  x becomes `d3.scaleLinear().domain([0, 1]).range([0, innerW])` (position, not
  value); the y mapping inside a band is
  `baseline - normalizeValue(d.y, domain) * bandHeight`.
- Draw order and labels: unchanged (newest first, back-to-front paint, HH:MM
  labels plus count and "live").
- `_drawAxes`: x axis now shows position (0..1) or sample-relative ticks; this
  is cosmetic and will be revisited in the rolling-window plan when x becomes a
  time axis. Keep it simple: render a minimal axis so nothing regresses; the
  exact x tick labels are not pinned by any test today.
- `debug().heights.maxFraction`: report `maxFraction(all samples)` (max t), so it
  matches three.js.
- Update the `aria-label` string from "ridgeline density plot" to a time-series
  description (e.g. "OBD sessions over time").

### tests/test_d3view.mjs (node --test)

Remove the KDE describe blocks:
- `kernelDensityEstimator (KDE)` (Epanechnikov, two-spike peak, missing samples)
- `densityGrid and bandwidth`
- `sharedDensityPeak and normaliseHeight`

Keep: `meanOf`, `heightToColor`/`meanColor`/`rgbString` parity, `ridgeOpacity`,
`formatHm`/`sessionLabel`, `disambiguateLabels`, `sortNewestFirst`/`startedAtKey`,
and the `fitDomain`/`niceDomain`/`tickStep`/`ticksBetween` blocks (domain.js).

Add:
- `bandLayout`: for N=1, returns one band `{slot:0, baseline:height, bandHeight:
  height}`; for N=3 and height=300, `bandHeight=100` and baselines 300/200/100,
  slots 0/1/2; clamp of `count <= 0` to 1.
- `normalizeValue`: midpoint of a range is 0.5; below min clamps to 0; above max
  clamps to 1; non-finite -> 0; degenerate span (min==max) -> 0.

### tests/test_static.py

Update these two tests (same RED step as the source change, never after):
- `test_the_d3_view_exports_the_same_renderer_contract`: replace the
  `"ridgeLayout" in source` assertion with `"bandLayout" in source`; keep the
  five method assertions and `"meanColor" in source`.
- `test_the_d3_view_uses_a_fitted_domain_and_a_front_to_back_depth_cue`: drop
  `"sharedDensityPeak" in source` and `"normaliseHeight" in source`; keep
  `"fitDomain"`, `"from './domain.js'"`; add `"normalizeValue" in source`.

### tests/test_ui.py

Update:
- `test_the_hud_hint_depends_on_the_renderer`: the D3 hint must stop claiming
  "signal value along the x axis" (that was the joyplot claim). Replace with a
  time-series hint, e.g. "one band per recording &middot; signal value over
  time". Update both the app.js string and this test's assertion in the same
  step.

## Tech stack / commands

- Vanilla JS, no bundler. d3 stays a vendored global (`<script>`), so this module
  never imports d3 as ESM.
- Run the pure-math suite: `node --test tests/test_d3view.mjs`.
- Run backend + static + behaviour tests:
  `env -u PYTHONPATH uv run pytest`.

## Dependency order

    1 ──► 2 ──► 3 ──► 4 ──► 5

Tasks are strictly sequential: 2 builds on the shared helper from 1, 3 builds
on the layout from 2, 4 verifies 3, 5 documents it.

## Task 1 — shared value normalization + terrain refactor (RED first)

Extract the normalize clamp both renderers use, so they can never drift.

- Add `normalizeValue(raw, { min, max })` to `d3project.js`.
- Change `terrain.js` `_applyHeights` to call it.
- RED: add the `normalizeValue` describe block to `test_d3view.mjs` (clamp,
  midpoint, non-finite, degenerate). Run `node --test` to confirm it fails before
  implementation.
- GREEN: implement.
- Assert no regression: `env -u PYTHONPATH uv run pytest` stays green (terrain
  behavior is unchanged).

## Task 2 — replace the layout/scale math (RED first)

- In `d3project.js`, remove the KDE cluster (`kernelEpanechnikov`,
  `kernelDensityEstimator`, `densityGrid`, `bandwidthFor`, `estimateDensity`,
  `sharedDensityPeak`, `normaliseHeight`, `OVERLAP`, `GRID_POINTS`); replace
  `ridgeLayout` with `bandLayout`; add `maxFraction(values)`.
- RED: rewrite `test_d3view.mjs` — delete the three KDE describe blocks, add the
  `bandLayout` describe block, keep the shared color/label/opacity/ordering tests.
  Run `node --test` to see it fail (missing exports).
- GREEN: implement, `node --test` green.

## Task 3 — rewrite the D3 render body to time-series (RED first)

- Rewrite `d3view.js` `_render`/`_drawRidge`/`_density`-replacement to draw one
  filled area per session: x = position `[0,1]`, y = `normalizeValue` in its band,
  fill `meanColor`, opacity `ridgeOpacity`, labels unchanged.
- `debug().heights.maxFraction` -> max t via `maxFraction`/shared helper.
- RED: update `test_static.py` and `test_ui.py` assertions (the D3 hint string,
  `bandLayout`, `normalizeValue`, drop density symbols) so they fail against the
  old source; update `aria-label`.
- GREEN: implement; `node --test` and `env -u PYTHONPATH uv run pytest` both
  green.

## Task 4 — visual parity check (both renderers, seeded data)

With a seeded Mongo (synthetic feed), open `?render=d3` and `?render=three` and
confirm the shapes are the same reading (value over time, one band per session,
newest at front/bottom, matching color family). Confirm `window.dashboard.debug()`
reports `heights.maxFraction` in the same range across the two renderers.

## Task 5 — docs

Update README's "renderer" section (it currently describes the d3 view as a
ridge/joyplot and the fitted X axis as the value axis). State d3 is now a
time-series view matching three.js.

## Out of scope (explicit)

- Rolling window, HUD unification, mode/window controls (next plan).
- Focus/brush viewport.
- Removing the duplicated `heightToColor`.

## Execution method

Recommendation: native, single author, on `master` (no worktree), TDD per task.
Reason: the change is one cohesive renderer rewrite whose correctness lives in
`node --test` on pure math plus source-contract assertions; a subagent split
would add handoff cost without parallelizable seams. The analogous Plan B
(rolling window) has wider surface (data layer + both renderers + HUD) and is a
better candidate for subagent-driven execution.
