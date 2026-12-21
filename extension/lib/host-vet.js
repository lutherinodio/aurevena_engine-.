// In-extension HaGeZi domain vetting (eliminates bridge SPOF for /vet/hosts).
// Loads the bundled 3.9 MB blocklist lazily into a Set and refreshes it in the
// background every 24h without bloating chrome.storage.local JSON state.
const HAGEZI_URL = 'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/multi-onlydomains.txt';
const REFRESH_INTERVAL_MS = 24 * 3600 * 1000;

let hostSet = null;
let loadPromise = null;
let lastRefreshMs = 0;
let refreshInFlight = null;

function parseHostList(text) {
  const next = new Set();
  if (typeof text !== 'string' || !text) return next;
  let start = 0;
  const len = text.length;
  while (start < len) {
    let end = text.indexOf('\n', start);
    if (end < 0) end = len;
    let line = text.slice(start, end).trim();
    start = end + 1;
    if (!line || line.charCodeAt(0) === 35) continue; // skip blank and '#'
    if (line.endsWith('\r')) line = line.slice(0, -1).trim();
    if (line) next.add(line.toLowerCase());
  }
  return next;
}

async function loadBundledHostSet() {
  try {
    if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.getURL === 'function') {
      const url = chrome.runtime.getURL('data/hagezi-multi.txt');
      const resp = await fetch(url);
      if (resp && resp.ok) {
        const text = await resp.text();
        const parsed = parseHostList(text);
        if (parsed.size > 0) hostSet = parsed;
      }
    }
  } catch (e) { /* test VMs without extension resource URLs fall back cleanly */ }
  if (!hostSet) hostSet = new Set();
  return hostSet;
}

function maybeRefreshInBackground() {
  const now = Date.now();
  if (refreshInFlight || (now - lastRefreshMs) < REFRESH_INTERVAL_MS) return;
  if (typeof chrome === 'undefined' || !chrome.runtime || typeof chrome.runtime.getURL !== 'function') return;
  lastRefreshMs = now;
  refreshInFlight = (async () => {
    try {
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), 20000) : null;
      try {
        const resp = await fetch(HAGEZI_URL, ctrl ? { signal: ctrl.signal } : undefined);
        if (resp && resp.ok) {
          const parsed = parseHostList(await resp.text());
          if (parsed.size > 10000) hostSet = parsed;
        }
      } finally {
        if (timer) clearTimeout(timer);
      }
    } catch (e) { /* keep bundled list on network loss */ }
    finally { refreshInFlight = null; }
  })();
}

export async function ensureHostVetLoaded() {
  if (!hostSet) {
    if (!loadPromise) loadPromise = loadBundledHostSet().finally(() => { loadPromise = null; });
    await loadPromise;
  }
  maybeRefreshInBackground();
  return hostSet;
}

export async function vetHostsLocal(hosts) {
  if (!Array.isArray(hosts) || hosts.length === 0) return {};
  const set = await ensureHostVetLoaded();
  if (!set || set.size === 0) return {};
  const malicious = {};
  for (const h of hosts) {
    if (typeof h !== 'string' || !h) continue;
    let bare = h.toLowerCase().trim().replace(/\.+$/, '');
    if (bare.startsWith('www.')) bare = bare.slice(4);
    if (!bare) continue;
    let probe = bare;
    while (probe) {
      if (set.has(probe)) {
        malicious[h] = 'hagezi-multi';
        break;
      }
      const dot = probe.indexOf('.');
      if (dot < 0) break;
      probe = probe.slice(dot + 1);
    }
  }
  return malicious;
}

export function getHostVetCount() {
  return hostSet ? hostSet.size : 0;
}
