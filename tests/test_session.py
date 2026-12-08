"""Recording lifecycle and the run loop.

Persistence runs against the real podman Mongo (throwaway database), the
sampler and the WebSocket broadcast are fakes: this file is about when a row
is written and what the browser is told, not about OBD or sockets.
"""

import asyncio
import time
from datetime import UTC, datetime, timedelta

import pytest
from pymongo import MongoClient

from server.schema import SAMPLES, SESSIONS, ensure_schema
from server.session import SessionManager, run

URI = "mongodb://127.0.0.1:27018"
DB = "obd_dashboard_test_session"


class Clock:
    """A clock you can advance, so timestamps in assertions are exact."""

    def __init__(self, start=None):
        self.now = start or datetime(2026, 12, 7, 12, 0, 0, tzinfo=UTC)

    def __call__(self):
        return self.now

    def tick(self, seconds=1.0):
        self.now = self.now + timedelta(seconds=seconds)
        return self.now


class FakeSampler:
    def __init__(self, ticks):
        self.ticks = ticks
        self.intervals = []

    def iter_samples(self, interval_s=1.0):
        self.intervals.append(interval_s)
        yield from self.ticks


class Recorder:
    def __init__(self):
        self.frames = []

    async def __call__(self, message):
        self.frames.append(message)

    def of_type(self, message_type):
        return [frame for frame in self.frames if frame["type"] == message_type]


@pytest.fixture
def db():
    # tz_aware=True: pymongo otherwise hands back naive datetimes, and every
    # timestamp this project stores is UTC. The app client does the same.
    client = MongoClient(URI, serverSelectionTimeoutMS=3000, tz_aware=True)
    database = client[DB]
    client.drop_database(DB)
    ensure_schema(database)
    yield database
    client.drop_database(DB)
    client.close()


@pytest.fixture
def clock():
    return Clock()


@pytest.fixture
def manager(db, clock):
    return SessionManager(db, clock=clock)


def sample(**overrides):
    values = {"rpm": 900.0, "speed": 12.0, "load": 22.5}
    values.update(overrides)
    return values


# -- lifecycle ------------------------------------------------------------


def test_start_session_inserts_one_open_record_and_returns_its_id(manager, db, clock):
    session_id = manager.start_session()

    doc = db[SESSIONS].find_one({"_id": session_id})
    assert doc["started_at"] == clock()
    assert doc["ended_at"] is None
    assert db[SESSIONS].count_documents({}) == 1


def test_start_session_while_recording_returns_the_existing_id(manager, db, clock):
    first = manager.start_session()
    clock.tick(5)
    second = manager.start_session()

    assert second == first
    assert db[SESSIONS].count_documents({}) == 1


def test_active_reports_the_open_recording(manager):
    session_id = manager.start_session()

    assert manager.active() == session_id


def test_active_is_none_before_anything_is_recorded(manager):
    assert manager.active() is None


def test_stop_session_sets_ended_at_and_clears_active(manager, db, clock):
    session_id = manager.start_session()
    clock.tick(30)

    stopped = manager.stop_session(session_id)

    doc = db[SESSIONS].find_one({"_id": session_id})
    assert stopped is True
    assert doc["ended_at"] == clock()
    assert manager.active() is None


def test_stop_session_without_a_recording_reports_false(manager):
    assert manager.stop_session() is False


def test_stop_session_is_idempotent_for_a_session_already_stopped(manager, clock):
    session_id = manager.start_session()
    manager.stop_session(session_id)
    ended_at = manager._db[SESSIONS].find_one({"_id": session_id})["ended_at"]
    clock.tick(10)

    assert manager.stop_session(session_id) is False
    assert manager._db[SESSIONS].find_one({"_id": session_id})["ended_at"] == ended_at


def test_stopping_by_value_clears_active_when_the_caller_has_its_own_object_id(
    manager, db, clock
):
    """The API passes an ObjectId parsed from the URL, not the one the insert
    returned; identity comparison would leave the recording looking open."""
    from bson import ObjectId

    session_id = manager.start_session()
    from_url = ObjectId(str(session_id))

    assert manager.stop_session(from_url) is True
    assert manager.active() is None


def test_a_new_manager_resumes_the_recording_left_open_in_the_database(db, clock):
    first = SessionManager(db, clock=clock)
    session_id = first.start_session()

    second = SessionManager(db, clock=clock)

    assert second.active() == session_id
    assert second.start_session() == session_id


# -- persistence ----------------------------------------------------------


def test_no_sample_is_written_while_nothing_is_recording(manager, db, clock):
    manager.record_sample(sample(), ts=clock())

    assert db[SAMPLES].count_documents({}) == 0


def test_record_sample_writes_the_documented_document(manager, db, clock):
    session_id = manager.start_session()

    manager.record_sample(sample(), ts=clock())

    doc = db[SAMPLES].find_one({})
    assert doc["session_id"] == session_id
    assert doc["ts"] == clock()
    assert (doc["rpm"], doc["speed"], doc["load"]) == (900.0, 12.0, 22.5)


def test_record_sample_keeps_none_for_a_pid_that_failed(manager, db, clock):
    manager.start_session()

    manager.record_sample(sample(speed=None), ts=clock())

    doc = db[SAMPLES].find_one({})
    assert "speed" in doc and doc["speed"] is None


def test_samples_stop_being_written_after_the_recording_ends(manager, db, clock):
    session_id = manager.start_session()
    manager.record_sample(sample(), ts=clock())
    manager.stop_session(session_id)

    manager.record_sample(sample(), ts=clock())

    assert db[SAMPLES].count_documents({}) == 1


# -- the run loop ---------------------------------------------------------


class ScriptedSampler:
    """Yields ticks and runs callables in exact order, so start/stop interleave
    with ticks deterministically instead of by wall-clock luck."""

    def __init__(self, script):
        self.script = script

    def iter_samples(self, interval_s=1.0):
        for step in self.script:
            if callable(step):
                step()
                continue
            yield step


def test_run_forwards_every_tick_and_persists_only_while_recording(db, clock):
    manager = SessionManager(db, clock=clock)
    ws = Recorder()
    tick = sample()
    sampler = ScriptedSampler(
        [tick, tick, tick, manager.start_session, tick, tick, manager.stop_session, tick, tick]
    )

    asyncio.run(run(manager, sampler, ws, interval_s=0.0))

    sample_frames = ws.of_type("sample")
    assert len(sample_frames) == 7
    assert db[SAMPLES].count_documents({}) == 2
    recorded = [frame for frame in sample_frames if frame["session_id"] is not None]
    assert len(recorded) == 2
    assert [frame["type"] for frame in ws.frames[:-1]] == ["status"] + ["sample"] * 7


def test_run_broadcasts_flat_sample_frames_with_the_session_id(manager, db, clock):
    ws = Recorder()
    sampler = FakeSampler([sample()])
    session_id = manager.start_session()

    asyncio.run(run(manager, sampler, ws, interval_s=0.0))

    frame = ws.of_type("sample")[0]
    assert frame["session_id"] == str(session_id)
    assert frame["rpm"] == 900.0 and frame["speed"] == 12.0 and frame["load"] == 22.5
    assert isinstance(frame["ts"], str) and frame["ts"].startswith("2026-12-07T12:00:00")


def test_run_reports_no_session_when_the_stream_is_just_live(db, clock):
    manager = SessionManager(db, clock=clock)
    ws = Recorder()

    asyncio.run(run(manager, FakeSampler([sample()]), ws, interval_s=0.0))

    assert ws.of_type("sample")[0]["session_id"] is None
    assert db[SAMPLES].count_documents({}) == 0


def test_the_recording_stays_open_when_the_link_dies(db, clock):
    """A drive can be hours long: a dropped adapter must not end the session."""
    manager = SessionManager(db, clock=clock)
    session_id = manager.start_session()
    ws = Recorder()

    asyncio.run(run(manager, FakeSampler([sample(), sample()]), ws, interval_s=0.0))

    doc = db[SESSIONS].find_one({"_id": session_id})
    assert doc["ended_at"] is None
    assert manager.active() == session_id
    assert ws.frames[-1] == {"type": "status", "state": "disconnected"}


def test_a_reconnection_after_a_drop_appends_to_the_same_recording(db, clock):
    manager = SessionManager(db, clock=clock)
    session_id = manager.start_session()
    ws = Recorder()

    asyncio.run(run(manager, FakeSampler([sample()]), ws, interval_s=0.0))
    asyncio.run(run(manager, FakeSampler([sample()]), ws, interval_s=0.0))

    assert db[SESSIONS].count_documents({}) == 1
    assert db[SAMPLES].count_documents({"session_id": session_id}) == 2
    assert manager.active() == session_id


def test_run_keeps_streaming_when_mongo_refuses_a_write(db, clock):
    manager = SessionManager(db, clock=clock)
    manager.start_session()
    ws = Recorder()
    calls = {"n": 0}

    real_record_sample = manager.record_sample

    def flaky_record_sample(*args, **kwargs):
        calls["n"] += 1
        if calls["n"] == 1:
            raise RuntimeError("mongo is down")
        return real_record_sample(*args, **kwargs)

    manager.record_sample = flaky_record_sample

    asyncio.run(run(manager, FakeSampler([sample()] * 3), ws, interval_s=0.0))

    assert len(ws.of_type("sample")) == 3
    errors = [frame for frame in ws.frames if frame.get("state") == "error"]
    assert len(errors) == 1
    assert "mongo is down" in errors[0]["detail"]
    assert db[SAMPLES].count_documents({}) == 2


def test_run_broadcasts_connected_before_the_first_sample(db, clock):
    manager = SessionManager(db, clock=clock)
    ws = Recorder()

    asyncio.run(run(manager, FakeSampler([sample()]), ws, interval_s=0.0))

    assert ws.frames[0] == {"type": "status", "state": "connected"}


def test_run_closes_the_generator_so_a_stop_is_immediate(db, clock):
    manager = SessionManager(db, clock=clock)
    closed = []

    class ClosingSampler(FakeSampler):
        def iter_samples(self, interval_s=1.0):
            try:
                yield sample()
                while True:
                    yield sample()
            finally:
                closed.append(True)

    sampler = ClosingSampler([])
    ws = Recorder()

    async def scenario():
        task = asyncio.create_task(run(manager, sampler, ws, interval_s=0.0))
        await asyncio.sleep(0.05)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(scenario())

    assert closed == [True]


def test_a_stream_cancelled_mid_read_ends_instead_of_spinning(db, clock):
    """A cancelled read leaves a thread inside next(); closing the generator
    from the loop then raises "generator already executing". That must end the
    stream, not restart it forever."""
    manager = SessionManager(db, clock=clock)
    ws = Recorder()

    class SlowSampler:
        """Blocks in the worker thread long enough for the cancel to land there."""

        def iter_samples(self, interval_s=0.0):
            while True:
                time.sleep(0.05)
                yield sample()

        def close(self):
            pass

    async def scenario():
        task = asyncio.create_task(run(manager, SlowSampler(), ws, interval_s=0.05))
        await asyncio.sleep(0.07)  # land inside the thread's sleep
        task.cancel()
        return await asyncio.wait_for(
            asyncio.gather(task, return_exceptions=True), timeout=2.0
        )

    outcome = asyncio.run(scenario())

    # the cancel wins; a ValueError from gen.close() would mask it and the
    # caller would read "link dropped" instead of "we are shutting down"
    assert isinstance(outcome[0], asyncio.CancelledError), outcome
    assert ws.frames[-1] == {"type": "status", "state": "disconnected"}
