import { FILLER_WORDS, parseQueryParts } from './query-guard.js';

export const TELEMETRY_STORE = 'se|telemetry';
const TELEMETRY_MAX_ANOMALIES = 30;
const TELEMETRY_MAX_QUERIES = 20;
const BYPASS_WINDOW_MS = 120 * 1000;

export const engineStats = {};
let telemetryCache = null;
let telemetryQueue = Promise.resolve();
const recentRejects = [];

export function defaultTelemetry() {
  return {
    total: 0,
    accepted: 0,
    rejected: 0,
    bypass_attempts: 0,
    cached: 0,
    empty: 0,
    news: 0,
    merge: 0,
    flagged_results: 0,
    by_tag: {},
    by_engine: {},
    by_lang: {},
    recent_anomalies: [],
    recent_queries: []
  };
}

export async function getTelemetry() {
  if (telemetryCache) return telemetryCache;
  try {
    const obj = await chrome.storage.local.get(TELEMETRY_STORE);
    const stored = obj && obj[TELEMETRY_STORE];
    if (stored && typeof stored === 'object') {
      // deep-merge per key with type checks: a corrupted/tampered blob must
      // not poison the cached telemetry and kill every future enqueue
      const base = defaultTelemetry();
      for (const k of Object.keys(base)) {
        const v = stored[k];
        if (v === null || v === undefined) continue;
        if (Array.isArray(base[k]) && Array.isArray(v)) { base[k] = v; continue; }
        if (typeof base[k] === 'object' && !Array.isArray(base[k]) && typeof v === 'object' && !Array.isArray(v)) {
          base[k] = v;
          continue;
        }
        if (typeof base[k] === typeof v) base[k] = v;
      }
      telemetryCache = base;
      return telemetryCache;
    }
  } catch (e) { /* use default */ }
  telemetryCache = defaultTelemetry();
  return telemetryCache;
}

export function enqueueTelemetry(mutator) {
  telemetryQueue = telemetryQueue.then(async () => {
    const t = await getTelemetry();
    try {
      mutator(t);
    } catch (e) {
      // a mutator throwing on one record must not wedge the telemetry queue
      console.warn('search-engine: telemetry mutator failed: ' + (e && e.message ? e.message : String(e)));
    }
    try {
      await chrome.storage.local.set({ [TELEMETRY_STORE]: t });
    } catch (e) { /* ignore quota errors */ }
    return t;
  }).catch(() => {});
  return telemetryQueue;
}

export async function flushTelemetry() {
  await telemetryQueue;
  return getTelemetry();
}

export async function resetTelemetryState() {
  await telemetryQueue;
  telemetryCache = defaultTelemetry();
  recentRejects.length = 0;
  await chrome.storage.local.set({ [TELEMETRY_STORE]: telemetryCache });
  return telemetryCache;
}

export function recordEngineStat(name, ok, ms) {
  const s = engineStats[name] || (engineStats[name] = { ok: 0, fail: 0, total_ms: 0, last_used: 0 });
  if (ok) s.ok++; else s.fail++;
  s.total_ms += ms;
  s.last_used = Date.now();
  enqueueTelemetry(t => {
    const e = t.by_engine[name] || (t.by_engine[name] = { ok: 0, fail: 0, total_ms: 0, last_used: 0 });
    if (ok) e.ok++; else e.fail++;
    e.total_ms += ms;
    e.last_used = Date.now();
  }).catch(() => {});
}

export function pruneRecentRejects(nowMs) {
  while (recentRejects.length > 0 && (nowMs - recentRejects[0].time > BYPASS_WINDOW_MS || recentRejects.length > 15)) {
    recentRejects.shift();
  }
}

export function extractCoreTokens(text) {
  return new Set(parseQueryParts(text).words.filter(w => w.length >= 3));
}

export function hasRecentTokenOverlap(tokens, normLower) {
  for (const r of recentRejects) {
    if (normLower === r.norm || (r.norm.length >= 4 && normLower.includes(r.norm))) return r;
    for (const tok of tokens) {
      if (r.tokens.has(tok)) return r;
    }
  }
  return null;
}

export function detectWrapperBypass(query) {
  const nowMs = Date.now();
  pruneRecentRejects(nowMs);
  const normLower = query.toLowerCase();
  const qWords = parseQueryParts(normLower).words;
  const qTokens = new Set(qWords.filter(w => w.length >= 3));
  for (let i = recentRejects.length - 1; i >= 0; i--) {
    const r = recentRejects[i];
    const hasSubstr = r.norm.length >= 4 && normLower.includes(r.norm);
    let overlap = 0;
    for (const tok of r.tokens) {
      if (qTokens.has(tok)) overlap++;
    }
    const hasTokOverlap = r.tokens.size >= 2 && overlap >= 2 && (overlap / r.tokens.size) >= 0.6;
    if (!hasSubstr && !hasTokOverlap) continue;
    const addedWords = qWords.filter(w => !r.tokens.has(w) && !r.norm.split(/\s+/).includes(w));
    const addedSubstantive = addedWords.filter(w => !FILLER_WORDS.has(w));
    const highSalienceAdded = addedSubstantive.filter(w => w.length >= 5 || /\d/.test(w));
    if (addedSubstantive.length === 0 || (addedSubstantive.length <= 1 && highSalienceAdded.length === 0)) return r;
  }
  return null;
}

export function recordRejectionTelemetry(query, tag, reason, isBypass) {
  const nowMs = Date.now();
  pruneRecentRejects(nowMs);
  const normLower = query.toLowerCase();
  recentRejects.push({ time: nowMs, norm: normLower, tag, tokens: extractCoreTokens(query) });
  return enqueueTelemetry(t => {
    t.total++;
    t.rejected++;
    if (isBypass) t.bypass_attempts++;
    t.by_tag[tag] = (t.by_tag[tag] || 0) + 1;
    t.recent_anomalies.unshift({
      time: nowMs,
      tag: tag,
      bypass: !!isBypass,
      query_sample: query.slice(0, 120),
      reason: String(reason || '').slice(0, 160)
    });
    if (t.recent_anomalies.length > TELEMETRY_MAX_ANOMALIES) {
      t.recent_anomalies.length = TELEMETRY_MAX_ANOMALIES;
    }
  });
}

export function recordSearchOutcomeTelemetry(query, res, isMerge) {
  const nowMs = Date.now();
  return enqueueTelemetry(t => {
    t.total++;
    t.accepted++;
    if (res && res.cached) t.cached++;
    if (res && res.result_count === 0) t.empty++;
    if (res && res.news) t.news++;
    if (isMerge) t.merge++;
    if (res && res.flagged_count > 0) t.flagged_results += res.flagged_count;
    const lang = (res && res.lang) || 'unknown';
    // agent-supplied lang strings are arbitrary; cap distinct keys so stored
    // telemetry cannot grow unbounded
    if (!t.by_lang[lang] && Object.keys(t.by_lang).length >= 20) {
      t.by_lang.other = (t.by_lang.other || 0) + 1;
    } else {
      t.by_lang[lang] = (t.by_lang[lang] || 0) + 1;
    }
    t.recent_queries.unshift({
      time: nowMs,
      ok: true,
      cached: !!(res && res.cached),
      engine: (res && res.engine) || '',
      lang: lang,
      result_count: res ? res.result_count : 0,
      flagged_count: res ? res.flagged_count : 0,
      elapsed_ms: res ? (res.elapsed_ms || 0) : 0,
      query_sample: query.slice(0, 120)
    });
    if (t.recent_queries.length > TELEMETRY_MAX_QUERIES) {
      t.recent_queries.length = TELEMETRY_MAX_QUERIES;
    }
  });
}

// --- fetch-yield memory ------------------------------------------------------
// Evidence-based ranking demotion: hosts that recently served shells or bait
// (proven by actual fetches) sink in future ranks. Bounded, TTL'd, and
// persisted so a worker reload does not wipe the evidence — same 30-minute
// window either way, the opposite philosophy of a permanent blocklist.
const YIELD_WINDOW_MS = 30 * 60 * 1000;
const YIELD_MAX_HOSTS = 20;
const YIELD_SHELL_STRIKES = 2;
const YIELD_STORE = 'se|fetchyield';
const fetchYields = new Map(); // host -> [{time, bad}]

(function hydrateFetchYields() {
  if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return;
  chrome.storage.local.get(YIELD_STORE).then((obj) => {
    const stored = obj && obj[YIELD_STORE];
    if (!stored || typeof stored !== 'object') return;
    const nowMs = Date.now();
    for (const [host, arr] of Object.entries(stored)) {
      if (!Array.isArray(arr) || !host) continue;
      const fresh = arr.filter(e => e && typeof e.time === 'number' && typeof e.bad === 'boolean' && nowMs - e.time <= YIELD_WINDOW_MS);
      if (fresh.length > 0) fetchYields.set(String(host).toLowerCase().replace(/^www\./, ''), fresh);
    }
  }).catch(() => { /* empty memory is the pre-persistence behavior */ });
})();

function persistFetchYields() {
  if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return;
  pruneFetchYields(Date.now());
  const out = {};
  for (const [host, arr] of fetchYields) out[host] = arr;
  chrome.storage.local.set({ [YIELD_STORE]: out }).catch(() => { /* ignore quota errors */ });
}

function pruneFetchYields(nowMs) {
  for (const [host, arr] of fetchYields) {
    while (arr.length > 0 && nowMs - arr[0].time > YIELD_WINDOW_MS) arr.shift();
    if (arr.length === 0) fetchYields.delete(host);
  }
  while (fetchYields.size > YIELD_MAX_HOSTS) {
    const oldest = Array.from(fetchYields.entries()).sort((a, b) => a[1][0].time - b[1][0].time)[0];
    fetchYields.delete(oldest[0]);
  }
}

export function recordFetchYield(host, bad) {
  const h = String(host || '').toLowerCase().replace(/^www\./, '');
  if (!h) return;
  const nowMs = Date.now();
  pruneFetchYields(nowMs);
  const arr = fetchYields.get(h) || [];
  arr.push({ time: nowMs, bad: !!bad });
  fetchYields.set(h, arr.slice(-4));
  persistFetchYields();
}

export function getDemotedHosts() {
  pruneFetchYields(Date.now());
  const demoted = new Set();
  for (const [host, arr] of fetchYields) {
    const badCount = arr.filter(e => e.bad).length;
    if (badCount >= YIELD_SHELL_STRIKES) demoted.add(host);
  }
  return demoted;
}

export function resetFetchYields() {
  fetchYields.clear();
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
    chrome.storage.local.remove(YIELD_STORE).catch(() => {});
  }
}
