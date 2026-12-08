# OBD 3D Terrain Dashboard

Status: design doc (spec) — produced by brainstorming, drives the implementation plan.

## Intent

A real-time 3D "terrain/landscape" dashboard for OBD-II data. Time runs along
one axis, the signal value is the height of the terrain, and each *recording
session* (started and stopped with a record button) is stacked along the Z axis
so you can see every drive you captured as a slice, labeled with its start
timestamp.

Built on two references:

- Server-side API pattern: `kleinpanic/obd-dashboard` `server.py`
  (FastAPI + WebSocket `/ws` + REST `/api/*` + python-OBD), but Mongo instead of
  kleinpanic's in-memory/session-stats storage.
- 3D technique: the plainenglish.io article "Building Interactive 3D Dashboards
  with Three.js" — `Dashboard3D` scene + `DataManager` WebSocket stream +
  `TerrainVisualizer` (a `PlaneGeometry` whose vertices are displaced by data
  value and colored blue-to-red).

## Goals

1. Live 3D terrain for THREE signals to start: engine RPM, vehicle speed,
   engine load (absolute %). A select list chooses which signal the terrain
   shows; more signals can be added later without touching the scene code.
2. Each recording session (started and stopped with the record button) becomes
   one terrain slice on the Z axis, labeled with its start timestamp.
3. A settings control sets the maximum number of sessions stacked on Z
   (integer; older slices drop off when the limit is hit).
4. The current recording's terrain updates in real time as samples stream in.
5. History persists in Mongo: every sample is stored, so historical sessions
   re-render from the backend instead of being held in browser memory.

## Non-goals

- No DTC / readiness / freeze-frame diagnostics in the dashboard. That is the
  car-use skill's job (obd_probe). This dashboard is a viewer, not a diagnostic.
- No multi-user, no remote access, no auth. Local single-user tool.
- No VR / sensor fusion / spatial map. The terrain is a visualization of scalar
  time series, not a 3D model of the car or road.

## Anti-goals

- A fragile Bluetooth link must NOT take the whole dashboard down. The server
  keeps serving the REST API and the frontend even when the car disconnects; the
  WebSocket stream just goes quiet (or emits a `status` message).
- No over-engineering: one process, one deploy, one database. Do not split the
  probe and the server into separate daemons until measured pain forces it.
- No spamming Mongo: one document per tick is fine (sampling is ~1 Hz), but no
  per-signal burst writes and no indexes that never get used.

## Constraints

- Data source is `/home/rjodouin/Documents/git/pyobd`: a working headless OBD
  probe that connects over userspace Bluetooth RFCOMM via `spp.py` and a
  vendored (forked) `python-OBD`. This dashboard reuses `spp.py` and the
  vendored `obd/` package — it does not reimplement the Bluetooth layer.
- OBDLink MX+ MAC `00:04:3E:8A:3D:80` (RFCOMM 1) is the preferred dongle;
  generic `00:0D:18:00:00:01` (RFCOMM 16) as fallback. Config
  `~/.car-use/obd-probe.conf` holds `timeout=2`, `baud=38400`, `fast=off`.
- Mongo 7 runs in podman. Do NOT reuse the `ariadne-mongo` container (that is
  the nosm-verse database). Spin up a separate container for this project.
- Python 3.12, dependency-managed with `uv`.

## Approaches considered

1. Single-process FastAPI server that owns the OBD connection, streams samples
   over WebSocket, persists to Mongo, and serves the three.js frontend as
   static files. (kleinpanic's shape.) **Chosen.**
2. Two-process: a probe daemon writing Mongo, and a separate read-only server
   serving API + frontend. Chosen only as an escalation path if Bluetooth
   proves too flaky in-process and we need to isolate the radio from the web
   server.

## Decisions

- New repo at `/home/rjodouin/Documents/git/obd-dashboard`.
- Vendored into this repo: `spp.py` and the `obd/` package from the pyobd
  checkout, so the dashboard is self-contained.
- Mongo: separate podman container, DB `obd_dashboard`, host port 27018 (avoids
  `ariadne-mongo` on 27017).
- Sampling rate: 1 Hz default, configurable.
- Z-axis session semantics: **manual recording** — a record button starts a new
  `session` (inserts the document and returns its id) and a stop button sets its
  `ended_at`. Live data streams regardless of recording; samples are only
  persisted under an active recording. A Bluetooth disconnect while recording
  auto-stops the session so nothing is left open-ended.

## Data model (owned by the `mongodb` profile)

Database `obd_dashboard`.

- `sessions` — one document per recording session:
  `{_id, started_at, ended_at}`.
- `samples` — one document per tick:
  `{_id, session_id, ts, rpm, speed, load}` where each signal is `float | null`
  (null = not available that tick).

The `mongodb` profile owns the final schema: collection/embed decisions,
indexes (expected: `samples` on `(session_id, ts)`), and a validation/seed
script. The backend implements persistence against whatever the schema spec
says. See the plan, Task 3.

## Signal definitions

These are the contract the frontend relies on to scale the terrain height.

| key    | unit  | display range | note |
|--------|-------|---------------|------|
| rpm    | RPM   | 0..7000       | engine speed |
| speed  | km/h  | 0..200        | vehicle speed |
| load   | %     | 0..100        | absolute engine load |

The REST API returns this table (`/api/signals`) so the frontend normalizes
each signal's height against its own range. Adding a signal = adding one entry
here, one read in the sampler, one field in the sample document.

## API contract

REST (JSON):

- `GET /api/signals` → `[{key, unit, min, max}, ...]` (the table above).
- `GET /api/sessions` → `[{id, started_at, ended_at}, ...]` newest first,
  capped by the configured max-stacked-sessions default.
- `GET /api/sessions/{id}/samples?signal=rpm` → `[{ts, value}, ...]` time
  series for one session, ordered ascending.
- `POST /api/sessions/start` → `{id, started_at}` — begins a recording.
- `POST /api/sessions/{id}/stop` → `{id, started_at, ended_at}` — ends one.
- `GET /api/sessions/active` → `{recording: bool, id, started_at}` — current
  recording state (or none).

WebSocket (`/ws`):

- `{"type": "sample", "session_id": ..., "ts": ..., "rpm": ..., "speed": ..., "load": ...}`
  — emitted on every tick for the live (current) session.
- `{"type": "status", "state": "connected" | "disconnected"}` — connection
  state, so the frontend can show "car offline" without crashing.

Static: `/` serves the three.js dashboard.

## Frontend requirements (owned by the `threejs` profile)

- Vanilla three.js, no bundler, static files served by FastAPI.
- One `PlaneGeometry` per session, displaced by the selected signal's value
  (normalized to that signal's range), stacked along Z with the latest session
  nearest the camera; each slice labeled with its start timestamp.
- Vertex color blue-to-red by height (article's `heightToColor`).
- `OrbitControls` to rotate/zoom the terrain.
- A select list of signals (rpm/speed/load) that swaps which signal drives the
  terrain height; an integer input for max stacked sessions.
- A record/stop button toggles recording via `/api/sessions/start` and
  `/api/sessions/{id}/stop`, with a visible recording indicator; starting a
  recording adds a new front-most slice.
- Live update: while recording, the current session's terrain grows as `/ws`
  `sample` messages arrive (batched, not per-message redraw — the article's
  buffering approach).
- Historical sessions hydrate from `/api/sessions` + `/api/sessions/{id}/samples`.

## Execution model

The plan is subagent-driven. Assignment:

- `threejs` profile — the entire 3D frontend (scene, terrain, live/UI, REST+WS
  client). It owns three.js implementation details within the contract above.
- `mongodb` profile — the Mongo schema/data-model design (collections, indexes,
  validation script). It owns the schema; the default profile implements the
  pymongo code against it.
- `default` profile — repo scaffold, OBD sampler, session manager + persistence,
  REST + WebSocket, static serving, integration, and end-to-end verification.