// The pure math behind the D3 ridgeline view, tested where it is computed:
// node. d3view.js is the renderer; d3project.js is the math (density estimate,
// row layout, label formatting, color mapping) it shares with the tests. The
// color ramp is the same one terrain.js feeds the three.js view, and these
// tests pin that parity, so a recorded drive means the same color in both.
//
// Run: node --test tests/test_d3view.mjs   (pytest drives it too)

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  BACK_OPACITY,
  FRONT_OPACITY,
  GRID_POINTS,
  OVERLAP,
  bandwidthFor,
  densityGrid,
  disambiguateLabels,
  estimateDensity,
  formatHm,
  heightToColor,
  kernelEpanechnikov,
  meanColor,
  meanOf,
  normaliseHeight,
  normalizeValue,
  ridgeLayout,
  ridgeOpacity,
  sessionLabel,
  sharedDensityPeak,
  sortNewestFirst,
  startedAtKey,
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

describe('kernelDensityEstimator (KDE)', () => {
  it('two equal spikes produce a single peak of the right height', () => {
    // Two samples of 5: the kernel is 0.75/k at distance 0, so the shared peak
    // height is the mean of the two equal kernels, 0.75. Everywhere a full
    // bandwidth away the contribution is zero.
    const grid = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const points = estimateDensity([5, 5], grid, 1);

    const at5 = points.find((p) => p.x === 5);
    const at0 = points.find((p) => p.x === 0);
    const at10 = points.find((p) => p.x === 10);

    assert.ok(at5, 'the grid includes x = 5');
    assertClose(at5.y, 0.75);
    assertClose(at0.y, 0);
    assertClose(at10.y, 0);
  });

  it('the Epanechnikov kernel is 0.75/k at the origin and 0 beyond the band', () => {
    const kernel = kernelEpanechnikov(2);
    assertClose(kernel(0), 0.75 / 2);
    assertClose(kernel(2), 0);
    assertClose(kernel(3), 0);
  });

  it('ignores a missing sample instead of flattening the estimate as zero', () => {
    const grid = [0, 5, 10];
    const points = estimateDensity([5, null, 5], grid, 1);
    const at5 = points.find((p) => p.x === 5);
    assertClose(at5.y, 0.75);
  });
});

describe('densityGrid and bandwidth (the domain setRange drives)', () => {
  it('spans the range with the fixed grid point count and the exact endpoints', () => {
    const grid = densityGrid({ min: 0, max: 7000 });
    assert.equal(grid.length, GRID_POINTS);
    assert.equal(grid[0], 0);
    assert.equal(grid[grid.length - 1], 7000);
    for (let i = 1; i < grid.length; i += 1) {
      assert.ok(grid[i] > grid[i - 1], 'the grid is strictly increasing');
    }
  });

  it('returns an empty grid for a degenerate range', () => {
    assert.deepEqual(densityGrid({ min: 5, max: 5 }), []);
    assert.deepEqual(densityGrid({ min: 5, max: 3 }), []);
  });

  it('scales the kernel bandwidth with the value span', () => {
    const narrow = bandwidthFor({ min: 0, max: 100 });
    const wide = bandwidthFor({ min: 0, max: 7000 });
    assert.ok(wide > narrow, 'a wider domain gets a wider kernel');
    assertClose(narrow, 100 / 16);
  });
});

describe('ridgeLayout (row offsets and the overlap arithmetic)', () => {
  it('a single session fills the whole plot and starts flat at the baseline', () => {
    const rows = ridgeLayout(1, 600, OVERLAP);
    assert.equal(rows.length, 1);
    assertClose(rows[0].bandHeight, 600 / (1 + OVERLAP));
    assertClose(rows[0].ridgeHeight, rows[0].bandHeight * (1 + OVERLAP));
    assertClose(rows[0].baseline, 600);
    assertClose(rows[0].baseline - rows[0].ridgeHeight, 0);
  });

  it('three sessions stack with even spacing and no clipping at the top', () => {
    const rows = ridgeLayout(3, 600, OVERLAP);
    assert.equal(rows.length, 3);
    const band = rows[0].bandHeight;
    assertClose(band, 600 / (3 + OVERLAP));
    assertClose(rows[0].ridgeHeight, band * (1 + OVERLAP));

    assert.deepEqual(rows.map((r) => r.slot), [0, 1, 2]);
    assertClose(rows[1].baseline, rows[0].baseline - band);
    assertClose(rows[2].baseline, rows[1].baseline - band);
    // the top ridge's peak lands exactly on y = 0
    assertClose(rows[2].baseline - rows[2].ridgeHeight, 0);
    // and the bottom ridge stays inside the plot
    assertClose(rows[0].baseline, 600);
  });

  it('ten sessions still fit without clipping or scrollbars', () => {
    const rows = ridgeLayout(10, 600, OVERLAP);
    assert.equal(rows.length, 10);
    const band = rows[0].bandHeight;
    assertClose(band, 600 / (10 + OVERLAP));
    assert.ok(rows[0].ridgeHeight > band, 'a ridge tilts above its own band');
    assertClose(rows[9].baseline - rows[9].ridgeHeight, 0);
    assertClose(rows[0].baseline, 600);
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

describe('sharedDensityPeak and normaliseHeight (vertical fit)', () => {
  it('returns the single largest density across every ridge', () => {
    const peak = sharedDensityPeak([
      [{ x: 0, y: 0 }, { x: 1, y: 0.3 }],
      [{ x: 0, y: 0 }, { x: 1, y: 0.75 }, { x: 2, y: 0.1 }],
    ]);
    assertClose(peak, 0.75);
  });

  it('maps the global peak to exactly one row height', () => {
    const peak = 0.75;
    const rowHeight = 120;
    assertClose(normaliseHeight(peak, peak, rowHeight), rowHeight);
  });

  it('clamps a value taller than the row (peak over the row) to the row height', () => {
    // y > peak would overfill the row; the shared scale clamps it so the
    // tallest ridge never exceeds its row.
    assertClose(normaliseHeight(1.5, 1.0, 120), 120);
    assertClose(normaliseHeight(0.5, 1.0, 120), 60);
  });

  it('guards a zero peak and a zero row height', () => {
    assertClose(normaliseHeight(5, 0, 120), 0);
    assertClose(normaliseHeight(5, 1, 0), 0);
  });
});

describe('normalizeValue (the one clamp both renderers use)', () => {
  it('maps the midpoint of a range to 0.5', () => {
    assertClose(normalizeValue(3500, { min: 0, max: 7000 }), 0.5);
    assertClose(normalizeValue(1.5, { min: 1, max: 2 }), 0.5);
  });

  it('clamps below the min to 0 and above the max to 1', () => {
    assertClose(normalizeValue(-50, { min: 0, max: 100 }), 0);
    assertClose(normalizeValue(150, { min: 0, max: 100 }), 1);
  });

  it('returns 0 for a non-finite sample', () => {
    assertClose(normalizeValue(NaN, { min: 0, max: 100 }), 0);
    assertClose(normalizeValue(null, { min: 0, max: 100 }), 0);
    assertClose(normalizeValue(undefined, { min: 0, max: 100 }), 0);
    assertClose(normalizeValue(Infinity, { min: 0, max: 100 }), 0);
  });

  it('returns 0 for a degenerate span instead of dividing by zero', () => {
    assertClose(normalizeValue(5, { min: 5, max: 5 }), 0);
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
