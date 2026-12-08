"""End-to-end check against a running server: prove the whole path with no car.

Start the server with the synthetic feed first (see README), then:

    env -u PYTHONPATH uv run python scripts/e2e.py

It checks the HTTP API, the served dashboard, the WebSocket sample frames and
the persisted time series, and exits 0 only when all of it holds. The one thing
it cannot check is the browser: `window.dashboard.terrain.vertexCount` needs a
real WebGL context, so the README's browser step stays a human/harness step.

The recording this script opens is deleted again (samples included) unless it
found one already open, which it leaves exactly as it was.
"""

import argparse
import json
import sys
from contextlib import suppress

import httpx
from websockets.sync.client import connect as ws_connect

DEFAULT_URL = "http://127.0.0.1:9000"


def _fail(message):
    print(f"FAIL  {message}")
    raise SystemExit(1)


def _check(condition, message):
    if not condition:
        _fail(message)
    print(f"ok    {message}")


def _http(client, method, path, **kwargs):
    response = client.request(method, path, **kwargs)
    if response.status_code != 200:
        _fail(f"{method} {path} -> {response.status_code}: {response.text[:200]}")
    return response


def _read_samples(ws, count, timeout_s):
    """Collect `count` sample frames; a status frame first is normal."""
    samples = []
    for _ in range(count * 4):  # a reconnect status frame can interleave
        frame = json.loads(ws.recv(timeout=timeout_s))
        if frame.get("type") == "sample":
            samples.append(frame)
            if len(samples) >= count:
                return samples
    _fail(f"only {len(samples)} sample frames in {timeout_s}s, wanted {count}")
    return samples


def _cleanup(uri, database, session_id, stop):
    """Delete the recording this run created: it is synthetic data.

    `stop` is the app's stop call, used when the run failed before stopping the
    recording itself; a recording left open would hide the next run's work.
    """
    from bson import ObjectId
    from pymongo import MongoClient

    if stop is not None:
        with suppress(Exception):  # cleanup must not mask the failure
            stop()
    db = MongoClient(uri, tz_aware=True)[database]
    oid = ObjectId(session_id)
    db.samples.delete_many({"session_id": oid})
    db.sessions.delete_one({"_id": oid})
    print(f"ok    deleted the synthetic recording {session_id}")


def _check_open_recording(client, session_id, args):
    ws_url = args.url.replace("http://", "ws://").replace("https://", "wss://")
    with ws_connect(f"{ws_url}/ws") as ws:
        samples = _read_samples(ws, args.ticks, args.timeout)
    _check(
        all(frame["session_id"] == session_id for frame in samples),
        f"/ws delivered {args.ticks} sample frames for the open recording",
    )
    _check(
        all(
            isinstance(frame.get(key), (int, float))
            for frame in samples
            for key in ("rpm", "speed", "load")
        ),
        "every frame carries numeric rpm, speed and load",
    )

    series = _http(client, "GET", f"/api/sessions/{session_id}/samples").json()
    _check(len(series) >= args.ticks, f"samples endpoint returned {len(series)} points")
    _check(
        all(point["value"] is not None for point in series),
        "no null rpm values were persisted",
    )
    timestamps = [point["ts"] for point in series]
    _check(timestamps == sorted(timestamps), "points are ordered ascending by ts")

    listed = _http(client, "GET", "/api/sessions", params={"limit": 50}).json()
    _check(
        session_id in [row["id"] for row in listed],
        "the recording appears in /api/sessions",
    )


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default=DEFAULT_URL)
    parser.add_argument("--ticks", type=int, default=4)
    parser.add_argument("--timeout", type=float, default=10.0)
    parser.add_argument("--mongo", default="mongodb://127.0.0.1:27018")
    parser.add_argument("--database", default="obd_dashboard")
    parser.add_argument(
        "--keep", action="store_true", help="leave the test recording in Mongo"
    )
    args = parser.parse_args(argv)

    with httpx.Client(base_url=args.url, timeout=args.timeout) as client:
        signals = _http(client, "GET", "/api/signals").json()
        _check(
            [signal["key"] for signal in signals] == ["rpm", "speed", "load"],
            f"/api/signals returns the three keys ({len(signals)} rows)",
        )

        index = _http(client, "GET", "/")
        _check(
            '<canvas id="scene"' in index.text and "js/app.js" in index.text,
            "index.html with the scene canvas and app.js is served at /",
        )

        before = _http(client, "GET", "/api/sessions/active").json()
        started = _http(client, "POST", "/api/sessions/start").json()
        session_id = started["id"]
        created = not before["recording"]
        _check(bool(session_id), f"recording started ({session_id})")

        def stop():
            _http(client, "POST", f"/api/sessions/{session_id}/stop")

        try:
            _check_open_recording(client, session_id, args)

            if created:
                stop()
                after = _http(client, "GET", "/api/sessions/active").json()
                _check(not after["recording"], "stopping closed the recording")
            else:
                print("ok    kept the recording that was already open")
        finally:
            if created and not args.keep:
                _cleanup(args.mongo, args.database, session_id, stop)

    print("PASS  e2e: API, static dashboard, WebSocket and persistence all hold")
    return 0


if __name__ == "__main__":
    sys.exit(main())
