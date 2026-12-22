// Zero-dependency spherical isotropy correction (All-but-the-Top) for extension JS.

function normalizeRow(vec, minDenom = 1e-8) {
  if (!Array.isArray(vec) || vec.length === 0) return [];
  let sq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = Number.isFinite(vec[i]) ? vec[i] : 0;
    sq += v * v;
  }
  const norm = Math.sqrt(sq);
  if (norm <= 1e-8) return new Array(vec.length).fill(0);
  const denom = Math.max(norm, Math.max(1e-8, minDenom));
  const out = new Array(vec.length);
  for (let i = 0; i < vec.length; i++) {
    out[i] = (Number.isFinite(vec[i]) ? vec[i] : 0) / denom;
  }
  return out;
}

export function dot(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return 0;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function dedupRepresentatives(rows, threshold = 0.94) {
  if (rows.length <= 2) return rows;
  const reps = [];
  for (const r of rows) {
    let dup = false;
    for (const prev of reps) {
      if (dot(r, prev) >= threshold) { dup = true; break; }
    }
    if (!dup) reps.push(r);
  }
  return reps;
}

/**
 * Fit centroid + top principal directions via orthogonalized power iteration
 * so extension code runs without external linear algebra dependencies.
 */
export function fitIsotropyStats(vecs, { numPcs = 2, minSamplesForPc = 6, dedupThreshold = 0.94, queryVec = null } = {}) {
  const rows = Array.isArray(vecs) ? vecs.map(r => normalizeRow(r)).filter(r => r.length > 0) : [];
  if (rows.length === 0) return { mean: [], pcs: [], n: 0, pcStrength: 0 };
  const d = rows[0].length;
  const valid = dedupRepresentatives(rows.filter(r => r.length === d), dedupThreshold);
  if (valid.length === 0) return { mean: [], pcs: [], n: 0, pcStrength: 0 };

  const qUnit = (Array.isArray(queryVec) && queryVec.length === d) ? normalizeRow(queryVec) : null;
  const hasQuery = !!(qUnit && qUnit.some(x => x !== 0));

  const meanAlpha = Math.min(1, Math.max(0, (valid.length - 2) / 2));
  const mean = new Array(d).fill(0);
  for (const r of valid) {
    for (let j = 0; j < d; j++) mean[j] += r[j];
  }
  for (let j = 0; j < d; j++) mean[j] = (mean[j] / valid.length) * meanAlpha;
  if (hasQuery) {
    const qProj = dot(mean, qUnit);
    for (let j = 0; j < d; j++) mean[j] -= qProj * qUnit[j];
  }

  const centered = valid.map(r => r.map((v, j) => v - mean[j]));
  const k = Math.min(Math.max(0, numPcs | 0), valid.length - 1, d);
  if (k === 0 || valid.length < minSamplesForPc || d < 2) {
    return { mean, pcs: [], n: valid.length, pcStrength: 0 };
  }

  // Residual matrix updated via deflation after each power-iterated principal axis.
  let residual = centered.map(r => r.slice());
  const pcs = [];
  for (let c = 0; c < k; c++) {
    let v = normalizeRow(residual[c % residual.length]);
    if (v.every(x => x === 0)) continue;
    for (let it = 0; it < 12; it++) {
      const next = new Array(d).fill(0);
      for (const row of residual) {
        const w = dot(row, v);
        for (let j = 0; j < d; j++) next[j] += w * row[j];
      }
      for (const prev of pcs) {
        const p = dot(next, prev);
        for (let j = 0; j < d; j++) next[j] -= p * prev[j];
      }
      if (hasQuery) {
        const qp = dot(next, qUnit);
        for (let j = 0; j < d; j++) next[j] -= qp * qUnit[j];
      }
      v = normalizeRow(next);
    }
    if (v.some(x => x !== 0)) {
      pcs.push(v);
      residual = residual.map(row => {
        const p = dot(row, v);
        return row.map((x, j) => x - p * v[j]);
      });
    }
  }

  const pcStrength = Math.min(1, Math.max(0, (valid.length - minSamplesForPc + 2) / 10));
  return { mean, pcs, n: valid.length, pcStrength };
}

export function applyIsotropy(vec, stats, { dampingFloor = 1e-8 } = {}) {
  let out = normalizeRow(vec);
  if (out.length === 0 || !stats || !Array.isArray(stats.mean) || stats.mean.length !== out.length) {
    return out;
  }
  for (let j = 0; j < out.length; j++) out[j] -= stats.mean[j];
  const strength = Number(stats.pcStrength || 0);
  if (strength > 0 && Array.isArray(stats.pcs)) {
    for (const pc of stats.pcs) {
      if (!Array.isArray(pc) || pc.length !== out.length) continue;
      const proj = dot(out, pc) * strength;
      for (let j = 0; j < out.length; j++) out[j] -= proj * pc[j];
    }
  }
  return normalizeRow(out, dampingFloor);
}
