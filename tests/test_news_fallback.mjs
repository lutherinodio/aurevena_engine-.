import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { webcrypto } from 'node:crypto';

const extDir = process.env.SE_EXT_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../extension');
const storageData = {};
let messageHandler = null;
let mockNewsItems = [];
let webCalls = 0;

function rssXml(items) {
  const rows = items.map(it =>
    `<item><title>${it.title}</title><link>${it.url}</link><pubDate>${it.date || 'Mon, 21 Dec 2026 10:00:00 GMT'}</pubDate><description>${it.snippet}</description></item>`
  ).join('\n');
  return `<?xml version="1.0"?><rss version="2.0"><channel>${rows}</channel></rss>`;
}

const sandbox = {
  console, setTimeout, clearTimeout, setInterval, clearInterval,
  URL, URLSearchParams, TextEncoder, TextDecoder, Blob, FormData,
  Request, Response, Headers, AbortController, AbortSignal,
  crypto: webcrypto, performance, structuredClone, atob, btoa,
  Event, EventTarget, MessageEvent,
  navigator: { userAgent: 'TestHost/1.0', language: 'en', languages: ['en'] },
  location: new URL('http://127.0.0.1/worker.js'),
  fetch: async (url) => {
    const u = String(url);
    if (u === 'http://127.0.0.1:8771/topic/score') {
      return new Response(JSON.stringify({
        ok: true,
        top_topic: 'gambling',
        allow_score: null,
        block_score: 0.04,
        blocked: false,
        reason: '',
        scores: { gambling: 0.04 }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u === 'http://127.0.0.1:8771/vet/hosts') {
      return new Response(JSON.stringify({ ok: true, malicious: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://news.google.com/rss/search')) {
      return new Response(rssXml(mockNewsItems), { status: 200, headers: { 'content-type': 'application/xml' } });
    }
    if (u.startsWith('https://www.bing.com/news/search')) {
      return new Response(rssXml([]), { status: 200, headers: { 'content-type': 'application/xml' } });
    }
    if (u.startsWith('https://www.bing.com/search')) {
      webCalls++;
      return new Response(rssXml([
        { title: 'Web Result One', url: 'https://web1.example.org/rust-release', snippet: 'Latest rust compiler release notes overview one.' },
        { title: 'Web Result Two', url: 'https://web2.example.org/rust-release', snippet: 'Latest rust compiler release notes overview two.' },
        { title: 'Web Result Three', url: 'https://web3.example.org/rust-release', snippet: 'Latest rust compiler release notes overview three.' }
      ]), { status: 200, headers: { 'content-type': 'application/xml' } });
    }
    if (u.startsWith('https://hn.algolia.com/')) {
      return new Response(JSON.stringify({ hits: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://html.duckduckgo.com/') || u.startsWith('https://lite.duckduckgo.com/')) {
      return new Response('<html><body></body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (u.startsWith('https://en.wikipedia.org/w/api.php')) {
      return new Response(JSON.stringify({ query: { search: [] } }), { status: 200, headers: { 'content-type': 'application/json' } });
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
          if (keys === null || keys === undefined) return Object.assign({}, storageData);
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
        if (p === '~/.search-engine/bridge.json') return JSON.stringify({ url: 'http://127.0.0.1:8771', token: 'tok' });
        if (p === '~/.search-engine/policy.json') return JSON.stringify({ mode: 'warn', allow: [], block: ['gambling'], models: {} });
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

// 1. news: true with 0 news results falls back to web search cleanly (previously threw ReferenceError on newsExplicit)
mockNewsItems = [];
webCalls = 0;
const n0 = await callTool('scout', { query: 'rust compiler release notes', news: true, max_results: 5, format: 'auto' });
assert.ok(webCalls >= 1, '0 news results triggers web fallback');
assert.ok(n0.results.length >= 1, 'web fallback returns results when news is empty');

// 2. news: true with thin (1) result returns that news result immediately instead of falling back to web
mockNewsItems = [
  { title: 'Rust Compiler Security Advisory', url: 'https://news1.example.org/rust-compiler-advisory', snippet: 'Rust compiler security advisory patch details released today.' }
];
webCalls = 0;
const n1 = await callTool('scout', { query: 'rust compiler security advisory', news: true, max_results: 5, format: 'auto' });
assert.equal(webCalls, 0, 'explicit news: true with 1 result must not discard thin news for web fallback');
assert.equal(n1.engine, 'google-news');
assert.equal(n1.results.length, 1);

// 3. Explicit google-news engine with 2 results returns immediately without ReferenceError
mockNewsItems = [
  { title: 'GN Item One', url: 'https://gn1.example.org/item', snippet: 'Rust compiler release bulletin one.' },
  { title: 'GN Item Two', url: 'https://gn2.example.org/item', snippet: 'Rust compiler release bulletin two.' }
];
webCalls = 0;
const n2 = await callTool('scout', { query: 'rust compiler bulletin', engines: ['google-news'], max_results: 5, format: 'auto' });
assert.equal(webCalls, 0);
assert.equal(n2.engine, 'google-news');
assert.equal(n2.results.length, 2);

// 4. Auto-inferred news query (news omitted) with thin (1) news result falls back to web search and retains fallback news
mockNewsItems = [
  { title: 'Auto Thin News', url: 'https://autonews.example.org/rust-release', snippet: 'Latest rust compiler release notes breaking update.' }
];
webCalls = 0;
const nAuto = await callTool('scout', { query: 'latest rust compiler release news 2026', max_results: 5, format: 'auto' });
assert.ok(webCalls >= 1, 'auto-inferred news with <3 items falls back to web search');
assert.ok(nAuto.results.some(r => r.url.includes('web1.example.org')), 'web fallback results included');

// 5. news: true with >=3 results returns directly as news
mockNewsItems = [
  { title: 'News Full One', url: 'https://nf1.example.org/item', snippet: 'Rust compiler full coverage one.' },
  { title: 'News Full Two', url: 'https://nf2.example.org/item', snippet: 'Rust compiler full coverage two.' },
  { title: 'News Full Three', url: 'https://nf3.example.org/item', snippet: 'Rust compiler full coverage three.' }
];
webCalls = 0;
const n3 = await callTool('scout', { query: 'rust compiler full coverage', news: true, max_results: 5, format: 'auto' });
assert.equal(webCalls, 0);
assert.equal(n3.engine, 'google-news');
assert.equal(n3.results.length, 3);
assert.equal(n3.topic, undefined, 'block-only unblocked query must never get stamped with false gambling topic');

console.log('ALL_NEWS_FALLBACK_TESTS_PASSED');
