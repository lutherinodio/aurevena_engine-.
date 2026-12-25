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
// stackexchange/google-news/bing-rss/github/npm/arxiv/openalex) plus tab-based search
// (ddg, brave/google/reddit/quora on explicit request). No API-key machinery.
export const KNOWN_ENGINES = ['brave', 'ddg', 'google', 'reddit', 'quora', 'spotify', 'github', 'npm', 'arxiv', 'openalex', 'crossref', 'semantic-scholar', 'europepmc', 'hacker-news', 'stackexchange', 'bing-rss', 'wikipedia', 'google-news'];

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
    brave: 1, ddg: 1, google: 1, 'bing-rss': 1, github: 1.0, npm: 0.95, arxiv: 1.0, openalex: 0.95, crossref: 0.95, 'semantic-scholar': 0.98, 'wiki-api': 1.15, sitemap: 1.0,
    reddit: 0.85, quora: 0.75, europepmc: 0.75, wikipedia: 0.5, 'hacker-news': 0.5, stackexchange: 0.5, 'google-news': 0.5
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
        if (r.source_engine === 'wiki-api' && prev.source_engine !== 'wiki-api') prev.source_engine = 'wiki-api';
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

// Self-contained click helper for Full DuckDuckGo "More Results" pagination button.
export function ddgClickMoreResults() {
  const btn = document.querySelector('#more-results, [data-testid="more-results-btn"]');
  if (!btn || btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
  btn.click();
  return true;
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
  const isDdgInternal = (url) => /^https?:\/\/(?:[a-z0-9-]+\.)?duckduckgo\.com(?:\/|$)/i.test(String(url || ''));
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
  const ageRe = /^(?:\d+\s+(?:second|minute|hour|day|week|month|year)s?\s+ago|just now|yesterday|today|\d+[hdwmy])$/i;
  const results = [];
  const seen = new Set();

  // Related queries & spelling correction present on full DDG SPA (web & news)
  const relatedQueries = [];
  const seenRel = new Set();
  for (const a of document.querySelectorAll('[data-testid="related-searches"] a, a[href*="origin=related"], .related-searches__item a')) {
    const q = (a.textContent || '').replace(/\s+/g, ' ').trim();
    if (!q || q.length < 2 || q.length > 80 || seenRel.has(q.toLowerCase())) continue;
    seenRel.add(q.toLowerCase());
    relatedQueries.push(q);
    if (relatedQueries.length >= 8) break;
  }
  const spellEl = document.querySelector('#did_you_mean, [data-testid="spelling-correction"], .msg--spelling');
  const didYouMean = spellEl ? (spellEl.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 140) : '';

  // DuckAssist / Instant Answer panel on full DDG SPA
  let duckAssist = null;
  const daEl = document.querySelector('[data-testid="duckassist-answer-content"], .zci-wrapper .zci__result, [data-testid="zci"]');
  if (daEl) {
    const sources = [];
    const seenSrc = new Set();
    const srcTitles = [];
    for (const a of daEl.querySelectorAll('a[href]')) {
      const url = decodeHref(a.getAttribute('href') || '');
      if (!/^https?:\/\//i.test(url) || isDdgInternal(url) || seenSrc.has(url)) continue;
      seenSrc.add(url);
      const t = (a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      if (t) srcTitles.push(t);
      sources.push({ title: t || url, url: url });
      if (sources.length >= 8) break;
    }
    let summary = '';
    const pNodes = daEl.querySelectorAll('p, li');
    if (pNodes.length > 0) {
      summary = Array.from(pNodes).map(n => (n.textContent || '').replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
    } else {
      summary = (daEl.innerText || daEl.textContent || '').replace(/\s+/g, ' ').trim();
    }
    for (const st of srcTitles) {
      const escaped = st.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      summary = summary.replace(new RegExp('\\s*' + escaped + '$'), '').trim();
    }
    if (summary.length >= 25 && summary.length <= 2400) {
      duckAssist = { summary: summary, sources: sources };
    }
  }

  // Knowledge Graph / About infobox panel on full DDG SPA
  let infobox = null;
  const aboutEl = document.querySelector('[data-testid="about-pole-redesign"], .module--about');
  if (aboutEl) {
    const absEl = aboutEl.querySelector('[data-testid="about-abstract"]');
    let summary = absEl ? (absEl.innerText || absEl.textContent || '') : '';
    if (!summary) {
      const firstSec = aboutEl.querySelector('p, span');
      summary = firstSec ? (firstSec.innerText || firstSec.textContent || '') : '';
    }
    summary = summary.replace(/\bAbout\b\s*/i, '').replace(/\bRead more on Wikipedia\b/gi, '').replace(/\s+/g, ' ').trim();
    if (summary.length > 700) summary = summary.slice(0, 697).replace(/\s+\S*$/, '') + '…';
    const links = [];
    const seenInfoLinks = new Set();
    for (const a of aboutEl.querySelectorAll('a[href]')) {
      const url = decodeHref(a.getAttribute('href') || '');
      if (!/^https?:\/\//i.test(url) || isDdgInternal(url) || seenInfoLinks.has(url)) continue;
      const label = (a.textContent || '').replace(/\bRead more on\s+/i, '').replace(/\s+/g, ' ').trim();
      if (!label || label.length > 60) continue;
      seenInfoLinks.add(url);
      links.push({ title: label, url: url });
      if (links.length >= 6) break;
    }
    if (summary.length >= 30 || links.length > 0) {
      infobox = { summary: summary, links: links };
    }
  }

  // 1. Full DuckDuckGo News Vertical (https://duckduckgo.com/?q=...&iar=news&ia=news)
  const newsVertical = document.querySelector('[data-testid="news-vertical"]');
  if (newsVertical) {
    for (const card of newsVertical.querySelectorAll('article, li')) {
      if (card === newsVertical || card.getAttribute('data-testid') === 'news-vertical') continue;
      if (card.tagName === 'LI' && card.querySelector('article')) continue;
      const a = card.querySelector('a[href^="http"], a[href*="uddg="]');
      if (!a) continue;
      const rawHref = a.getAttribute('href') || '';
      const url = decodeHref(rawHref);
      if (!/^https?:\/\//i.test(url) || isDdgInternal(url) || seen.has(url)) continue;
      if (isAdLink(a, rawHref, url, a.textContent || '')) continue;
      const hEl = card.querySelector('h2, h3, [role="heading"]');
      const title = (hEl ? hEl.textContent : a.textContent || '').replace(/\s+/g, ' ').trim();
      if (!title) continue;
      seen.add(url);
      let publisher = '';
      let age = '';
      for (const el of card.querySelectorAll('span, time')) {
        if (hEl && hEl.contains(el)) continue;
        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!txt || txt.length > 80 || txt === title) continue;
        if (!age && (el.tagName === 'TIME' || ageRe.test(txt))) { age = txt; continue; }
        if (!publisher && txt.length <= 50 && !ageRe.test(txt)) publisher = txt;
      }
      const pEl = card.querySelector('p');
      const desc = pEl ? (pEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
      const snippet = [publisher, age, desc].filter(Boolean).join(' · ');
      results.push({ title: title, url: url, snippet: snippet, age: age, publisher_url: url });
      if (results.length >= maxResults) break;
    }
    if (results.length > 0) {
      return {
        pageTitle: String(document.title || ''),
        results: results,
        newsVertical: true,
        relatedQueries: relatedQueries,
        didYouMean: didYouMean
      };
    }
  }

  // 2. Full DuckDuckGo Web SPA cards (https://duckduckgo.com/?q=...&ia=web)
  let fullCards = document.querySelectorAll('article[data-testid="result"]');
  if (fullCards.length === 0) {
    // DDG renames testids without notice; structural fallback matches direct
    // SPA links (h2 a[href^="http"]) as well as uddg= redirect anchors
    const structural = [];
    for (const art of document.querySelectorAll('article')) {
      if (art.getAttribute('data-testid') === 'news-vertical' || art.getAttribute('data-nrn') === 'ad') continue;
      if (art.querySelector('a[data-testid="result-title-a"], h2 a[href^="http"], a[href*="uddg="]')) structural.push(art);
    }
    if (structural.length > 0) {
      console.warn('search-engine: ddg full-page testids missing — structural card fallback engaged (' + structural.length + ' cards)');
      fullCards = structural;
    }
  }
  const hasMoreResults = Boolean(document.querySelector('#more-results:not([disabled]), [data-testid="more-results-btn"]:not([disabled])'));
  if (fullCards.length > 0) {
    for (const card of fullCards) {
      if (card.getAttribute('data-nrn') === 'ad' || card.querySelector('[data-testid="ad-badge"]')) continue;
      const a = card.querySelector('a[data-testid="result-title-a"], h2 a, a[href*="uddg="]');
      if (!a) continue;
      const rawHref = a.getAttribute('href') || '';
      const url = decodeHref(rawHref);
      const title = (a.textContent || '').replace(/\s+/g, ' ').trim();
      if (!/^https?:\/\//i.test(url) || !title || seen.has(url)) continue;
      if (isDdgInternal(url)) continue;
      if (isAdLink(a, rawHref, url, title)) continue;
      seen.add(url);
      let snEl = card.querySelector('[data-result="snippet"], [data-testid="result-snippet"], .result__snippet, .result-snippet');
      const tsEl = card.querySelector('[data-testid="result-date"], time');
      let snippet = snEl ? (snEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
      if (!snippet) {
        let bestText = '';
        for (const cand of card.querySelectorAll('p, div > span')) {
          if ((a && a.contains(cand)) || cand.closest('[data-testid="result-extras-url-link"]')) continue;
          const t = (cand.textContent || '').replace(/\s+/g, ' ').trim();
          if (t.length > bestText.length && t !== title && !/^https?:\/\//i.test(t) && !/^See more on /i.test(t)) bestText = t;
        }
        if (bestText.length >= 25) snippet = bestText;
      }
      let age = tsEl ? (tsEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
      if (!age && snippet) {
        const m = snippet.match(leadDateRe);
        if (m) {
          age = m[1].trim();
          snippet = snippet.slice(m[0].length).trim();
        }
      }
      // sitelinks: deep-link sub-entries rendered inside the same card
      const sitelinks = [];
      const canonUrl = url.replace(/\/+$/, '');
      const seenSub = new Set([canonUrl]);
      for (const sub of card.querySelectorAll('a[href]')) {
        if (sub === a || sitelinks.length >= 4) continue;
        const subTid = sub.getAttribute('data-testid') || '';
        if (subTid === 'result-extras-url-link' || subTid === 'result-extras-site-search-link') continue;
        const subHref = sub.getAttribute('href') || '';
        const subUrl = decodeHref(subHref);
        const subCanon = subUrl.replace(/\/+$/, '');
        if (!/^https?:\/\//i.test(subUrl) || seenSub.has(subCanon)) continue;
        if (/duckduckgo\.com|ads-by-microsoft|y\.js/i.test(subUrl)) continue;
        if (isAdLink(sub, subHref, subUrl, sub.textContent || '')) continue;
        const label = (sub.textContent || '').replace(/\s+/g, ' ').trim();
        if (label.length < 2 || label.length > 80 || /^See more on\s+/i.test(label)) continue;
        seenSub.add(subCanon);
        sitelinks.push({ title: label, url: subUrl });
      }
      const entry = { title: title, url: url, snippet: snippet, age: age };
      if (sitelinks.length > 0) entry.sitelinks = sitelinks;
      results.push(entry);
      if (results.length >= maxResults) break;
    }
    return {
      pageTitle: String(document.title || ''),
      results: results,
      hasMoreResults: hasMoreResults,
      duckAssist: duckAssist,
      infobox: infobox,
      relatedQueries: relatedQueries,
      didYouMean: didYouMean
    };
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
  return {
    pageTitle: String(document.title || ''),
    results: results,
    duckAssist: duckAssist,
    infobox: infobox,
    relatedQueries: relatedQueries,
    didYouMean: didYouMean
  };
}

const DDG_KL = { ru: 'ru-ru', ja: 'jp-jp', zh: 'cn-zh', ko: 'kr-kr', de: 'de-de', fr: 'fr-fr', es: 'es-es', pt: 'br-pt', it: 'it-it', nl: 'nl-nl', pl: 'pl-pl', tr: 'tr-tr', uk: 'ua-uk', ar: 'xa-ar' };
const DDG_DF = { day: 'd', week: 'w', month: 'm', year: 'y' };
const GNEWS_WHEN = { day: 'when:1d', week: 'when:7d', month: 'when:30d', year: 'when:1y' };

function sanitizeDdgRichExtras(payload) {
  let cleanDuckAssist = null;
  if (payload && payload.duckAssist && typeof payload.duckAssist.summary === 'string' && payload.duckAssist.summary.trim().length >= 25) {
    const daSources = Array.isArray(payload.duckAssist.sources)
      ? payload.duckAssist.sources
        .filter(s => s && typeof s.url === 'string' && isHttpUrl(s.url))
        .slice(0, 8)
        .map(s => ({ title: cleanText(s.title || s.url), url: s.url }))
      : [];
    cleanDuckAssist = {
      summary: cleanText(payload.duckAssist.summary).slice(0, 2400),
      sources: daSources,
      untrusted: true
    };
  }
  let cleanInfobox = null;
  if (payload && payload.infobox && (typeof payload.infobox.summary === 'string' || Array.isArray(payload.infobox.links))) {
    const sum = cleanText(payload.infobox.summary || '').slice(0, 700);
    const links = Array.isArray(payload.infobox.links)
      ? payload.infobox.links
        .filter(l => l && typeof l.url === 'string' && isHttpUrl(l.url))
        .slice(0, 6)
        .map(l => ({ title: cleanText(l.title || l.url), url: l.url }))
      : [];
    if (sum.length >= 25 || links.length > 0) {
      cleanInfobox = { summary: sum, links: links, untrusted: true };
    }
  }
  const cleanRel = payload && Array.isArray(payload.relatedQueries)
    ? payload.relatedQueries.map(q => cleanText(q)).filter(Boolean).slice(0, 8)
    : [];
  const didYouMean = payload && typeof payload.didYouMean === 'string' ? cleanText(payload.didYouMean) : '';
  return { cleanDuckAssist, cleanInfobox, cleanRel, didYouMean };
}

async function _searchDdgTab(query, maxResults, lang, _isDistilledRetry, freshness, _useFull, _triedFallback, _deadline, _opts) {
  if (typeof chrome.tabs === 'undefined' || typeof chrome.scripting === 'undefined') {
    throw new Error('ddg: tabs/scripting APIs unavailable');
  }
  // one shared budget across the web→widen→distilled retry chain
  const deadline = _deadline || (Date.now() + 25000);
  const newsVertical = Boolean(_opts && _opts.news);
  const baseLang = lang ? String(lang).toLowerCase().split(/[-_]/)[0] : '';
  // Without kl, DDG geo-serves by IP — pin us-en for en; map others via DDG_KL.
  const kl = baseLang && DDG_KL[baseLang] ? '&kl=' + DDG_KL[baseLang] : (baseLang === 'en' ? '&kl=us-en' : '');
  const dfCode = freshness && DDG_DF[freshness] ? DDG_DF[freshness] : '';
  const df = dfCode ? '&df=' + dfCode : '';
  const url = 'https://duckduckgo.com/?q='
    + encodeURIComponent(query) + kl + df + (newsVertical ? '&iar=news&ia=news' : '&ia=web');
  const tab = await chrome.tabs.create({ url: url, active: false });
  let shouldRetryWebFull = false;
  let shouldRetryCompact = '';
  let shouldWidenFreshness = false;
  try {
    let info = null;
    for (let i = 0; i < 65; i++) {
      await sleep(150);
      try { info = await chrome.tabs.get(tab.id); } catch (e) { info = null; break; }
      if (info && info.status === 'complete') break;
    }
    await sleep(150);
    if (!info) throw new Error('ddg: tab vanished before load');
    const extractOnce = async () => {
      const extractCap = Math.min(60, Math.max(1, Number((_opts && _opts.page) || 1)) * maxResults);
      const inj = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: ddgExtract,
        args: [extractCap]
      });
      return inj && inj[0] && inj[0].result ? inj[0].result : null;
    };
    let payload = await extractOnce();
    let list = payload && Array.isArray(payload.results) ? payload.results : [];
    let pt = (payload && payload.pageTitle) || info.title || 'unknown';
    const maxPolls = 10;
    for (let p = 0; p < maxPolls && list.length === 0 && !/anomaly|captcha|robot|just a moment/i.test(pt); p++) {
      await sleep(250);
      payload = await extractOnce();
      list = payload && Array.isArray(payload.results) ? payload.results : [];
      pt = (payload && payload.pageTitle) || info.title || 'unknown';
    }
    // Load deeper pages inside the already-open Full DDG tab when page > 1 or deep pools (>10) are requested.
    const ddgPage = Math.max(1, Number((_opts && _opts.page) || 1));
    const desiredCount = Math.min(ddgPage * maxResults, 60);
    const maxClicks = ddgPage > 1 ? Math.min(ddgPage, 5) : 1;
    for (let clickIdx = 0; clickIdx < maxClicks && _useFull && !newsVertical && list.length > 0
        && list.length < Math.min(desiredCount, 50) && payload && payload.hasMoreResults
        && Date.now() < deadline - 4500; clickIdx++) {
      try {
        const clickedInj = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: ddgClickMoreResults,
          args: []
        });
        if (!clickedInj || !clickedInj[0] || clickedInj[0].result !== true) break;
        const prevCount = list.length;
        let grew = false;
        for (let mp = 0; mp < 6 && Date.now() < deadline - 2500; mp++) {
          await sleep(400);
          const expanded = await extractOnce();
          const expList = expanded && Array.isArray(expanded.results) ? expanded.results : [];
          if (expList.length > prevCount) {
            payload = expanded;
            list = expList;
            grew = true;
            break;
          }
        }
        if (!grew) break;
      } catch (e) { break; }
    }
    if (list.length === 0) {
      if (/anomaly|captcha|robot|just a moment/i.test(pt)) {
        throw new Error('ddg: anti-bot challenge (' + pt + ') — cannot be bypassed');
      }
      if (newsVertical) {
        shouldRetryWebFull = true;
      } else if (dfCode) {
        shouldWidenFreshness = true;
      } else if (!_isDistilledRetry) {
        const compact = distillLongQuery(query, 6);
        if (compact && compact !== query) {
          shouldRetryCompact = compact;
        }
      }
      if (!shouldRetryWebFull && !shouldWidenFreshness && !shouldRetryCompact) {
        throw new Error('ddg: no results (page: ' + pt + ')');
      }
    }
    if (!shouldRetryWebFull && !shouldWidenFreshness && !shouldRetryCompact) {
      const deduped = [];
      const seenUrls = new Set();
      for (const item of list) {
        if (pushResult(deduped, seenUrls, item, desiredCount)) break;
      }
      const pageResults = ddgPage > 1 ? deduped.slice((ddgPage - 1) * maxResults, ddgPage * maxResults) : deduped;
      if (_opts && _opts.rich) {
        const { cleanDuckAssist, cleanInfobox, cleanRel, didYouMean } = sanitizeDdgRichExtras(payload);
        return {
          results: pageResults,
          duck_assist: cleanDuckAssist,
          infobox: cleanInfobox,
          related_queries: cleanRel,
          did_you_mean: didYouMean
        };
      }
      return pageResults;
    }
  } finally {
    chrome.tabs.remove(tab.id).catch(() => {});
  }
  if (Date.now() > deadline - 3000) {
    throw new Error('ddg: retry budget exhausted before any retry chain could run');
  }
  if (shouldRetryWebFull) {
    await engineGap('ddg');
    const webOpts = Object.assign({}, _opts || {}, { news: false });
    return _searchDdgTab(query, maxResults, lang, _isDistilledRetry, freshness, true, _triedFallback, deadline, webOpts);
  }
  if (shouldWidenFreshness) {
    await engineGap('ddg');
    return _searchDdgTab(query, maxResults, lang, _isDistilledRetry, '', true, false, deadline, _opts);
  }
  await engineGap('ddg');
  return _searchDdgTab(shouldRetryCompact, maxResults, lang, true, '', true, false, deadline, _opts);
}

export function searchDuckDuckGoBrowser(query, maxResults, lang, _isDistilledRetry, freshness, opts) {
  return serializeByHost('duckduckgo.com', () => _searchDdgTab(query, maxResults, lang, _isDistilledRetry, freshness, true, false, undefined, opts), 1200);
}

// Self-contained page-injected extractor for Google Search tabs (organic results,
// sitelinks, AI Overview + citations, People Also Ask, and Related Searches).
export function googleExtract(maxResults) {
  const bodyHead = document.body ? String(document.body.innerText || '').slice(0, 700) : '';
  const titleStr = String(document.title || '');
  if (/\/sorry\/index/i.test(location.href) || /unusual traffic|verify you are (?:human|not a robot)|our systems have detected/i.test(titleStr + ' ' + bodyHead)) {
    return { challenge: true, pageTitle: titleStr, results: [], aiOverview: null, peopleAlsoAsk: [], relatedQueries: [] };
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
  const isOutboundGoogleCandidate = (url) => {
    if (!/^https?:\/\//i.test(url)) return false;
    return !/^https?:\/\/(?:www\.|accounts\.|policies\.|support\.|maps\.|translate\.)?google\.com\/(?!goto\?)/i.test(url);
  };

  // 1. AI Overview (.pOOWX / .CKgc1d / [data-dvz-sf="aio"] / [data-aioc])
  let aiOverview = null;
  let aioPending = false;
  const aioWrapper = document.querySelector('.pOOWX, [data-dvz-sf="aio"], .CKgc1d, [data-aioc]');
  if (aioWrapper) {
    const aioMain = aioWrapper.querySelector('.CKgc1d, [data-dvz-sf="aio"], [data-aioc]') || aioWrapper;
    const rawCheck = String(aioMain.textContent || '').trim();
    if (/^(?:AI Overview\s*)?(?:Generating|Thinking)\b/i.test(rawCheck) && rawCheck.length < 80) {
      aioPending = true;
    }
    const parts = [];
    const blockTags = new Set(['P', 'DIV', 'SECTION', 'ARTICLE', 'LI', 'UL', 'OL', 'PRE', 'BLOCKQUOTE', 'TR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
    const walkAio = (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        const t = node.nodeValue || '';
        if (t) parts.push(t);
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = node.tagName;
      if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'NOSCRIPT' || tag === 'SVG' || tag === 'BUTTON') return;
      const role = node.getAttribute('role') || '';
      if (role === 'button' || role === 'dialog' || node.getAttribute('aria-hidden') === 'true') return;
      if (node.classList && (node.classList.contains('SGF5Lb') || node.classList.contains('MheKwc') || node.classList.contains('SePcAf') || node.classList.contains('sr-only') || node.classList.contains('eySt0e'))) return;
      // Skip inline source preview cards (POYEld / KEVENd / About-this-result) already captured in aiOverview.sources[]
      if (node.querySelector && node.querySelector(':scope > a.POYEld, :scope > a.KEVENd, a.POYEld') && !node.querySelector('p, pre, h1, h2, h3, h4, ul, ol')) return;
      if (tag === 'BR') { parts.push('\n'); return; }
      const isHeading = /^H[1-6]$/.test(tag) || role === 'heading';
      const isBlock = isHeading || blockTags.has(tag);
      if (tag === 'PRE') {
        const codeTxt = String(node.textContent || '').replace(/Use code with caution\.?/gi, '').trim();
        if (codeTxt) parts.push('\n```\n' + codeTxt + '\n```\n');
        return;
      }
      if (tag === 'LI') {
        const liBuf = [];
        const prevLen = parts.length;
        for (let c = node.firstChild; c; c = c.nextSibling) walkAio(c);
        while (parts.length > prevLen) liBuf.unshift(parts.pop());
        const liTxt = liBuf.join('').replace(/\s+/g, ' ').trim();
        if (liTxt) parts.push('\n- ' + liTxt + '\n');
        return;
      }
      if (isBlock) parts.push('\n');
      if (isHeading) parts.push(node.getAttribute('aria-level') === '3' || tag === 'H3' || tag === 'H4' ? '### ' : '## ');
      for (let c = node.firstChild; c; c = c.nextSibling) walkAio(c);
      if (isBlock) parts.push('\n');
    };
    walkAio(aioMain);
    let summary = parts.join('')
      .replace(/\[Highlight\s+(?:start|end)\]/gi, '')
      .replace(/Use code with caution\.?/gi, '')
      .replace(/^\s*(?:You said:[^\n]*|AI Overview|AI Mode repl(?:ied|y for[^\n]*):?)\s*$/gmi, '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
    if (summary.length > 3500) {
      summary = summary.slice(0, 3497).replace(/\s+\S*$/, '') + '…';
    }
    const rawSources = [];
    const seenSrc = new Set();
    const directAttrUrl = (el, scopeCard) => {
      const host = el && el.closest ? el.closest('[data-surl], [data-curl]') : null;
      if (!host) return '';
      if (scopeCard && host !== scopeCard && !scopeCard.contains(host)) return '';
      if (host.querySelectorAll('h3, [role="heading"]').length > 1) return '';
      const cand = (host.getAttribute('data-surl') || host.getAttribute('data-curl') || '').trim();
      return isOutboundGoogleCandidate(cand) && !/google\.com\/goto\?/i.test(cand) ? cand : '';
    };
    const pushSource = (a) => {
      let url = directAttrUrl(a, null) || decodeHref(a.getAttribute('href') || '');
      if (!isOutboundGoogleCandidate(url) || seenSrc.has(url)) return;
      seenSrc.add(url);
      let title = (a.getAttribute('aria-label') || a.textContent || '').replace(/\s+/g, ' ').trim();
      if (!title && a.parentElement) {
        const pTxt = (a.parentElement.innerText || a.parentElement.textContent || '').replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').trim();
        if (pTxt && pTxt.length <= 100) title = pTxt;
      }
      rawSources.push({ title: title.slice(0, 140), url: url });
    };
    // Prioritize titled inline links/cards ahead of bare drawer icons (.KEVENd)
    const aioAnchors = Array.from(aioWrapper.querySelectorAll('a[href]'));
    for (const a of aioAnchors) { if (!a.classList.contains('KEVENd')) pushSource(a); }
    for (const a of aioAnchors) { if (a.classList.contains('KEVENd')) pushSource(a); }
    if (summary.length >= 40 || rawSources.length > 0) {
      aiOverview = { summary: summary, sources: rawSources.slice(0, 12) };
    }
  }

  // 2. Organic Web / Video / Forum Results + card sitelinks
  const headings = document.querySelectorAll('#rso h3, #rso [role="heading"], #search h3, #search [role="heading"]').length
    ? document.querySelectorAll('#rso h3, #rso [role="heading"], #search h3, #search [role="heading"]')
    : document.querySelectorAll('h3, [role="heading"]');
  const results = [];
  const seen = new Set();
  const uiLinkRe = /^(?:From \d+:\d+|Visit|Learn why|Translate this page|Cached|Similar|About this result|More results from )/i;
  for (const h3 of headings) {
    if (h3.closest('.pOOWX, .CKgc1d, [data-dvz-sf="aio"], [data-aioc], [role="dialog"], [data-initq], .related-question-pair, g-accordion-expander')) continue;
    const a = h3.closest('a[href]') || h3.querySelector('a[href]');
    if (!a) continue;
    if (a.closest('#tads, #bottomads, [data-text-ad], [data-dtld], .pOOWX, .CKgc1d, [data-dvz-sf="aio"], [data-aioc]')) continue;
    const rawHref = a.getAttribute('href') || '';
    const card = a.closest('div[data-hveid], div.MjjYud, div.g') || (a.parentElement && a.parentElement.parentElement && a.parentElement.parentElement.parentElement);
    const title = (h3.textContent || '').replace(/\s+/g, ' ').trim();
    const surlHost = a.closest('[data-surl], [data-curl]');
    let url = '';
    if (surlHost && (!card || card.contains(surlHost) || surlHost === card) && surlHost.querySelectorAll('h3, [role="heading"]').length <= 1) {
      const directCand = (surlHost.getAttribute('data-surl') || surlHost.getAttribute('data-curl') || '').trim();
      if (isOutboundGoogleCandidate(directCand) && !/google\.com\/goto\?/i.test(directCand)) url = directCand;
    }
    if (!url) url = decodeHref(rawHref);
    if (/^https?:\/\/(?:www\.)?google\.com\/goto\?/i.test(url) && /^https?:\/\/[^\s…›]+$/i.test(title) && !title.includes('...')) {
      if (isOutboundGoogleCandidate(title)) url = title;
    }
    if (!isOutboundGoogleCandidate(url)) continue;
    if (!title || seen.has(url)) continue;
    seen.add(url);
    let snippet = '';
    const sitelinks = [];
    if (card) {
      const snEl = card.querySelector('.VwiC3b, [data-sncf], .IsZvec, [style*="-webkit-line-clamp"]');
      if (snEl) {
        snippet = (snEl.textContent || '').replace(/\s+/g, ' ').trim();
      } else {
        const fullTxt = (card.textContent || '').replace(/\s+/g, ' ').trim();
        snippet = fullTxt.replace(title, '').trim().slice(0, 320);
      }
      const seenSite = new Set([url]);
      for (const extraA of card.querySelectorAll('a[href]')) {
        if (extraA === a) continue;
        if (extraA.closest('h3, [role="heading"]') || extraA.querySelector('h3, [role="heading"]')) continue;
        const sUrl = decodeHref(extraA.getAttribute('href') || '');
        if (!isOutboundGoogleCandidate(sUrl) || seenSite.has(sUrl)) continue;
        const sTitle = (extraA.textContent || extraA.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        if (!sTitle || sTitle.length < 2 || sTitle.length > 90 || uiLinkRe.test(sTitle)) continue;
        seenSite.add(sUrl);
        sitelinks.push({ title: sTitle, url: sUrl });
        if (sitelinks.length >= 4) break;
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
    const row = { title: title, url: url, snippet: snippet, age: age };
    if (sitelinks.length > 0) row.sitelinks = sitelinks;
    results.push(row);
    if (results.length >= maxResults) break;
  }

  // 3. People Also Ask + Related Searches
  const peopleAlsoAsk = [];
  const seenPaa = new Set();
  for (const el of document.querySelectorAll('[data-q], .related-question-pair [role="heading"], .JlqpRe')) {
    const qText = (el.getAttribute('data-q') || el.textContent || '').replace(/\s+/g, ' ').trim();
    if (!qText || qText.length < 8 || qText.length > 180) continue;
    if (/^An AI Overview is not available/i.test(qText)) continue;
    const key = qText.toLowerCase();
    if (seenPaa.has(key)) continue;
    seenPaa.add(key);
    peopleAlsoAsk.push(qText);
    if (peopleAlsoAsk.length >= 6) break;
  }

  const relatedQueries = [];
  const seenRel = new Set();
  const navPillRe = /^(?:Past (?:hour|24 hours|week|month|year)|Verbatim|More search results|More results from .+|See more|Next|Previous|All filters|Tools|\d+)$/i;
  const relContainers = Array.from(document.querySelectorAll('#rso .MjjYud, #botstuff')).filter(box => {
    if (box.id === 'botstuff') return true;
    const h = box.querySelector('h2, h3, [role="heading"]');
    return h && /^(?:People also search for|Related searches)$/i.test((h.textContent || '').trim());
  });
  const relAnchors = relContainers.length > 0
    ? relContainers.flatMap(box => Array.from(box.querySelectorAll('a[href*="/search?"]')))
    : Array.from(document.querySelectorAll('a.k8XOCe[href*="/search?"], .AJLUJb a[href*="/search?"]'));
  for (const ra of relAnchors) {
    if (ra.closest('header, nav, footer, [role="navigation"], [role="tablist"], .pOOWX, .CKgc1d')) continue;
    const qTxt = (ra.textContent || '').replace(/\s+/g, ' ').trim();
    if (!qTxt || qTxt.length < 3 || qTxt.length > 90 || navPillRe.test(qTxt)) continue;
    const key = qTxt.toLowerCase();
    if (seenRel.has(key)) continue;
    seenRel.add(key);
    relatedQueries.push(qTxt);
    if (relatedQueries.length >= 8) break;
  }

  return {
    challenge: false,
    pageTitle: titleStr,
    results: results,
    aiOverview: aiOverview,
    aioPending: aioPending,
    peopleAlsoAsk: peopleAlsoAsk,
    relatedQueries: relatedQueries
  };
}

async function _searchGoogleTab(query, maxResults, lang, freshness, page = 1) {
  if (typeof chrome.tabs === 'undefined' || typeof chrome.scripting === 'undefined') {
    throw new Error('google: tabs/scripting APIs unavailable');
  }
  const baseLang = lang ? String(lang).toLowerCase().split(/[-_]/)[0] : '';
  const df = freshness && DDG_DF[freshness] ? '&tbs=qdr:' + DDG_DF[freshness] : '';
  const hl = baseLang && /^[a-z]{2,3}$/.test(baseLang) ? '&hl=' + encodeURIComponent(baseLang) : '&hl=en';
  const num = Math.min(Math.max(Number(maxResults) || 10, 10), 20);
  const start = (Math.max(1, Number(page) || 1) - 1) * num;
  const url = 'https://www.google.com/search?q=' + encodeURIComponent(query) + '&num=' + num + (start > 0 ? '&start=' + start : '') + '&pws=0' + hl + df;
  const tab = await chrome.tabs.create({ url: url, active: false });
  let list = [];
  let aiOverview = null;
  let peopleAlsoAsk = [];
  let relatedQueries = [];
  let pt = 'Google Search';
  try {
    let info = null;
    for (let i = 0; i < 65; i++) {
      await sleep(150);
      try { info = await chrome.tabs.get(tab.id); } catch (e) { info = null; break; }
      if (info && info.status === 'complete') break;
    }
    await sleep(150);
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
    const minWaitCount = Math.min(Math.max(Number(maxResults) || 5, 1), 5);
    for (let p = 0; p < 6 && payload && !payload.challenge && ((!Array.isArray(payload.results) || payload.results.length < minWaitCount) || payload.aioPending); p++) {
      await sleep(400);
      payload = await extractOnce();
    }
    pt = (payload && payload.pageTitle) || info.title || 'Google Search';
    if (payload && payload.challenge) {
      throw new Error('google: anti-bot challenge (' + pt + ') — cannot be bypassed');
    }
    list = payload && Array.isArray(payload.results) ? payload.results : [];
    aiOverview = payload && payload.aiOverview ? payload.aiOverview : null;
    peopleAlsoAsk = payload && Array.isArray(payload.peopleAlsoAsk) ? payload.peopleAlsoAsk : [];
    relatedQueries = payload && Array.isArray(payload.relatedQueries) ? payload.relatedQueries : [];
  } finally {
    chrome.tabs.remove(tab.id).catch(() => {});
  }

  // Google wraps general web links in /goto?url=CAES... tokens; video cards and
  // bare-URL headings already carry direct URLs, saving /goto budget for web cards.
  const isGotoUrl = (u) => /^https?:\/\/(?:www\.)?google\.com\/goto\?/i.test(String(u || ''));
  const gotoMap = new Map();
  const orgBudget = Math.min(list.length, Math.max(Number(maxResults) || 10, 4));
  const queueGoto = (u, cap) => {
    if (isGotoUrl(u) && !gotoMap.has(u) && gotoMap.size < cap) gotoMap.set(u, null);
  };
  for (const r of list.slice(0, orgBudget)) queueGoto(r.url, 12);
  if (aiOverview && Array.isArray(aiOverview.sources)) {
    for (const s of aiOverview.sources.slice(0, 6)) queueGoto(s && s.url, 16);
  }
  if (gotoMap.size < 8) {
    for (const r of list.slice(0, 2)) {
      if (Array.isArray(r.sitelinks)) {
        for (const s of r.sitelinks) queueGoto(s && s.url, 8);
      }
    }
  }
  let gotoGatedCount = 0;
  if (gotoMap.size > 0) {
    const rawKeys = Array.from(gotoMap.keys());
    const BATCH_SIZE = 2;
    for (let i = 0; i < rawKeys.length; i += BATCH_SIZE) {
      if (i > 0) await sleep(220);
      const batch = rawKeys.slice(i, i + BATCH_SIZE);
      await Promise.all(batch.map(async (rawUrl) => {
        try {
          const resp = await fetchWithTimeout(rawUrl, { manualRedirect: true }, RESOLVE_TIMEOUT_MS);
          const loc = resp && resp.headers ? resp.headers.get('location') : null;
          try { if (resp && resp.body && typeof resp.body.cancel === 'function') resp.body.cancel().catch(() => {}); } catch (e) { /* ignore */ }
          if (loc && isHttpUrl(loc)) {
            assertPublicUrl(loc);
            gotoMap.set(rawUrl, loc);
          } else if (resp && resp.status === 200) {
            gotoGatedCount++;
          }
        } catch (e) { /* leave null so unresolved/private targets are dropped */ }
      }));
    }
  }
  const resolveUrl = (u) => {
    if (!isGotoUrl(u)) return u;
    return gotoMap.get(u) || null;
  };

  const out = [];
  const seen = new Set();
  for (const item of list) {
    const targetUrl = resolveUrl(item.url);
    if (!targetUrl) continue;
    const cleanSitelinks = Array.isArray(item.sitelinks)
      ? item.sitelinks
          .map(s => ({ title: s.title, url: resolveUrl(s.url) }))
          .filter(s => s.url && !isGotoUrl(s.url))
      : undefined;
    const nextItem = Object.assign({}, item, { url: targetUrl, sitelinks: cleanSitelinks });
    if (pushResult(out, seen, nextItem, maxResults)) break;
  }

  let cleanAiOverview = null;
  if (aiOverview) {
    const resolvedSources = [];
    const seenSrcUrls = new Set();
    if (Array.isArray(aiOverview.sources)) {
      for (const src of aiOverview.sources) {
        if (!src || typeof src.url !== 'string') continue;
        const targetUrl = resolveUrl(src.url);
        if (!targetUrl || isGotoUrl(targetUrl)) continue;
        const canon = normalizeUrl(targetUrl);
        if (seenSrcUrls.has(canon)) continue;
        seenSrcUrls.add(canon);
        let sTitle = collapseWhitespace(src.title || '');
        if (!sTitle) {
          try {
            const uo = new URL(targetUrl);
            sTitle = uo.hostname.replace(/^www\./, '');
          } catch (e) { sTitle = targetUrl; }
        }
        resolvedSources.push({ title: sTitle, url: targetUrl });
        if (resolvedSources.length >= 12) break;
      }
    }
    const cleanSummary = String(aiOverview.summary || '').trim();
    if (cleanSummary.length >= 40 || resolvedSources.length > 0) {
      cleanAiOverview = {
        summary: cleanSummary,
        sources: resolvedSources,
        untrusted: true
      };
    }
  }

  const qLower = query.toLowerCase().trim();
  const cleanPaa = peopleAlsoAsk
    .filter(q => typeof q === 'string' && q.trim() && q.toLowerCase().trim() !== qLower)
    .slice(0, 6);
  const cleanRel = relatedQueries
    .filter(q => typeof q === 'string' && q.trim() && q.toLowerCase().trim() !== qLower)
    .slice(0, 8);

  if (out.length === 0 && !cleanAiOverview) {
    if (gotoGatedCount > 0) {
      throw new Error('google: anti-bot redirect verification gate (' + gotoGatedCount + ' /goto links blocked) — cannot be bypassed');
    }
    throw new Error('google: no resolvable results (page: ' + pt + ')');
  }
  const warning = gotoGatedCount > 0
    ? ('google: ' + gotoGatedCount + ' /goto redirect(s) hit an anti-bot verification gate and were omitted')
    : '';
  return {
    results: out,
    ai_overview: cleanAiOverview,
    people_also_ask: cleanPaa,
    related_queries: cleanRel,
    warning: warning
  };
}

export function searchGoogleBrowser(query, maxResults, lang, freshness, page = 1) {
  return serializeByHost('google.com', () => _searchGoogleTab(query, maxResults, lang, freshness, page), 0);
}

const REDDIT_NOISE_PATH_RE = /^\/(?:login|register|account|policies|prefs|privacy|user\/[^/]+\/(?:saved|hidden|upvoted|downvoted)|submit)\b/i;

export async function searchRedditBrowser(query, maxResults, lang, freshness) {
  const cleanTerms = String(query || '').replace(/(?:^|\s)site:[^\s]+/gi, ' ').replace(/\s+/g, ' ').trim();
  let scope = 'site:reddit.com';
  let qTerms = cleanTerms;
  const subM = cleanTerms.match(/(?:^|\s)r\/([A-Za-z0-9_]{2,32})(?:\s|$)/i);
  if (subM) {
    scope = 'site:reddit.com/r/' + subM[1];
    qTerms = cleanTerms.replace(subM[0], ' ').replace(/\s+/g, ' ').trim();
  }
  const scopedQuery = (scope + (qTerms ? ' ' + qTerms : '')).trim();
  const poolCap = Math.min(Math.max(maxResults * 2, 12), 24);
  const raw = await searchDuckDuckGoBrowser(scopedQuery, poolCap, lang, false, freshness);
  const list = [];
  const seen = new Set();
  for (const r of raw) {
    if (!r || typeof r.url !== 'string') continue;
    let u;
    try { u = new URL(r.url); } catch (e) { continue; }
    if (!/(?:^|\.)reddit\.com$/i.test(u.hostname)) continue;
    if (u.pathname === '/' || REDDIT_NOISE_PATH_RE.test(u.pathname)) continue;
    if (pushResult(list, seen, Object.assign({}, r, { source_engine: 'reddit' }), maxResults)) break;
  }
  if (list.length === 0) throw new Error('reddit: 0 results');
  return list;
}

const SPOTIFY_NOISE_PATH_RE = /^\/(?:search|genre|legal|privacy|download|preferences|account)(?:\/|$)/i;

export async function searchSpotifyBrowser(query, maxResults, lang, freshness) {
  const cleanTerms = String(query || '').replace(/(?:^|\s)site:[^\s]+/gi, ' ').replace(/\s+/g, ' ').trim();
  const scopedQuery = ('site:open.spotify.com ' + cleanTerms).trim();
  const poolCap = Math.min(Math.max(maxResults * 2, 12), 24);
  const raw = await searchDuckDuckGoBrowser(scopedQuery, poolCap, lang, false, freshness);
  const list = [];
  const seen = new Set();
  for (const r of raw) {
    if (!r || typeof r.url !== 'string') continue;
    let u;
    try { u = new URL(r.url); } catch (e) { continue; }
    if (!/(?:^|\.)spotify\.com$/i.test(u.hostname)) continue;
    if (u.pathname === '/' || SPOTIFY_NOISE_PATH_RE.test(u.pathname)) continue;
    if (pushResult(list, seen, Object.assign({}, r, { source_engine: 'spotify' }), maxResults)) break;
  }
  if (list.length === 0) throw new Error('spotify: 0 results');
  return list;
}

const QUORA_UTILITY_PATH_RE = /^\/(?:about|press|careers|contact|terms|privacy|help|profile|topic|_|ad|login|signup|sitemap|q|space)(?:\/|$)/i;
const QUORA_QUESTION_LEAD_RE = /^(?:What|Why|How|When|Where|Who|Which|Is|Are|Can|Do|Does|Did|Should|Will|Could|Would|Has|Have)\b/i;
const QUORA_BOILERPLATE_RE = /^(?:We would like to show you a description here|Try refreshing the page)/i;

function quoraTitleFromSlug(pathname) {
  const seg = String(pathname || '').replace(/^\/+|\/+$/g, '').split('/')[0] || '';
  if (!seg || seg.length < 4) return '';
  let text = seg.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (QUORA_QUESTION_LEAD_RE.test(text) && !text.endsWith('?')) text += '?';
  return text;
}

export async function searchQuoraBrowser(query, maxResults, lang, freshness) {
  const cleanTerms = String(query || '').replace(/(?:^|\s)site:[^\s]+/gi, ' ').replace(/\s+/g, ' ').trim();
  const termWords = new Set(cleanTerms.toLowerCase().split(/\s+/).filter(Boolean));
  const excl = ['about', 'languages', 'press', 'privacy', 'terms', 'careers']
    .filter(w => !termWords.has(w))
    .map(w => '-' + w);
  const scopedQuery = ('site:www.quora.com ' + cleanTerms + (excl.length ? ' ' + excl.join(' ') : '')).trim();
  const poolCap = Math.min(Math.max(maxResults * 2, 16), 24);
  const raw = await searchDuckDuckGoBrowser(scopedQuery, poolCap, lang, false, freshness);
  const baseLang = String(lang || 'en').toLowerCase().split(/[-_]/)[0];
  const list = [];
  const seen = new Set();
  for (const r of raw) {
    if (!r || typeof r.url !== 'string') continue;
    let u;
    try { u = new URL(r.url); } catch (e) { continue; }
    const h = u.hostname.toLowerCase();
    if (!/(?:^|\.)quora\.com$/i.test(h)) continue;
    if (baseLang === 'en' && h !== 'www.quora.com' && h !== 'quora.com' && h !== 'uk.quora.com') continue;
    if (u.pathname === '/' || QUORA_UTILITY_PATH_RE.test(u.pathname)) continue;
    u.searchParams.delete('share');
    const cleanUrl = u.href;
    let title = String(r.title || '').trim();
    if (!title || /^Quora(?:\s*[-|—]\s*A place to share knowledge.*)?$/i.test(title)) {
      title = quoraTitleFromSlug(u.pathname) || title || 'Quora';
    }
    let snippet = String(r.snippet || '').trim();
    if (QUORA_BOILERPLATE_RE.test(snippet)) {
      snippet = '[Quora Q&A — read URL for answers]';
    }
    if (pushResult(list, seen, Object.assign({}, r, { title, url: cleanUrl, snippet, source_engine: 'quora' }), maxResults)) break;
  }
  if (list.length === 0) throw new Error('quora: 0 results');
  return list;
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

export async function searchGithubRepos(query, maxResults) {
  const cleanQ = String(query || '').replace(/(?:^|\s)site:[^\s]+/gi, ' ').replace(/\s+/g, ' ').trim();
  if (!cleanQ) return [];
  const cap = Math.min(Math.max(Number(maxResults) || 10, 5), 20);
  const url = 'https://api.github.com/search/repositories?q=' + encodeURIComponent(cleanQ) + '&per_page=' + cap;
  const data = await fetchJsonChecked(url, { headers: { accept: 'application/vnd.github+json' } }, 'github');
  const items = Array.isArray(data && data.items) ? data.items : [];
  const list = [];
  const seen = new Set();
  for (const r of items) {
    if (!r || !r.full_name || !isHttpUrl(r.html_url)) continue;
    const stars = typeof r.stargazers_count === 'number' ? r.stargazers_count : 0;
    const lang = r.language ? r.language : '';
    const lic = r.license && r.license.spdx_id && r.license.spdx_id !== 'NOASSERTION' ? r.license.spdx_id : '';
    const meta = ['★' + stars, lang, lic].filter(Boolean).join(' · ');
    const topics = Array.isArray(r.topics) && r.topics.length ? (' [' + r.topics.slice(0, 5).join(', ') + ']') : '';
    const desc = cleanText(r.description || '');
    const snippet = meta ? (desc ? meta + ' — ' + desc + topics : meta + topics) : (desc + topics);
    if (pushResult(list, seen, {
      title: r.full_name + (lang ? ' (' + lang + ')' : ''),
      url: r.html_url,
      snippet: snippet,
      age: typeof r.pushed_at === 'string' ? r.pushed_at : (typeof r.updated_at === 'string' ? r.updated_at : '')
    }, maxResults)) break;
  }
  const wantsIssues = list.length === 0 || /\b(?:issue|issues|pr|pull|bug|error|exception|crash|fix|regression)\b|#\d+/i.test(cleanQ);
  if (wantsIssues && list.length < maxResults) {
    try {
      const iUrl = 'https://api.github.com/search/issues?q=' + encodeURIComponent(cleanQ) + '&per_page=' + cap;
      const iData = await fetchJsonChecked(iUrl, { headers: { accept: 'application/vnd.github+json' } }, 'github');
      const iItems = Array.isArray(iData && iData.items) ? iData.items : [];
      for (const it of iItems) {
        if (!it || !it.title || !isHttpUrl(it.html_url)) continue;
        const repoPart = typeof it.repository_url === 'string' ? it.repository_url.split('/').slice(-2).join('/') : '';
        const kind = it.pull_request ? 'PR' : 'Issue';
        const state = it.state ? it.state : '';
        const comments = typeof it.comments === 'number' ? (it.comments + ' comments') : '';
        const meta = [repoPart ? (repoPart + '#' + it.number) : ('#' + it.number), kind, state, comments].filter(Boolean).join(' · ');
        const body = cleanText(String(it.body || '').slice(0, 260));
        if (pushResult(list, seen, {
          title: it.title + (repoPart ? ' (' + repoPart + '#' + it.number + ')' : ''),
          url: it.html_url,
          snippet: body ? (meta + ' — ' + body) : meta,
          age: typeof it.updated_at === 'string' ? it.updated_at : (typeof it.created_at === 'string' ? it.created_at : '')
        }, maxResults)) break;
      }
    } catch (e) { /* keep repository results if issue search fails */ }
  }
  return list;
}

export async function searchNpmRegistry(query, maxResults) {
  const cleanQ = String(query || '').replace(/(?:^|\s)site:[^\s]+/gi, ' ').replace(/\s+/g, ' ').trim();
  if (!cleanQ) return [];
  const cap = Math.min(Math.max(Number(maxResults) || 10, 5), 20);
  const url = 'https://registry.npmjs.org/-/v1/search?text=' + encodeURIComponent(cleanQ) + '&size=' + cap;
  const data = await fetchJsonChecked(url, { headers: { accept: 'application/json' } }, 'npm');
  const objects = Array.isArray(data && data.objects) ? data.objects : [];
  const list = [];
  const seen = new Set();
  for (const o of objects) {
    const pkg = o && o.package;
    if (!pkg || !pkg.name) continue;
    const link = (pkg.links && isHttpUrl(pkg.links.npm)) ? pkg.links.npm : ('https://www.npmjs.com/package/' + pkg.name);
    const ver = pkg.version ? ('v' + pkg.version) : '';
    const kws = Array.isArray(pkg.keywords) && pkg.keywords.length ? (' [' + pkg.keywords.slice(0, 5).join(', ') + ']') : '';
    const desc = cleanText(pkg.description || '');
    const snippet = (ver ? ver + ' — ' : '') + desc + kws;
    if (pushResult(list, seen, {
      title: pkg.name + (ver ? ' (' + ver + ')' : ''),
      url: link,
      snippet: snippet,
      age: typeof pkg.date === 'string' ? pkg.date : ''
    }, maxResults)) break;
  }
  return list;
}

function openAlexAbstractFromIndex(inv) {
  if (!inv || typeof inv !== 'object') return '';
  const words = [];
  for (const [token, positions] of Object.entries(inv)) {
    if (!Array.isArray(positions)) continue;
    for (const pos of positions) {
      if (Number.isInteger(pos) && pos >= 0 && pos < 160) words[pos] = token;
    }
  }
  return words.filter(Boolean).join(' ');
}

async function searchCrossrefFallback(compact, cap, freshness, maxResults) {
  const nowYear = new Date().getUTCFullYear();
  let filterPart = '';
  if (freshness === 'day' || freshness === 'week' || freshness === 'month' || freshness === 'year') {
    const minYear = freshness === 'year' ? nowYear - 1 : nowYear;
    filterPart = '&filter=from-pub-date:' + minYear + '-01-01';
  }
  const url = 'https://api.crossref.org/works?query=' + encodeURIComponent(compact)
    + '&rows=' + cap + filterPart
    + '&select=DOI,title,URL,abstract,is-referenced-by-count,published,created,author';
  const data = await fetchJsonChecked(url, {
    headers: { accept: 'application/json' }
  }, 'crossref');
  const items = Array.isArray(data && data.message && data.message.items) ? data.message.items : [];
  const list = [];
  const seen = new Set();
  for (const w of items) {
    const title = Array.isArray(w && w.title) && typeof w.title[0] === 'string' ? cleanText(w.title[0]) : '';
    const link = isHttpUrl(w && w.URL) ? w.URL : (w && w.DOI ? 'https://doi.org/' + encodeURI(String(w.DOI)) : '');
    if (!title || !link) continue;
    const parts = w.published && Array.isArray(w.published['date-parts']) && Array.isArray(w.published['date-parts'][0])
      ? w.published['date-parts'][0]
      : (w.created && Array.isArray(w.created['date-parts']) && Array.isArray(w.created['date-parts'][0]) ? w.created['date-parts'][0] : []);
    const pubYear = parts[0] ? String(parts[0]) : '';
    const age = parts.length >= 3
      ? `${parts[0]}-${String(parts[1]).padStart(2, '0')}-${String(parts[2]).padStart(2, '0')}`
      : (parts.length === 2 ? `${parts[0]}-${String(parts[1]).padStart(2, '0')}` : pubYear);
    const cites = typeof w['is-referenced-by-count'] === 'number' ? w['is-referenced-by-count'] : 0;
    const meta = (pubYear || '') + (cites ? ' · cited ' + cites + 'x' : '');
    const rawAbs = typeof w.abstract === 'string' ? cleanText(w.abstract.replace(/<[^>]+>/g, ' ')) : '';
    const snippet = meta ? (rawAbs ? meta + ' — ' + rawAbs : meta) : rawAbs;
    if (pushResult(list, seen, { title, url: link, snippet, age }, maxResults)) break;
  }
  return list;
}

export async function searchCrossref(query, maxResults, freshness) {
  const cleanQ = String(query || '').replace(/(?:^|\s)site:[^\s]+/gi, ' ').replace(/\s+/g, ' ').trim();
  const compact = cleanQ.split(/\s+/).slice(0, 12).join(' ');
  if (!compact) return [];
  const cap = Math.min(Math.max(Number(maxResults) || 10, 5), 20);
  return await searchCrossrefFallback(compact, cap, freshness, maxResults);
}

export async function searchSemanticScholar(query, maxResults, freshness) {
  const cleanQ = String(query || '').replace(/(?:^|\s)site:[^\s]+/gi, ' ').replace(/\s+/g, ' ').trim();
  const compact = cleanQ.split(/\s+/).slice(0, 12).join(' ');
  if (!compact) return [];
  const cap = Math.min(Math.max(Number(maxResults) || 10, 5), 20);
  const nowYear = new Date().getUTCFullYear();
  let yearParam = '';
  if (freshness === 'day' || freshness === 'week' || freshness === 'month' || freshness === 'year') {
    const minYear = freshness === 'year' ? nowYear - 1 : nowYear;
    yearParam = '&year=' + minYear + '-';
  }
  const fields = 'title,url,abstract,year,citationCount,publicationDate,openAccessPdf,externalIds';
  const url = 'https://api.semanticscholar.org/graph/v1/paper/search?query=' + encodeURIComponent(compact)
    + '&limit=' + cap + '&fields=' + fields + yearParam;
  const data = await fetchJsonChecked(url, { headers: { accept: 'application/json' } }, 'semantic-scholar');
  const items = Array.isArray(data && data.data) ? data.data : [];
  const list = [];
  const seen = new Set();
  for (const p of items) {
    if (!p || !p.title) continue;
    const doi = p.externalIds && typeof p.externalIds.DOI === 'string' ? p.externalIds.DOI : '';
    const link = isHttpUrl(p.url) ? p.url : (doi ? 'https://doi.org/' + encodeURI(doi) : '');
    if (!link) continue;
    const pubYear = p.year ? String(p.year) : '';
    const age = typeof p.publicationDate === 'string' && p.publicationDate ? p.publicationDate : pubYear;
    const cites = typeof p.citationCount === 'number' ? p.citationCount : 0;
    const meta = (pubYear || '') + (cites ? ' · cited ' + cites + 'x' : '');
    const rawAbs = typeof p.abstract === 'string' ? cleanText(p.abstract) : '';
    const snippet = meta ? (rawAbs ? meta + ' — ' + rawAbs : meta) : rawAbs;
    const sitelinks = [];
    if (p.openAccessPdf && isHttpUrl(p.openAccessPdf.url)) {
      sitelinks.push({ title: 'PDF', url: p.openAccessPdf.url });
    }
    if (doi) {
      const doiUrl = 'https://doi.org/' + encodeURI(doi);
      if (doiUrl !== link) sitelinks.push({ title: 'DOI', url: doiUrl });
    }
    const row = { title: cleanText(p.title), url: link, snippet, age };
    if (sitelinks.length > 0) row.sitelinks = sitelinks;
    if (pushResult(list, seen, row, maxResults)) break;
  }
  return list;
}

// Four days covers arXiv's Friday-Sunday UTC announcement freeze.
const ARXIV_WINDOW_DAYS = { day: 4, week: 10, month: 35, year: 370 };
const ARXIV_OLD_ID_RE = /\b(?:hep-(?:th|ph|lat|ex)|astro-ph|cond-mat|gr-qc|math-ph|nucl-(?:ex|th)|physics|quant-ph|cs|math|q-bio|q-fin|stat)(?:\.[A-Za-z-]+)?\/\d{7}(?:v\d+)?\b/gi;
const ARXIV_NEW_ID_RE = /(?:\barxiv:\s*)?(\b\d{4}\.\d{4,5}(?:v\d+)?\b)/gi;

export function buildArxivApiQuery(rawQuery, maxTerms = 5) {
  let rem = String(rawQuery || '')
    .replace(/(?:^|\s)(?:site|filetype|inurl|intitle):\S+/gi, ' ')
    .trim();
  const ids = [];
  const addId = (id) => {
    const clean = String(id || '').trim().replace(/^arxiv:\s*/i, '');
    if (clean && !ids.includes(clean)) ids.push(clean);
  };
  rem = rem.replace(ARXIV_OLD_ID_RE, (m) => { addId(m); return ' '; });
  rem = rem.replace(ARXIV_NEW_ID_RE, (_, id) => { addId(id); return ' '; });

  const fields = [];
  rem = rem.replace(/(?:^|\s)(cat|au|ti|abs):("[^"]+"|\S+)/gi, (_, prefix, val) => {
    const key = prefix.toLowerCase();
    const cleaned = val.replace(/^"|"$/g, '').replace(/[^A-Za-z0-9_.\- ]+/g, '').trim();
    if (cleaned) {
      fields.push(key + ':' + (cleaned.includes(' ') ? '"' + cleaned + '"' : cleaned));
    }
    return ' ';
  });

  const negs = [];
  rem = rem.replace(/(?:^|\s)-([A-Za-z0-9_.-]{2,})/g, (_, tok) => {
    if (!negs.includes(tok)) negs.push(tok);
    return ' ';
  });

  const compact = distillLongQuery(rem.replace(/\s+/g, ' ').trim(), maxTerms) || rem.replace(/\s+/g, ' ').trim();
  const termTokens = [];
  for (const m of compact.matchAll(/[A-Za-z0-9][A-Za-z0-9_-]*/g)) {
    const tok = m[0];
    if (tok.length >= 2 && !/^(?:and|or|not|andnot)$/i.test(tok) && !termTokens.includes(tok)) {
      termTokens.push(tok);
    }
  }
  const positiveParts = fields.concat(termTokens.slice(0, maxTerms).map(t => 'all:' + t));
  // arXiv's Lucene parser defaults bare whitespace to OR, so join clauses with explicit AND.
  let searchQuery = positiveParts.join(' AND ');
  if (searchQuery && negs.length > 0) {
    searchQuery += ' ' + negs.slice(0, 4).map(t => 'ANDNOT all:' + t).join(' ');
  }
  return { idList: ids.slice(0, 10), searchQuery, termCount: termTokens.length };
}

function parseArxivAtom(xml) {
  const entries = [];
  const re = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
  let m;
  while ((m = re.exec(String(xml || ''))) !== null) {
    const block = m[1];
    const idM = block.match(/<id[^>]*>([\s\S]*?)<\/id>/i);
    const rawId = idM ? cleanText(idM[1]) : '';
    const sumM = block.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i);
    const rawSummary = sumM ? cleanText(sumM[1]) : '';
    if (/\/api\/errors/i.test(rawId)) {
      throw new Error('arxiv API error: ' + (rawSummary || rawId));
    }
    const titleM = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = titleM ? cleanText(titleM[1]) : '';
    if (!title || !rawId) continue;

    const absUrl = rawId.replace(/^http:\/\//i, 'https://').replace(/(\/abs\/[^?#]+?)v\d+$/i, '$1');
    if (!isHttpUrl(absUrl)) continue;

    const sitelinks = [];
    const linkRe = /<link\b([^>]*)\/?>/gi;
    let lm;
    while ((lm = linkRe.exec(block)) !== null) {
      const attrs = lm[1];
      const titleAttr = (attrs.match(/\btitle=["']([^"']+)["']/i) || [])[1] || '';
      const hrefAttr = (attrs.match(/\bhref=["']([^"']+)["']/i) || [])[1] || '';
      if (/^pdf$/i.test(titleAttr) && hrefAttr) {
        const pdfUrl = hrefAttr.replace(/^http:\/\//i, 'https://');
        if (isHttpUrl(pdfUrl)) sitelinks.push({ title: 'PDF', url: pdfUrl });
      }
    }
    const doiM = block.match(/<arxiv:doi[^>]*>([\s\S]*?)<\/arxiv:doi>/i);
    if (doiM) {
      const doiVal = cleanText(doiM[1]).replace(/^https?:\/\/doi\.org\//i, '');
      if (doiVal) sitelinks.push({ title: 'DOI', url: 'https://doi.org/' + doiVal });
    }

    const pubM = block.match(/<published[^>]*>([\s\S]*?)<\/published>/i)
      || block.match(/<updated[^>]*>([\s\S]*?)<\/updated>/i);
    const pubRaw = pubM ? cleanText(pubM[1]) : '';
    const pubDate = pubRaw && /^\d{4}-\d{2}-\d{2}/.test(pubRaw) ? pubRaw.slice(0, 10) : '';
    const pubMs = pubRaw ? Date.parse(pubRaw) : NaN;

    const pcatM = block.match(/<arxiv:primary_category\b[^>]*\bterm=["']([^"']+)["']/i)
      || block.match(/<category\b[^>]*\bterm=["']([^"']+)["']/i);
    const primaryCat = pcatM ? pcatM[1].trim() : '';

    const authors = [];
    const authRe = /<author\b[^>]*>[\s\S]*?<name[^>]*>([\s\S]*?)<\/name>[\s\S]*?<\/author>/gi;
    let am;
    while ((am = authRe.exec(block)) !== null) {
      const nm = cleanText(am[1]);
      if (nm) authors.push(nm);
    }
    const authorStr = authors.length > 3
      ? authors.slice(0, 3).join(', ') + ' +' + (authors.length - 3)
      : authors.join(', ');

    const metaParts = [pubDate, primaryCat, authorStr].filter(Boolean);
    const snippet = metaParts.length > 0
      ? (rawSummary ? metaParts.join(' · ') + ' — ' + rawSummary : metaParts.join(' · '))
      : rawSummary;

    entries.push({
      title,
      url: absUrl,
      snippet,
      date: pubDate,
      age: pubDate,
      pubMs,
      sitelinks
    });
  }
  return entries;
}

export async function searchArxiv(query, maxResults, freshness, page = 1) {
  const cap = Math.min(Math.max(Number(maxResults) || 10, 5), 15);
  const start = (Math.max(1, Number(page) || 1) - 1) * cap;
  const runOnce = async (maxTerms) => {
    const built = buildArxivApiQuery(query, maxTerms);
    if (!built.idList.length && !built.searchQuery) return { built, items: [] };
    const params = [];
    if (built.searchQuery) params.push('search_query=' + encodeURIComponent(built.searchQuery));
    if (built.idList.length > 0) params.push('id_list=' + encodeURIComponent(built.idList.join(',')));
    params.push('start=' + start, 'max_results=' + cap);
    if (built.searchQuery) {
      params.push('sortBy=' + (freshness ? 'submittedDate' : 'relevance'), 'sortOrder=descending');
    }
    const url = 'https://export.arxiv.org/api/query?' + params.join('&');
    const { body } = await httpTextWithTlsFallback(url);
    return { built, items: parseArxivAtom(body) };
  };

  let { built, items } = await runOnce(5);
  if (items.length === 0 && !built.idList.length && built.termCount >= 4) {
    ({ items } = await runOnce(3));
  }
  let filtered = items;
  if (freshness && ARXIV_WINDOW_DAYS[freshness] && items.length > 0) {
    const cutoff = Date.now() - ARXIV_WINDOW_DAYS[freshness] * 864e5;
    const recent = items.filter(it => Number.isFinite(it.pubMs) && it.pubMs >= cutoff);
    if (recent.length > 0) filtered = recent;
  }
  const list = [];
  const seen = new Set();
  for (const it of filtered) {
    const item = { title: it.title, url: it.url, snippet: it.snippet };
    if (it.date) { item.date = it.date; item.age = it.age; }
    if (it.sitelinks && it.sitelinks.length > 0) item.sitelinks = it.sitelinks;
    if (pushResult(list, seen, item, maxResults)) break;
  }
  return list;
}

export async function searchOpenAlex(query, maxResults, freshness, page = 1) {
  const cleanQ = String(query || '').replace(/(?:^|\s)site:[^\s]+/gi, ' ').replace(/\s+/g, ' ').trim();
  const compact = distillLongQuery(cleanQ, 5) || cleanQ;
  if (!compact || compact.length < 2) return [];
  const cap = Math.min(Math.max(Number(maxResults) || 10, 5), 15);
  const p = Math.max(1, Number(page) || 1);
  let filterPart = '';
  const nowYear = new Date().getUTCFullYear();
  if (freshness === 'day' || freshness === 'week' || freshness === 'month' || freshness === 'year') {
    const minYear = freshness === 'year' ? nowYear - 1 : nowYear;
    filterPart = '&filter=publication_year:>=' + minYear;
  }
  const url = 'https://api.openalex.org/works?search=' + encodeURIComponent(compact)
    + '&per-page=' + cap + '&page=' + p + filterPart
    + '&select=id,title,publication_year,publication_date,cited_by_count,primary_location,open_access,abstract_inverted_index';
  let data;
  try {
    data = await fetchJsonChecked(url, { headers: { accept: 'application/json' } }, 'openalex');
  } catch (err) {
    // OpenAlex shares a small anonymous daily budget per IP (HTTP 429 on shared IPs); fall back to Crossref cleanly.
    try {
      return await searchCrossrefFallback(compact, cap, freshness, maxResults);
    } catch (_) {
      throw err;
    }
  }
  const results = Array.isArray(data && data.results) ? data.results : [];
  const list = [];
  const seen = new Set();
  for (const w of results) {
    if (!w || typeof w.title !== 'string' || !w.title.trim()) continue;
    const oaUrl = w.open_access && isHttpUrl(w.open_access.oa_url) ? w.open_access.oa_url : '';
    const locUrl = w.primary_location && isHttpUrl(w.primary_location.landing_page_url) ? w.primary_location.landing_page_url : '';
    const link = oaUrl || locUrl || (isHttpUrl(w.id) ? w.id : '');
    if (!link) continue;
    const cites = typeof w.cited_by_count === 'number' ? w.cited_by_count : 0;
    const meta = (w.publication_year ? w.publication_year : '') + (cites ? ' · cited ' + cites + 'x' : '');
    const abs = openAlexAbstractFromIndex(w.abstract_inverted_index);
    const snippet = meta ? (abs ? meta + ' — ' + abs : meta) : abs;
    if (pushResult(list, seen, {
      title: cleanText(w.title),
      url: link,
      snippet: snippet,
      age: typeof w.publication_date === 'string' ? w.publication_date : (w.publication_year ? String(w.publication_year) : '')
    }, maxResults)) break;
  }
  if (!list.length) {
    try {
      return await searchCrossrefFallback(compact, cap, freshness, maxResults);
    } catch (_) {}
  }
  return list;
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
        await sleep(100);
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
    { name: 'ddg', primary: true, run: () => searchDuckDuckGoBrowser(query, poolSize, lang, false, freshness, { news: true }) },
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
    let parsed = { urls: [], sitemaps: [] };
    try {
      const { body } = await httpTextWithTlsFallback(siteInfo.origin + '/sitemap.xml');
      parsed = parseSitemapXml(body);
    } catch (e) { /* try robots.txt and sitemap_index.xml */ }
    if (parsed.urls.length === 0 && parsed.sitemaps.length === 0) {
      const fallbackSitemaps = [];
      try {
        const robots = await httpTextWithTlsFallback(siteInfo.origin + '/robots.txt');
        for (const line of String(robots.body || '').split(/\r?\n/)) {
          const m = line.match(/^\s*Sitemap:\s*(\S+)/i);
          if (m && m[1]) fallbackSitemaps.push(m[1].trim());
        }
      } catch (e) { /* ignore missing robots.txt */ }
      if (fallbackSitemaps.length === 0) fallbackSitemaps.push(siteInfo.origin + '/sitemap_index.xml');
      for (const smCandidate of fallbackSitemaps.slice(0, 2)) {
        try {
          const u = assertPublicUrl(smCandidate);
          const res = await httpTextWithTlsFallback(u.href);
          const p2 = parseSitemapXml(res.body);
          if (p2.urls.length > 0 || p2.sitemaps.length > 0) {
            parsed = p2;
            break;
          }
        } catch (e) { /* try next candidate */ }
      }
    }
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
  const termsLower = terms.toLowerCase();
  const scoredEntries = entries.map((e, idx) => {
    const hay = (e.label + ' ' + e.path).toLowerCase();
    let hitW = 0;
    for (const t of weighted) {
      if (tokenMatchesText(hay, t.low)) hitW += t.w;
    }
    if (termsLower && e.label.toLowerCase() === termsLower) hitW += 10;
    return { e, idx, hitW };
  });
  scoredEntries.sort((a, b) => {
    if (b.hitW !== a.hitW) return b.hitW - a.hitW;
    if (a.e.utility !== b.e.utility) return a.e.utility ? 1 : -1;
    if (b.e.lastmod !== a.e.lastmod) return b.e.lastmod > a.e.lastmod ? 1 : -1;
    return a.idx - b.idx;
  });

  const engineTag = siteInfo.kind === 'mediawiki-api' ? 'wiki-api' : 'sitemap';
  const results = [];
  const seenResultUrls = new Set();
  for (const r of wikiSearchResults) {
    if (results.length >= maxResults) break;
    const key = normalizeUrl(r.url);
    if (seenResultUrls.has(key)) continue;
    seenResultUrls.add(key);
    results.push(r.snippet ? r : Object.assign({}, r, { snippet: '[site index] ' + r.title }));
  }
  if (results.length < maxResults && scoredEntries.length > 0) {
    const picked = terms
      ? scoredEntries.filter(x => x.hitW > 0 && !x.e.utility)
      : scoredEntries.filter(x => !x.e.utility);
    const pool = picked.length > 0 ? picked : (terms ? [] : scoredEntries);
    for (const x of pool) {
      if (results.length >= maxResults) break;
      const u = origin + x.e.path;
      const key = normalizeUrl(u);
      if (seenResultUrls.has(key)) continue;
      seenResultUrls.add(key);
      results.push({
        title: x.e.label,
        url: u,
        snippet: x.e.lastmod ? ('[site index · updated ' + x.e.lastmod + '] ' + x.e.path) : ('[site index] ' + x.e.path),
        source_engine: engineTag
      });
    }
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
