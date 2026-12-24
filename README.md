# Aurevena Search

**Search the web without API keys. Read pages without noise. Rerank locally without leaving your machine.**

[![Version](https://img.shields.io/badge/version-v1.33.9-0ea5e9)](#commands-extensionmanifestjson)
[![CI](https://github.com/lutherinodio/aurevena_engine-./actions/workflows/ci.yml/badge.svg)](https://github.com/lutherinodio/aurevena_engine-./actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-22c55e)](LICENSE)
[![Bridge](https://img.shields.io/badge/se--bridge-127.0.0.1%3A8771-f59e0b)](#local-bridge-se-bridge-1270018771)
[![MCP Tools](https://img.shields.io/badge/MCP_tools-5-6366f1)](#commands-extensionmanifestjson)

Aurevena Search pairs a standalone browser-extension MCP plugin (`scout`, `read`, `pulse`, `dispatch`, `customize`) with an optional loopback Python bridge (`se-bridge`) running quantized `MiniLM-L6` + `TinyBERT-L-2` reranking geometry, SSRF-pinned fetching, PDF/YouTube extraction, and local domain safety checks.

> [!NOTE]
> **AI-Authored · Human Setup · Experimental:** Built by AI agents and configured on the host by a human maintainer. Core workflows function under automated CI checks, though not every file has been audited line by line — read [Development & Legal Notice](#development--legal-notice) before public reuse, and report issues on [GitHub Issues](https://github.com/lutherinodio/aurevena_engine-./issues) or via `dispatch`.

> [!TIP]
> **Visual Setup & License Explorer:** Open [`docs/index.html`](docs/index.html) in a browser for an interactive CSS GUI covering architecture, OS-specific bridge setup, config/env reference, and Apache-2.0 / GPL-3.0 / third-party license boundaries.

## Architecture at a Glance

```mermaid
flowchart TB
  Agent["AI Agent / MCP Host"] -->|scout, read, pulse, dispatch, customize| Ext["Extension Sandbox (extension/)"]
  subgraph ExtBox["Runs Offline Inside Browser Extension"]
    direction LR
    Guard["Query & Topic Guards + HaGeZi"]
    Engines["15 Engines + Site Mapper"]
    Reader["HTML -> Markdown + ~27 KB LogReg"]
    Prefs["se|prefs + Local Corpus Cache"]
  end
  Ext --> ExtBox
  Ext -.->|"127.0.0.1:8771 + Bearer Token (Optional)"| Bridge["se-bridge (bridge/)"]
  subgraph BridgeBox["Runs Locally When Activated"]
    direction LR
    MiniLM["MiniLM-L6 + TinyBERT-L-2 INT8 (~27 MB) · Rerank / DPP"]
    Media["pypdf + yt-dlp Transcripts"]
    Net["Pinned-IP Fetch + gh Dispatch"]
  end
  Bridge --> BridgeBox
```

| Mode | What Runs | Network / Footprint |
| --- | --- | --- |
| **Extension Standalone** | Web/news `scout`, HTML/MediaWiki/GitHub/arXiv `read`, `pulse`, pure-JS `~27 KB` char/word n-gram `LogisticRegression`, anomaly guards, and BM25+MMR distillation fallback. | Zero local server needed (`extension/` only). |
| **+ Local Bridge (`se-bridge`)** | `MiniLM-L6` embeddings, `TinyBERT-L-2` cross-encoder & tiny-MLP rerankers over the modular geometric stack, `pypdf` PDFs, `yt-dlp` YouTube transcripts, pinned-IP HTTP fallback, and rate-limited (`<= 5/hr`) `gh issue create`. | Loopback `127.0.0.1:8771` (`~27 MB` model weights on disk). |

## Local Bridge (`se-bridge`, `127.0.0.1:8771`)

Requires `python3`. Start the loopback helper via `./scripts/start-bridge.sh [owner/repo]` (idempotent; supports `SE_BRIDGE_PORT`, logs to `~/.search-engine/bridge.log`, manages `~/.search-engine/bridge.pid`, and initializes `~/.search-engine/bridge.json` when missing) to unlock `/health` capabilities (`mcp`, `html_extract`, `tls_fetch`, `pdf`, `youtube_transcript`, `rerank`, `embed`, `query_guard`, `topic_control`, `issue_report`):

- **`MiniLM-L6` INT8 ONNX + Modular Geometric Stack:** query-safe cone `isotropy`, `noise` subspace projection, `domain` simplex alignment (`Bhattacharyya` affinity), Poincaré ball depth specificity (`manifold`), duplicate-damped k-NN Personalized PageRank (`graph`), weighted geometric-mean IDF `fusion`, and orthogonal subspace DPP `distill` ([`geometric/`](geometric/README.md)).
- **Documents & Media:** `pypdf` extraction (`/extract/pdf`), `yt-dlp` caption transcripts (`/youtube/transcript`), DNS-rebinding-hardened pinned-IP Python HTTP fallback (`/fetch`), and `HTMLParser` fallback (`/extract/html`).
- **Headless REST:** plain `/scout` + `/read` POST endpoints backed by `headless_search.py` (strict argument validation, neural rerank & anomaly guards) for scripted research without an MCP host.
- **Issue Filing:** sanitized `gh` CLI submission for `dispatch` (`/issue`, falling back to pre-filled GitHub Issue URLs when `gh` is unauthed or the bridge is offline).

## Commands (`extension/manifest.json`)

| Command | Purpose & Key Options |
| --- | --- |
| `scout` | Keyless web/news search (`10` default, `1–20` via `max_results`; defaults to `format: "readable"` Markdown, or `format: "auto"` for structured JSON), `news`/`freshness`, multi-engine RRF `merge`, inline `fetch_top` (`0–5`), wiki/sitemap `site:<host>` mapping (`map_site`/`map_limit` `1–500`), query/topic guards (`<= 20` words). Leave `engines` omitted for general queries (`ddg`, `bing-rss`, `google-news`, `wikipedia`, `europepmc`, `hacker-news`, `stackexchange`, explicit `brave`, `google`, `reddit`, `quora`, `github`, `npm`, `arxiv`, `openalex`). |
| `read` | Clean Markdown reader for HTML, GitHub repos/issues/PRs/`blob/`, npm, PyPI, arXiv, EuropePMC/PubMed, RSS/Atom, sitemaps, JSON, PDFs, and YouTube (`1` `url` or `1–12` `urls`). Defaults to `format: "readable"` (`auto`/`markdown`/`text` return structured JSON with `outline`, `next_offset`, `links`, and `verdict`); supports `query` section filtering, `distill: true`, `max_chars`/`offset` pagination, `include_links` (up to `200`), and `save: true` (`~/fetched-pages`). |
| `pulse` | Direct X/Twitter status reading (tab + API/oEmbed) with Google News mentions fallback (`handle`, `url`, or `query`). |
| `dispatch` | Re-tests failing engines/sites/fetches (`report`) or reviews saved dispatches (`action: "review"`) and files via `se-bridge` or returns a pre-filled GitHub Issue URL. |
| `customize` | Persists runtime preferences (`default_max_results`, `default_lang`, `default_format`, `default_save_dir`, `default_distill`, `default_exclude_engines`, `enable_local_recall`, `enable_rerank`) + mutation audit ring across repo updates (`get`/`set`/`reset`), and manages local corpus (`corpus_list`/`corpus_forget`/`corpus_clear`) or ML telemetry/reset (`ml_stats`/`ml_reset`; destructive resets require `confirm: true`). |

> [!IMPORTANT]
> Owner topic policy (`~/.search-engine/policy.json`, initialized with `mode: "off"`), domain trust overrides (`~/.search-engine/distrust.json`), and bridge bearer auth (`~/.search-engine/bridge.json`, `24`-byte hex token) are host-only and cannot be modified through MCP tools.

<details>
<summary><strong>Example Research Loop (Scout -&gt; Batched Read -&gt; Customize)</strong></summary>

1. Discover lead sources as readable Markdown:

```json
{
  "tool": "scout",
  "args": {
    "query": "SQLite WAL mode concurrency limitations",
    "max_results": 6
  }
}
```

2. Follow primary docs in one batched budget-capped read:

```json
{
  "tool": "read",
  "args": {
    "urls": [
      "https://sqlite.org/wal.html",
      "https://sqlite.org/lockingv3.html"
    ],
    "query": "checkpoint readers writers",
    "max_chars": 4000
  }
}
```

3. Persist personal defaults across plugin updates:

```json
{
  "tool": "customize",
  "args": {
    "action": "set",
    "prefs": {
      "default_max_results": 8,
      "default_save_dir": "~/research-notes"
    }
  }
}
```

</details>

## Documentation

| Document | What It Covers |
| --- | --- |
| [SETUP.md](SETUP.md) | Manual setup, security guarantees, host config files, Cuplivo & stdio MCP wiring |
| [docs/index.html](docs/index.html) | Visual setup GUI, lifecycle, config/env reference & license explorer (open in a browser) |
| [geometric/README.md](geometric/README.md) | Per-module docs for the geometric rerank stack (Python + parity JS ports) |
| [extension/skills/aurevena-guide.md](extension/skills/aurevena-guide.md) | Agent-facing skill: query writing, tool routing & safety rules |
| [NOTICE](NOTICE) · [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) | AI-authorship scope, fork/trademark rules & third-party license boundaries |

## Install & Activate

### A. Plugin Repository (Recommended for AntiGem)
1. Open **App plugins -> Repositories** in AntiGem.
2. Enter `lutherinodio/aurevena_engine-.` in **GitHub repository**, tap **Add repository**, then tap **Install** on **Aurevena Search**.
3. Toggle **Aurevena Search** **On** under **Installed**, then select it in each agent's **MCP settings**.

> **Note:** Repository installs download only `extension/` (`antigem-plugins.json`). For `se-bridge` (pinned Hugging Face commits `751bff3` `MiniLM-L6` + `b76bb5e` `TinyBERT-L-2` ONNX with SHA-256 verification, PDFs, YouTube transcripts) and offline `hagezi-multi.txt` (`~3.9 MB`), clone this repo, run `./scripts/setup.sh` + `./scripts/start-bridge.sh` (see [SETUP.md](SETUP.md)), and copy `extension/data/hagezi-multi.txt` into the installed plugin's `data/` folder.

### B. Local Folder / Fork / ZIP
1. Clone (or fork) this repo; to rebrand a fork idempotently to your own GitHub repo/ID, run `./scripts/fork-setup.sh <owner/repo> [plugin-id] [plugin-name]`.
2. Run `./scripts/setup.sh` + `./scripts/start-bridge.sh`.
3. Package a deterministic ZIP via `./scripts/package-extension.sh` (outputs `dist/<id>-<version>.zip` + SHA-256), then open **App plugins -> Add ZIP**, toggle **On**, and enable it in **MCP settings**.

## Development & Legal Notice

1. **AI Authorship & Audit Scope:** Code and documentation in this repository were generated with AI agents; a human maintainer (`lutherinodio`) selected the features, configured the host environment, and oversaw issue fixes. Automated syntax checks and unit tests run in CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)), but not every line of every module has been manually security-audited.
2. **Copyright Scope (No Claim Over Pure AI Output):** Under U.S. copyright law (and U.S. Copyright Office guidance), material generated purely by AI from prompts without sufficient human expressive control or creative modification is **not copyrightable**. The Apache License 2.0 `Copyright 2026 lutherinodio` notice covers only original human-authored text, code edits, documentation, or creative selection/arrangement where legally protectable, and asserts no exclusive rights over unedited AI-generated code blocks.
3. **No Warranty & No Liability ([`LICENSE`](LICENSE), Sections 7–9):** The software is provided **"AS IS"**, without express or implied warranties of security, accuracy, uptime, or fitness for a particular purpose. Contributors are not liable for damages arising from running, modifying, or redistributing this repository. Anyone distributing modified forks assumes sole responsibility for their own builds and warranties.
4. **Trademarks & Forks ([`LICENSE`](LICENSE), Section 6):** Apache-2.0 grants no trademark rights. Redistributed or modified builds must not misrepresent themselves as official releases of `lutherinodio/aurevena_engine-.` — use [`scripts/fork-setup.sh`](scripts/fork-setup.sh) to assign your own plugin ID, name, and issue tracker.
5. **External Search & Third-Party Licenses ([`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)):** Queries and fetched pages still contact external search engines and origin websites (which may enforce bot gates or terms of service), and extracted text is always marked `untrusted: true`. Optional model weights (`all-MiniLM-L6-v2`, Apache-2.0) and runtime blocklists (`HaGeZi`, GPL-3.0 data) are downloaded separately and remain governed by their upstream licenses.
6. **Issue Reporting:** Found a bug, parser failure, or security concern? Open an issue directly on [GitHub Issues](https://github.com/lutherinodio/aurevena_engine-./issues) (never attach `~/.search-engine/bridge.json` or bearer tokens).

## License & Notices

Apache License 2.0 — see [LICENSE](LICENSE), [NOTICE](NOTICE) (AI-authorship & modification scope), and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
