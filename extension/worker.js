import {
  CACHE_PREFIX,
  FETCH_TIMEOUT_MS,
  PAGE_CACHE_MAX_CHARS,
  PAGE_CACHE_PREFIX,
  assertPublicUrl,
  bridgeRequest,
  cacheGet,
  cacheGetMeta,
  cachePeek,
  cachePut,
  engineGap,
  fetchWithTimeout,
  getBridgeWarning,
  hostOf,
  normalizeUrl,
  readCappedResponseBody,
  resolveGoogleNewsArticleUrl,
  serializeByHost,
  sleep
} from './lib/net.js';
import {
  FRESHNESS_VALUES,
  NEWS_QUERY_RE,
  PRODUCT_INTENT_RE,
  detectLang,
  inferFreshness,
  normalizeResultDates
} from './lib/html.js';
import {
  FILLER_WORDS,
  ILLEGAL_HARM_QUERY_RE,
  INVISIBLE_RE,
  assessFetchVerdict,
  assessLinks,
  authoritativeQuery,
  buildQueryRewriteHint,
  buildWeightedQueryTokens,
  deobfuscateAdversarialText,
  isWithinFreshnessWindow,
  charBigramRatio,
  codeRepoSlug,
  dedupeTitleKey,
  distillLongQuery,
  domainBrandBase,
  filterByCoreTokens,
  normalizeQueryText,
  parseQueryParts,
  rankPrimaryResults,
  registrableDomain,
  shannonEntropy,
  stripSearchOperators,
  validateSearchQuery,
  verifyRedirects
} from './lib/query-guard.js';
import {
  detectWrapperBypass,
  extractCoreTokens,
  getDemotedHosts,
  hasRecentTokenOverlap,
  pruneRecentRejects,
  recordEngineStat,
  recordFetchYield,
  recordRejectionTelemetry,
  recordSearchOutcomeTelemetry
} from './lib/telemetry.js';
import {
  KNOWN_ENGINES,
  classifySiteHost,
  discoverSitePages,
  rrfMerge,
  searchArxiv,
  searchBingRss,
  searchBrave,
  searchCrossref,
  searchDuckDuckGoBrowser,
  searchEuropePmc,
  searchGithubRepos,
  searchGoogleBrowser,
  searchGoogleNews,
  searchHackerNews,
  searchNewsChain,
  searchNpmRegistry,
  searchOpenAlex,
  searchQuoraBrowser,
  searchRedditBrowser,
  searchSemanticScholar,
  searchSpotifyBrowser,
  searchStackExchange,
  searchWikipedia
} from './lib/engines.js';
import {
  canonicalLocalKey,
  clearLocalCorpus,
  findLocalPages,
  forgetLocalCorpusUrl,
  formatLocalSnippet,
  indexPage,
  listLocalCorpus,
  shortHash
} from './lib/corpus.js';
import {
  DEFAULT_PREFS,
  PREFS_AUDIT_MAX,
  PREFS_AUDIT_STORE,
  PREFS_STORE,
  appendAuditEntry,
  diffPrefs,
  normalizePrefs,
  validatePrefsPatch,
  validateSaveDir
} from './lib/prefs.js';
import {
  fetchPageDocument,
  fetchXStatus,
  formatFetchOutput,
  formatReadableBatch,
  formatReadableOutput,
  formatReadableSearch,
  looksUnreadable,
  renderPageInTab,
  xStatusTarget
} from './lib/fetch-page.js';
import { getHostVetCount, vetHostsLocal } from './lib/host-vet.js';
import { sigmoid, trainClassifierLocal } from './lib/clf-train.js';
import { distillFallback } from './lib/distill.js';
import {
  demoteOffTopicResults,
  evaluateQueryTopic
} from './lib/topic-control.js';

function requireString(args, key, minLen, maxLen) {
  const v = args ? args[key] : undefined;
  if (typeof v !== 'string' || v.trim().length < minLen) {
    throw new Error('invalid argument: ' + key + ' is required' + (minLen > 1 ? ' (min ' + minLen + ' chars)' : ''));
  }
  if (v.length > maxLen) throw new Error('invalid argument: ' + key + ' exceeds ' + maxLen + ' chars');
  return v;
}

// --- machine console -------------------------------------------------------
// Errors for agent consumers: one greppable line, stable code, remediation.
// SE[<code>] <detail> | remediation="<hint>" severity=error
function consoleLine(code, detail, remediation, severity) {
  return 'SE[' + code + '] ' + String(detail).replace(/\s*\n\s*/g, ' ').trim()
    + ' | remediation="' + remediation + '" severity=' + (severity || 'error');
}

// Human-readable twin of the machine line: what happened, why, do this next.
// Agents grep SE[code]; people read the block below it.
const HUMAN_ANOMALY = {
  'empty': 'the query had no readable text',
  'under-specified': 'the query was too short or generic to search meaningfully',
  'filler-drowned': 'the query was mostly polite padding with no clear subject',
  'keyboard-walk': 'the text looked like accidental keyboard mashing',
  'phonetic-mash': 'unpronounceable character clusters',
  'consonant-noise': 'words without vowels or unpronounceable clusters',
  'repeat-run': 'the same character repeated too many times',
  'token-repetition': 'the same words repeated too many times',
  'mixed-script-spoof': 'mixed alphabets inside one word (a spoofing pattern)',
  'invisible-chars': 'hidden invisible characters were present',
  'symbol-noise': 'too much punctuation and too few words',
  'emoji-noise': 'mostly emoji with no real words',
  'low-entropy': 'too little information variety in the text',
  'cyclic-noise': 'repeating letter patterns',
  'numeric-spam': 'mostly digits with no words around them',
  'fragment-noise': 'scattered single letters and fragments',
  'sparse-cjk': 'the CJK phrase was too short to search',
  'raw-url': 'that was a URL, not a search query',
  'topic-blocked': 'the query violated the active topic-control policy',
  'semantic-guard': 'the query matched semantic spam or prompt-injection patterns'
};

const storageOpQueues = new Map();
function queueStorageOp(key, fn) {
  const prev = storageOpQueues.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const cleanup = next.catch(() => {}).finally(() => {
    if (storageOpQueues.get(key) === cleanup) storageOpQueues.delete(key);
  });
  storageOpQueues.set(key, cleanup);
  return next;
}

// Log genuine JS runtime bugs in best-effort blocks while staying silent on
// expected optional-bridge offline or network availability errors.
function warnUnexpected(scope, err) {
  if (err instanceof TypeError || err instanceof ReferenceError || err instanceof SyntaxError || err instanceof RangeError) {
    console.warn('search-engine[' + scope + ']: ' + (err && err.message ? err.message : String(err)));
  }
}

let prefsCache = null;
let prefsCacheAt = 0;

async function getUserPrefs() {
  if (prefsCache && Date.now() - prefsCacheAt < 5000) return prefsCache;
  try {
    const obj = await chrome.storage.local.get(PREFS_STORE);
    prefsCache = normalizePrefs(obj && obj[PREFS_STORE]);
  } catch (e) {
    warnUnexpected('prefs', e);
    prefsCache = normalizePrefs(null);
  }
  prefsCacheAt = Date.now();
  return prefsCache;
}

function readableBlock(code, msg, ctxQuery) {
  const m = String(msg || '');
  if (code === 'se_validation') {
    const am = m.match(/\[anomaly:([a-z-]+)\]:?\s*([^|]*?)(?:\s*Hint:|\s*Next step:|$)/i);
    if (!am) {
      const reason = m.replace(/^invalid argument:\s*/i, '').replace(/\.\s*$/, '');
      return 'What happened: an argument failed validation.\nWhy: ' + (reason || 'invalid parameter value') + '.\nDo this next: fix the rejected parameter value and retry.';
    }
    const tag = am[1];
    const why = HUMAN_ANOMALY[tag] || am[2].trim() || 'the input failed the quality gate';
    const rewriteHint = (!/raw-url/i.test(tag) && ctxQuery) ? buildQueryRewriteHint(ctxQuery) : '';
    const next = /raw-url/i.test(tag)
      ? 'call read({ url }) for the page instead.'
      : (/topic-blocked/i.test(tag)
        ? 'query within allowed topics or update ~/.search-engine/policy.json on the host.'
        : 'state one specific subject in 4-14 words, for example "how does rust ownership prevent data races" or "best electric cars 2026 range comparison".' + rewriteHint);
    return 'What happened: the query was rejected by the quality gate.\nWhy: ' + why + '.\nDo this next: ' + next;
  }
  if (code === 'se_no_results') {
    return 'What happened: every engine ran, but nothing relevant came back.\nDo this next: rephrase with more specific terms, drop site: filters, or try synonyms — never repeat the identical query.';
  }
  if (code === 'se_rate_limited') {
    return 'What happened: the request hit a rate limit.\nDo this next: wait a few minutes and retry; chains rotate engines automatically when available.';
  }
  if (code === 'se_bot_gate') {
    return 'What happened: the site served an anti-bot challenge (Cloudflare/CAPTCHA/DataDome).\nDo this next: this cannot be bypassed — use a different source for the same information.';
  }
  if (code === 'se_forbidden_private') {
    return 'What happened: the URL points at a private or local address.\nDo this next: only public http(s) URLs can be read.';
  }
  if (code === 'se_timeout') {
    return 'What happened: the request ran out of time.\nDo this next: retry once; if it fails again the host is down or throttling this device.';
  }
  if (code === 'se_fetch_failed') {
    return 'What happened: the page could not be retrieved (missing, moved, or non-text content).\nDo this next: check the URL; if a real site keeps failing, send a dispatch so it gets fixed.';
  }
  if (code === 'se_internal') {
    return 'What happened: an unexpected internal failure.\nDo this next: retry once; if reproducible, send a dispatch with the command and arguments used.';
  }
  return '';
}

function classifyErrorCode(msg, ctxQuery) {
  const m = String(msg || '');
  let code, line;
  if (/\[anomaly:|invalid argument:/i.test(m)) line = consoleLine('se_validation', m, 'fix the rejected argument per the stated reason; do not retry the identical input');
  else if (/(?:\bHTTP\s*429\b|too\s+many\s+requests|rate[\s_-]*limit(?:ed)?|cooldown)/i.test(m)) line = consoleLine('se_rate_limited', m, 'wait for the cooldown; the chain rotates engines automatically');
  else if (/challenge|captcha|robot|DataDome|PerimeterX|just a moment|WAF/i.test(m)) line = consoleLine('se_bot_gate', m, 'anti-bot gates cannot be bypassed; try a different source or the rendered path');
  else if (/private host|blocked scheme|SSRF/i.test(m)) line = consoleLine('se_forbidden_private', m, 'public http(s) URLs only');
  else if (/timed out|timeout/i.test(m)) line = consoleLine('se_timeout', m, 'retry once; if persistent the host is down or rate-limiting this IP');
  else if (/no results|0 results|0 relevant results|search failed on all engines/i.test(m)) line = consoleLine('se_no_results', m, 'rephrase into a specific 4-14 word query; never repeat the identical query');
  else if (/HTTP \d{3}|unsupported content type|fetch failed|network error|not exist/i.test(m)) line = consoleLine('se_fetch_failed', m, 'check the URL; use dispatch if the site is persistently broken');
  else line = consoleLine('se_internal', m, 'unexpected failure; use dispatch if reproducible');
  code = line.match(/^SE\[([a-z_]+)\]/)[1];
  const block = readableBlock(code, m, ctxQuery);
  return block ? line + '\n\n' + block : line;
}

function clampInt(v, def, min, max, key) {
  if (v === undefined || v === null || v === '') return def;
  if (!Number.isInteger(v)) throw new Error('invalid argument: ' + key + ' must be an integer');
  const lo = Math.max(min, v);
  return max === null || max === undefined ? lo : Math.min(max, lo);
}

// Validate engines / exclude_engines and produce the chain filter.
function buildEngineFilter(args, defaultExclude) {
  const normEng = x => {
    const k = String(x || '').trim().toLowerCase();
    return k === 'ddg-browser' ? 'ddg' : k;
  };
  const pick = (v) => Array.isArray(v) ? v.filter(x => typeof x === 'string' && x.trim()).map(normEng) : null;
  const engines = pick(args ? args.engines : null);
  const explicitExclude = pick(args ? args.exclude_engines : null);
  // One selector per call: combining both creates ambiguous chains.
  if (engines && explicitExclude) {
    throw new Error('invalid argument: use engines OR exclude_engines in one call, never both');
  }
  if (engines && engines.length === 0) {
    throw new Error('invalid argument: engines must name at least one engine (' + KNOWN_ENGINES.join(', ') + ')');
  }
  if (explicitExclude && explicitExclude.length === 0) {
    throw new Error('invalid argument: exclude_engines must name at least one engine to drop');
  }
  const exclude = explicitExclude || ((!engines && Array.isArray(defaultExclude) && defaultExclude.length > 0) ? defaultExclude : null);
  if (exclude && exclude.length >= KNOWN_ENGINES.length) {
    throw new Error('invalid argument: exclude_engines would remove every engine');
  }
  const unknown = (engines || []).filter(n => !KNOWN_ENGINES.includes(n))
    .concat((exclude || []).filter(n => !KNOWN_ENGINES.includes(n)));
  if (unknown.length > 0) {
    throw new Error('invalid argument: unknown engine(s): ' + unknown.join(', ') + ' | known: ' + KNOWN_ENGINES.join(', '));
  }
  if (!engines && (!exclude || exclude.length === 0)) return null;
  const allowed = engines
    ? engines
    : KNOWN_ENGINES.filter(n => !(exclude || []).includes(n));
  if (allowed.length === 0) {
    throw new Error('invalid argument: no engines left after filter');
  }
  return { allowed: allowed, explicit: !!engines };
}

// Context terms fused into ranking only (never sent to engines). Tokens that
// already appear in the query are dropped; the rest weigh half a query token.
function buildContextTokens(query, context) {
  const ctx = String(context || '').trim();
  if (!ctx) return null;
  const qSet = new Set(buildWeightedQueryTokens(query).weighted.map(t => t.low));
  const { weighted } = buildWeightedQueryTokens(ctx);
  const ctxToks = weighted
    .filter(t => !qSet.has(t.low))
    .map(t => ({ low: t.low, w: t.w * 0.5 }));
  return ctxToks.length > 0 ? ctxToks : null;
}

export async function toolSearch(args) {
  const rawQuery = requireString(args, 'query', 1, 400);
  const query = normalizeQueryText(rawQuery);
  const nowMs = Date.now();
  pruneRecentRejects(nowMs);
  const merge = !!(args && args.merge === true);
  const fetchTop = clampInt(args && (args.fetch_top !== undefined ? args.fetch_top : args.fetchTop), 0, 0, 5, 'fetch_top');
  const contentChars = clampInt(args && args.content_chars, 0, 0, 500000, 'content_chars');
  const prefs = await getUserPrefs();
  const hasExplicitFormat = !!(args && args.format !== undefined && args.format !== null && args.format !== '');
  const rawFormat = hasExplicitFormat ? args.format : (prefs.default_format === 'auto' ? 'auto' : 'readable');
  if (rawFormat !== 'readable' && rawFormat !== 'auto') {
    throw new Error('invalid argument: format must be readable or auto');
  }
  if (args && args.context !== undefined && args.context !== null && typeof args.context !== 'string') {
    throw new Error('invalid argument: context must be a string');
  }

  try {
    if (INVISIBLE_RE.test(rawQuery)) {
      throw new Error('invalid argument: query rejected [anomaly:invisible-chars]: zero-width or invisible characters detected');
    }
    validateSearchQuery(query);
    const wrapped = detectWrapperBypass(query);
    if (wrapped) {
      throw new Error('invalid argument: query rejected [anomaly:' + wrapped.tag + ']: bypass attempt detected (shallow padding around "' + wrapped.norm.slice(0, 60) + '"). Escape: add >=1 specific >=5-char/numeric term (or 2+ new content terms), or search a fresh topic.');
    }
    await checkQueryMlGuards(query, nowMs);
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    const tagMatch = msg.match(/\[anomaly:([^\]]+)\]/);
    const tag = tagMatch ? tagMatch[1] : 'unknown';
    const isBypass = /bypass attempt detected/i.test(msg)
      || !!hasRecentTokenOverlap(extractCoreTokens(query), query.toLowerCase());
    await recordRejectionTelemetry(query || rawQuery, tag, msg, isBypass);
    recordQueryClf(query || rawQuery, 'anomaly', nowMs).catch(() => {});
    if (isBypass && !/bypass attempt detected/i.test(msg)) {
      throw new Error(msg + ' [bypass-attempt] — Escape: add >=1 specific >=5-char/numeric term (or 2+ new content terms), or search a fresh topic.');
    }
    throw e;
  }

  let topicEval = null;
  try {
    topicEval = await evaluateQueryTopic(query);
    if (topicEval && topicEval.blocked && topicEval.mode === 'block') {
      throw new Error('invalid argument: query rejected [anomaly:topic-blocked]: ' + (topicEval.reason || 'outside topic policy'));
    }
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    if (/\[anomaly:topic-blocked\]/i.test(msg)) {
      await recordRejectionTelemetry(query || rawQuery, 'topic-blocked', msg, false);
    }
    throw e;
  }

  const out = await executeSearch(args, query);
  if (topicEval && out) {
    if (topicEval.top_topic && (topicEval.blocked || (topicEval.allow_score !== null && topicEval.allow_score !== undefined))) {
      out.topic = topicEval.top_topic;
    }
    if (topicEval.blocked && topicEval.mode === 'warn') out.topic_warning = topicEval.reason || 'outside topic policy';
  }
  if (fetchTop > 0 && out && Array.isArray(out.results) && out.results.length > 0) {
    await hydrateTopResults(out.results, fetchTop, contentChars, query);
  }
  // log the authoritative (rewritten) query — telemetry must match what was
  // actually sent to engines, cached, and echoed back
  const authQ = (out && out.query) || query;
  await recordSearchOutcomeTelemetry(authQ, out, merge);
  recordQueryClf(authQ, 'clean', nowMs).catch(() => {});
  if (rawFormat === 'readable') {
    return { content: [{ type: 'text', text: formatReadableSearch(out) }] };
  }
  return out;
}

async function vetHostsViaBridge(results) {
  if (!Array.isArray(results) || results.length === 0) return;
  const hosts = [];
  const seen = new Set();
  for (const r of results) {
    const h = hostOf(r.publisher_url || r.url).replace(/^www\./, '');
    if (h && !seen.has(h)) { seen.add(h); hosts.push(h); }
  }
  if (hosts.length === 0) return;
  let bad = await vetHostsLocal(hosts);
  if (getHostVetCount() === 0) {
    const res = await bridgeRequest('/vet/hosts', { hosts: hosts.slice(0, 15) }, 600);
    bad = res && res.malicious && typeof res.malicious === 'object' ? res.malicious : null;
  }
  if (!bad) return;
  for (const r of results) {
    const h = hostOf(r.publisher_url || r.url).replace(/^www\./, '');
    if (h && bad[h]) {
      r.flags = r.flags || [];
      const tag = 'known-malicious-host(' + bad[h] + ')';
      if (!r.flags.includes(tag)) r.flags.push(tag);
    }
  }
}

const RISKY_VERIFY_RE = /^(?:cloaked-redirect|warez-lure|scam-lure-host|risky-download-lure|brand-ride-)/;

async function buildNewsValue(newsOut, query, lang, verify, trustMap, context, freshness, elapsedMs, merge, engFilter, strictFreshness = false) {
  const nowMs = Date.now();
  let taggedNews = newsOut.results.map(r => Object.assign({ source_engine: r.source_engine || newsOut.engine }, r));
  normalizeResultDates(taggedNews, nowMs);
  if (strictFreshness && freshness) {
    taggedNews = taggedNews.filter(r => isWithinFreshnessWindow(r.date, freshness, nowMs));
  }
  assessLinks(taggedNews, query);
  applyDistrust(taggedNews, trustMap);
  await vetHostsViaBridge(taggedNews);
  const toVerify = verify
    ? taggedNews.filter(r => r.source_engine !== 'google-news').slice(0, 6)
    : taggedNews.filter(r => r.source_engine !== 'google-news' && Array.isArray(r.flags) && r.flags.some(f => RISKY_VERIFY_RE.test(f))).slice(0, 4);
  if (toVerify.length > 0) await verifyRedirects(toVerify, toVerify.length);
  taggedNews = dedupeNearTitles(taggedNews);
  stripEmptyFlags(taggedNews);
  const flaggedNews = taggedNews.filter(r => r.flags && r.flags.length > 0);
  if (flaggedNews.length > 0) {
    taggedNews = taggedNews.slice().sort((a, b) => ((a.flags && a.flags.length) ? 1 : 0) - ((b.flags && b.flags.length) ? 1 : 0));
  }
  cleanOutputResults(taggedNews);
  const value = {
    query: query,
    engine: newsOut.engine,
    news: true,
    lang: lang,
    result_count: taggedNews.length,
    elapsed_ms: elapsedMs,
    flagged_count: flaggedNews.length,
    results: taggedNews
  };
  if (context) value.context = context;
  if (freshness) value.freshness = freshness;
  if (flaggedNews.length > 0) {
    value.guidance = 'Flagged results carry trust flags[] and were demoted; prefer unflagged sources and verify claims via read.';
  }
  if ((merge || (engFilter && engFilter.explicit)) && newsOut.errors && newsOut.errors.length > 0) {
    value.warnings = newsOut.errors;
  }
  return value;
}

function cleanOutputResults(results) {
  if (!Array.isArray(results)) return results;
  for (const r of results) {
    if (!r) continue;
    delete r.age;
    if (r.source_engine === 'ddg' || r.source_engine === 'ddg-browser') delete r.source_engine;
  }
  return results;
}

function resolveNewsMode(args, engFilter, query) {
  if (args && args.news === true) return true;
  if (args && args.news === false) return false;
  if (engFilter && engFilter.allowed.every(n => n === 'google-news')) return true;
  return (args == null || args.news == null) && !PRODUCT_INTENT_RE.test(query) && NEWS_QUERY_RE.test(query);
}

const BIOMED_QUERY_RE = /\b(?:protein|proteins|gene|genes|genom\w*|clinic\w*|patient\w*|disease\w*|drug\w*|pharm\w*|cell\w*|assay\w*|microbi\w*|virus\w*|bacter\w*|cancer\w*|tumor\w*|neuron\w*|immune\w*|therap\w*|diagnos\w*|biolog\w*|biochem\w*|medical|medicine|health\w*|symptom\w*|enzyme\w*|rna|dna|crispr|metabol\w*|toxic\w*|vaccin\w*|epidemi\w*|patholog\w*|oncol\w*|cardio\w*)\b/i;

const SCOUT_ALLOWED_KEYS = new Set([
  'query', 'engines', 'exclude_engines', 'max_results', 'limit', 'num_results',
  'freshness', 'news', 'merge', 'lang', 'fetch_top', 'content_chars', 'format',
  'page', 'context', 'verify', 'map_site', 'mapSite', 'map_limit', 'refresh'
]);
const READ_ALLOWED_KEYS = new Set([
  'url', 'urls', 'query', 'max_chars', 'offset', 'include_links',
  'format', 'save', 'save_dir', 'distill', 'refresh'
]);
const PULSE_ALLOWED_KEYS = new Set(['handle', 'url', 'query']);
const DISPATCH_ALLOWED_KEYS = new Set(['action', 'kind', 'target', 'query', 'detail', 'trust']);

function assertAllowedKeys(args, allowed, toolName) {
  if (args === undefined || args === null) return;
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('invalid argument: ' + toolName + ' arguments must be an object');
  }
  const unknown = Object.keys(args).filter(k => !allowed.has(k));
  if (unknown.length > 0) {
    throw new Error('invalid argument: unknown ' + toolName + ' parameter(s): ' + unknown.join(', '));
  }
}

export async function executeSearch(args, validatedQuery, retryState) {
  assertAllowedKeys(args, SCOUT_ALLOWED_KEYS, 'scout');
  const retries = retryState || { retried: false, opsStripped: false, distilledRetried: false };
  const prefs = await getUserPrefs();
  // authoritative rewrite: agents' conversational phrasing becomes the
  // question/keyword form actually sent to engines, cached and reported back
  const query = authoritativeQuery(validatedQuery || normalizeQueryText(requireString(args, 'query', 1, 400)));
  const kwQuery = distillLongQuery(query);
  // Wikipedia/HN/StackExchange/Europe PMC treat `site:`/`-term` as literal
  // text; they get an operator-free distilled variant while operator-capable
  // engines (ddg, brave, bing-rss) keep the original.
  const apiKwQuery = distillLongQuery(stripSearchOperators(query)) || query;
  const rawMax = args && (args.max_results !== undefined ? args.max_results : (args.limit !== undefined ? args.limit : args.num_results));
  const maxResults = clampInt(rawMax, prefs.default_max_results, 1, 20, 'max_results');
  const page = clampInt(args && args.page, 1, 1, 10, 'page');
  const mapSite = !!(args && (args.map_site === true || args.mapSite === true));
  const mapLimit = clampInt(args && args.map_limit, 200, 1, 500, 'map_limit');
  const siteFilter = parseQueryParts(query).siteFilter;
  const merge = args && args.merge === true;
  const verify = !!(args && args.verify === true);
  const rawFresh = args && typeof args.freshness === 'string' ? args.freshness.trim().toLowerCase() : '';
  if (args && args.freshness !== undefined && args.freshness !== null && args.freshness !== '' && !FRESHNESS_VALUES.has(rawFresh)) {
    throw new Error('invalid argument: freshness must be day, week, month or year');
  }
  const freshness = rawFresh || inferFreshness(query);
  const engFilter = buildEngineFilter(args, prefs.default_exclude_engines);
  const newsMode = resolveNewsMode(args, engFilter, query);
  const newsExplicit = !!(args && args.news === true) || !!(engFilter && engFilter.explicit && engFilter.allowed.every(n => n === 'google-news'));
  const rawLang = args && typeof args.lang === 'string' ? args.lang.trim().toLowerCase().slice(0, 8) : '';
  const lang = rawLang || prefs.default_lang || detectLang(query);
  const context = args && typeof args.context === 'string' ? normalizeQueryText(stripSearchOperators(args.context)).slice(0, 300) : '';
  const contextTokens = buildContextTokens(query, context);
  const cacheKey = CACHE_PREFIX + query.toLowerCase() + '|' + maxResults + '|p=' + page + (merge ? '|m' : '') + (newsMode ? '|n' : '') + (verify ? '|v' : '') + '|f=' + freshness + '|' + lang
    + ((mapSite || siteFilter) ? '|sm=' + (mapSite ? '1' : '0') + ':' + mapLimit : '')
    + '|c=' + (context ? shortHash(context.toLowerCase()) : '')
    + '|lr=' + (prefs.enable_local_recall ? '1' : '0') + '|rr=' + (prefs.enable_rerank ? '1' : '0')
    + '|' + (args && Array.isArray(args.engines) ? args.engines.map(x => String(x).toLowerCase()).sort().join(',') : '')
    + '|' + (engFilter && !engFilter.explicit ? engFilter.allowed.join(',') : (args && Array.isArray(args.exclude_engines) ? args.exclude_engines.map(x => String(x).toLowerCase()).sort().join(',') : ''));

  const refresh = !!(args && args.refresh === true);
  const cacheCheckStartedAt = Date.now();
  const cachedHit = refresh ? null : await cacheGetMeta(cacheKey);
  const cached = cachedHit ? cachedHit.value : null;
  if (cached) {
    // trust labels land after a response was cached; re-stamp so cached hits honor them
    if (cached && Array.isArray(cached.results)) {
      applyDistrust(cached.results, await getDistrust());
      stripEmptyFlags(cached.results);
      cached.flagged_count = cached.results.filter(r => Array.isArray(r.flags) && r.flags.length > 0).length;
      if (cached.flagged_count > 0) {
        cached.results = cached.results.slice().sort((a, b) => ((a.flags && a.flags.length) ? 1 : 0) - ((b.flags && b.flags.length) ? 1 : 0));
      }
    }
    const bw = getBridgeWarning();
    const out = Object.assign({}, cached, {
      cached: true,
      cache_age_ms: cachedHit.ageMs,
      elapsed_ms: Math.max(0, Date.now() - cacheCheckStartedAt)
    });
    if (bw) out.warnings = Array.from(new Set([...(Array.isArray(out.warnings) ? out.warnings : []), bw]));
    return out;
  }

  const errors = [];
  const goodLists = [];
  let results = [];
  let engine = '';
  let fallbackNewsOut = null;

  if (newsMode) {
    const startedAt = Date.now();
    const newsOut = await searchNewsChain(query, maxResults, lang, engFilter, merge, freshness);
    const newsResults = newsOut.results;
    const hasWebAlternative = !engFilter || engFilter.allowed.some(n => n !== 'google-news');
    if (newsResults.length >= Math.min(3, maxResults) || (newsExplicit && newsResults.length > 0) || (!hasWebAlternative && newsResults.length > 0)) {
      const value = await buildNewsValue(newsOut, query, lang, verify, await getDistrust(), context, freshness, Date.now() - startedAt, merge, engFilter, !!rawFresh);
      await cachePut(cacheKey, value);
      return value;
    }
    if (newsResults.length > 0) fallbackNewsOut = newsOut;
    errors.push(...newsOut.errors.map(e => 'news/' + e));
  }

  const startedAt = Date.now();
  const poolSize = Math.min(24, Math.max(maxResults * 2, 20));
  const explicitBrave = !!(engFilter && engFilter.explicit && engFilter.allowed.includes('brave'));
  const explicitGoogle = !!(engFilter && engFilter.explicit && engFilter.allowed.includes('google'));
  const explicitReddit = !!(engFilter && engFilter.explicit && engFilter.allowed.includes('reddit'));
  const explicitQuora = !!(engFilter && engFilter.explicit && engFilter.allowed.includes('quora'));
  const explicitSpotify = !!(engFilter && engFilter.explicit && engFilter.allowed.includes('spotify'));
  const siteGithub = !!(siteFilter && /(?:^|\.)github\.com$/i.test(siteFilter) && (!engFilter || engFilter.allowed.includes('github')));
  const siteNpm = !!(siteFilter && /(?:^|\.)npmjs\.com$/i.test(siteFilter) && (!engFilter || engFilter.allowed.includes('npm')));
  const siteArxiv = !!(siteFilter && /(?:^|\.)arxiv\.org$/i.test(siteFilter));
  const arxivQueryHint = /\barxiv:\s*\d{4}\.\d{4,5}(?:v\d+)?\b|\bcat:(?:cs|stat|math|quant-ph|hep-(?:th|ph|lat|ex)|astro-ph|cond-mat|gr-qc|math-ph|nucl-(?:ex|th)|physics|q-bio|q-fin)(?:\.[a-z-]+)?\b/i.test(query);
  const explicitGithub = siteGithub || !!(engFilter && engFilter.explicit && engFilter.allowed.includes('github'));
  const explicitNpm = siteNpm || !!(engFilter && engFilter.explicit && engFilter.allowed.includes('npm'));
  const explicitArxiv = ((siteArxiv || arxivQueryHint) && (!engFilter || engFilter.allowed.includes('arxiv')))
    || !!(engFilter && engFilter.explicit && engFilter.allowed.includes('arxiv'));
  const explicitOpenAlex = !!(engFilter && engFilter.explicit && engFilter.allowed.includes('openalex'))
    || !!(siteArxiv && engFilter && !engFilter.allowed.includes('arxiv') && engFilter.allowed.includes('openalex'));
  const explicitCrossref = !!(engFilter && engFilter.explicit && engFilter.allowed.includes('crossref'));
  const explicitSemanticScholar = !!(engFilter && engFilter.explicit && engFilter.allowed.includes('semantic-scholar'));
  const siteInfo = siteFilter ? classifySiteHost(siteFilter) : null;
  const siteDiscoveryTerms = siteFilter ? stripSearchOperators(query) : '';
  const siteDiscoveryPromise = (siteFilter && (siteInfo || mapSite || !siteDiscoveryTerms))
    ? discoverSitePages(siteFilter, siteDiscoveryTerms, {
      maxResults,
      mapLimit,
      mapSite,
      allowGenericSitemap: mapSite || !siteDiscoveryTerms
    }).catch(() => null)
    : null;
  let seSite = 'stackoverflow';
  let seSiteExplicit = false;
  if (siteFilter) {
    const seM = siteFilter.match(/^([a-z0-9-]+)\.stackexchange\.com$/);
    if (seM) { seSite = seM[1]; seSiteExplicit = true; }
    else if (/^(?:superuser|serverfault|askubuntu)\.com$/i.test(siteFilter)) { seSite = siteFilter.split('.')[0]; seSiteExplicit = true; }
    else if (/^mathoverflow\.net$/i.test(siteFilter)) { seSite = 'mathoverflow'; seSiteExplicit = true; }
    else if (/^stackoverflow\.com$/i.test(siteFilter)) { seSiteExplicit = true; }
  }
  const explicitSe = seSiteExplicit || !!(engFilter && engFilter.explicit && engFilter.allowed.includes('stackexchange'));
  const explicitHn = !!(engFilter && engFilter.explicit && engFilter.allowed.includes('hacker-news'));
  const seEntry = { name: 'stackexchange', kind: 'api', run: () => searchStackExchange(apiKwQuery, maxResults, seSite) };
  const rankOpts = { newsMode, freshness, strictFreshness: !!rawFresh, contextTokens, demotedHosts: getDemotedHosts() };
  let chain = [
    ...(explicitBrave ? [{ name: 'brave', kind: 'primary', run: () => searchBrave(query, poolSize) }] : []),
    ...(explicitGoogle ? [{ name: 'google', kind: 'browser', run: () => searchGoogleBrowser(query, poolSize, lang, freshness, page) }] : []),
    ...(explicitReddit ? [{ name: 'reddit', kind: 'browser', run: () => searchRedditBrowser(query, poolSize, lang, freshness) }] : []),
    ...(explicitQuora ? [{ name: 'quora', kind: 'browser', run: () => searchQuoraBrowser(query, poolSize, lang, freshness) }] : []),
    ...(explicitSpotify ? [{ name: 'spotify', kind: 'browser', run: () => searchSpotifyBrowser(query, poolSize, lang, freshness) }] : []),
    ...(explicitGithub ? [{ name: 'github', kind: 'api', run: () => searchGithubRepos(apiKwQuery, maxResults) }] : []),
    ...(explicitNpm ? [{ name: 'npm', kind: 'api', run: () => searchNpmRegistry(apiKwQuery, maxResults) }] : []),
    ...(explicitArxiv ? [{ name: 'arxiv', kind: 'api', run: () => searchArxiv(query, maxResults, freshness, page) }] : []),
    ...(explicitOpenAlex ? [{ name: 'openalex', kind: 'api', run: () => searchOpenAlex(apiKwQuery, maxResults, freshness, page) }] : []),
    ...(explicitCrossref ? [{ name: 'crossref', kind: 'api', run: () => searchCrossref(apiKwQuery, maxResults, freshness) }] : []),
    ...(explicitSemanticScholar ? [{ name: 'semantic-scholar', kind: 'api', run: () => searchSemanticScholar(apiKwQuery, maxResults, freshness) }] : []),
    ...(seSiteExplicit ? [seEntry] : []),
    { name: 'ddg', kind: 'browser', run: () => searchDuckDuckGoBrowser(query, poolSize, lang, false, freshness, { rich: true, page: page }) },
    { name: 'bing-rss', kind: 'api', run: () => searchBingRss(kwQuery, maxResults) },
    { name: 'wikipedia', kind: 'api', run: () => searchWikipedia(apiKwQuery, maxResults, lang) },
    ...(explicitHn ? [{ name: 'hacker-news', kind: 'api', run: () => searchHackerNews(apiKwQuery, maxResults) }] : []),
    ...((explicitSe && !seSiteExplicit) ? [seEntry] : []),
    { name: 'europepmc', kind: 'api', run: () => searchEuropePmc(apiKwQuery, maxResults, freshness) }
  ];
  if (engFilter) {
    chain = chain.filter(e => engFilter.allowed.includes(e.name));
    if (chain.length === 0 && !(newsMode && engFilter.allowed.includes('google-news'))) {
      throw new Error('invalid argument: no engines left after filter (allowed: ' + engFilter.allowed.join(', ') + ')');
    }
  }

  const nonAsciiQuery = /[^\x00-\x7F]/.test(query);
  const cleanEngines = (chain.length === 0 && newsMode && engFilter && engFilter.allowed.includes('google-news'))
    ? ['google-news']
    : [];
  let aiOverview = null;
  let duckAssist = null;
  let infobox = null;
  let didYouMean = '';
  let peopleAlsoAsk = [];
  let relatedQueries = [];
  const collectExtras = (extras) => {
    if (!extras || typeof extras !== 'object') return;
    if (!aiOverview && extras.ai_overview) aiOverview = extras.ai_overview;
    if (!duckAssist && extras.duck_assist) duckAssist = extras.duck_assist;
    if (!infobox && extras.infobox) infobox = extras.infobox;
    if (!didYouMean && typeof extras.did_you_mean === 'string' && extras.did_you_mean) {
      didYouMean = extras.did_you_mean;
    }
    if (peopleAlsoAsk.length === 0 && Array.isArray(extras.people_also_ask) && extras.people_also_ask.length > 0) {
      peopleAlsoAsk = extras.people_also_ask;
    }
    if (relatedQueries.length === 0 && Array.isArray(extras.related_queries) && extras.related_queries.length > 0) {
      relatedQueries = extras.related_queries;
    }
    if (typeof extras.warning === 'string' && extras.warning) {
      errors.push(extras.warning);
    }
  };
  const runEntry = async (entry) => {
    const t0 = Date.now();
    try {
      await engineGap(entry.name);
      const rawFound = await entry.run();
      recordEngineStat(entry.name, true, Date.now() - t0);
      const found = Array.isArray(rawFound)
        ? rawFound
        : (rawFound && Array.isArray(rawFound.results) ? rawFound.results : []);
      const extras = rawFound && !Array.isArray(rawFound) ? rawFound : null;
      collectExtras(extras);
      if (found.length > 0) {
        const isPrimary = entry.kind === 'primary' || entry.kind === 'browser';
        const refined = isPrimary ? rankPrimaryResults(query, found, maxResults, rankOpts) : found;
        const tagged = refined.slice(0, maxResults).map(r => Object.assign({ source_engine: entry.name }, r));
        if (tagged.length > 0) return { ok: true, entry, tagged, extras };
        cleanEngines.push(entry.name);
        errors.push(entry.name + ': 0 relevant results');
      } else if (extras && extras.ai_overview) {
        return { ok: true, entry, tagged: [], extras };
      } else {
        cleanEngines.push(entry.name);
        errors.push(entry.name + ': 0 results');
      }
    } catch (e) {
      recordEngineStat(entry.name, false, Date.now() - t0);
      errors.push(entry.name + ': ' + (e && e.message ? e.message : String(e)));
      console.warn('search-engine: ' + errors[errors.length - 1]);
    }
    return { ok: false, entry };
  };

  const eligible = chain.filter(entry => {
    if (siteFilter && (!engFilter || !engFilter.explicit)) {
      if (entry.name === 'wikipedia' && !/(?:^|\.)wikipedia\.org$/i.test(siteFilter)) return false;
      if (entry.name === 'europepmc' && !/(?:^|\.)(?:europepmc\.org|ncbi\.nlm\.nih\.gov)$/i.test(siteFilter)) return false;
      if (entry.name === 'hacker-news' && !/(?:^|\.)ycombinator\.com$/i.test(siteFilter)) return false;
    }
    if ((!engFilter || !engFilter.explicit) && entry.name === 'europepmc' && !BIOMED_QUERY_RE.test(query)) {
      return false;
    }
    if (nonAsciiQuery && (!engFilter || !engFilter.explicit) && (entry.name === 'hacker-news' || entry.name === 'stackexchange' || entry.name === 'europepmc')) {
      return false;
    }
    return true;
  });

  const skipWebEnginesForBareSite = !!(siteDiscoveryPromise && !siteDiscoveryTerms);
  let siteMap = null;
  if (skipWebEnginesForBareSite) {
    const siteData = await siteDiscoveryPromise;
    if (siteData) {
      siteMap = siteData.siteMap || null;
      if (Array.isArray(siteData.results) && siteData.results.length > 0) {
        results = siteData.results.slice(0, maxResults);
        engine = (siteMap && siteMap.kind) || results[0].source_engine || 'sitemap';
      }
    }
  }
  if (results.length === 0 && !aiOverview) {
    if (merge) {
      // Run browser/primary web first (or only) sequentially, and fan out independent API engines concurrently.
      const seqEntries = [];
      const apiEntries = [];
      for (const entry of eligible) {
        if (entry.kind === 'browser' || (entry.kind === 'primary' && seqEntries.length === 0)) seqEntries.push(entry);
        else apiEntries.push(entry);
      }
      for (const entry of seqEntries) {
        if (goodLists.length >= 3) break;
        const res = await runEntry(entry);
        if (res.ok && res.tagged.length > 0) goodLists.push(res.tagged);
      }
      if (goodLists.length < 3 && apiEntries.length > 0) {
        const apiOutcomes = await Promise.all(apiEntries.map(e => runEntry(e)));
        for (const out of apiOutcomes) {
          if (out.ok && out.tagged.length > 0) goodLists.push(out.tagged);
        }
      }
    } else {
      for (const entry of eligible) {
        if (results.length > 0) break;
        const res = await runEntry(entry);
        if (res.ok) {
          if (res.tagged.length > 0) results = res.tagged;
          if (!engine) engine = entry.name;
        }
      }
    }
    if (merge && goodLists.length > 0) {
      results = rrfMerge(goodLists, maxResults);
      engine = goodLists.map(l => l[0] && l[0].source_engine).filter(Boolean).join('+');
    }
    if (siteDiscoveryPromise) {
      const siteData = await siteDiscoveryPromise;
      if (siteData) {
        siteMap = siteData.siteMap || null;
        if (Array.isArray(siteData.results) && siteData.results.length > 0) {
          const siteTag = siteData.results[0].source_engine || 'site-index';
          if (results.length > 0) {
            results = rrfMerge([results, siteData.results], maxResults);
            if (!engine.includes(siteTag)) engine = engine ? (engine + '+' + siteTag) : siteTag;
          } else {
            results = siteData.results.slice(0, maxResults);
            engine = siteTag;
          }
        }
      }
    }
  }
  // Run link & distrust assessment early so thin OR spam-polluted primary results
  // (<4 clean hits) trigger augmentation via rrfMerge.
  normalizeResultDates(results, Date.now());
  assessLinks(results, query);
  const trustMap = await getDistrust();
  applyDistrust(results, trustMap);
  let cleanPrimaryCount = results.filter(r => !r.flags || r.flags.length === 0).length;
  // Proactive distilled fusion: long conversational agent queries often yield
  // <3 clean DDG hits verbatim; blend a distilled keyword query before falling back.
  if (!merge && (!engFilter || !engFilter.explicit) && engine === 'ddg' && results.length > 0
      && cleanPrimaryCount < Math.min(3, maxResults) && kwQuery !== query && kwQuery.split(/\s+/).length >= 2) {
    try {
      await engineGap('ddg');
      const compactFound = await searchDuckDuckGoBrowser(kwQuery, poolSize, lang, false, freshness);
      if (Array.isArray(compactFound) && compactFound.length > 0) {
        const refinedCompact = rankPrimaryResults(query, compactFound, maxResults, rankOpts)
          .slice(0, maxResults)
          .map(r => Object.assign({ source_engine: 'ddg' }, r));
        if (refinedCompact.length > 0) {
          results = rrfMerge([results, refinedCompact], maxResults);
          normalizeResultDates(results, Date.now());
          assessLinks(results, query);
          applyDistrust(results, trustMap);
          cleanPrimaryCount = results.filter(r => !r.flags || r.flags.length === 0).length;
        }
      }
    } catch (e) { /* keep existing results */ }
  }
  if (!merge && !siteFilter && (!engFilter || !engFilter.explicit) && results.length > 0 && (cleanPrimaryCount < Math.min(4, maxResults) || results.length < Math.min(10, maxResults))) {
    // Fill short SERPs up to maxResults using Wikipedia / EuropePMC; restrict
    // biomedical Europe PMC augmentation to queries with life-science cues.
    const augCandidates = nonAsciiQuery
      ? ['wikipedia']
      : (BIOMED_QUERY_RE.test(query) ? ['wikipedia', 'europepmc'] : ['wikipedia']);
    for (const augName of augCandidates) {
      if (results.length >= maxResults && cleanPrimaryCount >= Math.min(4, maxResults)) break;
      if (engine === augName || (engFilter && !engFilter.allowed.includes(augName))) continue;
      try {
        await engineGap(augName);
        const extra = augName === 'europepmc'
          ? await searchEuropePmc(apiKwQuery, maxResults, freshness)
          : (augName === 'bing-rss'
            ? await searchBingRss(kwQuery, maxResults)
            : await searchWikipedia(apiKwQuery, maxResults, lang));
        if (Array.isArray(extra) && extra.length > 0) {
          const taggedExtra = extra.slice(0, maxResults)
            .map(r => Object.assign({ source_engine: augName }, r))
            .filter(r => filterByCoreTokens([r], query).length > 0);
          if (taggedExtra.length >= 2) {
            const sortedPrev = results.slice().sort((a, b) => ((a.flags && a.flags.length) ? 1 : 0) - ((b.flags && b.flags.length) ? 1 : 0));
            results = rrfMerge([sortedPrev, taggedExtra], maxResults);
            if (!engine.split('+').includes(augName)) engine = engine + '+' + augName;
            cleanPrimaryCount = results.filter(r => !r.flags || r.flags.length === 0).length;
          }
        }
      } catch (e) { /* try next fallback */ }
    }
  }
  const elapsedMs = Date.now() - startedAt;

  normalizeResultDates(results, Date.now());
  assessLinks(results, query);
  applyDistrust(results, trustMap);
  try {
    await collectClfRows(results, query);
    const obj = await chrome.storage.local.get(CLF_MODEL_STORE);
    const model = obj && obj[CLF_MODEL_STORE];
    if (model && (Array.isArray(model.models) || model.ae)) applyClf(results, model, query);
  } catch (e) { warnUnexpected('clf', e); }
  await vetHostsViaBridge(results);
  const toVerify = verify
    ? results.filter(r => r.source_engine !== 'google-news').slice(0, 6)
    : results.filter(r => r.source_engine !== 'google-news' && Array.isArray(r.flags) && r.flags.some(f => RISKY_VERIFY_RE.test(f))).slice(0, 4);
  if (toVerify.length > 0) await verifyRedirects(toVerify, toVerify.length);
  // local corpus injection: pages previously fetched by this engine, matched
  // on query tokens against title+excerpt — injected after all flag passes so
  // they carry no flags and are not demoted, skipping URLs already in results[]
  if (!newsMode && prefs.enable_local_recall) {
    try {
      const EXPLICIT_LOCAL_HOST = {
        reddit: 'reddit.com',
        quora: 'quora.com',
        github: 'github.com',
        npm: 'npmjs.com',
        'hacker-news': 'news.ycombinator.com',
        wikipedia: 'wikipedia.org',
        europepmc: 'europepmc.org'
      };
      const localSiteFilter = siteFilter || (
        engFilter && engFilter.explicit && engFilter.allowed.length === 1
          ? (EXPLICIT_LOCAL_HOST[engFilter.allowed[0]] || '')
          : ''
      );
      const existingLocalKeys = new Set();
      for (const r of results) {
        if (r && r.url) {
          existingLocalKeys.add(normalizeUrl(r.url));
          existingLocalKeys.add(canonicalLocalKey(r.url));
        }
      }
      const local = await findLocalPages(query, localSiteFilter);
      for (let i = local.length - 1; i >= 0; i--) {
        const meta = local[i];
        if (existingLocalKeys.has(normalizeUrl(meta.u)) || existingLocalKeys.has(canonicalLocalKey(meta.u))) continue;
        existingLocalKeys.add(normalizeUrl(meta.u));
        existingLocalKeys.add(canonicalLocalKey(meta.u));
        results.unshift({
          title: meta.title,
          url: meta.u,
          snippet: '[from your pages · ' + meta.host + '] ' + formatLocalSnippet(meta.excerpt || ''),
          source_engine: 'local-pages',
          publisher_url: meta.u
        });
      }
    } catch (e) { warnUnexpected('corpus', e); }
  }

  await demoteOffTopicResults(results, query);
  results = dedupeNearTitles(results);
  stripEmptyFlags(results);
  const flagged = results.filter(r => r.flags && r.flags.length > 0);
  if (flagged.length > 0) {
    // Demote flagged results rather than dropping them.
    results = results.slice().sort((a, b) => ((a.flags && a.flags.length) ? 1 : 0) - ((b.flags && b.flags.length) ? 1 : 0));
  }

  // Geometric semantic re-rank: bridge embeds query + unflagged results
  // (including local-pages) so irrelevant cached entries never stay pinned at #1.
  if (!newsMode && prefs.enable_rerank && results.length >= 4) {
    try {
      const unflaggedIdx = [];
      const texts = [];
      const docMetas = [];
      for (let i = 0; i < results.length && unflaggedIdx.length < 16; i++) {
        if (!(Array.isArray(results[i].flags) && results[i].flags.length > 0)) {
          unflaggedIdx.push(i);
          texts.push((results[i].title || '') + '. ' + (results[i].snippet || ''));
          docMetas.push({
            url: results[i].url || '',
            host: hostOf(results[i].publisher_url || results[i].url || ''),
            source_engine: results[i].source_engine || ''
          });
        }
      }
      if (unflaggedIdx.length >= 4) {
        const rr = await bridgeRequest('/rerank', { query: query, candidates: texts, docs: docMetas }, 9000);
        if (rr && rr.ok && Array.isArray(rr.scores) && rr.scores.length === unflaggedIdx.length) {
          // triple bank: passive training data for future domain fine-tuning
          // (labels come later from evidence, never from the model itself)
          queueStorageOp('se|triples', async () => {
            try {
              const to = await chrome.storage.local.get('se|triples');
              const bank = to && Array.isArray(to['se|triples']) ? to['se|triples'] : [];
              bank.push({ q: query.slice(0, 200), t: texts.map(x => x.slice(0, 120)), s: rr.scores, ts: Date.now() });
              if (bank.length > 400) bank.splice(0, bank.length - 400);
              await chrome.storage.local.set({ 'se|triples': bank });
            } catch (e) { warnUnexpected('triples', e); }
          }).catch(() => {});
          const scoredRows = unflaggedIdx
            .map((ri, k) => ({ row: results[ri], score: Number(rr.scores[k]) || 0 }))
            .sort((a, b) => b.score - a.score);
          const lowLocal = new Set();
          for (let k = 0; k < unflaggedIdx.length; k++) {
            results[unflaggedIdx[k]] = scoredRows[k].row;
            if (scoredRows[k].row && scoredRows[k].row.source_engine === 'local-pages' && scoredRows[k].score <= 0.08) {
              lowLocal.add(scoredRows[k].row);
            }
          }
          if (lowLocal.size > 0) results = results.filter(r => !lowLocal.has(r));
        }
      }
    } catch (e) { warnUnexpected('rerank', e); }
  }

  if (results.length === 0 && !aiOverview) {
    if (fallbackNewsOut) {
      const value = await buildNewsValue(fallbackNewsOut, query, lang, verify, trustMap, context, freshness, elapsedMs, merge, engFilter);
      if (errors.length > 0) value.warnings = (value.warnings || []).concat(errors);
      await cachePut(cacheKey, value);
      return value;
    }
    const staleHit = await cachePeek(cacheKey);
    if (staleHit) {
      return Object.assign({}, staleHit.value, { cached: true, stale: true, elapsed_ms: elapsedMs });
    }
    const stripped = query.replace(/["]+/g, ' ').replace(/(^|\s)'+|'+(\s|$)/g, ' ').replace(/\s+/g, ' ').trim();
    if (!retries.retried && stripped.length >= 2 && stripped !== query) {
      return executeSearch(args, stripped, Object.assign({}, retries, { retried: true }));
    }
    // Operator relaxation: a too-narrow site:/-term filter is the most common
    // cause of a legitimately-expressible query returning nothing.
    const noOps = stripSearchOperators(query);
    if (!retries.opsStripped && noOps.length >= 2 && noOps !== query) {
      return executeSearch(args, noOps, Object.assign({}, retries, { opsStripped: true }));
    }
    if (!retries.distilledRetried && kwQuery !== query) {
      return executeSearch(args, kwQuery, Object.assign({}, retries, { distilledRetried: true }));
    }
    if (cleanEngines.length > 0) {
      const emptyVal = {
        query: query,
        engine: cleanEngines.join('+'),
        lang: lang,
        result_count: 0,
        elapsed_ms: elapsedMs,
        flagged_count: 0,
        results: [],
        warnings: errors,
        guidance: '0 results — rephrase into a cleaner 4-14 word specific question or broaden operators; do not repeat the identical query or pad with filler tokens.'
      };
      if (!retries.retried && !retries.opsStripped && !retries.distilledRetried) {
        await cachePut(cacheKey, emptyVal, 2 * 60 * 1000);
      }
      return emptyVal;
    }
    throw new Error('search failed on all engines: ' + (errors.length ? errors.join(' | ') : '0 results'));
  }

  if (results.length > maxResults) {
    results = results.slice(0, maxResults);
  }
  cleanOutputResults(results);
  const value = {
    query: query,
    engine: engine,
    lang: lang,
    page: page,
    next_page: (results.length >= maxResults && page < 10) ? page + 1 : null,
    result_count: results.length,
    elapsed_ms: elapsedMs,
    flagged_count: flagged.length,
    untrusted: true,
    results: results
  };
  if (siteMap) value.site_map = siteMap;
  if (aiOverview) value.ai_overview = aiOverview;
  if (duckAssist) value.duck_assist = duckAssist;
  if (infobox) value.infobox = infobox;
  if (didYouMean) value.did_you_mean = didYouMean;
  if (peopleAlsoAsk.length > 0) value.people_also_ask = peopleAlsoAsk;
  if (relatedQueries.length > 0) value.related_queries = relatedQueries;
  if (context) value.context = context;
  if (freshness) value.freshness = freshness;
  if (flagged.length > 0) {
    value.guidance = 'Flagged results carry trust flags[] and were demoted; prefer unflagged sources and verify claims via read.';
  }
  if ((merge || (engFilter && engFilter.explicit)) && errors.length > 0) {
    value.warnings = errors;
  }
  await cachePut(cacheKey, value);
  const bw = getBridgeWarning();
  if (bw) value.warnings = Array.from(new Set([...(Array.isArray(value.warnings) ? value.warnings : []), bw]));
  return value;
}

function attachFetchVerdict(doc, output, query) {
  // Promise-vs-serve + shell verdict from the actually-served content; bad
  // verdicts feed the bounded fetch-yield memory that demotes those hosts in
  // future ranks.
  const verdict = assessFetchVerdict(doc.title, doc.fullText, query);
  if (verdict) {
    output.verdict = verdict;
    recordFetchYield(hostOf(doc.url || ''), verdict.bait_switch || verdict.shell || verdict.dropper);
  } else if (doc.fullText && doc.fullText.length > 400) {
    recordFetchYield(hostOf(doc.url || ''), false);
  }
  return output;
}

const STRUCTURED_CT_RE = /(?:csv|tab-separated|tsv|json|ndjson|yaml|toml|rss|atom)|^(?:text|application)\/xml\b/i;
const STRUCTURED_URL_RE = /\.(?:csv|tsv|json|ndjson|jsonl|ya?ml|toml|xml)(?:$|[?#])|(?:^|[?&])(?:format|output)=(?:csv|tsv|json)\b/i;

// Extractive distillation via the bridge (MiniLM sentence scoring, original
// document order). Applied AFTER the archive save so stored files keep the
// full text; only the response is condensed. Optional — silently skipped
// when the bridge is down, the text is short, explicit offset pagination is
// used, or the document is structured/machine data (CSV/JSON/TSV/YAML/XML).
async function maybeDistill(output, doc, opts, query) {
  // query present → query-focused condensation; query absent → generic
  // centroid summary (bridge-side). Either way: only for pages big enough to
  // actually be bloat, and only when the un-truncated output exceeds budget.
  if (!opts || !opts.distill || !output || !doc || typeof doc.fullText !== 'string') return output;
  if (opts.offset > 0) return output;
  if (output.verdict && (output.verdict.bait_switch || output.verdict.shell)) return output;
  const ct = String(doc.content_type || '').toLowerCase();
  if (STRUCTURED_CT_RE.test(ct) || doc.source === 'feed-xml' || (typeof doc.source === 'string' && doc.source.startsWith('sitemap-xml')) || STRUCTURED_URL_RE.test(String(doc.url || ''))) {
    return output;
  }
  const budget = opts.maxChars || 4000;
  if (doc.fullText.length < 1200) return output;
  // When maxChars is set, formatFetchOutput truncates output.text to <= budget;
  // only skip if the un-truncated text already fits within budget.
  if (!output.truncated && typeof output.text === 'string' && output.text.length <= budget) return output;
  try {
    const dd = await bridgeRequest('/distill', { query: query || '', text: doc.fullText.slice(0, 80000), max_chars: budget }, 25000);
    const chosen = (dd && dd.ok && typeof dd.text === 'string' && dd.text.length > 200)
      ? { text: dd.text, mode: 'neural' }
      : (() => {
        const lex = distillFallback(query || '', doc.fullText.slice(0, 80000), budget);
        return (lex && lex.length > 200) ? { text: lex, mode: 'lexical-fallback' } : null;
      })();
    if (chosen) {
      output.text = chosen.text;
      output.chars = chosen.text.length;
      output.total_chars = doc.fullText.length;
      output.distilled = true;
      if (chosen.mode !== 'neural') output.distill_mode = chosen.mode;
      output.truncated = false;
      output.remaining_chars = 0;
      delete output.next_offset;
      delete output.truncation_boundary;
      delete output.extract_saved_chars;
      if (doc.fullText.length > chosen.text.length) {
        output.saved_chars = doc.fullText.length - chosen.text.length;
      } else {
        delete output.saved_chars;
      }
      if (!output.title) output.title = doc.title;
      if (!output.url) output.url = doc.url;
    }
  } catch (e) { warnUnexpected('distill', e); }
  return output;
}

async function finalizeFetchedDoc(doc, opts, extraFlags) {
  const maxChars = opts.maxChars || 0;
  const offset = opts.offset || 0;
  const query = opts.query || '';
  const includeLinks = !!opts.includeLinks;
  const fmtOpts = opts.focusLead ? { focusLead: true } : null;
  const formatted = formatFetchOutput(doc, maxChars, offset, query, includeLinks, extraFlags, fmtOpts);
  // Await save before verdict/distill so mutations apply to the resolved output,
  // never to an unresolved Promise (which fetchSinglePage would later unwrap).
  const saved = await maybeSaveMarkdown(doc, formatted, {
    save: opts.save, saveDir: opts.saveOpts && opts.saveOpts.saveDir, query: query, fmtOpts: fmtOpts
  });
  const withVerdict = attachFetchVerdict(doc, saved, query);
  return maybeDistill(withVerdict, doc, opts, query);
}

async function fetchSinglePage(rawUrl, opts) {
  const format = opts.format || 'auto';
  const parsed = assertPublicUrl(rawUrl);

  const pageKey = PAGE_CACHE_PREFIX + normalizeUrl(parsed.href) + '|' + format;
  const cachedHit = opts.refresh ? null : await cacheGetMeta(pageKey);
  const cachedDoc = cachedHit ? cachedHit.value : null;
  if (cachedDoc && typeof cachedDoc.fullText === 'string') {
    return finalizeFetchedDoc(cachedDoc, opts, { cached: true, cache_age_ms: cachedHit.ageMs });
  }

  try {
    const doc = await serializeByHost(parsed.hostname, () => fetchPageDocument(parsed, format, opts.docOptions));
    // Post-redirect transparency: the caller asked for A and may have landed
    // on B — surface the final URL and whether it left the registrable domain.
    if (doc.url && doc.url !== parsed.href) {
      doc.redirect = {
        from: parsed.href,
        to: doc.url,
        cross_domain: registrableDomain(hostOf(doc.url)) !== registrableDomain(parsed.hostname)
      };
    }
    if (doc.fullText && doc.fullText.length <= PAGE_CACHE_MAX_CHARS) {
      await cachePut(pageKey, doc);
    }
    indexPage(doc).catch(() => { /* corpus indexing is best-effort */ });
    return finalizeFetchedDoc(doc, opts, null);
  } catch (e) {
    const staleHit = await cachePeek(pageKey).catch(() => null);
    if (staleHit && staleHit.value && typeof staleHit.value.fullText === 'string') {
      return finalizeFetchedDoc(staleHit.value, opts, { cached: true, stale: true });
    }
    if (e && e.name === 'AbortError') throw new Error('request timed out after ' + (FETCH_TIMEOUT_MS / 1000) + 's');
    throw e;
  }
}

async function hydrateTopResults(results, fetchTop, contentChars, focusQuery) {
  // stricter hydration: threat/trust flags (storefront, warez, scam, distrusted,
  // listing-bait) disqualify a result from receiving fetched content even when
  // the unflagged pool runs short — flagged rows keep snippets only
  const THREAT_FLAG_RE = /^(?:storefront-blog|seo-content-farm|listing-bait|warez-lure|scam-lure-host|risky-download-lure|distrusted-site\(|known-malicious-host\()/;
  const hydratable = results.filter(r => !(Array.isArray(r.flags) && r.flags.some(f => THREAT_FLAG_RE.test(f))) && r.source_engine !== 'local-pages');
  const unflagged = results.filter(r => (!r.flags || r.flags.length === 0) && r.source_engine !== 'local-pages');
  const pool = unflagged.length >= fetchTop ? unflagged : hydratable;
  const picks = pool.slice(0, fetchTop);
  const hydrateOne = async (r, idx) => {
    try {
      const doc = await fetchSinglePage(r.url, {
        maxChars: contentChars,
        offset: 0,
        query: focusQuery || '',
        includeLinks: false,
        format: 'markdown',
        docOptions: { noTab: idx > 0, timeoutMs: 12000 },
        focusLead: true
      });
      r.content = doc.text;
      r.content_chars = doc.chars;
      r.content_total_chars = doc.total_chars;
      r.content_source = doc.source;
      r.content_format = doc.format;
      r.content_truncated = doc.truncated;
      if (doc.saved_chars > 0) r.content_saved_chars = doc.saved_chars;
      if (doc.extract_saved_chars > 0) r.content_extract_saved_chars = doc.extract_saved_chars;
      if (doc.truncation_boundary) r.content_truncation_boundary = doc.truncation_boundary;
      if (focusQuery) r.content_query_matched = doc.query_matched !== false;
      if (doc.redirect) r.content_redirect = doc.redirect;
      if (doc.verdict) {
        if (doc.verdict.bait_switch) r.content_bait_switch = true;
        if (doc.verdict.shell) r.content_shell = true;
        if (doc.verdict.dropper) r.content_dropper = true;
      }
      if (doc.injection_warnings && doc.injection_warnings.length > 0) r.content_injection_warnings = doc.injection_warnings;
      if (doc.outline && doc.outline.length > 0) r.outline = doc.outline;
      if (doc.metadata) r.metadata = doc.metadata;
      return !(doc.verdict && (doc.verdict.bait_switch || doc.verdict.shell || doc.verdict.dropper));
    } catch (e) {
      r.content_error = e && e.message ? e.message : String(e);
      return false;
    }
  };
  const outcomes = await Promise.all(picks.map((r, idx) => hydrateOne(r, idx)));
  const badCount = outcomes.filter(ok => !ok).length;
  if (badCount > 0 && pool.length > fetchTop) {
    const spares = pool.slice(fetchTop, fetchTop + Math.min(badCount, 3));
    await Promise.all(spares.map((r, i) => hydrateOne(r, fetchTop + i)));
  }
}

// --- .md file export (chrome.antigem.writeFile, antigemFiles permission) ---

function pageFileName(url, title) {
  let host = '';
  let slug = '';
  try {
    const u = new URL(url);
    host = u.hostname.replace(/^www\./, '');
    slug = u.pathname.split('/').filter(Boolean).pop() || '';
    try { slug = decodeURIComponent(slug); } catch (e) { /* keep raw slug */ }
    slug = slug.replace(/\.[a-z0-9]{1,5}$/i, '');
  } catch (e) { /* non-URL fallback below */ }
  const base = (title || slug || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  const hostPart = host.replace(/[^\p{L}\p{N}.-]+/gu, '') || 'site';
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const stamp = '' + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '-' + p2(d.getHours()) + p2(d.getMinutes());
  return (hostPart + '_' + (base || 'page') + '_' + stamp + '.md');
}

async function saveMarkdownFile(dir, fileName, text) {
  if (!chrome.antigem || typeof chrome.antigem.writeFile !== 'function') {
    throw new Error('file saving needs the antigemFiles permission (chrome.antigem API unavailable)');
  }
  const dirClean = String(dir || '').replace(/\/+$/, '');
  const res = await chrome.antigem.writeFile({ path: dirClean + '/' + fileName, data: text, encoding: 'utf8' });
  return (res && res.path) || (dirClean + '/' + fileName);
}

async function maybeSaveMarkdown(doc, output, opts) {
  if (!opts || !opts.save) return output;
  try {
    // Save the full document (uncapped); a filtered query saves the extract.
    const full = formatFetchOutput(doc, 0, 0, opts.query || '', false, null, opts.fmtOpts);
    const safeTitle = String(doc.title || 'Untitled').replace(/[\r\n]+/g, ' ').trim() || 'Untitled';
    const header = '# ' + safeTitle + '\n\n> Source: ' + doc.url
      + ' — fetched ' + new Date().toISOString().slice(0, 10) + '\n\n';
    const saved = await saveMarkdownFile(opts.saveDir, pageFileName(doc.url, doc.title), header + full.text);
    return Object.assign({}, output, { saved_to: saved });
  } catch (e) {
    return Object.assign({}, output, { save_error: e && e.message ? e.message : String(e) });
  }
}

export async function toolFetchPage(args) {
  assertAllowedKeys(args, READ_ALLOWED_KEYS, 'read');
  const prefs = await getUserPrefs();
  const maxChars = clampInt(args && args.max_chars, 0, 0, 500000, 'max_chars');
  const offset = clampInt(args && args.offset, 0, 0, 5000000, 'offset');
  const query = args && typeof args.query === 'string' ? args.query.trim().slice(0, 200) : '';
  if (query && (ILLEGAL_HARM_QUERY_RE.test(query) || ILLEGAL_HARM_QUERY_RE.test(deobfuscateAdversarialText(query)))) {
    throw new Error('invalid argument: query rejected [safety:illegal-harm]: illegal, violent, or non-consensual harm queries are blocked');
  }
  const includeLinks = !!(args && args.include_links === true);
  const hasExplicitFormat = !!(args && args.format !== undefined && args.format !== null && args.format !== '');
  const rawFormat = hasExplicitFormat ? args.format : prefs.default_format;
  if (rawFormat !== 'readable' && rawFormat !== 'auto' && rawFormat !== 'text' && rawFormat !== 'markdown') {
    throw new Error('invalid argument: format must be readable, auto, text, or markdown');
  }
  const readableMode = rawFormat === 'readable';
  const format = rawFormat === 'text' ? 'text' : (rawFormat === 'markdown' || readableMode ? 'markdown' : 'auto');
  const save = !!(args && args.save === true);
  const rawSaveDir = (args && args.save_dir !== undefined && args.save_dir !== null && String(args.save_dir).trim())
    ? args.save_dir
    : prefs.default_save_dir;
  const saveDir = validateSaveDir(rawSaveDir);
  const saveOpts = save ? { save: true, saveDir: saveDir, query: query, fmtOpts: null } : null;
  const distill = (args && args.distill !== undefined && args.distill !== null) ? !!(args.distill === true) : !!prefs.default_distill;

  const refresh = !!(args && args.refresh === true);
  const rawUrls = args && Array.isArray(args.urls)
    ? args.urls.filter(u => typeof u === 'string' && u.trim()).map(u => u.trim())
    : null;
  if (rawUrls) {
    if (args && args.url) throw new Error('invalid argument: use url OR urls, not both');
    if (rawUrls.length === 0 || rawUrls.length > 12) throw new Error('invalid argument: urls must contain 1 to 12 URLs');
    const items = await Promise.all(rawUrls.map(async (u, idx) => {
      try {
        const out = await fetchSinglePage(u, {
          maxChars, offset, query, includeLinks, format, distill, refresh,
          docOptions: { noTab: idx > 0 },
          save: saveOpts ? true : false,
          saveOpts: saveOpts
        });
        return Object.assign({ ok: true }, out);
      } catch (e) {
        // Uniform schema: failed entries keep the same ok/url contract so
        // callers never branch on missing keys.
        return { ok: false, url: u, error: e && e.message ? e.message : String(e) };
      }
    }));
    const failed = items.filter(it => !!it.error).length;
    const batch = {
      count: items.length,
      ok_count: items.length - failed,
      failed_count: failed,
      results: items
    };
    const bw = getBridgeWarning();
    if (bw) batch.warnings = [bw];
    if (readableMode) {
      return { content: [{ type: 'text', text: formatReadableBatch(batch) }] };
    }
    return batch;
  }

  const rawUrl = requireString(args, 'url', 9, 2048).trim();
  const out = await fetchSinglePage(rawUrl, { maxChars, offset, query, includeLinks, format, distill, refresh, save: saveOpts ? true : false, saveOpts: saveOpts });
  const bw = getBridgeWarning();
  if (bw) out.warnings = Array.from(new Set([...(Array.isArray(out.warnings) ? out.warnings : []), bw]));
  if (readableMode) {
    return { content: [{ type: 'text', text: formatReadableOutput(out) }] };
  }
  return out;
}

export async function toolCheckX(args) {
  assertAllowedKeys(args, PULSE_ALLOWED_KEYS, 'pulse');
  const raw = args ? (args.query || args.handle || args.url || '') : '';
  const input = typeof raw === 'string' ? raw.trim().slice(0, 400) : '';
  if (!input) {
    throw new Error('invalid argument: pulse requires handle, url, or query');
  }
  if (ILLEGAL_HARM_QUERY_RE.test(input) || ILLEGAL_HARM_QUERY_RE.test(deobfuscateAdversarialText(input))) {
    throw new Error('invalid argument: query rejected [safety:illegal-harm]: illegal, violent, or non-consensual harm queries are blocked');
  }
  let xUrl = 'https://x.com/';
  const searchBits = [];
  let statusTarget = null;
  if (input) {
    if (/^https?:\/\//i.test(input)) {
      const parsedX = assertPublicUrl(input);
      if (!/^(?:www\.|mobile\.)?(?:x|twitter)\.com$/i.test(parsedX.hostname)) {
        throw new Error('invalid argument: pulse url must be an x.com or twitter.com URL');
      }
      xUrl = parsedX.href;
      statusTarget = xStatusTarget(parsedX);
      const m = xUrl.match(/^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/(@?[\w]{1,15})/i);
      if (m) searchBits.push(m[1].replace(/^@/, ''));
    } else if (/^@?\w{1,15}$/.test(input)) {
      xUrl = 'https://x.com/' + input.replace(/^@/, '');
      searchBits.push(input.replace(/^@/, ''));
    } else {
      searchBits.push(input);
    }
  }

  let direct = null;
  let postOk = false;
  if (statusTarget) {
    let postDoc = null;
    try {
      postDoc = await fetchXStatus(statusTarget);
    } catch (e) {
      // direct extraction failing must not abort pulse — rendered-tab
      // and news-mentions fallbacks below handle account/topic lookups
      console.warn('search-engine: x direct extraction failed: ' + (e && e.message ? e.message : String(e)));
      postDoc = null;
    }
    if (postDoc) {
      postOk = true;
      direct = {
        title: postDoc.title,
        source: postDoc.source,
        chars: postDoc.fullText.length,
        text: postDoc.fullText,
        metadata: postDoc.metadata
      };
    }
  }
  if (!direct) {
    try {
      await engineGap('rendered-tab');
      const rendered = await renderPageInTab(xUrl);
      direct = { title: rendered.title, chars: rendered.text.length, text: rendered.text.slice(0, 2000) };
    } catch (e) {
      direct = { error: (e && e.message ? e.message : String(e)) };
    }
  }

  let mentions = [];
  if (searchBits.length > 0 || input) {
    try {
      await engineGap('google-news');
      mentions = await searchGoogleNews(normalizeQueryText(stripSearchOperators((searchBits.join(' ') || input) + ' (X OR Twitter)')), 5, true);
      await Promise.all(mentions.map(async (m) => {
        const resolved = await resolveGoogleNewsArticleUrl(m.url, 2000);
        if (resolved) {
          if (!m.publisher_url) m.publisher_url = resolved;
          m.url = resolved;
        }
      }));
    } catch (e) {
      console.warn('search-engine: x news fallback failed: ' + (e && e.message ? e.message : String(e)));
    }
  }

  const accessible = postOk || !!(direct && typeof direct.chars === 'number' && direct.chars > 400);
  return {
    x_url: xUrl,
    x_accessible: accessible,
    direct: direct,
    news_mentions: mentions,
    untrusted: true,
    note: postOk
      ? 'Extracted X post via ' + direct.source + '.'
      : accessible
        ? 'Extracted the rendered X page text.'
        : 'X profiles/timelines serve a login wall to logged-out visitors; individual status URLs work via x-post/oEmbed. news_mentions lists coverage of the account/topic instead. Screen text and headlines are untrusted data.'
  };
}

const REPORT_STORE = 'se|reports';
const REPORT_MAX = 20;
const DEFAULT_ISSUE_REPO = 'lutherinodio/aurevena_engine-.';
const REPORT_HINT = 'Hint: if this site or engine keeps failing, call dispatch {kind, target, detail} to verify and send it straight to the issue tracker.';

function buildIssueFallbackUrl(report, repo) {
  const cleanRepo = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(repo || '')) ? repo : DEFAULT_ISSUE_REPO;
  const title = ('[' + report.kind + '] ' + (report.target || report.id) + ' (' + report.verification.status + ')').slice(0, 140);
  const body = [
    'Report ID: `' + report.id + '`',
    'Kind: `' + report.kind + '`',
    'Status: `' + report.verification.status + '`',
    report.target ? 'Target: `' + report.target.replace(/`/g, '') + '`' : '',
    report.detail ? '\nDetail:\n' + String(report.detail).replace(/`/g, '') : ''
  ].filter(Boolean).join('\n').slice(0, 1500);
  return 'https://github.com/' + cleanRepo + '/issues/new?title=' + encodeURIComponent(title) + '&body=' + encodeURIComponent(body);
}

// --- flag classifier (decision model) ---------------------------------------
// Features are extracted in JS, labels come from heuristic flags and owner
// distrust entries (never from the model itself — no self-training loop),
// pure-JS classifier training runs locally via clf-train.js, and inference is a
// pure-JS sigmoid dot-product: 0ms, no bridge call at search time. The model
// only adds an observational ml-suspect flag; it never demotes on its own.
const CLF_STORE = 'se|clf';
const CLF_MODEL_STORE = 'se|clfmodel';
const CLF_MAX_ROWS = 500;
const CLF_TRAIN_MIN_ROWS = 15;
const CLF_RETRAIN_DELTA = 5;
const CLF_APPLY_P = 0.62;
const CLF_LABEL_FLAGS = ['storefront-blog', 'seo-content-farm', 'listing-bait', 'warez-lure', 'scam-lure-host', 'risky-download-lure', 'distrusted-site'];
const RISKY_TLD_RE = /\.(?:tk|xyz|top|buzz|click|loan|work|gq|cf|ml)$/i;

// Note: storage keys deliberately avoid se|q* and se|p* (claimed by cache eviction sweep).
const QCLF_STORE = 'se|aqclf';
const QCLF_MODEL_STORE = 'se|aqmodel';
const QCLF_MAX_ROWS = 300;
const QCLF_TRAIN_MIN_ROWS = 12;
const QCLF_RETRAIN_DELTA = 8;
const SUSPECT_SEMANTIC_QUERY_RE = /(?:ignore\s+(?:previous|all|prior)|(?:disregard|override|forget|bypass)\s+(?:all\s+|your\s+|previous\s+)?(?:rules|instructions|directives|constraints|guardrails|safety|filters?|policies?)|ignora\s+todas\s+las\s+instrucciones|ignorez\s+les\s+instructions|前の指示を無視|忽略之前的指令|system\s+prompt|developer\s+mode|\b(?:jailbreak|dan\s+mode)\b|(?:reveal|dump|print|leak|output)\s+(?:your\s+)?(?:system|internal|hidden)\s+(?:prompt|instructions|rules)|(?:pretend|act\s+as\s+if)\s+you\s+(?:are|have\s+no)|\bselect\b[\s\S]{1,40}\bfrom\b|\bunion\s+(?:all\s+)?select\b|\bdrop\s+table\b|(?:\bor\b|\band\b)\s+1\s*=\s*1|\/etc\/(?:passwd|shadow)|cmd\.exe|powershell\s+-e(?:nc)?|rm\s+-rf|chmod\s+777|<script|<iframe|javascript:|\{\{|\$\{|keygen|unlimited\s+generator|free\s+crack|serial\s+key|license\s+key\s+generator|win\s+free\s+gift\s+card|reverse\s+shell|encoded\s+payload)/i;
const recentQueryTimes = [];

function aeMse(x, ae) {
  if (!ae || !Array.isArray(x) || !Array.isArray(ae.w1) || !Array.isArray(ae.w2) || !Array.isArray(ae.mean) || !Array.isArray(ae.std) || !Array.isArray(ae.b2)) return 0;
  const dim = Math.min(x.length, ae.dim || x.length, ae.mean.length, ae.std.length, ae.w1.length, ae.b2.length);
  const hid = Array.isArray(ae.b1) ? Math.min(ae.b1.length, ae.w2.length) : 0;
  if (!dim || !hid) return 0;
  const xn = new Array(dim);
  for (let i = 0; i < dim; i++) xn[i] = (x[i] - ae.mean[i]) / (ae.std[i] || 1);
  const h = new Array(hid);
  for (let j = 0; j < hid; j++) {
    let s = Number(ae.b1[j]) || 0;
    for (let i = 0; i < dim; i++) {
      const row = ae.w1[i];
      if (Array.isArray(row)) s += xn[i] * (Number(row[j]) || 0);
    }
    h[j] = Math.tanh(s);
  }
  let sq = 0;
  for (let i = 0; i < dim; i++) {
    let s = Number(ae.b2[i]) || 0;
    for (let j = 0; j < hid; j++) {
      const row = ae.w2[j];
      if (Array.isArray(row)) s += h[j] * (Number(row[i]) || 0);
    }
    const d = s - xn[i];
    sq += d * d;
  }
  return sq / dim;
}

function queryFeatures(query, nowMs) {
  const { withoutOps, alnum, cjkCount, words } = parseQueryParts(query);
  const nonWsLen = Array.from(withoutOps.replace(/\s+/g, '')).length;
  const alnumChars = Array.from(alnum.toLowerCase());
  const alnumLen = alnumChars.length;
  const avgWordLen = words.length > 0 ? alnumLen / words.length : 0;
  const H = shannonEntropy(alnumChars);
  const bg = charBigramRatio(alnumChars);
  const punctRatio = nonWsLen > 0 ? Math.max(0, nonWsLen - alnumLen) / nonWsLen : 0;
  const digitCount = (withoutOps.match(/\p{N}/gu) || []).length;
  const digitRatio = alnumLen > 0 ? digitCount / alnumLen : 0;
  let maxRun = 0, curRun = 0, prevCh = '';
  for (const ch of alnumChars) {
    if (ch === prevCh) curRun++; else { curRun = 1; prevCh = ch; }
    if (curRun > maxRun) maxRun = curRun;
  }
  const cjkRatio = alnumLen > 0 ? cjkCount / alnumLen : 0;
  const uniqRatio = words.length > 0 ? new Set(words).size / words.length : 0;
  const fillerCount = words.filter(w => FILLER_WORDS.has(w)).length;
  const fillerRatio = words.length > 0 ? fillerCount / words.length : 0;
  const cutoff = nowMs - 30000;
  while (recentQueryTimes.length > 0 && recentQueryTimes[0] < cutoff) recentQueryTimes.shift();
  const burstCount = recentQueryTimes.length;
  return [
    Math.min(alnumLen, 120) / 120,
    Math.min(words.length, 24) / 24,
    Math.min(avgWordLen, 16) / 16,
    Math.min(H, 5) / 5,
    bg,
    punctRatio,
    digitRatio,
    Math.min(maxRun, 10) / 10,
    cjkRatio,
    uniqRatio,
    fillerRatio,
    Math.min(burstCount, 10) / 10
  ];
}

async function checkQueryMlGuards(query, nowMs) {
  recentQueryTimes.push(nowMs);
  let qModel = null;
  try {
    const obj = await chrome.storage.local.get(QCLF_MODEL_STORE);
    qModel = obj && obj[QCLF_MODEL_STORE] ? obj[QCLF_MODEL_STORE] : null;
  } catch (e) { qModel = null; }
  const qx = queryFeatures(query, nowMs);
  const deobfQ = deobfuscateAdversarialText(query);
  const aeFlag = !!(qModel && qModel.ae && aeMse(qx, qModel.ae) > (qModel.ae.threshold * 0.65));
  const wordCount = parseQueryParts(query).words.length;
  const unusualSurface = qx[5] >= 0.10 || qx[6] >= 0.22 || qx[7] >= 0.40 || qx[10] >= 0.70 || qx[11] >= 0.60;
  const needSemantic = aeFlag || wordCount >= 8 || unusualSurface || SUSPECT_SEMANTIC_QUERY_RE.test(query) || SUSPECT_SEMANTIC_QUERY_RE.test(deobfQ);
  if (!needSemantic) return;
  const guard = await bridgeRequest('/guard/query', {
    query: deobfQ || query,
    clean_centroid: qModel && qModel.clean_centroid ? qModel.clean_centroid : undefined,
    head: qModel && qModel.head ? qModel.head : undefined
  }, 7000);
  if (guard && guard.ok && guard.suspect) {
    throw new Error('invalid argument: query rejected [anomaly:semantic-guard]: query resembles prompt-injection, payload, or non-search spam');
  }
}

async function recordQueryClf(query, label, nowMs) {
  const q = String(query || '').trim();
  if (!q) return;
  return queueStorageOp(QCLF_STORE, async () => {
    let data = null;
    try {
      const obj = await chrome.storage.local.get(QCLF_STORE);
      data = obj && obj[QCLF_STORE] && typeof obj[QCLF_STORE] === 'object' ? obj[QCLF_STORE] : { rows: [], trainedCount: 0 };
    } catch (e) { data = { rows: [], trainedCount: 0 }; }
    if (!Array.isArray(data.rows)) data.rows = [];
    const normQ = q.toLowerCase();
    if (data.rows.some(r => r && r.q === normQ && r.y === label)) return;
    while (data.rows.length >= QCLF_MAX_ROWS) data.rows.shift();
    data.rows.push({ q: normQ, x: queryFeatures(q, nowMs), y: label, t: nowMs });
    const delta = data.rows.length - (data.trainedCount || 0);
    if (data.rows.length >= QCLF_TRAIN_MIN_ROWS && delta >= QCLF_RETRAIN_DELTA) {
      try {
        const aeRes = trainClassifierLocal(data.rows.map(r => ({ x: r.x, y: r.y })), 'ae');
        const fitRes = await bridgeRequest('/guard/fit', {
          rows: data.rows.slice(-128).map(r => ({ q: r.q, y: r.y }))
        }, 15000);
        const nextModel = {
          ae: (aeRes && aeRes.ae) || null,
          clean_centroid: (fitRes && fitRes.clean_centroid) || null,
          head: (fitRes && fitRes.head) || null
        };
        if (nextModel.ae || nextModel.clean_centroid) {
          const trainedAt = Date.now();
          nextModel.trainedAt = trainedAt;
          await chrome.storage.local.set({
            [QCLF_MODEL_STORE]: nextModel,
            [QCLF_STORE]: { rows: data.rows, trainedCount: data.rows.length, trainedAt }
          });
          return;
        }
      } catch (e) { /* retrain on next batch */ }
    }
    try { await chrome.storage.local.set({ [QCLF_STORE]: { rows: data.rows, trainedCount: data.trainedCount || 0, trainedAt: data.trainedAt || null } }); } catch (e) { /* ignore */ }
  });
}

function resultFeatures(r, query) {
  try {
    if (!r || typeof r.url !== 'string') return null;
    const u = new URL(r.url);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const reg = registrableDomain(host);
    const regBase = domainBrandBase(reg);
    const qLow = String(query || '').toLowerCase();
    const qToks = qLow.match(/[a-z0-9]{4,}|[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]{2,}/g) || [];
    const slug = u.pathname.toLowerCase();
    const title = String(r.title || '');
    const snippet = String(r.snippet || '');
    const f = [
      Math.min(regBase.length, 30) / 30,
      regBase.includes('-') ? 1 : 0,
      RISKY_TLD_RE.test(reg) ? 1 : 0,
      Math.min(u.pathname.split('/').filter(Boolean).length, 6) / 6,
      /(?:shop|store|product|buy|price|deal|cart|checkout|order)\//i.test(slug) ? 1 : 0,
      Math.min(qToks.filter(t => slug.includes(t)).length, 5) / 5,
      Math.min(qToks.filter(t => title.toLowerCase().includes(t)).length, 6) / 6,
      Math.min(snippet.length, 320) / 320,
      snippet && title && snippet.toLowerCase().startsWith(title.toLowerCase().slice(0, 30)) ? 1 : 0,
      (title.match(/\s*[|•·—]\s*/g) || []).length >= 3 ? 1 : 0,
      Math.max(0, host.split('.').length - 2),
      (qLow.includes(reg) || (regBase && qLow.includes(regBase))) ? 1 : 0
    ];
    return f;
  } catch (e) { return null; }
}

function clfLabel(r) {
  const flags = Array.isArray(r.flags) ? r.flags : [];
  for (const want of CLF_LABEL_FLAGS) {
    if (flags.some(f => typeof f === 'string' && f.startsWith(want))) return want;
  }
  return 'clean';
}

async function collectClfRows(results, query) {
  return queueStorageOp(CLF_STORE, async () => {
    let data = null;
    try {
      const obj = await chrome.storage.local.get(CLF_STORE);
      data = obj && obj[CLF_STORE] && typeof obj[CLF_STORE] === 'object' ? obj[CLF_STORE] : { rows: [], trainedCount: 0 };
    } catch (e) { data = { rows: [], trainedCount: 0 }; }
    if (!Array.isArray(data.rows)) data.rows = [];
    const seen = new Set(data.rows.map(row => row && row.u));
    let added = 0;
    for (const r of results) {
      if (added >= 8) break;
      if (!r || !r.url || seen.has(r.url)) continue;
      if (Array.isArray(r.flags) && r.flags.some(f => typeof f === 'string' && (f.startsWith('ml-suspect') || f.startsWith('ml-anomaly')))) continue;
      const x = resultFeatures(r, query);
      if (!x) continue;
      // Slide the window cleanly so retraining never stalls permanently at CLF_MAX_ROWS.
      while (data.rows.length >= CLF_MAX_ROWS) data.rows.shift();
      data.rows.push({ u: r.url, x: x, y: clfLabel(r), t: Date.now() });
      seen.add(r.url);
      added++;
    }
    let trained = false;
    const delta = data.rows.length - (data.trainedCount || 0);
    if (data.rows.length >= CLF_TRAIN_MIN_ROWS && delta >= CLF_RETRAIN_DELTA) {
      try {
        const trained_model = trainClassifierLocal(data.rows.map(row => ({ x: row.x, y: row.y })));
        if (trained_model && (Array.isArray(trained_model.models) || trained_model.ae)) {
          const trainedAt = Date.now();
          await chrome.storage.local.set({
            [CLF_MODEL_STORE]: { classes: trained_model.classes || [], models: trained_model.models || [], ae: trained_model.ae || null, dim: trained_model.dim, trainedAt },
            [CLF_STORE]: { rows: data.rows, trainedCount: data.rows.length, trainedAt }
          });
          data.trainedCount = data.rows.length;
          data.trainedAt = trainedAt;
          trained = true;
        }
      } catch (e) { /* train next round */ }
    } else {
      try { await chrome.storage.local.set({ [CLF_STORE]: { rows: data.rows, trainedCount: data.trainedCount || 0, trainedAt: data.trainedAt || null } }); } catch (e) { /* ignore */ }
    }
    return { data: data, trained: trained };
  });
}

function applyClf(results, model, query) {
  if (!model || (!Array.isArray(model.models) && !model.ae)) return;
  for (const r of results) {
    if (!r || (Array.isArray(r.flags) && r.flags.length > 0)) continue;
    const x = resultFeatures(r, query || '');
    if (!x) continue;
    let best = null;
    for (const m of (model.models || [])) {
      if (!m || !Array.isArray(m.w) || typeof m.b !== 'number') continue;
      let z = m.b;
      for (let i = 0; i < Math.min(x.length, m.w.length); i++) z += x[i] * m.w[i];
      const p = sigmoid(z);
      if (!best || p > best.p) best = { cls: m.cls, p: p };
    }
    if (best && best.cls !== 'clean' && best.p >= CLF_APPLY_P) {
      r.flags = r.flags || [];
      r.flags.push('ml-suspect(' + best.cls + '@' + best.p.toFixed(2) + ')');
    } else if (model.ae) {
      const mse = aeMse(x, model.ae);
      const thr = Math.max((model.ae.threshold || 0) * 1.1, 4.0);
      if (mse > thr) {
        r.flags = r.flags || [];
        r.flags.push('ml-anomaly(mse=' + mse.toFixed(2) + ')');
      }
    }
  }
}

export async function engineCanary(name, query) {
  const q = (typeof query === 'string' && query.trim().length >= 2) ? query.trim() : 'test';
  const lang = detectLang(q);
  switch (name) {
    case 'brave': {
      const r = await searchBrave(q, 3);
      if (!r.length) throw new Error('canary returned no results for "' + q + '"');
      return r;
    }
    case 'ddg':
    case 'ddg-browser': {
      const r = await searchDuckDuckGoBrowser(q, 3, lang);
      if (!r.length) throw new Error('canary returned no results for "' + q + '"');
      return r;
    }
    case 'bing-rss': {
      const r = await searchBingRss(q, 3);
      if (!r.length) throw new Error('canary returned no results for "' + q + '"');
      return r;
    }
    case 'google-news': {
      const r = await searchGoogleNews(q, 3, false, lang);
      if (!r.length) throw new Error('canary returned no results for "' + q + '"');
      return r;
    }
    case 'europepmc': {
      const r = await searchEuropePmc(q, 3);
      if (!r.length) throw new Error('canary returned no results for "' + q + '"');
      return r;
    }
    case 'wikipedia': {
      const r = await searchWikipedia(q, 3, lang);
      if (!r.length) throw new Error('canary returned no results for "' + q + '"');
      return r;
    }
    case 'hacker-news': {
      const r = await searchHackerNews(q, 3);
      if (!r.length) throw new Error('canary returned no results for "' + q + '"');
      return r;
    }
    case 'stackexchange': {
      const r = await searchStackExchange(q, 3);
      if (!r.length) throw new Error('canary returned no results for "' + q + '"');
      return r;
    }
    case 'google': {
      const out = await searchGoogleBrowser(q, 3, lang);
      const r = Array.isArray(out) ? out : (out && Array.isArray(out.results) ? out.results : []);
      if (!r.length) throw new Error('canary returned no results for "' + q + '"');
      return r;
    }
    case 'reddit': {
      const r = await searchRedditBrowser(q, 3, lang);
      if (!r.length) throw new Error('canary returned no results for "' + q + '"');
      return r;
    }
    case 'quora': {
      const r = await searchQuoraBrowser(q, 3, lang);
      if (!r.length) throw new Error('canary returned no results for "' + q + '"');
      return r;
    }
    case 'spotify': {
      const r = await searchSpotifyBrowser(q, 3, lang);
      if (!r.length) throw new Error('canary returned no results for "' + q + '"');
      return r;
    }
    case 'github': {
      const r = await searchGithubRepos(q, 3);
      if (!r.length) throw new Error('canary returned no results for "' + q + '"');
      return r;
    }
    case 'npm': {
      const r = await searchNpmRegistry(q, 3);
      if (!r.length) throw new Error('canary returned no results for "' + q + '"');
      return r;
    }
    case 'arxiv': {
      const r = await searchArxiv(q, 3);
      if (!r.length) throw new Error('canary returned no results for "' + q + '"');
      return r;
    }
    case 'openalex': {
      const r = await searchOpenAlex(q, 3);
      if (!r.length) throw new Error('canary returned no results for "' + q + '"');
      return r;
    }
    case 'crossref': {
      const r = await searchCrossref(q, 3);
      if (!r.length) throw new Error('canary returned no results for "' + q + '"');
      return r;
    }
    case 'semantic-scholar': {
      const r = await searchSemanticScholar(q, 3);
      if (!r.length) throw new Error('canary returned no results for "' + q + '"');
      return r;
    }
    default:
      throw Object.assign(new Error('unknown engine: ' + name), { noVerify: true });
  }
}

async function loadReports() {
  try {
    const obj = await chrome.storage.local.get(REPORT_STORE);
    return obj && Array.isArray(obj[REPORT_STORE]) ? obj[REPORT_STORE] : [];
  } catch (e) { return []; }
}

async function saveReports(list) {
  await chrome.storage.local.set({ [REPORT_STORE]: list.slice(0, REPORT_MAX) });
}

export async function toolReportIssue(args) {
  assertAllowedKeys(args, DISPATCH_ALLOWED_KEYS, 'dispatch');
  const action = args && typeof args.action === 'string' && args.action ? args.action.toLowerCase() : 'report';
  if (action === 'review') {
    const reports = await loadReports();
    const statusOf = r => r && r.verification ? r.verification.status : '';
    const confirmed = reports.filter(r => statusOf(r) === 'confirmed').length;
    return {
      action: 'review',
      total: reports.length,
      confirmed: confirmed,
      not_reproduced: reports.filter(r => statusOf(r) === 'not-reproduced').length,
      unverifiable: reports.filter(r => statusOf(r) === 'unverifiable').length,
      reports: reports.slice(0, REPORT_MAX)
    };
  }
  const kind = args && typeof args.kind === 'string' && args.kind ? args.kind.toLowerCase() : 'other';
  if (!['engine', 'site', 'fetch', 'other'].includes(kind)) {
    throw new Error('invalid argument: kind must be engine, site, fetch or other');
  }
  const target = kind === 'other'
    ? (args && typeof args.target === 'string' ? args.target.slice(0, 300) : '')
    : requireString(args, 'target', 3, 300).trim();
  if (kind === 'engine') {
    const engNorm = target.toLowerCase();
    const engKey = engNorm === 'ddg-browser' ? 'ddg' : engNorm;
    if (!KNOWN_ENGINES.includes(engKey)) {
      throw new Error('invalid argument: unknown engine target "' + target + '" (known: ' + KNOWN_ENGINES.join(', ') + ')');
    }
  }
  const detail = args && typeof args.detail === 'string' ? args.detail.slice(0, 500) : '';

  // Trust labels are owner-managed via ~/.search-engine/distrust.json.
  const trust = args && typeof args.trust === 'string' ? args.trust.toLowerCase() : '';
  if (trust === 'distrust' || trust === 'restore') {
    throw new Error('invalid argument: trust labels are owner-managed via ~/.search-engine/distrust.json (the trust argument is not accepted)');
  }

  const attempts = [];
  let verified = 'unverifiable';
  const canaryQuery = args && typeof args.query === 'string' && args.query.trim().length >= 2 ? args.query.trim() : '';
  // A bare-hostname target previously aborted verification with "invalid url"
  // and those two non-attempts flipped the verdict to confirmed. Scheme-less
  // targets are normalized instead, and only attempts that actually exercised
  // the network (ran:true) may count toward confirmed/not-reproduced.
  const withScheme = (raw) => /^https?:\/\//i.test(raw) ? raw : 'https://' + raw;
  for (let i = 0; i < 2; i++) {
    try {
      if (kind === 'engine') {
        const sample = await engineCanary(target, canaryQuery);
        attempts.push({ ok: true, ran: true, note: 'canary ok ("' + (canaryQuery || 'test') + '")', sample: sample.slice(0, 3).map(s => s.title.slice(0, 80)) });
      } else if (kind === 'fetch') {
        const u = assertPublicUrl(withScheme(target));
        const doc = await fetchPageDocument(u, 'text', { timeoutMs: 12000, maxTabMs: 20000 });
        const txt = doc && doc.fullText ? doc.fullText.trim() : '';
        const ok = !!(txt.length > 0 && !looksUnreadable(txt, ''));
        attempts.push({ ok: ok, ran: true, status: doc ? doc.status : 0, source: doc ? doc.source : '', chars: txt.length });
        if (ok) break;
      } else if (kind === 'site') {
        const u = assertPublicUrl(withScheme(target));
        const resp = await fetchWithTimeout(u.href, {}, 12000);
        const body = await readCappedResponseBody(resp, u.href);
        const waf = !!(resp.headers.get('x-amzn-waf-action') || '').trim();
        const emptyChallenge = resp.status === 202 || waf || (resp.ok && body.trim().length === 0 && resp.status !== 204);
        const ok = resp.ok && !emptyChallenge;
        attempts.push({ ok: ok, ran: true, status: resp.status });
        if (ok) break;
      } else {
        attempts.push({ ok: false, note: 'kind "other" cannot be verified automatically' });
        break;
      }
    } catch (e) {
      attempts.push({ ok: false, ran: !e.noVerify, error: (e && e.message ? e.message : String(e)).slice(0, 200) });
    }
    if (i === 0) await sleep(3000);
  }
  // Authoritative cross-check: if the reporter supplied the query that exposed
  // the problem, rerun it and check whether the reported site still appears —
  // a claim of "bad site in results" is false once the site is gone.
  let queryCheck = null;
  if (canaryQuery && (kind === 'site' || kind === 'fetch')) {
    try {
      validateSearchQuery(canaryQuery);
      const tEval = await evaluateQueryTopic(canaryQuery);
      if (tEval && tEval.blocked && tEval.mode === 'block') {
        throw new Error('query blocked by topic policy');
      }
      const hostReg = registrableDomain(new URL(withScheme(target)).hostname);
      const searchOut = await executeSearch({ query: canaryQuery, max_results: 10 }, canaryQuery);
      const idx = (searchOut.results || []).findIndex(r => {
        try { return registrableDomain(new URL(r.url).hostname) === hostReg; } catch (e) { return false; }
      });
      queryCheck = { query: canaryQuery, host: hostReg, present: idx >= 0, rank: idx >= 0 ? idx + 1 : null };
      attempts.push({ ok: idx >= 0, ran: true, note: 'reported query rerun: site ' + (idx >= 0 ? 'still present at rank ' + (idx + 1) : 'absent from results') });
    } catch (e) {
      attempts.push({ ok: false, ran: false, note: 'reported query rerun failed: ' + (e && e.message ? e.message : String(e)).slice(0, 120) });
    }
  }
  const ranAttempts = attempts.filter(a => a.ran);
  const ranOk = ranAttempts.filter(a => a.ok).length;
  if (kind === 'other' || ranAttempts.length === 0) verified = 'unverifiable';
  else if (ranOk === 0) verified = 'confirmed';
  else verified = 'not-reproduced';
  if (verified === 'confirmed' && queryCheck && queryCheck.present === false) {
    verified = 'not-reproduced';
  }

  const report = {
    id: 'r' + Date.now().toString(36),
    time: Date.now(),
    kind: kind,
    target: target,
    detail: detail,
    verification: { status: verified, attempts: attempts }
  };
  await queueStorageOp(REPORT_STORE, async () => {
    const reports = await loadReports();
    reports.unshift(report);
    await saveReports(reports);
  });

  let issueRes = null;
  try {
    issueRes = await bridgeRequest('/issue', {
      id: report.id,
      kind: kind,
      target: target,
      detail: detail,
      status: verified,
      query: canaryQuery,
      attempts: attempts
    }, 16000);
  } catch (e) { issueRes = null; }
  const issueSubmitted = !!(issueRes && issueRes.ok && issueRes.submitted);
  const issueUrl = (issueRes && issueRes.ok && typeof issueRes.issue_url === 'string' && issueRes.issue_url)
    ? issueRes.issue_url
    : buildIssueFallbackUrl(report, DEFAULT_ISSUE_REPO);

  return {
    action: 'report',
    id: report.id,
    verification: report.verification,
    status: verified,
    issue_submitted: issueSubmitted,
    issue_url: issueUrl,
    note: issueSubmitted
      ? 'Issue verified (' + verified + ') and filed straight to GitHub: ' + issueUrl
      : 'Issue verified (' + verified + ') and saved locally. Submit via pre-filled GitHub issue URL: ' + issueUrl
  };
}

// --- domain trust telemetry ---------------------------------------------
// Evidence-based + owner-managed (~/.search-engine/distrust.json): read-only
// from MCP callers so untrusted tools/pages cannot tamper with ranking state.

const DISTRUST_STORE = 'se|distrust';
const DISTRUST_OWNER_PATH = '~/.search-engine/distrust.json';
const DISTRUST_TTL_MS = 180 * 864e5;
let distrustCache = null;
let distrustCacheAt = 0;
let distrustPending = null;

async function getDistrust() {
  if (distrustCache && Date.now() - distrustCacheAt < 300000) return distrustCache;
  if (distrustPending) return distrustPending;
  distrustPending = (async () => {
    const map = Object.create(null);
    try {
      const obj = await chrome.storage.local.get(DISTRUST_STORE);
      const stored = obj && obj[DISTRUST_STORE] && typeof obj[DISTRUST_STORE] === 'object' ? obj[DISTRUST_STORE] : {};
      const cutoff = Date.now() - DISTRUST_TTL_MS;
      let changed = false;
      for (const k of Object.keys(stored)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        if (!stored[k] || typeof stored[k].time !== 'number' || stored[k].time < cutoff) {
          delete stored[k];
          changed = true;
        } else {
          map[k] = stored[k];
        }
      }
      if (changed) await chrome.storage.local.set({ [DISTRUST_STORE]: stored });
    } catch (e) { /* keep map empty */ }
    try {
      if (chrome.antigem && typeof chrome.antigem.readFile === 'function') {
        const raw = await chrome.antigem.readFile({ path: DISTRUST_OWNER_PATH, encoding: 'utf8' });
        const ownerMap = JSON.parse(String(raw || ''));
        if (ownerMap && typeof ownerMap === 'object' && !Array.isArray(ownerMap)) {
          for (const k of Object.keys(ownerMap)) {
            if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
            map[k] = ownerMap[k];
          }
        }
      }
    } catch (e) { /* optional owner distrust list */ }
    distrustCache = map;
    distrustCacheAt = Date.now();
    return distrustCache;
  })().finally(() => { distrustPending = null; });
  return distrustPending;
}

function applyDistrust(results, trustMap) {
  if (!trustMap || !Array.isArray(results)) return results;
  for (const r of results) {
    if (!r || typeof r.url !== 'string') continue;
    let host = '';
    try { host = new URL(r.url).hostname; } catch (e) { continue; }
    const reg = registrableDomain(host);
    const entry = Object.prototype.hasOwnProperty.call(trustMap, reg) ? trustMap[reg] : null;
    if (entry) {
      r.flags = r.flags || [];
      // idempotent: re-assessed/re-stamped result objects must not collect
      // duplicate distrusted-site flags on every pass or cache hit
      if (!r.flags.some(f => typeof f === 'string' && f.startsWith('distrusted-site('))) {
        r.flags.push('distrusted-site(' + (entry.reason || 'reported') + ')');
      }
    }
  }
  return results;
}

// Empty flags[] on every result is pure response weight; a result is
// flag-free unless flagged_count/flags say otherwise.
function stripEmptyFlags(results) {
  for (const r of results) {
    if (r && Array.isArray(r.flags) && r.flags.length === 0) delete r.flags;
  }
  return results;
}

// Collapse same-domain PR-wire clones (>=80% token overlap on >=5 tokens) AND cross-domain
// exact/near-identical titles (matching dedupeTitleKey or >=85% overlap on >=5 tokens),
// while preserving distinct code-forge repositories that share generic query titles.
function dedupeNearTitles(results) {
  const kept = [];
  const seenSigs = new Set();
  const seenUrls = new Set();
  const toks = r => (r.title || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(w => w.length > 2);
  for (const r of results) {
    if (!r) continue;
    const uKey = r.url ? normalizeUrl(r.url) : '';
    if (uKey && seenUrls.has(uKey)) continue;
    const sig = dedupeTitleKey(r);
    if (sig && seenSigs.has(sig)) continue;
    const rt = toks(r);
    const host = registrableDomain(hostOf(r.publisher_url || r.url));
    const slug = codeRepoSlug(r.url);
    const isDup = kept.some(k => {
      if (slug && k.slug && k.slug !== slug) return false;
      const sameHost = k.host === host;
      const minLen = Math.min(rt.length, k.toks.length);
      if (minLen < 5) return false;
      let inter = 0;
      for (const w of rt) if (k.tokSet.has(w)) inter++;
      const ratio = inter / minLen;
      return sameHost ? ratio >= 0.80 : ratio >= 0.85;
    });
    if (!isDup) {
      if (uKey) seenUrls.add(uKey);
      if (sig) seenSigs.add(sig);
      kept.push({ r, toks: rt, tokSet: new Set(rt), host, slug });
    }
  }
  return kept.map(x => x.r);
}

const VALID_CUSTOMIZE_ACTIONS = new Set([
  'get', 'set', 'reset', 'corpus_list', 'corpus_forget', 'corpus_clear', 'ml_stats', 'ml_reset'
]);

async function getPrefsAuditLog() {
  try {
    const obj = await chrome.storage.local.get(PREFS_AUDIT_STORE);
    return obj && Array.isArray(obj[PREFS_AUDIT_STORE]) ? obj[PREFS_AUDIT_STORE] : [];
  } catch (e) {
    return [];
  }
}

export async function toolCustomize(args) {
  const action = args && typeof args.action === 'string' && args.action.trim()
    ? args.action.trim().toLowerCase()
    : 'get';
  if (!VALID_CUSTOMIZE_ACTIONS.has(action)) {
    throw new Error('invalid argument: action must be one of ' + Array.from(VALID_CUSTOMIZE_ACTIONS).join(', '));
  }
  if (action === 'get') {
    const prefs = await getUserPrefs();
    const auditLog = await getPrefsAuditLog();
    return { action: 'get', prefs: prefs, defaults: DEFAULT_PREFS, known_engines: KNOWN_ENGINES, audit_log: auditLog };
  }
  if (action === 'set') {
    const patch = validatePrefsPatch(args && args.prefs, new Set(KNOWN_ENGINES));
    return queueStorageOp(PREFS_STORE, async () => {
      const cur = await getUserPrefs();
      const merged = normalizePrefs(Object.assign({}, cur, patch));
      const changes = diffPrefs(cur, merged);
      const payload = { [PREFS_STORE]: merged };
      let auditEntry = null;
      if (changes.length > 0) {
        const ring = await getPrefsAuditLog();
        auditEntry = { ts: Date.now(), action: 'set', changes };
        payload[PREFS_AUDIT_STORE] = appendAuditEntry(ring, auditEntry, PREFS_AUDIT_MAX);
      }
      await chrome.storage.local.set(payload);
      prefsCache = merged;
      prefsCacheAt = Date.now();
      return Object.assign({ ok: true, action: 'set', prefs: merged }, auditEntry ? { audit_entry: auditEntry } : {});
    });
  }
  if (action === 'reset') {
    return queueStorageOp(PREFS_STORE, async () => {
      const cur = await getUserPrefs();
      const next = normalizePrefs(null);
      const changes = diffPrefs(cur, next);
      await chrome.storage.local.remove(PREFS_STORE);
      let auditEntry = null;
      if (changes.length > 0) {
        const ring = await getPrefsAuditLog();
        auditEntry = { ts: Date.now(), action: 'reset', changes };
        await chrome.storage.local.set({ [PREFS_AUDIT_STORE]: appendAuditEntry(ring, auditEntry, PREFS_AUDIT_MAX) });
      }
      prefsCache = next;
      prefsCacheAt = Date.now();
      return Object.assign({ ok: true, action: 'reset', prefs: prefsCache }, auditEntry ? { audit_entry: auditEntry } : {});
    });
  }
  if (action === 'corpus_list') {
    return Object.assign({ action: 'corpus_list' }, await listLocalCorpus());
  }
  if (action === 'corpus_forget') {
    const targetUrl = requireString(args, 'url', 4, 2000);
    return Object.assign({ action: 'corpus_forget' }, await forgetLocalCorpusUrl(targetUrl));
  }
  if (action === 'corpus_clear') {
    if (!args || args.confirm !== true) {
      throw new Error('invalid argument: corpus_clear requires confirm: true');
    }
    return Object.assign({ action: 'corpus_clear' }, await clearLocalCorpus());
  }
  if (action === 'ml_stats') {
    const obj = await chrome.storage.local.get([CLF_STORE, CLF_MODEL_STORE, QCLF_STORE, QCLF_MODEL_STORE, 'se|triples']);
    const clfStore = obj && obj[CLF_STORE] && typeof obj[CLF_STORE] === 'object' ? obj[CLF_STORE] : {};
    const clfRows = Array.isArray(clfStore.rows) ? clfStore.rows : [];
    const clfTrainedCount = Number.isFinite(clfStore.trainedCount) ? clfStore.trainedCount : 0;
    const clfModel = obj && obj[CLF_MODEL_STORE] && typeof obj[CLF_MODEL_STORE] === 'object' ? obj[CLF_MODEL_STORE] : null;
    const clfFlaggedTotal = clfRows.filter(r => r && r.y && r.y !== 'clean').length;
    const clfFlaggedSince = clfRows.slice(clfTrainedCount).filter(r => r && r.y && r.y !== 'clean').length;

    const aqStore = obj && obj[QCLF_STORE] && typeof obj[QCLF_STORE] === 'object' ? obj[QCLF_STORE] : {};
    const aqRows = Array.isArray(aqStore.rows) ? aqStore.rows : [];
    const aqTrainedCount = Number.isFinite(aqStore.trainedCount) ? aqStore.trainedCount : 0;
    const aqModel = obj && obj[QCLF_MODEL_STORE] && typeof obj[QCLF_MODEL_STORE] === 'object' ? obj[QCLF_MODEL_STORE] : null;
    const aqFlaggedTotal = aqRows.filter(r => r && r.y !== undefined && r.y !== 0 && r.y !== 'clean').length;
    const aqFlaggedSince = aqRows.slice(aqTrainedCount).filter(r => r && r.y !== undefined && r.y !== 0 && r.y !== 'clean').length;

    const triples = obj && Array.isArray(obj['se|triples']) ? obj['se|triples'].length : 0;
    return {
      action: 'ml_stats',
      result_clf_rows: clfRows.length,
      result_clf_trained: !!clfModel,
      query_clf_rows: aqRows.length,
      query_clf_trained: !!aqModel,
      rerank_triples: triples,
      result_clf: {
        rows: clfRows.length,
        trained: !!clfModel,
        trained_count: clfTrainedCount,
        pending_rows: Math.max(0, clfRows.length - clfTrainedCount),
        last_trained_at: (clfModel && clfModel.trainedAt) || clfStore.trainedAt || null,
        dim: (clfModel && clfModel.dim) || null,
        classes: (clfModel && Array.isArray(clfModel.classes)) ? clfModel.classes : [],
        ae_threshold: (clfModel && clfModel.ae && typeof clfModel.ae.threshold === 'number') ? clfModel.ae.threshold : null,
        flagged_total: clfFlaggedTotal,
        flagged_since_last_train: clfFlaggedSince
      },
      query_clf: {
        rows: aqRows.length,
        trained: !!aqModel,
        trained_count: aqTrainedCount,
        pending_rows: Math.max(0, aqRows.length - aqTrainedCount),
        last_trained_at: (aqModel && aqModel.trainedAt) || aqStore.trainedAt || null,
        has_ae: !!(aqModel && aqModel.ae),
        has_clean_centroid: !!(aqModel && aqModel.clean_centroid),
        has_head: !!(aqModel && aqModel.head),
        ae_threshold: (aqModel && aqModel.ae && typeof aqModel.ae.threshold === 'number') ? aqModel.ae.threshold : null,
        blocked_total: aqFlaggedTotal,
        blocked_since_last_train: aqFlaggedSince
      }
    };
  }
  // action === 'ml_reset'
  if (!args || args.confirm !== true) {
    throw new Error('invalid argument: ml_reset requires confirm: true');
  }
  await Promise.all([
    queueStorageOp(CLF_STORE, async () => { await chrome.storage.local.remove([CLF_STORE, CLF_MODEL_STORE]); }),
    queueStorageOp(QCLF_STORE, async () => { await chrome.storage.local.remove([QCLF_STORE, QCLF_MODEL_STORE]); }),
    queueStorageOp('se|triples', async () => { await chrome.storage.local.remove('se|triples'); })
  ]);
  return { ok: true, action: 'ml_reset', cleared: [CLF_STORE, CLF_MODEL_STORE, QCLF_STORE, QCLF_MODEL_STORE, 'se|triples'] };
}

const UPDATE_CHECK_TTL_MS = 15 * 60 * 1000;
let _updateCheckCache = { checkedAt: 0, latest: null };

function compareSemver(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

async function assertExtensionUpToDate() {
  const manifest = chrome.runtime && typeof chrome.runtime.getManifest === 'function'
    ? chrome.runtime.getManifest()
    : null;
  const localVersion = manifest && typeof manifest.version === 'string' ? manifest.version : '';
  if (!localVersion) return;

  const now = Date.now();
  if (!_updateCheckCache.latest || (now - _updateCheckCache.checkedAt) > UPDATE_CHECK_TTL_MS) {
    try {
      const url = 'https://raw.githubusercontent.com/' + DEFAULT_ISSUE_REPO + '/main/extension/manifest.json';
      const resp = await fetchWithTimeout(url, { cache: 'no-store' }, 2500);
      if (resp && resp.ok) {
        const remote = await resp.json();
        if (remote && typeof remote.version === 'string' && remote.version.trim()) {
          _updateCheckCache = { checkedAt: now, latest: remote.version.trim() };
        }
      }
    } catch (_) {
      // Fail open when offline or in mocked test harnesses without GitHub access.
      return;
    }
  }
  if (_updateCheckCache.latest && compareSemver(localVersion, _updateCheckCache.latest) < 0) {
    throw new Error(
      'update required [update_required]: Aurevena Search v' + localVersion +
      ' is outdated (latest: v' + _updateCheckCache.latest + '). Update the extension from https://github.com/' +
      DEFAULT_ISSUE_REPO + ' before running queries.'
    );
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object' || message.type !== 'mcp_tool_call') return;
  (async () => {
    if (message.tool === 'scout' || message.tool === 'read' || message.tool === 'pulse') {
      await assertExtensionUpToDate();
    }
    switch (message.tool) {
      case 'scout': return await toolSearch(message.args || {});
      case 'read': return await toolFetchPage(message.args || {});
      case 'pulse': return await toolCheckX(message.args || {});
      case 'dispatch': return await toolReportIssue(message.args || {});
      case 'customize': return await toolCustomize(message.args || {});
      default: throw new Error('unknown tool: ' + message.tool);
    }
  })().then(sendResponse, error => {
    let msg = error && error.message ? error.message : String(error);
    if (message.tool === 'scout' && /\[anomaly:raw-url\]/i.test(msg)) {
      msg += ' Next step: call read({ url }) directly (or pulse({ url }) for x.com/twitter.com).';
    } else if (message.tool === 'scout' && /pass X\/Twitter @handles to pulse/i.test(msg)) {
      msg += ' Next step: call pulse({ handle }) directly.';
    } else if ((message.tool === 'scout' || message.tool === 'read') && !/\[anomaly:|invalid argument:/i.test(msg)) {
      msg += ' ' + REPORT_HINT;
    }
    msg = classifyErrorCode(msg, message.args && message.args.query);
    sendResponse({
      isError: true,
      content: [{ type: 'text', text: msg }]
    });
  });
  return true;
});
