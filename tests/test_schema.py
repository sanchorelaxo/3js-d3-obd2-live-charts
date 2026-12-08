"""Schema contract for the `obd_dashboard` database (Task 3).

Runs against the real Mongo in the podman container, using a throwaway
`obd_dashboard_test` database so the real recordings are never touched.
"""

from datetime import datetime, timedelta, timezone

import pymongo
import pytest
from pymongo import MongoClient
from pymongo.errors import OperationFailure

from server.schema import (
    SAMPLES_INDEXES,
    SAMPLES_VALIDATOR,
    SESSIONS_INDEXES,
    SESSIONS_VALIDATOR,
    ensure_schema,
)

MONGO_URI = "mongodb://127.0.0.1:27018"
TEST_DB = "obd_dashboard_test"


@pytest.fixture()
def db():
    client = MongoClient(MONGO_URI, serverSelectionTimeoutMS=3000)
    client.drop_database(TEST_DB)
    database = client[TEST_DB]
    yield database
    client.drop_database(TEST_DB)
    client.close()


def _key(index_doc):
    """('field', direction) pairs of an index document, as a hashable tuple."""
    return tuple(index_doc["key"].items())


def _spec_key(spec):
    return tuple(spec["key"])


def _ixscan_names(node, found):
    """Collect indexName values from every IXSCAN stage in an explain plan."""
    if isinstance(node, dict):
        if node.get("stage") == "IXSCAN" and "indexName" in node:
            found.append(node["indexName"])
        for value in node.values():
            _ixscan_names(value, found)
    elif isinstance(node, list):
        for value in node:
            _ixscan_names(value, found)
    return found


def _now(offset_s=0):
    return datetime.now(timezone.utc) + timedelta(seconds=offset_s)


def test_ensure_schema_creates_samples_compound_index(db):
    ensure_schema(db)
    indexes = {_key(idx): idx for idx in db.samples.list_indexes()}
    assert _spec_key(SAMPLES_INDEXES[0]) in indexes


def test_samples_index_is_not_unique_so_a_repeated_tick_is_data_not_an_error(db):
    ensure_schema(db)
    by_key = {_key(idx): idx for idx in db.samples.list_indexes()}
    compound = by_key[_spec_key(SAMPLES_INDEXES[0])]
    assert compound.get("unique", False) is False


def test_ensure_schema_creates_sessions_started_at_desc_index(db):
    ensure_schema(db)
    indexes = {_key(idx): idx for idx in db.sessions.list_indexes()}
    assert _spec_key(SESSIONS_INDEXES[0]) in indexes


def test_ensure_schema_is_idempotent(db):
    ensure_schema(db)
    before = len(list(db.samples.list_indexes()))
    ensure_schema(db)
    assert len(list(db.samples.list_indexes())) == before


def test_validators_are_installed_on_both_collections(db):
    ensure_schema(db)
    info = db.command("listCollections", filter={"name": {"$in": ["sessions", "samples"]}})
    validators = {c["name"]: c["options"].get("validator") for c in info["cursor"]["firstBatch"]}
    assert validators["sessions"] == SESSIONS_VALIDATOR
    assert validators["samples"] == SAMPLES_VALIDATOR


def test_rejects_sample_without_session_id(db):
    ensure_schema(db)
    with pytest.raises(OperationFailure):
        db.samples.insert_one({"ts": _now(), "rpm": 900.0, "speed": 0.0, "load": 20.0})


def test_rejects_sample_whose_signal_is_the_wrong_type(db):
    ensure_schema(db)
    session_id = db.sessions.insert_one({"started_at": _now(), "ended_at": None}).inserted_id
    with pytest.raises(OperationFailure):
        db.samples.insert_one(
            {"session_id": session_id, "ts": _now(), "rpm": "fast", "speed": None, "load": None}
        )


def test_accepts_null_signals_for_unavailable_pids(db):
    ensure_schema(db)
    session_id = db.sessions.insert_one({"started_at": _now(), "ended_at": None}).inserted_id
    result = db.samples.insert_one(
        {"session_id": session_id, "ts": _now(), "rpm": None, "speed": None, "load": None}
    )
    assert result.inserted_id is not None


def test_rejects_session_without_started_at(db):
    ensure_schema(db)
    with pytest.raises(OperationFailure):
        db.sessions.insert_one({"ended_at": None})


def test_session_time_series_query_uses_the_compound_index(db):
    ensure_schema(db)
    session_id = db.sessions.insert_one({"started_at": _now(), "ended_at": None}).inserted_id
    for offset in range(30):
        db.samples.insert_one(
            {
                "session_id": session_id,
                "ts": _now(offset),
                "rpm": 800.0 + offset,
                "speed": 10.0,
                "load": 25.0,
            }
        )
    plan = db.samples.find(
        {"session_id": session_id, "ts": {"$gte": _now(0), "$lte": _now(60)}}
    ).sort("ts", 1).explain()
    names = _ixscan_names(plan, [])
    assert SAMPLES_INDEXES[0]["name"] in names, names


def test_recent_sessions_query_uses_the_started_at_index(db):
    ensure_schema(db)
    for offset in range(5):
        db.sessions.insert_one({"started_at": _now(offset), "ended_at": None})
    plan = db.sessions.find({}).sort("started_at", -1).limit(20).explain()
    names = _ixscan_names(plan, [])
    assert SESSIONS_INDEXES[0]["name"] in names, names
