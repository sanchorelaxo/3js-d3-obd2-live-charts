// Bootstrap: build the scene, hydrate the stored sessions, then keep it live.
//
// The DOM lives here and only here. DataManager owns the HTTP/WebSocket
// conversation and the terrain; this file binds the controls to it, chooses
// the renderer from the ?render= flag (three.js or the D3 view), and turns
// frames into a status line.

import { Dashboard3D } from './dashboard.js';
import { D3Visualizer } from './d3view.js';
import { DataManager } from './data.js';

const canvas = document.getElementById('scene');
const d3Scene = document.getElementById('d3-scene');
const statusEl = document.getElementById('status');
const signalSelect = document.getElementById('signal');
const rendererSelect = document.getElementById('renderer');
const stackInput = document.getElementById('max-stack');
const modeSelect = document.getElementById('mode');
const windowInput = document.getElementById('window');
const recordButton = document.getElementById('record');

const RENDER_STORAGE_KEY = 'obd.render';

// ?render=d3|three wins, else the persisted choice, else three. Whatever is
// chosen is persisted so a plain reload keeps the last renderer.
function readRenderMode() {
  const requested = new URLSearchParams(window.location.search).get('render');
  if (requested === 'd3' || requested === 'three') {
    localStorage.setItem(RENDER_STORAGE_KEY, requested);
    return requested;
  }
  const stored = localStorage.getItem(RENDER_STORAGE_KEY);
  if (stored === 'd3' || stored === 'three') return stored;
  return 'three';
}

function applyRenderMode(mode) {
  localStorage.setItem(RENDER_STORAGE_KEY, mode);
  const params = new URLSearchParams(window.location.search);
  params.set('render', mode);
  const query = params.toString();
  window.location.search = query ? `?${query}` : '';
}

const renderMode = readRenderMode();
rendererSelect.value = renderMode;

// The HUD hint is renderer-specific: orbit/scroll only applies to three.js.
const hintEl = document.getElementById('hint');
if (hintEl) {
  hintEl.innerHTML = renderMode === 'd3'
    ? 'one band per recording &middot; signal value over time'
    : 'one slice per recording &middot; drag to orbit, scroll to zoom';
}

// The renderer behind the flag: three.js owns the canvas, D3 owns its own SVG
// container. Both expose the same terrain surface DataManager drives.
let terrain;
if (renderMode === 'd3') {
  d3Scene.hidden = false;
  canvas.hidden = true;
  terrain = new D3Visualizer(d3Scene);
  window.d3view = terrain; // devtools console, and the browser check
} else {
  canvas.hidden = false;
  d3Scene.hidden = true;
  const dashboard = new Dashboard3D(canvas);
  terrain = dashboard.terrain;
}

// The parity hook both modes expose in the same shape, so a browser comparison
// script can call window.dashboard.debug() and read { renderer, domain, order,
// sessions, heights } without knowing which renderer is up. Everything returns
// values computed from what that renderer actually drew.
window.dashboard = {
  renderer: renderMode,
  terrain,
  debug: () => terrain.debug(),
};

let manager = null;

function setStatus(text, tone) {
  statusEl.textContent = text;
  statusEl.dataset.tone = tone || '';
}

function applyStatus(state) {
  if (!manager) return;

  // Tell the D3 renderer which recording is open so it can tag it "live"; the
  // three.js terrain has no such hook and is left alone.
  if (typeof terrain.setLive === 'function') terrain.setLive(manager.recordingId);

  const recording = manager.recordingId !== null;
  recordButton.textContent = recording ? 'stop recording' : 'record';
  recordButton.dataset.recording = String(recording);

  if (state === 'error') {
    // The stream is alive; only the history write failed.
    setStatus('history write failed', 'error');
    return;
  }

  if (manager.offline) {
    // History stays on screen: a dead link is not a reason to clear the drive
    // you already recorded.
    setStatus(recording ? 'car offline (recording)' : 'car offline', 'error');
    return;
  }

  setStatus(recording ? 'recording' : 'live', recording ? 'rec' : 'ok');
}

// The window controls. "mode" and the seconds value live in the data layer so
// both renderers and a reload agree; app.js only mirrors them.
function windowSeconds() {
  windowInput.value = manager.setWindow(windowInput.value);
  return manager.windowSeconds;
}

// The body attribute drives the CSS that hides the window field in all-time
// mode; the pre-paint script already set it for the first frame.
function syncModeChrome() {
  document.body.setAttribute('data-mode', manager.mode);
}

// Only the D3 view maps samples onto a time axis; three.js draws whatever the
// data layer already trimmed. The capability check keeps one call path.
function applyWindowToRenderer() {
  if (typeof terrain.setWindow !== 'function') return;
  terrain.setWindow(manager.mode === 'rolling' ? manager.windowSeconds : null);
}

function populateSignals(signals) {
  signalSelect.replaceChildren();
  for (const signal of signals) {
    const option = document.createElement('option');
    option.value = signal.key;
    option.textContent = `${signal.key} (${signal.unit})`;
    signalSelect.append(option);
  }
  if (signals.length) signalSelect.value = signals[0].key;
}

function bindControls() {
  signalSelect.addEventListener('change', async () => {
    await manager.setSignal(signalSelect.value);
    applyStatus('idle');
  });

  rendererSelect.addEventListener('change', () => {
    applyRenderMode(rendererSelect.value);
  });

  stackInput.addEventListener('change', () => {
    // setMaxStack clamps, so echo the value the manager actually took.
    stackInput.value = manager.setMaxStack(stackInput.value);
  });

  modeSelect.addEventListener('change', () => {
    const mode = manager.setMode(modeSelect.value);
    modeSelect.value = mode;
    syncModeChrome();
    applyWindowToRenderer();
  });

  windowInput.addEventListener('change', () => {
    // setWindow clamps: junk falls back to the default window, and the field
    // echoes whatever the manager actually took.
    windowInput.value = String(windowSeconds());
    applyWindowToRenderer();
  });

  recordButton.addEventListener('click', async () => {
    recordButton.disabled = true;
    try {
      if (manager.recordingId) await manager.stopRecording();
      else await manager.startRecording();
    } catch (error) {
      setStatus(`record failed: ${error.message}`, 'error');
      return;
    } finally {
      recordButton.disabled = false;
    }
    applyStatus('idle');
  });
}

async function getJSON(url) {
  const response = await fetch(url, { headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error(`${url} -> ${response.status}`);
  return response.json();
}

async function main() {
  const signals = await getJSON('/api/signals');
  populateSignals(signals);

  manager = new DataManager({
    terrain,
    signals,
    onStatus: applyStatus,
  });
  window.dataManager = manager; // devtools console, and the e2e probe

  // The manager already read the persisted mode and window; show what it took
  // so a reload looks like the last session.
  modeSelect.value = manager.mode;
  windowInput.value = String(manager.windowSeconds);
  syncModeChrome();
  applyWindowToRenderer();

  bindControls();

  const sessions = await manager.hydrate();
  manager.connect();
  applyStatus(manager.offline ? 'disconnected' : 'connected');

  if (!sessions.length) setStatus('no recordings yet', 'idle');
}

main().catch((error) => {
  setStatus(`failed to load: ${error.message}`, 'error');
  console.error(error);
});
