"""The signal table: one source for the API, the sampler, and the frontend.

`key` is the contract. `pids` lists the vendored python-OBD commands that can
supply it, most preferred first — the sampler resolves them once per link.
Only the public fields leave the server (see `SIGNAL_TABLE`).
"""

SIGNALS = (
    {"key": "rpm", "unit": "RPM", "min": 0, "max": 7000, "pids": ("RPM",)},
    {"key": "speed", "unit": "km/h", "min": 0, "max": 200, "pids": ("SPEED",)},
    {
        "key": "load",
        "unit": "%",
        "min": 0,
        "max": 100,
        # Absolute load per the spec; calculated load is the fallback for
        # ECUs that do not publish PID 43.
        "pids": ("ABSOLUTE_LOAD", "ENGINE_LOAD"),
    },
)

PUBLIC_FIELDS = ("key", "unit", "min", "max")

SIGNAL_TABLE = tuple(
    {field: signal[field] for field in PUBLIC_FIELDS} for signal in SIGNALS
)

SIGNAL_KEYS = tuple(signal["key"] for signal in SIGNALS)

PID_CANDIDATES = {signal["key"]: signal["pids"] for signal in SIGNALS}

DEFAULT_SIGNAL = "rpm"
