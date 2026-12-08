// Bootstrap: render the stored sessions as terrain slices.
// Task 9 adds the live WebSocket, the signal select, the stack limit and the
// record button.

import { Dashboard3D } from './dashboard.js';

const statusEl = document.getElementById('status');
const canvas = document.getElementById('scene');

const dashboard = new Dashboard3D(canvas);
window.dashboard = dashboard; // handy in a devtools console, and the e2e hook

function setStatus(text, tone) {
  statusEl.textContent = text;
  statusEl.dataset.tone = tone || '';
}

async function getJSON(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} -> ${response.status}`);
  return response.json();
}

async function main() {
  const signals = await getJSON('/api/signals');
  const rpm = signals.find((signal) => signal.key === 'rpm') || signals[0];
  dashboard.terrain.setRange({ min: rpm.min, max: rpm.max });

  const sessions = await getJSON('/api/sessions');
  if (!sessions.length) {
    setStatus('no sessions recorded yet', 'idle');
    return;
  }

  // /api/sessions is newest first; the terrain stacks index 0 nearest camera.
  for (const session of sessions) {
    const points = await getJSON(
      `/api/sessions/${session.id}/samples?signal=${encodeURIComponent(rpm.key)}`
    );
    dashboard.terrain.build({
      id: session.id,
      startedAt: session.started_at,
      values: points.map((point) => point.value),
    });
  }
  dashboard.invalidate();
  setStatus(`${sessions.length} session${sessions.length === 1 ? '' : 's'}`, 'ok');
}

main().catch((error) => {
  setStatus(`failed to load: ${error.message}`, 'error');
  console.error(error);
});
