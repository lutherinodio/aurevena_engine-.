# Third-Party Notices & Supply-Chain Boundaries

[![Repo Payload](https://img.shields.io/badge/repo_payload-pure_source_(Apache--2.0)-22c55e)](LICENSE)
[![Model Weights](https://img.shields.io/badge/model_weights-Apache--2.0_(SHA--256_pinned)-0ea5e9)](#pinned-host-artifacts--integrity)
[![Blocklist Data](https://img.shields.io/badge/blocklist_data-GPL--3.0_(runtime_fetch)-f59e0b)](#pinned-host-artifacts--integrity)
[![Web Content](https://img.shields.io/badge/web_content-untrusted_%2F_source--licensed-6366f1)](#downstream-redistribution--corpus-checklist)

This file tracks every third-party model, blocklist, runtime library, and external content boundary used alongside **Aurevena Search** (see [LICENSE](LICENSE) and [NOTICE](NOTICE) for core project terms and AI-authorship scope).

> [!IMPORTANT]
> **Clean-Room Repository Boundary:** Neither pre-trained ONNX model weights nor GPL-3.0 DNS blocklist files are committed to git or bundled into `dist/*.zip` by default. `scripts/setup.sh` fetches those optional components separately onto the host at setup time under their own upstream licenses.

## License & Supply-Chain Boundary Diagram

```mermaid
flowchart TB
  subgraph Repo["Distributed in Git & Extension ZIP (Apache-2.0 + NOTICE)"]
    direction LR
    Ext["extension/ (JS + ~27 KB n-gram head)"]
    Bridge["bridge/ (Python IPC & HTTP server)"]
    Geo["geometric/ (pure JS/NumPy modules)"]
    Scripts["scripts/ (setup, fork, package)"]
  end

  subgraph Setup["Optional Host Downloads via scripts/setup.sh"]
    direction LR
    MiniLM["Xenova/all-MiniLM-L6-v2 @ 751bff3 (Apache-2.0, SHA-256 verified)"]
    HaGeZi["HaGeZi Multi Blocklist (GPL-3.0 plain-text host data)"]
  end

  subgraph Runtime["Host Python Runtime & External Content"]
    direction LR
    Libs["numpy, pypdf (BSD-3) / onnxruntime (MIT) / yt-dlp (Unlicense)"]
    Web["Web & MediaWiki Extracts (CC BY-SA 3.0/4.0, untrusted: true)"]
  end

  Repo -.->|"optional local fetch"| Setup
  Repo -.->|"host imports & HTTPS requests"| Runtime
```

## Pinned Host Artifacts & Integrity

| Artifact | Upstream Source | License | Integrity / Handling |
| --- | --- | --- | --- |
| `bridge/models/minilm/model_quantized.onnx` (`~23 MB`) | [`Xenova/all-MiniLM-L6-v2`](https://huggingface.co/Xenova/all-MiniLM-L6-v2/tree/751bff37182d3f1213fa05d7196b954e230abad9) (`751bff37182d3f1213fa05d7196b954e230abad9`) | `Apache-2.0` | SHA-256 `afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1` (verified by `scripts/setup.sh`) |
| `bridge/models/minilm/vocab.txt` (`~232 KB`) | [`Xenova/all-MiniLM-L6-v2`](https://huggingface.co/Xenova/all-MiniLM-L6-v2/tree/751bff37182d3f1213fa05d7196b954e230abad9) (`751bff37182d3f1213fa05d7196b954e230abad9`) | `Apache-2.0` | SHA-256 `07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3` (verified by `scripts/setup.sh`) |
| `bridge/models/ce/model_quantized.onnx` (`~4.3 MB`) | [`Xenova/ms-marco-TinyBERT-L-2-v2`](https://huggingface.co/Xenova/ms-marco-TinyBERT-L-2-v2/tree/b76bb5e1fefd66aa36cd108622d768e86c015ff1) (`b76bb5e1fefd66aa36cd108622d768e86c015ff1`) | `Apache-2.0` | SHA-256 `026c2ec3257cd351696e45bbd6040bb83cf818ba89059b4344bd6350138b62ce` (verified by `scripts/setup.sh`) |
| `extension/data/hagezi-multi.txt` (`~3.9 MB`) | [`hagezi/dns-blocklists`](https://github.com/hagezi/dns-blocklists) ([GPL-3.0 LICENSE](https://github.com/hagezi/dns-blocklists/blob/main/LICENSE)) | `GPL-3.0` | Dynamic upstream blocklist fetched at setup; read locally as plain-text host-vetting data (not compiled into extension code) |

## Host Python / Runtime Libraries

Installed separately by the host (`pip install -r bridge/requirements.txt` or Termux `pkg`) and not vendored inside this repository:

| Library | Requirement | License | Role in `se-bridge` |
| --- | --- | --- | --- |
| `numpy` | `>=1.26.0` | `BSD-3-Clause` | Vector geometry, isotropy, simplex alignment, DPP, and n-gram LogReg |
| `onnxruntime` | `>=1.17.0` | `MIT` | Local quantized `MiniLM-L6` ONNX inference |
| `pypdf` | `>=4.0.0` | `BSD-3-Clause` | PDF text extraction (`/extract/pdf`) |
| `yt-dlp` | `>=2024.1.0` | `Unlicense` | YouTube caption transcript retrieval (`/youtube/transcript`) |

## Downstream Redistribution & Corpus Checklist

> [!TIP]
> Use [`scripts/package-extension.sh`](scripts/package-extension.sh) to build clean, deterministic ZIPs that exclude `bridge/models/`, `extension/data/` (`hagezi-multi.txt`), and local host configs (`~/.search-engine/*`).

| Distribution Scenario | Required Obligations |
| --- | --- |
| **Source-only fork / mirror** | Keep `LICENSE` (canonical Apache-2.0), retain `NOTICE`, note changed files (Apache-2.0 Section 4(b)), and run `./scripts/fork-setup.sh <owner/repo> [plugin-id] [plugin-name]` so your fork uses its own identity and issue tracker. |
| **Bundling `all-MiniLM-L6-v2` weights** | Include Apache-2.0 license text, credit `sentence-transformers/all-MiniLM-L6-v2` and `Xenova/all-MiniLM-L6-v2`, preserve commit/SHA-256 provenance, and disclose any re-quantization or fine-tuning. |
| **Bundling `hagezi-multi.txt`** | Retain attribution to `hagezi/dns-blocklists` and distribute the blocklist file with the `GPL-3.0` license terms and corresponding source/update reference. |
| **Training on fetched Wikipedia / MediaWiki pages** | Preserve upstream `CC BY-SA 3.0` / `CC BY-SA 4.0` attribution and share-alike obligations required by the source wikis; remember all fetched page content carries `untrusted: true`. |
