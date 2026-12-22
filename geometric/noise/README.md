# Noise Subspace (`geometric/noise`)

Orthogonal noise-subspace projection and query-relative attenuation for spam, cookie banners, newsletter prompts, and SEO keyword-stuffing boilerplate.

## Why
SEO spam pages embed exact query keywords alongside promotional or consent boilerplate, giving them high raw cosine similarity to the query. Comparing each document's energy inside an orthonormal spam/boilerplate subspace against the query's own projection suppresses hijacked snippets without penalizing legitimate queries that intentionally ask about privacy, cookies, or commerce.
