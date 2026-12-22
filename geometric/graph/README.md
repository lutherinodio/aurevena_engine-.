# Graph (`geometric/graph`)

k-NN semantic consensus graph + Personalized PageRank with host/near-duplicate clique dampening.

## Why
Isolated spam or single-keyword hallucinations lack semantic neighbors among corroborated results, while SEO copycats can form tight near-duplicate cliques (`sim > 0.94`). Discounting same-host and near-duplicate links while keeping strong query personalization (`alpha >= 0.65`) boosts genuine consensus without amplifying mirror spam.
