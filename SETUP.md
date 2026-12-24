# Aurevena Search — Manual Setup & Security Guide

Follow these steps when setting up **Aurevena Search** on a host (or open [`docs/index.html`](docs/index.html) for the visual setup, lifecycle, and license permissions GUI). Never grant external agents write access to `~/.search-engine/` or GitHub credentials.

## 1. Install Python Dependencies

Requires **`python3`** (`scripts/setup.sh` checks imports and prints missing install commands rather than auto-installing):

- **Android / Termux**:
  ```bash
  pkg install python-numpy python-onnxruntime pypdf yt-dlp
  ```
- **Linux / macOS**:
  ```bash
  pip install -r bridge/requirements.txt
  ```
  (`numpy>=1.26.0`, `onnxruntime>=1.17.0`, `pypdf>=4.0.0`, `yt-dlp>=2024.1.0`)

## 2. Download MiniLM Model & HaGeZi Blocklist + Initialize Host Config

```bash
chmod +x scripts/setup.sh scripts/start-bridge.sh
./scripts/setup.sh [owner/repo]   # defaults to lutherinodio/aurevena_engine-.
```

`setup.sh` is **idempotent** (safe to re-run after partial network failures; skips already-downloaded non-empty files):
1. Creates `~/.search-engine/` (`0700`) and downloads SHA-256-pinned INT8 ONNX weights: `MiniLM-L6` (`model_quantized.onnx` `~23 MB` + `vocab.txt` `~232 KB`) into `bridge/models/minilm/` and the `TinyBERT-L-2` cross-encoder (~`4.3 MB`) into `bridge/models/ce/` (`~27 MB` total).
2. Downloads HaGeZi Multi domain blocklist (`~3.9 MB`, `~202k` domains) into `extension/data/hagezi-multi.txt`.
3. Generates a per-install random `24`-byte hex bearer token in `~/.search-engine/bridge.json` (`0600`, recording `url` from `SE_BRIDGE_PORT`) and initializes `~/.search-engine/policy.json` (`0600`, `mode: "off"`).
4. Verifies `python3` package imports (`numpy`, `onnxruntime`, `pypdf`, `yt_dlp`) and prints the OS install command if any are missing.

## 3. Activate `se-bridge` (`127.0.0.1:8771`)

Start the local bridge (required for PDFs, YouTube transcripts, `MiniLM-L6`/`TinyBERT-L-2` rerank/distill/topic-control/query-guard, Python HTTP `/fetch` fallback, and `gh` issue filing):

```bash
./scripts/start-bridge.sh [owner/repo]   # optional SE_BRIDGE_PORT (default 8771)
```

Runtime & process management:
- **Idempotent single-instance startup**: if `~/.search-engine/bridge.json` is absent, runs `--init` (`0600`); if `/health` already responds on `127.0.0.1:$SE_BRIDGE_PORT`, exits `0`; otherwise stops any prior PID in `~/.search-engine/bridge.pid`, launches in the background writing logs to `~/.search-engine/bridge.log` (truncated per start via `>`), and polls `/health` (`25`×`0.2s` = `5s`). One bridge instance per host (`bridge.pid` is shared).
- **Custom port**: export `SE_BRIDGE_PORT` before `--init` / `./scripts/start-bridge.sh` so `bridge.json` records `http://127.0.0.1:$SE_BRIDGE_PORT` for the extension.
- **Stop / Uninstall**: run `kill "$(cat ~/.search-engine/bridge.pid)"` to stop; remove `~/.search-engine/`, `bridge/models/`, and `extension/data/hagezi-multi.txt` to clean up local state.

Verify health & reported capabilities (`mcp`, `html_extract`, `tls_fetch`, `pdf`, `youtube_transcript`, `rerank`, `embed`, `query_guard`, `topic_control`, `issue_report`):
```bash
PORT="${SE_BRIDGE_PORT:-8771}"
TOKEN=$(python3 -c 'import json,os; print(json.load(open(os.path.expanduser("~/.search-engine/bridge.json")))["token"])')
curl -fsS -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$PORT/health"
```

Security guarantees:
- Binds strictly to `127.0.0.1:8771` with bearer auth checked via constant-time `hmac.compare_digest`.
- Enforces SSRF public-IP checks across redirects and `50 MB` PDF / `4 MB` text response limits.
- Never expose `8771` over LAN or commit `~/.search-engine/bridge.json`.

## 4. Install Extension in AntiGem

- **From Plugin Repository (downloads `extension/` only)**:
  1. Open **App plugins -> Repositories**, enter `lutherinodio/aurevena_engine-.` in **GitHub repository**, tap **Add repository**, then tap **Install** on **Aurevena Search**.
  2. Toggle **Aurevena Search** **On** and enable it in each agent's **MCP settings**.
  3. Copy `extension/data/hagezi-multi.txt` from this repo into `~/extensions/<installed-folder>/data/` for offline HaGeZi host vetting.
- **Manual ZIP or Forked Repo**:
  - For a custom fork/mirror: run `./scripts/fork-setup.sh <owner/repo> [plugin-id] [plugin-name]` to update `extension/manifest.json`, `antigem-plugins.json`, `bridge/se-bridge`, and `extension/worker.js`.
  - Run `./scripts/setup.sh` first so `extension/data/hagezi-multi.txt` is present, package cleanly via `./scripts/package-extension.sh`, install via **App plugins -> Add ZIP** (or add your fork URL under **Repositories**), toggle **On**, and enable it in **MCP settings**.

## 5. Run in Cuplivo & Standalone MCP Hosts

- **Cuplivo Native Plugin (`Plugins -> + -> Import from GitHub`)**:
  Enter `https://github.com/lutherinodio/aurevena_engine-.` (root [`plugin.json`](plugin.json) + [`cuplivo/main.js`](cuplivo/main.js)). Works standalone via public APIs, or call `configure_bridge` with your `~/.search-engine/bridge.json` token to route `scout`/`read` through local `se-bridge` (`127.0.0.1:8771`).

- **Cuplivo (Android & Desktop via Streamable HTTP MCP)**:
  Start `se-bridge` (`./scripts/start-bridge.sh`), then generate the ready-to-import JSON and paste it into Cuplivo (**Settings -> MCP -> Import JSON**):
  ```bash
  python3 bridge/se-bridge --cuplivo-config
  ```
  This uses `"type": "streamableHttp"` at `http://127.0.0.1:8771/mcp` with your `Authorization: Bearer <token>` header (works on Android + Termux without spawning subprocesses from Flutter, as well as Desktop).

- **Desktop `stdio` hosts (Cuplivo Desktop, Claude Desktop, Cursor, Windsurf, OpenCode)**:
  Run [`bridge/mcp_server.py`](bridge/mcp_server.py) over stdio (`scout`, `read`, `rerank`, `embed`, `dispatch`):
  ```json
  {
    "mcpServers": {
      "aurevena-search": {
        "type": "stdio",
        "command": "python3",
        "args": ["/ABS/PATH/TO/aurevena_engine-./bridge/mcp_server.py"]
      }
    }
  }
  ```

## 6. Host-Only Owner Management (Never Exposed to MCP Agents)

```bash
# Enable topic control (allow/block lists or custom SetFit topic heads)
python3 bridge/se-bridge --topic-fit rust --samples "+rust borrow checker|+rust tokio async|+rust cargo docs|-casino slots|-sports betting|-celebrity gossip"
python3 bridge/se-bridge --topic-set --mode block --allow "rust,tech" --block "gambling,celebrity"
python3 bridge/se-bridge --topic-clear all

# Domain trust overrides
python3 bridge/se-bridge --trust-set spam.example "reported SEO farm"
python3 bridge/se-bridge --trust-restore spam.example
```

## 7. `dispatch` -> GitHub Issues

- When `gh` CLI is authenticated and `issue_submit: true` in `bridge.json`, `dispatch` sanitizes `@mentions` and token strings, rate-limits (`<= 5/hr`), and submits a GitHub Issue via `gh issue create`.
- When `gh` is unauthenticated or `se-bridge` is offline, `dispatch` returns a pre-filled `https://github.com/<issue_repo>/issues/new?...` URL — no GitHub tokens ship with the extension.
