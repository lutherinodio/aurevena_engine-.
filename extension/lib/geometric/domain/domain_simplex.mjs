// Zero-dependency cross-domain simplex alignment (Bhattacharyya affinity + drift gate).

function normVec(v) {
  if (!Array.isArray(v) || v.length === 0) return [];
  let s = 0;
  for (let i = 0; i < v.length; i++) s += (Number.isFinite(v[i]) ? v[i] : 0) ** 2;
  const n = Math.sqrt(s);
  return n > 1e-8 ? v.map(x => (Number.isFinite(x) ? x : 0) / n) : new Array(v.length).fill(0);
}

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function softmaxCentered(logits, temp = 0.12) {
  const mean = logits.reduce((a, b) => a + b, 0) / Math.max(1, logits.length);
  const t = Math.max(1e-4, temp);
  const centered = logits.map(x => (x - mean) / t);
  const maxL = Math.max(...centered);
  const ex = centered.map(x => Math.exp(Math.max(-30, Math.min(30, x - maxL))));
  const sum = ex.reduce((a, b) => a + b, 0) || 1;
  return ex.map(x => x / sum);
}

export function domainAlignmentScores(qVec, docVecs, domainProtoVecs, {
  temp = 0.12,
  driftStrength = 2.2,
  hardDriftFloor = 0.18
} = {}) {
  const n = Array.isArray(docVecs) ? docVecs.length : 0;
  if (n === 0 || !Array.isArray(qVec) || !Array.isArray(domainProtoVecs) || domainProtoVecs.length === 0) {
    return { alignments: new Array(n).fill(1), drifts: new Array(n).fill(0) };
  }
  const q = normVec(qVec);
  const protos = domainProtoVecs.map(normVec);
  const pq = softmaxCentered(protos.map(p => dot(q, p)), temp);
  const maxPq = Math.max(...pq, 1e-8);
  const mismatch = pq.map(v => Math.min(1, Math.max(0, 1 - 1.35 * (v / maxPq))));
  const qOffMass = pq.reduce((acc, v, c) => acc + v * mismatch[c], 0);

  const alignments = [];
  const drifts = [];
  for (const rawDoc of docVecs) {
    const d = normVec(rawDoc);
    const pd = softmaxCentered(protos.map(p => dot(d, p)), temp);
    let bc = 0;
    let dOffMass = 0;
    for (let c = 0; c < pq.length; c++) {
      bc += Math.sqrt(Math.max(0, pq[c] * pd[c]));
      dOffMass += pd[c] * mismatch[c];
    }
    const drift = Math.max(0, dOffMass - (qOffMass + hardDriftFloor));
    alignments.push(Math.min(1, Math.max(0.02, bc * Math.exp(-driftStrength * drift))));
    drifts.push(drift);
  }
  return { alignments, drifts };
}
