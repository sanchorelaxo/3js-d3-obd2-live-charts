// Data: REST hydration, the /ws stream, and the batching that keeps the
// renderer out of the message path.
//
// It also owns the view window: every sample keeps its timestamp, and in
// rolling mode the series handed to the renderers is trimmed to the last N
// seconds. Trimming here, once, is what keeps both renderers drawing the same
// samples -- a renderer never decides on its own what is visible.
//
// Nothing here imports three.js or touches the DOM: the terrain, the API, the
// socket, the scheduler and the storage are all injected, so the whole module
// runs under `node --test`. app.js is the only file that knows about a browser.

import { parseTs, trimToWindow } from './d3project.js';
export const DEFAULT_MAX_STACK = 6;

// A stack of 0 slices shows nothing and a stack of 2.5 slices does not exist.
// Junk in the input means "keep the default", not "clear the display".
export function clampMaxStack(raw, fallback = DEFAULT_MAX_STACK) {
  const value = Math.floor(Number(raw));
  return Number.isFinite(value) && value >= 1 ? value : fallback;
}

// The page's own origin, so the dashboard follows whatever host it was opened
// from (127.0.0.1, a tailnet name, a phone on the hotspot).
export function websocketUrl(location) {
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${location.host}/ws`;
}

export function findSignal(table, key) {
  return (table || []).find((signal) => signal.key === key) || null;
}

function defaultApi() {
  const getJSON = async (url) => {
    const response = await fetch(url, { headers: { accept: 'application/json' } });
    if (!response.ok) throw new Error(`${url} -> ${response.status}`);
    return response.json();
  };
  return {
    getJSON,
    post: async (url) => {
      const response = await fetch(url, { method: 'POST' });
      if (!response.ok) throw new Error(`${url} -> ${response.status}`);
      return response.json();
    },
  };
}

function defaultSocketFactory() {
  return new WebSocket(websocketUrl(window.location));
}

function defaultSchedule(callback) {
  if (typeof window !== 'undefined' && window.requestAnimationFrame) {
    window.requestAnimationFrame(callback);
    return;
  }
  setTimeout(callback, 16);
}

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export class DataManager {
  constructor({
    terrain,
    signals = [],
    api = defaultApi(),
    socketFactory = defaultSocketFactory,
    onStatus = () => {},
    schedule = defaultSchedule,
  } = {}) {
    this.terrain = terrain;
    this.signals = signals;
    this.api = api;
    this.socketFactory = socketFactory;
    this.onStatus = onStatus;
    this.schedule = schedule;

    this.signalKey = signals[0]?.key ?? 'rpm';
    this.maxStack = DEFAULT_MAX_STACK;
    this.recordingId = null;
    this.offline = false;

    // id -> { startedAt, ts: { signalKey: number[] }, values: { signalKey: number[] } }
    // ts[i] is the epoch-ms of values[key][i]; the two arrays are the same
    // length by construction, so a gap still holds its place on the axis.
    this.series = new Map();
    this._dirty = new Set();
    this._pending = false;
    this._socket = null;
  }

  // -- reads -------------------------------------------------------------

  valuesFor(id) {
    const series = this.series.get(id);
    if (!series) return [];
    return series.values[this.signalKey] ?? [];
  }

  // The time axis that belongs to valuesFor(id): the same length, the same
  // order, the same window.
  timesFor(id) {
    const series = this.series.get(id);
    if (!series) return [];
    return series.ts?.[this.signalKey] ?? [];
  }

  rangeFor(key = this.signalKey) {
    const signal = findSignal(this.signals, key);
    return signal ? { min: signal.min, max: signal.max } : null;
  }

  // -- hydration ---------------------------------------------------------

  async hydrate() {
    const sessions = await this.api.getJSON(`/api/sessions?limit=${this.maxStack}`);

    for (const session of sessions) {
      const values = await this._load(session.id, this.signalKey);
      this._remember(session.id, session.started_at);
      // Newest first, each pushed to the front: the last built sits nearest
      // the camera, which is the newest session.
      this.terrain.build({
        id: session.id,
        startedAt: session.started_at,
        values,
        front: true,
      });
    }

    const range = this.rangeFor();
    if (range) this.terrain.setRange(range);

    const active = await this.api.getJSON('/api/sessions/active');
    if (active && active.recording) this.setRecording(active.id, active.started_at);

    if (sessions.length) this.terrain.invalidate();
    return sessions;
  }

  // -- live stream -------------------------------------------------------

  connect() {
    if (this._socket) return this._socket;
    const socket = this.socketFactory();
    socket.onmessage = (event) => {
      let frame;
      try {
        frame = JSON.parse(event.data);
      } catch (error) {
        return;
      }
      this.handleFrame(frame);
    };
    socket.onclose = () => this.handleFrame({ type: 'status', state: 'disconnected' });
    this._socket = socket;
    return socket;
  }

  disconnect() {
    if (!this._socket) return;
    this._socket.onclose = null;
    this._socket.close();
    this._socket = null;
  }

  handleFrame(frame) {
    if (!frame || typeof frame !== 'object') return;

    if (frame.type === 'status') {
      this.offline = frame.state !== 'connected';
      this.onStatus(frame.state);
      return;
    }

    if (frame.type !== 'sample') return;

    // A sample with no session_id is live data with nothing recording it.
    // There is no slice to grow, so it is deliberately not drawn.
    const id = frame.session_id;
    if (!id) return;

    if (!this.series.has(id)) {
      this.setRecording(id);
    }
    const series = this.series.get(id);
    const times = (series.ts[this.signalKey] ||= []);
    const values = (series.values[this.signalKey] ||= []);
    times.push(parseTs(frame.ts));
    values.push(finiteOrNull(frame[this.signalKey]));

    this._dirty.add(id);
    this._scheduleFlush();
  }

  _scheduleFlush() {
    if (this._pending) return;
    this._pending = true;
    this.schedule(() => {
      this._pending = false;
      this.flush();
    });
  }

  // One geometry rebuild per dirty slice per batch, never one per frame.
  flush() {
    if (this._dirty.size === 0) return 0;
    const ids = [...this._dirty];
    this._dirty.clear();
    for (const id of ids) {
      this.terrain.update(id, this.valuesFor(id));
    }
    this.terrain.invalidate();
    return ids.length;
  }

  // -- controls ----------------------------------------------------------

  async setSignal(key) {
    const signal = findSignal(this.signals, key);
    if (!signal) return this.signalKey;

    this.signalKey = key;

    // Load the new signal's samples first, then swap them into the terrain,
    // and only then switch the range. The renderer refits the x domain the
    // moment setRange lands, so it must already see the new signal's values —
    // calling setRange before the swaps makes it fit the axis to the previous
    // signal's numbers clamped against the new range (a single live sample then
    // collapses or offsets the whole axis). hydrate() follows the same order.
    for (const [id, series] of this.series) {
      if (!series.values[key]) {
        series.values[key] = await this._load(id, key);
      }
    }
    for (const [id, series] of this.series) {
      this.terrain.update(id, series.values[key]);
    }
    this.terrain.setRange({ min: signal.min, max: signal.max });
    this.terrain.invalidate();
    return key;
  }

  setMaxStack(raw) {
    this.maxStack = clampMaxStack(raw);
    this.terrain.trim(this.maxStack);
    this.terrain.invalidate();
    return this.maxStack;
  }

  setRecording(id, startedAt = null) {
    if (id === null || id === undefined) {
      this.recordingId = null;
      this.onStatus('idle');
      return null;
    }
    this.recordingId = id;
    if (!this.series.has(id)) {
      this._remember(id, startedAt);
      // A new recording becomes the front-most slice and grows from empty.
      this.terrain.build({ id, startedAt, values: [], front: true });
      this.terrain.trim(this.maxStack);
    } else if (startedAt && !this.series.get(id).startedAt) {
      this.series.get(id).startedAt = startedAt;
    }
    this.terrain.invalidate();
    this.onStatus('recording');
    return id;
  }

  async startRecording() {
    if (this.recordingId) return this.recordingId;
    const created = await this.api.post('/api/sessions/start');
    this.setRecording(created.id, created.started_at);
    return created.id;
  }

  async stopRecording() {
    const id = this.recordingId;
    if (!id) return null;
    await this.api.post(`/api/sessions/${id}/stop`);
    this.setRecording(null);
    return id;
  }

  // -- internals ---------------------------------------------------------

  _remember(id, startedAt = null) {
    if (!this.series.has(id)) {
      this.series.set(id, { startedAt: startedAt ?? null, ts: {}, values: {} });
    }
    return this.series.get(id);
  }

  async _load(id, key) {
    const points = await this.api.getJSON(
      `/api/sessions/${encodeURIComponent(id)}/samples?signal=${encodeURIComponent(key)}`
    );
    const values = (points || []).map((point) => finiteOrNull(point.value));
    const series = this._remember(id);
    series.values[key] = values;
    series.ts[key] = (points || []).map((point) => parseTs(point.ts));
    return values;
  }
}
