export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
export const FETCH_TIMEOUT_MS = 20000;
export const RESOLVE_TIMEOUT_MS = 8000;
export const SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;
export const CACHE_PREFIX = 'se|q43|';
export const PAGE_CACHE_PREFIX = 'se|p22|';
const CACHE_INDEX_KEY = 'se|cidx';
export const PAGE_CACHE_MAX_CHARS = 500000;
export const CACHE_MAX_ENTRIES = 40;
// Same-engine spacing only: repeat hits on one engine wait this long, while
// different engines (and the parallel API fan-out in merge mode) never wait.
// 1.5s keeps repeat DDG tab navigations from hammering duckduckgo.com
// without the 5s tax that made every sequential search crawl.
export const ENGINE_GAP_MS = 1500;
export const RRF_K = 60;
export const STALE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const TRACKING_PARAMS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'fbclid', 'gclid', 'ref_src'];

export function isHttpUrl(url) {
  return /^https?:\/\//i.test(url);
}

export function normalizeUrl(url) {
  try {
    const u = new URL(url);
    u.protocol = u.protocol.toLowerCase();
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, '');
    u.hash = '';
    for (const p of TRACKING_PARAMS) u.searchParams.delete(p);
    if (u.pathname.length > 1 && u.pathname.endsWith('/')) u.pathname = u.pathname.slice(0, -1);
    return u.href;
  } catch (e) { return url; }
}

// --- SSRF guard -----------------------------------------------------------
// Blocks loopback, RFC1918, link-local, CGNAT, and IPv4-mapped IPv6 literals.

function ipv4FromMappedHex(hiHex, loHex) {
  const hi = parseInt(hiHex, 16);
  const lo = parseInt(loHex, 16);
  return ((hi >> 8) & 255) + '.' + (hi & 255) + '.' + ((lo >> 8) & 255) + '.' + (lo & 255);
}

export function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h.includes(':')) {
    if (h === '::1' || h === '::' || /^0*:0*:0*:0*:0*:0*:0*:[01]$/.test(h)) return true;
    if (/^f[cd][0-9a-f]*:/i.test(h) || /^fe[89ab][0-9a-f]*:/i.test(h) || /^64:ff9b:/i.test(h)) return true;
    const mappedDot = h.match(/^(?:::ffff:|(?:0*:){5}ffff:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i);
    if (mappedDot) return isPrivateHost(mappedDot[1]);
    const mappedHex = h.match(/^(?:::ffff:|(?:0*:){5}ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (mappedHex) return isPrivateHost(ipv4FromMappedHex(mappedHex[1], mappedHex[2]));
    const compatDot = h.match(/^::(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
    if (compatDot) return isPrivateHost(compatDot[1]);
    if (/^::ffff:/i.test(h)) return true;
    return false;
  }
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const o = m.slice(1).map(Number);
    if (o.some(x => x > 255)) return true;
    if (o[0] === 0 || o[0] === 10 || o[0] === 127) return true;
    if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return true;
    if (o[0] === 169 && o[1] === 254) return true;
    if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true;
    if (o[0] === 192 && o[1] === 168) return true;
    if (o[0] === 198 && (o[1] === 18 || o[1] === 19)) return true;
    if (o[0] >= 224) return true;
    return false;
  }
  return false;
}

export function assertPublicUrl(urlStr) {
  let u;
  try { u = new URL(urlStr); } catch (e) {
    throw new Error('invalid url: ' + urlStr);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('blocked scheme: ' + u.protocol);
  }
  if (isPrivateHost(u.hostname)) {
    throw new Error('blocked private host: ' + u.hostname);
  }
  return u;
}

export function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch (e) { return ''; }
}

// --- optional local Python bridge (127.0.0.1 only, token via antigemFiles) ---
const BRIDGE_CONFIG_PATH = '~/.search-engine/bridge.json';
let bridgeCfgCache = null;
let bridgeCfgAt = 0;
let bridgeCfgPending = null;
let bridgeDownUntil = 0;

export async function readBridgeConfig() {
  const now = Date.now();
  if (bridgeCfgCache && now - bridgeCfgAt < 30000) return bridgeCfgCache;
  if (bridgeCfgPending) return bridgeCfgPending;
  if (!bridgeCfgCache && now - bridgeCfgAt < 2000) return null;
  bridgeCfgPending = (async () => {
    try {
      if (!chrome.antigem || typeof chrome.antigem.readFile !== 'function') return null;
      const raw = await chrome.antigem.readFile({ path: BRIDGE_CONFIG_PATH, encoding: 'utf8' });
      const parsed = JSON.parse(String(raw || ''));
      if (!parsed || typeof parsed.url !== 'string' || typeof parsed.token !== 'string' || !parsed.token) return null;
      const u = new URL(parsed.url);
      if (u.protocol !== 'http:' || (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost')) return null;
      bridgeCfgCache = { url: u.origin, token: parsed.token };
      return bridgeCfgCache;
    } catch (e) {
      bridgeCfgCache = null;
      return null;
    } finally {
      bridgeCfgAt = Date.now();
      bridgeCfgPending = null;
    }
  })();
  return bridgeCfgPending;
}

let lastBridgeFailure = null;

export function getBridgeWarning() {
  if (!lastBridgeFailure || (Date.now() - lastBridgeFailure.at) > 60000) return null;
  if (lastBridgeFailure.status === 401 || lastBridgeFailure.status === 403) {
    return 'bridge: configured, auth rejected (' + lastBridgeFailure.status + ') — stale se-bridge process?';
  }
  return 'bridge: configured, ' + lastBridgeFailure.reason + ' — run scripts/start-bridge.sh';
}

export async function bridgeRequest(path, payload, timeoutMs, opts) {
  const bypass = !!(opts && opts.bypassCooldown);
  if (!bypass && Date.now() < bridgeDownUntil) return null;
  const cfg = await readBridgeConfig();
  if (!cfg) return null;
  try {
    const isPost = payload !== undefined && payload !== null;
    const headers = { authorization: 'Bearer ' + cfg.token };
    if (isPost) headers['content-type'] = 'application/json';
    const resp = await fetchWithTimeout(cfg.url + path, {
      method: isPost ? 'POST' : 'GET',
      headers: headers,
      body: isPost ? JSON.stringify(payload) : undefined,
      _allowPrivate: true
    }, timeoutMs || 15000);
    bridgeDownUntil = 0;
    const text = await resp.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = null; }
    if (resp.ok && data) {
      lastBridgeFailure = null;
      return data;
    }
    // backoff on auth/5xx failures too — a misconfigured token or crashing
    // bridge otherwise gets retried on every single call with zero cooldown
    if (resp.status === 401 || resp.status === 403 || resp.status >= 500) {
      bridgeDownUntil = Date.now() + 15000;
      lastBridgeFailure = { status: resp.status, reason: 'HTTP ' + resp.status, at: Date.now() };
    }
    return { _bridgeError: (data && data.error) || ('HTTP ' + resp.status), _status: resp.status };
  } catch (e) {
    bridgeDownUntil = Date.now() + 15000;
    lastBridgeFailure = { status: 0, reason: 'unreachable', at: Date.now() };
    return null;
  }
}

// SvelteKit devalue payloads encode repeated/complex values as integer
// indices into one flat array; expand them recursively.
export function devalueDecode(arr) {
  if (!Array.isArray(arr) || !arr.length) return null;
  function dec(v, depth) {
    if (typeof v === 'number') {
      if (!Number.isInteger(v) || v < 0 || v >= arr.length || depth > 64) return null;
      return dec(arr[v], depth + 1);
    }
    if (v === null || typeof v === 'boolean' || typeof v === 'string') return v;
    if (Array.isArray(v)) return v.map(x => dec(x, depth + 1));
    if (typeof v === 'object') {
      const out = {};
      for (const k of Object.keys(v)) {
        // attacker-controlled keys: never let prototype pollution keys onto the object
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        out[k] = dec(v[k], depth + 1);
      }
      return out;
    }
    return null;
  }
  return dec(arr[0], 0);
}

// Wikimedia's bot policy 429s spoofed desktop UAs from mobile/shared IPs; let the WebView's
// real UA through for those hosts (matches the mediawiki host sets in fetch-page.js)
const NATIVE_UA_HOST_RE = /(^|\.)(wikipedia|wiktionary|wikiquote|wikibooks|wikinews|wikiversity|wikivoyage|wikimedia)\.org$|^www\.mediawiki\.org$|(^|\.)fandom\.com$/i;

export async function fetchWithTimeout(url, options, timeoutMs) {
  const opts = Object.assign({}, options || {});
  const allowPrivate = !!opts._allowPrivate;
  const manualRedirect = !!opts.manualRedirect;
  delete opts._allowPrivate;
  delete opts.manualRedirect;
  let spoofed = { 'user-agent': UA, 'accept-language': 'en-US,en;q=0.9' };
  try {
    if (NATIVE_UA_HOST_RE.test(new URL(url).hostname.toLowerCase())) spoofed = {};
  } catch (e) { /* keep spoofed headers; fetch will reject bad urls itself */ }
  opts.headers = Object.assign(spoofed, (options && options.headers) || {});
  if (typeof AbortController === 'undefined') throw new Error('fetchWithTimeout requires AbortController (silently skipping timeouts is worse than failing)');
  // SSRF: redirects are followed hop-by-hop with every destination re-validated
  // — a public page must not be able to 302 a fetch at the bridge or loopback.
  // Callers needing raw 3xx hops (verifyRedirects) pass manualRedirect: true.
  opts.redirect = 'manual';
  const deadline = Date.now() + (timeoutMs || FETCH_TIMEOUT_MS);
  let current = String(url);
  for (let hop = 0; hop < 5; hop++) {
    if (!allowPrivate) assertPublicUrl(current);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, deadline - Date.now()));
    opts.signal = controller.signal;
    let resp;
    try {
      resp = await fetch(current, opts);
    } finally {
      clearTimeout(timer);
    }
    if (manualRedirect) return resp;
    const loc = resp && resp.headers ? resp.headers.get('location') : null;
    if (resp && resp.status >= 301 && resp.status <= 308 && loc) {
      try { if (resp.body && typeof resp.body.cancel === 'function') resp.body.cancel().catch(() => {}); } catch (e) { /* ignore */ }
      let next;
      try { next = new URL(loc, current); } catch (e) { return resp; }
      assertPublicUrl(next.href);
      // Drop sensitive headers across origin changes.
      try {
        if (next.origin !== new URL(current).origin && opts.headers) {
          for (const hKey of Object.keys(opts.headers)) {
            if (/^(?:authorization|cookie|x-api-key)$/i.test(hKey)) delete opts.headers[hKey];
          }
        }
      } catch (e) { /* ignore */ }
      if (resp.status === 301 || resp.status === 302 || resp.status === 303) {
        opts.method = 'GET';
        delete opts.body;
      }
      current = next.href;
      continue;
    }
    return resp;
  }
  throw new Error('too many redirects (5) starting at ' + hostOf(url));
}

const MAX_HTTP_BODY_BYTES = 10 * 1024 * 1024;

// charset-aware decode: legacy sites (seesaawiki = EUC-JP) still serve
// non-UTF-8; the header wins, then an HTML meta sniff on the ASCII-safe head
export function decodeResponseBody(resp, bytes) {
  let charset = ((resp.headers.get('content-type') || '').match(/charset=["']?([\w-]+)/i) || [])[1] || '';
  if (!charset) {
    try {
      const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.slice(0, 2048));
      charset = ((head.match(/<meta[^>]+charset=["']?([\w-]+)/i) || head.match(/encoding=["']([\w-]+)/i)) || [])[1] || '';
    } catch (e) { /* keep empty */ }
  }
  try {
    return new TextDecoder(charset.toLowerCase(), { fatal: false }).decode(bytes);
  } catch (e) {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

export async function readCappedResponseBody(resp, url) {
  // status/declared checked before reading: a hostile host must not be able
  // to stream an unbounded body into memory
  const declared = parseInt((resp && resp.headers && typeof resp.headers.get === 'function' && resp.headers.get('content-length')) || '0', 10);
  if (declared > MAX_HTTP_BODY_BYTES) {
    try { if (resp.body && typeof resp.body.cancel === 'function') resp.body.cancel().catch(() => {}); } catch (e) { /* ignore */ }
    throw new Error('HTTP body too large (' + declared + ' bytes declared) from ' + hostOf(url));
  }
  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const chunks = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > MAX_HTTP_BODY_BYTES) {
        try { reader.cancel().catch(() => {}); } catch (e) { /* ignore */ }
        throw new Error('HTTP body too large (> ' + MAX_HTTP_BODY_BYTES + ' bytes streamed) from ' + hostOf(url));
      }
      chunks.push(value);
    }
    const merged = new Uint8Array(received);
    let offset = 0;
    for (const c of chunks) { merged.set(c, offset); offset += c.byteLength; }
    return decodeResponseBody(resp, merged);
  }
  const rawBuf = new Uint8Array(await resp.arrayBuffer());
  if (rawBuf.byteLength > MAX_HTTP_BODY_BYTES) {
    throw new Error('HTTP body too large (> ' + MAX_HTTP_BODY_BYTES + ' bytes buffered) from ' + hostOf(url));
  }
  return decodeResponseBody(resp, rawBuf);
}

export async function httpText(url, options) {
  const timeoutMs = (options && options.timeoutMs) || FETCH_TIMEOUT_MS;
  let opts = options;
  if (options && 'timeoutMs' in options) {
    opts = Object.assign({}, options);
    delete opts.timeoutMs;
  }
  let resp;
  try {
    resp = await fetchWithTimeout(url, opts, timeoutMs);
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('request timed out after ' + (timeoutMs / 1000) + 's: ' + hostOf(url));
    throw new Error('network error: ' + (e && e.message ? e.message : String(e)));
  }
  if (!resp.ok || resp.status === 204 || resp.status === 205) {
    try { if (resp.body && typeof resp.body.cancel === 'function') resp.body.cancel().catch(() => {}); } catch (e) { /* ignore */ }
    throw new Error('HTTP ' + resp.status + ' from ' + hostOf(url));
  }
  const body = await readCappedResponseBody(resp, url);
  return { body: body, contentType: resp.headers.get('content-type') || '', resp: resp };
}

export async function httpTextWithTlsFallback(url, options) {
  try {
    return await httpText(url, options);
  } catch (e) {
    const msg = e && e.message ? e.message : '';
    if (!/^HTTP (?:403|429|503)\b/.test(msg)) throw e;
    const br = await bridgeRequest('/fetch', { url: url, timeout: 12 }, 15000);
    if (br && br.ok && br.status >= 200 && br.status < 300 && typeof br.body === 'string') {
      assertPublicUrl(br.url || url);
      return { body: br.body, contentType: br.content_type || '', viaBridge: true };
    }
    throw e;
  }
}

// Fast HTTP decoder for news.google.com/rss/articles/* links via batchexecute Fbv4je;
// avoids launching hidden tabs in search and speeds up fetch_page when Google serves an opaque CBMi token.
export async function resolveGoogleNewsArticleUrl(urlStr, timeoutMs = 2000) {
  let id = '';
  try {
    const u = new URL(urlStr);
    if (u.hostname.toLowerCase() !== 'news.google.com') return '';
    const m = u.pathname.match(/^\/(?:rss\/)?articles\/([^/?]+)/);
    if (!m) return '';
    id = m[1];
  } catch (e) {
    return '';
  }
  try {
    const r1 = await fetchWithTimeout('https://news.google.com/articles/' + encodeURIComponent(id), {
      headers: { Accept: 'text/html' }
    }, timeoutMs);
    if (!r1.ok) return '';
    const h1 = await r1.text();
    const sgM = h1.match(/data-n-a-sg="([^"]+)"/);
    const tsM = h1.match(/data-n-a-ts="([^"]+)"/);
    if (!sgM || !tsM) return '';
    const payload = [[['Fbv4je', JSON.stringify(['garturlreq', [['X', 'X', ['X', 'X'], null, null, 1, 1, 'US:en', null, 1, null, null, null, null, null, 0, 1], 'X', 'X', 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0], id, Number(tsM[1]), sgM[1]]), null, 'generic']]];
    const r2 = await fetchWithTimeout('https://news.google.com/_/DotsSplashUi/data/batchexecute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: 'f.req=' + encodeURIComponent(JSON.stringify(payload))
    }, timeoutMs);
    if (!r2.ok) return '';
    const t2 = await r2.text();
    const lines = t2.split('\n');
    for (const line of lines) {
      if (!line.startsWith('[[')) continue;
      let outer = null;
      try { outer = JSON.parse(line); } catch (e) { continue; } // one malformed line must not abort the scan
      if (Array.isArray(outer) && Array.isArray(outer[0]) && outer[0][0] === 'wrb.fr' && typeof outer[0][2] === 'string') {
        let inner = null;
        try { inner = JSON.parse(outer[0][2]); } catch (e) { continue; }
        const target = Array.isArray(inner) && inner[0] === 'garturlres' && typeof inner[1] === 'string' ? inner[1] : '';
        if (target && !/(?:^|\.)google\.com$/i.test(hostOf(target))) {
          return assertPublicUrl(target).href;
        }
      }
    }
  } catch (e) { /* fall back to original URL or tab resolution */ }
  return '';
}

export async function fetchJsonChecked(url, options, label, timeoutMs) {
  let resp;
  try {
    resp = await fetchWithTimeout(url, options, timeoutMs || FETCH_TIMEOUT_MS);
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error(label + ' request timed out');
    throw new Error(label + ' network error: ' + (e && e.message ? e.message : String(e)));
  }
  const body = await readCappedResponseBody(resp, url);
  if (!resp.ok) throw new Error(label + ' HTTP ' + resp.status);
  try { return JSON.parse(body); } catch (e) { throw new Error(label + ' returned non-JSON body'); }
}

export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

const lastUsedByEngine = Object.create(null);
export async function engineGap(engineName) {
  const key = engineName || '_global';
  const now = Date.now();
  const prev = lastUsedByEngine[key] || 0;
  const slot = Math.max(now, prev + ENGINE_GAP_MS);
  lastUsedByEngine[key] = slot;
  const waitMs = slot - now;
  if (waitMs > 0) await sleep(waitMs);
}

// Serialize concurrent page fetches hitting the same host with a polite gap so
// batch urls[] / hydrateTopResults do not hammer one origin with 5-10 parallel connections.
const hostQueue = new Map();
const hostLastAt = new Map();
const HOST_FETCH_GAP_MS = 350;

export function serializeByHost(urlOrHost, fn, gapMs = HOST_FETCH_GAP_MS) {
  const raw = String(urlOrHost || '');
  const h = (raw.includes('://') ? hostOf(raw) : raw).toLowerCase().replace(/^www\./, '');
  if (!h) return fn();
  const prev = hostQueue.get(h) || Promise.resolve();
  const run = prev.then(async () => {
    const waitMs = Math.max(0, (hostLastAt.get(h) || 0) + gapMs - Date.now());
    if (waitMs > 0) await sleep(waitMs);
    try {
      return await fn();
    } finally {
      hostLastAt.delete(h);
      hostLastAt.set(h, Date.now());
    }
  });
  const tail = run.catch(() => {}).finally(() => {
    if (hostQueue.get(h) === tail) hostQueue.delete(h);
    if (hostLastAt.size > 50) {
      const cutoff = Date.now() - 60000;
      for (const [k, ts] of hostLastAt) {
        if (ts < cutoff) hostLastAt.delete(k);
      }
      while (hostLastAt.size > 50) {
        const oldest = hostLastAt.keys().next().value;
        if (oldest === undefined) break;
        hostLastAt.delete(oldest);
      }
    }
  });
  hostQueue.set(h, tail);
  return run;
}

function pruneIndexKey(key) {
  // Serialized on cacheWriteQueue alongside cachePutLocked so index reads/writes never race.
  const next = cacheWriteQueue.then(async () => {
    try {
      const obj = await chrome.storage.local.get(CACHE_INDEX_KEY);
      const idx = obj && obj[CACHE_INDEX_KEY];
      if (idx && Object.prototype.hasOwnProperty.call(idx, key)) {
        delete idx[key];
        await chrome.storage.local.set({ [CACHE_INDEX_KEY]: idx });
      }
    } catch (e) { /* index prune is best-effort */ }
  });
  cacheWriteQueue = next.catch(() => {});
}

export async function cachePeek(key) {
  try {
    const obj = await chrome.storage.local.get(key);
    const hit = obj ? obj[key] : null;
    if (!hit) return null;
    const age = Date.now() - hit.time;
    const ttl = hit.ttlMs || SEARCH_CACHE_TTL_MS;
    const maxAge = hit.ttlMs ? hit.ttlMs : STALE_MAX_AGE_MS;
    if (age > maxAge) {
      chrome.storage.local.remove(key).catch(() => {});
      pruneIndexKey(key);
      return null;
    }
    return { value: hit.value, stale: age > ttl, ageMs: age };
  } catch (e) { return null; }
}

export async function cacheGetMeta(key) {
  const hit = await cachePeek(key);
  if (hit && !hit.stale) return { value: hit.value, ageMs: hit.ageMs };
  if (hit && hit.stale) {
    chrome.storage.local.remove(key).catch(() => {});
    pruneIndexKey(key);
  }
  return null;
}

export async function cacheGet(key) {
  const hit = await cacheGetMeta(key);
  return hit ? hit.value : null;
}

let cacheWriteQueue = Promise.resolve();

async function cachePutLocked(key, value, ttlMs) {
  try {
    const now = Date.now();
    const entry = { time: now, value: value };
    if (ttlMs) entry.ttlMs = ttlMs;
    // oversized page docs would silently fail the write AND evict many fresh
    // search entries; skip them outright
    if (JSON.stringify(entry).length > 1200000) return;
    const idxObj = await chrome.storage.local.get(CACHE_INDEX_KEY);
    let idx = idxObj && idxObj[CACHE_INDEX_KEY] && typeof idxObj[CACHE_INDEX_KEY] === 'object' ? idxObj[CACHE_INDEX_KEY] : null;
    if (!idx) {
      // One-time index bootstrap & legacy cache sweep avoids full-storage reads on future writes.
      const all = await chrome.storage.local.get(null);
      idx = {};
      for (const k of Object.keys(all)) {
        if ((k.startsWith('se|q') || k.startsWith('se|p')) && k !== CACHE_INDEX_KEY) {
          idx[k] = (all[k] && all[k].time) || 0;
        }
      }
    }
    idx[key] = now;
    const entries = Object.entries(idx).sort((a, b) => a[1] - b[1]);
    const drop = [];
    if (entries.length > CACHE_MAX_ENTRIES) {
      for (const [oldKey] of entries.slice(0, entries.length - CACHE_MAX_ENTRIES)) {
        drop.push(oldKey);
        delete idx[oldKey];
      }
    }
    await chrome.storage.local.set({ [key]: entry, [CACHE_INDEX_KEY]: idx });
    if (drop.length > 0) await chrome.storage.local.remove(drop);
  } catch (e) { console.warn('search-engine: cache write failed: ' + (e && e.message ? e.message : String(e))); }
}

export function cachePut(key, value, ttlMs) {
  const next = cacheWriteQueue.then(() => cachePutLocked(key, value, ttlMs));
  cacheWriteQueue = next.catch(() => {});
  return next;
}
