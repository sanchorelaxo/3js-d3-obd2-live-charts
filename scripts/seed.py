#!/usr/bin/env python
"""Create the obd_dashboard schema, seed demo sessions, assert the design.

Usage:
    env -u PYTHONPATH uv run python scripts/seed.py            # reset demo data, seed 3 sessions
    env -u PYTHONPATH uv run python scripts/seed.py --sessions 5
    env -u PYTHONPATH uv run python scripts/seed.py --samples 120

Exits 0 only when every assertion holds. Demo documents carry `demo: true` so
they can be replaced on the next run (`{demo: true}` is the only thing this
script ever deletes); the dashboard ignores the field.
"""

import argparse
import math
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

from pymongo import MongoClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from server.schema import (  # noqa: E402
    SAMPLES,
    SAMPLES_INDEXES,
    SESSIONS,
    SESSIONS_INDEXES,
    ensure_schema,
)

DEFAULT_URI = "mongodb://127.0.0.1:27018"
DEFAULT_DB = "obd_dashboard"
TICK_S = 1.0
SIGNALS = ("rpm", "speed", "load")


def seed(db, session_count, sample_count):
    started = datetime.now(timezone.utc) - timedelta(hours=session_count)
    ids = []
    for session_index in range(session_count):
        session_start = started + timedelta(hours=session_index)
        session_id = db[SESSIONS].insert_one(
            {
                "started_at": session_start,
                "ended_at": session_start + timedelta(seconds=sample_count * TICK_S),
                "demo": True,
            }
        ).inserted_id
        ids.append(session_id)
        docs = []
        for tick in range(sample_count):
            phase = tick / 12.0 + session_index
            docs.append(
                {
                    "session_id": session_id,
                    "ts": session_start + timedelta(seconds=tick * TICK_S),
                    "rpm": 1000.0 + 800.0 * math.sin(phase),
                    "speed": 60.0 + 40.0 * math.sin(phase / 2.0),
                    "load": 40.0 + 30.0 * math.cos(phase),
                    "demo": True,
                }
            )
        db[SAMPLES].insert_many(docs)
    return ids


def assert_design(db, session_ids, sample_count):
    samples = [idx for idx in db[SAMPLES].list_indexes()]
    sessions = [idx for idx in db[SESSIONS].list_indexes()]
    sample_keys = {tuple(idx["key"].items()) for idx in samples}
    session_keys = {tuple(idx["key"].items()) for idx in sessions}

    assert tuple(SAMPLES_INDEXES[0]["key"]) in sample_keys, sample_keys
    assert tuple(SESSIONS_INDEXES[0]["key"]) in session_keys, session_keys
    assert len(samples) == len(SAMPLES_INDEXES) + 1, "unexpected extra samples index"
    assert len(sessions) == len(SESSIONS_INDEXES) + 1, "unexpected extra sessions index"

    for session_id in session_ids:
        stored = db[SAMPLES].count_documents({"session_id": session_id})
        assert stored == sample_count, (session_id, stored)
        first = db[SAMPLES].find_one({"session_id": session_id}, sort=[("ts", 1)])
        assert first is not None and first["ts"] is not None
        assert all(first[signal] is None or isinstance(first[signal], (int, float))
                   for signal in SIGNALS), first

    newest = db[SESSIONS].find_one(sort=[("started_at", -1)])
    assert newest["_id"] in session_ids, newest


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--uri", default=os.environ.get("OBD_MONGO_URI", DEFAULT_URI))
    parser.add_argument("--db", default=os.environ.get("OBD_MONGO_DB", DEFAULT_DB))
    parser.add_argument("--sessions", type=int, default=3)
    parser.add_argument("--samples", type=int, default=60)
    args = parser.parse_args(argv)

    client = MongoClient(args.uri, serverSelectionTimeoutMS=3000)
    db = client[args.db]
    ensure_schema(db)

    db[SAMPLES].delete_many({"demo": True})
    db[SESSIONS].delete_many({"demo": True})

    ids = seed(db, args.sessions, args.samples)
    assert_design(db, ids, args.samples)

    print(f"db={args.db} sessions={args.sessions} samples/session={args.samples}")
    print("samples indexes:", [idx["name"] for idx in db[SAMPLES].list_indexes()])
    print("sessions indexes:", [idx["name"] for idx in db[SESSIONS].list_indexes()])
    print("seeded session ids:", [str(i) for i in ids])
    print("OK")
    client.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
