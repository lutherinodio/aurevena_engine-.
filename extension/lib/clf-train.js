// Pure-JS trainer matching /opt/clf_train.py (one-vs-rest LogReg + Dense AE).
// Eliminates Python bridge dependency for query/result anomaly classifier training.
const MAX_ROWS = 600;
const ITERS = 400;
const LR = 0.5;
const L2 = 1e-4;
const AE_ITERS = 350;
const AE_LR = 0.05;

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeNormalSampler(seed) {
  const rng = mulberry32(seed);
  let spare = null;
  return function (std = 0.2) {
    if (spare !== null) {
      const v = spare * std;
      spare = null;
      return v;
    }
    let u = 0;
    let v = 0;
    while (u <= 1e-12) u = rng();
    v = rng();
    const mag = Math.sqrt(-2.0 * Math.log(u));
    const z0 = mag * Math.cos(2.0 * Math.PI * v);
    spare = mag * Math.sin(2.0 * Math.PI * v);
    return z0 * std;
  };
}

function roundTo(v, digits) {
  if (!Number.isFinite(v)) return 0;
  const scale = 10 ** digits;
  return Math.round(v * scale) / scale;
}

export function sigmoid(z) {
  const c = z > 30.0 ? 30.0 : (z < -30.0 ? -30.0 : z);
  return 1.0 / (1.0 + Math.exp(-c));
}

export function trainLogreg(X, ys, classes, dim) {
  if (!Array.isArray(X) || X.length === 0 || !Array.isArray(ys) || !Array.isArray(classes) || !Number.isInteger(dim) || dim <= 0) {
    return [];
  }
  const n = Math.min(X.length, ys.length);
  const models = [];
  for (const cls of classes) {
    const w = new Float64Array(dim);
    let b = 0.0;
    const gradW = new Float64Array(dim);
    for (let iter = 0; iter < ITERS; iter++) {
      gradW.fill(0);
      let gradB = 0.0;
      for (let r = 0; r < n; r++) {
        const xr = X[r];
        if (!xr || xr.length < dim) continue;
        let z = b;
        for (let i = 0; i < dim; i++) z += xr[i] * w[i];
        const p = sigmoid(z);
        const diff = p - (ys[r] === cls ? 1.0 : 0.0);
        gradB += diff;
        for (let i = 0; i < dim; i++) gradW[i] += xr[i] * diff;
      }
      for (let i = 0; i < dim; i++) {
        w[i] -= LR * (gradW[i] / n + L2 * w[i]);
      }
      b -= LR * (gradB / n);
    }
    models.push({
      cls: cls,
      w: Array.from(w, v => roundTo(v, 6)),
      b: roundTo(b, 6)
    });
  }
  return models;
}

export function trainAutoencoder(XClean, dim) {
  if (!Array.isArray(XClean) || XClean.length < 15 || !Number.isInteger(dim) || dim <= 0) return null;
  const validRows = XClean.filter(xr => xr && xr.length >= dim);
  const n = validRows.length;
  if (n < 15) return null;

  const mean = new Float64Array(dim);
  for (let r = 0; r < n; r++) {
    const xr = validRows[r];
    for (let i = 0; i < dim; i++) mean[i] += xr[i];
  }
  for (let i = 0; i < dim; i++) mean[i] /= n;

  const std = new Float64Array(dim);
  for (let r = 0; r < n; r++) {
    const xr = validRows[r];
    for (let i = 0; i < dim; i++) {
      const d = xr[i] - mean[i];
      std[i] += d * d;
    }
  }
  for (let i = 0; i < dim; i++) {
    const s = Math.sqrt(std[i] / n);
    std[i] = s < 0.1 ? 0.1 : s;
  }

  const Xn = validRows.map(xr => {
    const row = new Float64Array(dim);
    for (let i = 0; i < dim; i++) row[i] = (xr[i] - mean[i]) / std[i];
    return row;
  });

  const hid = Math.max(3, Math.min(8, Math.floor(dim / 2)));
  const randn = makeNormalSampler(42);
  const w1 = new Float64Array(dim * hid);
  const b1 = new Float64Array(hid);
  const w2 = new Float64Array(hid * dim);
  const b2 = new Float64Array(dim);
  for (let k = 0; k < w1.length; k++) w1[k] = randn(0.2);
  for (let k = 0; k < w2.length; k++) w2[k] = randn(0.2);

  const params = [w1, b1, w2, b2];
  const mS = params.map(p => new Float64Array(p.length));
  const vS = params.map(p => new Float64Array(p.length));
  const gS = params.map(p => new Float64Array(p.length));
  const b1A = 0.9;
  const b2A = 0.999;
  const eps = 1e-8;
  const h = new Float64Array(hid);
  const dOut = new Float64Array(dim);
  const scale = 2.0 / (n * dim);

  let b1Pow = 1.0;
  let b2Pow = 1.0;
  for (let step = 1; step <= AE_ITERS; step++) {
    for (let k = 0; k < gS.length; k++) gS[k].fill(0);
    const [gw1, gb1, gw2, gb2] = gS;

    for (let r = 0; r < n; r++) {
      const xr = Xn[r];
      for (let j = 0; j < hid; j++) {
        let s = b1[j];
        for (let i = 0; i < dim; i++) s += xr[i] * w1[i * hid + j];
        h[j] = Math.tanh(s);
      }
      for (let i = 0; i < dim; i++) {
        let s = b2[i];
        for (let j = 0; j < hid; j++) s += h[j] * w2[j * dim + i];
        const diff = (s - xr[i]) * scale;
        dOut[i] = diff;
        gb2[i] += diff;
      }
      for (let j = 0; j < hid; j++) {
        const hj = h[j];
        let dh = 0.0;
        const base = j * dim;
        for (let i = 0; i < dim; i++) {
          gw2[base + i] += hj * dOut[i];
          dh += dOut[i] * w2[base + i];
        }
        dh *= (1.0 - hj * hj);
        gb1[j] += dh;
        for (let i = 0; i < dim; i++) gw1[i * hid + j] += xr[i] * dh;
      }
    }
    for (let k = 0; k < gw1.length; k++) gw1[k] += L2 * w1[k];
    for (let k = 0; k < gw2.length; k++) gw2[k] += L2 * w2[k];

    b1Pow *= b1A;
    b2Pow *= b2A;
    const inv1 = 1.0 / (1.0 - b1Pow);
    const inv2 = 1.0 / (1.0 - b2Pow);
    for (let idx = 0; idx < params.length; idx++) {
      const p = params[idx];
      const g = gS[idx];
      const ms = mS[idx];
      const vs = vS[idx];
      for (let k = 0; k < p.length; k++) {
        ms[k] = b1A * ms[k] + (1.0 - b1A) * g[k];
        vs[k] = b2A * vs[k] + (1.0 - b2A) * (g[k] * g[k]);
        p[k] -= AE_LR * (ms[k] * inv1) / (Math.sqrt(vs[k] * inv2) + eps);
      }
    }
  }

  const mses = new Float64Array(n);
  let sumMse = 0.0;
  for (let r = 0; r < n; r++) {
    const xr = Xn[r];
    for (let j = 0; j < hid; j++) {
      let s = b1[j];
      for (let i = 0; i < dim; i++) s += xr[i] * w1[i * hid + j];
      h[j] = Math.tanh(s);
    }
    let sq = 0.0;
    for (let i = 0; i < dim; i++) {
      let s = b2[i];
      for (let j = 0; j < hid; j++) s += h[j] * w2[j * dim + i];
      const d = s - xr[i];
      sq += d * d;
    }
    const mse = sq / dim;
    mses[r] = mse;
    sumMse += mse;
  }

  const meanMse = sumMse / n;
  let varMse = 0.0;
  for (let r = 0; r < n; r++) {
    const d = mses[r] - meanMse;
    varMse += d * d;
  }
  const stdMse = Math.sqrt(varMse / n);
  const sorted = Array.from(mses).sort((a, b) => a - b);
  const pos = 0.99 * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const p99 = sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  const thr = Math.max(1.5, meanMse + 3.5 * stdMse, p99 * 1.35);

  const w1Out = [];
  for (let i = 0; i < dim; i++) {
    const row = [];
    for (let j = 0; j < hid; j++) row.push(roundTo(w1[i * hid + j], 5));
    w1Out.push(row);
  }
  const w2Out = [];
  for (let j = 0; j < hid; j++) {
    const row = [];
    for (let i = 0; i < dim; i++) row.push(roundTo(w2[j * dim + i], 5));
    w2Out.push(row);
  }

  return {
    dim: dim,
    hidden: hid,
    mean: Array.from(mean, v => roundTo(v, 5)),
    std: Array.from(std, v => roundTo(v, 5)),
    w1: w1Out,
    b1: Array.from(b1, v => roundTo(v, 5)),
    w2: w2Out,
    b2: Array.from(b2, v => roundTo(v, 5)),
    threshold: roundTo(thr, 4),
    n_clean: n
  };
}

export function trainClassifierLocal(rows, mode = 'both') {
  if (!Array.isArray(rows) || rows.length < 10) return null;
  const X = [];
  const ys = [];
  let dim = null;
  for (const row of rows.slice(-MAX_ROWS)) {
    if (!row || !Array.isArray(row.x) || row.x.length === 0) continue;
    if (!row.x.every(v => typeof v === 'number' && Number.isFinite(v))) continue;
    if (typeof row.y !== 'string' || !row.y) continue;
    if (dim === null) dim = row.x.length;
    if (row.x.length !== dim) continue;
    X.push(row.x);
    ys.push(row.y);
  }
  if (X.length < 10 || dim === null) return null;
  const classes = Array.from(new Set(ys)).sort();
  const normMode = String(mode || 'both').toLowerCase();
  const models = (normMode !== 'ae' && classes.length >= 2) ? trainLogreg(X, ys, classes, dim) : [];
  const cleanRows = X.filter((_, idx) => ys[idx] === 'clean');
  const XClean = cleanRows.length >= 15 ? cleanRows : X;
  const ae = trainAutoencoder(XClean, dim);
  return { classes: classes, models: models, ae: ae, n: X.length, dim: dim };
}
