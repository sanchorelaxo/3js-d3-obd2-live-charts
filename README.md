# 3js-d3-obd2-live-charts

A local, single-user, real-time 3D "terrain/landscape" dashboard for OBD-II
data: time runs along one axis, the selected signal (RPM, speed, engine load)
is the terrain height, and every recording session is one slice stacked along
Z, labeled with its start timestamp. One FastAPI process owns the OBD link,
streams samples over `/ws`, persists recordings to Mongo, and serves a vanilla
three.js frontend from `static/` (a sibling of `server/`, mounted at `/`). See
`docs/specs/obd-dashboard.md` for the design and
`docs/superpowers/plans/` for the implementation plan.

## Screenshots

The same six recorded sessions, once per renderer (all-time mode, RPM):

![three.js terrain: one ribbon per session, stacked in perspective, each labelled with its start time](docs/images/threejs-terrain.png)

![d3 bands: one filled band per session, stacked newest at the bottom, with a shared percent axis](docs/images/d3-bands.png)

`three` is the WebGL terrain and the default; `d3` draws the same sessions as
flattened SVG bands. Both read the one `DataManager`, so the same recording
appears in either mode, and each mode's switch is described under
[Renderer](#renderer).

## Requirements

- Python 3.12 (`uv` manages it; pinned in `.python-version`)
- podman with a Mongo 7 image
- the OBD dongle over Bluetooth (optional: the server runs without a car)

## Setup

```bash
uv sync                      # creates .venv and installs deps
uv run pytest                # the test suite (needs the Mongo container)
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
# later runs: podman start obd-dashboard-mongo
```

Database `obd_dashboard` on `mongodb://127.0.0.1:27018`. Override with
`OBD_MONGO_URI` / `OBD_MONGO_DB` when you want a throwaway database.

## Run

`server.app:app` is a factory, so uvicorn needs `--factory`:

```bash
# no car, synthetic samples (the whole dashboard is exercisable headlessly)
env -u PYTHONPATH OBD_FEED=1 uv run uvicorn server.app:app --factory \
  --host 127.0.0.1 --port 9000
# open http://127.0.0.1:9000
```

- `OBD_FEED=1` streams `scripts/feed.py`'s sine/step waveform instead of the
  Bluetooth sampler.
- `OBD_MAC=AA:BB:CC:DD:EE:FF` streams the real car (1 Hz by default,
  `OBD_INTERVAL_S` to change it; a missing adapter is retried, not fatal).
- neither set: the API and the recorded history are served, with a single
  `disconnected` status frame saying there is no link.

The lifespan starts and stops the stream; it also ends any open recording on
shutdown. A dropped adapter does not end a recording: the next connection
appends to the same session, because a drive can span many connections.

### Feed script on its own

To see the synthetic waveform without starting the server:

```bash
env -u PYTHONPATH uv run python -m scripts.feed --ticks 12
```

### Browser check

After the server is up, open `http://127.0.0.1:9000`, press **record**, and
wait a couple of ticks. The terrain draws one slice per recording, so with a
fresh database it stays empty until recording starts. In the devtools console:

```js
dashboard.terrain.vertexCount   // > 0 once a recording has a few ticks
```

That is the end-to-end proof: served static files, live `/ws` frames and
persistence, read from a real WebGL page.

### End-to-end script

With the server running (`OBD_FEED=1` for no car), this checks the API, the
served page, the WebSocket frames and the persisted series, then exits 0:

```bash
env -u PYTHONPATH uv run python scripts/e2e.py
```

It deletes the recording it created (unless one was already open, which it
leaves alone).

## Start / stop

`start.sh` and `shutdown.sh` bring the whole stack up and down in one step:
Mongo, the OBD link, uvicorn, and the dashboard page in your browser.

```bash
./start.sh              # real car (OBDLink MX+ at the MAC inside the script)
./shutdown.sh           # stop the server and Mongo

OBD_FEED=1 ./start.sh            # no car: synthetic waveform
OBD_MAC= ./start.sh              # no car, no link: history only
OBD_MAC=AA:BB:CC:DD:EE:FF ./start.sh          # a different dongle
OBD_NO_BROWSER=1 ./start.sh      # start but do not open a browser
OBD_KEEP_MONGO=1 ./shutdown.sh   # stop the server, leave Mongo up
```

The server opens the Bluetooth link itself (so there is no separate BT step),
and the scripts clear this shell's `PYTHONPATH` for you. They are idempotent:
`start.sh` against an already-running server just reopens the page, and
`shutdown.sh` is safe to run twice. Runtime state (pid + log) lives in `run/`,
which is gitignored.

## Renderer

The frontend draws the same recorded sessions two ways, and both draw the same
thing: a time series. The default is `three`, the WebGL terrain. The alternate
is `d3`, the same sessions as flattened SVG bands. In either mode there is one
band per recording session, x is the position along that session's sample axis
(0% to 100% of the recording, left to right), y is the signal value normalized
inside that band, and the bands stack newest-at-the-bottom with no overlap, so
the newest drive is the front/bottom band and older drives recede upward. The
fill color comes from the session's mean value through the same blue-to-red
ramp the terrain height uses, so a drive maps to the same color family in both
renderers. (The d3 view used to be a KDE ridgeline/joyplot, which plotted a
different shape for the same data — value along x, kernel density along y — and
therefore disagreed with the terrain. It is gone.) D3 itself is vendored and
pinned at `static/js/vendor/`, so the dashboard stays fully offline.

Both renderers share one value normalization (`normalizeValue` in
`static/js/d3project.js`) and one fitted domain (`static/js/domain.js`), so the
same sessions produce the same numbers in either mode: the terrain vertex
height, each d3 band height, the axis, and the fill color are all normalized
over the one fitted window (min and max over the visible samples, expanded to
nice ticks with about 4% padding and a minimum span so a single sample cannot
collapse the axis), clamped to the sensor range as an outer bound. A session's
mean therefore lands on the same point of the blue-to-red ramp and its tallest
point sits at the same height whether you are looking at the WebGL terrain or
the D3 bands. `domain.js` exports `fitDomain(values, sensorRange, options)`
(used by both renderers) plus the low-level `niceDomain` and `tickStep`
helpers; `d3project.js` exports `bandLayout(count, height)` (the even,
non-overlapping band slots, slot 0 at the bottom) and
`maxFraction(pointLists, domain)` (the largest normalized value, the number
`debug().heights` reports). The domain is recomputed in `build`, `trim`,
`setRange`, and whenever a live slice grows — it is closed over the visible
sample values, not carried as a second copy of the data. Both renderers also
expose the same `window.dashboard = { renderer, terrain, debug() }` hook, so a
browser check can compare `debug().domain`, `debug().sessions`, and
`debug().heights` across modes without knowing which renderer is up.

Both renderers draw the controls as a slim horizontal toolbar, so no band,
axis, or label ever sits underneath them.

- URL param: `?render=d3` or `?render=three`.
- Persisted in `localStorage` under the key `obd.render` (default `three`,
  so existing links and the e2e hook are unchanged).
- The HUD has a `renderer` select next to `signal` to switch modes, and its
  hint depends on the renderer (`one band per recording · signal value over
  time` in d3; orbit/scroll is three.js only).

The same toolbar carries how much history to show:

- `mode`: `all-time` (the whole recording, the default) or `rolling`.
- `window`: the seconds a rolling window keeps, 5 to 86400 (default 60). The
  field is hidden in `all-time`, and a typed value outside its range is clamped
  to the nearest bound (a non-positive or junk value falls back to the default)
  rather than emptying the chart.
- Persisted under `obd.mode` and `obd.windowSeconds`. Both writes are best
  effort: the view is republished first, so a browser that refuses to store
  (a private window, a full quota) still shows the change.
- In `rolling`, each session is trimmed to its own last `window` seconds — no
  shared wall clock — and the d3 axis counts back from that session's newest
  sample. Lowering `max slices` and then changing either control keeps the
  limit; the data layer trims after every republish.

The `d3` mode is the offline/renderer-light fallback; both modes read the
same `DataManager`, so recorded history and the live recording appear in
either. In `d3` mode the open recording's band is recomputed from its
accumulating samples on each update, so its shape and color visibly change
while a drive runs.

## Note on this shell

This environment exports a `PYTHONPATH` pointing at a Hermes Python 3.14
venv. It shadows the project's dependencies (a stale `numpy` breaks `pint`),
so run the tools with the variable cleared:

```bash
env -u PYTHONPATH uv run pytest
```
