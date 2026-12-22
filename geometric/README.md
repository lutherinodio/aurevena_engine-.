# Geometric Search Modules (`geometric/`)

Independent, zero-new-dependency geometric modules for `search-engine` (`extension/` + `bridge/`), staged here for empirical gap testing before live integration.

## Folder Map
- `isotropy/` — Spherical cone removal (`All-but-the-Top` deduplicated centroid & top-PC projection, query-safe + damped normalization).
- `noise/` — Orthonormal noise-subspace projection and query-relative spam/boilerplate attenuation.
- `domain/` — Cross-domain simplex alignment (`Bhattacharyya` affinity + excess off-domain drift rejection).
- `manifold/` — Poincaré ball hyperbolic distances and URL depth specificity scoring.
- `graph/` — Cosine k-NN consensus graph with mirror/same-host clique dampening and Personalized PageRank.
- `diversity/` — Orthogonal subspace greedy DPP / Gram-Schmidt selection replacing 1-NN MMR.
- `fusion/` — Weighted geometric-mean hybrid fusion with IDF constraint weights, dead-noise zeroing, and keyword-stuffing penalties.
- `ngram_head/` — Compact (`~27 KB` < 50 KB) pure-NumPy/JS signed char/word n-gram + `LogisticRegression` head (`int8_b64`).
- `pipeline/` — Unified `rerankCandidatesGeometric` / `rerank_candidates_geometric` composition.
- `eval/` — On-device quantized `MiniLM-L6` baseline-vs-geometric gap benchmarks and latency/RSS measurements.
