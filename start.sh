#!/usr/bin/env bash
# Bring the whole stack up: Mongo, the OBD link, uvicorn, and the dashboard in
# your browser. Idempotent: if the server is already serving, it just reopens
# the page. Run from anywhere; paths resolve to this script's directory.
#
# Overrides (environment variables):
#   OBD_MAC=00:04:3E:8A:3D:80   the OBDLink MX+ (default). Set OBD_MAC= (empty)
#                               for history only, or another MAC for a different
#                               dongle.
#   OBD_FEED=1                  synthetic feed, no car needed
#   OBD_INTERVAL_S=1.0          sampling interval
#   OBD_HOST / OBD_PORT         listen address (default 127.0.0.1:9000)
#   OBD_NO_BROWSER=1            start but do not open a browser
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# ---- configuration --------------------------------------------------------
OBD_MAC="${OBD_MAC-00:04:3E:8A:3D:80}"   # your OBDLink MX+. Empty -> history only.
OBD_FEED="${OBD_FEED-}"                    # "1" -> synthetic feed, no car
OBD_INTERVAL_S="${OBD_INTERVAL_S-}"
HOST="${OBD_HOST-127.0.0.1}"
PORT="${OBD_PORT-9000}"
MONGO_CONTAINER="${OBD_MONGO_CONTAINER-obd-dashboard-mongo}"
MONGO_PORT="${OBD_MONGO_PORT-27018}"
NO_BROWSER="${OBD_NO_BROWSER-}"

RUN_DIR="$SCRIPT_DIR/run"
PIDFILE="$RUN_DIR/obd-dashboard.pid"
LOGFILE="$RUN_DIR/obd-dashboard.log"

URL="http://$HOST:$PORT"

say() { printf '%s\n' "$*"; }

port_open() {
  # 0 when a TCP connect to host:port succeeds.
  (printf '' >"/dev/tcp/$1/$2") 2>/dev/null
}

wait_for_port() {
  local host=$1 port=$2 tries=${3:-60} n=0
  while [ "$n" -lt "$tries" ]; do
    if port_open "$host" "$port"; then
      return 0
    fi
    n=$((n + 1))
    sleep 0.5
  done
  return 1
}

# 1. Already up? Just show the page, do not start a second instance.
if port_open "$HOST" "$PORT"; then
  say "server already running at $URL"
  if [ -z "$NO_BROWSER" ]; then
    (xdg-open "$URL" >/dev/null 2>&1 || true) &
  fi
  exit 0
fi

# 2. The venv must exist first (uv sync in the README).
if [ ! -x .venv/bin/python ]; then
  say "missing .venv/ -- run: uv sync" >&2
  exit 1
fi

# 3. Mongo: start it, or create it on first run.
if podman container exists "$MONGO_CONTAINER" 2>/dev/null; then
  say "starting Mongo container $MONGO_CONTAINER"
  podman start "$MONGO_CONTAINER" >/dev/null
else
  say "creating Mongo container $MONGO_CONTAINER"
  podman run -d --name "$MONGO_CONTAINER" \
    -p "127.0.0.1:${MONGO_PORT}:27017" mongo:7 >/dev/null
fi

say "waiting for Mongo on 127.0.0.1:$MONGO_PORT"
if ! wait_for_port 127.0.0.1 "$MONGO_PORT" 60; then
  say "Mongo did not come up in 30s" >&2
  exit 1
fi

# 4. The server. It owns the Bluetooth link: when OBD_MAC is set it opens the
#    RFCOMM socket itself (vendor/spp.py), so there is no separate BT step.
mkdir -p "$RUN_DIR"
rm -f "$PIDFILE"

ENV=()
if [ -n "$OBD_MAC" ]; then
  ENV+=( "OBD_MAC=$OBD_MAC" )
fi
if [ -n "$OBD_FEED" ]; then
  ENV+=( "OBD_FEED=$OBD_FEED" )
fi
if [ -n "$OBD_INTERVAL_S" ]; then
  ENV+=( "OBD_INTERVAL_S=$OBD_INTERVAL_S" )
fi

say "starting uvicorn on $URL  (log: $LOGFILE)"
# setsid gives the server its own process group so shutdown.sh can stop the
# whole tree with one kill. env -u PYTHONPATH clears the shell's shadowing
# Hermes PYTHONPATH (see README "Note on this shell").
setsid env -u PYTHONPATH "${ENV[@]}" uv run uvicorn server.app:app --factory \
  --host "$HOST" --port "$PORT" >"$LOGFILE" 2>&1 &
echo $! > "$PIDFILE"

say "waiting for the server"
if ! wait_for_port "$HOST" "$PORT" 60; then
  say "server did not come up in 30s; last log lines:" >&2
  tail -n 20 "$LOGFILE" >&2 || true
  exit 1
fi

# 5. Show it.
if [ -z "$NO_BROWSER" ]; then
  if command -v xdg-open >/dev/null 2>&1; then
    (xdg-open "$URL" >/dev/null 2>&1 || true) &
  else
    say "open $URL in your browser"
  fi
fi

say "dashboard up: $URL"
say "stop it with: $SCRIPT_DIR/shutdown.sh"