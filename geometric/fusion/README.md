# Fusion (`geometric/fusion`)

Weighted geometric-mean hybrid fusion with asymmetric semantic/lexical soft-floor gating.

## Why
Additive blends (`2 * sem + lex`) let exact-keyword SEO spam (`lex = 1.0, sem = 0.08`) beat authoritative results. Geometric products collapse when semantic coherence drops near zero, while asymmetric soft floors preserve pure semantic synonym matches (`high sem, low lex`).
