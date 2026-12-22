# Manifold (`geometric/manifold`)

Lightweight Poincaré ball (`B^d`) hyperbolic geometry for hierarchical search structures (wiki parent/child paths, taxonomies, and specificity depth).

## Why
Euclidean cosine compares only direction; mapping scaled vectors into the Poincaré ball separates general parent hubs (near the origin) from deep leaf pages (near the boundary) using low-cost `numpy`/JS math with optional linear projection fitting (`<= 384` dims).
