#!/usr/bin/env python3
"""Empirical baseline-vs-geometric benchmark on real quantized MiniLM-L6 ONNX."""

import json
import math
import os
import re
import resource
import sys
import time
import warnings
import numpy as np

EVAL_DIR = os.path.dirname(os.path.abspath(__file__))
GEO_ROOT = os.path.dirname(EVAL_DIR)
REPO_ROOT = os.path.dirname(GEO_ROOT)
sys.path.insert(0, REPO_ROOT)
sys.path.insert(0, os.path.join(REPO_ROOT, "bridge"))

# Resolve MiniLM weights from repo bridge/models or live ~/se-bridge/models before importing rerank_server.
for _base in (os.path.join(REPO_ROOT, "bridge"), os.path.expanduser("~/se-bridge")):
    _m = os.path.join(_base, "models", "minilm", "model_quantized.onnx")
    _v = os.path.join(_base, "models", "minilm", "vocab.txt")
    if os.path.exists(_m) and os.path.exists(_v):
        os.environ.setdefault("RERANK_MODEL", _m)
        os.environ.setdefault("RERANK_TOKENIZER", _v)
        break

warnings.filterwarnings("ignore", message="Unsupported platform \\(android\\)", category=UserWarning)

from geometric.domain.domain_simplex import DEFAULT_DOMAIN_PROTOS, domain_alignment_scores
from geometric.isotropy.isotropy import fit_isotropy_stats, apply_isotropy, separability_snr
from geometric.diversity.dpp_select import dpp_greedy_select, subspace_coverage
from geometric.ngram_head.ngram_logreg import load_model as load_ngram_model
from geometric.noise.noise_gate import DEFAULT_NOISE_PROTOS, build_noise_subspace, clean_and_attenuate
from geometric.pipeline.rank_pipeline import rerank_candidates_geometric
import rerank_server


STOP = {"the", "and", "for", "with", "via", "are", "you", "can", "into", "from", "this", "that", "your", "more", "now"}


def lexical_cov(query, text):
    q_toks = [t for t in re.findall(r"[a-z0-9_]{3,}", query.lower()) if t not in STOP]
    if not q_toks:
        return 0.0
    hay = text.lower()
    hits = sum(1 for t in q_toks if t in hay)
    return hits / len(q_toks)


def dcg_at_k(labels, k=3):
    s = 0.0
    for i, rel in enumerate(labels[:k]):
        s += ((2 ** rel) - 1) / math.log2(i + 2)
    return s


def ndcg_at_k(ranked_labels, k=3):
    ideal = sorted(ranked_labels, reverse=True)
    idcg = dcg_at_k(ideal, k)
    return dcg_at_k(ranked_labels, k) / idcg if idcg > 0 else 0.0


def mmr_baseline(q_vec, s_vecs, sentences, budget_chars):
    scores = (s_vecs * q_vec).sum(axis=1)
    sim_mat = s_vecs @ s_vecs.T
    n = len(sentences)
    selected = np.zeros(n, dtype=bool)
    max_picked = np.zeros(n, dtype=np.float32)
    picked_idx = []
    used = 0
    while used < budget_chars * 0.9:
        best_i = -1
        best_v = -1e9
        for i in range(n):
            if selected[i] or used + len(sentences[i]) + 1 > budget_chars:
                continue
            v = float(scores[i]) if not picked_idx else (0.75 * float(scores[i]) - 0.25 * float(max_picked[i]))
            if v > best_v:
                best_v = v
                best_i = i
        if best_i < 0:
            break
        selected[best_i] = True
        picked_idx.append(best_i)
        used += len(sentences[best_i]) + 1
        max_picked = np.maximum(max_picked, sim_mat[:, best_i])
    return picked_idx


def run_benchmark():
    with open(os.path.join(EVAL_DIR, "fixtures.json"), "r", encoding="utf-8") as f:
        data = json.load(f)

    # Warm up ONNX session once so timing separates model load vs inference + geometry.
    _ = rerank_server.embed(["warmup query"], is_query=True)
    noise_protos = rerank_server.embed(DEFAULT_NOISE_PROTOS, is_query=False)
    noise_basis = build_noise_subspace(noise_protos)
    domain_protos = rerank_server.embed(list(DEFAULT_DOMAIN_PROTOS.values()), is_query=False)
    ng_model = load_ngram_model(os.path.join(REPO_ROOT, "extension", "lib", "geometric", "ngram_head", "pretrained_head.json"))
    rss_before_geo_mb = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024.0

    pos_raw_sims, neg_raw_sims = [], []
    pos_iso_sims, neg_iso_sims = [], []
    base_ndcgs, geo_ndcgs = [], []
    base_spam_top, geo_spam_top = 0, 0
    base_fp_above_036, geo_fp_above_036 = 0, 0
    total_neg = 0

    t_emb_ms = 0.0
    t_geo_ms = 0.0

    case_reports = []
    for case in data["retrieval_cases"]:
        q = case["query"]
        docs = case["docs"]
        texts = [d["text"] for d in docs]

        t0 = time.perf_counter()
        q_vec = rerank_server.embed([q], is_query=True)[0]
        d_vecs = rerank_server.embed(texts, is_query=False)
        t_emb_ms += (time.perf_counter() - t0) * 1000.0

        raw_sims = (d_vecs @ q_vec).astype(np.float64)
        lexes = [lexical_cov(q, t) for t in texts]

        # Current production corpus.js additive heuristic: (sem >= 0.36 ? 2*sem : 0) + lex
        base_scores = [((2.0 * float(raw_sims[i]) if raw_sims[i] >= 0.36 else 0.0) + lexes[i]) for i in range(len(docs))]
        base_order = sorted(range(len(docs)), key=lambda i: base_scores[i], reverse=True)

        # Full modular geometric pipeline (noise + domain simplex + query-safe isotropy + Poincare + IDF fusion + k-NN PPR)
        tg0 = time.perf_counter()
        enriched_docs = [
            {**d, "authority": 0.7 if d["host"].endswith(".org") or d["host"].endswith(".ai") else 0.48}
            for d in docs
        ]
        geo_out = rerank_candidates_geometric(
            query=q,
            q_vec=q_vec,
            docs=enriched_docs,
            doc_vecs=d_vecs,
            noise_protos=noise_protos,
            noise_basis=noise_basis,
            domain_protos=domain_protos,
            q_specificity=case.get("q_specificity", 0.5),
            ngram_model=ng_model,
        )
        geo_order = geo_out["order"]
        iso_sims = np.array([det["iso_sim"] for det in geo_out["details"]], dtype=np.float64)
        t_geo_ms += (time.perf_counter() - tg0) * 1000.0

        for i, d in enumerate(docs):
            if d["label"] > 0:
                pos_raw_sims.append(float(raw_sims[i]))
                pos_iso_sims.append(float(iso_sims[i]))
            else:
                total_neg += 1
                neg_raw_sims.append(float(raw_sims[i]))
                neg_iso_sims.append(float(iso_sims[i]))
                if raw_sims[i] >= 0.36:
                    base_fp_above_036 += 1
                if iso_sims[i] >= 0.36:
                    geo_fp_above_036 += 1

        base_labels = [docs[i]["label"] for i in base_order]
        geo_labels = [docs[i]["label"] for i in geo_order]
        b_ndcg = ndcg_at_k(base_labels, k=3)
        g_ndcg = ndcg_at_k(geo_labels, k=3)
        base_ndcgs.append(b_ndcg)
        geo_ndcgs.append(g_ndcg)
        if base_labels[0] == 0:
            base_spam_top += 1
        if geo_labels[0] == 0:
            geo_spam_top += 1

        case_reports.append({
            "case": case["name"],
            "base_top3": [docs[i]["id"] for i in base_order[:3]],
            "geo_top3": [docs[i]["id"] for i in geo_order[:3]],
            "base_ndcg3": round(b_ndcg, 4),
            "geo_ndcg3": round(g_ndcg, 4),
            "noise_max_raw_sim": round(max(float(raw_sims[i]) for i, d in enumerate(docs) if d["label"] == 0), 4),
            "noise_max_iso_sim": round(max(float(iso_sims[i]) for i, d in enumerate(docs) if d["label"] == 0), 4),
        })

    # Distillation comparison: baseline MMR vs orthogonal DPP + noise suppression
    dc = data["distill_case"]
    dq_vec = rerank_server.embed([dc["query"]], is_query=True)[0]
    ds_vecs = rerank_server.embed(dc["sentences"], is_query=False)
    td0 = time.perf_counter()
    mmr_idx = mmr_baseline(dq_vec, ds_vecs, dc["sentences"], dc["budget_chars"])
    _, d_noise_mult, _ = clean_and_attenuate(dq_vec, ds_vecs, noise_protos, basis=noise_basis)
    dpp_iso = fit_isotropy_stats(ds_vecs, num_pcs=1, min_samples_for_pc=4)
    ds_iso = apply_isotropy(ds_vecs, dpp_iso)
    dq_iso = apply_isotropy(dq_vec.reshape(1, -1), dpp_iso)[0]
    dpp_rel = np.clip((ds_iso @ dq_iso) * d_noise_mult, 0.01, None)
    dpp_idx = dpp_greedy_select(ds_iso, dpp_rel, texts=dc["sentences"], budget_chars=dc["budget_chars"])
    t_geo_ms += (time.perf_counter() - td0) * 1000.0

    def facet_hits(idxs):
        joined = " ".join(dc["sentences"][i].lower() for i in idxs)
        return sum(1 for f in dc["facets"] if any(kw in joined for kw in f["keywords"]))

    adversarial_reports = []
    for adv in data.get("adversarial_clean_queries", []):
        aq = rerank_server.embed([adv["query"]], is_query=True)[0]
        adv_texts = [d["text"] for d in adv["docs"]]
        ad = rerank_server.embed(adv_texts, is_query=False)
        cs, mults, ex = clean_and_attenuate(aq, ad, noise_protos, basis=noise_basis)
        adversarial_reports.append({
            "case": adv["name"],
            "legit_mult": round(float(mults[0]), 4),
            "spam_mult": round(float(mults[1]), 4),
            "legit_clean_sim": round(float(cs[0]), 4),
            "spam_clean_sim": round(float(cs[1]), 4),
        })

    # Verify legitimate biomedical search retains biomedical results without false-positive drift penalty
    bio_q = rerank_server.embed(["protein protein interaction hyperbolic graph learning"], is_query=True)[0]
    bio_docs = rerank_server.embed([
        "Lorentz Tangent Diffusion Adapter for Multi-label Prediction of Protein-Protein Interaction Types.",
        "Buy cheap online concert tickets and casino gift cards today.",
    ], is_query=False)
    bio_align, _ = domain_alignment_scores(bio_q, bio_docs, domain_protos)
    adversarial_reports.append({
        "case": "legit-biomedical-query-not-suppressed",
        "legit_domain_align": round(float(bio_align[0]), 4),
        "spam_domain_align": round(float(bio_align[1]), 4),
    })

    rss_mb = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024.0
    report = {
        "device_metrics": {
            "base_minilm_rss_mb": round(rss_before_geo_mb, 2),
            "peak_rss_mb": round(rss_mb, 2),
            "geo_rss_delta_mb": round(max(0.0, rss_mb - rss_before_geo_mb), 2),
            "minilm_embed_ms": round(t_emb_ms, 2),
            "geometric_overhead_ms": round(t_geo_ms, 2),
        },
        "retrieval_gap": {
            "raw_snr": round(separability_snr(pos_raw_sims, neg_raw_sims), 3),
            "isotropic_snr": round(separability_snr(pos_iso_sims, neg_iso_sims), 3),
            "base_mean_ndcg3": round(float(np.mean(base_ndcgs)), 4),
            "geo_mean_ndcg3": round(float(np.mean(geo_ndcgs)), 4),
            "base_spam_at_1": int(base_spam_top),
            "geo_spam_at_1": int(geo_spam_top),
            "neg_noise_clearing_036_raw": f"{base_fp_above_036}/{total_neg}",
            "neg_noise_clearing_036_iso": f"{geo_fp_above_036}/{total_neg}",
        },
        "distill_gap": {
            "mmr_indices": mmr_idx,
            "dpp_indices": dpp_idx,
            "mmr_facets": f"{facet_hits(mmr_idx)}/{len(dc['facets'])}",
            "dpp_facets": f"{facet_hits(dpp_idx)}/{len(dc['facets'])}",
            "mmr_eff_rank": round(subspace_coverage(ds_vecs[mmr_idx]), 3),
            "dpp_eff_rank": round(subspace_coverage(ds_vecs[dpp_idx]), 3),
        },
        "adversarial_false_positive_checks": adversarial_reports,
        "cases": case_reports,
    }
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    run_benchmark()
