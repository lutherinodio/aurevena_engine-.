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

## 2. Download Tiny Models & Blocklist + Initialize Host Config

```bash
chmod +x scripts/setup.sh scripts/start-bridge.sh
./scripts/setup.sh lutherinodio/search-engine
```

This idempotently:
1. Downloads `MiniLM-L6` INT8 (`model_quantized.onnx` + `vocab.txt`, ~`23 MB`) into `bridge/models/minilm/`.
2. Downloads HaGeZi Multi domain blocklist into `extension/data/hagezi-multi.txt`.
3. Generates a per-install random `24`-byte hex bearer token in `~/.search-engine/bridge.json` (`0600`) and initializes `~/.search-engine/policy.json` (`mode: "off"`).

## 3. Activate the Local Connection (Required Per User)

Every individual user needs their agent (or shell startup) to turn on the local `127.0.0.1:8771` bridge connection so **Aurevena Search** unlocks neural rerank, `distill: true`, topic control, PDFs, YouTube transcripts, and GitHub issue filing:

```bash
./scripts/start-bridge.sh
```

Verify activation manually at any time:
```bash
TOKEN=$(python3 -c 'import json,os; print(json.load(open(os.path.expanduser("~/.search-engine/bridge.json")))["token"])')
curl -fsS -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8771/health
```

Security guarantees:
- Binds strictly to `127.0.0.1:8771` with per-install bearer auth.
- Never expose `8771` over LAN or commit `~/.search-engine/bridge.json`.

## 4. Install Extension in AntiGem

- **From Plugin Repository**: add `lutherinodio/search-engine` in **Settings -> Custom AntiGem Plugins -> Repositories**, install **Aurevena Search**, and turn it **On**.
- **Or Manual Folder/ZIP**: package `extension/` and install via **Custom AntiGem Plugins -> Install ZIP**.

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

## 6. `report_issue` -> GitHub Issues

- On a host where the owner is logged into `gh` CLI (`issue_submit: true` in `bridge.json`), `report_issue` sanitizes `@mentions`/tokens, rate-limits (`<= 5/hr`), and files a GitHub Issue via `gh issue create`.
- On any external install without `gh` auth (or with `se-bridge` offline), `report_issue` returns a pre-filled `https://github.com/<issue_repo>/issues/new?...` URL — zero GitHub tokens ship with the extension.
