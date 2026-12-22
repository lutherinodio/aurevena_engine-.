# Diversity (`geometric/diversity`)

Subspace-volume greedy DPP / Gram-Schmidt orthogonal selection for snippet diversification and distillation.

## Why
Linear MMR (`max_j sim(s_i, s_j)`) only penalizes proximity to a single nearest neighbor, allowing paraphrases or linear combinations of already-picked subtopics to slip through. Tracking the orthonormal basis `Q` of selected vectors scores each candidate by `rel^alpha * ||v_perp||^2` so multi-sentence semantic overlap is suppressed across the whole spanned subspace.
