# search-engine

Keyless web/news search, Markdown/PDF/YouTube page extraction, domain safety checks, and `MiniLM-L6` INT8 query-guard / rerank / topic-control extension + local Python bridge.

## Tools (`extension/manifest.json`)

| Tool | Purpose |
|---|---|
| `search` | Web/news search, multi-engine RRF fusion, site/wiki mapping, query/topic guards |
| `fetch_page` | Bounded Markdown extraction, pagination, query section focus, extractive distillation, PDF/YouTube |
| `check_x` | Direct X status extraction + Google News fallback |
| `report_issue` | Retry-verifies broken sites/engines and files straight to GitHub Issues (or returns a pre-filled issue URL) |

No privileged configuration tool is exposed over MCP; policy (`~/.search-engine/policy.json`), distrust overrides (`~/.search-engine/distrust.json`), and bridge auth (`~/.search-engine/bridge.json`) are strictly host-owner managed.

## Quick Start

See [SETUP.md](SETUP.md) for agent/manual installation and security boundaries.

## License

Apache License 2.0 — see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
