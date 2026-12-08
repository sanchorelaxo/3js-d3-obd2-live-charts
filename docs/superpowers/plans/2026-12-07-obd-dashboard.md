# Implementation Plan: OBD 3D Terrain Dashboard

Spec: docs/specs/obd-dashboard.md
Execution method: subagent-driven (superpowers).

## Profile assignment (delegation map)

| Task | Profile / bot |
|------|---------------|
| 1  Repo scaffold + vendoring        | default |
| 2  Mongo container + database       | default |
| 3  Mongo schema design + validation | **mongodb** |
| 4  OBD sampler module               | default |
| 5  Session manager + persistence    | default |
| 6  REST API                         | default |
| 7  WebSocket live stream            | default |
| 8  three.js scene + terrain         | **threejs** |
| 9  three.js live updates + UI       | **threejs** |
| 10 Integration + end-to-end         | default |

Dispatch note: Tasks 3, 8, 9 are delegated to the `mongodb` and `threejs`
profiles respectively via the kanban dispatcher (`assignee` set to the profile
name). The reason is real: those profiles carry specialist skills and working
styles (the `threejs` profile owns scene implementation details; the `mongodb`
profile owns schema/index design). Every other task runs in the `default`
profile, either natively or as a `delegate_task` subagent.

## Dependency order

      1 ──► 2 ──► 3 ──► 5 ──► 6 ──► 7 ──► 10
                  │
      1 ──► 4 ───┘
      1 ──────────────► 8 ──► 9 ──► 10
            (8/9 depend only on the spec's API contract, so they can run in
             parallel with 4-7 against a mock data source.)

## Tech stack

Python 3.12 (uv), FastAPI, uvicorn, pymongo, vendored `spp.py` + `obd/`,
vanilla three.js (three.module.js, no bundler), pytest for backend tests.

---

## Task 1 — Repo scaffold + vendoring

Assignee: default

Create the project skeleton and bring in the OBD plumbing from the pyobd
checkout so the repo is self-contained.

Files/dirs:

- `pyproject.toml` — deps: fastapi, uvicorn[standard], pymongo; dev: pytest.
- `.venv/` — created with `uv`.
- `server/` — the FastAPI app (empty package, created here).
- `server/static/` — the frontend home (empty; populated by the threejs tasks).
- `vendor/spp.py` — copied verbatim from
  `/home/rjodouin/Documents/git/pyobd/spp.py`.
- `vendor/obd/` — copied verbatim from the pyobd checkout's vendored
  `python-OBD` package.
- `README.md` — one paragraph: what this is, how to run, how Mongo is launched.

Checks: `uv sync` succeeds; `python -c "import vendor.spp"` does not error;
`git status` shows the vendor files (committed, so a fresh clone can run).

## Task 2 — Mongo container + database

Assignee: default

Stand up a dedicated Mongo for this project (NOT `ariadne-mongo`).

- `podman run -d --name obd-dashboard-mongo -p 27018:27017 mongo:7`.
- Confirm `127.0.0.1:27018` answers a ping.
- Create database `obd_dashboard` (no collections yet — Task 3 defines them).

Checks: `podman ps` shows `obd-dashboard-mongo` running;
`python -c "import pymongo; c=pymongo.MongoClient('mongodb://127.0.0.1:27018'); print(c.admin.command('ping'))"`
prints `{'ok': 1.0}`.

## Task 3 — Mongo schema design + validation

Assignee: **mongodb** (delegated)

Design the schema for `obd_dashboard`, then produce a validation script the
backend can run to confirm it is correct.

Deliverables:

- `docs/specs/mongo-schema.md` — final schema: `sessions` and `samples`
  collections, field types, index list (expected start: `samples(session_id,
  ts)` unique or non-unique as appropriate), and the access patterns each index
  serves (hydration of a session's time series; list of recent sessions).
- `scripts/validate-schema.js` (mongosh) or a `scripts/seed.py` that creates the
  collections/indexes and inserts a tiny sample, then asserts the design.

The backend (Task 5) implements pymongo writes/reads against this document.
No further changes to the schema without going back to this profile.

Acceptance: running the validation script against
`mongodb://127.0.0.1:27018/obd_dashboard` exits clean and the indexes show in
`db.samples.getIndexes()`.

## Task 4 — OBD sampler module

Assignee: default

Wrap the pyobd connection into a continuous sampler that reads RPM, speed, and
engine load on an interval and yields sample dicts. Reuse `spp.py` + `vendor/obd`;
do not reimplement Bluetooth.

- `server/sampler.py`:
  - `class Sampler` — `connect(mac)` opens the RFCOMM link via `vendor.spp` and
    hands the socket to the vendored `obd` connection; `close()` tears it down.
  - `iter_samples(interval_s=1.0)` — generator yielding
    `{"rpm": float|None, "speed": float|None, "load": float|None}` at the
    interval; maps each signal to None on read failure/timeout, never raises.
  - Signal query mapping to the vendored `obd.commands` (RPM, SPEED, ENGINE_LOAD).
- Unit-test with a fake RFCOMM + fake `obd` connection (no real car): assert
  the generator yields one dict per interval, asserts None on a failed read,
  and stops cleanly on a generator exit.

Checks: `pytest test_sampler.py` green; module imports against `vendor/`.

## Task 5 — Session manager + persistence

Assignee: default

Own recording lifecycle and write samples to Mongo per Task 3's schema. Live
data always streams; persistence is gated by an active recording.

- `server/session.py`:
  - `class SessionManager` — `start_session()` inserts a `sessions` doc and
    returns its id; `stop_session(id)` sets `ended_at`; `active()` returns the
    current recording or None. Only one active recording at a time; a second
    `start` while one is live returns the existing id (idempotent).
  - `async def run(manager, sampler, ws_broadcast)`: loop `iter_samples`; on
    each tick, always forward the sample to WebSocket handlers, but insert a
    `samples` doc only while a session is active. On Bluetooth disconnect,
    auto-stop the active session. Never lets a Bluetooth or Mongo error kill
    the loop — it emits a `status` and keeps the API alive.
- Persistence uses one insert per tick (1 Hz) — no batching needed at this rate.

Checks: integration test with a fake sampler over a real podman Mongo: run N
ticks with no recording (assert 0 `samples` docs), start a session, run M
ticks (assert M sample docs), stop, run K more (assert no new docs), and
assert `sessions.ended_at` is set after stop.

## Task 6 — REST API

Assignee: default

Expose the API contract from the spec.

- `server/api.py`, mounted in `server/app.py` (`create_app()` factory):
  - `GET /api/signals` → the signal table (from a small `server/signals.py`).
  - `GET /api/sessions` → recent sessions, newest first, capped.
  - `GET /api/sessions/{id}/samples?signal=rpm` → `[{ts, value}]` ascending.
  - `POST /api/sessions/start` → `{id, started_at}`; `POST
    /api/sessions/{id}/stop` → `{id, started_at, ended_at}`; `GET
    /api/sessions/active` → current recording or none.
- `server/signals.py` — the table from the spec (key/unit/min/max) as the
  single source the sampler, API, and frontend all reference.

Checks: pytest against a fake Mongo client (no live DB): each endpoint returns
the documented shape; a bad `signal` key returns 400; an unknown session id
returns 404.

## Task 7 — WebSocket live stream

Assignee: default

- `server/ws.py` — `/ws` endpoint: on connect, register the handler; broadcast
  `{type: "sample", ...}` per tick and `{type: "status", ...}` on connect/
  disconnect. A `broadcast()` callable is what Task 5's run loop calls.
- Static serving wired here too: `app.mount("/", StaticFiles(static_dir))`.

Checks: pytest with `fastapi.testclient.TestClient` websocket: after pushing a
fake sample through `broadcast()`, the connected test client receives the
`sample` frame; a status frame arrives on a synthetic disconnect.

## Task 8 — three.js scene + terrain

Assignee: **threejs** (delegated)

Build the static three.js scene per the spec's frontend requirements. The
`threejs` profile owns implementation detail; the contract it must satisfy:

- `server/static/` contains a `index.html` + JS entry that renders a
  `Dashboard3D` scene: WebGLRenderer, PerspectiveCamera, ambient+directional
  light, OrbitControls.
- `TerrainVisualizer`: a `PlaneGeometry` per session, vertices displaced by the
  selected signal's value normalized to its range (from `/api/signals`), vertex
  color blue-to-red by height, one slice per session stacked along Z with the
  latest nearest the camera, each labeled with its start timestamp.
- No bundler; static files served by FastAPI under `/`.

Acceptance: opening `http://127.0.0.1:9000` with a seeded Mongo (or a mock)
renders N terrain slices corresponding to N sessions, rotated/zoomable via
OrbitControls, with timestamp labels visible.

## Task 9 — three.js live updates + UI

Assignee: **threejs** (delegated)

Wire the scene to the backend and add the controls.

- Data hyper: `DataManager` consumes `/ws` for the live session and
  `/api/sessions` + `/api/sessions/{id}/samples` to hydrate historical slices;
  batched redraws (no per-message geometry rebuild).
- Select list of signals (rpm/speed/load) swaps the height signal; integer
  input for max stacked sessions (older slices drop when exceeded).
- A record/stop button toggles recording via the start/stop endpoints, with a
  visible recording indicator; starting a recording adds a new front-most
  slice that then grows live.
- While recording, the current session's terrain grows live as samples arrive;
  a `status` `disconnected` shows a "car offline" state without clearing
  history.

Acceptance: with a simulated feed (Task 10's harness), the terrain updates in
real time, switching the select rebuilds all slices for the chosen signal
(with correct per-signal height normalization), the max-stack setting drops
the oldest slice, and the record button starts a persisted slice and stop
finalizes it.

## Task 10 — Integration + end-to-end

Assignee: default

Prove the whole path without a car.

- A small `scripts/feed.py` simulates the sampler (a sine/step RPM, speed,
  load) written to Mongo and/or broadcast, so the frontend can be exercised
  headlessly.
- Run: start Mongo, start the server, drive `feed.py`, then verify:
  - `/api/signals` / `/api/sessions` / samples endpoint return correct data;
  - the served `index.html` loads and the WebSocket delivers `sample` frames;
  - a headless check (the `threejs` profile's browser harness) confirms the
    terrain is non-empty (vertex count > 0) after a few ticks.
- Update `README.md` with the exact run commands (podman start → uvicorn →
  open browser).

Acceptance: the e2e script exits 0 and the terrain renders from a cold start
with no car present.

## Out of scope (explicit)

- Fixing Bluetooth / the probe (it already connects).
- DTC/readiness/freeze-frame diagnostics.
- Auth, multi-user, remote access.
- Escalation to two-process (probe daemon + server) — only after measured pain.