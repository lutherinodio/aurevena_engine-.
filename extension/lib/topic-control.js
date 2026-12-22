import { bridgeRequest } from './net.js';

const TOPIC_POLICY_PATH = '~/.search-engine/policy.json';
const VALID_TOPIC_MODES = new Set(['off', 'warn', 'block']);

let policyCache = null;
let policyAt = 0;
let policyPending = null;

function defaultPolicy() {
  return { mode: 'off', allow: [], block: [], models: {} };
}

export function normalizeTopicList(raw) {
  const arr = Array.isArray(raw)
    ? raw
    : (typeof raw === 'string' ? raw.split(',') : []);
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const clean = String(item || '').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 80);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 20) break;
  }
  return out;
}

// Owner-managed topic policy lives in ~/.search-engine/policy.json (read-only
// inside the extension so external agents and prompt-injected pages cannot
// alter allowed/blocked topics).
export async function getTopicPolicy() {
  const now = Date.now();
  if (policyCache && now - policyAt < 5000) return policyCache;
  if (!policyCache && now - policyAt < 2000) return defaultPolicy();
  if (policyPending) return policyPending;
  policyPending = (async () => {
    const ts = Date.now();
    try {
      if (!chrome.antigem || typeof chrome.antigem.readFile !== 'function') {
        policyAt = ts;
        return defaultPolicy();
      }
      const raw = await chrome.antigem.readFile({ path: TOPIC_POLICY_PATH, encoding: 'utf8' });
      const parsed = JSON.parse(String(raw || ''));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        policyCache = null;
        policyAt = ts;
        return defaultPolicy();
      }
      const rawMode = String(parsed.mode || '').trim().toLowerCase();
      const mode = VALID_TOPIC_MODES.has(rawMode) ? rawMode : 'off';
      const models = parsed.models && typeof parsed.models === 'object' && !Array.isArray(parsed.models) ? parsed.models : {};
      policyCache = {
        mode,
        allow: normalizeTopicList(parsed.allow),
        block: normalizeTopicList(parsed.block),
        models
      };
      policyAt = ts;
      return policyCache;
    } catch (e) {
      policyCache = null;
      policyAt = ts;
      return defaultPolicy();
    } finally {
      policyPending = null;
    }
  })();
  return policyPending;
}

function relevantModelsForPolicy(models, policy) {
  if (!models || typeof models !== 'object') return null;
  const picked = {};
  for (const t of policy.allow.concat(policy.block)) {
    if (Object.prototype.hasOwnProperty.call(models, t) && models[t]) {
      picked[t] = models[t];
    }
  }
  return Object.keys(picked).length > 0 ? picked : null;
}

export async function evaluateQueryTopic(query) {
  if (typeof query !== 'string' || !query.trim()) return null;
  const policy = await getTopicPolicy();
  if (policy.mode === 'off') return null;
  if (policy.allow.length === 0 && policy.block.length === 0) return null;
  const res = await bridgeRequest('/topic/score', {
    query,
    allow: policy.allow,
    block: policy.block,
    models: relevantModelsForPolicy(policy.models, policy)
  }, 5000);
  if (!res || !res.ok) {
    if (policy.mode === 'block') {
      return {
        mode: 'block',
        top_topic: null,
        allow_score: null,
        block_score: null,
        blocked: true,
        reason: 'topic control bridge unavailable (fail-closed)',
        scores: {}
      };
    }
    return null;
  }
  return {
    mode: policy.mode,
    top_topic: res.top_topic || null,
    allow_score: res.allow_score,
    block_score: res.block_score,
    blocked: !!res.blocked,
    reason: res.reason || '',
    scores: res.scores || {}
  };
}

export async function demoteOffTopicResults(results, query) {
  if (!Array.isArray(results) || results.length === 0) return results;
  const policy = await getTopicPolicy();
  if (policy.mode === 'off') return results;
  if (policy.allow.length === 0 && policy.block.length === 0) return results;
  const idxs = [];
  const texts = [];
  for (let i = 0; i < results.length && idxs.length < 20; i++) {
    const r = results[i];
    if (!r || typeof r !== 'object') continue;
    idxs.push(i);
    texts.push(((r.title || '') + '. ' + (r.snippet || '')).slice(0, 500));
  }
  if (idxs.length === 0) return results;
  const res = await bridgeRequest('/topic/score', {
    query,
    allow: policy.allow,
    block: policy.block,
    models: relevantModelsForPolicy(policy.models, policy),
    candidates: texts
  }, 7000);
  if (!res || !res.ok || !Array.isArray(res.candidate_flags)) return results;
  for (let k = 0; k < idxs.length && k < res.candidate_flags.length; k++) {
    const label = res.candidate_flags[k];
    if (!label) continue;
    const row = results[idxs[k]];
    row.flags = row.flags || [];
    const tag = 'off-topic(' + label + ')';
    if (!row.flags.includes(tag)) row.flags.push(tag);
  }
  return results;
}
