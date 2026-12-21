# Aurevena Search — Manual Setup & Security Guide

Follow these steps when setting up **Aurevena Search** on a host. Never grant external agents write access to `~/.search-engine/` or GitHub credentials.

## 1. Install Python Dependencies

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
./scripts/setup.sh lutherinodio/search-engine
```

This idempotently:
1. Downloads `MiniLM-L6` INT8 (`model_quantized.onnx` `22 MB` + `vocab.txt` `227 KB`, `~23 MB` total) into `bridge/models/minilm/`.
2. Downloads HaGeZi Multi domain blocklist (`~3.9 MB`, `~202k` domains) into `extension/data/hagezi-multi.txt`.
3. Generates a per-install random `24`-byte hex bearer token in `~/.search-engine/bridge.json` (`0600`) and initializes `~/.search-engine/policy.json` (`mode: "off"`).

## 3. Activate `se-bridge` (`127.0.0.1:8771`)

Start the local bridge (required for PDFs, YouTube transcripts, `MiniLM-L6` rerank/distill/topic-control/query-guard, Python HTTP `/fetch` fallback, and `gh` issue filing):

```bash
./scripts/start-bridge.sh
```

Verify health & reported capabilities (`html_extract`, `tls_fetch`, `pdf`, `youtube_transcript`, `rerank`, `embed`, `query_guard`, `topic_control`, `issue_report`):
```bash
TOKEN=$(python3 -c 'import json,os; print(json.load(open(os.path.expanduser("~/.search-engine/bridge.json")))["token"])')
curl -fsS -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8771/health
```

Security guarantees:
- Binds strictly to `127.0.0.1:8771` with bearer auth checked via constant-time `hmac.compare_digest`.
- Enforces SSRF public-IP checks across redirects and `50 MB` PDF / `4 MB` text response limits.
- Never expose `8771` over LAN or commit `~/.search-engine/bridge.json`.

## 4. Install Extension in AntiGem

- **From Plugin Repository (downloads `extension/` only)**:
  1. Open **App plugins -> Repositories**, enter `lutherinodio/search-engine` in **GitHub repository**, tap **Add repository**, then tap **Install** on **Aurevena Search**.
  2. Toggle **Aurevena Search** **On** and enable it in each agent's **MCP settings**.
  3. Copy `extension/data/hagezi-multi.txt` from this repo into `~/extensions/<installed-folder>/data/` for offline HaGeZi host vetting.
- **Manual ZIP**: run `./scripts/setup.sh` first so `extension/data/hagezi-multi.txt` is present, package `extension/`, install via **App plugins -> Add ZIP**, toggle **On**, and enable it in **MCP settings**.

## 5. Host-Only Owner Management (Never Exposed to MCP Agents)

```bash
# Enable topic control (allow/block lists or custom SetFit topic heads)
python3 bridge/se-bridge --topic-fit rust --samples "+rust borrow checker|+rust tokio async|+rust cargo docs|-casino slots|-sports betting|-celebrity gossip"
python3 bridge/se-bridge --topic-set --mode block --allow "rust,tech" --block "gambling,celebrity"
python3 bridge/se-bridge --topic-clear all

# Domain trust overrides
python3 bridge/se-bridge --trust-set spam.example "reported SEO farm"
python3 bridge/se-bridge --trust-restore spam.example
```

## 6. `dispatch` -> GitHub Issues

- When `gh` CLI is authenticated and `issue_submit: true` in `bridge.json`, `dispatch` sanitizes `@mentions` and token strings, rate-limits (`<= 5/hr`), and submits a GitHub Issue via `gh issue create`.
- When `gh` is unauthenticated or `se-bridge` is offline, `dispatch` returns a pre-filled `https://github.com/<issue_repo>/issues/new?...` URL — no GitHub tokens ship with the extension.
