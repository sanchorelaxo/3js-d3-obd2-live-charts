// Bootstrap: build the scene, hydrate the stored sessions, then keep it live.
//
// The DOM lives here and only here. DataManager owns the HTTP/WebSocket
// conversation and the terrain; this file binds the three controls to it and
// turns frames into a status line.

import { Dashboard3D } from './dashboard.js';
import { DataManager } from './data.js';

const canvas = document.getElementById('scene');
const statusEl = document.getElementById('status');
const signalSelect = document.getElementById('signal');
const stackInput = document.getElementById('max-stack');
const recordButton = document.getElementById('record');

const dashboard = new Dashboard3D(canvas);
window.dashboard = dashboard; // devtools console, and the e2e hook

let manager = null;

function setStatus(text, tone) {
  statusEl.textContent = text;
  statusEl.dataset.tone = tone || '';
}

function applyStatus(state) {
  if (!manager) return;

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

  stackInput.addEventListener('change', () => {
    // setMaxStack clamps, so echo the value the manager actually took.
    stackInput.value = manager.setMaxStack(stackInput.value);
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
    terrain: dashboard.terrain,
    signals,
    onStatus: applyStatus,
  });
  window.dataManager = manager; // devtools console, and the e2e probe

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
