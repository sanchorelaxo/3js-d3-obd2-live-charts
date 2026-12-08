// d3project.js: the pure math behind the D3 ridgeline view.
//
// Everything here is a deterministic function of its inputs: no DOM, no d3,
// no three.js, no randomness, no time source. That is what lets
// tests/test_d3view.mjs exercise the density estimate, the row layout, the
// label formatting and the color mapping for real under `node --test` instead
// of regex-checking a source file.
//
// The ridgeline is one ridge (a kernel density estimate over that session's
// samples) per recording session, stacked with overlap so each ridge's peak
// intrudes into the row above -- the d3-graph-gallery joyplot/ridgeline look.

// How far a ridge tilts above its own band, as a fraction of the band height.
// 0.5 means a ridge's peak rises half a band into the row above it.
export const OVERLAP = 0.5;

// The density is evaluated on this fixed grid over the value domain, so every
// ridge shares one x resolution and the KDE cost is bounded per session.
export const GRID_POINTS = 80;

// The front-to-back depth cue: fill opacity is ramped from near-opaque on the
// front (newest) ridge down to translucent on the back row, so the stack reads
// front to back without inventing new colors.
export const FRONT_OPACITY = 0.95;
export const BACK_OPACITY = 0.55;

// -- kernel density estimate (the gallery's recipe) --------------------------

export function kernelEpanechnikov(k) {
  return function (v) {
    return Math.abs((v /= k)) <= 1 ? (0.75 * (1 - v * v)) / k : 0;
  };
}

export function kernelDensityEstimator(kernel, X) {
  return function (V) {
    return X.map((x) => [x, meanOf(V.map((v) => kernel(x - v)))]);
  };
}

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

// -- domain and density ------------------------------------------------------

// A fixed grid of `count` points spanning [range.min, range.max], inclusive.
// An empty array signals a degenerate range the caller should not draw.
export function densityGrid(range, count = GRID_POINTS) {
  const span = (range?.max ?? 0) - (range?.min ?? 0);
  if (!Number.isFinite(span) || span <= 0) return [];
  const n = Math.max(2, Math.floor(count));
  const out = new Array(n);
  for (let i = 0; i < n; i += 1) out[i] = range.min + (span * i) / (n - 1);
  return out;
}

// The kernel bandwidth scales with the value span so "wide" signals (rpm up to
// 7000) get proportionally wider kernels than "narrow" ones (load, 0-100).
export function bandwidthFor(range, fraction = 1 / 16) {
  const span = (range?.max ?? 0) - (range?.min ?? 0);
  return Number.isFinite(span) && span > 0 ? span * fraction : 1;
}

// A per-sample density curve [{ x, y }, ...] over `grid`. Non-finite samples
// are dropped before the estimate so a gap does not flatten the curve.
export function estimateDensity(values, grid, bandwidth) {
  if (!grid || grid.length === 0) return [];
  const finite = (values || []).filter(
    (v) => typeof v === 'number' && Number.isFinite(v)
  );
  if (finite.length === 0) return grid.map((x) => ({ x, y: 0 }));
  const density = kernelDensityEstimator(kernelEpanechnikov(bandwidth), grid)(
    finite
  );
  return density.map(([x, y]) => ({ x, y }));
}

// -- fitted x domain and nice ticks ------------------------------------------

// A data-driven x domain instead of the full sensor range: the min and max
// over every finite value in `valueLists` (one list per visible session),
// padded by `padding` of the span, with a `minSpan` floor so a single live
// sample does not collapse the axis. The result is clamped to the sensor
// bounds (an outer limit only), and an empty input falls back to that range.
export function fitDomain(valueLists, sensor, { padding = 0.04, minSpan = 0 } = {}) {
  const sMin = Number.isFinite(sensor?.min) ? sensor.min : 0;
  const sMax = Number.isFinite(sensor?.max) ? sensor.max : 1;
  const sensorSpan = Math.max(0, sMax - sMin);

  let lo = Infinity;
  let hi = -Infinity;
  for (const list of valueLists || []) {
    if (!list) continue;
    for (const value of list) {
      if (typeof value === 'number' && Number.isFinite(value)) {
        if (value < lo) lo = value;
        if (value > hi) hi = value;
      }
    }
  }
  if (!(hi >= lo)) return { min: sMin, max: sMax };

  // A single live sample must still open the axis: default to ~5% of the
  // sensor span (overridable), centered on the lone value.
  const floor = minSpan > 0 ? minSpan : sensorSpan * 0.05;
  const span = hi - lo;
  if (span === 0) {
    lo -= floor / 2;
    hi += floor / 2;
  } else {
    const pad = span * padding;
    lo -= pad;
    hi += pad;
    if (hi - lo < floor) {
      const mid = (lo + hi) / 2;
      lo = mid - floor / 2;
      hi = mid + floor / 2;
    }
  }

  lo = Math.max(lo, sMin);
  hi = Math.min(hi, sMax);
  if (hi <= lo) return { min: sMin, max: sMax };
  return { min: lo, max: hi };
}

// The smallest "nice" tick step (1, 2 or 5 times a power of ten) that still
// yields roughly `target` ticks across a span.
export function tickStep(span, target = 6) {
  if (!(span > 0)) return 1;
  const raw = span / target;
  const magnitude = Math.pow(10, Math.floor(Math.log10(raw)));
  const normalized = raw / magnitude;
  const step = normalized < 1.5 ? 1 : normalized < 3 ? 2 : normalized < 7 ? 5 : 10;
  return step * magnitude;
}

// The fitted domain expanded to rounded "nice" bounds that enclose it, plus the
// matching tick values. min/max are multiples of the step and every tick sits
// on those multiples, so the axis reads in clean 1/2/5 increments.
export function niceDomain(min, max, count = 6) {
  if (!Number.isFinite(min) || !Number.isFinite(max) || !(max > min)) {
    return { min, max, step: 1, ticks: [min] };
  }
  const step = tickStep(max - min, count);
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const start = Math.round(lo / step);
  const end = Math.round(hi / step);
  const ticks = [];
  for (let i = start; i <= end; i += 1) ticks.push(i * step);
  return { min: lo, max: hi, step, ticks };
}

// -- shared vertical scale ---------------------------------------------------

// The largest density anywhere across the visible ridges, so every ridge
// shares one y-scale (the gallery look) and the tallest ridge fills -- but
// never exceeds -- its row.
export function sharedDensityPeak(pointLists) {
  let peak = 0;
  for (const points of pointLists || []) {
    if (!points) continue;
    for (const point of points) {
      if (point && typeof point.y === 'number' && point.y > peak) peak = point.y;
    }
  }
  return peak;
}

// Map one density value to a pixel height on the shared scale: the global peak
// fills exactly `rowHeight`, and a value at or above the peak (a degenerate
// "peak taller than the row") is clamped to the row so it can never overflow.
export function normaliseHeight(y, peak, rowHeight) {
  if (!(peak > 0) || !(rowHeight > 0)) return 0;
  if (y >= peak) return rowHeight;
  return (y / peak) * rowHeight;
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

// Vertical layout of `count` rows over a `height`-pixel plot, reproducing the
// gallery's scaleBand(...).paddingInner(1) stacking with an explicit overlap:
// each row owns an equal band, and its ridge is (1 + overlap) bands tall so
// its peak rises `overlap` bands into the row above. The band height is chosen
// so the topmost ridge peak lands exactly at y = 0 -- no clipping, no wasted
// headroom -- which keeps the whole stack fitting for any N (the stack limit).
//
//   bandHeight   = height / (count + overlap)
//   ridgeHeight  = bandHeight * (1 + overlap)
//   baseline(i)  = height - i * bandHeight      // slot 0 is the bottom row
//
// `slot` 0 is the front/bottom row (newest), increasing slots go up (older).
export function ridgeLayout(count, height, overlap = OVERLAP) {
  const n = Math.max(1, Math.floor(Number(count) || 0));
  const o = Number.isFinite(overlap) ? overlap : OVERLAP;
  const bandHeight = height / (n + o);
  const ridgeHeight = bandHeight * (1 + o);
  const rows = [];
  for (let slot = 0; slot < n; slot += 1) {
    rows.push({
      slot,
      baseline: height - slot * bandHeight,
      ridgeHeight,
      bandHeight,
    });
  }
  return rows;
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

// The ridge fill color: the session's mean value, normalized to the shared
// range, through heightToColor -- the same color family the three.js terrain
// uses for that session's mean height.
export function meanColor(values, range, target) {
  const mean = meanOf(values);
  if (mean === null) return heightToColor(0, target);
  const span = (range?.max ?? 0) - (range?.min ?? 0);
  const t = span > 0 ? (mean - (range?.min ?? 0)) / span : 0;
  return heightToColor(t, target);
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
