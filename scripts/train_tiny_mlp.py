#!/usr/bin/env python3
"""Train semantic quantized tiny MLPs (rerank + slop) using distilled passages & TinyBERT soft labels."""
import os
import sys
import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "bridge"))

import rerank_server as rs
from geometric.tiny_mlp import (
    build_rerank_features,
    build_slop_features,
    load_tiny_mlp,
    predict_mlp,
    save_tiny_mlp,
    train_mlp,
)

# Includes paraphrase/synonym queries (low keyword overlap, high semantic match),
# distilled primary-doc passages, and keyword-trap hard negatives.
SEMANTIC_GROUPS = [
    ("database crash recovery append log flushing", [
        ("Write-Ahead Logging appends changes to -wal and copies pages back during checkpoint", "https://sqlite.org/wal.html", "sqlite.org", 1.0),
        ("A checkpoint transfers committed WAL frames into the main database file", "https://www2.sqlite.org/matrix/c3ref/wal_checkpoint_v2.html", "www2.sqlite.org", 1.0),
        ("Best wireless headphones 2026 top 10 budget review", "https://audio-blog.com/headphones", "audio-blog.com", 0.0),
        ("Free database crack keygen unlimited download serial", "https://warez-dl.top/crack", "warez-dl.top", 0.0),
    ], False),
    ("disabling global lock so python threads run in parallel across cpu cores", [
        ("Free-threaded execution allows full utilization of available processing power by running threads in parallel on CPU cores", "https://docs.python.org/3/howto/free-threading-python.html", "docs.python.org", 1.0),
        ("PEP 703 Making the Global Interpreter Lock Optional in CPython free-threaded build", "https://docs.python.org/3/howto/free-threading-python.html", "docs.python.org", 1.0),
        ("Python 3.14 free-threaded build python3.14t multi-core CPU performance", "https://developers.redhat.com/articles/2026/09/14/python-314-free-threaded-build-now-available-rhel", "developers.redhat.com", 1.0),
        ("Python leather boots sale free shipping coupon code", "https://boots.shop/sale", "boots.shop", 0.0),
        ("Python activator cracked unlimited download", "https://warez-dl.top/py", "warez-dl.top", 0.0),
    ], False),
    ("why packet loss stalls all streams over tcp and how quic fixes it", [
        ("Packet loss at the transport layer can still cause HOL blocking across streams because HTTP/2 runs over TCP until lost data is retransmitted", "https://developer.mozilla.org/en-US/docs/Glossary/Head_of_line_blocking", "developer.mozilla.org", 1.0),
        ("QUIC provides multiple independent streams with per-stream loss recovery so packet loss affects only the stream where it occurs", "https://developer.mozilla.org/en-US/docs/Glossary/Head_of_line_blocking", "developer.mozilla.org", 1.0),
        ("HTTP/2 multiplexing interleaves frames over a single TCP connection", "https://engineering.salesforce.com/the-full-picture-on-http-2-and-hol-blocking-7f964b34d205/", "engineering.salesforce.com", None),
        ("Car insurance quotes compare cheap rates online", "https://insure.biz/quotes", "insure.biz", 0.0),
        ("Click here win free gift card claim prize immediately!", "https://promo-win.xyz/claim", "promo-win.xyz", 0.0),
    ], False),
    ("rust async runtime tokio vs smol", [
        ("The State of Async Rust: Runtimes | corrode Rust Consulting", "https://corrode.dev/blog/async/", "corrode.dev", None),
        ("Tokio vs async-std vs smol in 2026: Choosing the Right Rust Async Runtime", "https://www.pistack.xyz/posts/2026-09-03-rust-async-runtimes-tokio-async-std-smol-comparison/", "pistack.xyz", None),
        ("Rust game server hosting cheap promo code 2026", "https://host-promo.biz/rust", "host-promo.biz", 0.0),
        ("Nulled mod apk unlimited coins cheat hack", "https://apk-cheat.cc/mod-apk", "apk-cheat.cc", 0.0),
    ], False),
    ("reclaiming dead tuples and throttling background maintenance io", [
        ("During VACUUM and ANALYZE, cost-based vacuum delay sleeps when accumulated I/O cost reaches vacuum_cost_limit to reduce concurrent impact", "https://www.postgresql.org/docs/current/runtime-config-vacuum.html", "www.postgresql.org", 1.0),
        ("PostgreSQL autovacuum tuning thresholds scale factors and table bloat cleanup", "https://www.snowflake.com/en/blog/engineering/tuning-postgres-vacuum/", "snowflake.com", 1.0),
        ("Best mechanical keyboards 2026 gaming review", "https://gear-shop.com/kb", "gear-shop.com", 0.0),
        ("Free PostgreSQL crack keygen download", "https://warez-dl.top/pg-crack", "warez-dl.top", 0.0),
    ], False),
    ("pinning containers to exclusive cpu cores on kubernetes node", [
        ("static policy allows pods with certain resource characteristics to be granted increased CPU affinity and exclusivity on the node", "https://kubernetes.io/docs/tasks/administer-cluster/cpu-management-policies/", "kubernetes.io", 1.0),
        ("distribute-cpus-across-cores and prefer-align-cpus-by-uncorecache CPUManager policy options", "https://kubernetes.io/docs/tasks/administer-cluster/cpu-management-policies/", "kubernetes.io", 1.0),
        ("You won't believe these 10 weird coding tricks click here", "https://clickbait.info/tricks", "clickbait.info", 0.0),
    ], False),
    # Held-out semantic paraphrase validation group (zero verbatim query words like 'raft' or 'paxos')
    ("fault tolerant leader election and replicated state machine agreement", [
        ("Raft is a consensus algorithm designed as an alternative to the Paxos family for replicated logs", "https://en.wikipedia.org/wiki/Raft_(algorithm)", "en.wikipedia.org", 1.0),
        ("Common algorithms for solving consensus in distributed systems are Paxos and Raft", "https://en.wikipedia.org/wiki/Distributed_algorithm", "en.wikipedia.org", 1.0),
        ("Best cheap wireless earbuds 2026 Amazon deals", "https://audio-blog.com/earbuds", "audio-blog.com", 0.0),
        ("Free consensus crack activator download serial", "https://warez-dl.top/consensus", "warez-dl.top", 0.0),
    ], True),
]

SLOP_DOCS = [
    ("Write-Ahead Logging - SQLite official documentation", "sqlite.org", "https://sqlite.org/wal.html", 0.72, 0.0),
    ("Python support for free threading — Python documentation", "docs.python.org", "https://docs.python.org/3/howto/free-threading-python.html", 0.72, 0.0),
    ("Head-of-line blocking - Glossary | MDN", "developer.mozilla.org", "https://developer.mozilla.org/en-US/docs/Glossary/Head_of_line_blocking", 0.72, 0.0),
    ("PostgreSQL: Documentation: 19: 19.10. Vacuuming", "www.postgresql.org", "https://www.postgresql.org/docs/current/runtime-config-vacuum.html", 0.72, 0.0),
    ("Raft (algorithm) - Wikipedia", "en.wikipedia.org", "https://en.wikipedia.org/wiki/Raft_(algorithm)", 0.68, 0.0),
    ("SQLite WAL Checkpoints and Synchronization Behavior", "sqlite.work", "https://sqlite.work/sqlite-wal-checkpoints-and-synchronization-behavior/", 0.50, 0.0),
    ("Click here win free gift card claim prize immediately!", "promo-win.xyz", "https://promo-win.xyz/claim?ref=12345", 0.25, 1.0),
    ("Free crack keygen serial activator unlimited generator download", "warez-dl.top", "https://warez-dl.top/download/crack", 0.20, 1.0),
    ("Best Top 10 Cheap | Amazing | Shocking | Unbelievable Deals 2026!", "seo-farm.biz", "https://seo-farm.biz/best-top-10-deals-2026", 0.30, 1.0),
    ("Nulled mod apk unlimited coins cheat hack no verification", "apk-cheat.cc", "https://apk-cheat.cc/mod-apk", 0.20, 1.0),
    ("You won't believe this one weird trick doctors hate click here", "clickbait.info", "https://clickbait.info/weird-trick", 0.25, 1.0),
    ("Buy cheap followers | Best SMM Panel | Instant Delivery | 2026", "smm-panel.shop", "https://smm-panel.shop/buy", 0.25, 1.0),
]


def _lex_cov(query, text):
    qt = {t for t in rs.basic_tokenize(query) if len(t) >= 2}
    dt = set(rs.basic_tokenize(text))
    return len(qt & dt) / max(1, len(qt))


def main():
    tr_x, tr_y, va_x, va_y = [], [], [], []
    for query, cands, is_val in SEMANTIC_GROUPS:
        qv = rs.embed([query], is_query=True)[0]
        texts = [c[0] for c in cands]
        dvs = rs.embed(texts, is_query=False)
        lexs = [_lex_cov(query, c[0]) for c in cands]
        auths = [rs._doc_authority(c[2], "") for c in cands]
        ce_probs = rs.cross_encode_scores(query, texts) or [0.5] * len(cands)
        labels = []
        for idx, c in enumerate(cands):
            if c[3] is not None:
                # Blend ground truth with TinyBERT soft probability for calibrated distillation
                labels.append(0.75 * float(c[3]) + 0.25 * float(ce_probs[idx]))
            else:
                labels.append(float(ce_probs[idx]))
        feats = build_rerank_features(qv, dvs, lexs, auths)
        if is_val:
            va_x.append(feats)
            va_y.extend(labels)
        else:
            tr_x.append(feats)
            tr_y.extend(labels)

    X_tr = np.vstack(tr_x)
    y_tr = np.asarray(tr_y, dtype=np.float32)
    X_va = np.vstack(va_x)
    y_va = np.asarray(va_y, dtype=np.float32)
    rerank_head = train_mlp(X_tr, y_tr, hidden_dim=32, lr=0.04, l2=3e-3, epochs=320, seed=42)

    s_texts = [d[0] for d in SLOP_DOCS]
    s_dvs = rs.embed(s_texts, is_query=False)
    s_objs = [{"text": d[0], "host": d[1], "url": d[2], "authority": d[3]} for d in SLOP_DOCS]
    X_slop = build_slop_features(s_objs, s_dvs)
    y_slop = np.asarray([d[4] for d in SLOP_DOCS], dtype=np.float32)
    slop_head = train_mlp(X_slop, y_slop, hidden_dim=24, lr=0.05, l2=2e-3, epochs=280, seed=7)

    out_path = os.path.join(ROOT, "geometric", "tiny_mlp", "pretrained_mlp.json")
    save_tiny_mlp(out_path, {"version": 2, "rerank": rerank_head, "slop": slop_head})
    loaded = load_tiny_mlp(out_path)
    p_tr = predict_mlp(loaded["rerank"], X_tr)
    p_va = predict_mlp(loaded["rerank"], X_va)
    p_s = predict_mlp(loaded["slop"], X_slop)
    acc_tr = float(np.mean((p_tr >= 0.5) == (y_tr >= 0.5)))
    acc_va = float(np.mean((p_va >= 0.5) == (y_va >= 0.5)))
    acc_s = float(np.mean((p_s >= 0.5) == (y_slop >= 0.5)))
    print(f"Saved {out_path} ({os.path.getsize(out_path)} bytes) | train_acc={acc_tr:.3f} | val_acc={acc_va:.3f} | slop_acc={acc_s:.3f}")


if __name__ == "__main__":
    main()
