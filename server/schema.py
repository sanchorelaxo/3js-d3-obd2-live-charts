"""Mongo schema for the `obd_dashboard` database.

Design doc: `docs/specs/mongo-schema.md`. This module is the executable copy of
that design: collection names, validation rules, and indexes all live here so
the app, the seed script, and the tests cannot drift apart.

Collections
-----------
sessions: one document per recording
    {_id, started_at, ended_at}
samples: one document per 1 Hz tick
    {_id, session_id, ts, rpm, speed, load}   (signals are float or null)
"""

from pymongo import ASCENDING, DESCENDING

SESSIONS = "sessions"
SAMPLES = "samples"

SESSIONS_VALIDATOR = {
    "$jsonSchema": {
        "bsonType": "object",
        "required": ["started_at"],
        "properties": {
            "_id": {"bsonType": "objectId"},
            "started_at": {"bsonType": "date", "description": "UTC start of the recording"},
            "ended_at": {
                "bsonType": ["date", "null"],
                "description": "UTC stop of the recording, null while running",
            },
        },
    }
}

SESSIONS_INDEXES = [
    {
        "name": "sessions_started_at_desc",
        "key": [("started_at", DESCENDING)],
    },
]

SAMPLES_VALIDATOR = {
    "$jsonSchema": {
        "bsonType": "object",
        "required": ["session_id", "ts"],
        "properties": {
            "_id": {"bsonType": "objectId"},
            "session_id": {"bsonType": "objectId", "description": "owning sessions._id"},
            "ts": {"bsonType": "date", "description": "UTC sample time"},
            "rpm": {"bsonType": ["double", "int", "null"]},
            "speed": {"bsonType": ["double", "int", "null"]},
            "load": {"bsonType": ["double", "int", "null"]},
        },
    }
}

SAMPLES_INDEXES = [
    {
        # Deliberately not unique: a duplicate tick is noise to plot, while a
        # unique index would turn a clock hiccup into a failed write mid-drive.
        "name": "samples_session_ts",
        "key": [("session_id", ASCENDING), ("ts", ASCENDING)],
    },
]

_COLLECTIONS = (
    (SESSIONS, SESSIONS_VALIDATOR, SESSIONS_INDEXES),
    (SAMPLES, SAMPLES_VALIDATOR, SAMPLES_INDEXES),
)


def ensure_schema(db):
    """Create both collections with their validators and indexes. Idempotent."""
    existing = set(db.list_collection_names())
    for name, validator, indexes in _COLLECTIONS:
        if name in existing:
            db.command(
                {
                    "collMod": name,
                    "validator": validator,
                    "validationLevel": "strict",
                    "validationAction": "error",
                }
            )
        else:
            db.create_collection(
                name,
                validator=validator,
                validationLevel="strict",
                validationAction="error",
            )
        for index in indexes:
            key = index["key"]
            options = {k: v for k, v in index.items() if k not in ("key", "name")}
            db[name].create_index(key, name=index["name"], **options)
