import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { webcrypto } from 'node:crypto';

const extDir = process.env.SE_EXT_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../extension');
const storageData = {};
let messageHandler = null;
let embedCalls = [];

// Deterministic concept-orthogonal 384-d unit vectors
const unitVec = (idx, weight = 1) => {
  const v = Array(384).fill(0);
  v[idx] = weight;
  return v;
};

const sandbox = {
  console, setTimeout, clearTimeout, setInterval, clearInterval,
  URL, URLSearchParams, TextEncoder, TextDecoder, Blob, FormData,
  Request, Response, Headers, AbortController, AbortSignal,
  crypto: webcrypto, performance, structuredClone, atob, btoa,
  Event, EventTarget, MessageEvent,
  navigator: { userAgent: 'TestHost/1.0', language: 'en', languages: ['en'] },
  location: new URL('http://127.0.0.1/worker.js'),
  fetch: async (url, opts) => {
    const u = String(url);
    if (u === 'http://127.0.0.1:8771/embed') {
      const payload = JSON.parse(opts.body);
      embedCalls.push(payload.texts);
      const vectors = payload.texts.map(t => {
        if (/never leave|everything is provided|hotel|stay forever|trapped/i.test(t)) return unitVec(10);
        if (/rust|ownership|borrow/i.test(t)) return unitVec(20);
        if (/python/i.test(t)) return unitVec(25);
        return unitVec(30);
      });
      return new Response(JSON.stringify({ ok: true, vectors }), {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    }
    if (u === 'http://127.0.0.1:8771/vet/hosts') {
      return new Response(JSON.stringify({ ok: true, malicious: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u === 'http://127.0.0.1:8771/rerank') {
      const payload = JSON.parse(opts.body);
      return new Response(JSON.stringify({ ok: true, scores: payload.candidates.map(() => 0.4) }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u === 'https://wiki.example.org/sanctuary') {
      const head = 'Welcome to the Sanctuary Suite. Breakfast is served at 7 AM. '.repeat(12);
      const mid = 'Guests find every amenity provided here. Doors lock from the inside and you can stay forever. '.repeat(12);
      const tail = 'Explorer log: tried many times to exit through the basement corridors. '.repeat(12);
      return new Response(`<!doctype html><html><head><title>Sanctuary Suite</title></head><body><main><h1>Sanctuary Suite</h1><p>${head}</p><p>${mid}</p><p>${tail}</p></main></body></html>`, {
        status: 200, headers: { 'content-type': 'text/html' }
      });
    }
    if (u.startsWith('https://www.bing.com/search')) {
      return new Response(`<?xml version="1.0"?><rss><channel>
        <item><title>Generic Unrelated Page</title><link>https://other.example.net/x</link><description>Unrelated snippet text.</description></item>
      </channel></rss>`, { status: 200, headers: { 'content-type': 'application/xml' } });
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
    tabs: { query: async () => [], create: async () => { throw new Error('no tab'); }, remove: async () => {} },
    antigem: {
      readFile: async ({ path: p }) => {
        if (p === '~/.search-engine/bridge.json') {
          return JSON.stringify({ url: 'http://127.0.0.1:8771', token: 'test-token' });
        }
        throw new Error('ENOENT');
      }
    }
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

// 1. Fetch page -> background indexPage embeds multiple passages into pages|vecs
embedCalls = [];
await callTool('read', { url: 'https://wiki.example.org/sanctuary' });
await new Promise(r => setTimeout(r, 50));
assert.ok(storageData['pages|vecs'] && Array.isArray(storageData['pages|vecs']['https://wiki.example.org/sanctuary']));
assert.equal(storageData['pages|vecs']['https://wiki.example.org/sanctuary'].length, 3, 'multi-passage vectors stored');

// 2. Pure-concept search with ZERO lexical token overlap against Sanctuary Suite recalls it via local-pages
const res = await callTool('scout', {
  query: 'a place where you can never leave',
  engines: ['bing-rss'],
  format: 'auto'
});
const localHit = res.results.find(r => r.source_engine === 'local-pages');
assert.ok(localHit, 'semantic corpus recall must surface local-pages hit');
assert.equal(localHit.url, 'https://wiki.example.org/sanctuary');

// 3. Backfill embeds legacy pages|idx entry missing from pages|vecs
storageData['pages|idx'].list.push({
  u: 'https://legacy.example.org/rust-book',
  title: 'Legacy Rust Guide',
  host: 'legacy.example.org',
  chars: 900,
  date: Date.now() - 1000,
  excerpt: 'Rust ownership and borrowing guarantees memory safety.'
});
await callTool('scout', { query: 'borrow checker safety', engines: ['bing-rss'] });
assert.ok(Array.isArray(storageData['pages|vecs']['https://legacy.example.org/rust-book']), 'legacy entry backfilled');

// 4. Off-domain Python query must NOT pull heroes.fandom.com or Sanctuary via generic/stopword local-pages matches
storageData['pages|idx'].list.push({
  u: 'https://heroes.fandom.com/wiki/A2_Page',
  title: 'A2 Page | Heroes Wiki',
  host: 'heroes.fandom.com',
  chars: 1200,
  date: Date.now() - 500,
  excerpt: 'Character list with type and class history from Heroes Wiki.'
});
const pyRes = await callTool('scout', { query: 'python list class type with from', engines: ['bing-rss'], format: 'auto' });
assert.ok(!pyRes.results.some(r => r.source_engine === 'local-pages'), 'off-domain pages must not be injected via generic local-pages token matches');

// 5. Cached scout hit resets elapsed_ms to the fresh cache lookup duration instead of stale uncached elapsed_ms
const cKey = Object.keys(storageData).find(k => k.startsWith('se|q') && storageData[k] && storageData[k].value && storageData[k].value.query === 'python list class type with from');
assert.ok(cKey, 'cached query entry stored');
storageData[cKey].value.elapsed_ms = 4026;
const cachedPyRes = await callTool('scout', { query: 'python list class type with from', engines: ['bing-rss'], format: 'auto' });
assert.equal(cachedPyRes.cached, true);
assert.ok(cachedPyRes.elapsed_ms < 500, 'cached scout elapsed_ms must reflect lookup time, not stale 4026ms (got ' + cachedPyRes.elapsed_ms + ')');

// 6. local-pages dedupes ?render=fresh variants, strips Markdown images/links from snippets, and skips URLs already present in live results
storageData['pages|idx'].list.unshift({
  u: 'https://wiki.example.org/sanctuary?render=fresh',
  title: 'Sanctuary Suite',
  host: 'wiki.example.org',
  chars: 1400,
  date: Date.now() + 1000,
  excerpt: '## Sanctuary\n\n![Symbol](https://cdn.example.org/img.png)\nSee [corridors](https://wiki.example.org/exit) where guests stay forever and never leave.'
}, {
  u: 'https://wiki.example.org/sanctuary',
  title: 'Sanctuary Suite',
  host: 'wiki.example.org',
  chars: 1400,
  date: Date.now(),
  excerpt: '## Sanctuary\n\n![Symbol](https://cdn.example.org/img.png)\nSee [corridors](https://wiki.example.org/exit) where guests stay forever and never leave.'
}, {
  u: 'https://other.example.net/x',
  title: 'Generic Unrelated Page',
  host: 'other.example.net',
  chars: 800,
  date: Date.now(),
  excerpt: 'Other unrelated sanctuary never leave live duplicate test.'
});
const dedupedRes = await callTool('scout', {
  query: 'stay forever sanctuary never leave',
  engines: ['bing-rss'],
  format: 'auto'
});
const sanctuaryHits = dedupedRes.results.filter(r => r.url.startsWith('https://wiki.example.org/sanctuary'));
assert.equal(sanctuaryHits.length, 1, 'must collapse ?render=fresh duplicate local-pages entries');
assert.equal(sanctuaryHits[0].url, 'https://wiki.example.org/sanctuary', 'prefers clean query-free URL');
assert.ok(!sanctuaryHits[0].snippet.includes('![') && !sanctuaryHits[0].snippet.includes('https://'), 'local-pages snippet must strip markdown images/URLs');

const liveDupRes = await callTool('scout', {
  query: 'Generic Unrelated Page',
  engines: ['bing-rss'],
  format: 'auto'
});
const otherHits = liveDupRes.results.filter(r => r.url === 'https://other.example.net/x');
assert.equal(otherHits.length, 1, 'must not duplicate URL already returned by live engine');

console.log('ALL_CORPUS_VECTOR_RECALL_TESTS_PASSED');
