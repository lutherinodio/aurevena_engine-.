"""Cross-domain simplex alignment (Bhattacharyya affinity + drift gate)."""

import numpy as np

DEFAULT_DOMAIN_PROTOS = {
    "ml_ai": "machine learning deep neural network embeddings transformer representation learning training inference quantization onnx",
    "systems_hw": "arm64 aarch64 cpu linux kernel memory allocator latency runtime benchmark embedded firmware",
    "gpu_accel": "nvidia cuda tensorrt rtx gpu amd migraphx rocm vram graphics card acceleration",
    "biomedical": "clinical patient protein gene genomic microbial dna pcr assay pharmacology adverse drug biology",
    "physics_math": "quantum field theory lorentz group spacetime relativity differential manifold particle physics theorem",
    "software_web": "javascript typescript web browser http api database sql library framework documentation",
    "wiki_lore": "fictional character episode season lore universe fandom wiki trivia storyline",
    "commerce_spam": "buy discount coupon voucher casino bonus gift card free download subscribe promotional",
}


def _norm_rows(vecs):
    arr = np.asarray(vecs, dtype=np.float64)
    if arr.ndim == 1:
        arr = arr.reshape(1, -1)
    if arr.size == 0:
        return np.zeros((0, 0), dtype=np.float64)
    arr = np.nan_to_num(arr, nan=0.0, posinf=0.0, neginf=0.0)
    norms = np.linalg.norm(arr, axis=1, keepdims=True)
    return np.where(norms > 1e-8, arr / np.clip(norms, 1e-8, None), 0.0)


def _softmax(logits, temp=0.14):
    scaled = (logits - np.mean(logits, axis=-1, keepdims=True)) / float(max(1e-4, temp))
    scaled = scaled - np.max(scaled, axis=-1, keepdims=True)
    ex = np.exp(np.clip(scaled, -30.0, 30.0))
    return ex / np.clip(np.sum(ex, axis=-1, keepdims=True), 1e-12, None)


def domain_alignment_scores(
    q_vec,
    doc_vecs,
    domain_proto_vecs,
    domain_names=None,
    temp=0.12,
    drift_strength=2.2,
    hard_drift_floor=0.18,
):
    """Score cross-domain alignment via Bhattacharyya affinity on the domain simplex.

    Returns `(alignments, drifts)` where:
    - `alignments` in (0, 1] combines `BC(p_q, p_d)` with exponential penalty on
      excess probability mass placed in domains where `p_q` is near-zero.
    - `drifts` measures off-query domain leakage per document.
    """
    q = _norm_rows(q_vec)
    docs = _norm_rows(doc_vecs)
    protos = _norm_rows(domain_proto_vecs)
    n = docs.shape[0]
    if q.shape[0] != 1 or n == 0 or protos.shape[0] == 0 or q.shape[1] != protos.shape[1] or docs.shape[1] != q.shape[1]:
        return np.ones(n, dtype=np.float64), np.zeros(n, dtype=np.float64)

    q_logits = (q @ protos.T)[0]
    d_logits = docs @ protos.T
    p_q = _softmax(q_logits, temp=temp)
    p_d = _softmax(d_logits, temp=temp)

    # Bhattacharyya coefficient on probability simplex: sum_c sqrt(p_q[c] * p_d[c])
    bc = np.sum(np.sqrt(np.clip(p_q[None, :] * p_d, 0.0, None)), axis=1)

    # Excess off-query mass: penalize documents dominated by an unrelated discipline
    # (e.g. biomedical or physics when query sits on ml_ai / systems_hw).
    q_rel = p_q / max(float(np.max(p_q)), 1e-8)
    mismatch_mask = np.clip(1.0 - 1.35 * q_rel, 0.0, 1.0)
    off_domain_mass = np.sum(p_d * mismatch_mask[None, :], axis=1)
    q_off_mass = float(np.sum(p_q * mismatch_mask))
    drift = np.clip(off_domain_mass - (q_off_mass + float(hard_drift_floor)), 0.0, None)

    alignments = np.clip(bc * np.exp(-float(drift_strength) * drift), 0.02, 1.0)
    return alignments.astype(np.float64), drift.astype(np.float64)
