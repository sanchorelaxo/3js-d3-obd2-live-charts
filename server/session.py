"""Recording lifecycle and persistence.

The session manager owns the *when* of writing: live samples always stream,
but a `samples` document exists only while a recording is open. The run loop
is the only place that touches both the sampler and the database, and it is
written so that neither a dead Bluetooth link nor a Mongo error can end it
quietly.
"""

import asyncio
from contextlib import suppress
from datetime import UTC, datetime

from server.schema import SAMPLES, SESSIONS

_UNSET = object()


def _utcnow():
    return datetime.now(UTC)


def _iso(value):
    if value is None:
        return None
    return value.isoformat()


class SessionManager:
    """One recording at a time, backed by the `sessions` collection.

    The database is the source of truth: `active()` hydrates from it once, so
    a server restart resumes the recording that was left open instead of
    orphaning it.
    """

    def __init__(self, db, clock=_utcnow):
        self._db = db
        self._clock = clock
        self._active_id = _UNSET

    def now(self):
        return self._clock()

    # -- recording ---------------------------------------------------------

    def active(self):
        """The id of the open recording, or None."""
        if self._active_id is _UNSET:
            doc = self._db[SESSIONS].find_one(
                {"ended_at": None}, sort=[("started_at", -1)]
            )
            self._active_id = doc["_id"] if doc else None
        return self._active_id

    def start_session(self):
        """Begin a recording. Idempotent: a second call returns the live one."""
        existing = self.active()
        if existing is not None:
            return existing
        result = self._db[SESSIONS].insert_one(
            {"started_at": self._clock(), "ended_at": None}
        )
        self._active_id = result.inserted_id
        return self._active_id

    def stop_session(self, session_id=None):
        """Close a recording. Returns True when this call closed it."""
        target = session_id if session_id is not None else self.active()
        if target is None:
            return False
        result = self._db[SESSIONS].update_one(
            {"_id": target, "ended_at": None},
            {"$set": {"ended_at": self._clock()}},
        )
        if result.matched_count == 0:
            return False
        # Value equality, not identity: the caller's ObjectId is a different
        # instance from the one the insert returned.
        if self._active_id is not _UNSET and self._active_id == target:
            self._active_id = None
        return True

    # -- persistence -------------------------------------------------------

    def record_sample(self, sample, session_id=None, ts=None):
        """Insert one sample for the open recording; None when not recording."""
        target = session_id if session_id is not None else self.active()
        if target is None:
            return None
        doc = {
            "session_id": target,
            "ts": ts if ts is not None else self._clock(),
            "rpm": sample.get("rpm"),
            "speed": sample.get("speed"),
            "load": sample.get("load"),
        }
        return self._db[SAMPLES].insert_one(doc).inserted_id


async def run(manager, sampler, ws_broadcast, interval_s=1.0):
    """Stream samples: broadcast every tick, persist only while recording.

    Ends when the sampler stops (the link is gone). A recording is NOT closed
    here: a drive can be hours long and the adapter can drop mid-drive, so the
    session stays open and the next connection appends to it; only the app's
    shutdown ends it.

    A Mongo failure is reported as a `status` frame and the stream keeps
    going: losing history is bad, losing the live dashboard is worse.
    """
    stream = sampler.iter_samples(interval_s=interval_s)
    sentinel = object()
    await ws_broadcast({"type": "status", "state": "connected"})
    try:
        while True:
            # The generator blocks (radio read + 1 s sleep), so it runs off
            # the event loop; one consumer, one thread per call.
            sample = await asyncio.to_thread(next, stream, sentinel)
            if sample is sentinel:
                break
            payload = dict(sample)

            ts = manager.now()
            session_id = manager.active()
            if session_id is not None:
                try:
                    await asyncio.to_thread(manager.record_sample, payload, session_id, ts)
                except Exception as exc:  # noqa: BLE001 -- history is not worth the stream
                    await ws_broadcast(
                        {"type": "status", "state": "error", "detail": str(exc)}
                    )

            await ws_broadcast(
                {
                    "type": "sample",
                    "session_id": None if session_id is None else str(session_id),
                    "ts": _iso(ts),
                    "rpm": payload.get("rpm"),
                    "speed": payload.get("speed"),
                    "load": payload.get("load"),
                }
            )
    finally:
        # Stop the sampler first. A cancelled call leaves a worker thread
        # inside `next()`, and closing the generator from here would raise
        # "generator already executing"; the sampler's own close() is what
        # unblocks that read.
        close_sampler = getattr(sampler, "close", None)
        if close_sampler is not None:
            with suppress(Exception):
                close_sampler()
        try:
            close_stream = getattr(stream, "close", None)
            if close_stream is not None:
                close_stream()
        except ValueError:  # a worker thread is mid-yield; sampler.close() ended it
            pass
        await ws_broadcast({"type": "status", "state": "disconnected"})
