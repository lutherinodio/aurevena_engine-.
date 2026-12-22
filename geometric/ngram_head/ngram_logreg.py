"""Pure-NumPy signed char/word n-gram + L2-regularized LogisticRegression head."""

import base64
import json
import math
import re
import numpy as np

DEFAULT_DIM = 4096
_TOKEN_RE = re.compile(r"[a-z0-9_]+|[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+")
_CJK_RE = re.compile(r"^[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+$")


def _fnv1a32(text):
    h = 0x811C9DC5
    for ch in text:
        h = ((h ^ ord(ch)) * 0x01000193) & 0xFFFFFFFF
    return h


def _hash_bucket_sign(feature, dim):
    h = _fnv1a32(feature)
    bucket = h & (dim - 1)
    s = (((h ^ (h >> 16)) & 0xFFFFFFFF) * 0x85EBCA6B) & 0xFFFFFFFF
    sign = 1.0 if (s & 1) else -1.0
    return bucket, sign


def extract_hashed_ngrams(text, dim=DEFAULT_DIM):
    """Extract L2-normalized signed char/word n-gram vector (matching JS parity)."""
    if (dim & (dim - 1)) != 0 or dim <= 0:
        raise ValueError("dim must be a positive power of 2")
    s = re.sub(r"\s+", " ", str(text or "").lower()).strip()[:4000]
    vec = np.zeros(dim, dtype=np.float32)
    if not s:
        return vec

    tokens = _TOKEN_RE.findall(s)
    prev_tok = None
    for tok in tokens:
        if _CJK_RE.match(tok):
            for i in range(len(tok)):
                b, sg = _hash_bucket_sign("c1:" + tok[i], dim)
                vec[b] += sg
                if i + 1 < len(tok):
                    b2, sg2 = _hash_bucket_sign("c2:" + tok[i : i + 2], dim)
                    vec[b2] += 1.25 * sg2
        else:
            b, sg = _hash_bucket_sign("w:" + tok, dim)
            vec[b] += 1.25 * sg
            if prev_tok is not None:
                wb, wsg = _hash_bucket_sign("w2:" + prev_tok + "_" + tok, dim)
                vec[wb] += 1.35 * wsg
            padded = "^" + tok + "$"
            n_max = min(5, len(padded))
            for n in range(3, n_max + 1):
                for i in range(len(padded) - n + 1):
                    cb, csg = _hash_bucket_sign("c:" + padded[i : i + n], dim)
                    vec[cb] += 0.65 * csg
        prev_tok = tok

    norm = float(np.linalg.norm(vec))
    if norm > 1e-8:
        vec /= np.float32(norm)
    return vec


def build_feature_matrix(texts, dim=DEFAULT_DIM):
    if not texts:
        return np.zeros((0, dim), dtype=np.float32)
    return np.stack([extract_hashed_ngrams(t, dim=dim) for t in texts], axis=0)


def train_ngram_logreg(
    texts,
    labels,
    classes=None,
    dim=DEFAULT_DIM,
    iters=450,
    lr=1.6,
    l2=5e-4,
    quantize_int8=True,
):
    """Train class-balanced one-vs-rest LogisticRegression heads with optional int8 export."""
    if (dim & (dim - 1)) != 0 or dim <= 0:
        raise ValueError("dim must be a positive power of 2")
    if len(texts) != len(labels) or len(texts) == 0:
        raise ValueError("texts and labels must be non-empty and match in length")

    X = build_feature_matrix(texts, dim=dim).astype(np.float64)
    y_list = [str(lbl) for lbl in labels]
    cls_list = list(classes) if classes is not None else sorted(set(y_list))
    n = float(len(y_list))

    heads = {}
    for cls in cls_list:
        y = np.array([1.0 if lbl == cls else 0.0 for lbl in y_list], dtype=np.float64)
        pos_cnt = float(np.sum(y))
        neg_cnt = n - pos_cnt
        pos_weight = min(8.0, max(0.5, neg_cnt / max(1.0, pos_cnt))) if pos_cnt > 0 else 1.0
        sample_w = np.where(y > 0.5, pos_weight, 1.0)

        w = np.zeros(dim, dtype=np.float64)
        b = 0.0
        vw = np.zeros(dim, dtype=np.float64)
        vb = 0.0
        momentum = 0.85

        for _ in range(int(iters)):
            z = np.clip(X @ w + b, -30.0, 30.0)
            p = 1.0 / (1.0 + np.exp(-z))
            err = (p - y) * sample_w
            gw = (X.T @ err) / n + float(l2) * w
            gb = float(np.mean(err))
            vw = momentum * vw + gw
            vb = momentum * vb + gb
            w -= float(lr) * vw
            b -= float(lr) * vb

        if quantize_int8:
            max_abs = float(np.max(np.abs(w)))
            scale = max_abs / 127.0 if max_abs > 1e-8 else 1.0
            q = np.clip(np.round(w / scale), -127, 127).astype(np.int8)
            heads[cls] = {
                "encoding": "int8_b64",
                "scale": round(scale, 8),
                "b": round(float(b), 6),
                "w_b64": base64.b64encode(q.tobytes()).decode("ascii"),
            }
        else:
            heads[cls] = {
                "encoding": "float32_list",
                "b": round(float(b), 6),
                "w": [round(float(v), 6) for v in w],
            }

    return {"version": 1, "dim": int(dim), "heads": heads}


def _decode_weights(head, dim):
    enc = head.get("encoding")
    if enc == "int8_b64":
        raw = base64.b64decode(head["w_b64"])
        q = np.frombuffer(raw, dtype=np.int8, count=dim).astype(np.float32)
        return q * np.float32(head["scale"])
    return np.asarray(head["w"], dtype=np.float32)


def predict_ngram_logreg(model, texts):
    """Predict per-class sigmoid probabilities for a list of strings."""
    if not isinstance(model, dict) or not isinstance(model.get("heads"), dict):
        raise ValueError("invalid ngram logreg model")
    dim = int(model["dim"])
    X = build_feature_matrix(texts, dim=dim)
    out = [{} for _ in range(len(texts))]
    for cls, head in model["heads"].items():
        w = _decode_weights(head, dim)
        b = float(head.get("b", 0.0))
        z = np.clip(X @ w + b, -30.0, 30.0)
        probs = 1.0 / (1.0 + np.exp(-z))
        for i in range(len(texts)):
            out[i][cls] = round(float(probs[i]), 5)
    return out


def save_model(model, path):
    payload = json.dumps(model, separators=(",", ":")).encode("utf-8")
    with open(path, "wb") as f:
        f.write(payload)
    return len(payload)


def load_model(path):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)
