# Third-Party Notices

This repository does not redistribute pre-trained model weights or DNS blocklists; `scripts/setup.sh` fetches optional components separately under their respective licenses:

1. **sentence-transformers/all-MiniLM-L6-v2** (`MiniLM-L6` INT8 quantized ONNX + `vocab.txt`)
   - License: Apache License 2.0
   - Source: https://huggingface.co/Xenova/all-MiniLM-L6-v2

2. **HaGeZi Multi Domain Blocklist** (`extension/data/hagezi-multi.txt`)
   - Maintainer: HaGeZi DNS Blocklists (`hagezi/dns-blocklists`)
   - License: GPL-3.0 (used at runtime as optional local host-vetting data downloaded during setup, not compiled into extension code; see https://github.com/hagezi/dns-blocklists/blob/main/LICENSE)

3. **Python / Node runtime libraries** (`numpy`, `onnxruntime`, `pypdf`, `yt-dlp`)
   - Subject to their respective upstream open-source licenses (`BSD-3-Clause`, `MIT`, `BSD`, `Unlicense`).

4. **Downstream Corpus / Wiki Training Note**
   - If you train embeddings or rerankers on downloaded MediaWiki/Wikipedia pages, retain upstream `CC BY-SA 3.0` / `CC BY-SA 4.0` attribution as required by those sources.
