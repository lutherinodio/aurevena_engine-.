import {
  bridgeRequest,
  hostOf,
  normalizeUrl
} from './net.js';
import {
  FILLER_WORDS,
  buildWeightedQueryTokens,
  stripSearchOperators,
  tokenMatchesText
} from './query-guard.js';
import { geometricHybridScore, idfLexicalCoverages } from './geometric/fusion/geo_fusion.mjs';
import { applyIsotropy, dot as geoDot, fitIsotropyStats } from './geometric/isotropy/isotropy.mjs';

const PAGES_STORE = 'pages|idx';
const PAGES_VEC_STORE = 'pages|vecs';
const PAGES_MAX = 60;
const PAGES_EXCERPT_CHARS = 1500;
const PAGES_BODY_PREFIX = 'pages|body|';
const CORPUS_VEC_MIN_SIM = 0.36;

export const SERP_URL_RE = /^https?:\/\/(?:(?:www\.|news\.)?google\.com\/search\b|(?:lite\.)?duckduckgo\.com\/(?:\?|lite\b)|(?:www\.)?bing\.com\/search\b|search\.brave\.com\/search\b)/i;

const LOCAL_NOISE_PARAMS = ['render', 'cb', 'cachebust', 'useskin', 'mobileaction'];

const LOCAL_STOP_WORDS = new Set([
  'with', 'from', 'that', 'this', 'have', 'were', 'will', 'been', 'what', 'when',
  'where', 'which', 'while', 'does', 'done', 'into', 'over', 'also', 'only', 'just',
  'some', 'such', 'more', 'most', 'very', 'much', 'many', 'even', 'both', 'each',
  'here', 'there', 'their', 'your', 'they', 'them', 'than', 'then', 'about', 'after',
  'before', 'under', 'between', 'through', 'against', 'page', 'wiki', 'site',
  'notes', 'info', 'overview', 'example', 'examples'
]);

export function shortHash(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

function pageBodyKey(url) {
  return PAGES_BODY_PREFIX + shortHash(normalizeUrl(url));
}

let corpusWriteQueue = Promise.resolve();

function queueCorpusWrite(fn) {
  const next = corpusWriteQueue.then(fn);
  corpusWriteQueue = next.catch(() => {});
  return next;
}

export function pagePassages(title, fullText) {
  const t = String(title || '').trim();
  const body = String(fullText || '').trim();
  if (!body) return [];
  const head = (t ? t + '. ' : '') + body.slice(0, 550);
  if (body.length <= 1200) return [head];
  const midStart = Math.max(550, Math.floor(body.length * 0.45));
  const tailStart = Math.max(midStart + 500, body.length - 600);
  const passages = [head, (t ? t + '. ' : '') + body.slice(midStart, midStart + 550)];
  if (tailStart >= midStart + 450 && tailStart < body.length - 120) {
    passages.push((t ? t + '. ' : '') + body.slice(tailStart, tailStart + 550));
  }
  return passages;
}

function cosineDot(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return 0;
  let s = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    s += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 1e-12 ? s / denom : 0;
}

export function canonicalLocalKey(rawUrl) {
  const norm = normalizeUrl(rawUrl);
  try {
    const u = new URL(norm);
    for (const p of LOCAL_NOISE_PARAMS) u.searchParams.delete(p);
    if (u.pathname.length > 1 && u.pathname.endsWith('/')) u.pathname = u.pathname.slice(0, -1);
    return u.href;
  } catch (e) { return norm; }
}

export function formatLocalSnippet(excerpt) {
  const cleaned = String(excerpt || '')
    .replace(/!\[([^\]]*)\]\([^)]*(?:\)|$)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*(?:\)|$)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_`]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= 180) return cleaned;
  return cleaned.slice(0, 177).replace(/\s+\S*$/, '') + '…';
}

export async function indexPage(doc) {
  if (!doc || !doc.url || typeof doc.fullText !== 'string' || doc.fullText.length < 400) return;
  if (SERP_URL_RE.test(doc.url)) return;
  if (doc.verdict && (doc.verdict.bait_switch || doc.verdict.shell || doc.verdict.dropper)) return;
  const url = normalizeUrl(doc.url);
  if (!/^https?:/i.test(url)) return;
  const title = String(doc.title || url).slice(0, 200);
  let vecs = null;
  const passages = pagePassages(title, doc.fullText);
  if (passages.length > 0) {
    try {
      const emb = await bridgeRequest('/embed', { texts: passages, kind: 'document' }, 8000);
      if (emb && emb.ok && Array.isArray(emb.vectors) && emb.vectors.length > 0) {
        vecs = emb.vectors;
      }
    } catch (e) { /* embeddings optional when bridge down */ }
  }
  // Serialize read-modify-write on pages|idx & pages|vecs so concurrent batch
  // read({ urls: [...] }) calls never overwrite each other's indexed entries.
  return queueCorpusWrite(async () => {
    const meta = {
      u: url,
      title: title,
      host: hostOf(url),
      chars: doc.fullText.length,
      date: Date.now(),
      excerpt: doc.fullText.slice(0, PAGES_EXCERPT_CHARS)
    };
    const obj = await chrome.storage.local.get([PAGES_STORE, PAGES_VEC_STORE]);
    const idx = obj && obj[PAGES_STORE] && Array.isArray(obj[PAGES_STORE].list) ? obj[PAGES_STORE].list : [];
    const vecMap = obj && obj[PAGES_VEC_STORE] && typeof obj[PAGES_VEC_STORE] === 'object' ? obj[PAGES_VEC_STORE] : {};
    const existing = idx.findIndex(e => e && e.u === url);
    if (existing >= 0) {
      meta.date = idx[existing].date || meta.date;
      idx.splice(existing, 1);
    }
    idx.unshift(meta);
    const dead = [];
    while (idx.length > PAGES_MAX) {
      const evicted = idx.pop();
      if (evicted && evicted.u) {
        dead.push(pageBodyKey(evicted.u));
        delete vecMap[evicted.u];
      }
    }
    if (vecs) vecMap[url] = vecs;
    const payload = {
      [PAGES_STORE]: { list: idx },
      [PAGES_VEC_STORE]: vecMap,
      [pageBodyKey(url)]: { m: meta, b: doc.fullText.slice(0, 60000) }
    };
    await chrome.storage.local.set(payload);
    if (dead.length > 0) await chrome.storage.local.remove(dead);
  });
}

export async function listLocalCorpus() {
  const obj = await chrome.storage.local.get([PAGES_STORE, PAGES_VEC_STORE]);
  const idx = obj && obj[PAGES_STORE] && Array.isArray(obj[PAGES_STORE].list) ? obj[PAGES_STORE].list : [];
  const vecMap = obj && obj[PAGES_VEC_STORE] && typeof obj[PAGES_VEC_STORE] === 'object' ? obj[PAGES_VEC_STORE] : {};
  const entries = idx.filter(m => m && m.u).map(m => ({
    url: m.u,
    title: m.title || '',
    host: m.host || hostOf(m.u),
    chars: Number(m.chars) || 0,
    date: m.date || null,
    has_vectors: Array.isArray(vecMap[m.u]) && vecMap[m.u].length > 0
  }));
  return { count: entries.length, max: PAGES_MAX, entries };
}

export async function forgetLocalCorpusUrl(rawUrl) {
  const target = normalizeUrl(String(rawUrl || '').trim());
  const canonTarget = canonicalLocalKey(target);
  if (!/^https?:/i.test(target)) {
    throw new Error('invalid argument: url must be a valid http(s) URL');
  }
  return queueCorpusWrite(async () => {
    const obj = await chrome.storage.local.get([PAGES_STORE, PAGES_VEC_STORE]);
    const idx = obj && obj[PAGES_STORE] && Array.isArray(obj[PAGES_STORE].list) ? obj[PAGES_STORE].list : [];
    const vecMap = obj && obj[PAGES_VEC_STORE] && typeof obj[PAGES_VEC_STORE] === 'object' ? obj[PAGES_VEC_STORE] : {};
    const kept = [];
    const deadKeys = [];
    let removed = 0;
    for (const m of idx) {
      if (!m || !m.u) continue;
      const mu = normalizeUrl(m.u);
      if (mu === target || canonicalLocalKey(mu) === canonTarget) {
        removed++;
        deadKeys.push(pageBodyKey(m.u));
        delete vecMap[m.u];
      } else {
        kept.push(m);
      }
    }
    let vecsPruned = 0;
    for (const vk of Object.keys(vecMap)) {
      const nvk = normalizeUrl(vk);
      if (nvk === target || canonicalLocalKey(nvk) === canonTarget) {
        delete vecMap[vk];
        vecsPruned++;
      }
    }
    if (removed > 0 || vecsPruned > 0) {
      await chrome.storage.local.set({ [PAGES_STORE]: { list: kept }, [PAGES_VEC_STORE]: vecMap });
      if (deadKeys.length > 0) await chrome.storage.local.remove(deadKeys);
    }
    return { ok: true, canonical_url: canonTarget, removed, vecs_pruned: vecsPruned, remaining: kept.length };
  });
}

export async function clearLocalCorpus() {
  return queueCorpusWrite(async () => {
    const obj = await chrome.storage.local.get(PAGES_STORE);
    const idx = obj && obj[PAGES_STORE] && Array.isArray(obj[PAGES_STORE].list) ? obj[PAGES_STORE].list : [];
    const keySet = new Set([PAGES_STORE, PAGES_VEC_STORE]);
    for (const m of idx) {
      if (m && m.u) keySet.add(pageBodyKey(m.u));
    }
    const all = await chrome.storage.local.get(null);
    if (all && typeof all === 'object') {
      for (const k of Object.keys(all)) {
        if (k.startsWith(PAGES_BODY_PREFIX)) keySet.add(k);
      }
    }
    await chrome.storage.local.remove(Array.from(keySet));
    return { ok: true, cleared: idx.length };
  });
}

async function backfillCorpusVectors(idx, vecMap, expectedDim) {
  const missing = idx.filter(m => {
    if (!m || !m.u) return false;
    const vecs = vecMap[m.u];
    if (!Array.isArray(vecs) || vecs.length === 0) return true;
    return expectedDim > 0 && (!Array.isArray(vecs[0]) || vecs[0].length !== expectedDim);
  }).slice(0, 6);
  if (missing.length === 0) return vecMap;
  const bodyKeys = missing.map(m => pageBodyKey(m.u));
  let bodies = {};
  try { bodies = await chrome.storage.local.get(bodyKeys); } catch (e) { bodies = {}; }
  const texts = [];
  const owners = [];
  for (let i = 0; i < missing.length && texts.length < 24; i++) {
    const m = missing[i];
    const bObj = bodies && bodies[bodyKeys[i]];
    const full = (bObj && typeof bObj.b === 'string') ? bObj.b : (m.excerpt || '');
    for (const p of pagePassages(m.title, full)) {
      if (texts.length >= 24) break;
      texts.push(p);
      owners.push(m.u);
    }
  }
  if (texts.length === 0) return vecMap;
  const res = await bridgeRequest('/embed', { texts: texts, kind: 'document' }, 8000);
  if (res && res.ok && Array.isArray(res.vectors) && res.vectors.length === texts.length) {
    const updated = Object.create(null);
    for (let i = 0; i < owners.length; i++) {
      const u = owners[i];
      if (!updated[u]) updated[u] = [];
      updated[u].push(res.vectors[i]);
    }
    for (const u of Object.keys(updated)) vecMap[u] = updated[u];
    queueCorpusWrite(async () => {
      try {
        const cur = await chrome.storage.local.get(PAGES_VEC_STORE);
        const curVecs = (cur && cur[PAGES_VEC_STORE] && typeof cur[PAGES_VEC_STORE] === 'object') ? cur[PAGES_VEC_STORE] : {};
        Object.assign(curVecs, updated);
        await chrome.storage.local.set({ [PAGES_VEC_STORE]: curVecs });
      } catch (e) { /* ignore */ }
    }).catch(() => {});
  }
  return vecMap;
}

export async function findLocalPages(query, siteFilter) {
  const cleanQ = stripSearchOperators(query) || query;
  const { weighted } = buildWeightedQueryTokens(cleanQ);
  const substToks = weighted.filter(t => t.low && !FILLER_WORDS.has(t.low) && !LOCAL_STOP_WORDS.has(t.low)
    && (t.low.length >= 3 || /\d/.test(t.low) || /[\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/.test(t.low)));
  const totalTokWeight = substToks.reduce((s, t) => s + t.w, 0);
  const anchorToks = substToks.filter(t => t.low.length >= 5 || t.w >= 1.2);

  const obj = await chrome.storage.local.get([PAGES_STORE, PAGES_VEC_STORE]);
  const allIdx = obj && obj[PAGES_STORE] && Array.isArray(obj[PAGES_STORE].list) ? obj[PAGES_STORE].list : [];
  if (allIdx.length === 0) return [];
  const siteClean = siteFilter ? String(siteFilter).toLowerCase().replace(/^www\./, '') : '';
  const idx = siteClean
    ? allIdx.filter(m => {
      if (!m || !m.u) return false;
      const h = String(m.host || hostOf(m.u) || '').toLowerCase().replace(/^www\./, '');
      return h === siteClean || h.endsWith('.' + siteClean);
    })
    : allIdx;
  if (idx.length === 0) return [];

  let vecMap = obj && obj[PAGES_VEC_STORE] && typeof obj[PAGES_VEC_STORE] === 'object' ? obj[PAGES_VEC_STORE] : {};
  let qVec = null;
  if (cleanQ) {
    try {
      const qEmb = await bridgeRequest('/embed', { texts: [cleanQ], kind: 'query' }, 6500);
      if (qEmb && qEmb.ok && Array.isArray(qEmb.vectors) && Array.isArray(qEmb.vectors[0])) {
        qVec = qEmb.vectors[0];
        await backfillCorpusVectors(idx, vecMap, qVec.length);
      }
    } catch (e) { qVec = null; }
  }

  let isoStats = null;
  let qIso = null;
  if (qVec) {
    const poolVecs = [];
    for (const m of idx) {
      const pvs = m && m.u && Array.isArray(vecMap[m.u]) ? vecMap[m.u] : null;
      if (pvs && pvs[0] && pvs[0].length === qVec.length) poolVecs.push(pvs[0]);
    }
    if (poolVecs.length >= 6) {
      isoStats = fitIsotropyStats(poolVecs, { numPcs: 2, minSamplesForPc: 6, queryVec: qVec });
      qIso = applyIsotropy(qVec, isoStats);
    }
  }

  const candidateTexts = idx.map(m => (m ? (String(m.title || '') + ' ' + String(m.excerpt || '').replace(/\[([^\]]*)\]\([^)]+\)/g, '$1')) : ''));
  const idfCovs = idfLexicalCoverages(cleanQ, candidateTexts);

  const scored = [];
  for (let i = 0; i < idx.length; i++) {
    const meta = idx[i];
    if (!meta || !meta.u || SERP_URL_RE.test(meta.u)) continue;
    const plainExcerpt = String(meta.excerpt || '').replace(/\[([^\]]*)\]\([^)]+\)/g, '$1');
    const hay = (String(meta.title || '') + ' ' + plainExcerpt).toLowerCase();
    let hits = 0;
    let hitWeight = 0;
    for (const t of substToks) {
      if (tokenMatchesText(hay, t.low)) {
        hits++;
        hitWeight += t.w;
      }
    }
    const lexCov = totalTokWeight > 0 ? (hitWeight / totalTokWeight) : 0;
    const idfCov = idfCovs[i] || lexCov;
    const anchorOk = anchorToks.length === 0 || anchorToks.some(t => tokenMatchesText(hay, t.low));

    let semSim = 0;
    let isoSim = 0;
    let hasVecs = false;
    if (qVec && Array.isArray(vecMap[meta.u]) && vecMap[meta.u].length > 0) {
      hasVecs = true;
      for (const pv of vecMap[meta.u]) {
        const s = cosineDot(qVec, pv);
        if (s > semSim) semSim = s;
        if (qIso && isoStats) {
          const is = geoDot(qIso, applyIsotropy(pv, isoStats));
          if (is > isoSim) isoSim = is;
        }
      }
    }
    const effSem = (qIso && isoStats) ? Math.min(semSim, isoSim * 0.65 + semSim * 0.35) : semSim;
    const semOk = effSem >= CORPUS_VEC_MIN_SIM;
    // Un-vectorized large cached files (e.g. un-backfilled docs) must satisfy stricter
    // token/IDF coverage when embeddings are active to avoid hijacking unrelated queries.
    const strictUnvec = !hasVecs && qVec !== null;
    const lexOk = substToks.length > 0
      && hits >= Math.min(strictUnvec ? 3 : 2, substToks.length)
      && (strictUnvec ? Math.max(lexCov, idfCov) >= 0.72 : lexCov >= 0.6)
      && anchorOk;
    const lexAllowed = lexOk && (!hasVecs || effSem >= 0.22);
    if (lexAllowed || semOk) {
      const combined = qVec
        ? geometricHybridScore({ semScore: Math.max(0, effSem), lexScore: idfCov, authorityScore: 0.55 })
        : idfCov;
      scored.push({ meta: meta, score: combined });
    }
  }
  scored.sort((a, b) => b.score - a.score || (a.meta.u.length - b.meta.u.length) || b.meta.date - a.meta.date);
  const picked = [];
  const seenKeys = new Set();
  for (const s of scored) {
    const cKey = canonicalLocalKey(s.meta.u);
    if (seenKeys.has(cKey)) continue;
    seenKeys.add(cKey);
    picked.push(s.meta);
    if (picked.length >= 2) break;
  }
  return picked;
}
