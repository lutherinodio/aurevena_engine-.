import {
  FETCH_TIMEOUT_MS, RESOLVE_TIMEOUT_MS, RRF_K,
  assertPublicUrl, cacheGet, cachePut, devalueDecode, engineGap, fetchJsonChecked, fetchWithTimeout, httpText, httpTextWithTlsFallback, isHttpUrl, normalizeUrl, resolveGoogleNewsArticleUrl, serializeByHost, sleep
} from './net.js';
import {
  NEWS_REGION, WIKI_LANGS, cleanText, collapseWhitespace, parseDateLike, parseRssItems, parseSitemapXml, relativeAge
} from './html.js';
import {
  buildWeightedQueryTokens, distillLongQuery, gateByRelevance, isAnomalousResult, rankPrimaryResults, tokenMatchesText
} from './query-guard.js';
import { recordEngineStat } from './telemetry.js';

// All engines are keyless: public APIs (wikipedia/europepmc/hacker-news/
// stackexchange/google-news/bing-rss) plus tab-based search (ddg,
// brave/google on explicit request). No API-key machinery.
export const KNOWN_ENGINES = ['brave', 'ddg', 'google', 'europepmc', 'hacker-news', 'stackexchange', 'bing-rss', 'wikipedia', 'google-news'];

export function pushResult(list, seen, item, maxResults) {
  if (!item || typeof item.title !== 'string' || typeof item.url !== 'string') return false;
  const link = item.url.trim();
  if (!isHttpUrl(link)) return false;
  const canonical = normalizeUrl(link);
  if (seen.has(canonical)) return false;
  const title = collapseWhitespace(item.title);
  if (!title) return false;
  seen.add(canonical);
  // Snippets ride on every merged/fused response — bound them at the source.
  const snippet = collapseWhitespace(item.snippet || '');
  const entry = {
    title: title,
    url: link,
    snippet: snippet.length > 320 ? snippet.slice(0, 317).replace(/\s+\S*$/, '') + '…' : snippet
  };
  if (typeof item.age === 'string' && item.age.trim()) entry.age = item.age.trim();
  if (typeof item.date === 'string' && item.date.trim()) entry.date = item.date.trim();
  if (Array.isArray(item.sitelinks)) {
    const links = item.sitelinks.filter(s => s && typeof s.title === 'string' && typeof s.url === 'string'
      && isHttpUrl(s.url)).slice(0, 4)
      .map(s => ({ title: collapseWhitespace(s.title), url: s.url }));
    if (links.length > 0) entry.sitelinks = links;
  }
  if (typeof item.publisher_url === 'string' && isHttpUrl(item.publisher_url.trim())) {
    entry.publisher_url = item.publisher_url.trim();
  }
  if (typeof item.source_engine === 'string' && item.source_engine.trim()) {
    entry.source_engine = item.source_engine.trim();
  }
  list.push(entry);
  return list.length >= maxResults;
}

export function rrfMerge(lists, maxResults, customWeights) {
  const WEIGHTS = Object.assign({
    brave: 1, ddg: 1, google: 1, 'bing-rss': 1,
    europepmc: 0.75, wikipedia: 0.5, 'hacker-news': 0.5, stackexchange: 0.5, 'google-news': 0.5
  }, customWeights || {});
  const scores = new Map();
  const best = new Map();
  for (const list of lists) {
    const w = (list[0] && WEIGHTS[list[0].source_engine]) || 0.5;
    list.forEach((r, i) => {
      const key = normalizeUrl(r.url);
      scores.set(key, (scores.get(key) || 0) + w / (RRF_K + i + 1));
      if (!best.has(key)) {
        best.set(key, Object.assign({}, r));
      } else {
        const prev = best.get(key);
        if (!prev.age && r.age) prev.age = r.age;
        if (!prev.date && r.date) prev.date = r.date;
        if (!prev.snippet && r.snippet) prev.snippet = r.snippet;
        if (!prev.sitelinks && Array.isArray(r.sitelinks) && r.sitelinks.length > 0) prev.sitelinks = r.sitelinks;
        if (!prev.publisher_url && r.publisher_url) prev.publisher_url = r.publisher_url;
        if (Array.isArray(r.flags) && r.flags.length > 0) {
          prev.flags = Array.from(new Set((prev.flags || []).concat(r.flags)));
        }
      }
    });
  }
  return Array.from(scores.keys())
    .sort((a, b) => scores.get(b) - scores.get(a))
    .slice(0, maxResults)
    .map(key => {
      const r = best.get(key);
      const out = { title: r.title, url: r.url, snippet: r.snippet, source_engine: r.source_engine || '' };
      if (r.age) out.age = r.age;
      if (r.date) out.date = r.date;
      if (Array.isArray(r.sitelinks) && r.sitelinks.length > 0) out.sitelinks = r.sitelinks;
      if (r.publisher_url) out.publisher_url = r.publisher_url;
      if (Array.isArray(r.flags) && r.flags.length > 0) out.flags = r.flags;
      return out;
    });
}

export async function searchBrave(query, maxResults) {
  const url = 'https://search.brave.com/search/__data.json?q=' + encodeURIComponent(query);
  const resp = await fetchWithTimeout(url, { headers: { accept: 'application/json' } }, FETCH_TIMEOUT_MS);
  const raw = await resp.text();
  if (!resp.ok) throw new Error('HTTP ' + resp.status + ' from search.brave.com');
  const payload = JSON.parse(raw);
  const node = payload && Array.isArray(payload.nodes) ? payload.nodes[1] : null;
  if (!node || !Array.isArray(node.data)) throw new Error('unexpected brave payload shape');
  const root = devalueDecode(node.data);
  const web = root && root.body && root.body.response && root.body.response.web;
  const rawResults = web && Array.isArray(web.results) ? web.results : [];

  const seen = new Set();
  const results = [];
  for (const r of rawResults) {
    if (typeof r.title !== 'string' || typeof r.url !== 'string' || !r.title || !r.url) continue;
    let link = r.url;
    if (link.startsWith('/')) {
      try { link = new URL(link, 'https://search.brave.com').href; } catch (e) { continue; }
    }
    if (!isHttpUrl(link)) continue;
    const canonical = normalizeUrl(link);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    results.push({
      title: collapseWhitespace(r.title),
      url: link,
      snippet: cleanText(r.description),
      age: typeof r.age === 'string' && r.age && r.age !== 'at' ? r.age : ''
    });
    if (results.length >= maxResults) break;
  }

  // Resolve Brave /go/v1/ interstitials in parallel with SSRF guard.
  const goTargets = results.filter(r => r.url.startsWith('https://search.brave.com/go/'));
  if (goTargets.length > 0) {
    await Promise.all(goTargets.map(async (r) => {
      try {
        const page = await fetchWithTimeout(r.url, {}, RESOLVE_TIMEOUT_MS);
        const html = await page.text();
        const m = html.match(/<a\b[^>]*class="[^"]*\bdestination\b[^"]*"[^>]*href="([^"]+)"/i);
        if (m && m[1] && isHttpUrl(m[1])) {
          assertPublicUrl(m[1]);
          r.url = m[1];
        }
      } catch (e) { /* keep redirect url */ }
    }));
  }
  return results;
}

// Self-contained page-injected extractor for chrome.scripting.executeScript.
export function ddgExtract(maxResults) {
  const decodeHref = (href) => {
    try {
      const abs = new URL(href, location.href);
      const uddg = abs.searchParams.get('uddg');
      return uddg ? decodeURIComponent(uddg) : abs.href;
    } catch (e) { return href; }
  };
  const isAdLink = (a, rawHref, url, title) => {
    if (a.closest('.result-sponsored, .result--ad, .badge--ad')) return true;
    const card = a.closest('.result');
    if (card && (/result--ad|sponsored/i.test(card.className) || card.querySelector('.badge--ad'))) return true;
    if (/^https?:\/\/(?:[a-z0-9-]+\.)?duckduckgo\.com\/y\.js(?:[?#]|$)/i.test(url)) return true;
    if (/^(?:\/\/duckduckgo\.com)?\/y\.js(?:[?#]|$)|[?&]ad_domain=/i.test(rawHref)) return true;
    if (/ads-by-microsoft/i.test(url)) return true;
    if (title.toLowerCase() === 'more info' && /duckduckgo\.com\/duckduckgo-help-pages/i.test(url)) return true;
    return false;
  };
  const leadDateRe = /^(\d+\s+(?:second|minute|hour|day|week|month|year)s?\s+ago|[A-Z][a-z]{2,8}\s+\d{1,2},\s+\d{4}|\d{1,2}\s+[A-Z][a-z]{2,8}\s+\d{4}|\d{4}-\d{2}-\d{2})\s*[·\-–—•]?\s*/i;
  const results = [];
  const seen = new Set();

  // Full DuckDuckGo SPA cards (https://duckduckgo.com/?q=...&ia=web)
  let fullCards = document.querySelectorAll('article[data-testid="result"]');
  if (fullCards.length === 0) {
    // DDG renames testids without notice; structural fallback keeps the
    // richer full path alive instead of silently degrading to lite ranking
    const structural = [];
    for (const art of document.querySelectorAll('article')) {
      if (art.querySelector('a[href*="uddg="]')) structural.push(art);
    }
    if (structural.length > 0) {
      console.warn('search-engine: ddg full-page testids missing — structural card fallback engaged (' + structural.length + ' cards)');
      fullCards = structural;
    }
  }
  if (fullCards.length > 0) {
    for (const card of fullCards) {
      if (card.getAttribute('data-nrn') === 'ad' || card.querySelector('[data-testid="ad-badge"]')) continue;
      const a = card.querySelector('a[data-testid="result-title-a"], h2 a, a[href*="uddg="]');
      if (!a) continue;
      const rawHref = a.getAttribute('href') || '';
      const url = decodeHref(rawHref);
      const title = (a.textContent || '').replace(/\s+/g, ' ').trim();
      if (!/^https?:\/\//i.test(url) || !title || seen.has(url)) continue;
      if (/^https?:\/\/(?:[a-z0-9-]+\.)?duckduckgo\.com\//i.test(url)) continue;
      if (isAdLink(a, rawHref, url, title)) continue;
      seen.add(url);
      const snEl = card.querySelector('[data-result="snippet"], [data-testid="result-snippet"], .result__snippet, .result-snippet');
      const tsEl = card.querySelector('[data-testid="result-date"], time');
      let snippet = snEl ? (snEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
      let age = tsEl ? (tsEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
      if (!age && snippet) {
        const m = snippet.match(leadDateRe);
        if (m) {
          age = m[1].trim();
          snippet = snippet.slice(m[0].length).trim();
        }
      }
      // sitelinks: deep-link sub-entries rendered inside the same card — real
      // content richer than a flat title+snippet line
      const sitelinks = [];
      const seenSub = new Set([url]);
      for (const sub of card.querySelectorAll('a[href]')) {
        if (sub === a || sitelinks.length >= 4) continue;
        const subHref = sub.getAttribute('href') || '';
        const subUrl = decodeHref(subHref);
        if (!/^https?:\/\//i.test(subUrl) || seenSub.has(subUrl)) continue;
        if (/duckduckgo\.com|ads-by-microsoft|y\.js/i.test(subUrl)) continue;
        if (isAdLink(sub, subHref, subUrl, sub.textContent || '')) continue;
        const label = (sub.textContent || '').replace(/\s+/g, ' ').trim();
        if (label.length < 2 || label.length > 80) continue;
        seenSub.add(subUrl);
        sitelinks.push({ title: label, url: subUrl });
      }
      const entry = { title: title, url: url, snippet: snippet, age: age };
      if (sitelinks.length > 0) entry.sitelinks = sitelinks;
      results.push(entry);
      if (results.length >= maxResults) break;
    }
    return { pageTitle: String(document.title || ''), results: results };
  }

  const anchorList = document.querySelectorAll('a.result-link').length
    ? document.querySelectorAll('a.result-link')
    : document.querySelectorAll('a.result__a');
  for (const a of anchorList) {
    const rawHref = a.getAttribute('href') || '';
    const url = decodeHref(rawHref);
    const title = (a.textContent || '').replace(/\s+/g, ' ').trim();
    if (!/^https?:\/\//i.test(url) || !title || seen.has(url)) continue;
    if (isAdLink(a, rawHref, url, title)) continue;
    let snEl = null;
    let tsEl = null;
    let sibAd = false;
    const tr = a.closest('tr');
    if (tr) {
      let sib = tr.nextElementSibling;
      for (let step = 0; step < 4 && sib; step++, sib = sib.nextElementSibling) {
        if (sib.querySelector('a.result-link, a.result__a')) break;
        if (sib.matches('.result-sponsored, .result--ad, .badge--ad') || sib.querySelector('.result-sponsored, .result--ad, .badge--ad')) {
          sibAd = true;
          break;
        }
        if (!snEl) snEl = sib.querySelector('td.result-snippet, .result-snippet, .result__snippet');
        if (!tsEl) tsEl = sib.querySelector('.timestamp, .result__timestamp');
      }
    } else {
      const card = a.closest('.result');
      if (card) {
        snEl = card.querySelector('.result__snippet, .result-snippet');
        tsEl = card.querySelector('.result__timestamp, .timestamp');
      }
    }
    if (sibAd) continue;
    seen.add(url);
    let snippet = snEl ? (snEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
    let age = tsEl ? (tsEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
    if (!age && snippet) {
      const m = snippet.match(leadDateRe);
      if (m) {
        age = m[1].trim();
        snippet = snippet.slice(m[0].length).trim();
      }
    }
    results.push({ title: title, url: url, snippet: snippet, age: age });
    if (results.length >= maxResults) break;
  }
  return { pageTitle: String(document.title || ''), results: results };
}

const DDG_KL = { ru: 'ru-ru', ja: 'jp-jp', zh: 'cn-zh', ko: 'kr-kr', de: 'de-de', fr: 'fr-fr', es: 'es-es', pt: 'br-pt', it: 'it-it', nl: 'nl-nl', pl: 'pl-pl', tr: 'tr-tr', uk: 'ua-uk', ar: 'xa-ar' };
const DDG_DF = { day: 'd', week: 'w', month: 'm', year: 'y' };
const GNEWS_WHEN = { day: 'when:1d', week: 'when:7d', month: 'when:30d', year: 'when:1y' };

async function _searchDdgTab(query, maxResults, lang, _isDistilledRetry, freshness, _useFull, _triedFallback, _deadline) {
  if (typeof chrome.tabs === 'undefined' || typeof chrome.scripting === 'undefined') {
    throw new Error('ddg: tabs/scripting APIs unavailable');
  }
  // one shared budget across the full→lite→widen→distilled retry chain:
  // chained tabs each waiting their own full timeout queued head-of-line for
  // tens of seconds under concurrency
  const deadline = _deadline || (Date.now() + 25000);
  const baseLang = lang ? String(lang).toLowerCase().split(/[-_]/)[0] : '';
  // Without kl, DDG geo-serves by IP — English queries on non-English IPs come
  // back language-polluted (ja results for en queries). Pin us-en for en;
  // other locales map via DDG_KL.
  const kl = baseLang && DDG_KL[baseLang] ? '&kl=' + DDG_KL[baseLang] : (baseLang === 'en' ? '&kl=us-en' : '');
  const dfCode = freshness && DDG_DF[freshness] ? DDG_DF[freshness] : '';
  const df = dfCode ? '&df=' + dfCode : '';
  const url = (_useFull ? 'https://duckduckgo.com/?q=' : 'https://lite.duckduckgo.com/lite/?q=')
    + encodeURIComponent(query) + kl + df + (_useFull ? '&ia=web' : '');
  const tab = await chrome.tabs.create({ url: url, active: false });
  let shouldRetryLite = false;
  let shouldRetryCompact = '';
  let shouldWidenFreshness = false;
  try {
    let info = null;
    for (let i = 0; i < 48; i++) {
      await sleep(250);
      try { info = await chrome.tabs.get(tab.id); } catch (e) { info = null; break; }
      if (info && info.status === 'complete') break;
    }
    await sleep(_useFull ? 350 : 250);
    if (!info) throw new Error('ddg: tab vanished before load');
    const extractOnce = async () => {
      const inj = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: ddgExtract,
        args: [maxResults]
      });
      return inj && inj[0] && inj[0].result ? inj[0].result : null;
    };
    let payload = await extractOnce();
    let list = payload && Array.isArray(payload.results) ? payload.results : [];
    let pt = (payload && payload.pageTitle) || info.title || 'unknown';
    const maxPolls = _useFull ? 6 : 1;
    for (let p = 0; p < maxPolls && list.length === 0 && !/anomaly|captcha|robot|just a moment/i.test(pt); p++) {
      if (!_useFull && pt.trim() !== 'DuckDuckGo') break;
      await sleep(_useFull ? 400 : 600);
      payload = await extractOnce();
      list = payload && Array.isArray(payload.results) ? payload.results : [];
      pt = (payload && payload.pageTitle) || info.title || 'unknown';
    }
    if (list.length === 0) {
      if (/anomaly|captcha|robot|just a moment/i.test(pt)) {
        throw new Error('ddg: anti-bot challenge (' + pt + ') — cannot be bypassed');
      }
      if (_useFull && !_triedFallback) {
        shouldRetryLite = true;
      } else if (dfCode) {
        shouldWidenFreshness = true;
      } else if (!_isDistilledRetry) {
        const compact = distillLongQuery(query, 6);
        if (compact && compact !== query) {
          shouldRetryCompact = compact;
        }
      }
      if (!shouldRetryLite && !shouldWidenFreshness && !shouldRetryCompact) {
        throw new Error('ddg: no results (page: ' + pt + ')');
      }
    }
    if (!shouldRetryLite && !shouldWidenFreshness && !shouldRetryCompact) {
      const deduped = [];
      const seenUrls = new Set();
      for (const item of list) {
        if (pushResult(deduped, seenUrls, item, maxResults)) break;
      }
      return deduped;
    }
  } finally {
    chrome.tabs.remove(tab.id).catch(() => {});
  }
  if (Date.now() > deadline - 3000) {
    throw new Error('ddg: retry budget exhausted before any retry chain could run');
  }
  if (shouldRetryLite) {
    await engineGap('ddg');
    return _searchDdgTab(query, maxResults, lang, _isDistilledRetry, freshness, false, true, deadline);
  }
  if (shouldWidenFreshness) {
    await engineGap('ddg');
    return _searchDdgTab(query, maxResults, lang, _isDistilledRetry, '', true, false, deadline);
  }
  await engineGap('ddg');
  return _searchDdgTab(shouldRetryCompact, maxResults, lang, true, '', true, false, deadline);
}

export function searchDuckDuckGoBrowser(query, maxResults, lang, _isDistilledRetry, freshness) {
  return serializeByHost('duckduckgo.com', () => _searchDdgTab(query, maxResults, lang, _isDistilledRetry, freshness, true, false), 0);
}

// Self-contained page-injected extractor for Google Web (&udm=14) search tabs.
export function googleExtract(maxResults) {
  const bodyHead = document.body ? String(document.body.innerText || '').slice(0, 700) : '';
  const titleStr = String(document.title || '');
  if (/\/sorry\/index/i.test(location.href) || /unusual traffic|verify you are (?:human|not a robot)|our systems have detected/i.test(titleStr + ' ' + bodyHead)) {
    return { challenge: true, pageTitle: titleStr, results: [] };
  }
  const leadDateRe = /^(\d+\s+(?:second|minute|hour|day|week|month|year)s?\s+ago|[A-Z][a-z]{2,8}\s+\d{1,2},\s+\d{4}|\d{1,2}\s+[A-Z][a-z]{2,8}\s+\d{4}|\d{4}-\d{2}-\d{2})\s*[·\-–—•]?\s*/i;
  const decodeHref = (rawHref) => {
    try {
      const abs = new URL(rawHref, location.href);
      if (abs.pathname === '/url') {
        const target = abs.searchParams.get('q') || abs.searchParams.get('url') || '';
        return target || abs.href;
      }
      return abs.href;
    } catch (e) { return rawHref || ''; }
  };
  const headings = document.querySelectorAll('#rso h3, #rso [role="heading"], #search h3, #search [role="heading"]').length
    ? document.querySelectorAll('#rso h3, #rso [role="heading"], #search h3, #search [role="heading"]')
    : document.querySelectorAll('h3, [role="heading"]');
  const results = [];
  const seen = new Set();
  for (const h3 of headings) {
    const a = h3.closest('a[href]') || h3.querySelector('a[href]');
    if (!a) continue;
    if (a.closest('#tads, #bottomads, [data-text-ad], [data-dtld]')) continue;
    const rawHref = a.getAttribute('href') || '';
    const url = decodeHref(rawHref);
    if (!/^https?:\/\//i.test(url)) continue;
    if (/^https?:\/\/(?:www\.|accounts\.|policies\.|support\.|maps\.|translate\.)?google\.com\/(?!goto\?)/i.test(url)) continue;
    const title = (h3.textContent || '').replace(/\s+/g, ' ').trim();
    if (!title || seen.has(url)) continue;
    seen.add(url);
    const card = a.closest('div[data-hveid], div.MjjYud, div.g') || (a.parentElement && a.parentElement.parentElement && a.parentElement.parentElement.parentElement);
    let snippet = '';
    if (card) {
      const snEl = card.querySelector('.VwiC3b, [data-sncf], .IsZvec, [style*="-webkit-line-clamp"]');
      if (snEl) {
        snippet = (snEl.textContent || '').replace(/\s+/g, ' ').trim();
      } else {
        const fullTxt = (card.textContent || '').replace(/\s+/g, ' ').trim();
        snippet = fullTxt.replace(title, '').trim().slice(0, 320);
      }
    }
    let age = '';
    if (snippet) {
      const m = snippet.match(leadDateRe);
      if (m) {
        age = m[1].trim();
        snippet = snippet.slice(m[0].length).trim();
      }
    }
    results.push({ title: title, url: url, snippet: snippet, age: age });
    if (results.length >= maxResults) break;
  }
  return { challenge: false, pageTitle: titleStr, results: results };
}

async function _searchGoogleTab(query, maxResults, lang, freshness) {
  if (typeof chrome.tabs === 'undefined' || typeof chrome.scripting === 'undefined') {
    throw new Error('google: tabs/scripting APIs unavailable');
  }
  const baseLang = lang ? String(lang).toLowerCase().split(/[-_]/)[0] : '';
  const df = freshness && DDG_DF[freshness] ? '&tbs=qdr:' + DDG_DF[freshness] : '';
  const hl = baseLang && /^[a-z]{2,3}$/.test(baseLang) ? '&hl=' + encodeURIComponent(baseLang) : '&hl=en';
  const num = Math.min(Math.max(Number(maxResults) || 10, 10), 20);
  const url = 'https://www.google.com/search?q=' + encodeURIComponent(query) + '&udm=14&num=' + num + '&pws=0' + hl + df;
  const tab = await chrome.tabs.create({ url: url, active: false });
  let list = [];
  let pt = 'Google Search';
  try {
    let info = null;
    for (let i = 0; i < 48; i++) {
      await sleep(250);
      try { info = await chrome.tabs.get(tab.id); } catch (e) { info = null; break; }
      if (info && info.status === 'complete') break;
    }
    await sleep(400);
    if (!info) throw new Error('google: tab vanished before load');
    const extractOnce = async () => {
      const inj = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: googleExtract,
        args: [maxResults]
      });
      return inj && inj[0] && inj[0].result ? inj[0].result : null;
    };
    let payload = await extractOnce();
    for (let p = 0; p < 5 && payload && !payload.challenge && (!Array.isArray(payload.results) || payload.results.length === 0); p++) {
      await sleep(400);
      payload = await extractOnce();
    }
    pt = (payload && payload.pageTitle) || info.title || 'Google Search';
    if (payload && payload.challenge) {
      throw new Error('google: anti-bot challenge (' + pt + ') — cannot be bypassed');
    }
    list = payload && Array.isArray(payload.results) ? payload.results : [];
  } finally {
    chrome.tabs.remove(tab.id).catch(() => {});
  }

  // Google Web wraps outbound links in /goto?url=CAES... tokens; resolve 302
  // Location headers in parallel without fetching destination page bodies.
  const gotoTargets = list.filter(r => /^https?:\/\/(?:www\.)?google\.com\/goto\?/i.test(r.url));
  if (gotoTargets.length > 0) {
    await Promise.all(gotoTargets.map(async (r) => {
      try {
        const resp = await fetchWithTimeout(r.url, { manualRedirect: true }, RESOLVE_TIMEOUT_MS);
        const loc = resp && resp.headers ? resp.headers.get('location') : null;
        try { if (resp && resp.body && typeof resp.body.cancel === 'function') resp.body.cancel().catch(() => {}); } catch (e) { /* ignore */ }
        if (loc && isHttpUrl(loc)) {
          assertPublicUrl(loc);
          r.url = loc;
        }
      } catch (e) { /* filtered below if still unresolved /goto */ }
    }));
  }

  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (/^https?:\/\/(?:www\.)?google\.com\/goto\?/i.test(item.url)) continue;
    if (pushResult(out, seen, item, maxResults)) break;
  }
  if (out.length === 0) {
    throw new Error('google: no resolvable results (page: ' + pt + ')');
  }
  return out;
}

export function searchGoogleBrowser(query, maxResults, lang, freshness) {
  return serializeByHost('google.com', () => _searchGoogleTab(query, maxResults, lang, freshness), 0);
}

export async function searchHackerNews(query, maxResults) {
  const cap = Math.min(maxResults * 2, 20);
  const url = 'https://hn.algolia.com/api/v1/search?tags=story&restrictSearchableAttributes=title,url&hitsPerPage=' + cap
    + '&query=' + encodeURIComponent(query);
  const data = await fetchJsonChecked(url, { headers: { accept: 'application/json' } }, 'hacker-news');
  const raw = Array.isArray(data && data.hits) ? data.hits : [];
  const list = [];
  const seen = new Set();
  for (const h of raw) {
    if (!h || typeof h.title !== 'string' || !h.title) continue;
    const link = typeof h.url === 'string' && isHttpUrl(h.url)
      ? h.url
      : (h.objectID ? 'https://news.ycombinator.com/item?id=' + h.objectID : '');
    const points = typeof h.points === 'number' ? h.points : 0;
    const commentText = typeof h.story_text === 'string' ? cleanText(h.story_text) : '';
    if (pushResult(list, seen, {
      title: h.title,
      url: link,
      snippet: commentText || 'Hacker News discussion (' + points + ' points)',
      age: typeof h.created_at === 'string' ? h.created_at : ''
    }, cap)) break;
  }
  const gated = gateByRelevance(query, list.map(r => Object.assign({}, r, { snippet: '' })));
  return gated.map(r => list.find(x => x.url === r.url) || r).slice(0, maxResults);
}

export async function searchStackExchange(query, maxResults, siteName) {
  const site = (typeof siteName === 'string' && /^[a-z0-9.-]+$/i.test(siteName)) ? siteName.toLowerCase() : 'stackoverflow';
  const runSe = async (qStr) => {
    const url = 'https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=relevance'
      + '&site=' + encodeURIComponent(site) + '&filter=withbody&pagesize=' + Math.min(maxResults, 12)
      + '&q=' + encodeURIComponent(qStr);
    const data = await fetchJsonChecked(url, { headers: { accept: 'application/json' } }, 'stackexchange');
    return Array.isArray(data && data.items) ? data.items : [];
  };
  let raw = await runSe(query);
  if (raw.length === 0) {
    const compact = distillLongQuery(query, 3);
    if (compact && compact !== query) raw = await runSe(compact);
  }
  const list = [];
  const seen = new Set();
  for (const it of raw) {
    if (!it || typeof it.title !== 'string' || typeof it.link !== 'string') continue;
    const tags = Array.isArray(it.tags) ? it.tags.slice(0, 4).join(', ') : '';
    const bodyExcerpt = typeof it.body === 'string' ? cleanText(it.body).slice(0, 320) : '';
    const siteLabel = site === 'stackoverflow' ? 'Stack Overflow' : ('StackExchange (' + site + ')');
    const meta = siteLabel + ': score ' + (typeof it.score === 'number' ? it.score : 0)
      + (it.is_answered ? ', answered' : ', unanswered') + (tags ? ' [' + tags + ']' : '');
    if (pushResult(list, seen, {
      title: cleanText(it.title),
      url: it.link,
      snippet: bodyExcerpt ? meta + ' — ' + bodyExcerpt : meta,
      age: typeof it.creation_date === 'number' ? new Date(it.creation_date * 1000).toISOString() : ''
    }, maxResults)) break;
  }
  return gateByRelevance(query, list).slice(0, maxResults);
}

export async function searchBingRss(query, maxResults) {
  const url = 'https://www.bing.com/search?format=rss&count=' + Math.max(maxResults, 10) + '&q=' + encodeURIComponent(query);
  const { body } = await httpText(url);
  const items = parseRssItems(body, Math.max(maxResults * 3, 20));
  const list = [];
  const seen = new Set();
  for (const it of items) {
    if (!it.title || !isHttpUrl(it.link)) continue;
    pushResult(list, seen, { title: it.title, url: it.link, snippet: it.desc, age: it.date }, Math.max(maxResults * 3, 20));
  }
  return gateByRelevance(query, list).slice(0, maxResults);
}

const EPMC_WINDOW_DAYS = { day: 2, week: 7, month: 30, year: 365 };
export async function searchEuropePmc(query, maxResults, freshness) {
  const cleanQ = String(query || '').replace(/(?:site|filetype|inurl|intitle):\S+/gi, ' ').replace(/\s+/g, ' ').trim();
  const compact = distillLongQuery(cleanQ, 4) || cleanQ;
  if (!compact || compact.length < 2) return [];
  const cap = Math.min(Math.max(maxResults * 2, 8), 15);
  const runEpmc = async (winDays) => {
    let qStr = compact;
    let sortParam = '';
    if (winDays > 0) {
      const since = new Date(Date.now() - winDays * 864e5).toISOString().slice(0, 10);
      qStr += ' AND FIRST_PDATE:[' + since + ' TO 2099-12-31]';
      sortParam = '&sort=' + encodeURIComponent('P_PDATE_D desc');
    }
    const url = 'https://www.ebi.ac.uk/europepmc/webservices/rest/search?query='
      + encodeURIComponent(qStr) + '&format=json&resultType=core&pageSize=' + cap + sortParam;
    const data = await fetchJsonChecked(url, { headers: { accept: 'application/json' } }, 'europepmc', 12000);
    return Array.isArray(data && data.resultList && data.resultList.result) ? data.resultList.result : [];
  };
  const winDays = freshness && EPMC_WINDOW_DAYS[freshness] ? EPMC_WINDOW_DAYS[freshness] : 0;
  let raw = await runEpmc(winDays);
  if (raw.length === 0 && winDays > 0) raw = await runEpmc(0);
  const list = [];
  const seen = new Set();
  for (const r of raw) {
    if (!r || typeof r.title !== 'string' || !r.title) continue;
    const link = r.pmcid
      ? 'https://pmc.ncbi.nlm.nih.gov/articles/' + encodeURIComponent(r.pmcid) + '/'
      : (r.id && r.source ? 'https://europepmc.org/article/' + encodeURIComponent(r.source) + '/' + encodeURIComponent(r.id) : '');
    if (!isHttpUrl(link)) continue;
    const bits = [];
    const jTitle = r.journalInfo && r.journalInfo.journal && r.journalInfo.journal.title
      ? r.journalInfo.journal.title
      : r.journalTitle;
    if (jTitle) bits.push(cleanText(jTitle));
    if (r.pubYear) bits.push('(' + r.pubYear + ')');
    if (r.authorString) bits.push(cleanText(r.authorString).slice(0, 80));
    if (typeof r.citedByCount === 'number' && r.citedByCount > 0) bits.push('cited ' + r.citedByCount + 'x');
    if (r.isOpenAccess === 'Y') bits.push('open-access');
    const absExcerpt = typeof r.abstractText === 'string' ? cleanText(r.abstractText).slice(0, 420) : '';
    const metaStr = bits.join(' — ');
    const snippetStr = absExcerpt ? (metaStr ? metaStr + ' | ' + absExcerpt : absExcerpt) : metaStr;
    const item = {
      title: cleanText(r.title).replace(/\.$/, ''),
      url: link,
      snippet: snippetStr || 'Peer-reviewed biomedical literature record (Europe PMC).'
    };
    if (typeof r.firstPublicationDate === 'string' && r.firstPublicationDate) {
      item.age = r.firstPublicationDate;
    } else if (r.pubYear) {
      // Ahead-of-print records have no day-level date; carry the bare year
      // (normalizeResultDates keeps it as-is instead of fabricating Jan 1).
      item.date = String(r.pubYear);
    }
    if (pushResult(list, seen, item, cap)) break;
  }
  const { weighted } = buildWeightedQueryTokens(compact);
  if (weighted.length === 0) return list.slice(0, maxResults);
  // Match core tokens against title + abstract excerpt now available from resultType=core.
  return list.filter(item => {
    const low = (item.title + ' ' + item.snippet).toLowerCase();
    return weighted.some(t => tokenMatchesText(low, t.low));
  }).slice(0, maxResults);
}

export async function searchWikipedia(query, maxResults, lang) {
  const wiki = lang && WIKI_LANGS.has(lang) ? lang : 'en';
  const runWiki = async (srQuery) => {
    const url = 'https://' + wiki + '.wikipedia.org/w/api.php?action=query&list=search&srsearch='
      + encodeURIComponent(srQuery) + '&srlimit=' + Math.min(maxResults * 2, 20) + '&format=json&utf8=1';
    const { body } = await httpText(url);
    const data = JSON.parse(body);
    const hits = data && data.query && Array.isArray(data.query.search) ? data.query.search : [];
    const mapped = hits.map(h => ({
      title: h.title,
      url: 'https://' + wiki + '.wikipedia.org/wiki/' + encodeURIComponent(String(h.title).replace(/ /g, '_')),
      snippet: cleanText(h.snippet),
      age: typeof h.timestamp === 'string' ? h.timestamp : ''
    }));
    return gateByRelevance(srQuery, mapped).slice(0, maxResults);
  };
  let out = await runWiki(query);
  if (out.length === 0) {
    const compact4 = distillLongQuery(query, 4);
    if (compact4 && compact4 !== query) out = await runWiki(compact4);
  }
  if (out.length === 0) {
    const compact3 = distillLongQuery(query, 3);
    if (compact3 && compact3 !== query) out = await runWiki(compact3);
  }
  return out;
}

export async function searchGoogleNews(query, maxResults, sortNewest, lang, freshness) {
  const code = lang && NEWS_REGION[lang] ? lang : 'en';
  const region = lang && NEWS_REGION[lang] ? NEWS_REGION[lang] : 'US';
  const whenOp = freshness && GNEWS_WHEN[freshness] && !/\b(?:when|after|before):/i.test(query)
    ? ' ' + GNEWS_WHEN[freshness]
    : '';
  const url = 'https://news.google.com/rss/search?hl=' + code + '-' + region + '&gl=' + region
    + '&ceid=' + region + ':' + code + '&q=' + encodeURIComponent(query + whenOp)
    + (sortNewest ? '&scisbd=1' : '');
  const { body } = await httpText(url);
  let items = parseRssItems(body, Math.min(maxResults * 3, 40));
  if (sortNewest) {
    items = items
      .map(it => ({ it: it, ts: Date.parse(it.date) }))
      .sort((a, b) => (Number.isFinite(b.ts) ? b.ts : 0) - (Number.isFinite(a.ts) ? a.ts : 0))
      .map(x => x.it);
  }
  const list = [];
  const seen = new Set();
  for (const it of items) {
    if (!it.title || !isHttpUrl(it.link)) continue;
    const item = {
      title: it.title, url: it.link, snippet: it.desc,
      age: relativeAge(it.date), date: parseDateLike(it.date, Date.now())
    };
    if (it.sourceUrl && isHttpUrl(it.sourceUrl)) item.publisher_url = it.sourceUrl;
    if (pushResult(list, seen, item, maxResults)) break;
  }
  return list;
}

export async function searchNewsChain(query, maxResults, lang, engFilter, merge, freshness) {
  const errors = [];
  const goodLists = [];
  const googleOk = !engFilter || engFilter.allowed.includes('google-news');
  const newsPool = Math.min(15, Math.max(maxResults * 3, 12));
  let rawGoogle = [];
  if (googleOk) {
    rawGoogle = await (async () => {
      const t0 = Date.now();
      try {
        await engineGap('google-news');
        let r = await searchGoogleNews(query, newsPool, true, lang, freshness);
        if (r.length === 0 && freshness) {
          r = await searchGoogleNews(query, newsPool, true, lang, '');
        }
        recordEngineStat('google-news', true, Date.now() - t0);
        return r;
      } catch (e) {
        recordEngineStat('google-news', false, Date.now() - t0);
        errors.push('google-news: ' + (e && e.message ? e.message : String(e)));
        console.warn('search-engine: ' + errors[errors.length - 1]);
        return [];
      }
    })();
  }
  const rankOpts = { newsMode: true, freshness: freshness || '' };
  // Filter out anomalous/template news entries, gate on relevance, then rank/dedupe via publisher_url.
  const refineGoogle = (items) => {
    const clean = items.filter(r => !isAnomalousResult(r));
    const gatedPool = clean.length > 0 ? gateByRelevance(query, clean) : [];
    return gatedPool.length > 0 ? rankPrimaryResults(query, gatedPool, maxResults, rankOpts) : [];
  };
  let gatedGoogle = refineGoogle(rawGoogle);
  // Long natural-language news questions often return sparse RSS matches verbatim;
  // retry Google News once with distilled content terms without burning a 5s gap on 200 OK.
  if (googleOk && gatedGoogle.length < Math.min(3, maxResults)) {
    const compactNewsQ = distillLongQuery(query, 6);
    if (compactNewsQ && compactNewsQ !== query) {
      const t1 = Date.now();
      try {
        await sleep(300);
        let extraGoogle = await searchGoogleNews(compactNewsQ, newsPool, true, lang, freshness);
        if (extraGoogle.length === 0 && freshness) {
          extraGoogle = await searchGoogleNews(compactNewsQ, newsPool, true, lang, '');
        }
        recordEngineStat('google-news', true, Date.now() - t1);
        if (extraGoogle.length > 0) {
          const seenRaw = new Set(rawGoogle.map(x => normalizeUrl(x.url)));
          for (const item of extraGoogle) {
            const k = normalizeUrl(item.url);
            if (!seenRaw.has(k)) { seenRaw.add(k); rawGoogle.push(item); }
          }
          gatedGoogle = refineGoogle(rawGoogle);
        }
      } catch (e) {
        recordEngineStat('google-news', false, Date.now() - t1);
      }
    }
  }
  if (gatedGoogle.length > 0) {
    const taggedGoogle = gatedGoogle.map(r => Object.assign({ source_engine: 'google-news' }, r));
    // Resolve Google News RSS redirect wrappers to direct publisher article URLs in parallel.
    await Promise.all(taggedGoogle.map(async (r) => {
      const resolved = await resolveGoogleNewsArticleUrl(r.url, 2000);
      if (resolved) {
        if (!r.publisher_url) r.publisher_url = resolved;
        r.url = resolved;
      }
    }));
    if (gatedGoogle.length >= Math.min(3, maxResults)) {
      if (!merge) return { engine: 'google-news', results: taggedGoogle, errors };
      goodLists.push(taggedGoogle);
    } else {
      goodLists.push(taggedGoogle);
    }
  } else if (rawGoogle.length > 0) {
    errors.push('google-news: 0 relevant results');
  }

  const poolSize = Math.min(18, Math.max(maxResults * 2, 14));
  for (const entry of [
    { name: 'ddg', primary: true, run: () => searchDuckDuckGoBrowser(query, poolSize, lang, false, freshness) },
    { name: 'wikipedia', primary: false, run: () => searchWikipedia(query, maxResults, lang) }
  ]) {
    if (engFilter && !engFilter.allowed.includes(entry.name)) continue;
    if (goodLists.length >= 2) break; // two healthy lists suffice for primary selection and RRF alike
    const t0 = Date.now();
    try {
      await engineGap(entry.name);
      const found = await entry.run();
      recordEngineStat(entry.name, true, Date.now() - t0);
      if (Array.isArray(found) && found.length > 0) {
        const refined = entry.primary ? rankPrimaryResults(query, found, maxResults, rankOpts) : found;
        const tagged = refined.slice(0, maxResults).map(r => Object.assign({ source_engine: entry.name }, r));
        if (tagged.length > 0) {
          if (!merge && goodLists.length === 0) return { engine: entry.name, results: tagged, errors };
          goodLists.push(tagged);
          if (!merge) break;
        }
      }
    } catch (e) {
      recordEngineStat(entry.name, false, Date.now() - t0);
      errors.push(entry.name + ': ' + (e && e.message ? e.message : String(e)));
      console.warn('search-engine: ' + errors[errors.length - 1]);
    }
  }
  if (goodLists.length > 0) {
    if (goodLists.length === 1) {
      return {
        engine: (goodLists[0][0] && goodLists[0][0].source_engine) || 'google-news',
        results: goodLists[0],
        errors
      };
    }
    return {
      engine: goodLists.map(l => l[0] && l[0].source_engine).filter(Boolean).join('+'),
      results: rrfMerge(goodLists, maxResults, { 'google-news': 1.1 }),
      errors
    };
  }
  return { engine: '', results: [], errors };
}

const WIKIDOT_UTILITY_PATH_RE = /^\/(?:(?:component|nav|css|theme|admin|system|search|fragment|poll|author|workbench|moderation):|forum\/)/i;
const SITE_MAP_CACHE_PREFIX = 'se|qm2|';

export function classifySiteHost(rawHost) {
  const host = String(rawHost || '').toLowerCase().replace(/^www\./, '');
  if (!host) return null;
  if (/(^|\.)wikidot\.com$/i.test(host)) {
    return { host, kind: 'wikidot-sitemap', origin: 'https://' + host };
  }
  if (/(^|\.)(wikipedia|wiktionary|wikiquote|wikibooks|wikinews|wikiversity|wikivoyage|wikimedia|miraheze)\.org$|^www\.mediawiki\.org$/i.test(host)) {
    return { host, kind: 'mediawiki-api', origin: 'https://' + host, apiBase: 'https://' + host + '/w/api.php' };
  }
  if (/(^|\.)(fandom\.com|wiki\.gg)$/i.test(host)) {
    return { host, kind: 'mediawiki-api', origin: 'https://' + host, apiBase: 'https://' + host + '/api.php' };
  }
  return null;
}

function normalizeSitemapEntry(loc, lastmod, defaultOrigin) {
  try {
    const u = new URL(loc);
    const path = (u.pathname || '/') + (u.search || '');
    const decoded = (() => { try { return decodeURIComponent(path); } catch (e) { return path; } })();
    return {
      origin: u.origin || defaultOrigin,
      path: path,
      label: decoded.replace(/^\/+/, '').replace(/[-_]+/g, ' ').trim() || u.hostname,
      lastmod: lastmod || '',
      utility: WIKIDOT_UTILITY_PATH_RE.test(path)
    };
  } catch (e) { return null; }
}

async function fetchSiteIndex(siteInfo) {
  const cacheKey = SITE_MAP_CACHE_PREFIX + siteInfo.host;
  const cached = await cacheGet(cacheKey);
  if (cached && Array.isArray(cached.entries)) return cached;

  let entries = [];
  let hasMore = false;
  let entryOrigin = siteInfo.origin;

  if (siteInfo.kind === 'mediawiki-api') {
    let apContinue = '';
    const seenTitleNorm = new Set();
    for (let page = 0; page < 6 && entries.length < 3000; page++) {
      const url = siteInfo.apiBase + '?action=query&list=allpages&aplimit=500&apfilterredir=nonredirects&format=json&utf8=1'
        + (apContinue ? '&apcontinue=' + encodeURIComponent(apContinue) : '');
      const { body } = await httpTextWithTlsFallback(url);
      const data = JSON.parse(body);
      const pages = data && data.query && Array.isArray(data.query.allpages) ? data.query.allpages : [];
      for (const p of pages) {
        const title = String(p && p.title ? p.title : '').trim();
        if (!title) continue;
        const normKey = title.replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
        if (seenTitleNorm.has(normKey)) continue;
        seenTitleNorm.add(normKey);
        entries.push({
          path: '/wiki/' + encodeURIComponent(title.replace(/ /g, '_')),
          label: title,
          lastmod: '',
          utility: false
        });
        if (entries.length >= 3000) break;
      }
      apContinue = data && data.continue && typeof data.continue.apcontinue === 'string'
        ? data.continue.apcontinue
        : '';
      if (!apContinue || entries.length >= 3000) {
        hasMore = !!apContinue;
        break;
      }
    }
  } else {
    const sitemapUrl = siteInfo.origin + '/sitemap.xml';
    const { body } = await httpTextWithTlsFallback(sitemapUrl);
    const parsed = parseSitemapXml(body);
    let rawUrls = parsed.urls;
    if (parsed.sitemaps.length > 0) {
      hasMore = parsed.sitemaps.length > 3;
      const children = parsed.sitemaps.slice(0, 3);
      const childBodies = await Promise.all(children.map(async (smUrl) => {
        try {
          const u = assertPublicUrl(smUrl);
          if (!/\.xml(?:$|[?#])/i.test(u.pathname)) return [];
          const res = await httpTextWithTlsFallback(u.href);
          return parseSitemapXml(res.body).urls;
        } catch (e) { return []; }
      }));
      for (const list of childBodies) rawUrls = rawUrls.concat(list);
    }
    const seenPath = new Set();
    for (const item of rawUrls) {
      const norm = normalizeSitemapEntry(item.loc, item.lastmod, siteInfo.origin);
      if (!norm || seenPath.has(norm.path)) continue;
      seenPath.add(norm.path);
      if (entries.length === 0 && norm.origin && norm.origin === siteInfo.origin) {
        try { assertPublicUrl(norm.origin); entryOrigin = norm.origin; } catch (e) { /* keep verified siteInfo.origin */ }
      }
      entries.push({ path: norm.path, label: norm.label, lastmod: norm.lastmod, utility: norm.utility });
      if (entries.length >= 3000) { hasMore = true; break; }
    }
  }

  const out = { host: siteInfo.host, origin: entryOrigin, kind: siteInfo.kind, hasMore, entries };
  if (entries.length > 0) await cachePut(cacheKey, out);
  return out;
}

export async function discoverSitePages(siteFilter, queryTerms, opts) {
  const maxResults = (opts && opts.maxResults) || 10;
  const mapLimit = (opts && opts.mapLimit) || 200;
  const mapSite = !!(opts && opts.mapSite);
  const allowGenericSitemap = !!(opts && opts.allowGenericSitemap);
  const host = String(siteFilter || '').toLowerCase().replace(/^www\./, '').replace(/\.+$/, '');
  if (!host) return null;
  try { assertPublicUrl('https://' + host); } catch (e) { return null; }
  const siteInfo = classifySiteHost(host) || (allowGenericSitemap ? { host, kind: 'sitemap', origin: 'https://' + host } : null);
  if (!siteInfo) return null;

  const terms = String(queryTerms || '').trim();
  let wikiSearchResults = [];
  let indexData = null;

  const tasks = [
    fetchSiteIndex(siteInfo).catch(() => null)
  ];
  if (siteInfo.kind === 'mediawiki-api' && terms) {
    const limit = Math.min(Math.max(maxResults * 2, 20), 30);
    const srUrl = siteInfo.apiBase + '?action=query&list=search&srsearch=' + encodeURIComponent(terms)
      + '&srlimit=' + limit + '&format=json&utf8=1';
    const openSearchUrl = siteInfo.apiBase + '?action=opensearch&search=' + encodeURIComponent(terms)
      + '&limit=' + limit + '&format=json';
    tasks.push((async () => {
      try {
        const { body } = await httpTextWithTlsFallback(srUrl);
        const data = JSON.parse(body);
        if (!data || data.error) {
          throw new Error((data && data.error && (data.error.code || data.error.info)) || 'mediawiki search error');
        }
        const hits = data.query && Array.isArray(data.query.search) ? data.query.search : [];
        if (hits.length > 0) {
          return hits.map(h => ({
            title: String(h.title || ''),
            url: siteInfo.origin + '/wiki/' + encodeURIComponent(String(h.title || '').replace(/ /g, '_')),
            snippet: cleanText(h.snippet || ''),
            source_engine: 'wiki-api'
          })).filter(r => r.title);
        }
      } catch (e) { /* fall through to opensearch when list=search errors (e.g. Fandom UnifiedSearch) */ }
      try {
        const { body } = await httpTextWithTlsFallback(openSearchUrl);
        const osData = JSON.parse(body);
        if (Array.isArray(osData) && Array.isArray(osData[1]) && Array.isArray(osData[3])) {
          const out = [];
          for (let i = 0; i < osData[1].length; i++) {
            const title = String(osData[1][i] || '').trim();
            const href = String(osData[3][i] || '').trim();
            if (!title) continue;
            let safeUrl = siteInfo.origin + '/wiki/' + encodeURIComponent(title.replace(/ /g, '_'));
            if (isHttpUrl(href)) {
              try {
                const parsedHref = assertPublicUrl(href);
                if (parsedHref.origin === siteInfo.origin) safeUrl = parsedHref.href;
              } catch (e) { /* keep canonical wiki origin URL */ }
            }
            out.push({
              title,
              url: safeUrl,
              snippet: cleanText((Array.isArray(osData[2]) && osData[2][i]) || ''),
              source_engine: 'wiki-api'
            });
          }
          if (out.length > 0) return out;
        }
      } catch (e) { /* both endpoints unavailable; site index merges below */ }
      return [];
    })());
  }

  const resolved = await Promise.all(tasks);
  indexData = resolved[0];
  if (resolved.length > 1 && Array.isArray(resolved[1])) {
    wikiSearchResults = resolved[1];
  }

  if (!indexData && wikiSearchResults.length === 0) return null;

  const entries = indexData ? indexData.entries : [];
  const origin = (indexData && indexData.origin) || siteInfo.origin;
  const weighted = terms ? buildWeightedQueryTokens(terms).weighted : [];
  const scoredEntries = entries.map((e, idx) => {
    const hay = (e.label + ' ' + e.path).toLowerCase();
    let hitW = 0;
    for (const t of weighted) {
      if (tokenMatchesText(hay, t.low)) hitW += t.w;
    }
    return { e, idx, hitW };
  });
  scoredEntries.sort((a, b) => {
    if (b.hitW !== a.hitW) return b.hitW - a.hitW;
    if (a.e.utility !== b.e.utility) return a.e.utility ? 1 : -1;
    if (b.e.lastmod !== a.e.lastmod) return b.e.lastmod > a.e.lastmod ? 1 : -1;
    return a.idx - b.idx;
  });

  let results = wikiSearchResults.slice(0, maxResults);
  if (results.length === 0 && scoredEntries.length > 0) {
    const picked = terms
      ? scoredEntries.filter(x => x.hitW > 0).slice(0, maxResults)
      : scoredEntries.filter(x => !x.e.utility).slice(0, maxResults);
    const pool = picked.length > 0 ? picked : (terms ? [] : scoredEntries.slice(0, maxResults));
    results = pool.map(x => ({
      title: x.e.label,
      url: origin + x.e.path,
      snippet: x.e.lastmod ? ('[site index · updated ' + x.e.lastmod + '] ' + x.e.path) : ('[site index] ' + x.e.path),
      source_engine: siteInfo.kind === 'mediawiki-api' ? 'wiki-api' : 'sitemap'
    }));
  }

  const wantFullMap = mapSite || !terms;
  let allMapPaths;
  if (wantFullMap) {
    allMapPaths = scoredEntries.map(x => x.e.path);
  } else {
    const matched = [];
    const seenPaths = new Set();
    for (const r of wikiSearchResults) {
      try {
        const p = new URL(r.url).pathname + new URL(r.url).search;
        if (p && !seenPaths.has(p)) { seenPaths.add(p); matched.push(p); }
      } catch (e) { /* ignore malformed search url */ }
    }
    for (const x of scoredEntries) {
      if (x.hitW <= 0) break;
      if (!seenPaths.has(x.e.path)) { seenPaths.add(x.e.path); matched.push(x.e.path); }
    }
    allMapPaths = matched;
  }
  const mapPaths = allMapPaths.slice(0, mapLimit);
  const siteMap = entries.length > 0 ? {
    host: siteInfo.host,
    kind: siteInfo.kind,
    origin: origin,
    total_urls: entries.length,
    returned: mapPaths.length,
    filtered: !wantFullMap,
    truncated: wantFullMap ? (entries.length > mapPaths.length || !!(indexData && indexData.hasMore)) : (allMapPaths.length > mapPaths.length),
    paths: mapPaths
  } : null;

  return { results, siteMap };
}
