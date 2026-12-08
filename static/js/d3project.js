// d3project.js: the pure geometry of the D3 (SVG) view.
//
// Everything in this file is a function of its arguments: no DOM, no d3, no
// three.js, no random numbers, no time. That is what lets tests/test_d3view.mjs
// run it under `node --test` and lets the renderer (d3view.js) share exactly
// the same numbers with the three.js terrain.
//
// The projection is an oblique/isometric stack. The newest session is slot 0
// and sits nearest the viewer: largest scale, lowest on screen. Every older
// session moves one step up and to the right and is foreshortened by a fixed
// factor, matching the Z stacking the three.js view draws today.

// The isometric offset between adjacent layers, in screen pixels.
export const STEP_X = 18;
export const STEP_Y = -22;

// How much each layer behind the front is scaled down (multiplied per slot).
export const FORESHORTEN = 0.9;

// The value band of the front layer in pixels: a normalized height of 1.0 maps
// to this many screen pixels before foreshortening.
export const MAX_HEIGHT = 150;

// Trailing-average windows for the cyan (long) and yellow (short) lines.
export const TRAILING_LONG = 50;
export const TRAILING_SHORT = 25;

// The transform for one layer. `slot` counts back from the front: 0 is the
// newest (front) session, 1 the one behind it, and so on.
export function layerTransform(slot, baseX = 0, baseY = 0) {
  const scale = FORESHORTEN ** slot;
  return {
    slot,
    scale,
    x: baseX + STEP_X * slot,
    y: baseY + STEP_Y * slot,
  };
}

// The ordered transforms for a stack of `count` layers, front first.
export function stackSlots(count, baseX = 0, baseY = 0) {
  const slots = [];
  for (let slot = 0; slot < count; slot += 1) {
    slots.push(layerTransform(slot, baseX, baseY));
  }
  return slots;
}

// Project a point in a layer's own space to the screen. `x` is the horizontal
// position across the layer (0..layer width), `height` is the distance above
// the layer's baseline in pixels (positive is up). The result is in screen
// pixels.
export function projectPoint(x, height, transform) {
  return {
    x: transform.x + x * transform.scale,
    y: transform.y - height * transform.scale,
  };
}

// The normalized height of a raw value against a signal's [min, max] range,
// clamped to [0, 1]. A missing value sits at the floor, exactly like the
// three.js terrain's sampleValue() maps a non-finite value to the bottom.
export function normalizeValue(raw, { min, max }) {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  const span = max - min;
  const safeSpan = span > 0 ? span : 1;
  return Math.min(1, Math.max(0, (raw - min) / safeSpan));
}

// The pixel height for a raw value: its normalized height times the band
// height. This is the same mapping three.js uses (t * maxHeight), so a signal
// value renders at the same proportional height in both views.
export function heightForValue(raw, range, maxHeight = MAX_HEIGHT) {
  return normalizeValue(raw, range) * maxHeight;
}

// The layer label: the session start time, or "live" when there is none yet.
export function labelFor(startedAt) {
  if (!startedAt) return 'live';
  const date = new Date(startedAt);
  if (Number.isNaN(date.getTime())) return 'live';
  return date.toLocaleString();
}

// A trailing (moving) average of width `window`, over the finite values only:
// a non-finite sample is excluded rather than counted as zero, so a missing
// reading does not drag the average toward the floor.
export function movingAverage(values, window) {
  if (!(window > 0)) return values.slice();
  const out = new Array(values.length);
  let sum = 0;
  let count = 0;
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    if (typeof value === 'number' && Number.isFinite(value)) {
      sum += value;
      count += 1;
    }
    if (i >= window) {
      const dropped = values[i - window];
      if (typeof dropped === 'number' && Number.isFinite(dropped)) {
        sum -= dropped;
        count -= 1;
      }
    }
    out[i] = count > 0 ? sum / count : null;
  }
  return out;
}
