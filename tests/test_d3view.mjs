// The pure geometry of the D3 view, tested where it is actually computed: node.
//
// d3view.js is the renderer; d3project.js is the math it and the three.js
// terrain share. Keeping projection, stacking, the value scale and the label
// formatting free of the DOM is what makes these real tests instead of regex
// checks on a source file.
//
// Run: node --test tests/test_d3view.mjs   (pytest drives it too)

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  FORESHORTEN,
  MAX_HEIGHT,
  STEP_X,
  STEP_Y,
  TRAILING_LONG,
  TRAILING_SHORT,
  heightForValue,
  labelFor,
  layerTransform,
  movingAverage,
  normalizeValue,
  projectPoint,
  stackSlots,
} from '../static/js/d3project.js';

describe('layerTransform (stacking)', () => {
  it('puts the front slot at the origin with full scale', () => {
    assert.deepEqual(layerTransform(0, 10, 20), { slot: 0, scale: 1, x: 10, y: 20 });
  });

  it('foreshortens and offsets each slot further back', () => {
    const front = layerTransform(0);
    const back = layerTransform(2);
    assert.equal(back.scale, FORESHORTEN ** 2);
    assert.equal(back.x, STEP_X * 2);
    assert.equal(back.y, STEP_Y * 2);
    assert.ok(back.scale < front.scale, 'deeper slots are smaller');
  });

  it('moves older layers up and to the right (isometric)', () => {
    const second = layerTransform(1);
    assert.ok(second.x > STEP_X - 0.001, 'offset right');
    assert.ok(second.y < 0, 'offset up');
  });

  it('scales the offset with the caller base point', () => {
    const t = layerTransform(1, 100, 200);
    assert.equal(t.x, 100 + STEP_X);
    assert.equal(t.y, 200 + STEP_Y);
  });
});

describe('stackSlots', () => {
  it('yields one transform per layer, front first', () => {
    const slots = stackSlots(3);
    assert.equal(slots.length, 3);
    assert.deepEqual(slots.map((s) => s.slot), [0, 1, 2]);
  });

  it('is empty for an empty stack', () => {
    assert.deepEqual(stackSlots(0), []);
  });
});

describe('projectPoint (oblique projection)', () => {
  it('maps the layer origin to the transformed origin', () => {
    const t = layerTransform(0);
    assert.deepEqual(projectPoint(0, 0, t), { x: t.x, y: t.y });
  });

  it('maps height upward (negative screen y) with foreshortening', () => {
    const t = layerTransform(1);
    const point = projectPoint(40, MAX_HEIGHT, t);
    assert.equal(point.x, t.x + 40 * t.scale);
    assert.equal(point.y, t.y - MAX_HEIGHT * t.scale);
  });

  it('keeps the newest layer the largest and lowest on screen', () => {
    const front = layerTransform(0);
    const back = layerTransform(3);
    assert.ok(front.scale > back.scale, 'the front layer is the largest');
    assert.ok(front.y > back.y, 'the front layer sits lowest (nearest the viewer)');
  });
});

describe('normalizeValue (scale and domain)', () => {
  it('maps the range to [0, 1]', () => {
    assert.equal(normalizeValue(0, { min: 0, max: 7000 }), 0);
    assert.equal(normalizeValue(7000, { min: 0, max: 7000 }), 1);
    assert.equal(normalizeValue(3500, { min: 0, max: 7000 }), 0.5);
  });

  it('clamps out-of-range values', () => {
    assert.equal(normalizeValue(9000, { min: 0, max: 7000 }), 1);
    assert.equal(normalizeValue(-100, { min: 0, max: 7000 }), 0);
  });

  it('treats a non-finite value as the floor', () => {
    assert.equal(normalizeValue(null, { min: 0, max: 100 }), 0);
    assert.equal(normalizeValue(undefined, { min: 0, max: 100 }), 0);
    assert.equal(normalizeValue(Number.NaN, { min: 0, max: 100 }), 0);
  });

  it('does not divide by zero on a degenerate range', () => {
    assert.equal(normalizeValue(5, { min: 5, max: 5 }), 0);
  });
});

describe('heightForValue', () => {
  it('hits the full band at the range maximum', () => {
    assert.equal(heightForValue(200, { min: 0, max: 200 }), MAX_HEIGHT);
  });

  it('hits zero at the range minimum', () => {
    assert.equal(heightForValue(0, { min: 0, max: 200 }), 0);
  });

  it('scales linearly in between', () => {
    assert.equal(heightForValue(100, { min: 0, max: 200 }), MAX_HEIGHT / 2);
  });
});

describe('labelFor (label formatting)', () => {
  it('labels a session with no start time as live', () => {
    assert.equal(labelFor(null), 'live');
    assert.equal(labelFor(undefined), 'live');
    assert.equal(labelFor(''), 'live');
  });

  it('formats a real start time', () => {
    const label = labelFor('2026-12-07T12:00:00+00:00');
    assert.equal(typeof label, 'string');
    assert.notEqual(label, 'live');
  });

  it('does not crash on an unparseable time', () => {
    assert.equal(labelFor('not-a-date'), 'live');
  });
});

describe('movingAverage (trailing averages)', () => {
  it('smoothes over the trailing window', () => {
    assert.deepEqual(movingAverage([1, 3, 5], 2), [1, 2, 4]);
  });

  it('keeps the configured windows distinct', () => {
    assert.notEqual(TRAILING_LONG, TRAILING_SHORT);
    assert.equal(TRAILING_LONG, 50);
    assert.equal(TRAILING_SHORT, 25);
  });

  it('excludes a missing value rather than averaging it as zero', () => {
    assert.deepEqual(movingAverage([2, null, 4], 2), [2, 2, 4]);
  });

  it('passes a zero window through unchanged', () => {
    assert.deepEqual(movingAverage([1, 2], 0), [1, 2]);
  });
});
