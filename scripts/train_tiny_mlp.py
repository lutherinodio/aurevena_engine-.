#!/usr/bin/env python3
"""Train quantized tiny MLPs (rerank + SEO-slop) on top of MiniLM-L6 embeddings."""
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

RERANK_PAIRS = [
    ("sqlite wal mode checkpoint", [
        ("Write-Ahead Logging - SQLite sqlite.org official documentation checkpoint readers writers", 0.90, 0.72, 1.0),
        ("SQLite wal_checkpoint_v2 C API reference docs.sqlite.org", 0.85, 0.72, 1.0),
        ("Understanding WAL checkpoints in SQLite database internals", 0.75, 0.50, 1.0),
        ("Best wireless headphones 2026 top 10 budget review", 0.0, 0.45, 0.0),
        ("Free SQLite crack keygen unlimited download serial", 0.0, 0.30, 0.0),
    ]),
    ("rust ownership data races borrow checker", [
        ("Ownership - The Rust Programming Language doc.rust-lang.org", 0.95, 0.72, 1.0),
        ("Fearless Concurrency and Data Races in Rust Official Book", 0.90, 0.72, 1.0),
        ("Rust borrow checker explained with lifetime examples", 0.80, 0.55, 1.0),
        ("Rust game server hosting cheap promo code 2026", 0.0, 0.35, 0.0),
        ("You won't believe these 10 weird coding tricks click here", 0.0, 0.30, 0.0),
    ]),
    ("python asyncio event loop create_task", [
        ("Coroutines and Tasks — Python 3.14 documentation docs.python.org", 0.95, 0.72, 1.0),
        ("asyncio Event Loop API reference python.org", 0.90, 0.72, 1.0),
        ("How to use asyncio.create_task cleanly in Python", 0.70, 0.50, 1.0),
        ("Python leather boots sale free shipping coupon", 0.0, 0.35, 0.0),
        ("Download Python activator cracked full version", 0.0, 0.30, 0.0),
    ]),
    ("sparse autoencoder mechanistic interpretability", [
        ("Towards Monosemanticity: Decomposing Language Models With Dictionary Learning", 0.85, 0.68, 1.0),
        ("Sparse Autoencoders Find Highly Interpretable Features in Language Models arxiv.org", 0.90, 0.68, 1.0),
        ("Top 10 AI tools to get rich fast click here free trial", 0.0, 0.30, 0.0),
        ("Car insurance quotes compare cheap rates online", 0.0, 0.35, 0.0),
    ]),
    ("linux kernel slab allocator memory", [
        ("The Slab Allocator — The Linux Kernel documentation docs.kernel.org", 0.95, 0.72, 1.0),
        ("SLUB allocator internals in Linux memory management", 0.80, 0.55, 1.0),
        ("Best gaming laptop deals Amazon Cyber Monday", 0.0, 0.35, 0.0),
        ("Free gift card generator unlimited claim prize", 0.0, 0.25, 0.0),
    ]),
]

SLOP_DOCS = [
    ("SQLite Write-Ahead Logging official documentation checkpoint behavior", "sqlite.org", "https://sqlite.org/wal.html", 0.72, 0.0),
    ("Rust ownership prevents data races at compile time doc.rust-lang.org", "doc.rust-lang.org", "https://doc.rust-lang.org/book/", 0.72, 0.0),
    ("Python asyncio event loop documentation and examples docs.python.org", "docs.python.org", "https://docs.python.org/3/library/asyncio.html", 0.72, 0.0),
    ("Mechanistic interpretability with sparse autoencoders arxiv preprint", "arxiv.org", "https://arxiv.org/abs/2503.08200", 0.68, 0.0),
    ("SQLite WAL checkpoints and synchronization behavior technical notes", "sqlite.work", "https://sqlite.work/wal-checkpoints/", 0.50, 0.0),
    ("Linux kernel SLUB memory allocator benchmarks and patch notes", "lwn.net", "https://lwn.net/Articles/229984/", 0.65, 0.0),
    ("Click here win free gift card claim prize immediately!", "promo-win.xyz", "https://promo-win.xyz/claim?ref=12345", 0.25, 1.0),
    ("Free crack keygen serial activator unlimited generator download", "warez-dl.top", "https://warez-dl.top/download/crack", 0.20, 1.0),
    ("Best Top 10 Cheap | Amazing | Shocking | Unbelievable Deals 2026!", "seo-farm.biz", "https://seo-farm.biz/best-top-10-deals-2026", 0.30, 1.0),
    ("Nulled mod apk unlimited coins cheat hack no verification", "apk-cheat.cc", "https://apk-cheat.cc/mod-apk", 0.20, 1.0),
    ("You won't believe this one weird trick doctors hate click here", "clickbait.info", "https://clickbait.info/weird-trick", 0.25, 1.0),
    ("Buy cheap followers | Best SMM Panel | Instant Delivery | 2026", "smm-panel.shop", "https://smm-panel.shop/buy", 0.25, 1.0),
]


def main():
    rx_list, ry_list = [], []
    for query, cands in RERANK_PAIRS:
        qv = rs.embed([query], is_query=True)[0]
        texts = [c[0] for c in cands]
        dvs = rs.embed(texts, is_query=False)
        lexs = [c[1] for c in cands]
        auths = [c[2] for c in cands]
        labels = [c[3] for c in cands]
        rx_list.append(build_rerank_features(qv, dvs, lexs, auths))
        ry_list.extend(labels)

    X_rerank = np.vstack(rx_list)
    y_rerank = np.asarray(ry_list, dtype=np.float32)
    rerank_head = train_mlp(X_rerank, y_rerank, hidden_dim=32, lr=0.04, epochs=280, seed=42)

    s_texts = [d[0] for d in SLOP_DOCS]
    s_dvs = rs.embed(s_texts, is_query=False)
    s_objs = [{"text": d[0], "host": d[1], "url": d[2], "authority": d[3]} for d in SLOP_DOCS]
    X_slop = build_slop_features(s_objs, s_dvs)
    y_slop = np.asarray([d[4] for d in SLOP_DOCS], dtype=np.float32)
    slop_head = train_mlp(X_slop, y_slop, hidden_dim=24, lr=0.05, epochs=260, seed=7)

    out_path = os.path.join(ROOT, "geometric", "tiny_mlp", "pretrained_mlp.json")
    save_tiny_mlp(out_path, {"version": 1, "rerank": rerank_head, "slop": slop_head})
    loaded = load_tiny_mlp(out_path)
    p_r = predict_mlp(loaded["rerank"], X_rerank)
    p_s = predict_mlp(loaded["slop"], X_slop)
    acc_r = float(np.mean((p_r >= 0.5) == (y_rerank >= 0.5)))
    acc_s = float(np.mean((p_s >= 0.5) == (y_slop >= 0.5)))
    print(f"Saved {out_path} ({os.path.getsize(out_path)} bytes) | rerank_acc={acc_r:.3f} | slop_acc={acc_s:.3f}")


if __name__ == "__main__":
    main()
