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
  DEFAULT_WINDOW_SECONDS,
  DataManager,
  MAX_WINDOW_SECONDS,
  MIN_WINDOW_SECONDS,
  clampMaxStack,
  clampWindow,
  findSignal,
  websocketUrl,
} from '../static/js/data.js';
import { sortNewestFirst } from '../static/js/d3project.js';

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
  // The real surfaces keep their own slice map and lay it out newest-first
  // (terrain.js _layout). The fake tracks which ids it is holding and their
  // start times so `order()` can answer the same question the renderers answer.
  const starts = new Map();
  return {
    built: [],
    updates: [],
    removed: [],
    trims: [],
    ranges: [],
    invalidations: 0,
    // The ids this renderer is drawing, however it holds them. A test reads
    // order() to see what a republish actually put on screen.
    held: [],
    order() {
      return sortNewestFirst(
        this.held.map((id) => ({ id, startedAt: starts.get(id) ?? null }))
      ).map((slice) => slice.id);
    },
    build(options) {
      this.built.push(options);
      // A build always makes a fresh slice, so whatever start it is handed is
      // what the renderer now has -- there is no earlier copy to keep.
      starts.set(options.id, options.startedAt ?? null);
      if (!this.held.includes(options.id)) this.held.unshift(options.id);
      return options;
    },
    // The real surface is update(id, values, times, startedAt): the renderer
    // needs the time axis that belongs to these values, not just the values, and
    // it needs to be told the session start again, because a slice it is not
    // holding gets rebuilt from scratch (terrain.js update -> build) and a
    // rebuild without a start time leaves the slice anonymous: no label, and
    // nothing for the newest-first layout to sort by. Whatever this call says is
    // what the renderer now believes, exactly as the real build does.
    update(id, values, times = [], startedAt = null) {
      this.updates.push({ id, values: [...values], times: [...times], startedAt });
      starts.set(id, startedAt ?? null);
      if (!this.held.includes(id)) this.held.unshift(id);
    },
    remove(id) {
      this.removed.push(id);
      this.held = this.held.filter((held) => held !== id);
    },
    trim(max) {
      this.trims.push(max);
      let dropped = 0;
      // Drop the oldest, exactly as terrain.js trim() does: the newest stays.
      for (const id of [...this.order()].reverse()) {
        if (max <= 0 || this.held.length <= max) break;
        this.remove(id);
        dropped += 1;
      }
      return dropped;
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

// Let the pending promise chain of an async path settle: a manager method that
// fetches its answer and then republishes needs the microtasks and one turn of
// the event loop to have run before the test looks at what it learned.
function drain(turns = 4) {
  return turns <= 0
    ? Promise.resolve()
    : new Promise((resolve) => setImmediate(() => resolve(drain(turns - 1))));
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
      times: [Date.parse('2026-12-07T12:00:01+00:00')],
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
    assert.deepEqual(terrain.updates[0], {
      id: 'live',
      values: [900, 1100, 1300],
      times: [null, null, null],
      startedAt: null,
    });
    assert.equal(terrain.invalidations, drawn + 1, 'one redraw request for the whole batch');
  });

  it('opens a front-most slice for a session it has never seen', () => {
    const { manager, terrain } = makeManager();

    manager.handleFrame({ type: 'sample', session_id: 'live', ts: 't1', rpm: 700 });

    assert.deepEqual(terrain.built, [
      { id: 'live', startedAt: null, times: [], values: [], front: true },
    ]);
  });

  it('learns the start of a session it first hears about on a sample frame', async () => {
    // The page can open mid-drive, or a second tab can be the one that pressed
    // record: the first thing this manager hears about the running session is a
    // sample frame, and a sample frame carries no start. Only the
    // active-session call and the session list do. Left without one, the slice
    // sorts as the newest of all -- startedAtKey(null) is +Infinity -- so the
    // stack cap drops a session that is really the oldest, and its ribbon is
    // labelled "live" for the rest of the drive.
    const api = fakeApi({
      active: { recording: true, id: 'live', started_at: '2026-12-07T13:00:00+00:00' },
    });
    const { manager, terrain, scheduled } = makeManager({ api });
    const drawn = terrain.invalidations;

    manager.handleFrame({ type: 'sample', session_id: 'live', ts: '2026-12-07T13:00:01+00:00', rpm: 900 });
    assert.equal(terrain.built[0].startedAt, null, 'the frame itself carries no start');

    await drain();

    assert.equal(manager.series.get('live').startedAt, '2026-12-07T13:00:00+00:00');
    scheduled.shift()();
    assert.equal(terrain.updates.at(-1).startedAt, '2026-12-07T13:00:00+00:00');
    assert.ok(terrain.invalidations > drawn, 'the corrected slice is redrawn');
  });

  it('asks the session list when the active session is a different one', async () => {
    const api = fakeApi({
      active: { recording: true, id: 'somebody-else', started_at: '2026-12-07T13:30:00+00:00' },
      sessions: [
        { id: 'live', started_at: '2026-12-07T11:00:00+00:00' },
        { id: 'somebody-else', started_at: '2026-12-07T13:30:00+00:00' },
      ],
    });
    const { manager } = makeManager({ api });

    manager.handleFrame({ type: 'sample', session_id: 'live', ts: '2026-12-07T11:00:01+00:00', rpm: 800 });
    await drain();

    assert.equal(manager.series.get('live').startedAt, '2026-12-07T11:00:00+00:00');
  });

  it('asks once per session, however many frames arrive', async () => {
    const api = fakeApi({
      active: { recording: true, id: 'live', started_at: '2026-12-07T13:00:00+00:00' },
    });
    const { manager } = makeManager({ api });

    for (const ts of ['t1', 't2', 't3', 't4']) {
      manager.handleFrame({ type: 'sample', session_id: 'live', ts, rpm: 900 });
    }
    await drain();

    assert.equal(api.calls.filter((url) => url === '/api/sessions/active').length, 1, api.calls.join(', '));
  });

  it('draws a session the server does not know about, just without a start', async () => {
    // Nothing to learn: the session is not active and the list does not have it
    // (a session from another server, a pruned id). The samples are still real,
    // so the slice stays and draws -- it simply has no start to be labelled or
    // sorted by, which is where it was before.
    const api = fakeApi({ active: { recording: false, id: null }, sessions: [] });
    const { manager, terrain, scheduled } = makeManager({ api });

    manager.handleFrame({ type: 'sample', session_id: 'ghost', ts: 't1', rpm: 700 });
    await drain();

    assert.equal(manager.series.get('ghost').startedAt, null);
    scheduled.shift()();
    assert.deepEqual(terrain.updates.at(-1).values, [700]);
  });

  it('ignores samples when nothing is being recorded', () => {
    const { manager, terrain, scheduled } = makeManager();

    manager.handleFrame({ type: 'sample', session_id: null, ts: 't1', rpm: 700 });

    assert.deepEqual(terrain.built, []);
    assert.deepEqual(terrain.updates, []);
    assert.deepEqual(scheduled, []);
  });

  it('clears a recording the server closed under it, rather than going stale', () => {
    // The server can end a recording without this tab's stop button: the API
    // (an automation, another tab). When it does, the sample frames keep
    // flowing but now carry no session id. A frozen line is right -- the
    // session is finished -- but a UI that keeps saying "recording" is not.
    // The only live cue the stream gives is the missing session id, so it must
    // also clear this manager's claim that a recording is open.
    const { manager, statuses } = makeManager();
    manager.setRecording('live');
    manager.handleFrame({ type: 'sample', session_id: 'live', ts: 't0', rpm: 700 });

    manager.handleFrame({ type: 'sample', session_id: null, ts: 't1', rpm: 800 });

    assert.equal(manager.recordingId, null);
    assert.deepEqual(manager.valuesFor('live'), [700], 'the finished session keeps its samples');
    assert.deepEqual(statuses, ['recording', 'idle']);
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

describe('DataManager stack limit', () => {
  // The renderers rebuild any slice they are handed, so a republish is not a
  // licence to grow: whatever prompted it -- a new mode, a new window, another
  // signal -- the stack limit has to hold once it is done. Without that, moving
  // the window quietly undoes "max slices" the user set a moment ago.
  const drawn = (terrain) => terrain.order();

  it('holds the stack limit when the window changes', async () => {
    const { manager, terrain } = makeManager();
    await manager.hydrate();
    manager.setMaxStack(1);
    assert.deepEqual(drawn(terrain), ['new']);

    manager.setWindow(30);

    assert.deepEqual(drawn(terrain), ['new'], 'a window change must not bring a slice back');
  });

  it('holds the stack limit when the mode changes', async () => {
    const { manager, terrain } = makeManager();
    await manager.hydrate();
    manager.setMaxStack(1);

    manager.setMode('rolling');
    assert.deepEqual(drawn(terrain), ['new']);

    manager.setMode('all-time');
    assert.deepEqual(drawn(terrain), ['new'], 'leaving the window must not bring a slice back');
  });

  it('holds the stack limit when the signal changes', async () => {
    const { manager, terrain } = makeManager();
    await manager.hydrate();
    manager.setMaxStack(1);

    await manager.setSignal('speed');

    assert.deepEqual(drawn(terrain), ['new'], 'another signal must not bring a slice back');
  });

  it('brings a dropped slice back when the limit is raised again', async () => {
    const { manager, terrain } = makeManager();
    await manager.hydrate();
    manager.setMaxStack(1);
    assert.deepEqual(drawn(terrain), ['new']);

    manager.setMaxStack(3);

    // The data layer still holds both sessions, so raising the limit draws them
    // again instead of needing a reload to get them back.
    assert.deepEqual(drawn(terrain), ['new', 'old']);
  });

  it('tells the renderer each session start again when it republishes', async () => {
    // A slice that was trimmed away is rebuilt from nothing when it is handed
    // over again, so the republish has to carry the session start with it.
    // Without it the slice comes back anonymous: labelled live, and with nothing
    // for the newest-first layout to sort by.
    const { manager, terrain } = makeManager();
    await manager.hydrate();
    terrain.updates.length = 0;

    manager.setWindow(30);

    const starts = new Map(terrain.updates.map((entry) => [entry.id, entry.startedAt]));
    assert.equal(starts.get('new'), '2026-12-07T12:00:00+00:00');
    assert.equal(starts.get('old'), '2026-12-06T12:00:00+00:00');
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
      { id: 'live', startedAt: '2026-12-07T13:00:00+00:00', times: [], values: [], front: true },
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

describe('clampWindow (a window the control can actually offer)', () => {
  it('keeps a window inside the range the control allows', () => {
    assert.equal(clampWindow(MIN_WINDOW_SECONDS), MIN_WINDOW_SECONDS);
    assert.equal(clampWindow(300), 300);
    assert.equal(clampWindow(MAX_WINDOW_SECONDS), MAX_WINDOW_SECONDS);
  });

  it('clamps a window under the minimum up to it', () => {
    // The window is a number input, so a typed 1 arrives unrounded. A window
    // under the minimum leaves one sample, and one point is not a line: the d3
    // band goes blank while three.js still draws a column. Someone asking for
    // one second wants as little history as the control offers, so they get the
    // minimum -- not the default, which is twelve times longer than they asked.
    for (const raw of [1, 0.5, '2', MIN_WINDOW_SECONDS - 0.4]) {
      assert.equal(clampWindow(raw), MIN_WINDOW_SECONDS, `clampWindow(${String(raw)})`);
    }
  });

  it('clamps a window past the maximum down to it', () => {
    // The axis collapses onto its right edge beyond the maximum, but the ask is
    // still "as much history as there is": the maximum answers it, the default
    // silently ignores it.
    for (const raw of [MAX_WINDOW_SECONDS + 1, 1e9, '99999999']) {
      assert.equal(clampWindow(raw), MAX_WINDOW_SECONDS, `clampWindow(${String(raw)})`);
    }
  });

  it('rounds a fractional window to the whole second the control shows', () => {
    assert.equal(clampWindow(7.5), 8);
    assert.equal(clampWindow(300.2), 300);
  });

  it('keeps the default when the input names no window at all', () => {
    // Nothing here is a window: a cleared or empty field (Number('') is 0),
    // text, or a number that is not positive. Guessing one would trim the
    // series to a length nobody asked for.
    for (const raw of [-5, 0, -0.5, 'soon', '', null, undefined, NaN, Infinity]) {
      assert.equal(clampWindow(raw), DEFAULT_WINDOW_SECONDS, `clampWindow(${String(raw)})`);
    }
  });
});

describe('DataManager rolling window', () => {
  // 12:00:00 -> 12:00:50 in ten-second steps, so a valid window (the control's
  // smallest is 5s) can still trim the tail.
  const T0 = Date.parse('2026-12-06T12:00:00+00:00');
  const at = (seconds) => new Date(T0 + seconds * 1000).toISOString();
  const LONG = {
    'old:rpm': [0, 10, 20, 30, 40, 50].map((s) => ({ ts: at(s), value: 1000 + s })),
  };

  function memoryStorage(initial = {}) {
    const store = new Map(Object.entries(initial));
    return {
      store,
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(String(key), String(value)),
    };
  }

  it('starts in all-time with the default window', () => {
    const { manager } = makeManager();

    assert.equal(manager.mode, 'all-time');
    assert.equal(manager.windowSeconds, DEFAULT_WINDOW_SECONDS);
  });

  it('reads the persisted mode and window, ignoring junk', () => {
    const storage = memoryStorage({ 'obd.mode': 'rolling', 'obd.windowSeconds': '120' });
    const { manager } = makeManager({ options: { storage } });

    assert.equal(manager.mode, 'rolling');
    assert.equal(manager.windowSeconds, 120);

    const { manager: junk } = makeManager({
      options: { storage: memoryStorage({ 'obd.mode': 'squiggle', 'obd.windowSeconds': 'soon' }) },
    });
    assert.equal(junk.mode, 'all-time');
    assert.equal(junk.windowSeconds, DEFAULT_WINDOW_SECONDS);
  });

  it('shows the whole series in all-time mode', async () => {
    const { manager } = makeManager({ api: fakeApi({ series: LONG }) });

    await manager.hydrate();

    assert.deepEqual(manager.valuesFor('old'), [1000, 1010, 1020, 1030, 1040, 1050]);
    assert.equal(manager.timesFor('old').length, 6);
  });

  it('shows only the last N seconds in rolling mode', async () => {
    const { manager } = makeManager({ api: fakeApi({ series: LONG }) });
    await manager.hydrate();

    manager.setMode('rolling');
    manager.setWindow(30);

    // Ten-second samples, so a 30s window ending on 12:00:50 starts at 12:00:20.
    assert.deepEqual(manager.valuesFor('old'), [1020, 1030, 1040, 1050]);
    assert.deepEqual(manager.timesFor('old'), [20, 30, 40, 50].map((s) => Date.parse(at(s))));
  });

  it('pins the window to each session own latest sample, not a shared clock', async () => {
    // 'new' is a day after 'old'; both must end at their own last sample. The
    // samples are ten seconds apart, so a 5s window keeps only the newest one.
    const series = {
      'new:rpm': [0, 10, 20].map((s) => ({
        ts: new Date(Date.parse('2026-12-07T12:00:00+00:00') + s * 1000).toISOString(),
        value: 800 + s,
      })),
      'old:rpm': [0, 10, 20].map((s) => ({ ts: at(s), value: 1200 + s })),
    };
    const { manager } = makeManager({ api: fakeApi({ series }) });
    await manager.hydrate();

    manager.setMode('rolling');
    manager.setWindow(5);

    assert.deepEqual(manager.valuesFor('new'), [820]);
    assert.deepEqual(manager.valuesFor('old'), [1220]);
  });

  it('keeps the sensor range untouched when only the window changes', async () => {
    const { manager, terrain } = makeManager({ api: fakeApi({ series: LONG }) });
    await manager.hydrate();
    terrain.ranges.length = 0;

    manager.setMode('rolling');

    assert.deepEqual(terrain.ranges, []);
  });

  it('republishes every slice and redraws once when the mode or window changes', async () => {
    const { manager, terrain } = makeManager({ api: fakeApi({ series: LONG }) });
    await manager.hydrate();
    terrain.updates.length = 0;
    const drawn = terrain.invalidations;

    manager.setMode('rolling');
    assert.equal(terrain.updates.length, 2, 'one update per slice, both sessions republished');
    const repainted = terrain.updates.find((update) => update.id === 'old');
    assert.deepEqual(repainted.values, [1000, 1010, 1020, 1030, 1040, 1050], '50s of data fit in the 60s default');

    manager.setWindow(30);
    assert.equal(terrain.updates.length, 4);
    const narrowed = terrain.updates[terrain.updates.length - 1];
    assert.deepEqual(narrowed.values, [1020, 1030, 1040, 1050]);
    assert.equal(terrain.invalidations, drawn + 2);
  });

  it('persists the mode and window the way the renderer choice is persisted', async () => {
    const storage = memoryStorage();
    const { manager } = makeManager({ options: { storage } });
    await manager.hydrate();

    manager.setMode('rolling');
    manager.setWindow(300);

    assert.equal(storage.getItem('obd.mode'), 'rolling');
    assert.equal(storage.getItem('obd.windowSeconds'), '300');
  });

  it('still republishes the view when the preference cannot be stored', async () => {
    // Storage is a convenience, not the source of truth. A private window or a
    // full quota makes setItem throw, and that must not be able to leave a
    // control saying one thing while the view shows another: apply the change
    // first, then try to remember it, and swallow a failed write.
    const storage = memoryStorage();
    storage.setItem = () => {
      throw new Error('QuotaExceededError');
    };
    const { manager, terrain } = makeManager({ options: { storage } });
    await manager.hydrate();
    terrain.updates.length = 0;
    terrain.invalidations = 0;

    assert.equal(manager.setMode('rolling'), 'rolling');
    assert.equal(manager.setWindow(120), 120);

    assert.equal(manager.mode, 'rolling');
    assert.equal(manager.windowSeconds, 120);
    assert.ok(terrain.updates.length >= 2, 'both changes reached the renderer');
    assert.ok(terrain.invalidations >= 2, 'both changes asked for a redraw');
  });

  it('refuses a mode it does not know and keeps the current one', () => {
    const { manager, terrain } = makeManager();

    assert.equal(manager.setMode('turbo'), 'all-time');
    assert.equal(manager.mode, 'all-time');
    assert.deepEqual(terrain.updates, []);
  });

  it('keeps the default for a junk window and clamps a real one', () => {
    const { manager } = makeManager();
    manager.setMode('rolling');

    assert.equal(manager.setWindow('soon'), DEFAULT_WINDOW_SECONDS);
    assert.equal(manager.setWindow(-5), DEFAULT_WINDOW_SECONDS);
    assert.equal(manager.setWindow(0), DEFAULT_WINDOW_SECONDS);
    assert.equal(manager.setWindow(1), MIN_WINDOW_SECONDS);
    assert.equal(manager.setWindow('45'), 45);
  });

  it('hands the same windowed pair to the terrain on a live frame', async () => {
    const { manager, terrain, scheduled } = makeManager({ api: fakeApi({ series: LONG }) });
    await manager.hydrate();
    manager.setMode('rolling');
    manager.setWindow(5);
    manager.setRecording('old');

    manager.handleFrame({ type: 'sample', session_id: 'old', ts: at(60), rpm: 1060 });
    scheduled.shift()();

    const last = terrain.updates[terrain.updates.length - 1];
    assert.deepEqual(last.values, [1060]);
    assert.deepEqual(last.times, [Date.parse(at(60))]);
  });

  it('gives the terrain the time axis on hydration and signal changes', async () => {
    const { manager, terrain } = makeManager({ api: fakeApi({ series: LONG }) });
    await manager.hydrate();

    assert.equal(terrain.built[0].times.length, terrain.built[0].values.length);

    await manager.setSignal('speed');
    const last = terrain.updates[terrain.updates.length - 1];
    assert.equal(last.times.length, last.values.length);
  });
});
