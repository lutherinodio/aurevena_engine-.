// Pure-JS signed char/word n-gram + L2-regularized LogisticRegression classifier
// matching geometric/ngram_head/ngram_logreg.py bit-for-bit on hashing & int8 decoding.

export const DEFAULT_DIM = 4096;
const TOKEN_RE = /[a-z0-9_]+|[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g;
const CJK_RE = /^[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+$/;

function fnv1a32(str) {
  let h = 0x811c9dc5;
  for (const ch of str) {
    h = Math.imul(h ^ ch.codePointAt(0), 0x01000193) >>> 0;
  }
  return h;
}

function hashBucketSign(feature, dim) {
  const h = fnv1a32(feature);
  const bucket = h & (dim - 1);
  const s = Math.imul((h ^ (h >>> 16)) >>> 0, 0x85ebca6b) >>> 0;
  const sign = (s & 1) ? 1.0 : -1.0;
  return [bucket, sign];
}

export function extractHashedNgrams(text, dim = DEFAULT_DIM) {
  if (!Number.isInteger(dim) || dim <= 0 || (dim & (dim - 1)) !== 0) {
    throw new Error('dim must be a positive power of 2');
  }
  const s = String(text || '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 4000);
  const vec = new Float32Array(dim);
  if (!s) return vec;

  const tokens = s.match(TOKEN_RE) || [];
  let prevTok = null;
  for (const tok of tokens) {
    if (CJK_RE.test(tok)) {
      const chars = Array.from(tok);
      for (let i = 0; i < chars.length; i++) {
        const [b, sg] = hashBucketSign('c1:' + chars[i], dim);
        vec[b] += sg;
        if (i + 1 < chars.length) {
          const [b2, sg2] = hashBucketSign('c2:' + chars[i] + chars[i + 1], dim);
          vec[b2] += 1.25 * sg2;
        }
      }
    } else {
      const [b, sg] = hashBucketSign('w:' + tok, dim);
      vec[b] += 1.25 * sg;
      if (prevTok !== null) {
        const [wb, wsg] = hashBucketSign('w2:' + prevTok + '_' + tok, dim);
        vec[wb] += 1.35 * wsg;
      }
      const padded = '^' + tok + '$';
      const nMax = Math.min(5, padded.length);
      for (let n = 3; n <= nMax; n++) {
        for (let i = 0; i <= padded.length - n; i++) {
          const [cb, csg] = hashBucketSign('c:' + padded.slice(i, i + n), dim);
          vec[cb] += 0.65 * csg;
        }
      }
    }
    prevTok = tok;
  }

  let sq = 0;
  for (let i = 0; i < dim; i++) sq += vec[i] * vec[i];
  const norm = Math.sqrt(sq);
  if (norm > 1e-8) {
    for (let i = 0; i < dim; i++) vec[i] /= norm;
  }
  return vec;
}

function encodeInt8Base64(int8Arr) {
  let bin = '';
  for (let i = 0; i < int8Arr.length; i++) bin += String.fromCharCode(int8Arr[i] & 0xff);
  return btoa(bin);
}

function decodeHeadWeights(head, dim) {
  if (head.encoding === 'int8_b64') {
    const bin = atob(head.w_b64);
    const len = Math.min(dim, bin.length);
    const w = new Float32Array(dim);
    const scale = Number(head.scale || 1);
    for (let i = 0; i < len; i++) {
      const raw = bin.charCodeAt(i);
      const signed = raw > 127 ? raw - 256 : raw;
      w[i] = signed * scale;
    }
    return w;
  }
  return Float32Array.from(head.w || []);
}

export function trainNgramLogreg(texts, labels, {
  classes = null,
  dim = DEFAULT_DIM,
  iters = 450,
  lr = 1.6,
  l2 = 5e-4,
  quantizeInt8 = true
} = {}) {
  if (!Number.isInteger(dim) || dim <= 0 || (dim & (dim - 1)) !== 0) {
    throw new Error('dim must be a positive power of 2');
  }
  if (!Array.isArray(texts) || !Array.isArray(labels) || texts.length === 0 || texts.length !== labels.length) {
    throw new Error('texts and labels must be non-empty matching arrays');
  }

  const X = texts.map(t => extractHashedNgrams(t, dim));
  const yList = labels.map(l => String(l));
  const clsList = Array.isArray(classes) && classes.length > 0 ? classes : Array.from(new Set(yList)).sort();
  const n = yList.length;
  const heads = {};

  for (const cls of clsList) {
    const y = yList.map(l => (l === cls ? 1.0 : 0.0));
    const posCnt = y.reduce((a, b) => a + b, 0);
    const negCnt = n - posCnt;
    const posW = posCnt > 0 ? Math.min(8.0, Math.max(0.5, negCnt / Math.max(1.0, posCnt))) : 1.0;

    const w = new Float64Array(dim);
    const vw = new Float64Array(dim);
    const gw = new Float64Array(dim);
    let b = 0.0;
    let vb = 0.0;
    const momentum = 0.85;

    for (let it = 0; it < iters; it++) {
      gw.fill(0);
      let gb = 0.0;
      for (let r = 0; r < n; r++) {
        const xr = X[r];
        let z = b;
        for (let j = 0; j < dim; j++) if (xr[j] !== 0) z += xr[j] * w[j];
        if (z > 30) z = 30;
        else if (z < -30) z = -30;
        const p = 1.0 / (1.0 + Math.exp(-z));
        const sw = y[r] > 0.5 ? posW : 1.0;
        const err = (p - y[r]) * sw;
        gb += err;
        for (let j = 0; j < dim; j++) if (xr[j] !== 0) gw[j] += xr[j] * err;
      }
      const meanGb = gb / n;
      vb = momentum * vb + meanGb;
      b -= lr * vb;
      for (let j = 0; j < dim; j++) {
        const grad = gw[j] / n + l2 * w[j];
        vw[j] = momentum * vw[j] + grad;
        w[j] -= lr * vw[j];
      }
    }

    if (quantizeInt8) {
      let maxAbs = 0;
      for (let j = 0; j < dim; j++) {
        const a = Math.abs(w[j]);
        if (a > maxAbs) maxAbs = a;
      }
      const scale = maxAbs > 1e-8 ? maxAbs / 127.0 : 1.0;
      const q = new Int8Array(dim);
      for (let j = 0; j < dim; j++) {
        q[j] = Math.max(-127, Math.min(127, Math.round(w[j] / scale)));
      }
      heads[cls] = {
        encoding: 'int8_b64',
        scale: Number(scale.toFixed(8)),
        b: Number(b.toFixed(6)),
        w_b64: encodeInt8Base64(q)
      };
    } else {
      heads[cls] = {
        encoding: 'float32_list',
        b: Number(b.toFixed(6)),
        w: Array.from(w, v => Number(v.toFixed(6)))
      };
    }
  }

  return { version: 1, dim, heads };
}

export function predictNgramLogreg(model, texts) {
  if (!model || !model.heads || !Number.isInteger(model.dim)) {
    throw new Error('invalid ngram logreg model');
  }
  const dim = model.dim;
  const decoded = {};
  for (const [cls, head] of Object.entries(model.heads)) {
    decoded[cls] = { w: decodeHeadWeights(head, dim), b: Number(head.b || 0) };
  }
  return texts.map(t => {
    const x = extractHashedNgrams(t, dim);
    const row = {};
    for (const [cls, h] of Object.entries(decoded)) {
      let z = h.b;
      const w = h.w;
      for (let j = 0; j < dim; j++) if (x[j] !== 0) z += x[j] * w[j];
      if (z > 30) z = 30;
      else if (z < -30) z = -30;
      row[cls] = Number((1.0 / (1.0 + Math.exp(-z))).toFixed(5));
    }
    return row;
  });
}
