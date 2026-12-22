"""k-NN semantic consensus graph with duplicate-clique dampening and PPR."""

import numpy as np


def _norm_rows(vecs):
    arr = np.asarray(vecs, dtype=np.float64)
    if arr.ndim == 1:
        arr = arr.reshape(1, -1)
    if arr.size == 0:
        return np.zeros((0, 0), dtype=np.float64)
    arr = np.nan_to_num(arr, nan=0.0, posinf=0.0, neginf=0.0)
    norms = np.linalg.norm(arr, axis=1, keepdims=True)
    return np.where(norms > 1e-8, arr / np.clip(norms, 1e-8, None), 0.0)


def knn_consensus_rank(
    doc_vecs,
    query_scores,
    hosts=None,
    k=5,
    min_edge_sim=0.22,
    dup_sim_threshold=0.94,
    alpha=0.68,
    blend_power=0.28,
):
    """Score documents by blending query relevance with damped k-NN PageRank consensus.

    - Isolated outliers receive zero neighbor reinforcement (PPR stays near teleport floor).
    - Near-duplicate / same-host mirror cliques are discounted so copied SEO pages
      cannot manufacture fake consensus authority.
    """
    vecs = _norm_rows(doc_vecs)
    q = np.clip(np.asarray(query_scores, dtype=np.float64).ravel(), 0.0, None)
    n = vecs.shape[0]
    if n == 0 or q.size != n:
        return np.zeros((n,), dtype=np.float64)
    if n <= 2 or float(q.sum()) <= 1e-12:
        return q.copy()

    sim = np.clip(vecs @ vecs.T, 0.0, 1.0)
    np.fill_diagonal(sim, 0.0)

    # Prune weak noise edges and retain top-k neighbors per node.
    adj = np.where(sim >= float(min_edge_sim), sim, 0.0)
    k_eff = max(1, min(int(k), n - 1))
    pruned = np.zeros_like(adj)
    for i in range(n):
        row = adj[i]
        top_idx = np.argsort(row)[-k_eff:]
        for j in top_idx:
            if row[j] > 0.0:
                pruned[i, j] = row[j]
    # Symmetrize so corroboration requires mutual neighborhood support.
    adj = 0.5 * (pruned + pruned.T)

    # Cut mirror-clique edges completely and share teleport mass across clones.
    dup_counts = np.ones(n, dtype=np.float64)
    for i in range(n):
        for j in range(i + 1, n):
            same_dup = sim[i, j] >= float(dup_sim_threshold)
            same_host = (
                hosts is not None
                and len(hosts) == n
                and str(hosts[i] or "").strip().lower().removeprefix("www.") != ""
                and str(hosts[i] or "").strip().lower().removeprefix("www.") == str(hosts[j] or "").strip().lower().removeprefix("www.")
            )
            if same_dup:
                dup_counts[i] += 1.0
                dup_counts[j] += 1.0
                adj[i, j] = 0.0
                adj[j, i] = 0.0
            elif same_host and adj[i, j] > 0.0:
                adj[i, j] *= 0.25
                adj[j, i] *= 0.25

    row_sums = adj.sum(axis=1, keepdims=True)
    # Dangling nodes teleport exclusively via r rather than leaking mass.
    trans = np.where(row_sums > 1e-12, adj / np.clip(row_sums, 1e-12, None), 0.0)

    q_eff = q / np.sqrt(dup_counts)
    r = q_eff / float(q_eff.sum())
    a = min(0.95, max(0.30, float(alpha)))
    p = r.copy()
    for _ in range(20):
        next_p = a * r + (1.0 - a) * (trans.T @ p)
        s = float(next_p.sum())
        if s > 1e-12:
            next_p /= s
        if np.linalg.norm(next_p - p, ord=1) < 1e-6:
            p = next_p
            break
        p = next_p

    # Rescale PPR relative to query distribution so geometric blend stays scale-consistent.
    ppr_ratio = p / np.clip(r, 1e-9, None)
    consensus_mult = np.power(np.clip(ppr_ratio, 0.25, 2.2), float(blend_power))
    return (q_eff * consensus_mult).astype(np.float64)
