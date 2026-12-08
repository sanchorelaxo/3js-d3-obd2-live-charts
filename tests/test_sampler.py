"""Sampler contract: signals in, plain dicts out, no exceptions, clean stop.

No car and no Bluetooth here: a fake RFCOMM bridge and a fake python-OBD
connection stand in for both, so these tests describe the sampler's behaviour
rather than the ELM327's.
"""

import pytest

from server.sampler import Sampler

MAC = "00:04:3E:8A:3D:80"


class FakeQuantity:
    """Stands in for a pint Quantity returned by python-OBD."""

    def __init__(self, magnitude):
        self.magnitude = magnitude


class FakeResponse:
    def __init__(self, value):
        self.value = value


class FakeConnection:
    """Stands in for the vendored obd.OBD connection.

    `values` and `supported` are keyed by the PID name the vendored package
    uses (RPM / SPEED / ENGINE_LOAD), which is what the sampler passes to
    `supports()` and `query()`.
    """

    def __init__(self, values, supported=("RPM", "SPEED", "ENGINE_LOAD"), status="Car Connected"):
        self.values = values
        self.supported = set(supported)
        self._status = status
        self.queries = []
        self.closed = False

    def status(self):
        return self._status

    def set_status(self, status):
        self._status = status

    def supports(self, command):
        return command in self.supported

    def query(self, command):
        self.queries.append(command)
        value = self.values[command]
        if isinstance(value, Exception):
            raise value
        return FakeResponse(FakeQuantity(value) if value is not None else None)

    def close(self):
        self.closed = True


class FakeSpp:
    def __init__(self, pty="/dev/pts/9"):
        self.pty = pty
        self.calls = []
        self.sockets = []

    def open_spp(self, mac, channel):
        self.calls.append((mac, channel))
        return self.pty

    def SPP(self, mac, channel):  # only used for teardown bookkeeping
        sock = type("Sock", (), {"close": lambda self: None})()
        self.sockets.append(sock)
        return sock


class FakeObdModule:
    """Stands in for the vendored `obd` module: `.OBD` plus `.commands`."""

    def __init__(self, connection):
        self.connection = connection
        self.constructed = []
        self.commands = {
            name: name
            for name in ("RPM", "SPEED", "ABSOLUTE_LOAD", "ENGINE_LOAD")
        }

    def OBD(self, **kwargs):
        self.constructed.append(kwargs)
        return self.connection


ALL_SUPPORTED = ("RPM", "SPEED", "ABSOLUTE_LOAD", "ENGINE_LOAD")
DEFAULT_VALUES = {"RPM": 900.0, "SPEED": 0.0, "ABSOLUTE_LOAD": 22.5, "ENGINE_LOAD": 20.0}


def make_sampler(values=None, supported=ALL_SUPPORTED, pty="/dev/pts/9"):
    connection = FakeConnection(
        dict(DEFAULT_VALUES) if values is None else values,
        supported=supported,
    )
    spp = FakeSpp(pty=pty)
    obd_module = FakeObdModule(connection)
    sampler = Sampler(spp_module=spp, obd_module=obd_module)
    return sampler, connection, spp, obd_module


def test_connect_bridges_rfcomm_to_a_pty_and_hands_it_to_python_obd():
    sampler, _, spp, obd_module = make_sampler()

    sampler.connect(MAC)

    assert spp.calls == [(MAC, 1)]
    assert len(obd_module.constructed) == 1
    kwargs = obd_module.constructed[0]
    assert kwargs["portstr"] == "/dev/pts/9"
    assert kwargs["baudrate"] == 38400
    assert kwargs["fast"] is False
    assert sampler.connected is True


def test_connect_accepts_an_explicit_channel_for_the_fallback_dongle():
    sampler, _, spp, _ = make_sampler()

    sampler.connect(MAC, channel=16)

    assert spp.calls == [(MAC, 16)]


def test_connect_twice_closes_the_previous_connection():
    sampler, first, _, obd_module = make_sampler()

    sampler.connect(MAC)
    before = len(obd_module.constructed)
    sampler.connect(MAC)

    assert first.closed is True
    assert len(obd_module.constructed) == before + 1


def test_read_once_returns_plain_floats_for_every_signal():
    sampler, _, _, _ = make_sampler()

    sampler.connect(MAC)
    sample = sampler.read_once()

    assert sample == {"rpm": 900.0, "speed": 0.0, "load": 22.5}
    assert all(isinstance(value, float) for value in sample.values())


def test_read_once_maps_a_failed_query_to_none_and_keeps_the_other_signals():
    sampler, _, _, _ = make_sampler(
        {"RPM": 900.0, "SPEED": TimeoutError("no response"), "ABSOLUTE_LOAD": 22.5}
    )

    sampler.connect(MAC)
    sample = sampler.read_once()

    assert sample == {"rpm": 900.0, "speed": None, "load": 22.5}


def test_read_once_returns_none_for_a_signal_the_ecu_does_not_support():
    sampler, connection, _, _ = make_sampler(supported=("RPM",))

    sampler.connect(MAC)
    sample = sampler.read_once()

    assert sample == {"rpm": 900.0, "speed": None, "load": None}
    assert connection.queries == ["RPM"]


def test_iter_samples_yields_one_sample_per_interval_and_waits_between_them():
    sampler, _, _, _ = make_sampler()
    sleeps = []
    sampler._sleep = lambda seconds: sleeps.append(seconds)

    sampler.connect(MAC)
    stream = sampler.iter_samples(interval_s=1.0)
    samples = [next(stream) for _ in range(3)]
    stream.close()

    assert samples == [{"rpm": 900.0, "speed": 0.0, "load": 22.5}] * 3
    assert len(sleeps) == 2
    assert all(0.9 <= seconds <= 1.0 for seconds in sleeps)


def test_iter_samples_stops_when_the_car_disconnects():
    sampler, connection, _, _ = make_sampler()
    samples = []

    sampler.connect(MAC)
    stream = sampler.iter_samples(interval_s=0.0)
    samples.append(next(stream))
    connection.set_status("Not Connected")
    samples.extend(stream)

    assert len(samples) == 1
    assert sampler.connected is True, "a dead link is not reported as an exception"


def test_iter_samples_yields_nothing_when_never_connected():
    sampler, _, _, _ = make_sampler()

    assert list(sampler.iter_samples(interval_s=0.0)) == []


def test_close_after_connect_marks_the_sampler_disconnected():
    sampler, connection, _, _ = make_sampler()

    sampler.connect(MAC)
    sampler.close()

    assert connection.closed is True
    assert sampler.connected is False
    assert list(sampler.iter_samples(interval_s=0.0)) == []


def test_read_once_without_a_connection_is_an_error_not_silent_nones():
    sampler, _, _, _ = make_sampler()

    with pytest.raises(RuntimeError):
        sampler.read_once()


def test_every_signal_command_exists_in_the_vendored_obd_package():
    """The fake models the vendored API; this keeps the model honest."""
    import obd

    from server.sampler import SIGNAL_COMMANDS

    for names in SIGNAL_COMMANDS.values():
        for name in names:
            assert obd.commands[name] is not None, name


def test_load_uses_absolute_load_when_the_ecu_publishes_it():
    sampler, connection, _, _ = make_sampler()

    sampler.connect(MAC)
    sample = sampler.read_once()

    assert sample["load"] == 22.5
    assert "ENGINE_LOAD" not in connection.queries


def test_load_falls_back_to_calculated_load_when_pid_43_is_absent():
    sampler, connection, _, _ = make_sampler(
        supported=("RPM", "SPEED", "ENGINE_LOAD"),
        values={"RPM": 900.0, "SPEED": 0.0, "ENGINE_LOAD": 41.0},
    )

    sampler.connect(MAC)
    sample = sampler.read_once()

    assert sample["load"] == 41.0
    assert "ABSOLUTE_LOAD" not in connection.queries
