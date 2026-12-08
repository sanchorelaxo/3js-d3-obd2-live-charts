"""REST endpoints, exactly the contract in docs/specs/obd-dashboard.md.

Everything here is a thin read of Mongo plus the session manager: no business
rules live in the routes, so the API cannot drift from the recordings the run
loop writes.
"""

from bson import ObjectId
from bson.errors import InvalidId
from fastapi import APIRouter, HTTPException, Query, Request

from server.schema import SAMPLES, SESSIONS
from server.signals import DEFAULT_SIGNAL, SIGNAL_KEYS, SIGNAL_TABLE

router = APIRouter(prefix="/api")

MAX_LIMIT = 200


def _iso(value):
    return None if value is None else value.isoformat()


def _object_id(value: str) -> ObjectId:
    try:
        return ObjectId(value)
    except (InvalidId, TypeError):
        raise HTTPException(status_code=404, detail=f"no session with id {value!r}")


def _session_view(doc):
    return {
        "id": str(doc["_id"]),
        "started_at": _iso(doc["started_at"]),
        "ended_at": _iso(doc.get("ended_at")),
    }


@router.get("/signals")
def get_signals():
    """The table the frontend normalizes terrain height against."""
    return list(SIGNAL_TABLE)


@router.get("/sessions")
def get_sessions(request: Request, limit: int | None = Query(default=None, ge=1)):
    """Recent recordings, newest first, capped by the configured default."""
    configured = request.app.state.max_sessions
    cap = configured if limit is None else min(limit, configured)
    cap = max(1, min(cap, MAX_LIMIT))
    cursor = (
        request.app.state.db[SESSIONS]
        .find({})
        .sort("started_at", -1)
        .limit(cap)
    )
    return [_session_view(doc) for doc in cursor]


@router.get("/sessions/active")
def get_active(request: Request):
    """The open recording, if any. Static path: declared before /{session_id}."""
    manager = request.app.state.manager
    session_id = manager.active()
    if session_id is None:
        return {"recording": False, "id": None, "started_at": None}
    doc = request.app.state.db[SESSIONS].find_one({"_id": session_id})
    if doc is None:
        return {"recording": False, "id": None, "started_at": None}
    return {
        "recording": True,
        "id": str(doc["_id"]),
        "started_at": _iso(doc["started_at"]),
    }


@router.get("/sessions/{session_id}/samples")
def get_samples(
    request: Request,
    session_id: str,
    signal: str = Query(default=DEFAULT_SIGNAL),
):
    """One session's time series for one signal, ascending by time."""
    if signal not in SIGNAL_KEYS:
        raise HTTPException(
            status_code=400,
            detail=f"unknown signal {signal!r}; expected one of {list(SIGNAL_KEYS)}",
        )
    db = request.app.state.db
    oid = _object_id(session_id)
    if db[SESSIONS].find_one({"_id": oid}, {"_id": 1}) is None:
        raise HTTPException(status_code=404, detail=f"no session with id {session_id!r}")

    cursor = (
        db[SAMPLES]
        .find({"session_id": oid}, {"ts": 1, signal: 1, "_id": 0})
        .sort("ts", 1)
    )
    return [{"ts": _iso(doc["ts"]), "value": doc.get(signal)} for doc in cursor]


@router.post("/sessions/start")
def start_session(request: Request):
    """Begin a recording; returns the live one if a recording is already open."""
    manager = request.app.state.manager
    session_id = manager.start_session()
    doc = request.app.state.db[SESSIONS].find_one({"_id": session_id})
    return {"id": str(doc["_id"]), "started_at": _iso(doc["started_at"])}


@router.post("/sessions/{session_id}/stop")
def stop_session(request: Request, session_id: str):
    """Close a recording. Stopping an already stopped session is a no-op."""
    db = request.app.state.db
    oid = _object_id(session_id)
    doc = db[SESSIONS].find_one({"_id": oid})
    if doc is None:
        raise HTTPException(status_code=404, detail=f"no session with id {session_id!r}")
    if doc.get("ended_at") is None:
        request.app.state.manager.stop_session(oid)
        doc = db[SESSIONS].find_one({"_id": oid})
    return _session_view(doc)
