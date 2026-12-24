# Geometric Eval Benchmarks (`geometric/eval`)

On-device baseline-vs-geometric gap benchmark on real quantized `MiniLM-L6` ONNX embeddings, plus latency/RSS measurements.

## Run
Requires `numpy` + `onnxruntime` and the `scripts/setup.sh` models (auto-resolved from `bridge/models/minilm/` or `~/se-bridge/models/`):

```bash
python3 geometric/eval/benchmark_gap.py
```

## Report
Prints a JSON report built from `fixtures.json` (`retrieval_cases`, `adversarial_clean_queries`, `distill_case`):

- **retrieval_gap** — raw vs isotropic separability SNR, NDCG@3 (baseline vs geometric), spam@1, negative-noise clearing at the 0.36 gate.
- **distill_gap** — MMR vs DPP facet coverage and effective (subspace) rank.
- **latency/RSS** — MiniLM embed ms, geometric overhead ms, RSS delta.
- **adversarial_false_positive_checks** — clean queries that must not trip the guards.