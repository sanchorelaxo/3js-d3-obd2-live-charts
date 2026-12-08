"""Application factory.

One process, one deploy, one database: the API, the WebSocket stream, and the
static dashboard all live in this app. Task 7 mounts the WebSocket endpoint and
the static files here.
"""

import os

from fastapi import FastAPI
from pymongo import MongoClient

from server.api import router as api_router
from server.schema import ensure_schema
from server.session import SessionManager

DEFAULT_URI = "mongodb://127.0.0.1:27018"
DEFAULT_DATABASE = "obd_dashboard"
DEFAULT_MAX_SESSIONS = 10


def create_app(db=None, max_sessions=None, uri=None, database=None, manager=None):
    """Build the app. Passing `db` (a pymongo Database) skips the connection."""
    app = FastAPI(title="OBD 3D dashboard")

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
    app.include_router(api_router)
    return app
