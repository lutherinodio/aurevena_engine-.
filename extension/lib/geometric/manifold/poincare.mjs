// Zero-dependency Poincare ball hyperbolic distance helpers for extension JS.

function sqNorm(v) {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  return s;
}

export function projectToBall(v, c = 1.0, eps = 1e-5) {
  if (!Number.isFinite(c) || c <= 0) throw new Error('curvature c must be > 0');
  const maxNorm = (1 - eps) / Math.sqrt(c);
  const norm = Math.sqrt(sqNorm(v));
  const scale = norm > maxNorm ? maxNorm / Math.max(norm, 1e-12) : 1;
  return v.map(x => (Number.isFinite(x) ? x : 0) * scale);
}

export function expMap0(v, c = 1.0) {
  if (!Number.isFinite(c) || c <= 0) throw new Error('curvature c must be > 0');
  const sqrtC = Math.sqrt(c);
  const norm = Math.sqrt(sqNorm(v));
  if (norm <= 1e-10) return projectToBall(v, c);
  const arg = Math.min(15, Math.max(0, sqrtC * norm));
  const coef = Math.tanh(arg) / (sqrtC * norm);
  return projectToBall(v.map(x => x * coef), c);
}

export function poincareDistance(x, y, c = 1.0) {
  const xa = projectToBall(x, c);
  const ya = projectToBall(y, c);
  const sx = sqNorm(xa);
  const sy = sqNorm(ya);
  let diffSq = 0;
  for (let i = 0; i < xa.length; i++) {
    const d = xa[i] - ya[i];
    diffSq += d * d;
  }
  const denom = Math.max(1e-12, (1 - c * sx) * (1 - c * sy));
  const arg = Math.max(1, 1 + (2 * c * diffSq) / denom);
  return Math.acosh(arg) / Math.sqrt(c);
}

export function poincareSimilarity(qUnit, dUnit, qSpec = 0.5, dSpec = 0.5, c = 1.0, minR = 0.35, maxR = 1.35) {
  const rq = minR + (maxR - minR) * Math.min(1, Math.max(0, qSpec));
  const rd = minR + (maxR - minR) * Math.min(1, Math.max(0, dSpec));
  const qh = expMap0(qUnit.map(v => v * rq), c);
  const dh = expMap0(dUnit.map(v => v * rd), c);
  return 1 / (1 + poincareDistance(qh, dh, c));
}
