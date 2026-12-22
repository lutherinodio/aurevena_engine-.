"""Poincare ball hyperbolic operations for hierarchical search ranking."""

import numpy as np


def _sanitize_curvature(c):
    cf = float(c)
    if not np.isfinite(cf) or cf <= 0.0:
        raise ValueError("curvature c must be finite and > 0")
    return cf


def project_to_ball(x, c=1.0, eps=1e-5):
    """Clip norm strictly inside open Poincare ball of radius 1/sqrt(c)."""
    cf = _sanitize_curvature(c)
    arr = np.asarray(x, dtype=np.float64)
    arr = np.nan_to_num(arr, nan=0.0, posinf=0.0, neginf=0.0)
    max_norm = (1.0 - float(eps)) / np.sqrt(cf)
    norms = np.linalg.norm(arr, axis=-1, keepdims=True)
    scale = np.where(norms > max_norm, max_norm / np.clip(norms, 1e-12, None), 1.0)
    return arr * scale


def exp_map0(v, c=1.0):
    """Exponential map from tangent space at origin T_0(B^d) into Poincare ball."""
    cf = _sanitize_curvature(c)
    arr = np.asarray(v, dtype=np.float64)
    arr = np.nan_to_num(arr, nan=0.0, posinf=0.0, neginf=0.0)
    sqrt_c = np.sqrt(cf)
    norms = np.linalg.norm(arr, axis=-1, keepdims=True)
    safe_norms = np.clip(norms, 1e-12, None)
    coef = np.tanh(np.clip(sqrt_c * norms, 0.0, 15.0)) / (sqrt_c * safe_norms)
    mapped = np.where(norms > 1e-10, arr * coef, arr)
    return project_to_ball(mapped, c=cf)


def log_map0(y, c=1.0):
    """Logarithmic map from Poincare ball back to tangent space at origin."""
    cf = _sanitize_curvature(c)
    arr = project_to_ball(y, c=cf)
    sqrt_c = np.sqrt(cf)
    norms = np.linalg.norm(arr, axis=-1, keepdims=True)
    safe_norms = np.clip(norms, 1e-12, None)
    arg = np.clip(sqrt_c * norms, 0.0, 1.0 - 1e-7)
    coef = np.arctanh(arg) / (sqrt_c * safe_norms)
    return np.where(norms > 1e-10, arr * coef, arr)


def poincare_distance(x, y, c=1.0):
    """Geodesic distance matrix between rows of x (N,d) and y (M,d) or single vectors."""
    cf = _sanitize_curvature(c)
    xa = project_to_ball(np.atleast_2d(x), c=cf)
    ya = project_to_ball(np.atleast_2d(y), c=cf)
    sq_x = np.sum(xa * xa, axis=1, keepdims=True)
    sq_y = np.sum(ya * ya, axis=1, keepdims=True).T
    diff_sq = np.clip(sq_x + sq_y - 2.0 * (xa @ ya.T), 0.0, None)
    denom = np.clip((1.0 - cf * sq_x) * (1.0 - cf * sq_y), 1e-12, None)
    arg = np.clip(1.0 + 2.0 * cf * diff_sq / denom, 1.0, 1e12)
    dist = np.arccosh(arg) / np.sqrt(cf)
    if np.asarray(x).ndim == 1 and np.asarray(y).ndim == 1:
        return float(dist[0, 0])
    if np.asarray(x).ndim == 1:
        return dist[0]
    return dist


def embed_with_specificity(unit_vecs, specificity=0.5, min_radius=0.35, max_radius=1.35, c=1.0):
    """Place normalized semantic vectors at hyperbolic radius driven by specificity [0,1]."""
    arr = np.asarray(unit_vecs, dtype=np.float64)
    if arr.ndim == 1:
        arr = arr.reshape(1, -1)
    norms = np.linalg.norm(arr, axis=1, keepdims=True)
    unit = np.where(norms > 1e-8, arr / np.clip(norms, 1e-8, None), 0.0)
    spec = np.clip(np.asarray(specificity, dtype=np.float64), 0.0, 1.0)
    if spec.ndim == 0:
        spec = np.full((unit.shape[0], 1), float(spec), dtype=np.float64)
    else:
        spec = spec.reshape(-1, 1)
    radii = float(min_radius) + (float(max_radius) - float(min_radius)) * spec
    return exp_map0(unit * radii, c=c)


def poincare_similarity_scores(q_vec, doc_vecs, q_specificity=0.5, doc_specificities=None, c=1.0):
    """Convert geodesic distances into bounded (0,1] similarity scores."""
    q_arr = np.asarray(q_vec, dtype=np.float64).ravel()
    d_arr = np.atleast_2d(np.asarray(doc_vecs, dtype=np.float64))
    if d_arr.size == 0 or q_arr.size == 0 or d_arr.shape[1] != q_arr.size:
        return np.zeros((d_arr.shape[0],), dtype=np.float64)
    if doc_specificities is None:
        doc_specificities = np.full(d_arr.shape[0], 0.5, dtype=np.float64)
    qh = embed_with_specificity(q_arr, specificity=q_specificity, c=c)[0]
    dh = embed_with_specificity(d_arr, specificity=doc_specificities, c=c)
    dists = poincare_distance(qh, dh, c=c)
    return 1.0 / (1.0 + dists)


def estimate_url_specificity(url):
    """Estimate hierarchical specificity in [0,1] from URL path depth and segment cues."""
    s = str(url or "").strip()
    if not s:
        return 0.5
    try:
        without_scheme = s.split("://", 1)[-1]
        path = without_scheme.split("/", 1)[1] if "/" in without_scheme else ""
        path = path.split("#", 1)[0].split("?", 1)[0].strip("/")
    except Exception:
        return 0.5
    if not path:
        return 0.1
    segs = [p for p in path.split("/") if p]
    depth = len(segs)
    low = path.lower()
    if any(k in low for k in ("category:", "portal:", "index", "overview", "topics", "docs/") ) and depth <= 2:
        return 0.25
    # Map 1 segment -> ~0.35, 3+ nested segments -> ~0.85+
    return float(min(0.95, 0.2 + 0.22 * depth))
