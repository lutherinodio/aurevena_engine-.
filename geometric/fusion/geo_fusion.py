"""Weighted geometric-mean hybrid fusion and corpus IDF constraint weighting."""

import math
import re

_STOP = {
    "the", "and", "for", "with", "via", "are", "you", "can", "into", "from",
    "this", "that", "your", "more", "now", "how", "what", "why", "when",
}


def _clamp01(x):
    try:
        v = float(x)
    except (TypeError, ValueError):
        return 0.0
    if not math.isfinite(v):
        return 0.0
    return min(1.0, max(0.0, v))


def _tokens(text):
    return [t for t in re.findall(r"[a-z0-9_]{2,}|[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]", str(text or "").lower()) if t not in _STOP and len(t) >= 2]


def idf_lexical_coverages(query, doc_texts):
    """Compute IDF-weighted query-token coverage across candidate texts.

    Rare constraint terms (e.g. `arm64`, `poincare`, `taskgroup`) carry more weight
    than ubiquitous broad terms (e.g. `quantization`, `learning`, `usage`).
    Uses word-boundary matching so substrings cannot misfire inside unrelated words.
    """
    q_toks = list(dict.fromkeys(_tokens(query)))
    if not q_toks or not doc_texts:
        return [0.0] * len(doc_texts or [])
    n = len(doc_texts)
    doc_tok_sets = [set(_tokens(t)) for t in doc_texts]
    weights = []
    for qt in q_toks:
        df = sum(1 for ds in doc_tok_sets if qt in ds)
        # Smooth IDF normalized in [0.35, ...] so ubiquitous terms shrink relative to rare anchors.
        idf = math.log((n + 1.5) / (df + 0.5)) + 0.35
        weights.append(max(0.35, idf))
    total_w = sum(weights) or 1.0
    out = []
    for ds in doc_tok_sets:
        hit_w = sum(weights[i] for i, qt in enumerate(q_toks) if qt in ds)
        out.append(hit_w / total_w)
    return out


def geometric_hybrid_score(
    sem_score=0.0,
    lex_score=0.0,
    domain_score=1.0,
    hierarchy_score=None,
    authority_score=0.5,
    w_sem=0.50,
    w_lex=0.22,
    w_dom=0.14,
    w_hier=0.08,
    w_auth=0.06,
    high_sem_gate=0.42,
):
    """Weighted geometric mean with dead-noise gate, domain alignment, and spam collapse."""
    sem = _clamp01(sem_score)
    lex = _clamp01(lex_score)
    dom = _clamp01(domain_score)
    auth = _clamp01(authority_score)

    # Pure non-matching documents collapse strictly to 0 instead of lingering at floor weight.
    if sem <= 0.12 and lex <= 0.10:
        return 0.0

    lex_floor = 0.22 if sem >= float(high_sem_gate) else 0.03
    s_sem = max(0.015, sem)
    s_lex = max(lex_floor, lex)
    s_dom = max(0.02, dom)
    s_auth = max(0.12, auth)

    eff_hier = 0.0 if hierarchy_score is None else float(w_hier)
    total = float(w_sem) + float(w_lex) + float(w_dom) + eff_hier + float(w_auth)
    if total <= 0.0:
        return 0.0

    log_s = (
        (float(w_sem) / total) * math.log(s_sem)
        + (float(w_lex) / total) * math.log(s_lex)
        + (float(w_dom) / total) * math.log(s_dom)
        + (float(w_auth) / total) * math.log(s_auth)
    )
    if hierarchy_score is not None:
        log_s += (eff_hier / total) * math.log(max(0.05, _clamp01(hierarchy_score)))

    out = math.exp(log_s)
    if lex >= 0.70 and sem < 0.18:
        out *= 0.45
    return float(out)
