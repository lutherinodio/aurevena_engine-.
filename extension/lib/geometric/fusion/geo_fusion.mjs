// Weighted geometric-mean hybrid scoring and IDF-weighted constraint matching.

const STOP = new Set([
  'the', 'and', 'for', 'with', 'via', 'are', 'you', 'can', 'into', 'from',
  'this', 'that', 'your', 'more', 'now', 'how', 'what', 'why', 'when'
]);

function clamp01(x) {
  return Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0;
}

function tokenize(text) {
  const m = String(text || '').toLowerCase().match(/[a-z0-9_]{2,}|[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || [];
  return m.filter(t => t.length >= 2 && !STOP.has(t));
}

export function idfLexicalCoverages(query, docTexts) {
  const qToks = Array.from(new Set(tokenize(query)));
  if (qToks.length === 0 || !Array.isArray(docTexts) || docTexts.length === 0) {
    return new Array(Array.isArray(docTexts) ? docTexts.length : 0).fill(0);
  }
  const n = docTexts.length;
  const sets = docTexts.map(t => new Set(tokenize(t)));
  const weights = qToks.map(qt => {
    let df = 0;
    for (const ds of sets) if (ds.has(qt)) df++;
    return Math.max(0.35, Math.log((n + 1.5) / (df + 0.5)) + 0.35);
  });
  const totalW = weights.reduce((a, b) => a + b, 0) || 1;
  return sets.map(ds => {
    let hitW = 0;
    for (let i = 0; i < qToks.length; i++) if (ds.has(qToks[i])) hitW += weights[i];
    return hitW / totalW;
  });
}

export function geometricHybridScore({
  semScore = 0,
  lexScore = 0,
  domainScore = 1.0,
  hierarchyScore = null,
  authorityScore = 0.5,
  weights = { sem: 0.50, lex: 0.22, dom: 0.14, hier: 0.08, auth: 0.06 },
  highSemGate = 0.42
} = {}) {
  const sem = clamp01(semScore);
  const lex = clamp01(lexScore);
  const dom = clamp01(domainScore);
  const auth = clamp01(authorityScore);

  if (sem <= 0.12 && lex <= 0.10) return 0;

  const lexFloor = sem >= highSemGate ? 0.22 : 0.03;
  const sSem = Math.max(0.015, sem);
  const sLex = Math.max(lexFloor, lex);
  const sDom = Math.max(0.02, dom);
  const sAuth = Math.max(0.12, auth);

  let wSem = weights.sem ?? 0.50;
  let wLex = weights.lex ?? 0.22;
  let wDom = weights.dom ?? 0.14;
  let wHier = hierarchyScore == null ? 0 : (weights.hier ?? 0.08);
  let wAuth = weights.auth ?? 0.06;
  const wTotal = wSem + wLex + wDom + wHier + wAuth;
  if (wTotal <= 0) return 0;

  wSem /= wTotal;
  wLex /= wTotal;
  wDom /= wTotal;
  wHier /= wTotal;
  wAuth /= wTotal;

  let logScore = wSem * Math.log(sSem) + wLex * Math.log(sLex) + wDom * Math.log(sDom) + wAuth * Math.log(sAuth);
  if (hierarchyScore != null) {
    logScore += wHier * Math.log(Math.max(0.05, clamp01(hierarchyScore)));
  }
  let out = Math.exp(logScore);
  if (lex >= 0.7 && sem < 0.18) out *= 0.45;
  return out;
}
