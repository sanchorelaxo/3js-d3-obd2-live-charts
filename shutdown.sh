#!/usr/bin/env bash
# Stop the whole stack: uvicorn (which owns the Bluetooth link) and Mongo.
# Idempotent and safe to run twice; nothing is destroyed, only stopped.
#   OBD_KEEP_MONGO=1   stop the server but leave Mongo up
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

HOST="${OBD_HOST-127.0.0.1}"
PORT="${OBD_PORT-9000}"
MONGO_CONTAINER="${OBD_MONGO_CONTAINER-obd-dashboard-mongo}"
KEEP_MONGO="${OBD_KEEP_MONGO-}"

RUN_DIR="$SCRIPT_DIR/run"
PIDFILE="$RUN_DIR/obd-dashboard.pid"

say() { printf '%s\n' "$*"; }

port_open() {
  (printf '' >"/dev/tcp/$1/$2") 2>/dev/null
}

listener_pid() {
  local port=$1 pid=""
  if command -v ss >/dev/null 2>&1; then
    pid=$(ss -ltnp 2>/dev/null |
      sed -n "s/.*:${port} .*pid=\([0-9]*\).*/\1/p" | head -n1)
  elif command -v lsof >/dev/null 2>&1; then
    pid=$(lsof -t -iTCP:"$port" -sTCP:LISTEN 2>/dev/null | head -n1)
  fi
  [ -n "$pid" ] && printf '%s' "$pid"
}

# 1. The server -- stop its whole process group, then the port as a backstop.
pid=""
if [ -f "$PIDFILE" ]; then
  pid=$(cat "$PIDFILE" 2>/dev/null || true)
fi

if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
  say "stopping the dashboard server (pid $pid)"
  kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
fi

n=0
while [ "$n" -lt 40 ] && port_open "$HOST" "$PORT"; do
  n=$((n + 1))
  sleep 0.25
done

if port_open "$HOST" "$PORT"; then
  say "server still on :$PORT -- forcing it down"
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true
  fi
  if command -v fuser >/dev/null 2>&1; then
    fuser -k -KILL "$PORT/tcp" >/dev/null 2>&1 || true
  else
    lp=$(listener_pid "$PORT" || true)
    if [ -n "$lp" ]; then
      kill -KILL "$lp" 2>/dev/null || true
    fi
  fi
else
  say "server stopped"
fi
rm -f "$PIDFILE"

# 2. Mongo (leave it up with OBD_KEEP_MONGO=1).
if [ -z "$KEEP_MONGO" ] && podman container exists "$MONGO_CONTAINER" 2>/dev/null; then
  running=$(podman inspect -f '{{.State.Running}}' "$MONGO_CONTAINER" 2>/dev/null || true)
  if [ "$running" = "true" ]; then
    say "stopping Mongo container $MONGO_CONTAINER"
    podman stop "$MONGO_CONTAINER" >/dev/null
  fi
fi

say "stack down"