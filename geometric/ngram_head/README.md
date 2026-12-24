# Hashed Char/Word N-Gram + LogisticRegression Head (`ngram_head`)

Ultra-lightweight (`~27 KB` serialized base64-int8 across 4 heads, `< 50 KB` cap) signed-feature-hashing (`D = 4096`) classifier using word 1–2-grams and boundary-padded character 3–5-grams + CJK bigrams, with exact hash parity between Python NumPy and pure JS.

## Why
- Zero ONNX/bridge dependency: runs offline in sub-millisecond pure JS (`atob` + sparse signed accumulator dot-product) or vectorized NumPy.
- Captures morphological/lexical signals missed by scalar heuristics (`seo_spam`, `boilerplate_nav`, `biomedical`, `prompt_injection`) within a `< 50 KB` byte budget.
