"""A synthetic sampler: drive the whole dashboard with no car attached.

`FeedSampler` matches the shape `server.sampler.Sampler` exposes, so
`server.session.run()` cannot tell the two apart. Values are a pure function of
the tick index: pick a tick, get the same sample, forever. That is what makes a
recorded slice reproducible in a test and a 10-second demo look the same twice.

Run it alone to see the waveform (the `-m` keeps the repo root on sys.path):

    env -u PYTHONPATH uv run python -m scripts.feed --ticks 12
"""

import math
import time

from server.signals import SIGNALS

# A 12-tick sine for rpm, 17 for speed, 9 for load: the periods are coprime
# enough that the three traces never line up again, so the terrain keeps
# changing shape instead of repeating a single hill.
RPM_PERIOD = 12.0
SPEED_PERIOD = 17.0
LOAD_PERIOD = 9.0

RPM_CENTRE, RPM_AMPLITUDE = 3000.0, 2500.0
SPEED_CENTRE, SPEED_AMPLITUDE = 60.0, 40.0
LOAD_CENTRE, LOAD_AMPLITUDE = 45.0, 35.0

# A shift every 15 ticks: a pure sine makes every slice look the same, and a
# flat plateau is what a real drive mostly looks like anyway.
STEP_EVERY = 15
STEP_RPM = 900.0


# signal key -> its row in server/signals.py, so the feed clamps with the same
# numbers the API reports and the frontend normalises against.
RANGES = {signal["key"]: signal for signal in SIGNALS}


def _clamped(key, value):
    signal = RANGES[key]
    return float(min(max(value, signal["min"]), signal["max"]))


def sample_at(index, interval_s=1.0):
    """The sample for tick `index`: `{rpm, speed, load}`, all floats in range."""
    t = index * interval_s

    step = STEP_RPM if int(t // STEP_EVERY) % 2 else 0.0
    rpm = RPM_CENTRE + RPM_AMPLITUDE * math.sin(2 * math.pi * t / RPM_PERIOD) + step
    speed = SPEED_CENTRE + SPEED_AMPLITUDE * math.sin(2 * math.pi * t / SPEED_PERIOD + 0.7)
    load = LOAD_CENTRE + LOAD_AMPLITUDE * math.sin(2 * math.pi * t / LOAD_PERIOD + 1.4)

    return {
        "rpm": _clamped("rpm", rpm),
        "speed": _clamped("speed", speed),
        "load": _clamped("load", load),
    }


class FeedSampler:
    """Stands in for `server.sampler.Sampler`. Never fails, never stops on its own."""

    def __init__(self, interval_s=1.0, clock=time.monotonic, sleep=time.sleep):
        self._interval_s = interval_s
        self._clock = clock
        self._sleep = sleep
        self._closed = False

    @property
    def connected(self):
        return not self._closed

    def close(self):
        self._closed = True

    def iter_samples(self, interval_s=None):
        """One synthetic sample per interval, forever, until the caller closes."""
        period = interval_s if interval_s is not None else self._interval_s
        index = 0
        while not self._closed:
            started = self._clock()
            yield sample_at(index, period)
            index += 1
            remaining = period - (self._clock() - started)
            if remaining > 0:
                self._sleep(remaining)


def main(argv=None):
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ticks", type=int, default=12)
    parser.add_argument("--interval", type=float, default=1.0)
    args = parser.parse_args(argv)

    for index in range(args.ticks):
        sample = sample_at(index, args.interval)
        print(
            f"{index:4d}  rpm {sample['rpm']:7.1f}  "
            f"speed {sample['speed']:6.1f}  load {sample['load']:6.1f}"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
