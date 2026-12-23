#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
EXT_DIR="$ROOT/extension"

if command -v node >/dev/null 2>&1; then
  node --check "$EXT_DIR/worker.js"
  for f in "$EXT_DIR"/lib/*.js "$EXT_DIR"/lib/geometric/*/*.mjs; do
    node --check "$f"
  done
fi

read -r PKG_ID PKG_VER < <(python3 - "$EXT_DIR/manifest.json" <<'PY'
import json, sys
m = json.load(open(sys.argv[1], "r", encoding="utf-8"))
print(m.get("id", "search-engine"), m.get("version", "0.0.0"))
PY
)

OUT_PATH="${1:-$ROOT/dist/${PKG_ID}-${PKG_VER}.zip}"
mkdir -p "$(dirname "$OUT_PATH")"

python3 - "$EXT_DIR" "$OUT_PATH" <<'PY'
import hashlib, os, stat, sys, zipfile

ext_dir, out_path = sys.argv[1], sys.argv[2]
skip_dirs = {"__pycache__", ".git", "node_modules", "data"}
FIXED_DT = (2026, 1, 1, 0, 0, 0)

with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as zf:
    for root, dirs, files in os.walk(ext_dir):
        dirs[:] = sorted(d for d in dirs if d not in skip_dirs)
        for fn in sorted(files):
            if fn == ".DS_Store" or fn.endswith((".pyc", ".tmp")):
                continue
            full = os.path.join(root, fn)
            rel = os.path.relpath(full, ext_dir).replace(os.sep, "/")
            zi = zipfile.ZipInfo(rel, date_time=FIXED_DT)
            is_exec = bool(os.stat(full).st_mode & stat.S_IXUSR)
            zi.external_attr = (0o100755 if is_exec else 0o100644) << 16
            zi.compress_type = zipfile.ZIP_DEFLATED
            with open(full, "rb") as f:
                zf.writestr(zi, f.read())

digest = hashlib.sha256(open(out_path, "rb").read()).hexdigest()
print(f"Packaged {out_path} ({os.path.getsize(out_path)} bytes, sha256={digest})")
PY
