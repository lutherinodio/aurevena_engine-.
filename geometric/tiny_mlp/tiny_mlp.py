import json
import os
import re
import numpy as np

EMBED_DIM = 384
RERANK_IN_DIM = EMBED_DIM * 3 + 3  # [d_vec(384), q*d(384), |q-d|(384), cos_sim, lex_cov, authority]
SLOP_IN_DIM = EMBED_DIM + 8        # [d_vec(384), 8 surface features]

_PIPE_RE = re.compile(r"\s*[|•·—]\s*")
_WAREZ_RE = re.compile(r"\b(?:crack|keygen|serial|activator|nulled|hack|cheat|mod\s+apk|unlimited\s+gems)\b", re.I)
_BAIT_RE = re.compile(r"\b(?:click\s+here|claim\s+prize|free\s+gift\s+card|best\s+\d+\s+top|you\s+won'?t\s+believe)\b", re.I)
_DOC_AUTH_RE = re.compile(r"\.(?:gov|edu|org)\b|^(?:docs|developer|api)\.", re.I)


def _sigmoid(x):
    x = np.clip(x, -30.0, 30.0)
    return 1.0 / (1.0 + np.exp(-x))


def build_rerank_features(q_vec, d_vecs, lexical_covs, authorities):
    """Build [N, 1155] Sentence-BERT-style semantic interaction matrix."""
    q = np.asarray(q_vec, dtype=np.float32).reshape(1, -1)
    d = np.asarray(d_vecs, dtype=np.float32)
    if d.ndim == 1:
        d = d.reshape(1, -1)
    n = d.shape[0]
    prod = d * q
    diff = np.abs(d - q)
    cos_sim = np.sum(prod, axis=1, keepdims=True)
    lex = np.asarray(lexical_covs, dtype=np.float32).reshape(n, 1)
    auth = np.asarray(authorities, dtype=np.float32).reshape(n, 1)
    return np.hstack([d, prod, diff, cos_sim, lex, auth])


def build_slop_features(docs, d_vecs):
    """Build [N, 392] embedding + surface-signal matrix for SEO-slop/bait detection."""
    d = np.asarray(d_vecs, dtype=np.float32)
    if d.ndim == 1:
        d = d.reshape(1, -1)
    rows = []
    for i, doc in enumerate(docs):
        txt = str((doc or {}).get("text") or "")
        host = str((doc or {}).get("host") or "")
        url = str((doc or {}).get("url") or "")
        auth = float((doc or {}).get("authority") or 0.5)
        pipes = min(1.0, len(_PIPE_RE.findall(txt[:160])) / 5.0)
        warez = 1.0 if _WAREZ_RE.search(txt) else 0.0
        bait = 1.0 if _BAIT_RE.search(txt) else 0.0
        doc_auth = 1.0 if _DOC_AUTH_RE.search(host) else 0.0
        url_len = min(1.0, len(url) / 140.0)
        txt_len = min(1.0, len(txt) / 400.0)
        digits = sum(c.isdigit() for c in txt[:120]) / max(1.0, min(120.0, float(len(txt))))
        rows.append([pipes, warez, bait, doc_auth, url_len, txt_len, digits, auth])
    surf = np.asarray(rows, dtype=np.float32) if rows else np.zeros((0, 8), dtype=np.float32)
    return np.hstack([d, surf])


def _quantize_matrix(mat):
    mat = np.asarray(mat, dtype=np.float32)
    max_abs = float(np.max(np.abs(mat))) if mat.size else 0.0
    scale = max_abs / 127.0 if max_abs > 1e-8 else 1.0
    q = np.clip(np.round(mat / scale), -127, 127).astype(np.int8)
    return {"shape": list(mat.shape), "scale": round(scale, 8), "q": q.reshape(-1).tolist()}


def _dequantize_matrix(obj):
    arr = np.asarray(obj["q"], dtype=np.float32).reshape(obj["shape"])
    return arr * float(obj["scale"])


def train_mlp(X, y, hidden_dim=32, lr=0.05, l2=1e-3, epochs=260, seed=42):
    """Train a compact 2-layer ReLU+Sigmoid MLP with pure NumPy Adam."""
    X = np.asarray(X, dtype=np.float32)
    y = np.asarray(y, dtype=np.float32).reshape(-1, 1)
    n, in_dim = X.shape
    rng = np.random.default_rng(seed)
    W1 = (rng.normal(0.0, np.sqrt(2.0 / in_dim), size=(in_dim, hidden_dim))).astype(np.float32)
    b1 = np.zeros((1, hidden_dim), dtype=np.float32)
    W2 = (rng.normal(0.0, np.sqrt(2.0 / hidden_dim), size=(hidden_dim, 1))).astype(np.float32)
    b2 = np.zeros((1, 1), dtype=np.float32)

    params = [W1, b1, W2, b2]
    m = [np.zeros_like(p) for p in params]
    v = [np.zeros_like(p) for p in params]
    b1_beta, b2_beta, eps = 0.9, 0.999, 1e-8

    for t in range(1, epochs + 1):
        z1 = X @ params[0] + params[1]
        h = np.maximum(0.0, z1)
        logits = h @ params[2] + params[3]
        p = _sigmoid(logits)
        dz2 = (p - y) / n
        dW2 = h.T @ dz2 + l2 * params[2]
        db2 = np.sum(dz2, axis=0, keepdims=True)
        dh = dz2 @ params[2].T
        dz1 = dh * (z1 > 0.0)
        dW1 = X.T @ dz1 + l2 * params[0]
        db1 = np.sum(dz1, axis=0, keepdims=True)

        grads = [dW1, db1, dW2, db2]
        for idx, g in enumerate(grads):
            m[idx] = b1_beta * m[idx] + (1.0 - b1_beta) * g
            v[idx] = b2_beta * v[idx] + (1.0 - b2_beta) * (g * g)
            m_hat = m[idx] / (1.0 - b1_beta ** t)
            v_hat = v[idx] / (1.0 - b2_beta ** t)
            params[idx] -= lr * m_hat / (np.sqrt(v_hat) + eps)

    return {
        "in_dim": int(in_dim),
        "hidden_dim": int(hidden_dim),
        "W1": _quantize_matrix(params[0]),
        "b1": [round(float(x), 6) for x in params[1].reshape(-1)],
        "W2": _quantize_matrix(params[2]),
        "b2": round(float(params[3].reshape(-1)[0]), 6),
    }


def _compile_head(head_dict):
    if not isinstance(head_dict, dict) or "W1" not in head_dict or "W2" not in head_dict:
        return None
    return {
        "W1": _dequantize_matrix(head_dict["W1"]),
        "b1": np.asarray(head_dict["b1"], dtype=np.float32).reshape(1, -1),
        "W2": _dequantize_matrix(head_dict["W2"]),
        "b2": float(head_dict.get("b2", 0.0)),
    }


def predict_mlp(compiled_head, X):
    if compiled_head is None or len(X) == 0:
        return np.zeros((len(X),), dtype=np.float32)
    X = np.asarray(X, dtype=np.float32)
    if X.ndim != 2 or X.shape[1] != compiled_head["W1"].shape[0]:
        return np.zeros((len(X),), dtype=np.float32)
    h = np.maximum(0.0, X @ compiled_head["W1"] + compiled_head["b1"])
    logits = (h @ compiled_head["W2"]).reshape(-1) + compiled_head["b2"]
    return _sigmoid(logits)


def save_tiny_mlp(path, bundle):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(bundle, f, separators=(",", ":"))


def load_tiny_mlp(path):
    if not path or not os.path.exists(path):
        return None
    with open(path, "r", encoding="utf-8") as f:
        raw = json.load(f)
    return {
        "version": raw.get("version", 1),
        "rerank": _compile_head(raw.get("rerank")),
        "slop": _compile_head(raw.get("slop")),
    }
