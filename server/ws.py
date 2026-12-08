"""WebSocket fan-out.

The run loop produces one frame per tick and must never wait on a browser. So
each client owns a bounded queue and a writer task: `broadcast()` only ever
puts a frame in a queue, and a client that cannot keep up loses its oldest
frames rather than stalling the sampler.

The last `status` frame is remembered and replayed to a client that connects
later, so a browser opened mid-drive immediately knows whether the link is up.
"""

import asyncio
from contextlib import suppress

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

DEFAULT_QUEUE_SIZE = 120
INITIAL_STATUS = {"type": "status", "state": "disconnected"}

router = APIRouter()


class _Client:
    __slots__ = ("queue", "task", "websocket")

    def __init__(self, websocket, queue):
        self.websocket = websocket
        self.queue = queue
        self.task: asyncio.Task | None = None


class Hub:
    def __init__(self, queue_size=DEFAULT_QUEUE_SIZE, status=None):
        self._clients = {}
        self._queue_size = queue_size
        self._status = dict(status or INITIAL_STATUS)

    @property
    def client_count(self):
        return len(self._clients)

    @property
    def status(self):
        return dict(self._status)

    async def register(self, websocket):
        """Accept a connection and start feeding it from its own queue."""
        await websocket.accept()
        key = id(websocket)
        if key in self._clients:
            return
        queue = asyncio.Queue(maxsize=self._queue_size)
        record = _Client(websocket, queue)
        self._clients[key] = record
        record.task = asyncio.create_task(self._pump(record))
        queue.put_nowait(self.status)

    def drop(self, websocket):
        record = self._clients.pop(id(websocket), None)
        if record is not None and record.task is not None:
            record.task.cancel()
        return record is not None

    async def _pump(self, record):
        try:
            while True:
                frame = await record.queue.get()
                await record.websocket.send_json(frame)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 -- a dead socket is routine
            pass
        finally:
            self._clients.pop(id(record.websocket), None)
            with suppress(Exception):
                await record.websocket.close()

    async def broadcast(self, frame):
        """Queue a frame for every client. Never blocks on a socket."""
        if frame.get("type") == "status":
            self._status = dict(frame)
        for record in list(self._clients.values()):
            if record.queue.full():
                with suppress(asyncio.QueueEmpty):
                    record.queue.get_nowait()
            with suppress(asyncio.QueueFull):
                record.queue.put_nowait(frame)

    async def close(self):
        records = list(self._clients.values())
        self._clients.clear()
        for record in records:
            if record.task is not None:
                record.task.cancel()
            with suppress(Exception):
                await record.websocket.close()


@router.websocket("/ws")
async def stream(websocket: WebSocket):
    """Live frames. The browser sends nothing; this side only pushes."""
    hub: Hub = websocket.app.state.hub
    await hub.register(websocket)
    try:
        while True:
            await websocket.receive_text()
    except WebSocketDisconnect:
        pass
    finally:
        hub.drop(websocket)
