// domain.js: the one value domain both renderers share.
//
// A recording's signal has a sensor range (rpm 0..7000, speed 0..200, ...),
// but the samples actually recorded almost never fill it. Height, the x axis
// and the color all want the same *fitted* domain -- the union of the visible
// sample values, padded and rounded to nice ticks -- not the sensor range.
// This module is that single source of truth, so three.js and the d3 view can
// never disagree about what the numbers mean. It is pure and dependency-free:
// no DOM, no d3, no three.js, no time source, so it runs under `node --test`.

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

// Ticks on a (possibly re-clamped) nice domain, from `min` to `max` in `step`
// multiples. Used after fitDomain clamps the nice bounds back inside the sensor
// range so the ticks always match the reported min/max.
function ticksBetween(min, max, step) {
  const ticks = [];
  if (!Number.isFinite(min) || !Number.isFinite(max) || !(step > 0)) {
    return [min];
  }
  const start = Math.round(min / step);
  const end = Math.round(max / step);
  for (let i = start; i <= end; i += 1) ticks.push(i * step);
  if (ticks.length === 0) ticks.push(min, max);
  return ticks;
}

// The shared fitted domain.
//
// `values` is the union of the visible sample values: a flat array of numbers,
// or an array of such arrays (one per session), both accepted and flattened.
// `sensor` is the signal's { min, max } range, used only as an outer clamp.
//
// Returns { min, max, step, ticks }: the data window padded by `padding`
// (~4% each side), opened to at least `minSpan` (default 5% of the sensor span)
// so a lone sample cannot collapse the axis, clamped to the sensor range, and
// -- unless `nice: false` -- rounded to nice 1/2/5 bounds. min/max/step/ticks
// are the exact numbers both renderers feed their axis, color and height maps.
export function fitDomain(values, sensor, { padding = 0.04, minSpan = 0, nice = true } = {}) {
  const sMin = Number.isFinite(sensor?.min) ? sensor.min : 0;
  const sMax = Number.isFinite(sensor?.max) ? sensor.max : 1;
  const sensorSpan = Math.max(0, sMax - sMin);

  // Flatten nested arrays and drop non-finite values.
  let lo = Infinity;
  let hi = -Infinity;
  for (const item of values || []) {
    const list = Array.isArray(item) ? item : [item];
    for (const value of list) {
      if (typeof value === 'number' && Number.isFinite(value)) {
        if (value < lo) lo = value;
        if (value > hi) hi = value;
      }
    }
  }

  // No finite data: fall back to the sensor range (nice-rounded by default).
  if (!(hi >= lo)) {
    if (nice) {
      const n = niceDomain(sMin, sMax, 6);
      return { min: n.min, max: n.max, step: n.step, ticks: n.ticks };
    }
    return { min: sMin, max: sMax, step: 1, ticks: [sMin, sMax] };
  }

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
  if (hi <= lo) return { min: sMin, max: sMax, step: 1, ticks: [sMin, sMax] };

  if (!nice) {
    const step = tickStep(hi - lo, 6);
    return { min: lo, max: hi, step, ticks: [lo, hi] };
  }

  const rounded = niceDomain(lo, hi, 6);
  // niceDomain can nudge a bound past the sensor roof/floor; pull it back so
  // the shared domain always lives inside the sensor range.
  let min = Math.max(rounded.min, sMin);
  let max = Math.min(rounded.max, sMax);
  if (max <= min) {
    min = lo;
    max = hi;
  }
  return { min, max, step: rounded.step, ticks: ticksBetween(min, max, rounded.step) };
}
