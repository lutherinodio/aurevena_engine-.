# Pipeline (`geometric/pipeline`)

Unified orchestration composing `noise`, `domain`, `ngram_head`, `isotropy`, `manifold`, `fusion`, and `graph` into a single scored rerank (`rerank_candidates_geometric` / `rerankCandidatesGeometric`).

## Why
Each module answers a different failure mode (boilerplate hijacking, domain drift, lexical spam, cone anisotropy, depth ambiguity, SEO cliques), and calling them ad-hoc would duplicate ordering/normalization logic and let the Python and JS ports drift apart. One shared entry point pins the composition — noise gate → domain simplex → n-gram head → isotropy → Poincaré → fusion → k-NN PPR — so `bridge/rerank_server.py`, headless search, and the `eval/` benchmark all score identically. (DPP `diversity` is applied separately at the distill layer, not inside this pipeline.)