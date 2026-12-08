# Mongo schema — `obd_dashboard`

Execution: `server/schema.py` is the executable copy of this document. The
collections, validators, and index specs live there; `scripts/seed.py` and the
test suite import from it, so this doc and the running database cannot drift
apart. Change both together.

Connection: `mongodb://127.0.0.1:27018`, database `obd_dashboard`
(container `obd-dashboard-mongo`, Mongo 7).

## Collections

### `sessions` — one document per recording

| field        | type             | notes                                  |
|--------------|------------------|----------------------------------------|
| `_id`        | ObjectId         | returned to the frontend as `id`       |
| `started_at` | date (UTC)       | required                               |
| `ended_at`   | date (UTC) / null| null while the recording runs          |

### `samples` — one document per 1 Hz tick

| field        | type              | notes                                   |
|--------------|-------------------|-----------------------------------------|
| `_id`        | ObjectId          |                                         |
| `session_id` | ObjectId          | `sessions._id`; required                |
| `ts`         | date (UTC)        | required                                |
| `rpm`        | double/int / null | null = PID read failed on that tick     |
| `speed`      | double/int / null | (in km/h)                               |
| `load`       | double/int / null | engine load, percent                    |

Optional `demo: true` marks rows written by `scripts/seed.py`. Mongo's
`$jsonSchema` allows fields the validator does not name, so the marker is
legal; the application never reads or writes it, and `seed.py` deletes
`{demo: true}` before re-seeding.

## Validation

Both collections are created with `validationLevel: "strict"` and
`validationAction: "error"` (see `SESSIONS_VALIDATOR` / `SAMPLES_VALIDATOR`).
A bad document is rejected at write time, not discovered later by a reader:

- a sample with no `session_id` or no `ts` is refused;
- a signal that is a string instead of a number is refused;
- `null` signals are accepted — a PID that fails on one tick is expected, and
  dropping the whole tick would lose the other two signals;
- a session without `started_at` is refused.

`ensure_schema(db)` is idempotent: it creates what is missing and `collMod`s
the validator on an existing collection.

## Indexes

| collection | index name                | key                     | serves |
|------------|---------------------------|-------------------------|--------|
| `samples`  | `samples_session_ts`      | `{session_id: 1, ts: 1}`| hydrate one session's time series in ascending time order (`GET /api/sessions/{id}/samples`), and the live slice's tail read |
| `sessions` | `sessions_started_at_desc`| `{started_at: -1}`      | `GET /api/sessions` — newest first, capped |

The `samples` index is **not unique**. A unique `(session_id, ts)` would turn a
clock hiccup or a repeated tick into a failed write in the middle of a drive;
a duplicated tick is at worst a doubled point on the terrain. Ordering stays
deterministic because ties break on `_id`.

Both plans are asserted, not assumed: `tests/test_schema.py` explains the two
queries and requires an `IXSCAN` on the named index.

## Access patterns

1. **Live tick (1 Hz)** — `samples.insert_one({session_id, ts, rpm, speed, load})`.
   One insert per tick, no batching: at 1 Hz a batch buys nothing and costs
   latency.
2. **Session history** — `sessions.find({}).sort("started_at", -1).limit(cap)`
   for the slice list, then one
   `samples.find({session_id, ts: {$gte, $lte}}).sort("ts", 1)` per slice.
3. **Recording lifecycle** — `sessions.insert_one({started_at, ended_at: null})`
   on start; `sessions.update_one({_id}, {$set: {ended_at}})` on stop.

## Growth

At 1 Hz a one-hour drive is 3600 sample docs (~100 bytes each) — about 360 KB.
No TTL index: recordings are the point of the tool. If retention ever matters,
add a TTL on `samples.ts` only after deciding what "old" means.

## Verify

```bash
env -u PYTHONPATH uv run python scripts/seed.py     # exits 0, prints indexes
env -u PYTHONPATH uv run pytest tests/test_schema.py -q
podman exec obd-dashboard-mongo mongosh --quiet obd_dashboard \
  --eval 'db.samples.getIndexes()'
```
