
# Aurevena Search

Keyless web/news search, clean Markdown/PDF/YouTube reading, domain safety checks, `MiniLM-L6` INT8 geometric semantic reranking & orthogonal DPP distillation, `~27 KB` pure-NumPy/JS char/word n-gram `LogisticRegression` filtering, runtime user customization (`customize`), query-guard & topic-control MCP plugin + local Python bridge (`v1.32.4`).

> **Development Note**: Built by AI agents and configured on the host by a human maintainer. Core workflows currently function, though not every file has been audited line by line and parts remain experimental. Report any bugs or issues directly on [GitHub Issues](https://github.com/lutherinodio/search-engine/issues) or via `dispatch`.
>
> **Visual Setup & License Explorer**: Open [`docs/index.html`](docs/index.html) in a browser for an interactive CSS GUI covering architecture, OS-specific bridge setup, config/env reference, and Apache-2.0 / GPL-3.0 / third-party license boundaries.

## Local Bridge (`se-bridge`, `127.0.0.1:8771`)
Requires `python3`. Activate the loopback bridge per host via `./scripts/start-bridge.sh [owner/repo]` (idempotent; supports `SE_BRIDGE_PORT`, logs to `~/.search-engine/bridge.log`, manages `~/.search-engine/bridge.pid`, and auto-initializes `~/.search-engine/bridge.json` on missing config) to unlock `/health` capabilities (`html_extract`, `tls_fetch`, `pdf`, `youtube_transcript`, `rerank`, `embed`, `query_guard`, `topic_control`, `issue_report`):
- **`MiniLM-L6` INT8 ONNX + Modular Geometric Stack (`~23 MB` model, `~84–88 MB` RSS via `onnxruntime` + `numpy`)**: query-safe cone `isotropy`, `noise` subspace projection, `domain` simplex alignment (`Bhattacharyya` affinity), Poincaré ball depth specificity (`manifold`), duplicate-damped k-NN Personalized PageRank (`graph`), weighted geometric-mean IDF `fusion`, and orthogonal subspace DPP `distill` ([`geometric/`](geometric/README.md))
- **Documents & Media**: `pypdf` PDF extraction (`/extract/pdf`), `yt-dlp` YouTube caption transcripts (`/youtube/transcript`), Python `urllib.request` HTTP fallback (`/fetch`), and `HTMLParser` fallback (`/extract/html`)
- **Issue Filing**: sanitized, rate-limited (`<= 5/hr`) `gh issue create` submission for `dispatch` (`/issue`, falling back to pre-filled GitHub Issue URLs when `gh` is unauthed or the bridge is offline)

**Without `se-bridge` running**, core web/news `scout`, MediaWiki/HTML `read` (clean GFM tables, lazy `data-src` images, portrait upscaling, `save` to `.md`), `pulse`, pure-JS `~27 KB` hashed char/word n-gram + `int8` `LogisticRegression` classifier (`extension/lib/geometric/ngram_head/`), anomaly/topic guards, and BM25+MMR distillation fallback still run offline inside the extension.

## Commands (`extension/manifest.json`)

| Command | Purpose & Key Options |
|---|---|
| `scout` | Keyless web/news search (`10` default, `1–20` via `max_results`; defaults to `format: "readable"` Markdown, or `format: "auto"` for structured JSON), `news`/`freshness`, multi-engine RRF `merge`, inline `fetch_top` (`0–5`), wiki/sitemap `site:<host>` mapping (`map_site`/`map_limit` `1–500`), query/topic guards (`<= 20` words). Leave `engines` omitted for broad search (`ddg`, `bing-rss`, `google-news`, `wikipedia`, `europepmc`, `hacker-news`, `stackexchange`, explicit `brave`, `google`, `reddit`, `quora`, `github`, `npm`, `openalex`). |
| `read` | Clean Markdown reader for HTML, GitHub repos/issues/PRs/`blob/`, npm, PyPI, arXiv, EuropePMC/PubMed, RSS/Atom, sitemaps, JSON, PDFs, and YouTube (`1` `url` or `1–12` `urls`). Defaults to `format: "readable"` (`auto`/`markdown`/`text` return structured JSON with `outline`, `next_offset`, `links`, and `verdict`); supports `query` section filtering, `distill: true`, `max_chars`/`offset` pagination, `include_links` (up to `200`), and `save: true` (`~/fetched-pages`). |
| `pulse` | Direct X/Twitter status reading (tab + API/oEmbed) with Google News mentions fallback (`handle`, `url`, or `query`). |
| `dispatch` | Re-tests failing engines/sites/fetches (`report`) or reviews saved reports (`action: "review"`) and files via `se-bridge` or returns a pre-filled GitHub Issue URL. |
| `customize` | Persists runtime preferences (`default_max_results`, `default_lang`, `default_format`, `default_save_dir`, `default_distill`, `default_exclude_engines`, `enable_local_recall`, `enable_rerank`) + mutation audit ring across repo updates (`get`/`set`/`reset`), and manages local corpus (`corpus_list`/`corpus_forget`/`corpus_clear`) or ML observability/reset (`ml_stats`/`ml_reset`; destructive resets require `confirm: true`). |

Owner policy (`~/.search-engine/policy.json`, initialized with `mode: "off"`), domain trust overrides (`~/.search-engine/distrust.json`), and bridge bearer auth (`~/.search-engine/bridge.json`, `24`-byte hex token) are host-only and read-only inside the extension.

## Install & Activate

### A. Plugin Repository (Recommended for AntiGem)
1. Open **App plugins -> Repositories** in AntiGem.
2. Enter `lutherinodio/search-engine` in **GitHub repository**, tap **Add repository**, then tap **Install** on **Aurevena Search**.
3. Toggle **Aurevena Search** **On** under **Installed**, then select it in each agent's **MCP settings**.

> **Note:** Repository installs download only `extension/` (`antigem-plugins.json`). For `se-bridge` (PDFs, YouTube transcripts, `MiniLM-L6` ONNX) and offline `hagezi-multi.txt` (`3.9 MB`), clone this repo, run `./scripts/setup.sh` + `./scripts/start-bridge.sh` (see [SETUP.md](SETUP.md)), and copy `extension/data/hagezi-multi.txt` into the installed plugin's `data/` folder.

### B. Local Folder / Fork / ZIP
1. Clone (or fork) this repo; to rebrand a fork to your own GitHub repo/ID, run `./scripts/fork-setup.sh <owner/repo> [plugin-id] [plugin-name]`.
2. Run `./scripts/setup.sh` + `./scripts/start-bridge.sh`.
3. Package a clean ZIP via `./scripts/package-extension.sh` (outputs `dist/<id>-<version>.zip`), then open **App plugins -> Add ZIP**, toggle **On**, and enable it in **MCP settings**.

## License & Notices

Apache License 2.0 — see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
