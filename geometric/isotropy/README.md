# Isotropy (`geometric/isotropy`)

Removes embedding cone anisotropy ("All-but-the-Top" mean centering and top principal-component projection) before spherical L2 normalization.

## Why
Quantized `MiniLM-L6` maps unrelated prose into a narrow cone with inflated baseline cosine similarity (~0.15–0.35), letting off-topic pages clear static similarity gates. Centering and removing top nuisance directions restores zero-mean contrast without extra model memory.
