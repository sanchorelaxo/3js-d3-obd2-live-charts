// d3project.js: the pure math behind the D3 time-series view.
//
// Everything here is a deterministic function of its inputs: no DOM, no d3,
// no three.js, no randomness, no time source. That is what lets
// tests/test_d3view.mjs exercise the value normalization, the band layout, the
// label formatting and the color mapping for real under `node --test` instead
// of regex-checking a source file.
//
// The view is a time series: one filled band per recording session, x is the
// position along the sample axis, y is the normalized signal value inside that
// session's band, and the bands stack newest-at-the-bottom with no overlap.
// The normalization is the same `normalizeValue` terrain.js uses for its vertex
// heights, so both renderers map one drive to the same numbers.
//
// The fitted value domain (the range shared with terrain.js for height, axis
// and color) lives in domain.js, imported directly by both renderers
// (d3view.js and terrain.js); this module keeps only the normalization, layout,
// label and color helpers, so it never carries its own domain copy.
//
// Note: a few names still carry the old "ridge" wording (ridgeOpacity, the
// .ridge-* class names). They are the same one-per-session mark and the
// published names are pinned by tests, so they stay; read "ridge" as "band".

// The front-to-back depth cue: fill opacity is ramped from near-opaque on the
// front (newest) band down to translucent on the back row, so the stack reads
// front to back without inventing new colors.
export const FRONT_OPACITY = 0.95;
export const BACK_OPACITY = 0.55;

// The mean of the finite samples, or null when there are none. Mirrors d3.mean
// (a missing/null/NaN value is excluded, not averaged in as zero).
export function meanOf(values) {
  let sum = 0;
  let count = 0;
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      sum += value;
      count += 1;
    }
  }
  return count ? sum / count : null;
}

// Whether a session's slice holds anything worth drawing yet. A recording that
// has just started, or one whose samples are all gaps, has no layer: the D3
// view draws no ridge for it, and the three.js ribbon would otherwise lie flat
// at zero across the whole band, which reads as a signal that never moves.
// Both renderers ask this one question so a new layer appears on the same
// sample in each of them.
export function hasData(values) {
  if (!Array.isArray(values)) return false;
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return true;
  }
  return false;
}

// -- shared vertical scale ---------------------------------------------------

// Map one raw sample to its position in [0, 1] inside the fitted value domain,
// clamped at both ends. This is the *single* normalization both renderers use
// (terrain.js for vertex height, d3view.js for the band height), so a drive
// produces the same normalized value -- and therefore the same color and the
// same height -- in either view. A non-finite sample or a degenerate span
// (min == max) has no meaningful position, so it returns 0 rather than NaN.
export function normalizeValue(raw, { min, max } = {}) {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  if (!Number.isFinite(min) || !Number.isFinite(max)) return 0;
  const span = max - min;
  if (!(span > 0)) return 0;
  return Math.min(1, Math.max(0, (raw - min) / span));
}


// The largest normalized value across every session's samples: the parity
// number both debug() hooks report as `heights.maxFraction`. d3view.js feeds
// the newest-first sample lists and the fitted domain; three.js reads the same
// quantity back off its vertex heights. Empty input is 0.
export function maxFraction(pointLists, domain) {
  let peak = 0;
  for (const values of pointLists || []) {
    if (!values) continue;
    for (const value of values) {
      const t = normalizeValue(value, domain);
      if (t > peak) peak = t;
    }
  }
  return peak;
}

// -- depth cue ---------------------------------------------------------------

// The front-to-back fill opacity by row index: `index` 0 is the front (newest)
// row. Interpolates FRONT_OPACITY -> BACK_OPACITY, and a single row stays fully
// in front.
export function ridgeOpacity(index, count) {
  const n = Math.max(1, Math.floor(Number(count) || 0));
  if (n <= 1) return FRONT_OPACITY;
  const i = Math.max(0, Math.min(n - 1, Math.floor(Number(index) || 0)));
  const t = i / (n - 1);
  return FRONT_OPACITY + (BACK_OPACITY - FRONT_OPACITY) * t;
}

// -- row layout --------------------------------------------------------------

// Vertical layout of `count` bands over a `height`-pixel plot. The bands
// divide the plot evenly and never overlap, so no session's curve intrudes into
// the one above it:
//
//   bandHeight  = height / count
//   baseline(i) = height - i * bandHeight      // slot 0 is the bottom band
//   top(i)      = baseline(i) - bandHeight
//
// `slot` 0 is the front/bottom band (newest session), increasing slots go up
// (older). A non-positive count is treated as 1, so the caller never divides by
// zero and the single-band case still fills the plot.
export function bandLayout(count, height) {
  const n = Math.max(1, Math.floor(Number(count) || 0));
  const bandHeight = height / n;
  const bands = [];
  for (let slot = 0; slot < n; slot += 1) {
    const baseline = height - slot * bandHeight;
    bands.push({ slot, baseline, bandHeight, top: baseline - bandHeight });
  }
  return bands;
}

// -- rolling window ----------------------------------------------------------

// A sample's timestamp as epoch-ms, or null when there is nothing usable to
// parse (a missing ts on an old frame, a hand-written test frame). The ISO
// string comes from the server; a number is already epoch-ms. Never NaN: the
// renderers compare these against the window edge, and NaN would silently drop
// every point from the chart.
export function parseTs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value === '') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

// The newest moment a session has: the max finite timestamp, or null when the
// session has no time axis at all. This is the right edge of a rolling window.
export function latestTs(ts) {
  let latest = null;
  for (const t of ts || []) {
    if (typeof t === 'number' && Number.isFinite(t) && (latest === null || t > latest)) {
      latest = t;
    }
  }
  return latest;
}

// The left edge of a rolling window: `seconds` before the newest sample, in ms.
// A session with no samples has no window, so this is null.
export function windowStart(latest, seconds) {
  if (latest === null || !Number.isFinite(latest)) return null;
  if (!Number.isFinite(seconds)) return latest;
  return latest - seconds * 1000;
}

// The trailing slice of one series that a rolling window shows: the samples at
// or after `latest - seconds*1000`. `ts` and `values` are parallel arrays and
// stay parallel -- a null value still occupies its time slot, so a sensor gap
// does not shift the rest of the line left.
//
// This is a filter, never a reorder: a duplicate or non-monotonic `ts` (the
// sample index is deliberately non-unique) keeps its input order. A null or
// non-finite window, or a series shorter than the window, returns the whole
// series unchanged.
export function trimToWindow(series, seconds) {
  const ts = series?.ts || [];
  const values = series?.values || [];
  if (!Number.isFinite(seconds)) return { ts, values };

  const start = windowStart(latestTs(ts), seconds);
  if (start === null) return { ts, values };

  const keptTs = [];
  const keptValues = [];
  for (let i = 0; i < ts.length; i += 1) {
    const t = ts[i];
    if (typeof t === 'number' && Number.isFinite(t) && t >= start) {
      keptTs.push(t);
      keptValues.push(values[i] ?? null);
    }
  }
  return { ts: keptTs, values: keptValues };
}

// The x axis one slice is drawn on. `null` means the index axis: samples are
// spread evenly over [0,1] whatever their times were, which is what all-time
// mode has always looked like. A rolling window instead gives absolute
// epoch-ms bounds, so each session's own newest sample lands on the right edge
// and the body scrolls left as new samples arrive.
export function axisFor(times, seconds) {
  if (!Number.isFinite(seconds)) return null;
  const end = latestTs(times);
  if (end === null) return null;
  return { start: windowStart(end, seconds), end };
}

// One sample's x as a fraction of the band width. On the index axis the samples
// are spread evenly; on a time axis each one sits where its own timestamp falls
// inside [start, end], so a gap in the data opens a gap in the chart. A sample
// with no usable ts has no place on a time axis and is dropped (null) rather
// than stacked at zero.
export function xPosition(index, count, times, axis) {
  if (!axis) return count <= 1 ? 0 : index / (count - 1);
  const at = times?.[index];
  if (typeof at !== 'number' || !Number.isFinite(at)) return null;
  const span = axis.end - axis.start;
  return span > 0 ? (at - axis.start) / span : 1;
}

// The inverse of xPosition: the fraction of the band width where a moment sits.
// A moment outside the axis is pinned to the nearer edge rather than dropped --
// a mesh column has to be somewhere, and pinning it is what makes a session
// younger than the window cover only its own part of the band. No axis, or a
// zero-width one, means the moment has no place on this band: 0.
export function timeFraction(at, axis) {
  if (!axis || !Number.isFinite(at)) return 0;
  const span = axis.end - axis.start;
  if (!(span > 0)) return 0;
  return Math.min(1, Math.max(0, (at - axis.start) / span));
}

// The sample a moment sits at -- what a ribbon column reads when the column
// stands for a time on the band instead of for a sample index. Linear between
// the two real samples the moment falls between, and the nearest real sample
// beyond either end. A gap is not a reading: it is skipped, so the column reads
// across it rather than dropping to the floor, which is what a mesh can show and
// what d3's broken line cannot. Null when there is no real sample at all (an
// empty series, or one that is only gaps).
export function valueAtTime(values, times, at) {
  const list = values || [];
  const stamps = times || [];
  if (!Number.isFinite(at)) return null;

  let before = -1;
  let after = -1;
  const count = Math.min(list.length, stamps.length);
  for (let i = 0; i < count; i += 1) {
    const value = list[i];
    const t = stamps[i];
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    if (typeof t !== 'number' || !Number.isFinite(t)) continue;
    if (t <= at) {
      if (before < 0 || t >= stamps[before]) before = i;
    } else if (after < 0 || t <= stamps[after]) {
      after = i;
    }
  }

  if (before < 0 && after < 0) return null;
  if (before < 0) return list[after];
  if (after < 0) return list[before];
  const span = stamps[after] - stamps[before];
  if (!(span > 0)) return list[after];
  const ratio = (at - stamps[before]) / span;
  return list[before] + ratio * (list[after] - list[before]);
}

// valueAtTime, resolved for a whole ascending pass at once. A ribbon asks the
// same question for every column -- ~97 of them, each frame a republish lands --
// and a day-long slice makes each answer a scan of tens of thousands of
// samples, which is milliseconds a column and the wrong shape for a frame. The
// reader walks the series once, carrying the bracketing pair forward, so the
// whole pass costs one scan. It answers exactly as valueAtTime does for any
// moment: samples are filtered (a gap and a missing timestamp are not
// readings), the nearest real sample beyond either end is held, and a moment
// between two samples is read linearly between them.
//
// The one assumption is that the series ascends in time, which is how samples
// are stored and appended. A caller that jumps backwards is still answered
// correctly -- the cursor rewinds and re-walks -- but a series that does not
// ascend in time is not what this is for; use valueAtTime there.
export function valueReader(values, times) {
  const list = values || [];
  const stamps = times || [];
  const count = Math.min(list.length, stamps.length);
  const ts = [];
  const vs = [];
  for (let i = 0; i < count; i += 1) {
    const value = list[i];
    const t = stamps[i];
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    if (typeof t !== 'number' || !Number.isFinite(t)) continue;
    ts.push(t);
    vs.push(value);
  }

  let cursor = 0;
  let lastAt = -Infinity;
  return (at) => {
    if (!Number.isFinite(at)) return null;
    if (at < lastAt) cursor = 0;
    lastAt = at;
    while (cursor < ts.length && ts[cursor] <= at) cursor += 1;

    const before = cursor - 1;
    let after = cursor;
    // valueAtTime keeps the LAST sample at a repeated timestamp; walk to it so
    // a doubled sample reads the same in both.
    while (after + 1 < ts.length && ts[after + 1] === ts[after]) after += 1;

    if (before < 0 && after >= ts.length) return null;
    if (before < 0) return vs[after];
    if (after >= ts.length) return vs[before];
    const span = ts[after] - ts[before];
    if (!(span > 0)) return vs[after];
    const ratio = (at - ts[before]) / span;
    return vs[before] + ratio * (vs[after] - vs[before]);
  };
}

// Which unit a rolling axis is labelled in. The ticks are the window at 100,
// 75, 50, 25 and 0 percent, so minutes are only usable when a quarter of the
// window is a whole number of minutes too; otherwise the axis would read
// "-10m, -450s, -5m, -150s, now" with two units on one line. Seconds always
// divide evenly, so they are the fallback.
export function labelUnit(seconds) {
  const total = Number(seconds);
  return Number.isFinite(total) && total > 0 && total % 240 === 0 ? 'm' : 's';
}

// The stretch of time a ribbon may cover: the first and last moment that
// actually has a value. A leading or trailing run of nulls contributes nothing,
// because d3 draws no line there -- if the band stretched to the gap edge it
// would hold the nearest value flat across a stretch the other renderer leaves
// blank, the one place a rolling window's two views would disagree. Gaps in the
// middle stay inside the span; both renderers bridge those.
export function valueSpan(values, times) {
  if (!Array.isArray(values) || !Array.isArray(times)) return null;
  const count = Math.min(values.length, times.length);
  let first = Infinity;
  let last = -Infinity;
  for (let i = 0; i < count; i += 1) {
    const at = times[i];
    const value = values[i];
    if (typeof at !== 'number' || !Number.isFinite(at)) continue;
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    if (at < first) first = at;
    if (at > last) last = at;
  }
  return first <= last ? { first, last } : null;
}

// The label under a rolling tick: how far back it sits from the newest sample.
// Short offsets read in seconds, long ones in whole minutes. The caller passes
// the unit so every tick of one axis reads alike; without one the label guesses
// per tick, which is what a one-off label wants and an axis does not.
export function offsetLabel(msBefore, unit = 'auto') {
  const ms = Number.isFinite(msBefore) ? Math.max(0, msBefore) : 0;
  if (ms === 0) return 'now';
  const seconds = Math.round(ms / 1000);
  if (unit === 'm') return `-${seconds / 60}m`;
  if (unit === 's') return `-${seconds}s`;
  if (seconds >= 120 && seconds % 60 === 0) return `-${seconds / 60}m`;
  return `-${seconds}s`;
}

// -- color (kept in sync with terrain.js) ------------------------------------

// Blue (low, t=0) to red (high, t=1). This is the same ramp terrain.js uses
// for the three.js view; keep the two copies identical so a drive maps to the
// same color family in both renderers. tests/test_d3view.mjs pins the parity.
export function heightToColor(t, target = { r: 0, g: 0, b: 0 }) {
  const clamped = Math.min(1, Math.max(0, t));
  target.r = clamped;
  target.g = 0.15 * (1 - clamped) + 0.1 * clamped;
  target.b = 1 - 0.9 * clamped;
  return target;
}

// The band fill color: the session's mean value, normalized to the shared
// range, through heightToColor -- the same color family the three.js terrain
// uses for that session's mean height.
export function meanColor(values, range, target) {
  const mean = meanOf(values);
  if (mean === null) return heightToColor(0, target);
  const span = (range?.max ?? 0) - (range?.min ?? 0);
  const t = span > 0 ? (mean - (range?.min ?? 0)) / span : 0;
  return heightToColor(t, target);
}

// The "rgb(r, g, b)" string a viewer sees for a color object whose channels are
// 0..1 floats. Both renderers format the session fill through this so the
// debug() parity hook reports byte-identical color strings.
export function rgbString(color) {
  return `rgb(${Math.round(color.r * 255)}, ${Math.round(color.g * 255)}, ${Math.round(color.b * 255)})`;
}

// -- labels ------------------------------------------------------------------

// 'HH:MM' in the local time zone, or null for a missing/unparseable start.
export function formatHm(startedAt) {
  if (startedAt == null || startedAt === '') return null;
  const date = startedAt instanceof Date ? startedAt : new Date(startedAt);
  if (Number.isNaN(date.getTime())) return null;
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

// The left-hand label for one session row: 'HH:MM <count>' plus an optional
// 'live' tag. A missing start time (a stream-discovered recording) omits HH:MM.
export function sessionLabel(startedAt, count, isLive = false) {
  const hm = formatHm(startedAt);
  const parts = [];
  if (hm) parts.push(hm);
  parts.push(String(count));
  if (isLive) parts.push('live');
  return parts.join(' ');
}

// When two or more sessions share an HH:MM, the second and later get a ' #2',
// ' #3', ... suffix so the labels stay distinguishable. Returns one suffix (or
// '') per entry, in the input order.
export function disambiguateLabels(entries) {
  const totals = new Map();
  for (const entry of entries) {
    const hm = formatHm(entry.startedAt) ?? '';
    totals.set(hm, (totals.get(hm) || 0) + 1);
  }
  const seen = new Map();
  return entries.map((entry) => {
    const hm = formatHm(entry.startedAt) ?? '';
    if ((totals.get(hm) || 0) <= 1) return '';
    const k = (seen.get(hm) || 0) + 1;
    seen.set(hm, k);
    return k > 1 ? ` #${k}` : '';
  });
}

// -- ordering ----------------------------------------------------------------

// A comparable key for a start time: newer is larger; a missing start time is
// the newest of all (it is the live/open recording).
export function startedAtKey(startedAt) {
  if (startedAt == null || startedAt === '') return Number.POSITIVE_INFINITY;
  const t =
    typeof startedAt === 'number' ? startedAt : new Date(startedAt).getTime();
  return Number.isFinite(t) ? t : Number.POSITIVE_INFINITY;
}

// Newest-first order (newest -> bottom row). Stable: equal keys keep their
// input order (the live recording built last sorts to the front of its ties).
export function sortNewestFirst(entries) {
  const indexed = entries.map((entry, i) => ({
    entry,
    i,
    key: startedAtKey(entry.startedAt),
  }));
  indexed.sort((a, b) => b.key - a.key || a.i - b.i);
  return indexed.map((x) => x.entry);
}
