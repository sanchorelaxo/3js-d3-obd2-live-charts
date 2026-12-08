# obd-dashboard

A local, single-user, real-time 3D "terrain/landscape" dashboard for OBD-II
data: time runs along one axis, the selected signal (RPM, speed, engine load)
is the terrain height, and every recording session is one slice stacked along
Z, labeled with its start timestamp. One FastAPI process owns the OBD link,
streams samples over `/ws`, persists recordings to Mongo, and serves a vanilla
three.js frontend from `server/static/`. See `docs/specs/obd-dashboard.md` for
the design and `docs/superpowers/plans/` for the implementation plan.

## Requirements

- Python 3.12 (`uv` manages it; pinned in `.python-version`)
- podman with a Mongo 7 image
- the OBD dongle over Bluetooth (optional: the server runs without a car)

## Setup

```bash
uv sync                      # creates .venv and installs deps
uv run pytest                # the test suite
```

`vendor/spp.py` and `vendor/obd/` are byte-for-byte copies of the working
headless probe at `/home/rjodouin/Documents/git/pyobd`; refresh them with
`cp`/`rsync`, do not edit them. The python-OBD fork uses absolute imports, so
`vendor/__init__.py` puts `vendor/` on `sys.path` and application code imports
it as `obd` (never as `vendor.obd` — that would be a second module instance
with its own `OBDStatus` enum).

## Mongo

The dashboard uses its own container and database. Do not reuse
`ariadne-mongo` (that belongs to nosm-verse).

```bash
podman run -d --name obd-dashboard-mongo -p 127.0.0.1:27018:27017 mongo:7
```

Database `obd_dashboard` on `mongodb://127.0.0.1:27018`.

## Run

```bash
uv run uvicorn server.app:app --host 127.0.0.1 --port 9000
# open http://127.0.0.1:9000
```

## Note on this shell

This environment exports a `PYTHONPATH` pointing at a Hermes Python 3.14
venv. It shadows the project's dependencies (a stale `numpy` breaks `pint`),
so run the tools with the variable cleared:

```bash
env -u PYTHONPATH uv run pytest
```
