"""Pytest bootstrap: activate the vendored `obd` import shim before collection."""

import vendor  # noqa: F401


# -- shared fixtures ------------------------------------------------------

import pytest as _pytest  # noqa: E402
from pymongo import MongoClient  # noqa: E402

from server.schema import ensure_schema  # noqa: E402

MONGO_URI = "mongodb://127.0.0.1:27018"


@_pytest.fixture
def db(request):
    """A throwaway real database per test module, dropped afterwards."""
    name = f"obd_dashboard_test_{request.module.__name__.rsplit('.', 1)[-1]}"
    client = MongoClient(MONGO_URI, serverSelectionTimeoutMS=3000, tz_aware=True)
    database = client[name]
    client.drop_database(name)
    ensure_schema(database)
    yield database
    client.drop_database(name)
    client.close()
