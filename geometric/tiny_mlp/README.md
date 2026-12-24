# Tiny MLP Rerank & Slop Detectors (`geometric/tiny_mlp`)

Pretrained compact MLP scorers serialized as int8-quantized JSON (`pretrained_mlp.json`, ~64 KB), evaluated by a tiny pure-NumPy forward pass — no extra ONNX session beyond the frozen encoders. Python-side only (no JS port); consumed by `bridge/rerank_server.py` and the headless reranker.

## What It Scores
- `build_rerank_features` — 1155-dim Sentence-BERT-style interaction matrix per candidate: `d_vec`, `q⊙d`, `|q−d|` (384-dim each) plus `cos`, lexical-coverage & authority scalars.
- `build_slop_features` — 392-dim vector (`d_vec` + 8 surface signals: warez/clickbait phrasing, doc-authority TLDs) for low-cost slop filtering.

## Why
A 32-unit hidden MLP over frozen MiniLM features captures nonlinear relevance/slop patterns that scalar thresholds miss, while staying JSON-serializable and deterministic. Trained by `scripts/train_tiny_mlp.py` with cross-topic hard negatives and TinyBERT-L-2 distillation.