// Zero-dependency greedy orthogonal subspace (DPP-style) selection for JS.

function normVec(v) {
  let sq = 0;
  for (let i = 0; i < v.length; i++) sq += v[i] * v[i];
  const n = Math.sqrt(sq);
  return n > 1e-8 ? v.map(x => x / n) : new Array(v.length).fill(0);
}

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

export function dppGreedySelect(itemVecs, relScores, {
  texts = null,
  budgetChars = null,
  maxItems = null,
  relPower = 1.6,
  minNovelty = 0.14
} = {}) {
  const n = Array.isArray(itemVecs) ? itemVecs.length : 0;
  if (n === 0 || !Array.isArray(relScores) || relScores.length !== n) return [];
  const vecs = itemVecs.map(normVec);
  let minRel = Infinity;
  for (const r of relScores) if (r < minRel) minRel = r;
  const shift = minRel < 0 ? (-minRel + 0.05) : 0;
  const relShifted = relScores.map(r => Math.max(0.02, r + shift));

  const kCap = maxItems != null ? maxItems : n;
  const picked = [];
  const selected = new Array(n).fill(false);
  const basis = [];
  const perpSq = new Array(n).fill(1);
  let usedChars = 0;
  let pickedNorm = '';
  const cores = Array.isArray(texts) ? texts.map(t => String(t).toLowerCase().replace(/\s+/g, '').slice(0, 80)) : null;

  while (picked.length < kCap) {
    if (budgetChars != null && usedChars >= budgetChars * 0.9) break;
    let bestI = -1;
    let bestGain = -Infinity;
    for (let i = 0; i < n; i++) {
      if (selected[i]) continue;
      if (texts && budgetChars != null && usedChars + String(texts[i]).length + 1 > budgetChars) continue;
      if (cores && cores[i] && pickedNorm.includes(cores[i])) {
        selected[i] = true;
        continue;
      }
      if (picked.length > 0 && perpSq[i] < minNovelty) {
        selected[i] = true;
        continue;
      }
      const nov = Math.max(1e-6, perpSq[i]);
      const gain = Math.log(Math.max(1e-9, Math.pow(relShifted[i], relPower) * nov));
      if (gain > bestGain) {
        bestGain = gain;
        bestI = i;
      }
    }
    if (bestI < 0) break;
    selected[bestI] = true;
    picked.push(bestI);
    if (texts) {
      const t = String(texts[bestI]);
      usedChars += t.length + 1;
      pickedNorm += t.toLowerCase().replace(/\s+/g, '');
    }

    const qNew = vecs[bestI].slice();
    for (let pass = 0; pass < 2; pass++) {
      for (const q of basis) {
        const p = dot(qNew, q);
        for (let j = 0; j < qNew.length; j++) qNew[j] -= p * q[j];
      }
    }
    const qUnit = normVec(qNew);
    if (qUnit.some(x => x !== 0)) {
      basis.push(qUnit);
      for (let i = 0; i < n; i++) {
        const p = dot(vecs[i], qUnit);
        perpSq[i] = Math.max(0, Math.min(1, perpSq[i] - p * p));
      }
    }
  }
  return picked;
}
