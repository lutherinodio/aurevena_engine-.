#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPO_SLUG="${1:-lutherinodio/search-engine}"
MODEL_DIR="$ROOT/bridge/models/minilm"
DATA_DIR="$ROOT/extension/data"

mkdir -p "$MODEL_DIR" "$DATA_DIR" "$HOME/.search-engine"
chmod 700 "$HOME/.search-engine"

echo "[1/4] Downloading MiniLM-L6 INT8 ONNX + vocab.txt (~23 MB)..."
curl -fsSL "https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/main/onnx/model_quantized.onnx" -o "$MODEL_DIR/model_quantized.onnx"
curl -fsSL "https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/main/vocab.txt" -o "$MODEL_DIR/vocab.txt"

echo "[2/4] Downloading HaGeZi Multi domain blocklist (~3.9 MB)..."
curl -fsSL "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/domains/multi-onlydomains.txt" -o "$DATA_DIR/hagezi-multi.txt"

echo "[3/4] Initializing host-only config (~/.search-engine/)..."
python3 "$ROOT/bridge/se-bridge" --init "$REPO_SLUG"
chmod 600 "$HOME/.search-engine/bridge.json" "$HOME/.search-engine/policy.json"

echo "[4/4] Checking Python runtime dependencies..."
python3 - <<'PY'
missing = []
for mod in ("numpy", "onnxruntime", "pypdf", "yt_dlp"):
    try:
        __import__(mod)
    except ImportError:
        missing.append(mod)
if missing:
    print("Install missing Python packages via pip or Termux pkg:", ", ".join(missing))
else:
    print("All Python runtime dependencies present.")
PY

echo "Setup complete. Start bridge with: python3 $ROOT/bridge/se-bridge"
