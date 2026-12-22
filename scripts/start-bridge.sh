#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BRIDGE_SCRIPT="$ROOT/bridge/se-bridge"
CFG_DIR="$HOME/.search-engine"
CFG_FILE="$CFG_DIR/bridge.json"
PID_FILE="$CFG_DIR/bridge.pid"
LOG_FILE="$CFG_DIR/bridge.log"
PORT="${SE_BRIDGE_PORT:-8771}"

mkdir -p "$CFG_DIR"
chmod 700 "$CFG_DIR"

if [ ! -f "$CFG_FILE" ]; then
  python3 "$BRIDGE_SCRIPT" --init "${1:-lutherinodio/aurevena_engine-.}"
  chmod 600 "$CFG_FILE"
fi

TOKEN="$(python3 -c 'import json,os; p=os.path.expanduser("~/.search-engine/bridge.json"); print(json.load(open(p)).get("token",""))' 2>/dev/null || true)"
if [ -n "$TOKEN" ] && curl -fsS -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
  echo "se-bridge already active on 127.0.0.1:$PORT"
  exit 0
fi

if [ -f "$PID_FILE" ]; then
  OLD_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    kill "$OLD_PID" 2>/dev/null || true
    sleep 1
  fi
fi

nohup python3 "$BRIDGE_SCRIPT" >"$LOG_FILE" 2>&1 &
NEW_PID=$!
echo "$NEW_PID" >"$PID_FILE"

for _ in $(seq 1 25); do
  if [ -n "$TOKEN" ] && curl -fsS -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$PORT/health" 2>/dev/null; then
    echo ""
    echo "se-bridge activated (pid=$NEW_PID)"
    exit 0
  fi
  sleep 0.2
done

echo "se-bridge failed to become healthy; check $LOG_FILE" >&2
exit 1
