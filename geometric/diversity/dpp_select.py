"""Orthogonal subspace / DPP greedy diversity selection."""

import math
import re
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


def dpp_greedy_select(
    item_vecs,
    rel_scores,
    texts=None,
    budget_chars=None,
    max_items=None,
    rel_power=1.6,
    min_novelty=0.14,
):
    """Select indices maximizing relevance-weighted subspace volume gain.

    Maintains an explicit orthonormal basis `Q` via two-pass modified
    Gram-Schmidt so candidate `i`'s remaining orthogonal energy
    `||v_perp||^2 = 1 - ||Q^T v_i||^2` equals its Cholesky DPP marginal gain
    on unit-normalized quality-scaled kernels.
    """
    vecs = _norm_rows(item_vecs)
    n, d = vecs.shape
    rel = np.asarray(rel_scores, dtype=np.float64).ravel()
    if n == 0 or rel.size != n:
        return []

    rel_shifted = np.clip(rel - float(np.min(rel)) + 0.05 if np.any(rel < 0.0) else rel, 0.02, None)
    budget = int(budget_chars) if budget_chars is not None else None
    k_cap = int(max_items) if max_items is not None else n

    picked = []
    picked_norm_text = ""
    used_chars = 0
    selected = np.zeros(n, dtype=bool)
    basis = []
    perp_sq = np.ones(n, dtype=np.float64)
    cores = [re.sub(r"\s+", "", str(t).lower())[:80] for t in texts] if texts is not None else None

    while len(picked) < k_cap:
        if budget is not None and used_chars >= budget * 0.9:
            break
        best_i = -1
        best_gain = -float("inf")
        for i in range(n):
            if selected[i]:
                continue
            if texts is not None and budget is not None:
                if used_chars + len(str(texts[i])) + 1 > budget:
                    continue
            if cores is not None and cores[i] and cores[i] in picked_norm_text:
                selected[i] = True
                continue
            if picked and perp_sq[i] < float(min_novelty):
                selected[i] = True
                continue
            nov = float(max(1e-6, perp_sq[i]))
            gain = math.log(max(1e-9, (float(rel_shifted[i]) ** float(rel_power)) * nov))
            if gain > best_gain:
                best_gain = gain
                best_i = i
        if best_i < 0:
            break

        selected[best_i] = True
        picked.append(best_i)
        if texts is not None:
            t = str(texts[best_i])
            used_chars += len(t) + 1
            picked_norm_text += re.sub(r"\s+", "", t.lower())

        # Expand orthonormal subspace basis using the residual of vecs[best_i].
        q_new = vecs[best_i].copy()
        for q in basis:
            q_new -= np.dot(q_new, q) * q
        for q in basis:
            q_new -= np.dot(q_new, q) * q
        q_norm = float(np.linalg.norm(q_new))
        if q_norm > 1e-6:
            q_unit = q_new / q_norm
            basis.append(q_unit)
            proj = vecs @ q_unit
            perp_sq = np.clip(perp_sq - proj * proj, 0.0, 1.0)

    return picked


def subspace_coverage(picked_vecs):
    """Effective orthogonal rank (nuclear trace of Gram eigenvalues) in [0, len(picked)]."""
    vecs = _norm_rows(picked_vecs)
    if vecs.shape[0] == 0:
        return 0.0
    gram = vecs @ vecs.T
    vals = np.clip(np.linalg.eigvalsh(gram), 0.0, None)
    # Shannon effective rank of normalized singular energy exp(H(p))
    s = float(vals.sum())
    if s <= 1e-12:
        return 0.0
    p = vals / s
    p_nz = p[p > 1e-12]
    ent = -float(np.sum(p_nz * np.log(p_nz)))
    return float(math.exp(ent))
