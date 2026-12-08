"""The app must stream on its own, and it must survive having no car.

`server.session.run()` is already tested in isolation. What is untested until
now is who *starts* it: the app's lifespan. These tests drive the real app with
an injected sampler factory, which is exactly the seam the production code uses
for `scripts.feed.FeedSampler` and for the Bluetooth retry.
"""

import inspect
import time

from fastapi.testclient import TestClient

from scripts.feed import FeedSampler
from server.app import create_app
from server.session import SessionManager


def _wait_for(predicate, timeout=5.0, step=0.02):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(step)
    return predicate()


def _at_least(count, fetch):
    """Poll `fetch()` until it returns a list of at least `count` items."""

    def ready():
        items = fetch()
        return items if len(items) >= count else None

    return _wait_for(ready)


def test_the_lifespan_streams_samples_with_no_car(db):
    app = create_app(db=db, sampler_factory=FeedSampler, interval_s=0.02, retry_s=0.02)

    with TestClient(app) as client:
        started = client.post("/api/sessions/start")
        assert started.status_code == 200
        session_id = started.json()["id"]

        samples = _at_least(
            2, lambda: client.get(f"/api/sessions/{session_id}/samples").json()
        )
        assert samples is not None and len(samples) >= 2, samples
        assert all(set(point) == {"ts", "value"} for point in samples)
        assert client.get("/api/sessions/active").json()["id"] == session_id


def test_the_websocket_receives_frames_the_lifespan_produced(db):
    app = create_app(db=db, sampler_factory=FeedSampler, interval_s=0.02, retry_s=0.02)

    with TestClient(app) as client, client.websocket_connect("/ws") as ws:
        first = ws.receive_json()
        assert first["type"] == "status"
        assert first["state"] == "connected"

        frames = [ws.receive_json() for _ in range(6)]
        samples = [frame for frame in frames if frame["type"] == "sample"]
        assert samples, frames
        assert samples[0]["rpm"] is not None


def test_a_sampler_that_cannot_connect_does_not_take_the_app_down(db):
    attempts = []

    def broken_factory():
        attempts.append(1)
        raise RuntimeError("no adapter on rfcomm0")

    app = create_app(db=db, sampler_factory=broken_factory, interval_s=0.02, retry_s=0.02)

    with TestClient(app) as client:
        # the API and the static dashboard come up regardless
        assert client.get("/api/signals").status_code == 200
        assert client.get("/").status_code == 200

        with client.websocket_connect("/ws") as ws:
            frame = ws.receive_json()
            assert frame["type"] == "status"
            assert frame["state"] == "disconnected"
            assert "rfcomm0" in frame["detail"]

        # and it keeps trying instead of giving up on the first failure
        assert _wait_for(lambda: len(attempts) >= 3)


def test_shutdown_closes_the_open_recording(db):
    app = create_app(db=db, sampler_factory=FeedSampler, interval_s=0.02, retry_s=0.02)

    with TestClient(app) as client:
        session_id = client.post("/api/sessions/start").json()["id"]
        samples = _at_least(
            2, lambda: client.get(f"/api/sessions/{session_id}/samples").json()
        )
        assert samples is not None and len(samples) >= 2, samples

    # the lifespan's finally block closed it: a restart finds nothing open
    assert SessionManager(db).active() is None


def test_a_recording_spans_a_dropped_connection(db):
    """A drive can be hours long. Losing the adapter must not split the session."""
    produced = {"runs": 0}

    class DropAfterThree:
        """Plays three samples, then the link is gone until the next connect."""

        def iter_samples(self, interval_s=0.02):
            for index in range(3):
                yield {"rpm": 1000.0 + index, "speed": 10.0, "load": 20.0}

        def close(self):
            # the link is already gone; closing must stay harmless
            return None

    def factory():
        produced["runs"] += 1
        return DropAfterThree()

    app = create_app(db=db, sampler_factory=factory, interval_s=0.0, retry_s=0.02)

    with TestClient(app) as client:
        session_id = client.post("/api/sessions/start").json()["id"]

        # three samples, a drop, three more: the second run appends to the same one
        samples = _at_least(
            6, lambda: client.get(f"/api/sessions/{session_id}/samples").json()
        )
        assert samples is not None and len(samples) >= 6, samples
        assert produced["runs"] >= 2
        assert client.get("/api/sessions/active").json()["id"] == session_id
        assert len(client.get("/api/sessions").json()) == 1

    # and the shutdown is still what ends it
    assert SessionManager(db).active() is None


def test_the_factory_needs_no_arguments_so_uvicorn_can_build_it():
    """`uvicorn --factory server.app:create_app` must work with no env at all."""
    signature = inspect.signature(create_app)

    for name, parameter in signature.parameters.items():
        assert parameter.default is not inspect.Parameter.empty, name


def test_uvicorn_resolves_the_server_app_entry_point_as_a_factory(monkeypatch):
    """`uvicorn server.app:app --factory` must find app() and build the app.

    The README's run command is only correct if uvicorn itself can resolve the
    dotted target; asserting on create_app's signature does not prove that.
    """
    import uvicorn
    from fastapi import FastAPI

    from server import app as app_module

    built = []

    def fake_create_app():
        built.append(1)
        return FastAPI()

    # app() looks create_app up on its own module at call time
    monkeypatch.setattr(app_module, "create_app", fake_create_app)

    config = uvicorn.Config(
        "server.app:app", factory=True, lifespan="off", proxy_headers=False
    )
    config.load()
    resolved = config.loaded_app

    assert isinstance(resolved, FastAPI)
    assert built == [1], "uvicorn did not call the factory target"

