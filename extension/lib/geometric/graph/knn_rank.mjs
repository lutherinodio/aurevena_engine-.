// Zero-dependency k-NN semantic consensus ranking with duplicate-clique dampening.

function normVec(v) {
  if (!Array.isArray(v) || v.length === 0) return [];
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

export function knnConsensusRank(docVecs, queryScores, {
  hosts = null,
  k = 5,
  minEdgeSim = 0.22,
  dupSimThreshold = 0.94,
  alpha = 0.68,
  blendPower = 0.28
} = {}) {
  const n = Array.isArray(docVecs) ? docVecs.length : 0;
  if (n === 0 || !Array.isArray(queryScores) || queryScores.length !== n) return [];
  const q = queryScores.map(x => (Number.isFinite(x) && x > 0 ? x : 0));
  const qSum = q.reduce((a, b) => a + b, 0);
  if (n <= 2 || qSum <= 1e-12) return q;

  const vecs = docVecs.map(normVec);
  const sim = Array.from({ length: n }, () => new Array(n).fill(0));
  const pruned = Array.from({ length: n }, () => new Array(n).fill(0));
  const kEff = Math.max(1, Math.min(k | 0, n - 1));

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const s = Math.max(0, Math.min(1, dot(vecs[i], vecs[j])));
      sim[i][j] = s;
      sim[j][i] = s;
    }
  }
  for (let i = 0; i < n; i++) {
    const nbrs = [];
    for (let j = 0; j < n; j++) {
      if (j !== i && sim[i][j] >= minEdgeSim) nbrs.push({ j, s: sim[i][j] });
    }
    nbrs.sort((a, b) => b.s - a.s);
    for (let t = 0; t < Math.min(kEff, nbrs.length); t++) {
      pruned[i][nbrs[t].j] = nbrs[t].s;
    }
  }

  const adj = Array.from({ length: n }, () => new Array(n).fill(0));
  const normHosts = Array.isArray(hosts) && hosts.length === n
    ? hosts.map(h => String(h || '').trim().toLowerCase().replace(/^www\./, ''))
    : null;

  const dupCounts = new Array(n).fill(1);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (sim[i][j] >= dupSimThreshold) {
        dupCounts[i] += 1;
        dupCounts[j] += 1;
        adj[i][j] = 0;
        adj[j][i] = 0;
        continue;
      }
      let w = 0.5 * (pruned[i][j] + pruned[j][i]);
      if (w <= 0) continue;
      if (normHosts && normHosts[i] && normHosts[i] === normHosts[j]) w *= 0.25;
      adj[i][j] = w;
      adj[j][i] = w;
    }
  }

  const rowSums = adj.map(row => row.reduce((a, b) => a + b, 0));
  const qEff = q.map((qi, i) => qi / Math.sqrt(dupCounts[i]));
  const qEffSum = qEff.reduce((a, b) => a + b, 0);
  if (qEffSum <= 1e-12) return qEff;
  const r = qEff.map(x => x / qEffSum);
  const a = Math.min(0.95, Math.max(0.30, alpha));
  let p = r.slice();

  for (let it = 0; it < 20; it++) {
    const next = r.map(v => a * v);
    for (let i = 0; i < n; i++) {
      if (rowSums[i] <= 1e-12) continue;
      const mass = (1 - a) * (p[i] / rowSums[i]);
      for (let j = 0; j < n; j++) {
        if (adj[i][j] > 0) next[j] += mass * adj[i][j];
      }
    }
    const s = next.reduce((acc, v) => acc + v, 0);
    if (s > 1e-12) for (let i = 0; i < n; i++) next[i] /= s;
    let l1 = 0;
    for (let i = 0; i < n; i++) l1 += Math.abs(next[i] - p[i]);
    p = next;
    if (l1 < 1e-6) break;
  }

  return qEff.map((qi, i) => {
    const ratio = p[i] / Math.max(1e-9, r[i]);
    const mult = Math.pow(Math.min(2.2, Math.max(0.25, ratio)), blendPower);
    return qi * mult;
  });
}
