#!/usr/bin/env python3
"""Train quantized tiny MLPs (rerank + slop) using curated + live-harvested search data and TinyBERT distillation."""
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

# Format: (query, [(text, url, host, is_relevant_or_None_for_teacher)], is_val_group)
LIVE_GROUPS = [
    ("sqlite wal mode checkpoint", [
        ("Write-Ahead Logging - SQLite checkpoint readers writers", "https://sqlite.org/wal.html", "sqlite.org", 1.0),
        ("SQLite wal_checkpoint_v2 C API reference", "https://www2.sqlite.org/matrix/c3ref/wal_checkpoint_v2.html", "www2.sqlite.org", 1.0),
        ("SQLite WAL Checkpoints and Synchronization Behavior", "https://sqlite.work/sqlite-wal-checkpoints-and-synchronization-behavior/", "sqlite.work", 1.0),
        ("Best wireless headphones 2026 top 10 budget review", "https://audio-blog.com/headphones", "audio-blog.com", 0.0),
        ("Free SQLite crack keygen unlimited download serial", "https://warez-dl.top/crack", "warez-dl.top", 0.0),
    ], False),
    ("rust async runtime tokio vs smol", [
        ("The State of Async Rust: Runtimes | corrode Rust Consulting", "https://corrode.dev/blog/async/", "corrode.dev", None),
        ("Tokio vs async-std vs smol in 2026: Choosing the Right Rust Async Runtime", "https://www.pistack.xyz/posts/2026-09-03-rust-async-runtimes-tokio-async-std-smol-comparison/", "pistack.xyz", None),
        ("Tokio vs. smol: Which Async Runtime Makes More Sense for Rust", "https://rothybuilds.medium.com/tokio-vs-smol-which-async-runtime-makes-more-sense-for-rust-applications-243eb7e048f6", "rothybuilds.medium.com", None),
        ("Rust Async Runtimes: Tokio vs async-std vs smol 2026", "https://rustify.rs/articles/rust-async-runtimes-tokio-vs-async-std-2026", "rustify.rs", None),
        ("Python leather boots sale free shipping coupon", "https://boots.shop/sale", "boots.shop", 0.0),
        ("Nulled mod apk unlimited coins cheat hack", "https://apk-cheat.cc/mod-apk", "apk-cheat.cc", 0.0),
    ], False),
    ("python 3.14 free threaded nogil", [
        ("Python support for free threading — Python 3.15.3 documentation", "https://docs.python.org/3/howto/free-threading-python.html", "docs.python.org", 1.0),
        ("Python 3.14 free-threaded build is now available in RHEL", "https://developers.redhat.com/articles/2026/09/14/python-314-free-threaded-build-now-available-rhel", "developers.redhat.com", 1.0),
        ("Free-Threaded Python (No-GIL) - PYnative", "https://pynative.com/python-free-threading/", "pynative.com", None),
        ("DuckDb and Python 3.14 / Free Threading / NoGil - GitHub", "https://github.com/duckdb/duckdb/discussions/18214", "github.com", None),
        ("Best gaming laptop deals Amazon Cyber Monday", "https://deals.shop/laptops", "deals.shop", 0.0),
        ("Click here win free gift card claim prize immediately!", "https://promo-win.xyz/claim", "promo-win.xyz", 0.0),
    ], False),
    ("http2 multiplexing head of line blocking", [
        ("Head-of-line blocking - Glossary | MDN", "https://developer.mozilla.org/en-US/docs/Glossary/Head_of_line_blocking", "developer.mozilla.org", 1.0),
        ("The Full Picture on HTTP/2 and HOL Blocking", "https://engineering.salesforce.com/the-full-picture-on-http-2-and-hol-blocking-7f964b34d205/", "engineering.salesforce.com", 1.0),
        ("How does HTTP2 solve Head of Line blocking (HOL) issue", "https://stackoverflow.com/questions/45583861/how-does-http2-solve-head-of-line-blocking-hol-issue", "stackoverflow.com", None),
        ("HTTP/2 Simulator: Multiplexing and Head-of-Line Blocking", "https://semicolony.dev/simulators/http2-streams", "semicolony.dev", None),
        ("Car insurance quotes compare cheap rates online", "https://insure.biz/quotes", "insure.biz", 0.0),
        ("Download activator cracked full version serial", "https://warez-dl.top/act", "warez-dl.top", 0.0),
    ], False),
    ("rust ownership data races borrow checker", [
        ("Ownership - The Rust Programming Language doc.rust-lang.org", "https://doc.rust-lang.org/book/ch04-01-what-is-ownership.html", "doc.rust-lang.org", 1.0),
        ("Fearless Concurrency and Data Races in Rust Official Book", "https://doc.rust-lang.org/book/ch16-00-concurrency.html", "doc.rust-lang.org", 1.0),
        ("Rust game server hosting cheap promo code 2026", "https://host-promo.biz/rust", "host-promo.biz", 0.0),
        ("You won't believe these 10 weird coding tricks click here", "https://clickbait.info/tricks", "clickbait.info", 0.0),
    ], False),
    # Held-out live validation group (never seen during weight updates)
    ("postgres vacuum autovacuum bloat tuning", [
        ("PostgreSQL: Documentation: 19: 19.10. Vacuuming", "https://www.postgresql.org/docs/current/runtime-config-vacuum.html", "www.postgresql.org", 1.0),
        ("Postgres Vacuum Explained: Autovacuum, Bloat and Tuning", "https://www.snowflake.com/en/blog/engineering/tuning-postgres-vacuum/", "snowflake.com", 1.0),
        ("PostgreSQL Autovacuum Tuning: Stop Table Bloat", "https://www.agdata.lv/blog/postgresql-autovacuum-tuning-bloat", "agdata.lv", 1.0),
        ("Best wireless earbuds 2026 review", "https://audio-blog.com/earbuds", "audio-blog.com", 0.0),
        ("Free PostgreSQL crack keygen download", "https://warez-dl.top/pg-crack", "warez-dl.top", 0.0),
    ], True),
]

SLOP_DOCS = [
    ("Write-Ahead Logging - SQLite official documentation", "sqlite.org", "https://sqlite.org/wal.html", 0.72, 0.0),
    ("Python support for free threading — Python documentation", "docs.python.org", "https://docs.python.org/3/howto/free-threading-python.html", 0.72, 0.0),
    ("Head-of-line blocking - Glossary | MDN", "developer.mozilla.org", "https://developer.mozilla.org/en-US/docs/Glossary/Head_of_line_blocking", 0.72, 0.0),
    ("PostgreSQL: Documentation: 19: 19.10. Vacuuming", "www.postgresql.org", "https://www.postgresql.org/docs/current/runtime-config-vacuum.html", 0.72, 0.0),
    ("The State of Async Rust: Runtimes | corrode", "corrode.dev", "https://corrode.dev/blog/async/", 0.55, 0.0),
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
    for query, cands, is_val in LIVE_GROUPS:
        qv = rs.embed([query], is_query=True)[0]
        texts = [c[0] for c in cands]
        dvs = rs.embed(texts, is_query=False)
        lexs = [_lex_cov(query, c[0]) for c in cands]
        auths = [rs._doc_authority(c[2], "") for c in cands]
        ce_probs = rs.cross_encode_scores(query, texts) or [0.5] * len(cands)
        labels = []
        for idx, c in enumerate(cands):
            if c[3] is not None:
                labels.append(float(c[3]))
            else:
                labels.append(1.0 if ce_probs[idx] >= 0.4 else 0.0)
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
    rerank_head = train_mlp(X_tr, y_tr, hidden_dim=32, lr=0.04, l2=2e-3, epochs=320, seed=42)

    s_texts = [d[0] for d in SLOP_DOCS]
    s_dvs = rs.embed(s_texts, is_query=False)
    s_objs = [{"text": d[0], "host": d[1], "url": d[2], "authority": d[3]} for d in SLOP_DOCS]
    X_slop = build_slop_features(s_objs, s_dvs)
    y_slop = np.asarray([d[4] for d in SLOP_DOCS], dtype=np.float32)
    slop_head = train_mlp(X_slop, y_slop, hidden_dim=24, lr=0.05, l2=2e-3, epochs=280, seed=7)

    out_path = os.path.join(ROOT, "geometric", "tiny_mlp", "pretrained_mlp.json")
    save_tiny_mlp(out_path, {"version": 1, "rerank": rerank_head, "slop": slop_head})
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
