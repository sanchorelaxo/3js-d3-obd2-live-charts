// The pure math behind the D3 time-series view, tested where it is computed:
// node. d3view.js is the renderer; d3project.js is the math (value
// normalization, band layout, label formatting, color mapping) it shares with
// the tests. The
// color ramp is the same one terrain.js feeds the three.js view, and these
// tests pin that parity, so a recorded drive means the same color in both.
//
// Run: node --test tests/test_d3view.mjs   (pytest drives it too)

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { D3Visualizer } from '../static/js/d3view.js';

import {
  BACK_OPACITY,
  FRONT_OPACITY,
  axisFor,
  bandLayout,
  disambiguateLabels,
  formatHm,
  hasData,
  heightToColor,
  labelUnit,
  latestTs,
  maxFraction,
  meanColor,
  meanOf,
  normalizeValue,
  offsetLabel,
  parseTs,
  ridgeOpacity,
  sessionLabel,
  sortNewestFirst,
  startedAtKey,
  timeFraction,
  trimToWindow,
  valueAtTime,
  valueReader,
  valueSpan,
  windowStart,
  xPosition,
} from '../static/js/d3project.js';
import {
  fitDomain,
  niceDomain,
  tickStep,
} from '../static/js/domain.js';

function assertClose(actual, expected, epsilon = 1e-9) {
  assert.ok(
    Math.abs(actual - expected) < epsilon,
    `${actual} is not within ${epsilon} of ${expected}`
  );
}

describe('bandLayout (even, non-overlapping session bands)', () => {
  it('a single band fills the plot and sits on the baseline', () => {
    const bands = bandLayout(1, 600);
    assert.equal(bands.length, 1);
    assert.equal(bands[0].slot, 0);
    assertClose(bands[0].bandHeight, 600);
    assertClose(bands[0].baseline, 600);
    assertClose(bands[0].top, 0);
  });

  it('three bands split the height evenly, slot 0 at the bottom', () => {
    const bands = bandLayout(3, 300);
    assert.deepEqual(bands.map((b) => b.slot), [0, 1, 2]);
    for (const band of bands) assertClose(band.bandHeight, 100);
    assert.deepEqual(bands.map((b) => b.baseline), [300, 200, 100]);
    assert.deepEqual(bands.map((b) => b.top), [200, 100, 0]);
  });

  it('clamps a non-positive count to a single band instead of dividing by zero', () => {
    for (const count of [0, -3, null, undefined]) {
      const bands = bandLayout(count, 240);
      assert.equal(bands.length, 1);
      assertClose(bands[0].bandHeight, 240);
    }
  });
});

describe('maxFraction (the shared parity number)', () => {
  it('returns the largest normalized value across every session', () => {
    const domain = { min: 0, max: 1000 };
    assertClose(maxFraction([[0, 250], [500, 1000]], domain), 1);
    assertClose(maxFraction([[0, 250], [500, 900]], domain), 0.9);
  });

  it('returns 0 when there is nothing to measure', () => {
    assertClose(maxFraction([], { min: 0, max: 1000 }), 0);
    assertClose(maxFraction([[]], { min: 0, max: 1000 }), 0);
  });
});

describe('formatHm and sessionLabel (label formatting)', () => {
  it('formats an HH:MM in the local time zone', () => {
    assert.equal(formatHm(new Date(2026, 0, 1, 14, 32)), '14:32');
    assert.equal(formatHm(new Date(2026, 0, 1, 9, 5)), '09:05');
  });

  it('returns null for a missing or unparseable time', () => {
    assert.equal(formatHm(null), null);
    assert.equal(formatHm(undefined), null);
    assert.equal(formatHm(''), null);
    assert.equal(formatHm('not-a-date'), null);
  });

  it('labels a session as HH:MM plus count, with an optional live tag', () => {
    const at = new Date(2026, 0, 1, 14, 32);
    assert.equal(sessionLabel(at, 60), '14:32 60');
    assert.equal(sessionLabel(at, 60, true), '14:32 60 live');
    assert.equal(sessionLabel(null, 0, true), '0 live');
  });

  it('disambiguates two sessions that start in the same minute', () => {
    const a = new Date(2026, 0, 1, 14, 32);
    const b = new Date(2026, 0, 1, 14, 47);
    const suffixes = disambiguateLabels([
      { startedAt: a },
      { startedAt: b },
      { startedAt: a },
    ]);
    assert.deepEqual(suffixes, ['', '', ' #2']);
  });

  it('leaves distinct minutes alone', () => {
    const suffixes = disambiguateLabels([
      { startedAt: new Date(2026, 0, 1, 14, 32) },
      { startedAt: new Date(2026, 0, 1, 14, 33) },
    ]);
    assert.deepEqual(suffixes, ['', '']);
  });
});

describe('heightToColor and meanColor (blue-to-red parity with three.js)', () => {
  it('matches the terrain ramp at the floor, midpoint and roof', () => {
    // terrain.js: r = t, g = 0.15*(1-t) + 0.1*t, b = 1 - 0.9*t.
    const low = heightToColor(0);
    assertClose(low.r, 0);
    assertClose(low.g, 0.15);
    assertClose(low.b, 1);

    const mid = heightToColor(0.5);
    assertClose(mid.r, 0.5);
    assertClose(mid.g, 0.125);
    assertClose(mid.b, 0.55);

    const high = heightToColor(1);
    assertClose(high.r, 1);
    assertClose(high.g, 0.1);
    assertClose(high.b, 0.1);
  });

  it('clamps out-of-range input', () => {
    const low = heightToColor(-2);
    const high = heightToColor(3);
    assertClose(low.r, 0);
    assertClose(high.r, 1);
  });

  it('colors a session by its mean value normalized to the shared range', () => {
    // mean 3500 over [0, 7000] sits at t = 0.5.
    const color = meanColor([3500], { min: 0, max: 7000 });
    const mid = heightToColor(0.5);
    assertClose(color.r, mid.r);
    assertClose(color.g, mid.g);
    assertClose(color.b, mid.b);

    // a missing value does not drag the mean down
    const withGap = meanColor([3500, null], { min: 0, max: 7000 });
    assertClose(withGap.r, mid.r);
  });
});

describe('meanOf', () => {
  it('averages the finite samples and ignores gaps', () => {
    assert.equal(meanOf([1, 2, 3]), 2);
    assert.equal(meanOf([2, null, 4]), 3);
    assert.equal(meanOf([]), null);
    assert.equal(meanOf([null, undefined, NaN]), null);
  });
});

describe('sortNewestFirst and startedAtKey', () => {
  it('puts the newest session first and keeps a missing start time newest', () => {
    const older = { id: 'old', startedAt: new Date(2026, 0, 1, 10, 0) };
    const newer = { id: 'new', startedAt: new Date(2026, 0, 1, 12, 0) };
    const live = { id: 'live', startedAt: null };

    const sorted = sortNewestFirst([older, live, newer]);
    assert.deepEqual(sorted.map((s) => s.id), ['live', 'new', 'old']);
  });

  it('treats a missing start time as the newest key', () => {
    assert.equal(startedAtKey(null), Number.POSITIVE_INFINITY);
    assert.ok(startedAtKey(new Date(2026, 0, 1)) < startedAtKey(null));
  });

  it('is stable for equal keys', () => {
    const t = new Date(2026, 0, 1, 12, 0);
    const a = { id: 'a', startedAt: t };
    const b = { id: 'b', startedAt: t };
    assert.deepEqual(sortNewestFirst([a, b]).map((s) => s.id), ['a', 'b']);
  });
});

describe('fitDomain (the shared fitted domain, domain.js)', () => {
  it('pads the data span by ~4% instead of using the full sensor range', () => {
    // Two samples spanning 500 -> 2000 over a 0..7000 sensor range: only the
    // data window (plus padding) is used, not 0..7000. nice:false keeps the raw
    // padded bounds so the padding itself is what is measured here.
    const d = fitDomain([[500, 2000]], { min: 0, max: 7000 }, { nice: false });
    assertClose(d.min, 440); // 500 - 4% of 1500
    assertClose(d.max, 2060); // 2000 + 4% of 1500
  });

  it('rounds the padded window to nice 1/2/5 bounds and matching ticks', () => {
    // The default (nice) fitDomain snaps 440..2060 to 400..2200 in steps of 200.
    const d = fitDomain([[500, 2000]], { min: 0, max: 7000 });
    assertClose(d.min, 400);
    assertClose(d.max, 2200);
    assertClose(d.step, 200);
    assert.ok(d.ticks[0] === d.min && d.ticks[d.ticks.length - 1] === d.max);
    for (const tick of d.ticks) assertClose(tick % d.step, 0, 1e-6);
  });

  it('does not use nice rounding when nice:false', () => {
    const d = fitDomain([[500, 2000]], { min: 0, max: 7000 }, { nice: false });
    assert.equal(d.min, 440);
    assert.equal(d.max, 2060);
    // The raw padded bounds are not nice 1/2/5 multiples (400/2200 would be).
    assert.notEqual(d.min, 400);
    assert.notEqual(d.max, 2200);
  });

  it('opens a minimum span around a single live sample so the axis does not collapse', () => {
    // One sample at 3000: the floor is 5% of the sensor span (350), centered on
    // the lone value.
    const d = fitDomain([[3000]], { min: 0, max: 7000 }, { nice: false });
    assertClose(d.max - d.min, 350);
    assertClose((d.min + d.max) / 2, 3000);
  });

  it('clamps the fitted window to the sensor bounds', () => {
    // A value far above the sensor roof must not drag the domain past it.
    const d = fitDomain([[0, 9000]], { min: 0, max: 7000 });
    assert.ok(d.max <= 7000, 'fitted max stays at or below the sensor roof');
    assert.ok(d.min >= 0, 'fitted min stays at or above the sensor floor');
  });

  it('falls back to the sensor range when there is no data', () => {
    const d = fitDomain([], { min: 0, max: 7000 });
    assert.equal(d.min, 0);
    assert.equal(d.max, 7000);
  });

  it('ignores non-finite values when finding the span', () => {
    const d = fitDomain([[500, null, 2000, NaN]], { min: 0, max: 7000 });
    assertClose(d.min, 400);
    assertClose(d.max, 2200);
  });

  it('keeps the fitted domain well below the sensor roof for the seed data', () => {
    // The three seed sessions span ~0..2200 rpm: the fitted, nice domain must
    // end far below the 7000 sensor roof instead of showing empty range.
    const d = fitDomain([[0, 1200], [200, 2000], [100, 1800]], { min: 0, max: 7000 });
    assert.ok(d.max < 4000, `fitted top ${d.max} is far below 7000`);
    assert.ok(d.ticks[d.ticks.length - 1] < 4000);
  });

  it('is deterministic: the same sample set yields the same domain object', () => {
    const values = [[200.566, 1799.937], [200.566, 1799.937], [200.566, 1727.438]];
    const sensor = { min: 0, max: 7000 };
    assert.deepEqual(fitDomain(values, sensor), fitDomain(values, sensor));
  });

  it('flattens nested arrays to the same domain as a single flat list', () => {
    const sensor = { min: 0, max: 7000 };
    const nested = fitDomain([[500, 2000]], sensor);
    const flat = fitDomain([500, 2000], sensor);
    assert.deepEqual({ min: nested.min, max: nested.max }, { min: flat.min, max: flat.max });
  });
});

describe('tickStep and niceDomain (nice 1/2/5 ticks)', () => {
  it('snaps a span to a 1/2/5-by-power-of-ten step', () => {
    assertClose(tickStep(1700, 6), 200); // ~283/tick -> 200
    assertClose(tickStep(86.4, 6), 10); // ~14/tick -> 10
  });

  it('expands a fitted window to rounded bounds and returns nice ticks', () => {
    const n = niceDomain(96, 204, 6);
    // step 20, so the axis runs 80..220 in clean multiples of 20.
    assertClose(n.step, 20);
    assert.ok(n.min <= 96 && n.max >= 204, 'rounded bounds enclose the window');
    for (const tick of n.ticks) {
      assertClose(tick % n.step, 0, 1e-6);
    }
    assert.ok(n.ticks[0] === n.min && n.ticks[n.ticks.length - 1] === n.max);
  });
});

describe('ridgeOpacity (front-to-back depth cue)', () => {
  it('ramps from front near-opaque down to back translucent', () => {
    assertClose(FRONT_OPACITY, 0.95);
    assertClose(BACK_OPACITY, 0.55);
    assertClose(ridgeOpacity(0, 3), 0.95); // front (newest)
    assertClose(ridgeOpacity(1, 3), 0.75); // middle
    assertClose(ridgeOpacity(2, 3), 0.55); // back (oldest)
  });

  it('is non-increasing as the row moves back, and starts fully in front', () => {
    const n = 5;
    for (let i = 0; i < n - 1; i += 1) {
      assert.ok(ridgeOpacity(i, n) >= ridgeOpacity(i + 1, n));
    }
    assertClose(ridgeOpacity(0, n), FRONT_OPACITY);
    assertClose(ridgeOpacity(n - 1, n), BACK_OPACITY);
  });

  it('a single ridge stays fully in front', () => {
    assertClose(ridgeOpacity(0, 1), FRONT_OPACITY);
  });
});

// -- rolling window ----------------------------------------------------------

describe('parseTs (ISO timestamp -> epoch ms)', () => {
  it('parses an ISO string the server sent', () => {
    assert.equal(parseTs('2026-12-07T12:00:00+00:00'), Date.parse('2026-12-07T12:00:00+00:00'));
    assert.equal(parseTs('2026-12-07T12:00:00Z'), Date.parse('2026-12-07T12:00:00Z'));
  });

  it('turns anything unparseable into null rather than NaN', () => {
    assert.equal(parseTs('t1'), null);
    assert.equal(parseTs(''), null);
    assert.equal(parseTs(null), null);
    assert.equal(parseTs(undefined), null);
    assert.equal(parseTs({}), null);
  });

  it('passes a finite epoch-ms number through and rejects a non-finite one', () => {
    assert.equal(parseTs(1700000000000), 1700000000000);
    assert.equal(parseTs(Number.NaN), null);
    assert.equal(parseTs(Infinity), null);
  });
});

describe('latestTs (a session latest sample time)', () => {
  it('returns the largest finite timestamp', () => {
    assert.equal(latestTs([1000, 3000, 2000]), 3000);
  });

  it('ignores the null time slots a sensor gap leaves behind', () => {
    assert.equal(latestTs([null, 500, null, 200]), 500);
  });

  it('is null when there is no time axis at all', () => {
    assert.equal(latestTs([]), null);
    assert.equal(latestTs([null, null]), null);
    assert.equal(latestTs(undefined), null);
  });
});

describe('windowStart (left edge of the rolling window)', () => {
  it('is the latest sample minus the window, in ms', () => {
    assert.equal(windowStart(100000, 60), 40000);
    assert.equal(windowStart(100000, 0.5), 99500);
  });

  it('is null when there is no latest sample to hang the window on', () => {
    assert.equal(windowStart(null, 60), null);
  });
});

describe('trimToWindow (the trailing slice both renderers draw)', () => {
  const series = {
    ts: [0, 10000, 20000, 30000, 40000],
    values: [1, 2, 3, 4, 5],
  };

  it('keeps only the samples inside the window, pair intact', () => {
    const trimmed = trimToWindow(series, 20);

    assert.deepEqual(trimmed.ts, [20000, 30000, 40000]);
    assert.deepEqual(trimmed.values, [3, 4, 5]);
  });

  it('keeps ts and values the same length, null samples included', () => {
    const withGap = { ts: [0, 10, 20, 30], values: [null, 2, null, 4] };

    const trimmed = trimToWindow(withGap, 20);

    assert.equal(trimmed.ts.length, trimmed.values.length);
    assert.deepEqual(trimmed.values, [null, 2, null, 4]);
  });

  it('keeps duplicate timestamps together instead of splitting the pair', () => {
    const dup = { ts: [0, 50000, 50000, 100000], values: [1, 2, 3, 4] };

    const trimmed = trimToWindow(dup, 60);

    assert.deepEqual(trimmed.ts, [50000, 50000, 100000]);
    assert.deepEqual(trimmed.values, [2, 3, 4]);
  });

  it('returns the whole series when it is shorter than the window', () => {
    const trimmed = trimToWindow(series, 600);

    assert.deepEqual(trimmed.ts, series.ts);
    assert.deepEqual(trimmed.values, series.values);
  });

  it('returns the whole series for a null window (all-time mode)', () => {
    const trimmed = trimToWindow(series, null);

    assert.deepEqual(trimmed.ts, series.ts);
    assert.deepEqual(trimmed.values, series.values);
  });

  it('never reorders a non-monotonic time list, it only filters', () => {
    const jumpy = { ts: [0, 30000, 10000, 40000], values: [1, 2, 3, 4] };

    const trimmed = trimToWindow(jumpy, 20);

    assert.deepEqual(trimmed.ts, [30000, 40000]);
    assert.deepEqual(trimmed.values, [2, 4]);
  });

  it('survives an empty or missing series', () => {
    assert.deepEqual(trimToWindow({ ts: [], values: [] }, 60), { ts: [], values: [] });
    assert.deepEqual(trimToWindow(undefined, 60), { ts: [], values: [] });
  });
});

describe('axisFor (which x axis a slice is drawn on)', () => {
  it('is the index axis in all-time mode (no window)', () => {
    assert.equal(axisFor([1000, 2000, 3000], null), null);
    assert.equal(axisFor([1000, 2000, 3000], undefined), null);
  });

  it('is a time axis ending on the session own newest sample', () => {
    assert.deepEqual(axisFor([1000, 5000, 3000], 2), { start: 3000, end: 5000 });
  });

  it('has no axis to build when the slice has no timestamps', () => {
    assert.equal(axisFor([], 60), null);
    assert.equal(axisFor([null, null], 60), null);
  });
});

describe('xPosition (one sample on that axis)', () => {
  it('spreads samples evenly over the index axis, oldest first', () => {
    assert.equal(xPosition(0, 3, [1, 2, 3], null), 0);
    assert.equal(xPosition(1, 3, [1, 2, 3], null), 0.5);
    assert.equal(xPosition(2, 3, [1, 2, 3], null), 1);
  });

  it('puts the only sample of a one-sample slice at the left edge, not NaN', () => {
    assert.equal(xPosition(0, 1, [42], null), 0);
  });

  it('places a sample where its own time falls in the window', () => {
    const axis = { start: 3000, end: 5000 };

    assert.equal(xPosition(0, 3, [3000, 4000, 5000], axis), 0);
    assert.equal(xPosition(1, 3, [3000, 4000, 5000], axis), 0.5);
    assert.equal(xPosition(2, 3, [3000, 4000, 5000], axis), 1);
  });

  it('drops a sample whose timestamp is unusable instead of drawing it at 0', () => {
    const axis = { start: 0, end: 10 };

    assert.equal(xPosition(0, 2, [null, 10], axis), null);
  });
});

describe('offsetLabel (ticks of a rolling axis)', () => {
  it('counts back from the newest sample', () => {
    assert.equal(offsetLabel(0), 'now');
    assert.equal(offsetLabel(15000), '-15s');
    assert.equal(offsetLabel(60000), '-60s');
  });

  it('uses minutes once the offsets get long', () => {
    assert.equal(offsetLabel(120000), '-2m');
    assert.equal(offsetLabel(600000), '-10m');
  });
});

describe('labelUnit (one unit for the whole rolling axis)', () => {
  it('counts in minutes only when every tick lands on a whole minute', () => {
    // The ticks are the window at 100/75/50/25/0 percent, so a unit is only
    // usable if a quarter of the window is a whole number of the unit too.
    assert.equal(labelUnit(240), 'm');
    assert.equal(labelUnit(480), 'm');
    assert.equal(labelUnit(60), 's');
    assert.equal(labelUnit(120), 's');
    assert.equal(labelUnit(300), 's');
    assert.equal(labelUnit(600), 's');
    assert.equal(labelUnit(0), 's');
    assert.equal(labelUnit(undefined), 's');
  });

  it('labels every tick of one axis in that same unit', () => {
    const ticks = (seconds) =>
      [1, 0.75, 0.5, 0.25, 0].map((f) => offsetLabel(f * seconds * 1000, labelUnit(seconds)));

    // A 600s axis used to read "-10m, -450s, -5m, -150s, now".
    assert.deepEqual(ticks(600), ['-600s', '-450s', '-300s', '-150s', 'now']);
    assert.deepEqual(ticks(240), ['-4m', '-3m', '-2m', '-1m', 'now']);
    assert.deepEqual(ticks(60), ['-60s', '-45s', '-30s', '-15s', 'now']);
  });

  it('honours an explicit unit over the old per-tick guess', () => {
    assert.equal(offsetLabel(60000, 'm'), '-1m');
    assert.equal(offsetLabel(600000, 's'), '-600s');
  });
});

describe('hasData (is there anything to draw in this slice)', () => {
  it('says no to a slice with no samples at all', () => {
    assert.equal(hasData([]), false);
  });

  it('says no while every sample is a gap', () => {
    assert.equal(hasData([null, undefined, NaN]), false);
  });

  it('says yes as soon as one real sample lands', () => {
    assert.equal(hasData([1000]), true);
    assert.equal(hasData([null, 1000]), true);
  });

  it('counts zero as a reading, not as a gap', () => {
    assert.equal(hasData([0]), true);
  });

  it('treats a missing series as nothing to draw', () => {
    assert.equal(hasData(undefined), false);
  });
});

// The band-relative axis math the three.js ribbon shares with the d3 view: on a
// time axis a column stands for a moment on the band, so its x is where that
// moment falls -- and a column with no sample at that moment must be pinned to
// the edge of the data, not left hanging outside the band.
describe('timeFraction (where a moment sits in the band)', () => {
  const axis = { start: 1000, end: 4000 };

  it('maps the axis ends to the band edges', () => {
    assert.equal(timeFraction(1000, axis), 0);
    assert.equal(timeFraction(2500, axis), 0.5);
    assert.equal(timeFraction(4000, axis), 1);
  });

  it('pins a moment before the axis to the left edge', () => {
    assert.equal(timeFraction(0, axis), 0);
  });

  it('pins a moment after the axis to the right edge', () => {
    assert.equal(timeFraction(90000, axis), 1);
  });

  it('has no place without an axis, and none on a zero-width one', () => {
    assert.equal(timeFraction(500, null), 0);
    assert.equal(timeFraction(500, { start: 2000, end: 2000 }), 0);
  });
});

describe('valueAtTime (the sample a moment sits at)', () => {
  const times = [1000, 2000, 3000];
  const values = [10, 20, 30];

  it('reads the exact sample at a sample time', () => {
    assert.equal(valueAtTime(values, times, 1000), 10);
    assert.equal(valueAtTime(values, times, 2000), 20);
    assert.equal(valueAtTime(values, times, 3000), 30);
  });

  it('interpolates between the two samples a moment falls between', () => {
    assert.equal(valueAtTime(values, times, 1500), 15);
    assert.equal(valueAtTime(values, times, 2750), 27.5);
  });

  it('holds the first and last sample beyond the ends', () => {
    assert.equal(valueAtTime(values, times, 0), 10);
    assert.equal(valueAtTime(values, times, 60000), 30);
  });

  it('bridges a gap by interpolating across it', () => {
    assert.equal(valueAtTime([10, null, 30], times, 2000), 20);
    assert.equal(valueAtTime([null, 20, 30], times, 1000), 20);
  });

  it('has nothing to read from an empty or all-gap series', () => {
    assert.equal(valueAtTime([], [], 1000), null);
    assert.equal(valueAtTime([null, null], [1000, 2000], 1000), null);
    assert.equal(valueAtTime([10], [null], 1000), null);
  });
});

describe('valueReader (the same reading, resolved once per ribbon column)', () => {
  // A ribbon asks the same question for every column, and the columns ascend
  // through time. valueAtTime answers that with a full scan of the series, so a
  // slice holding a day of samples costs a scan per column -- the wrong shape
  // for a function called ~100 times a frame per ribbon. The reader resolves
  // the whole ascending pass in one walk instead. It must not change a single
  // number on screen: it has to answer exactly as valueAtTime does.
  const series = [
    { values: [10, null, 20, 30, null, 50], times: [0, 10, 10, 30, 40, 50] },
    { values: [10, 20, 30], times: [0, 10, 20] },
    { values: [42], times: [7] },
    { values: [5, 6], times: [7, 7] },
    { values: [null, null, null], times: [0, 1, 2] },
    { values: [], times: [] },
    { values: [1, 2, 3], times: [0, NaN, 20] },
    { values: [10, 20, 30, 40], times: [0, 100, 100, 100] },
  ];

  it('agrees with valueAtTime at, between and beyond every sample', () => {
    for (const { values, times } of series) {
      const read = valueReader(values, times);
      const moments = [-1000, 0, 5, 7, 10, 15, 30, 40, 45, 50, 51, 100, 1e6];
      for (const at of moments) {
        assert.deepEqual(
          read(at),
          valueAtTime(values, times, at),
          `at ${at} over ${JSON.stringify(times)}`,
        );
      }
    }
  });

  it('is reusable across moments in any order', () => {
    // The columns ascend, but a caller that jumps backwards must still get the
    // right answer: the reader rewinds rather than carrying a stale cursor.
    const { values, times } = series[0];
    const read = valueReader(values, times);
    const descending = [50, 45, 30, 15, 5, 0, -1000];
    for (const at of descending) {
      assert.deepEqual(read(at), valueAtTime(values, times, at), `descending at ${at}`);
    }
    for (const at of [0, 50, 30, 10, 51]) {
      assert.deepEqual(read(at), valueAtTime(values, times, at), `mixed at ${at}`);
    }
  });

  it('reads null where valueAtTime does', () => {
    assert.equal(valueReader([], [])(0), null);
    assert.equal(valueReader([null, null], [0, 1])(0), null);
    assert.equal(valueReader([10], [0])(NaN), null);
    assert.equal(valueReader([10], [0])(Infinity), null);
  });

  it('holds the same agreement over a day of samples and 97 columns', () => {
    // The size that made the scan hurt: every column of a MAX_WINDOW_SECONDS
    // ribbon, checked against the reference reading.
    const n = 86400;
    const times = new Array(n);
    const values = new Array(n);
    for (let i = 0; i < n; i += 1) {
      times[i] = i * 1000;
      values[i] = i % 7 === 0 ? null : 2000 + 1500 * Math.sin(i / 900);
    }
    const read = valueReader(values, times);
    const columns = 97;
    for (let c = 0; c < columns; c += 1) {
      const at = (c / (columns - 1)) * (n - 1) * 1000;
      assert.deepEqual(read(at), valueAtTime(values, times, at), `column ${c}`);
    }
  });
});

describe('D3Visualizer.update (a republished slice is rebuilt, not dropped)', () => {
  // The whole object cannot be constructed here (its constructor reaches for a
  // DOM), but the method itself is real code and can be driven with a stand-in
  // `this`. That matters because update() is the one place a slice the stack
  // limit dropped gets recreated, and the session start has to survive that
  // rebuild: the data layer hands over four arguments, and startedAtKey() sorts
  // a startless slice as the newest, so a renderer that quietly takes only
  // three gets the cap to keep the wrong sessions.
  const stubSelf = () => ({
    slices: new Map(),
    built: [],
    build(payload) {
      this.built.push(payload);
      return { rebuilt: payload.id };
    },
  });

  it('accepts the four arguments the data layer sends, start and all', () => {
    const self = stubSelf();
    const existing = { id: 'drive', startedAt: 1700000000000, values: [1], times: [500] };
    self.slices.set('drive', existing);
    self._render = () => {};

    const returned = D3Visualizer.prototype.update.call(self, 'drive', [10, 20], [1000, 2000], 1700000000000);

    assert.equal(returned, existing);
    assert.equal(self.built.length, 0, 'an existing slice is updated, not rebuilt');
    assert.deepEqual(existing.values, [10, 20]);
    assert.deepEqual(existing.times, [1000, 2000]);
  });

  it('forwards the start into build() when the slice has to be recreated', () => {
    const self = stubSelf();

    D3Visualizer.prototype.update.call(self, 'drive', [10, 20], [1000, 2000], 1700000000000);

    assert.equal(self.built.length, 1);
    assert.deepEqual(self.built[0], {
      id: 'drive',
      values: [10, 20],
      times: [1000, 2000],
      startedAt: 1700000000000,
    });
  });

  it('still rebuilds without a start when there is none to give', () => {
    const self = stubSelf();

    D3Visualizer.prototype.update.call(self, 'live', [10], [1000]);

    assert.equal(self.built.length, 1);
    assert.equal(self.built[0].startedAt, null);
    assert.equal(self.built[0].id, 'live');
  });

  it('adopts a start that arrives after the slice was built', () => {
    // The page opened mid-drive: the slice was created from a sample frame,
    // which carries no start, and the start turns up a moment later from the
    // API. d3 labels a band from slice.startedAt at render time, so the slice
    // has to take the late start -- a slice that keeps the null it was born
    // with stays labelled "live" and sorts as the newest forever.
    const self = stubSelf();
    const existing = { id: 'live', startedAt: null, values: [1], times: [500] };
    self.slices.set('live', existing);
    self._render = () => {};

    D3Visualizer.prototype.update.call(self, 'live', [10, 20], [1000, 2000], 1700000000000);

    assert.equal(existing.startedAt, 1700000000000);
    assert.equal(self.built.length, 0);
  });

  it('keeps the start it already has when a republish carries none', () => {
    const self = stubSelf();
    const existing = { id: 'drive', startedAt: 1700000000000, values: [1], times: [500] };
    self.slices.set('drive', existing);
    self._render = () => {};

    D3Visualizer.prototype.update.call(self, 'drive', [10], [1000], null);

    assert.equal(existing.startedAt, 1700000000000, 'a null start must not erase a known one');
  });
});

describe('valueSpan (the stretch of time a ribbon may cover)', () => {
  const times = [1000, 2000, 3000, 4000];

  it('runs from the first to the last moment that has a value', () => {
    assert.deepEqual(valueSpan([10, 20, 30, 40], times), { first: 1000, last: 4000 });
  });

  it('ignores a leading and trailing run of gaps', () => {
    // d3 draws no line where the values are null, so the stretch before the
    // first real sample is blank. A ribbon that ran to the band edge there
    // would be the one place the two renderers disagreed.
    assert.deepEqual(valueSpan([null, 20, 30, null], times), { first: 2000, last: 3000 });
    assert.deepEqual(valueSpan([null, null, null, 40], times), { first: 4000, last: 4000 });
  });

  it('keeps a gap in the middle of the span', () => {
    assert.deepEqual(valueSpan([10, null, 30, 40], times), { first: 1000, last: 4000 });
  });

  it('is a single moment for a single sample', () => {
    assert.deepEqual(valueSpan([10], [1000]), { first: 1000, last: 1000 });
  });

  it('has no span when there is nothing to draw or nothing to place it on', () => {
    assert.equal(valueSpan([], []), null);
    assert.equal(valueSpan([null, null], [1000, 2000]), null);
    assert.deepEqual(valueSpan([10, 20], [1000, null]), { first: 1000, last: 1000 });
    assert.equal(valueSpan([10], []), null);
    assert.equal(valueSpan(undefined, times), null);
  });
});
