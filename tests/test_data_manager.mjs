// The browser's data layer, tested where it actually runs: node.
//
// DataManager knows about HTTP, the WebSocket frames and batching, and nothing
// about three.js or the DOM -- the terrain and the socket are both injected.
// That is what makes these real behaviour tests instead of regex checks on a
// source file.
//
// Run: node --test tests/test_data_manager.mjs   (pytest drives it too)

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  DEFAULT_MAX_STACK,
  DataManager,
  clampMaxStack,
  findSignal,
  websocketUrl,
} from '../static/js/data.js';

const SIGNALS = [
  { key: 'rpm', unit: 'RPM', min: 0, max: 7000 },
  { key: 'speed', unit: 'km/h', min: 0, max: 200 },
  { key: 'load', unit: '%', min: 0, max: 100 },
];

const SESSIONS = [
  { id: 'new', started_at: '2026-12-07T12:00:00+00:00', ended_at: null },
  { id: 'old', started_at: '2026-12-06T12:00:00+00:00', ended_at: '2026-12-06T12:10:00+00:00' },
];

const SERIES = {
  'new:rpm': [{ ts: '2026-12-07T12:00:01+00:00', value: 800 }],
  'old:rpm': [
    { ts: '2026-12-06T12:00:01+00:00', value: 1200 },
    { ts: '2026-12-06T12:00:02+00:00', value: 1500 },
  ],
  'new:speed': [{ ts: '2026-12-07T12:00:01+00:00', value: 20 }],
  'old:speed': [{ ts: '2026-12-06T12:00:01+00:00', value: 60 }],
};

function fakeTerrain() {
  return {
    built: [],
    updates: [],
    removed: [],
    trims: [],
    ranges: [],
    invalidations: 0,
    build(options) {
      this.built.push(options);
      return options;
    },
    update(id, values) {
      this.updates.push({ id, values: [...values] });
    },
    remove(id) {
      this.removed.push(id);
    },
    trim(max) {
      this.trims.push(max);
      return 0;
    },
    setRange(range) {
      this.ranges.push(range);
    },
    invalidate() {
      this.invalidations += 1;
    },
  };
}

function fakeApi({ sessions = SESSIONS, series = SERIES, active = { recording: false, id: null }, post = null } = {}) {
  const calls = [];
  return {
    calls,
    async getJSON(url) {
      calls.push(url);
      if (url === '/api/sessions/active') {
        return active;
      }
      if (url.startsWith('/api/sessions?') || url === '/api/sessions') {
        return sessions;
      }
      const match = /^\/api\/sessions\/([^/]+)\/samples\?signal=([^&]+)$/.exec(url);
      if (match) {
        const key = `${decodeURIComponent(match[1])}:${decodeURIComponent(match[2])}`;
        return series[key] ?? [];
      }
      throw new Error(`unexpected GET ${url}`);
    },
    async post(url) {
      calls.push(`POST ${url}`);
      if (post) return post(url);
      return { id: 'live', started_at: '2026-12-07T13:00:00+00:00' };
    },
  };
}

function makeManager(overrides = {}) {
  const terrain = overrides.terrain ?? fakeTerrain();
  const scheduled = [];
  const statuses = [];
  const manager = new DataManager({
    terrain,
    signals: SIGNALS,
    api: overrides.api ?? fakeApi(),
    socketFactory: () => ({ readyState: 1, close() { this.closed = true; } }),
    onStatus: (state) => statuses.push(state),
    schedule: (fn) => scheduled.push(fn),
    ...overrides.options,
  });
  return { manager, terrain, scheduled, statuses };
}

describe('clampMaxStack', () => {
  it('keeps a plain positive integer', () => {
    assert.equal(clampMaxStack(7), 7);
    assert.equal(clampMaxStack('4'), 4);
  });

  it('floors a fractional value rather than trusting it', () => {
    assert.equal(clampMaxStack('2.9'), 2);
  });

  it('falls back for zero, negatives and junk', () => {
    assert.equal(clampMaxStack(0), DEFAULT_MAX_STACK);
    assert.equal(clampMaxStack(-3), DEFAULT_MAX_STACK);
    assert.equal(clampMaxStack('abc'), DEFAULT_MAX_STACK);
    assert.equal(clampMaxStack(undefined), DEFAULT_MAX_STACK);
  });

  it('honours the caller-supplied fallback', () => {
    assert.equal(clampMaxStack('', 3), 3);
  });
});

describe('websocketUrl', () => {
  it('follows the page to the same host over ws', () => {
    assert.equal(
      websocketUrl({ protocol: 'http:', host: '127.0.0.1:9000' }),
      'ws://127.0.0.1:9000/ws'
    );
  });

  it('upgrades to wss when the page is https', () => {
    assert.equal(websocketUrl({ protocol: 'https:', host: 'car.local' }), 'wss://car.local/ws');
  });
});

describe('findSignal', () => {
  it('returns the matching entry', () => {
    assert.equal(findSignal(SIGNALS, 'speed').max, 200);
  });

  it('returns null for a key the server does not publish', () => {
    assert.equal(findSignal(SIGNALS, 'turbo'), null);
  });
});

describe('DataManager hydration', () => {
  it('builds one slice per stored session, newest first, within the stack limit', async () => {
    const { manager, terrain } = makeManager();

    await manager.hydrate();

    assert.equal(terrain.built.length, 2);
    assert.deepEqual(terrain.built[0], {
      id: 'new',
      startedAt: '2026-12-07T12:00:00+00:00',
      values: [800],
      front: true,
    });
    assert.deepEqual(terrain.built[1].values, [1200, 1500]);
  });

  it('asks the server for no more sessions than the stack limit', async () => {
    const api = fakeApi();
    const { manager } = makeManager({ api });

    manager.setMaxStack(3);
    await manager.hydrate();

    assert.ok(api.calls.includes(`/api/sessions?limit=3`), api.calls.join(', '));
  });

  it('normalizes the terrain against the selected signal range', async () => {
    const { manager, terrain } = makeManager();

    await manager.hydrate();

    assert.deepEqual(terrain.ranges, [{ min: 0, max: 7000 }]);
    assert.equal(manager.signalKey, 'rpm');
  });

  it('does nothing when nothing has been recorded', async () => {
    const { manager, terrain, statuses } = makeManager({ api: fakeApi({ sessions: [] }) });

    await manager.hydrate();

    assert.deepEqual(terrain.built, []);
    assert.deepEqual(statuses, []);
  });
});

describe('DataManager live frames', () => {
  it('appends samples to the recording slice but redraws once per flush', () => {
    const { manager, terrain, scheduled } = makeManager();
    manager.setRecording('live');
    const drawn = terrain.invalidations;

    manager.handleFrame({ type: 'sample', session_id: 'live', ts: 't1', rpm: 900, speed: 10, load: 20 });
    manager.handleFrame({ type: 'sample', session_id: 'live', ts: 't2', rpm: 1100, speed: 11, load: 21 });
    manager.handleFrame({ type: 'sample', session_id: 'live', ts: 't3', rpm: 1300, speed: 12, load: 22 });

    assert.equal(terrain.updates.length, 0, 'no geometry update before the batch flushes');
    assert.equal(scheduled.length, 1, 'three frames coalesce into one scheduled flush');

    scheduled.shift()();

    assert.equal(terrain.updates.length, 1);
    assert.deepEqual(terrain.updates[0], { id: 'live', values: [900, 1100, 1300] });
    assert.equal(terrain.invalidations, drawn + 1, 'one redraw request for the whole batch');
  });

  it('opens a front-most slice for a session it has never seen', () => {
    const { manager, terrain } = makeManager();

    manager.handleFrame({ type: 'sample', session_id: 'live', ts: 't1', rpm: 700 });

    assert.deepEqual(terrain.built, [{ id: 'live', startedAt: null, values: [], front: true }]);
  });

  it('ignores samples when nothing is being recorded', () => {
    const { manager, terrain, scheduled } = makeManager();

    manager.handleFrame({ type: 'sample', session_id: null, ts: 't1', rpm: 700 });

    assert.deepEqual(terrain.built, []);
    assert.deepEqual(terrain.updates, []);
    assert.deepEqual(scheduled, []);
  });

  it('does not redraw twice for the same batch', () => {
    const { manager, terrain, scheduled } = makeManager();
    manager.setRecording('live');

    manager.handleFrame({ type: 'sample', session_id: 'live', ts: 't1', rpm: 700 });
    const flush = scheduled.shift();
    flush();
    flush();

    assert.equal(terrain.updates.length, 1);
  });

  it('reports car offline on a disconnected status without dropping history', () => {
    const { manager, terrain, statuses } = makeManager();
    manager.setRecording('live');
    manager.handleFrame({ type: 'sample', session_id: 'live', ts: 't1', rpm: 700 });

    manager.handleFrame({ type: 'status', state: 'disconnected' });

    assert.equal(manager.offline, true);
    assert.deepEqual(statuses, ['recording', 'disconnected']);
    assert.deepEqual(terrain.removed, []);
    assert.equal(terrain.built.length, 1);
  });

  it('clears the offline flag when the car comes back', () => {
    const { manager, statuses } = makeManager();

    manager.handleFrame({ type: 'status', state: 'disconnected' });
    manager.handleFrame({ type: 'status', state: 'connected' });

    assert.equal(manager.offline, false);
    assert.deepEqual(statuses, ['disconnected', 'connected']);
  });

  it('stops growing the slice once the recording is closed', () => {
    const { manager } = makeManager();
    manager.setRecording('live');
    manager.handleFrame({ type: 'sample', session_id: 'live', ts: 't1', rpm: 700 });

    manager.setRecording(null);
    manager.handleFrame({ type: 'sample', session_id: null, ts: 't2', rpm: 800 });
    manager.flush();

    assert.deepEqual(manager.valuesFor('live'), [700]);
  });
});

describe('DataManager signal and stack controls', () => {
  it('rebuilds every slice against the new signal range when the select changes', async () => {
    const { manager, terrain } = makeManager();
    await manager.hydrate();
    terrain.built.length = 0;
    terrain.ranges.length = 0;

    await manager.setSignal('speed');

    assert.equal(manager.signalKey, 'speed');
    assert.deepEqual(terrain.ranges, [{ min: 0, max: 200 }]);
    assert.deepEqual(
      terrain.updates.map((update) => update.values),
      [[20], [60]]
    );
  });

  it('refuses a signal the server does not publish', async () => {
    const { manager } = makeManager();
    await manager.hydrate();

    await manager.setSignal('turbo');

    assert.equal(manager.signalKey, 'rpm');
  });

  it('switches the range only after the new signal values are in place', async () => {
    // The renderer refits the x domain when setRange fires, so a setRange that
    // precedes the value swaps would fit the axis to the previous signal's
    // numbers (clamped against the new range) instead of the new data.
    const events = [];
    const terrain = {
      update(id, values) { events.push(['update', id, values.length]); },
      setRange(range) { events.push(['setRange', range.min, range.max]); },
      build() {}, trim() { return 0; }, invalidate() {},
    };
    const { manager } = makeManager({ terrain });
    await manager.hydrate();
    events.length = 0;

    await manager.setSignal('speed');

    assert.equal(manager.signalKey, 'speed');
    const rangeIndex = events.findIndex((e) => e[0] === 'setRange');
    const lastUpdate = events.reduce((idx, e, i) => (e[0] === 'update' ? i : idx), -1);
    assert.ok(rangeIndex > lastUpdate, `setRange must trail the updates, got ${JSON.stringify(events)}`);
  });

  it('drops the oldest slices when the stack limit shrinks', () => {
    const { manager, terrain } = makeManager();

    manager.setMaxStack(2);

    assert.deepEqual(terrain.trims, [2]);
    assert.equal(manager.maxStack, 2);
  });

  it('clamps a junk stack limit instead of stacking zero slices', () => {
    const { manager, terrain } = makeManager();

    manager.setMaxStack('nope');

    assert.equal(manager.maxStack, DEFAULT_MAX_STACK);
    assert.deepEqual(terrain.trims, [DEFAULT_MAX_STACK]);
  });
});

describe('DataManager recording controls', () => {
  it('starts a recording through the API and opens its slice at the front', async () => {
    const api = fakeApi();
    const { manager, terrain, statuses } = makeManager({ api });

    await manager.startRecording();

    assert.ok(api.calls.includes('POST /api/sessions/start'), api.calls.join(', '));
    assert.equal(manager.recordingId, 'live');
    assert.deepEqual(terrain.built, [
      { id: 'live', startedAt: '2026-12-07T13:00:00+00:00', values: [], front: true },
    ]);
    assert.deepEqual(statuses, ['recording']);
  });

  it('stops the recording through the API and stops claiming a live session', async () => {
    const api = fakeApi();
    const { manager, statuses } = makeManager({ api });
    await manager.startRecording();

    await manager.stopRecording();

    assert.ok(api.calls.includes('POST /api/sessions/live/stop'), api.calls.join(', '));
    assert.equal(manager.recordingId, null);
    assert.deepEqual(statuses, ['recording', 'idle']);
  });

  it('does nothing when stop is pressed with no recording', async () => {
    const api = fakeApi();
    const { manager } = makeManager({ api });

    await manager.stopRecording();

    assert.deepEqual(api.calls, []);
  });

  it('reports an already-open recording from the server on connect', async () => {
    const api = fakeApi({
      active: { recording: true, id: 'open', started_at: '2026-12-07T11:00:00+00:00' },
    });
    const { manager } = makeManager({ api });

    await manager.hydrate();

    assert.equal(manager.recordingId, 'open');
  });
});

describe('DataManager time axis', () => {
  it('keeps each sample timestamp alongside its value on hydration', async () => {
    const { manager } = makeManager();

    await manager.hydrate();

    assert.deepEqual(manager.timesFor('old'), [
      Date.parse('2026-12-06T12:00:01+00:00'),
      Date.parse('2026-12-06T12:00:02+00:00'),
    ]);
    assert.deepEqual(manager.valuesFor('old'), [1200, 1500]);
  });

  it('appends the frame timestamp alongside the live value', () => {
    const { manager, scheduled } = makeManager();
    manager.setRecording('live');

    manager.handleFrame({ type: 'sample', session_id: 'live', ts: '2026-12-07T13:00:01+00:00', rpm: 900 });
    manager.handleFrame({ type: 'sample', session_id: 'live', ts: '2026-12-07T13:00:02+00:00', rpm: 1100 });
    scheduled.shift()();

    assert.deepEqual(manager.timesFor('live'), [
      Date.parse('2026-12-07T13:00:01+00:00'),
      Date.parse('2026-12-07T13:00:02+00:00'),
    ]);
    assert.deepEqual(manager.valuesFor('live'), [900, 1100]);
  });

  it('keeps ts and values the same length when a frame carries no usable ts', () => {
    const { manager, scheduled } = makeManager();
    manager.setRecording('live');

    manager.handleFrame({ type: 'sample', session_id: 'live', ts: 'not-a-time', rpm: 900 });
    manager.handleFrame({ type: 'sample', session_id: 'live', rpm: 1100 });
    scheduled.shift()();

    assert.equal(manager.timesFor('live').length, 2);
    assert.deepEqual(manager.timesFor('live'), [null, null]);
    assert.deepEqual(manager.valuesFor('live'), [900, 1100]);
  });

  it('keeps a timestamp for a frame whose value is missing', () => {
    const { manager, scheduled } = makeManager();
    manager.handleFrame({ session_id: 'live', rpm: null });
    manager.handleFrame({ type: 'sample', session_id: 'live', ts: '2026-12-07T12:00:00Z' });

    assert.deepEqual(manager.timesFor('live'), [Date.parse('2026-12-07T12:00:00Z')]);
  });

  it('loads a second signal with its own timestamps when the signal changes', async () => {
    const { manager } = makeManager();
    await manager.hydrate();

    await manager.setSignal('speed');

    assert.equal(manager.timesFor('old').length, manager.valuesFor('old').length);
    assert.deepEqual(manager.valuesFor('old'), [60]);
  });
});
