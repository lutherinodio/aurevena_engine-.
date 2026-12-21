<p align="left">
  <img src="assets/aurevena-search-icon.jpg" width="84" alt="Aurevena Search" />
</p>

# Aurevena Search

Keyless web/news search, clean Markdown/PDF/YouTube reading, domain safety checks, and `MiniLM-L6` INT8 semantic rerank, distillation, query-guard & topic-control MCP plugin + local Python bridge (`v1.30.0`).

## Local Bridge (`se-bridge`, `127.0.0.1:8771`)
Activate the loopback bridge per host via `./scripts/start-bridge.sh` to unlock neural and binary capabilities:
- **`MiniLM-L6` INT8 ONNX (`~23 MB` on disk, `~88 MB` RSS via `onnxruntime` + `numpy`)**: semantic search reranking (`/rerank`), embeddings (`/embed`), query-focused extractive distillation (`distill: true` via `/distill`), semantic query guard/classifier (`/guard/query`, `/guard/fit`), and SetFit topic control (`/topic/score`)
- **Documents & Media**: `pypdf` PDF extraction (`/extract/pdf`), `yt-dlp` YouTube caption transcripts (`/youtube/transcript`), Python `urllib.request` HTTP fallback (`/fetch`), and `HTMLParser` fallback (`/extract/html`)
- **Issue Filing**: sanitized, rate-limited (`<= 5/hr`) `gh issue create` submission for `dispatch` (`/issue`, falling back to pre-filled GitHub Issue URLs when `gh` is unauthed or the bridge is offline)

**Without `se-bridge` running**, core web/news `scout`, MediaWiki/HTML `read` (clean GFM tables, lazy `data-src` images, portrait upscaling, `save` to `.md`), `pulse`, pure-JS anomaly/topic guards, and BM25+MMR distillation fallback still run inside the extension.

## Commands (`extension/manifest.json`)

| Command | Purpose & Key Options |
|---|---|
| `scout` | Keyless web/news search (`10` default, `1–20` via `max_results`), `news`/`freshness`, multi-engine RRF `merge`, inline `fetch_top` (`0–5`), wiki/sitemap `site:<host>` mapping (`map_site`/`map_limit` `1–500`), query/topic guards (`<= 20` words). Leave `engines` omitted for broad search (`ddg`, `bing-rss`, `google-news`, `wikipedia`, `europepmc`, `hacker-news`, `stackexchange`, explicit `brave`). |
| `read` | Clean Markdown reader for HTML, GitHub `/blob/`, EuropePMC/PubMed, RSS/Atom, sitemaps, PDFs, and YouTube (`1` `url` or `1–12` `urls`). Defaults to `format: "readable"` (`auto`/`markdown`/`text` return structured JSON with `outline`, `next_offset`, `links`, and `verdict`); supports `query` section filtering, `distill: true`, `max_chars`/`offset` pagination, `include_links` (up to `200`), and `save: true` (`~/fetched-pages`). |
| `pulse` | Direct X/Twitter status reading (tab + API/oEmbed) with Google News mentions fallback (`handle`, `url`, or `query`). |
| `dispatch` | Re-tests failing engines/sites/fetches (`report`) or reviews saved reports (`action: "review"`) and files via `se-bridge` or returns a pre-filled GitHub Issue URL. |

Owner policy (`~/.search-engine/policy.json`), domain trust overrides (`~/.search-engine/distrust.json`), and bridge bearer auth (`~/.search-engine/bridge.json`) are host-only and read-only inside the extension.

## Install & Activate

Because ONNX weights (`~23 MB`) and the HaGeZi domain list (`3.9 MB`) are not committed to Git:

1. **Setup Models, Blocklist & Config**: clone this repo and run `./scripts/setup.sh` + `./scripts/start-bridge.sh` (see [SETUP.md](SETUP.md)).
2. **Install Extension in AntiGem**:
   - **Plugin Repository**: add `lutherinodio/search-engine` in **Settings -> Custom AntiGem Plugins -> Repositories**, install **Aurevena Search**, and enable it (copy `extension/data/hagezi-multi.txt` into the installed plugin's `data/` folder if you want local HaGeZi host vetting offline).
   - **Local Folder / ZIP**: package `extension/` *after* running `./scripts/setup.sh` so `extension/data/hagezi-multi.txt` is bundled directly.

## License & Notices

Apache License 2.0 — see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
