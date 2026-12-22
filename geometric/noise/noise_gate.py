"""Orthogonal noise-subspace projection for boilerplate & SEO spam attenuation."""

import numpy as np

DEFAULT_NOISE_PROTOS = [
    "free download crack keygen serial coupon code promo voucher discount",
    "online casino bonus sports betting claim gift card win prize click here",
    "buy cheap tickets online shop exclusive deal price discount offer",
    "we value your privacy manage consent preferences accept all cookies analytics",
    "subscribe to our newsletter follow social media merchandise tutorials",
    "navigation sidebar table of contents recent changes random article login",
]


def build_noise_subspace(proto_vecs):
    """Build orthonormal basis rows (K, d) spanning the noise prototype subspace."""
    arr = np.asarray(proto_vecs, dtype=np.float64)
    if arr.ndim == 1:
        arr = arr.reshape(1, -1)
    if arr.size == 0:
        return np.zeros((0, 0), dtype=np.float64)
    arr = np.nan_to_num(arr, nan=0.0, posinf=0.0, neginf=0.0)
    norms = np.linalg.norm(arr, axis=1, keepdims=True)
    unit = np.where(norms > 1e-8, arr / np.clip(norms, 1e-8, None), 0.0)
    # Reduced QR on unit.T (d, K) yields orthonormal columns spanning noise cone.
    q, _ = np.linalg.qr(unit.T, mode="reduced")
    return q.T.astype(np.float64)


def clean_and_attenuate(q_vec, doc_vecs, proto_vecs, basis=None, strength=6.5, margin=0.06):
    """Project out excess noise-subspace component and return clean cosine + multiplier.

    Computes `excess_noise = max(0, max_proto_sim(doc) - max(baseline, max_proto_sim(query)))`
    plus subspace norm excess so legitimate technical docs get ~1.0 while SEO/cookie
    hybrids get both denoised direction and exponential score attenuation.
    """
    q = np.asarray(q_vec, dtype=np.float64).ravel()
    docs = np.atleast_2d(np.asarray(doc_vecs, dtype=np.float64))
    protos = np.atleast_2d(np.asarray(proto_vecs, dtype=np.float64))
    n = docs.shape[0]
    if n == 0 or q.size == 0 or docs.shape[1] != q.size or protos.shape[1] != q.size:
        return np.zeros(n, dtype=np.float64), np.ones(n, dtype=np.float64), np.zeros(n, dtype=np.float64)

    q_norm = q / max(float(np.linalg.norm(q)), 1e-8)
    d_norms = np.linalg.norm(docs, axis=1, keepdims=True)
    d_unit = np.where(d_norms > 1e-8, docs / np.clip(d_norms, 1e-8, None), 0.0)
    p_norms = np.linalg.norm(protos, axis=1, keepdims=True)
    p_unit = np.where(p_norms > 1e-8, protos / np.clip(p_norms, 1e-8, None), 0.0)

    if basis is None:
        basis = build_noise_subspace(p_unit)

    q_proto_max = float(np.max(p_unit @ q_norm))
    d_proto_max = np.max(d_unit @ p_unit.T, axis=1)

    q_sub_energy = float(np.linalg.norm(basis @ q_norm))
    d_sub_coords = d_unit @ basis.T
    d_sub_energy = np.linalg.norm(d_sub_coords, axis=1)

    proto_excess = np.clip(d_proto_max - max(0.16, q_proto_max + float(margin)), 0.0, None)
    sub_excess = np.clip(d_sub_energy - max(0.28, q_sub_energy + float(margin)), 0.0, None)
    excess = proto_excess + 0.55 * sub_excess

    # Strip noise subspace projection proportionally only when doc shows excess noise.
    strip_alpha = np.clip(excess * 3.0, 0.0, 1.0)[:, None]
    d_proj = d_sub_coords @ basis
    d_denoised = d_unit - strip_alpha * d_proj
    dn = np.linalg.norm(d_denoised, axis=1, keepdims=True)
    d_denoised = np.where(dn > 1e-8, d_denoised / np.clip(dn, 1e-8, None), 0.0)

    clean_sims = np.clip(d_denoised @ q_norm, -1.0, 1.0)
    multipliers = np.exp(-float(strength) * excess)
    return clean_sims, multipliers, excess
