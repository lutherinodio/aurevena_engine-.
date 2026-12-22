#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPO_SLUG="${1:-lutherinodio/aurevena_engine-.}"
MODEL_DIR="$ROOT/bridge/models/minilm"
CE_MODEL_DIR="$ROOT/bridge/models/ce"
DATA_DIR="$ROOT/extension/data"

mkdir -p "$MODEL_DIR" "$CE_MODEL_DIR" "$DATA_DIR" "$HOME/.search-engine"
chmod 700 "$HOME/.search-engine"

MINILM_REV="751bff37182d3f1213fa05d7196b954e230abad9"
MINILM_ONNX_SHA256="afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1"
MINILM_VOCAB_SHA256="07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3"
CE_REV="b76bb5e1fefd66aa36cd108622d768e86c015ff1"
CE_ONNX_SHA256="026c2ec3257cd351696e45bbd6040bb83cf818ba89059b4344bd6350138b62ce"

verify_sha256() {
  local path="$1"
  local want="$2"
  python3 - "$path" "$want" <<'PY'
import hashlib, sys
path, want = sys.argv[1], sys.argv[2]
h = hashlib.sha256()
with open(path, "rb") as f:
    for chunk in iter(lambda: f.read(65536), b""):
        h.update(chunk)
got = h.hexdigest()
if got != want:
    raise SystemExit(f"SHA-256 mismatch for {path}: got {got}, expected {want}")
PY
}

download_if_missing() {
  local url="$1"
  local dest="$2"
  local expected_sha="${3:-}"
  if [ -s "$dest" ]; then
    if [ -n "$expected_sha" ]; then
      verify_sha256 "$dest" "$expected_sha"
    fi
    echo "verified existing: $dest"
    return 0
  fi
  local tmp="${dest}.tmp"
  curl -fL --retry 3 --retry-delay 2 --connect-timeout 15 "$url" -o "$tmp"
  if [ -n "$expected_sha" ]; then
    verify_sha256 "$tmp" "$expected_sha"
  fi
  mv "$tmp" "$dest"
}

echo "[1/4] Ensuring pinned MiniLM-L6 + TinyBERT-L-2 INT8 ONNX + vocab.txt (~27 MB)..."
download_if_missing "https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/${MINILM_REV}/onnx/model_quantized.onnx" "$MODEL_DIR/model_quantized.onnx" "$MINILM_ONNX_SHA256"
download_if_missing "https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/${MINILM_REV}/vocab.txt" "$MODEL_DIR/vocab.txt" "$MINILM_VOCAB_SHA256"
download_if_missing "https://huggingface.co/Xenova/ms-marco-TinyBERT-L-2-v2/resolve/${CE_REV}/onnx/model_quantized.onnx" "$CE_MODEL_DIR/model_quantized.onnx" "$CE_ONNX_SHA256"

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
