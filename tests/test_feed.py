"""The synthetic sampler: the whole dashboard must be exercisable with no car.

`scripts/feed.py` stands in for `server.sampler.Sampler`, so it owes the same
shape: a plain generator of `{rpm, speed, load}` dicts, one per interval, that
stops when the caller stops. Its values are a pure function of the tick index,
which is what makes a recorded slice reproducible in a test.
"""

import itertools

from scripts.feed import FeedSampler, sample_at
from server.signals import SIGNALS

RANGES = {signal["key"]: signal for signal in SIGNALS}


def test_every_tick_is_a_float_inside_the_declared_range():
    for index in range(600):
        sample = sample_at(index)
        assert set(sample) == {"rpm", "speed", "load"}
        for key, value in sample.items():
            assert isinstance(value, float), (key, value)
            signal = RANGES[key]
            assert signal["min"] <= value <= signal["max"], (index, key, value)


def test_the_waveform_actually_moves():
    rpms = [sample_at(index)["rpm"] for index in range(120)]
    speeds = [sample_at(index)["speed"] for index in range(120)]
    loads = [sample_at(index)["load"] for index in range(120)]

    assert max(rpms) - min(rpms) > 1000, "rpm must sweep a visible range"
    assert max(speeds) - min(speeds) > 20
    assert max(loads) - min(loads) > 20


def test_the_same_tick_always_yields_the_same_sample():
    assert sample_at(37) == sample_at(37)
    assert sample_at(37) != sample_at(38)


def test_the_rpm_trace_contains_a_step_not_only_a_sine():
    """A pure sine makes every slice look identical; the step breaks that."""
    deltas = [
        abs(sample_at(index + 1)["rpm"] - sample_at(index)["rpm"])
        for index in range(120)
    ]

    assert max(deltas) > 400, "a step change must be visible in the trace"


def test_iter_samples_yields_in_order_and_obeys_the_interval():
    slept = []
    # a frozen clock keeps the padding exact instead of "0.4999..."
    sampler = FeedSampler(clock=lambda: 0.0, sleep=slept.append)

    frames = list(itertools.islice(sampler.iter_samples(interval_s=0.5), 4))

    # the tick index counts intervals, so the trace depends on the period
    assert frames == [sample_at(index, 0.5) for index in range(4)]
    assert slept == [0.5, 0.5, 0.5]


def test_iter_samples_stops_when_the_stream_is_closed():
    sampler = FeedSampler(sleep=lambda _s: None)
    stream = sampler.iter_samples(interval_s=0.01)

    next(stream)
    next(stream)
    stream.close()

    assert list(stream) == []
