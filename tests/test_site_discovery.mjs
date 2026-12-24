import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { webcrypto } from 'node:crypto';

const extDir = process.env.SE_EXT_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../extension');
const storageData = {};
const tabUrls = {};
let lastGoogleTabUrl = '';
let lastDdgTabUrl = '';
let messageHandler = null;

const capturedWarns = [];
const sandboxConsole = {
  ...console,
  warn: (...args) => capturedWarns.push(args.map(String).join(' ')),
  error: (...args) => capturedWarns.push(args.map(String).join(' '))
};

const sandbox = {
  console: sandboxConsole, setTimeout, clearTimeout, setInterval, clearInterval,
  URL, URLSearchParams, TextEncoder, TextDecoder, Blob, FormData,
  Request, Response, Headers, AbortController, AbortSignal,
  crypto: webcrypto, performance, structuredClone, atob, btoa,
  Event, EventTarget, MessageEvent,
  navigator: { userAgent: 'TestHost/1.0', language: 'en', languages: ['en'] },
  location: new URL('http://127.0.0.1/worker.js'),
  fetch: async (url) => {
    const u = String(url);
    if (u === 'https://japan-backrooms-wiki.wikidot.com/sitemap.xml') {
      return new Response(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://japan-backrooms-wiki.wikidot.com/component:theme</loc><lastmod>2026-01-01</lastmod></url>
  <url><loc>https://japan-backrooms-wiki.wikidot.com/level-0</loc><lastmod>2026-10-01</lastmod></url>
  <url><loc>https://japan-backrooms-wiki.wikidot.com/level-5-n</loc><lastmod>2026-12-01</lastmod></url>
  <url><loc>https://japan-backrooms-wiki.wikidot.com/danger-5-list</loc><lastmod>2026-12-10</lastmod></url>
</urlset>`, { status: 200, headers: { 'content-type': 'application/xml' } });
    }
    if (u.startsWith('https://meta.miraheze.org/w/api.php')) {
      if (u.includes('list=allpages')) {
        return new Response(JSON.stringify({
          query: {
            allpages: [
              { pageid: 1, ns: 0, title: 'Miraheze' },
              { pageid: 2, ns: 0, title: 'Stewards' },
              { pageid: 3, ns: 0, title: 'FAQ' }
            ]
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('list=search')) {
        return new Response(JSON.stringify({
          query: {
            search: [
              { title: 'Stewards', snippet: 'Global stewards manage permissions.', timestamp: '2026-12-01T00:00:00Z' }
            ]
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    }
    if (u.startsWith('https://heroes.fandom.com/es/api.php')) {
      return new Response(JSON.stringify({
        parse: {
          title: 'Sylar',
          text: '<div class="mw-parser-output"><p>' + 'Sylar es el antagonista principal en la serie Heroes con telequinesis y habilidades multiples aprendidas durante la serie. '.repeat(3) + '</p></div>'
        }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://terraria.wiki.gg/api.php')) {
      return new Response(JSON.stringify({
        parse: {
          title: 'Zenith',
          text: '<div class="mw-parser-output"><p>' + 'The Zenith is a Hardmode, post-Moon Lord melee weapon crafted using multiple swords across Terraria progression. '.repeat(3) + '</p></div>'
        }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://heroes.fandom.com/api.php')) {
      if (u.includes('list=allpages')) {
        if (u.includes('apcontinue=Sylar')) {
          return new Response(JSON.stringify({
            query: {
              allpages: [
                { pageid: 3, ns: 0, title: 'Sylar' },
                { pageid: 4, ns: 0, title: 'Telepathy' }
              ]
            }
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          continue: { apcontinue: 'Sylar', continue: '-||' },
          query: {
            allpages: [
              { pageid: 1, ns: 0, title: 'Arthur Petrelli' },
              { pageid: 2, ns: 0, title: 'Arthur\u00A0Petrelli' },
              { pageid: 5, ns: 0, title: 'Coach Lewis' }
            ]
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('list=search')) {
        return new Response(JSON.stringify({
          error: { code: 'internal_api_error_Fandom\\UnifiedSearch\\Gateway\\FailedToCallUnifiedSearch', info: 'gateway error' }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('action=opensearch')) {
        return new Response(JSON.stringify([
          'A2',
          ['Illusion Manipulation', 'Building 26'],
          ['Power description', 'Secured facility'],
          ['https://heroes.fandom.com/wiki/Illusion_Manipulation', 'https://heroes.fandom.com/wiki/Building_26']
        ]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    }
    if (u === 'https://www.google.com/goto?url=CAES_DOCS') {
      return new Response(null, { status: 302, headers: { location: 'https://docs.python.org/3/howto/asyncio.html' } });
    }
    if (u === 'https://www.google.com/goto?url=CAES_SITELINK') {
      return new Response(null, { status: 302, headers: { location: 'https://docs.python.org/3/library/asyncio-task.html' } });
    }
    if (u === 'https://www.google.com/goto?url=CAES_AI_SRC') {
      return new Response(null, { status: 302, headers: { location: 'https://realpython.com/async-io-python/' } });
    }
    if (u === 'https://www.google.com/goto?url=CAES_PRIVATE' || u === 'https://www.google.com/goto?url=CAES_AI_PRIVATE') {
      return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/secret' } });
    }
    if (u === 'https://www.google.com/goto?url=CAES_GATED') {
      return new Response('<html><title>Google</title><body>Verifying your request</body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (u === 'https://hub.example.org/index') {
      const anchors = Array.from({ length: 80 }, (_, i) => `<a href="https://hub.example.org/page-${i}">Page ${i}</a>`).join(' ');
      return new Response(`<!doctype html><html><head><title>Hub Index</title></head><body><main>${anchors}<p>${'Hub directory listing of wiki pages. '.repeat(12)}</p></main></body></html>`, {
        status: 200, headers: { 'content-type': 'text/html' }
      });
    }
    if (u.startsWith('https://www.bing.com/search')) {
      return new Response(`<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>Bing</title></channel></rss>`, {
        status: 200, headers: { 'content-type': 'application/rss+xml' }
      });
    }
    throw new Error('unexpected fetch: ' + u);
  },
  chrome: {
    runtime: {
      onMessage: { addListener: fn => { messageHandler = fn; } },
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} }
    },
    storage: {
      local: {
        get: async keys => {
          const list = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const k of list) if (k in storageData) out[k] = storageData[k];
          return out;
        },
        set: async obj => { Object.assign(storageData, obj); },
        remove: async keys => {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) delete storageData[k];
        }
      }
    },
    tabs: {
      query: async () => [],
      create: async ({ url }) => {
        if (String(url).startsWith('https://www.google.com/search')) {
          lastGoogleTabUrl = String(url);
          tabUrls[77] = lastGoogleTabUrl;
          return { id: 77, status: 'complete', url: lastGoogleTabUrl, title: 'Google Search' };
        }
        if (String(url).startsWith('https://duckduckgo.com/') || String(url).startsWith('https://lite.duckduckgo.com/')) {
          lastDdgTabUrl = String(url);
          tabUrls[88] = lastDdgTabUrl;
          return { id: 88, status: 'complete', url: lastDdgTabUrl, title: 'DuckDuckGo' };
        }
        throw new Error('no tab');
      },
      get: async (id) => tabUrls[id] ? { id, status: 'complete', url: tabUrls[id], title: 'Google Search' } : null,
      remove: async (id) => { delete tabUrls[id]; }
    },
    scripting: {
      executeScript: async ({ target }) => {
        const tabUrl = tabUrls[target && target.tabId] || '';
        if (target && target.tabId === 88) {
          if (tabUrl.includes('reddit.com')) {
            return [{
              result: {
                pageTitle: 'Reddit Search at DuckDuckGo',
                results: [
                  { title: 'Asyncio tips : r/Python - Reddit', url: 'https://www.reddit.com/r/Python/comments/abc123/asyncio_tips/', snippet: 'Coroutines, tasks, and event loop patterns for Python asyncio.' },
                  { title: 'Reddit Login', url: 'https://www.reddit.com/login', snippet: 'Sign in to Reddit.' },
                  { title: 'Unrelated site', url: 'https://example.org/noise', snippet: 'Should be filtered out.' }
                ]
              }
            }];
          }
          if (tabUrl.includes('quora.com')) {
            return [{
              result: {
                pageTitle: 'Quora Search at DuckDuckGo',
                results: [
                  { title: 'Quora - A place to share knowledge and better understand the world', url: 'https://www.quora.com/?share=1', snippet: 'Root homepage junk.' },
                  { title: 'Languages - Quora', url: 'https://www.quora.com/about/languages?share=1', snippet: 'Try refreshing the page, or try again later.' },
                  { title: 'Quora', url: 'https://www.quora.com/Why-is-Python-asyncio-fast?share=1', snippet: 'We would like to show you a description here but the site won\'t allow us.' }
                ]
              }
            }];
          }
          if (tabUrl.includes('japan-backrooms-wiki.wikidot.com')) {
            return [{
              result: {
                pageTitle: 'Wikidot Search at DuckDuckGo',
                results: [
                  { title: 'Level 5-N', url: 'https://japan-backrooms-wiki.wikidot.com/level-5-n', snippet: 'Danger 5 level entry.' }
                ]
              }
            }];
          }
          if (tabUrl.includes('meta.miraheze.org')) {
            return [{
              result: {
                pageTitle: 'Miraheze Search at DuckDuckGo',
                results: [
                  { title: 'Miraheze', url: 'https://meta.miraheze.org/wiki/Miraheze', snippet: 'Main meta wiki overview.' }
                ]
              }
            }];
          }
          if (tabUrl.includes('heroes.fandom.com')) {
            return [{
              result: {
                pageTitle: 'Heroes Wiki Search at DuckDuckGo',
                results: [
                  { title: 'Telepathy | Heroes Wiki', url: 'https://heroes.fandom.com/wiki/Telepathy', snippet: 'Mental ability in the Heroes series.' }
                ]
              }
            }];
          }
        }
        if (tabUrl.includes('captcha-sorry')) {
          return [{ result: { challenge: true, pageTitle: 'https://www.google.com/sorry/index', results: [] } }];
        }
        return [{
          result: {
            challenge: false,
            pageTitle: 'python asyncio internals - Google Search',
            results: [
              {
                title: 'How asyncio works',
                url: 'https://www.google.com/goto?url=CAES_DOCS',
                snippet: 'Guide to asyncio tasks and event loops.',
                age: '2 days ago',
                sitelinks: [
                  { title: 'Coroutines and Tasks', url: 'https://www.google.com/goto?url=CAES_SITELINK' },
                  { title: 'Private Sitelink', url: 'https://www.google.com/goto?url=CAES_PRIVATE' }
                ]
              },
              {
                title: 'Python Asyncio Video Tutorial',
                url: 'https://www.youtube.com/watch?v=directSurlTest',
                snippet: 'Direct data-surl video card bypassing /goto.',
                age: ''
              },
              { title: 'Blocked Private Target', url: 'https://www.google.com/goto?url=CAES_PRIVATE', snippet: 'Should be rejected by SSRF guard.', age: '' },
              { title: 'Gated Target', url: 'https://www.google.com/goto?url=CAES_GATED', snippet: 'Should surface a verification warning without bypassing.', age: '' }
            ],
            aiOverview: {
              summary: 'Python asyncio runs single-threaded concurrent coroutines using async/await and an event loop.',
              sources: [
                { title: 'Real Python asyncio walkthrough', url: 'https://www.google.com/goto?url=CAES_AI_SRC' },
                { title: 'SSRF AI source', url: 'https://www.google.com/goto?url=CAES_AI_PRIVATE' }
              ]
            },
            peopleAlsoAsk: ['How does asyncio.gather work?'],
            relatedQueries: ['python asyncio gather example']
          }
        }];
      }
    },
    antigem: { readFile: async () => { throw new Error('ENOENT'); } }
  }
};
sandbox.self = sandbox;
sandbox.globalThis = sandbox;

const context = vm.createContext(sandbox);
const modules = new Map();
const load = async file => {
  const full = path.resolve(extDir, file);
  if (modules.has(full)) return modules.get(full);
  const mod = new vm.SourceTextModule(fs.readFileSync(full, 'utf8'), {
    context, identifier: full, initializeImportMeta: meta => { meta.url = pathToFileURL(full).href; }
  });
  modules.set(full, mod);
  return mod;
};
const linker = (specifier, ref) => load(path.relative(extDir, path.resolve(path.dirname(ref.identifier), specifier)));
const workerMod = await load('worker.js');
await workerMod.link(linker);
await workerMod.evaluate();

const callTool = (tool, args) => new Promise((resolve, reject) => {
  messageHandler({ type: 'mcp_tool_call', tool, args }, {}, res => {
    if (res && res.isError) reject(new Error(res.content[0].text));
    else resolve(res);
  });
});

// 1. Bare site:wikidot query maps entire site & puts content pages ahead of component:
const wikidotMap = await callTool('scout', { query: 'site:japan-backrooms-wiki.wikidot.com', map_limit: 10, format: 'auto' });
assert.equal(wikidotMap.site_map.kind, 'wikidot-sitemap');
assert.equal(wikidotMap.site_map.total_urls, 4);
assert.ok(!wikidotMap.results[0].url.includes('component:theme'), 'utility page must sort after content pages');

// 2. Site-scoped CJK short query passes validation; map_site:true includes full map even when CJK doesn't match ASCII slugs
const cjkSite = await callTool('scout', { query: 'site:japan-backrooms-wiki.wikidot.com 危険度5 階層', map_site: true, format: 'auto' });
assert.ok(cjkSite.site_map && cjkSite.site_map.paths.length === 4);

// 3. Site-scoped MediaWiki query returns wiki-api search + allpages site_map
const mwSearch = await callTool('scout', { query: 'site:meta.miraheze.org stewards', format: 'auto' });
assert.equal(mwSearch.site_map.kind, 'mediawiki-api');
assert.equal(mwSearch.site_map.total_urls, 3);
assert.ok(mwSearch.results.some(r => r.title === 'Stewards'));

// 4. fetch_page include_links:true returns >30 links (80 here, cap 200)
const hub = await callTool('read', { url: 'https://hub.example.org/index', include_links: true, format: 'auto' });
assert.equal(hub.links.length, 80);

// 5. Fandom MediaWiki HTTP 200 gateway error falls back to opensearch, follows apcontinue, dedupes NBSP titles, and omits zero-hit map noise
const fandomSearch = await callTool('scout', { query: 'site:heroes.fandom.com illusion manipulation', format: 'auto' });
assert.ok(fandomSearch.results.some(r => r.url === 'https://heroes.fandom.com/wiki/Illusion_Manipulation'), 'opensearch fallback recovers Fandom results');
assert.equal(fandomSearch.site_map.total_urls, 4, 'apcontinue paginated both batches while deduping Arthur\\u00A0Petrelli');
assert.equal(fandomSearch.site_map.filtered, true);
assert.ok(!fandomSearch.site_map.paths.includes('/wiki/Coach_Lewis'), 'unrelated zero-hit alphabetical slugs must be excluded when map_site is false');

const fandomFullMap = await callTool('scout', { query: 'site:heroes.fandom.com illusion manipulation', map_site: true, format: 'auto' });
assert.equal(fandomFullMap.site_map.filtered, false);
assert.ok(fandomFullMap.site_map.paths.includes('/wiki/Sylar'), 'apcontinue page 2 included in full site_map');
assert.equal(fandomFullMap.site_map.paths.length, 4);

// 6. Explicit Google Search engine resolves 302 /goto?url= links across results, sitelinks, and AI Overview sources, filters SSRF targets, and fails on CAPTCHA
const gRes = await callTool('scout', {
  query: 'python asyncio internals',
  engines: ['google'],
  freshness: 'week',
  format: 'auto'
});
assert.equal(gRes.engine, 'google');
assert.ok(!lastGoogleTabUrl.includes('udm=14') && lastGoogleTabUrl.includes('tbs=qdr:w'));
assert.equal(gRes.results.length, 2, 'SSRF and gated 302 targets dropped; clean 302 + direct URL kept');
const recentExpectedDate = new Date(Date.now() - 2 * 864e5).toISOString().slice(0, 10);
assert.ok(gRes.results.some(r => r.url === 'https://docs.python.org/3/howto/asyncio.html' && r.date === recentExpectedDate));
assert.ok(gRes.results.some(r => r.url === 'https://www.youtube.com/watch?v=directSurlTest'));
const docsRow = gRes.results.find(r => r.url === 'https://docs.python.org/3/howto/asyncio.html');
assert.equal(docsRow.sitelinks.length, 1);
assert.equal(docsRow.sitelinks[0].title, 'Coroutines and Tasks');
assert.equal(docsRow.sitelinks[0].url, 'https://docs.python.org/3/library/asyncio-task.html');
assert.equal(gRes.ai_overview.untrusted, true);
assert.ok(gRes.ai_overview.summary.includes('Python asyncio'));
assert.equal(gRes.ai_overview.sources.length, 1);
assert.equal(gRes.ai_overview.sources[0].title, 'Real Python asyncio walkthrough');
assert.equal(gRes.ai_overview.sources[0].url, 'https://realpython.com/async-io-python/');
assert.equal(gRes.people_also_ask.length, 1);
assert.equal(gRes.people_also_ask[0], 'How does asyncio.gather work?');
assert.equal(gRes.related_queries.length, 1);
assert.equal(gRes.related_queries[0], 'python asyncio gather example');
assert.ok(Array.isArray(gRes.warnings) && gRes.warnings.some(w => /verification gate/i.test(w)), 'gated /goto link emits explicit warning');

assert.equal(capturedWarns.length, 0, 'unexpected warnings before CAPTCHA test: ' + capturedWarns.join(' | '));
await assert.rejects(
  () => callTool('scout', { query: 'captcha-sorry verification test', engines: ['google'] }),
  /anti-bot challenge/
);
assert.equal(capturedWarns.length, 1);
assert.match(capturedWarns.pop(), /anti-bot challenge/);

// 7. Localized Fandom /es/wiki/ and wiki.gg pages use MediaWiki API cleanly
const esFandom = await callTool('read', { url: 'https://heroes.fandom.com/es/wiki/Sylar', format: 'auto' });
assert.equal(esFandom.source, 'mediawiki-markdown');
assert.ok(esFandom.text.includes('antagonista principal'));

const wikiGg = await callTool('read', { url: 'https://terraria.wiki.gg/wiki/Zenith', format: 'auto' });
assert.equal(wikiGg.source, 'mediawiki-markdown');
assert.ok(wikiGg.text.includes('post-Moon Lord'));

// 8. Explicit Reddit and Quora engines filter noise, map r/<subreddit>, strip ?share=1, rescue Quora titles, and scope local-pages by platform
storageData['pages|idx'] = {
  list: [{
    u: 'https://www.quora.com/What-is-the-true-use-of-asyncio-in-Python',
    title: 'What is the true use of asyncio in Python? - Quora',
    host: 'quora.com',
    chars: 1200,
    date: Date.now(),
    excerpt: 'Python asyncio patterns coroutines event loop.'
  }]
};
const redditRes = await callTool('scout', { query: 'r/Python asyncio patterns', engines: ['reddit'], format: 'auto' });
assert.equal(redditRes.engine, 'reddit');
assert.ok(decodeURIComponent(lastDdgTabUrl).includes('site:reddit.com/r/Python'), 'maps r/<subreddit> into site:reddit.com/r/Python scope');
assert.equal(redditRes.results.length, 1, 'drops /login, non-reddit noise, and off-platform local-pages');
assert.equal(redditRes.results[0].url, 'https://www.reddit.com/r/Python/comments/abc123/asyncio_tips/');
assert.equal(redditRes.results[0].source_engine, 'reddit');

const quoraRes = await callTool('scout', { query: 'python asyncio fast', engines: ['quora'], format: 'auto' });
assert.equal(quoraRes.engine, 'quora');
assert.ok(quoraRes.results.some(r => r.source_engine === 'local-pages' && r.url.includes('quora.com/')), 'allows same-platform local-pages hit');
const quoraWebHit = quoraRes.results.find(r => r.source_engine === 'quora');
assert.ok(quoraWebHit, 'quora engine returns live hit while dropping root and /about/languages noise');
assert.equal(quoraWebHit.url, 'https://www.quora.com/Why-is-Python-asyncio-fast');
assert.equal(quoraWebHit.title, 'Why is Python asyncio fast?');
assert.ok(quoraWebHit.snippet.includes('Quora Q&A'));
assert.ok(!quoraRes.results.some(r => /about\/languages|\?share=1$/i.test(r.url)));

assert.equal(capturedWarns.length, 0, 'unexpected warnings: ' + capturedWarns.join(' | '));
console.log('ALL_SITE_DISCOVERY_TESTS_PASSED');
