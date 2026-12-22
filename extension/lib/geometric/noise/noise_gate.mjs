// Zero-dependency orthonormal noise-subspace projection and excess attenuation for JS.

function normVec(v) {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  const n = Math.sqrt(s);
  return n > 1e-8 ? v.map(x => x / n) : new Array(v.length).fill(0);
}

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

export function buildNoiseSubspace(protoVecs) {
  const basis = [];
  if (!Array.isArray(protoVecs)) return basis;
  for (const raw of protoVecs) {
    const v = normVec(raw);
    for (let pass = 0; pass < 2; pass++) {
      for (const q of basis) {
        const p = dot(v, q);
        for (let j = 0; j < v.length; j++) v[j] -= p * q[j];
      }
    }
    const qNew = normVec(v);
    if (qNew.some(x => x !== 0)) basis.push(qNew);
  }
  return basis;
}

export function cleanAndAttenuate(qVec, docVecs, protoVecs, {
  basis = null,
  strength = 6.5,
  margin = 0.06
} = {}) {
  const n = Array.isArray(docVecs) ? docVecs.length : 0;
  if (n === 0 || !Array.isArray(qVec) || !Array.isArray(protoVecs) || protoVecs.length === 0) {
    return { cleanSims: [], multipliers: [], excess: [] };
  }
  const qNorm = normVec(qVec);
  const pUnit = protoVecs.map(normVec);
  const b = Array.isArray(basis) ? basis : buildNoiseSubspace(pUnit);

  let qProtoMax = -Infinity;
  for (const p of pUnit) qProtoMax = Math.max(qProtoMax, dot(qNorm, p));
  const qSubEnergy = Math.sqrt(b.reduce((acc, q) => { const d = dot(qNorm, q); return acc + d * d; }, 0));

  const cleanSims = [];
  const multipliers = [];
  const excess = [];

  for (const rawDoc of docVecs) {
    const dUnit = normVec(rawDoc);
    let dProtoMax = -Infinity;
    for (const p of pUnit) dProtoMax = Math.max(dProtoMax, dot(dUnit, p));
    const coords = b.map(q => dot(dUnit, q));
    const dSubEnergy = Math.sqrt(coords.reduce((acc, c) => acc + c * c, 0));

    const protoEx = Math.max(0, dProtoMax - Math.max(0.16, qProtoMax + margin));
    const subEx = Math.max(0, dSubEnergy - Math.max(0.28, qSubEnergy + margin));
    const ex = protoEx + 0.55 * subEx;
    const alpha = Math.min(1, Math.max(0, ex * 3.0));

    const denoised = dUnit.slice();
    for (let k = 0; k < b.length; k++) {
      const coef = alpha * coords[k];
      for (let j = 0; j < denoised.length; j++) denoised[j] -= coef * b[k][j];
    }
    const dClean = normVec(denoised);
    cleanSims.push(Math.max(-1, Math.min(1, dot(dClean, qNorm))));
    multipliers.push(Math.exp(-strength * ex));
    excess.push(ex);
  }
  return { cleanSims, multipliers, excess };
}
