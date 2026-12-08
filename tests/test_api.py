"""REST API contract.

Runs against the real podman Mongo in a throwaway database rather than a fake
client: the endpoints' job is to turn the real documents into the documented
JSON, and a stand-in client would only test my idea of Mongo.

(The plan asked for a fake client. Real Mongo is stronger and costs one
fixture, so this is a ledgered deviation.)
"""

from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient
from pymongo import MongoClient

from server.app import create_app
from server.schema import SAMPLES, SESSIONS, ensure_schema

URI = "mongodb://127.0.0.1:27018"
DB = "obd_dashboard_test_api"


@pytest.fixture
def db():
    client = MongoClient(URI, serverSelectionTimeoutMS=3000, tz_aware=True)
    database = client[DB]
    client.drop_database(DB)
    ensure_schema(database)
    yield database
    client.drop_database(DB)
    client.close()


@pytest.fixture
def client(db):
    app = create_app(db=db, max_sessions=3)
    with TestClient(app) as test_client:
        yield test_client


def insert_session(db, minutes_ago, duration_s=None):
    started = datetime(2026, 12, 7, 12, 0, tzinfo=UTC) - timedelta(
        minutes=minutes_ago
    )
    ended = None if duration_s is None else started + timedelta(seconds=duration_s)
    return db[SESSIONS].insert_one({"started_at": started, "ended_at": ended}).inserted_id


def insert_samples(db, session_id, values):
    base = datetime(2026, 12, 7, 12, 0, tzinfo=UTC)
    docs = [
        {
            "session_id": session_id,
            "ts": base + timedelta(seconds=offset),
            "rpm": rpm,
            "speed": speed,
            "load": load,
        }
        for offset, rpm, speed, load in values
    ]
    db[SAMPLES].insert_many(docs)


# -- /api/signals ---------------------------------------------------------


def test_signals_returns_the_documented_table(client):
    response = client.get("/api/signals")

    assert response.status_code == 200
    assert response.json() == [
        {"key": "rpm", "unit": "RPM", "min": 0, "max": 7000},
        {"key": "speed", "unit": "km/h", "min": 0, "max": 200},
        {"key": "load", "unit": "%", "min": 0, "max": 100},
    ]


# -- /api/sessions --------------------------------------------------------


def test_sessions_is_empty_before_anything_is_recorded(client):
    response = client.get("/api/sessions")

    assert response.status_code == 200
    assert response.json() == []


def test_sessions_returns_newest_first(client, db):
    old = insert_session(db, minutes_ago=30, duration_s=60)
    new = insert_session(db, minutes_ago=5, duration_s=60)

    body = client.get("/api/sessions").json()

    assert [item["id"] for item in body] == [str(new), str(old)]
    assert set(body[0]) == {"id", "started_at", "ended_at"}
    assert body[0]["ended_at"] is not None


def test_sessions_is_capped_by_the_configured_limit(client, db):
    ids = [insert_session(db, minutes_ago=index) for index in range(5)]

    body = client.get("/api/sessions").json()

    assert len(body) == 3
    assert [item["id"] for item in body] == [str(ids[0]), str(ids[1]), str(ids[2])]


def test_sessions_accepts_a_smaller_limit(client, db):
    ids = [insert_session(db, minutes_ago=index) for index in range(5)]

    body = client.get("/api/sessions?limit=2").json()

    assert [item["id"] for item in body] == [str(ids[0]), str(ids[1])]


def test_sessions_timestamps_carry_their_utc_offset(client, db):
    insert_session(db, minutes_ago=1, duration_s=60)

    body = client.get("/api/sessions").json()

    assert body[0]["started_at"] == "2026-12-07T11:59:00+00:00"


# -- /api/sessions/{id}/samples -------------------------------------------


def test_samples_returns_the_requested_signal_in_time_order(client, db):
    session_id = insert_session(db, minutes_ago=1, duration_s=60)
    insert_samples(
        db,
        session_id,
        [(2, 3000.0, 40.0, 50.0), (0, 1000.0, 10.0, 20.0), (1, 2000.0, 25.0, 30.0)],
    )

    response = client.get(f"/api/sessions/{session_id}/samples?signal=rpm")

    assert response.status_code == 200
    body = response.json()
    assert [point["value"] for point in body] == [1000.0, 2000.0, 3000.0]
    assert body[0]["ts"] == "2026-12-07T12:00:00+00:00"


def test_samples_defaults_to_rpm_when_no_signal_is_named(client, db):
    session_id = insert_session(db, minutes_ago=1, duration_s=60)
    insert_samples(db, session_id, [(0, 1000.0, 10.0, 20.0)])

    body = client.get(f"/api/sessions/{session_id}/samples").json()

    assert [point["value"] for point in body] == [1000.0]


def test_samples_keeps_a_null_tick_as_null(client, db):
    session_id = insert_session(db, minutes_ago=1, duration_s=60)
    insert_samples(db, session_id, [(0, None, 10.0, 20.0)])

    body = client.get(f"/api/sessions/{session_id}/samples?signal=rpm").json()

    assert body[0]["value"] is None


def test_an_unknown_signal_key_is_a_bad_request(client, db):
    session_id = insert_session(db, minutes_ago=1, duration_s=60)

    response = client.get(f"/api/sessions/{session_id}/samples?signal=torque")

    assert response.status_code == 400
    assert "torque" in response.json()["detail"]


def test_samples_for_an_unknown_session_is_a_not_found(client):
    response = client.get("/api/sessions/64b7f9c2e4b0a1d3c4e5f6a7/samples")

    assert response.status_code == 404


def test_samples_for_a_malformed_id_is_a_not_found(client):
    response = client.get("/api/sessions/not-an-object-id/samples")

    assert response.status_code == 404


# -- recording lifecycle --------------------------------------------------


def test_start_creates_an_open_recording_and_returns_it(client, db):
    response = client.post("/api/sessions/start")

    assert response.status_code == 200
    body = response.json()
    assert set(body) == {"id", "started_at"}
    assert db[SESSIONS].count_documents({"_id": __import__("bson").ObjectId(body["id"])}) == 1
    assert body["started_at"].endswith("+00:00")


def test_start_twice_while_recording_returns_the_same_id(client):
    first = client.post("/api/sessions/start").json()
    second = client.post("/api/sessions/start").json()

    assert second["id"] == first["id"]


def test_active_reports_the_open_recording(client):
    started = client.post("/api/sessions/start").json()

    body = client.get("/api/sessions/active").json()

    assert body == {
        "recording": True,
        "id": started["id"],
        "started_at": started["started_at"],
    }


def test_active_with_nothing_recording(client):
    body = client.get("/api/sessions/active").json()

    assert body == {"recording": False, "id": None, "started_at": None}


def test_stop_closes_the_recording(client, db):
    started = client.post("/api/sessions/start").json()

    response = client.post(f"/api/sessions/{started['id']}/stop")

    assert response.status_code == 200
    body = response.json()
    assert set(body) == {"id", "started_at", "ended_at"}
    assert body["ended_at"] is not None
    assert client.get("/api/sessions/active").json()["recording"] is False


def test_stop_of_an_unknown_session_is_a_not_found(client):
    response = client.post("/api/sessions/64b7f9c2e4b0a1d3c4e5f6a7/stop")

    assert response.status_code == 404


def test_stop_twice_keeps_the_first_ended_at(client):
    started = client.post("/api/sessions/start").json()
    first = client.post(f"/api/sessions/{started['id']}/stop").json()
    second = client.post(f"/api/sessions/{started['id']}/stop").json()

    assert second["ended_at"] == first["ended_at"]


# -- app factory ----------------------------------------------------------


def test_the_app_streams_over_websocket(db):
    """Behaviour, not route introspection: this FastAPI nests included routers."""
    app = create_app(db=db)

    with TestClient(app) as client, client.websocket_connect("/ws") as websocket:
        assert websocket.receive_json()["type"] == "status"


def test_the_app_serves_the_dashboard_from_the_static_directory(db, tmp_path):
    (tmp_path / "index.html").write_text("<html><body>terrain</body></html>")

    app = create_app(db=db, static_dir=tmp_path)
    with TestClient(app) as client:
        response = client.get("/")

    assert response.status_code == 200
    assert "terrain" in response.text


def test_a_missing_static_directory_leaves_the_api_working(db, tmp_path):
    app = create_app(db=db, static_dir=tmp_path / "not-created-yet")

    with TestClient(app) as client:
        response = client.get("/api/signals")

    assert response.status_code == 200
    assert len(response.json()) == 3
