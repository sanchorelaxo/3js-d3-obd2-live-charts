"""Continuous OBD sampling.

Wraps the pyobd transport (userspace RFCOMM via `vendor/spp.py`, bridged to a
pty) and the vendored python-OBD connection, and turns them into a plain
generator of sample dicts.

The sampler is deliberately dumb about anything else: it does not know about
Mongo, WebSockets, or recordings. Read failures become `None`, never
exceptions, so one flaky PID cannot take the dashboard down.
"""

import time

# signal key (the contract the API and frontend share) -> vendored PID names,
# most preferred first. `load` is absolute load per the spec (PID 43); PID 04
# (calculated load) is the fallback for ECUs that do not publish PID 43.
SIGNAL_COMMANDS = {
    "rpm": ("RPM",),
    "speed": ("SPEED",),
    "load": ("ABSOLUTE_LOAD", "ENGINE_LOAD"),
}

CAR_CONNECTED = "Car Connected"

DEFAULT_CHANNEL = 1  # OBDLink MX+; the generic RDA clone uses 16
DEFAULT_BAUDRATE = 38400
DEFAULT_TIMEOUT = 2.0


def _magnitude(response):
    """Plain float out of a python-OBD response, or None when it has no value."""
    if response is None:
        return None
    value = getattr(response, "value", None)
    if value is None:
        return None
    magnitude = getattr(value, "magnitude", value)
    try:
        return float(magnitude)
    except (TypeError, ValueError):
        return None


class Sampler:
    """One OBD link, read at a fixed interval.

    `spp_module` and `obd_module` are injectable so the whole thing can be
    driven without a car; in production they default to the vendored copies.
    """

    def __init__(
        self,
        spp_module=None,
        obd_module=None,
        baudrate=DEFAULT_BAUDRATE,
        timeout=DEFAULT_TIMEOUT,
        fast=False,
        clock=time.monotonic,
        sleep=time.sleep,
    ):
        self._spp = spp_module
        self._obd = obd_module
        self._baudrate = baudrate
        self._timeout = timeout
        self._fast = fast
        self._clock = clock
        self._sleep = sleep
        self._connection = None
        self._commands = {}

    # -- lifecycle ---------------------------------------------------------

    @property
    def connected(self) -> bool:
        return self._connection is not None

    def connect(self, mac, channel=DEFAULT_CHANNEL):
        """Open the RFCOMM link, bridge it to a pty, hand the pty to python-OBD."""
        self.close()
        if self._spp is None or self._obd is None:
            import obd as obd_module

            import vendor  # noqa: F401  (activates the vendored `obd` shim)
            import vendor.spp as spp_module

            self._spp = self._spp or spp_module
            self._obd = self._obd or obd_module

        pty_path = self._spp.open_spp(mac, channel)
        self._connection = self._obd.OBD(
            portstr=pty_path,
            baudrate=self._baudrate,
            fast=self._fast,
            timeout=self._timeout,
        )
        # Resolve each signal to one supported PID here, not on every tick:
        # support never changes mid-link, and a per-tick probe would double
        # the time every sample takes.
        self._commands = {
            signal: self._supported_command(names)
            for signal, names in SIGNAL_COMMANDS.items()
        }

    def _supported_command(self, names):
        for name in names:
            command = self._obd.commands[name]
            try:
                if self._connection.supports(command):
                    return command
            except Exception:  # noqa: BLE001 -- a broken link resolves to nothing
                return None
        return None

    def close(self):
        connection, self._connection = self._connection, None
        self._commands = {}
        if connection is not None:
            connection.close()

    # -- sampling ----------------------------------------------------------

    def read_once(self):
        """One sample: `{rpm, speed, load}`, each float or None. Never raises."""
        if self._connection is None:
            raise RuntimeError("sampler is not connected")

        sample = {}
        for signal, command in self._commands.items():
            if command is None:
                sample[signal] = None
                continue
            try:
                sample[signal] = _magnitude(self._connection.query(command))
            except Exception:  # noqa: BLE001 -- a dead PID must not kill the loop
                sample[signal] = None
        return sample

    def iter_samples(self, interval_s=1.0):
        """Yield one sample per interval until the link is gone or the caller stops.

        Stops (rather than raising) when the adapter reports the car is no
        longer connected, so the caller can record the disconnect and decide
        what to do with an open recording.
        """
        while self._connection is not None:
            try:
                status = self._connection.status()
            except Exception:  # noqa: BLE001 -- a torn-down link reads as gone
                return
            if status != CAR_CONNECTED:
                return
            started = self._clock()
            yield self.read_once()
            remaining = interval_s - (self._clock() - started)
            if remaining > 0:
                self._sleep(remaining)
