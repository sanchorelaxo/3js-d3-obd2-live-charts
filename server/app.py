"""Application factory.

One process, one deploy, one database: the API, the WebSocket stream, and the
static dashboard all live in this app.

The lifespan owns the one thing that must never be fatal: the car. It starts
the sample loop in a background task, retries a dead Bluetooth link forever,
and comes up regardless -- the history you already recorded is served even when
no adapter is plugged in.
"""

import asyncio
import os
from contextlib import asynccontextmanager, suppress
from pathlib import Path

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from pymongo import MongoClient

from server.api import router as api_router
from server.schema import ensure_schema
from server.session import SessionManager
from server.session import run as run_stream
from server.ws import Hub
from server.ws import router as ws_router

DEFAULT_URI = "mongodb://127.0.0.1:27018"
DEFAULT_DATABASE = "obd_dashboard"
DEFAULT_MAX_SESSIONS = 10
DEFAULT_INTERVAL_S = 1.0
DEFAULT_RETRY_S = 2.0
STATIC_DIR = Path(__file__).resolve().parent.parent / "static"

NO_LINK = "no OBD_MAC set: serving history only"


def _resolve_factory(sampler_factory):
    """Explicit factory, else the synthetic feed, else the real OBD sampler."""
    if sampler_factory is not None:
        return sampler_factory
    if os.environ.get("OBD_FEED"):
        from scripts.feed import FeedSampler

        return FeedSampler
    from server.sampler import Sampler

    return Sampler


async def _stream_forever(app, factory, mac, interval_s, retry_s):
    """Connect, stream, and reconnect until cancelled.

    Every failure is reported as a `status` frame and then retried: a car that
    is not there yet is the normal state, not an error worth stopping for.
    """
    hub = app.state.hub
    manager = app.state.manager

    while True:
        sampler = None
        try:
            sampler = factory()
            connect = getattr(sampler, "connect", None)
            if mac and connect is not None:
                await asyncio.to_thread(connect, mac)
            await run_stream(manager, sampler, hub.broadcast, interval_s)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 -- a missing link is not fatal
            await hub.broadcast(
                {"type": "status", "state": "disconnected", "detail": str(exc)}
            )
        finally:
            close = getattr(sampler, "close", None)
            if close is not None:
                # closing twice must not raise; the first close already logged
                with suppress(Exception):
                    close()
        await asyncio.sleep(retry_s)


def _make_lifespan(factory, stream, mac, interval_s, retry_s):
    @asynccontextmanager
    async def lifespan(app):
        task = None
        if stream:
            task = asyncio.create_task(
                _stream_forever(app, factory, mac, interval_s, retry_s)
            )
        else:
            # Sampler with no MAC: nothing to connect to, so say so once and
            # leave the API and the recorded history alone.
            await app.state.hub.broadcast(
                {"type": "status", "state": "disconnected", "detail": NO_LINK}
            )
        try:
            yield
        finally:
            if task is not None:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
            # The stream never ends a recording on its own (a drive can span
            # many connections), so this is the one place a session is closed.
            manager = app.state.manager
            if manager.active() is not None:
                manager.stop_session()

    return lifespan


def create_app(
    db=None,
    max_sessions=None,
    uri=None,
    database=None,
    manager=None,
    hub=None,
    static_dir=None,
    sampler_factory=None,
    interval_s=None,
    retry_s=None,
    mac=None,
):
    """Build the app. Passing `db` (a pymongo Database) skips the connection."""
    factory = _resolve_factory(sampler_factory)
    mac = mac if mac is not None else os.environ.get("OBD_MAC")
    # An injected factory or OBD_FEED needs no adapter; a real Sampler does.
    wants_stream = (
        sampler_factory is not None or bool(os.environ.get("OBD_FEED")) or bool(mac)
    )
    interval_s = (
        interval_s
        if interval_s is not None
        else float(os.environ.get("OBD_INTERVAL_S", DEFAULT_INTERVAL_S))
    )
    retry_s = (
        retry_s
        if retry_s is not None
        else float(os.environ.get("OBD_RETRY_S", DEFAULT_RETRY_S))
    )

    app = FastAPI(
        title="OBD 3D dashboard",
        lifespan=_make_lifespan(factory, wants_stream, mac, interval_s, retry_s),
    )

    if db is None:
        client = MongoClient(
            uri or os.environ.get("OBD_MONGO_URI", DEFAULT_URI),
            tz_aware=True,
            serverSelectionTimeoutMS=3000,
        )
        db = client[database or os.environ.get("OBD_MONGO_DB", DEFAULT_DATABASE)]
        ensure_schema(db)
        app.state.client = client
    else:
        ensure_schema(db)

    if max_sessions is None:
        max_sessions = int(
            os.environ.get("OBD_MAX_SESSIONS", DEFAULT_MAX_SESSIONS)
        )

    app.state.db = db
    app.state.max_sessions = max_sessions
    app.state.manager = manager or SessionManager(db)
    app.state.hub = hub or Hub()

    app.include_router(api_router)
    app.include_router(ws_router)

    # check_dir=False: the API and the stream must come up before the
    # dashboard files exist, and a missing static tree is a 404, not a crash.
    app.mount(
        "/",
        StaticFiles(
            directory=static_dir or STATIC_DIR, check_dir=False, html=True
        ),
        name="dashboard",
    )
    return app


def app() -> FastAPI:
    """Entry point for `uvicorn server.app:app --factory`.

    A function, not a module-level object: importing this module (which every
    test does) must not open a Mongo client or read the environment.
    """
    return create_app()
