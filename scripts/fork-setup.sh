#!/usr/bin/env bash
set -euo pipefail

if [ $# -lt 1 ] || [ $# -gt 3 ]; then
  echo "Usage: $0 <owner/repo> [plugin-id] [plugin-name]" >&2
  exit 1
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OWNER_REPO="$1"
PLUGIN_ID="${2:-}"
PLUGIN_NAME="${3:-}"

python3 - "$ROOT" "$OWNER_REPO" "$PLUGIN_ID" "$PLUGIN_NAME" <<'PY'
import json
import os
import re
import sys

root, owner_repo, plugin_id, plugin_name = sys.argv[1:5]
if not re.match(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", owner_repo):
    raise SystemExit("invalid owner/repo: expected owner/name")

owner, repo = owner_repo.split("/", 1)
if not plugin_id:
    plugin_id = re.sub(r"[^a-z0-9-]+", "-", repo.lower()).strip("-") or "search-engine"
if not re.match(r"^[a-z0-9][a-z0-9-]{1,48}$", plugin_id):
    raise SystemExit("invalid plugin-id: expected 2-49 lowercase alphanumeric/hyphen chars")

if not plugin_name:
    plugin_name = " ".join(w.capitalize() for w in re.split(r"[-_]+", repo) if w) or "Aurevena Search"

manifest_path = os.path.join(root, "extension", "manifest.json")
with open(manifest_path, "r", encoding="utf-8") as f:
    manifest = json.load(f)
manifest["id"] = plugin_id
manifest["name"] = plugin_name
manifest["author"] = owner
manifest["homepage_url"] = f"https://github.com/{owner_repo}"
with open(manifest_path, "w", encoding="utf-8") as f:
    json.dump(manifest, f, indent=2)
    f.write("\n")

repo_idx_path = os.path.join(root, "antigem-plugins.json")
with open(repo_idx_path, "r", encoding="utf-8") as f:
    repo_idx = json.load(f)
repo_idx["name"] = f"{owner} plugins"
if isinstance(repo_idx.get("plugins"), list) and repo_idx["plugins"]:
    repo_idx["plugins"][0]["id"] = plugin_id
    repo_idx["plugins"][0]["name"] = plugin_name
    repo_idx["plugins"][0]["version"] = manifest.get("version", repo_idx["plugins"][0].get("version", "1.0.0"))
with open(repo_idx_path, "w", encoding="utf-8") as f:
    json.dump(repo_idx, f, indent=2)
    f.write("\n")

bridge_path = os.path.join(root, "bridge", "se-bridge")
with open(bridge_path, "r", encoding="utf-8") as f:
    src = f.read()
m_prev = re.search(r'^DEFAULT_ISSUE_REPO = "([^"]*)"', src, flags=re.MULTILINE)
prev_repo = m_prev.group(1) if m_prev else "lutherinodio/aurevena_engine-."
updated, n = re.subn(
    r'^DEFAULT_ISSUE_REPO = "[^"]*"',
    f'DEFAULT_ISSUE_REPO = "{owner_repo}"',
    src,
    count=1,
    flags=re.MULTILINE,
)
if n != 1:
    raise SystemExit("failed to update DEFAULT_ISSUE_REPO in bridge/se-bridge")
with open(bridge_path, "w", encoding="utf-8") as f:
    f.write(updated)

worker_path = os.path.join(root, "extension", "worker.js")
with open(worker_path, "r", encoding="utf-8") as f:
    w_src = f.read()
w_updated, wn = re.subn(
    r"^const DEFAULT_ISSUE_REPO = '[^']*';",
    f"const DEFAULT_ISSUE_REPO = '{owner_repo}';",
    w_src,
    count=1,
    flags=re.MULTILINE,
)
if wn != 1:
    raise SystemExit("failed to update DEFAULT_ISSUE_REPO in extension/worker.js")
with open(worker_path, "w", encoding="utf-8") as f:
    f.write(w_updated)

swept = []
if prev_repo and prev_repo != owner_repo:
    for rel in (
        os.path.join("scripts", "setup.sh"),
        os.path.join("scripts", "start-bridge.sh"),
        os.path.join("extension", "skills", "aurevena-guide.md"),
        "README.md",
        "SETUP.md",
        os.path.join("docs", "index.html"),
    ):
        fp = os.path.join(root, rel)
        if not os.path.isfile(fp):
            continue
        with open(fp, "r", encoding="utf-8") as f:
            lines = f.readlines()
        new_lines = [
            line if "Copyright" in line else line.replace(prev_repo, owner_repo)
            for line in lines
        ]
        if new_lines != lines:
            with open(fp, "w", encoding="utf-8") as f:
                f.writelines(new_lines)
            swept.append(rel)

print(json.dumps({
    "owner_repo": owner_repo,
    "plugin_id": plugin_id,
    "plugin_name": plugin_name,
    "manifest": manifest_path,
    "plugins_json": repo_idx_path,
    "bridge": bridge_path,
    "worker": worker_path,
    "swept_files": swept,
}, indent=2))
PY

echo "Fork configured. Next:"
echo "  1. ./scripts/setup.sh $OWNER_REPO"
echo "  2. ./scripts/package-extension.sh"
echo "  3. Add $OWNER_REPO under AntiGem -> App plugins -> Repositories"
