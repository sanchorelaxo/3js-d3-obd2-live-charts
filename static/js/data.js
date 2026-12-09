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

// The window control. "all-time" is the dashboard as it was; "rolling" keeps
// only the last `windowSeconds` of every session, each pinned to its own
// newest sample so no two sessions share a wall clock.
export const MODES = ['all-time', 'rolling'];
export const DEFAULT_MODE = 'all-time';
export const DEFAULT_WINDOW_SECONDS = 60;
// The window field's own range, kept here as the guard behind it. Below the
// minimum a window can hold a single sample, and one point is not a line: the
// d3 band goes blank while three.js still draws a column. Above the maximum
// every sample lands within a pixel of the right edge and the axis is unreadable.
export const MIN_WINDOW_SECONDS = 5;
export const MAX_WINDOW_SECONDS = 86400;
export const MODE_STORAGE_KEY = 'obd.mode';
export const WINDOW_STORAGE_KEY = 'obd.windowSeconds';

// Anything that is not a mode we know keeps the fallback: a stale key from a
// renamed mode must not leave the dashboard in a state it cannot draw.
export function clampMode(raw, fallback = DEFAULT_MODE) {
  return MODES.includes(raw) ? raw : fallback;
}

// A window is a whole number of seconds inside the range the control offers.
// A positive number outside that range is clamped to the nearest bound, not
// discarded: someone typing 99999999 is asking for all the history there is,
// and the maximum answers that, while the default silently overrides them. Only
// input that names no window at all falls back -- junk, a cleared field (whose
// Number('') is 0) and anything not positive -- because there is nothing there
// to round or clamp.
export function clampWindow(raw, fallback = DEFAULT_WINDOW_SECONDS) {
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) return fallback;
  const bounded = Math.min(MAX_WINDOW_SECONDS, Math.max(MIN_WINDOW_SECONDS, seconds));
  // The field is `step=5` but not restricted to multiples of it, so 7.5 is a
  // value a person can type; the window is a whole number of seconds.
  return Math.round(bounded);
}

// The browser's localStorage, or nothing outside a browser (`node --test`).
function defaultStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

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
    storage = defaultStorage(),
  } = {}) {
    this.terrain = terrain;
    this.signals = signals;
    this.api = api;
    this.socketFactory = socketFactory;
    this.onStatus = onStatus;
    this.schedule = schedule;

    this.signalKey = signals[0]?.key ?? 'rpm';
    this.maxStack = DEFAULT_MAX_STACK;
    this.storage = storage;
    this.mode = clampMode(storage?.getItem(MODE_STORAGE_KEY));
    this.windowSeconds = clampWindow(storage?.getItem(WINDOW_STORAGE_KEY));
    this.recordingId = null;
    this.offline = false;

    // id -> { startedAt, ts: { signalKey: number[] }, values: { signalKey: number[] } }
    // ts[i] is the epoch-ms of values[key][i]; the two arrays are the same
    // length by construction, so a gap still holds its place on the axis.
    this.series = new Map();
    this._dirty = new Set();
    this._pending = false;
    this._socket = null;
    // Ids whose session start has already been asked for. One question per
    // session, not one per sample frame.
    this._startAsked = new Set();
  }

  // -- reads -------------------------------------------------------------

  valuesFor(id) {
    return this._windowed(id).values;
  }

  // The time axis that belongs to valuesFor(id): the same length, the same
  // order, the same window.
  timesFor(id) {
    return this._windowed(id).ts;
  }

  // The (ts, values) pair for the current signal, already trimmed to the view
  // window. Both renderers read their data through here, so neither can decide
  // on its own what is visible and drift from the other.
  _windowed(id) {
    const series = this.series.get(id);
    if (!series) return { ts: [], values: [] };
    const pair = {
      ts: series.ts?.[this.signalKey] ?? [],
      values: series.values[this.signalKey] ?? [],
    };
    if (this.mode !== 'rolling') return pair;
    return trimToWindow(pair, this.windowSeconds);
  }

  rangeFor(key = this.signalKey) {
    const signal = findSignal(this.signals, key);
    return signal ? { min: signal.min, max: signal.max } : null;
  }

  // -- hydration ---------------------------------------------------------

  async hydrate() {
    const sessions = await this.api.getJSON(`/api/sessions?limit=${this.maxStack}`);

    for (const session of sessions) {
      await this._load(session.id, this.signalKey);
      this._remember(session.id, session.started_at);
      // Newest first, each pushed to the front: the last built sits nearest
      // the camera, which is the newest session. The pair handed over is the
      // windowed one, so a reload in rolling mode opens already trimmed.
      this.terrain.build({
        id: session.id,
        startedAt: session.started_at,
        times: this.timesFor(session.id),
        values: this.valuesFor(session.id),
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
    // There is no slice to grow, so it is deliberately not drawn. But it is
    // also the only cue the stream gives when the server closes a recording
    // this tab did not stop itself (the API, another tab): clear the live
    // claim so the UI does not keep saying "recording" over a frozen line.
    const id = frame.session_id;
    if (!id) {
      if (this.recordingId !== null) this.setRecording(null);
      return;
    }

    if (!this.series.has(id)) {
      // A session first heard about on a sample frame -- the page was opened
      // mid-drive, or another tab pressed record -- arrives with no start: a
      // sample frame does not carry one, and only the active-session call and
      // the session list do. A slice without it sorts as the newest of all (see
      // startedAtKey) so the stack cap can drop a session that is really the
      // oldest, and its ribbon stays labelled "live". Ask once, for this id.
      this._learnStart(id);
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
      this.terrain.update(
        id,
        this.valuesFor(id),
        this.timesFor(id),
        this.series.get(id)?.startedAt ?? null
      );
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
    this._publish();
    this.terrain.setRange({ min: signal.min, max: signal.max });
    this.terrain.invalidate();
    return key;
  }

  // Switch between the whole history and the rolling window. The renderers are
  // republished from the trimmed series rather than re-reading anything: the
  // data they already hold is enough, and a republish keeps both of them
  // starting from the same samples as the data layer. The change is applied
  // before it is persisted, so a storage write that fails cannot leave the
  // control and the view disagreeing about what is showing.
  setMode(mode) {
    if (!MODES.includes(mode)) return this.mode;
    this.mode = mode;
    this._applyWindow();
    this._persist(MODE_STORAGE_KEY, mode);
    return this.mode;
  }

  // The window length in seconds. A positive number outside the range is
  // clamped to the bound the control offers; only input that names no window at
  // all falls back to the default.
  setWindow(seconds) {
    this.windowSeconds = clampWindow(seconds, DEFAULT_WINDOW_SECONDS);
    this._applyWindow();
    this._persist(WINDOW_STORAGE_KEY, String(this.windowSeconds));
    return this.windowSeconds;
  }

  // Remember a preference, best effort. Storage is a convenience and not the
  // source of truth: a private window, a disabled store or a full quota makes
  // setItem throw, and the page has to keep working for this session anyway.
  _persist(key, value) {
    try {
      this.storage?.setItem(key, value);
    } catch (error) {
      // Nothing to do: the choice holds for this session and is forgotten after.
    }
  }

  // Hand the renderer everything the data layer holds and then re-apply the
  // stack limit, because the renderer rebuilds a slice it is handed: without the
  // trim after it, any republish (a new mode, a new window, another signal)
  // would quietly undo the max-slices control and bring dropped sessions back.
  // It also means raising the limit draws the dropped sessions again from the
  // data the layer still holds, instead of needing a reload.
  _publish() {
    for (const [id, series] of this.series) {
      this.terrain.update(id, this.valuesFor(id), this.timesFor(id), series.startedAt ?? null);
    }
    this.terrain.trim(this.maxStack);
    this.terrain.invalidate();
  }

  _applyWindow() {
    this._publish();
  }

  setMaxStack(raw) {
    this.maxStack = clampMaxStack(raw);
    this._publish();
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
      this.terrain.build({ id, startedAt, times: [], values: [], front: true });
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
    const known = this.series.get(id);
    if (!known) {
      this.series.set(id, { startedAt: startedAt ?? null, ts: {}, values: {} });
    } else if (startedAt && !known.startedAt) {
      // The start arrives late on this path -- loading a session's samples
      // creates the entry before the session list is read -- so remember it when
      // it turns up. Without it a rebuilt slice has no start to be labelled or
      // sorted by.
      known.startedAt = startedAt;
    }
    return this.series.get(id);
  }

  // Ask the API for a session's start, once per id, and republish the slice
  // with it. Best effort throughout: a failed request, an offline link or a
  // session the server no longer lists leaves the slice exactly as it was --
  // unnamed, but still drawing the samples it has.
  async _learnStart(id) {
    if (this._startAsked.has(id)) return null;
    this._startAsked.add(id);
    let startedAt = null;
    try {
      const active = await this.api.getJSON('/api/sessions/active');
      if (active && active.recording && active.id === id) {
        startedAt = active.started_at ?? null;
      } else {
        // Not the session being recorded right now: it is one the list knows.
        const sessions = await this.api.getJSON(`/api/sessions?limit=${this.maxStack}`);
        startedAt = sessions?.find?.((session) => session.id === id)?.started_at ?? null;
      }
    } catch (error) {
      return null;
    }
    if (!startedAt) return null;
    // On the series, so every later republish carries it, and republished now:
    // the renderers already hold this slice and only a republish can correct
    // its label and its slot in the stack.
    const series = this._remember(id, startedAt);
    this._dirty.add(id);
    this._scheduleFlush();
    return series.startedAt;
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
