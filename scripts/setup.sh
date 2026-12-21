#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPO_SLUG="${1:-lutherinodio/search-engine}"
MODEL_DIR="$ROOT/bridge/models/minilm"
DATA_DIR="$ROOT/extension/data"

mkdir -p "$MODEL_DIR" "$DATA_DIR" "$HOME/.search-engine"
chmod 700 "$HOME/.search-engine"

download_if_missing() {
  local url="$1"
  local dest="$2"
  if [ -s "$dest" ]; then
    echo "skip existing: $dest"
    return 0
  fi
  local tmp="${dest}.tmp"
  curl -fL --retry 3 --retry-delay 2 --connect-timeout 15 "$url" -o "$tmp"
  mv "$tmp" "$dest"
}

echo "[1/4] Ensuring MiniLM-L6 INT8 ONNX + vocab.txt (~23 MB)..."
download_if_missing "https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/main/onnx/model_quantized.onnx" "$MODEL_DIR/model_quantized.onnx"
download_if_missing "https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/main/vocab.txt" "$MODEL_DIR/vocab.txt"

echo "[2/4] Ensuring HaGeZi Multi domain blocklist (~3.9 MB)..."
download_if_missing "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/domains/multi-onlydomains.txt" "$DATA_DIR/hagezi-multi.txt"

echo "[3/4] Initializing host-only config (~/.search-engine/)..."
python3 "$ROOT/bridge/se-bridge" --init "$REPO_SLUG"
chmod 600 "$HOME/.search-engine/bridge.json" "$HOME/.search-engine/policy.json" 2>/dev/null || true

echo "[4/4] Checking Python runtime dependencies..."
python3 - <<'PY'
missing = []
for mod in ("numpy", "onnxruntime", "pypdf", "yt_dlp"):
    try:
        __import__(mod)
    except ImportError:
        missing.append(mod)
if missing:
    print("Missing Python packages:", ", ".join(missing))
    print("  Termux: pkg install python-numpy python-onnxruntime pypdf yt-dlp")
    print("  Linux/macOS: pip install -r bridge/requirements.txt")
else:
    print("All Python runtime dependencies present.")
PY

echo "Setup complete. Activate local connection with: $ROOT/scripts/start-bridge.sh"
