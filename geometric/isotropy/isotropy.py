"""Spherical isotropy correction (All-but-the-Top) for dense MiniLM vectors."""

import math
import numpy as np


def _validate_matrix(vecs):
    arr = np.asarray(vecs, dtype=np.float32)
    if arr.ndim == 1:
        arr = arr.reshape(1, -1)
    if arr.ndim != 2 or arr.shape[0] == 0 or arr.shape[1] == 0:
        return np.zeros((0, 0), dtype=np.float32)
    arr = np.nan_to_num(arr, nan=0.0, posinf=0.0, neginf=0.0)
    return arr


def l2_normalize(vecs, min_denom=1e-8):
    """Row-wise L2 normalization with zero-vector guard and optional damping floor."""
    arr = _validate_matrix(vecs)
    if arr.size == 0:
        return arr
    norms = np.linalg.norm(arr, axis=1, keepdims=True)
    floor = max(1e-8, float(min_denom))
    safe = np.where(norms > floor, norms, floor)
    out = arr / safe
    # Zero rows stay strictly zero rather than scaling 0/1e-8 noise.
    out = np.where(norms > 1e-8, out, 0.0)
    return out.astype(np.float32)


def _dedup_representatives(arr, threshold=0.94):
    """Subsample near-duplicate rows so mirror spam clones cannot skew mean/PCs."""
    n = arr.shape[0]
    if n <= 2:
        return arr
    reps = []
    for i in range(n):
        row = arr[i]
        if not reps:
            reps.append(row)
            continue
        sims = np.dot(np.asarray(reps, dtype=np.float32), row)
        if float(np.max(sims)) < float(threshold):
            reps.append(row)
    return np.stack(reps, axis=0) if reps else arr


def fit_isotropy_stats(corpus_vecs, num_pcs=2, min_samples_for_pc=6, dedup_threshold=0.94, query_vec=None):
    """Fit mean vector and top nuisance principal components on a corpus matrix.

    Near-duplicates (>= dedup_threshold) are collapsed before fitting so copied
    mirror pages cannot pull the centroid/PCs toward spam. When `query_vec` is
    provided (e.g. a narrow single-query SERP batch), nuisance directions are
    orthogonalized against `query_vec` so subtracting the batch cone never
    erases the query topic itself.
    """
    arr = _dedup_representatives(l2_normalize(corpus_vecs), threshold=dedup_threshold)
    n, d = arr.shape
    if n == 0 or d == 0:
        return {"mean": np.zeros(0, dtype=np.float32), "pcs": np.zeros((0, 0), dtype=np.float32), "n": 0, "pc_strength": 0.0}

    q_unit = None
    if query_vec is not None:
        qa = np.asarray(query_vec, dtype=np.float32).ravel()
        qn = float(np.linalg.norm(qa))
        if qa.size == d and qn > 1e-8:
            q_unit = (qa / qn).astype(np.float32)

    k = max(0, int(num_pcs))
    # Shrink mean centering only for N <= 3 so tiny batches don't invert opposite vectors.
    mean_alpha = min(1.0, max(0.0, (n - 2) / 2.0))
    mean = (arr.mean(axis=0) * np.float32(mean_alpha)).astype(np.float32)
    if q_unit is not None:
        mean = (mean - np.dot(mean, q_unit) * q_unit).astype(np.float32)
    centered = arr - mean

    if k == 0 or n < int(min_samples_for_pc) or d < 2:
        return {
            "mean": mean,
            "pcs": np.zeros((0, d), dtype=np.float32),
            "n": int(n),
            "pc_strength": 0.0,
        }

    k = min(k, n - 1, d)
    # Full SVD on <= 180 x 384 takes < 1 ms in OpenBLAS/numpy; eigvalsh(C @ C.T)
    # avoids forming d x d matrices when n < d.
    if n <= d:
        gram = (centered @ centered.T).astype(np.float64)
        vals, u = np.linalg.eigh(gram)
        order = np.argsort(vals)[::-1][:k]
        pcs = []
        for idx in order:
            v_val = float(vals[idx])
            if v_val <= 1e-8:
                continue
            pc = centered.T @ u[:, idx]
            if q_unit is not None:
                pc = pc - np.dot(pc, q_unit) * q_unit
            pc_norm = float(np.linalg.norm(pc))
            if pc_norm > 1e-8:
                pcs.append((pc / pc_norm).astype(np.float32))
        pc_mat = np.stack(pcs, axis=0) if pcs else np.zeros((0, d), dtype=np.float32)
    else:
        _, _, vt = np.linalg.svd(centered.astype(np.float64), full_matrices=False)
        pcs = []
        for row in vt[:k]:
            pc = row - (np.dot(row, q_unit) * q_unit if q_unit is not None else 0.0)
            pc_norm = float(np.linalg.norm(pc))
            if pc_norm > 1e-8:
                pcs.append((pc / pc_norm).astype(np.float32))
        pc_mat = np.stack(pcs, axis=0) if pcs else np.zeros((0, d), dtype=np.float32)

    # Smoothly ramp PC subtraction as sample support grows.
    pc_strength = min(1.0, max(0.0, (n - int(min_samples_for_pc) + 2) / 10.0))
    return {
        "mean": mean,
        "pcs": pc_mat,
        "n": int(n),
        "pc_strength": float(pc_strength),
    }


def apply_isotropy(vecs, stats, damping_floor=1e-8):
    """Center by fitted mean, remove top principal cone components, damped-normalize.

    Using `damping_floor` prevents near-mean noise vectors with tiny residuals
    from magnifying small noisy dot products during unit normalization.
    """
    arr = _validate_matrix(vecs)
    if arr.size == 0 or not isinstance(stats, dict):
        return l2_normalize(arr)
    mean = stats.get("mean")
    pcs = stats.get("pcs")
    d = arr.shape[1]
    out = l2_normalize(arr)
    if isinstance(mean, np.ndarray) and mean.shape == (d,):
        out = out - mean
    strength = float(stats.get("pc_strength", 1.0))
    if strength > 0.0 and isinstance(pcs, np.ndarray) and pcs.ndim == 2 and pcs.shape[1] == d and pcs.shape[0] > 0:
        proj = (out @ pcs.T) @ pcs
        out = out - np.float32(strength) * proj
    return l2_normalize(out, min_denom=damping_floor)


def isotropic_scores(query_vec, doc_vecs, corpus_vecs=None, num_pcs=2):
    """Compute query-doc cosine similarities after cone-anisotropy removal."""
    q = _validate_matrix(query_vec)
    docs = _validate_matrix(doc_vecs)
    if q.shape[0] != 1 or docs.shape[0] == 0 or q.shape[1] != docs.shape[1]:
        return np.zeros((docs.shape[0],), dtype=np.float32)
    ref = _validate_matrix(corpus_vecs) if corpus_vecs is not None else docs
    if ref.shape[0] == 0 or ref.shape[1] != docs.shape[1]:
        ref = docs
    stats = fit_isotropy_stats(ref, num_pcs=num_pcs)
    q_iso = apply_isotropy(q, stats)[0]
    d_iso = apply_isotropy(docs, stats)
    sims = d_iso @ q_iso
    return np.clip(sims, -1.0, 1.0).astype(np.float32)


def separability_snr(pos_sims, neg_sims):
    """Signal-to-noise gap: (mean_pos - mean_neg) / pooled_std."""
    p = np.asarray(pos_sims, dtype=np.float64)
    n = np.asarray(neg_sims, dtype=np.float64)
    if p.size == 0 or n.size == 0:
        return 0.0
    pooled = math.sqrt(0.5 * (float(np.var(p)) + float(np.var(n))) + 1e-8)
    return float((np.mean(p) - np.mean(n)) / pooled)
