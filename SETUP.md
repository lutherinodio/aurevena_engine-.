# Manual Setup & Security Guide

Follow these steps when installing `search-engine` + `se-bridge` on a host. Never grant external agents write access to `~/.search-engine/` or GitHub credentials.

## 1. Install Python Dependencies

- Linux / macOS:
  ```bash
  pip install -r bridge/requirements.txt
  ```
- Android / Termux:
  ```bash
  pkg install python-numpy python-onnxruntime pypdf yt-dlp
  ```

## 2. Download Models & Blocklist + Generate Bridge Token

```bash
chmod +x scripts/setup.sh
./scripts/setup.sh <owner>/<repo>
```

This does four things:
1. Downloads `MiniLM-L6` INT8 (`model_quantized.onnx` + `vocab.txt`, ~`23 MB`) into `bridge/models/minilm/`.
2. Downloads HaGeZi Multi domain list into `extension/data/hagezi-multi.txt`.
3. Generates a per-install random `24`-byte hex bearer token in `~/.search-engine/bridge.json` (`0600`) and initializes `~/.search-engine/policy.json` (`mode: "off"`).
4. Leaves `issue_repo` pointed at `<owner>/<repo>`.

## 3. Start `se-bridge` (loopback only)

```bash
python3 bridge/se-bridge
```

- Binds strictly to `127.0.0.1:8771` with bearer auth.
- Never expose `8771` over LAN or commit `~/.search-engine/bridge.json`.

## 4. Load the Extension

Load `extension/` in your WebView / Chromium extension host (`permissions: ["storage", "tabs", "scripting", "antigemFiles"]`).

## 5. Host-Only Owner Management (Never Exposed to MCP Agents)

```bash
# Enable topic control (allow/block lists or custom trained topic heads)
python3 bridge/se-bridge --topic-fit rust --samples "+rust borrow checker|+rust tokio async|+rust cargo docs|-casino slots|-sports betting|-celebrity gossip"
python3 bridge/se-bridge --topic-set --mode block --allow "rust,tech" --block "gambling,celebrity"
python3 bridge/se-bridge --topic-clear all

# Domain trust overrides
python3 bridge/se-bridge --trust-set spam.example "reported SEO farm"
python3 bridge/se-bridge --trust-restore spam.example
```

## 6. `report_issue` -> GitHub Issues

- On a host where the owner is logged into `gh` CLI (`issue_submit: true` in `bridge.json`), `report_issue` sanitizes `@mentions`/tokens, rate-limits (`<= 5/hr`), and opens a GitHub Issue via `gh issue create`.
- On any external install without `gh` auth (or with `bridge` offline), `report_issue` returns a pre-filled `https://github.com/<issue_repo>/issues/new?...` URL — zero GitHub tokens ship with the extension.
