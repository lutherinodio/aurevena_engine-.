<p align="left">
  <img src="assets/aurevena-search-icon.jpg" width="84" alt="Aurevena Search" />
</p>

# Aurevena Search

Keyless web/news search, Markdown/PDF/YouTube reading, domain safety checks, and `MiniLM-L6` INT8 query-guard / semantic rerank / topic-control plugin + local Python bridge (`v1.30.0`).

## Local Bridge Activation (Required Per User)
Every user who installs **Aurevena Search** must have their setup/agent turn on the **local loopback connection** (`se-bridge` on `127.0.0.1:8771`) to activate neural & binary features:
- `MiniLM-L6` INT8 semantic rerank, extractive distillation (`distill: true`), corpus embeddings, semantic query guard, and topic control
- PDF text extraction & YouTube transcript fetching
- Automatic `gh` GitHub issue filing from `dispatch` (falls back to pre-filled GitHub Issue URLs when `gh` is unauthed or the bridge is offline)

Without `se-bridge` active, core web/news `scout`, HTML `read`, HaGeZi host vetting, pure-JS anomaly guards, and BM25 distillation fallback still run locally inside the extension.

## Commands (`extension/manifest.json`)

| Command | Purpose |
|---|---|
| `scout` | Web/news search (`10` default, up to `20`), multi-engine RRF fusion, site/wiki mapping, query/topic guards |
| `read` | Bounded Markdown reading, pagination, query section extraction, extractive distillation, PDF/YouTube |
| `pulse` | Direct X status reading + Google News mentions fallback |
| `dispatch` | Retry-verifies broken sites/engines and files straight to GitHub Issues (or returns a pre-filled issue link) |

Owner policy (`~/.search-engine/policy.json`), domain trust overrides (`~/.search-engine/distrust.json`), and bridge auth (`~/.search-engine/bridge.json`) stay host-owner only.

## Install & Activate

1. **Add AntiGem Plugin Repository**: add `lutherinodio/search-engine` in **Settings -> Custom AntiGem Plugins -> Repositories**, install **Aurevena Search**, and turn it **On**.
2. **Run Setup & Activate Local Connection**: see [SETUP.md](SETUP.md) for `./scripts/setup.sh` and `./scripts/start-bridge.sh`.

## License & Notices

Apache License 2.0 — see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
