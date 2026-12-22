"""End-to-end geometric reranking & noise-suppression pipeline."""

import numpy as np

from geometric.domain.domain_simplex import domain_alignment_scores
from geometric.fusion.geo_fusion import geometric_hybrid_score, idf_lexical_coverages
from geometric.graph.knn_rank import knn_consensus_rank
from geometric.isotropy.isotropy import apply_isotropy, fit_isotropy_stats
from geometric.manifold.poincare import estimate_url_specificity, poincare_similarity_scores
from geometric.noise.noise_gate import clean_and_attenuate


def rerank_candidates_geometric(
    query,
    q_vec,
    docs,
    doc_vecs,
    noise_protos,
    noise_basis,
    domain_protos,
    q_specificity=0.6,
):
    """Score search candidates via noise gate, domain simplex, isotropy, Poincare, fusion, and k-NN PPR."""
    if not docs:
        return {"scores": [], "order": [], "details": []}

    texts = [str(d.get("text") or ((d.get("title") or "") + ". " + (d.get("snippet") or ""))) for d in docs]
    urls = [str(d.get("url") or "") for d in docs]
    hosts = [str(d.get("host") or "") for d in docs]
    auths = [float(d.get("authority", 0.5)) for d in docs]

    _, noise_mult, _ = clean_and_attenuate(q_vec, doc_vecs, noise_protos, basis=noise_basis)
    dom_align, dom_drift = domain_alignment_scores(q_vec, doc_vecs, domain_protos)

    iso_stats = fit_isotropy_stats(doc_vecs, num_pcs=2, min_samples_for_pc=4, query_vec=q_vec)
    q_iso = apply_isotropy(np.asarray(q_vec, dtype=np.float32).reshape(1, -1), iso_stats)[0]
    d_iso = apply_isotropy(doc_vecs, iso_stats)
    raw_iso_sims = np.clip(d_iso @ q_iso, -1.0, 1.0)
    iso_sims = np.where(raw_iso_sims > 0.0, raw_iso_sims * noise_mult, raw_iso_sims)

    doc_specs = [estimate_url_specificity(u) for u in urls]
    poincare_sims = poincare_similarity_scores(
        q_iso, d_iso, q_specificity=q_specificity, doc_specificities=doc_specs, c=1.0
    )
    lex_covs = idf_lexical_coverages(query, texts)

    fused = []
    for i in range(len(docs)):
        sem = max(0.0, float(iso_sims[i]))
        lex = lex_covs[i] * float(noise_mult[i])
        score = geometric_hybrid_score(
            sem_score=sem,
            lex_score=lex,
            domain_score=float(dom_align[i]),
            hierarchy_score=float(poincare_sims[i]),
            authority_score=auths[i],
        ) * float(noise_mult[i])
        fused.append(score)

    ranked = knn_consensus_rank(
        d_iso,
        fused,
        hosts=hosts,
        k=min(4, len(docs)),
        min_edge_sim=0.18,
        alpha=0.68,
    )
    order = sorted(range(len(docs)), key=lambda i: ranked[i], reverse=True)
    details = [
        {
            "id": docs[i].get("id", str(i)),
            "score": round(float(ranked[i]), 4),
            "iso_sim": round(float(iso_sims[i]), 4),
            "dom_align": round(float(dom_align[i]), 4),
            "dom_drift": round(float(dom_drift[i]), 4),
            "noise_mult": round(float(noise_mult[i]), 4),
            "idf_lex": round(float(lex_covs[i]), 4),
        }
        for i in range(len(docs))
    ]
    return {"scores": [float(x) for x in ranked], "order": order, "details": details}
