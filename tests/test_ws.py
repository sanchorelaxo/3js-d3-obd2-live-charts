"""Hub behaviour and the /ws endpoint.

The hub is exercised directly with fake sockets (a real socket cannot be made
to stall on demand), and the endpoint through TestClient. No Mongo here: the
WebSocket layer must work whether or not a database or a car is present.
"""

import asyncio

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from server.ws import Hub, router


class FakeSocket:
    """Minimal WebSocket stand-in: records frames, can stall or fail on send."""

    def __init__(self, block=False, fail=False):
        self.frames = []
        self.accepted = False
        self.closed = False
        self._gate = asyncio.Event() if block else None
        self._fail = fail

    async def accept(self):
        self.accepted = True

    async def send_json(self, frame):
        if self._fail:
            raise RuntimeError("socket is gone")
        if self._gate is not None:
            await self._gate.wait()
        self.frames.append(frame)

    async def close(self):
        self.closed = True


def sample_frame(ts, rpm=1000.0):
    return {"type": "sample", "session_id": None, "ts": ts, "rpm": rpm, "speed": 1.0, "load": 2.0}


def run(coro):
    async def wrapper():
        try:
            return await coro
        finally:
            for task in asyncio.all_tasks():
                if task is not asyncio.current_task():
                    task.cancel()

    return asyncio.run(wrapper())


async def settle():
    for _ in range(10):
        await asyncio.sleep(0)


# -- hub ------------------------------------------------------------------


def test_register_sends_the_current_status_immediately():
    async def scenario():
        hub = Hub()
        socket = FakeSocket()
        await hub.register(socket)
        await settle()
        return socket

    socket = run(scenario())

    assert socket.accepted is True
    assert socket.frames == [{"type": "status", "state": "disconnected"}]


def test_broadcast_reaches_every_connected_client():
    async def scenario():
        hub = Hub()
        first, second = FakeSocket(), FakeSocket()
        await hub.register(first)
        await hub.register(second)
        await hub.broadcast(sample_frame("2026-12-07T12:00:00+00:00", rpm=2500.0))
        await settle()
        return first, second

    first, second = run(scenario())

    assert first.frames[-1]["rpm"] == 2500.0
    assert second.frames[-1]["rpm"] == 2500.0


def test_a_late_client_is_told_the_link_state_it_missed():
    async def scenario():
        hub = Hub()
        await hub.broadcast({"type": "status", "state": "connected"})
        socket = FakeSocket()
        await hub.register(socket)
        await settle()
        return hub, socket

    hub, socket = run(scenario())

    assert hub.status == {"type": "status", "state": "connected"}
    assert socket.frames == [{"type": "status", "state": "connected"}]


def test_a_dead_socket_is_forgotten_without_disturbing_the_others():
    async def scenario():
        hub = Hub()
        dead, live = FakeSocket(fail=True), FakeSocket()
        await hub.register(dead)
        await hub.register(live)
        await hub.broadcast(sample_frame("2026-12-07T12:00:00+00:00"))
        await settle()
        # Read the count inside the loop: teardown cancels the writers.
        return hub.client_count, live

    count, live = run(scenario())

    assert count == 1
    assert live.frames[-1]["type"] == "sample"


def test_a_stalled_client_cannot_block_the_run_loop():
    async def scenario():
        hub = Hub(queue_size=2)
        stuck, fast = FakeSocket(block=True), FakeSocket()
        await hub.register(stuck)
        await hub.register(fast)
        for index in range(10):
            await asyncio.wait_for(
                hub.broadcast(sample_frame("2026-12-07T12:00:00+00:00", rpm=float(index))),
                timeout=0.5,
            )
        await settle()
        return hub.client_count, stuck, fast

    count, stuck, fast = run(scenario())

    assert count == 2
    assert stuck.frames == [], "the stalled socket never completed a send"
    # The queue is deliberately small, so a ten-frame burst keeps only the
    # newest frames -- but the live client does keep receiving, in order, and
    # every broadcast returned inside its timeout.
    received = [frame["rpm"] for frame in fast.frames if frame["type"] == "sample"]
    assert received, "the live client kept receiving while the other stalled"
    assert received == sorted(received)
    assert received[-1] == 9.0


def test_drop_removes_a_client():
    async def scenario():
        hub = Hub()
        socket = FakeSocket()
        await hub.register(socket)
        dropped = hub.drop(socket)
        await settle()
        return hub, dropped

    hub, dropped = run(scenario())

    assert dropped is True
    assert hub.client_count == 0


# -- /ws endpoint ---------------------------------------------------------


@pytest.fixture
def app():
    application = FastAPI()
    application.state.hub = Hub()
    application.include_router(router)
    return application


def test_the_endpoint_registers_the_client_and_streams_frames(app):
    hub = app.state.hub
    with TestClient(app) as client:
        with client.websocket_connect("/ws") as websocket:
            assert websocket.receive_json() == {"type": "status", "state": "disconnected"}
            assert hub.client_count == 1
        assert hub.client_count == 0


def test_frames_pushed_by_the_run_loop_arrive_at_the_browser(app):
    hub = app.state.hub
    frame = sample_frame("2026-12-07T12:00:05+00:00", rpm=4200.0)
    with TestClient(app) as client, client.websocket_connect("/ws") as websocket:
        websocket.receive_json()  # the status replay
        asyncio.run(hub.broadcast(frame))
        assert websocket.receive_json() == frame
