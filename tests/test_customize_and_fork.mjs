import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { webcrypto } from 'node:crypto';

const extDir = process.env.SE_EXT_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../extension');
const repoDir = path.resolve(extDir, '..');
const storageData = {};
let messageHandler = null;
let rerankCalls = 0;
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
    if (u === 'http://127.0.0.1:8771/rerank') {
      rerankCalls++;
      return new Response(JSON.stringify({ ok: true, scores: [0.5, 0.5, 0.5, 0.5] }), {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    }
    if (u === 'http://127.0.0.1:8771/embed') {
      return new Response(JSON.stringify({ ok: true, vectors: [[1, 0, 0, 0]] }), {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    }
    if (u === 'http://127.0.0.1:8771/vet/hosts') {
      return new Response(JSON.stringify({ ok: true, malicious: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://www.bing.com/search')) {
      return new Response(`<?xml version="1.0"?><rss><channel>
        <item><title>Alpha One</title><link>https://one.example.org/a</link><description>Rust ownership model alpha one.</description></item>
        <item><title>Beta Two</title><link>https://two.example.org/b</link><description>Rust ownership model beta two.</description></item>
        <item><title>Gamma Three</title><link>https://three.example.org/c</link><description>Rust ownership model gamma three.</description></item>
        <item><title>Delta Four</title><link>https://four.example.org/d</link><description>Rust ownership model delta four.</description></item>
      </channel></rss>`, { status: 200, headers: { 'content-type': 'application/xml' } });
    }
    if (u === 'https://one.example.org/a') {
      return new Response('<!doctype html><html><head><title>One Doc</title></head><body><main><p>' + 'Rust ownership memory guide detail. '.repeat(20) + '</p></main></body></html>', {
        status: 200, headers: { 'content-type': 'text/html' }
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

// 1. Default prefs inspect cleanly
const g0 = await callTool('customize', { action: 'get' });
assert.equal(g0.prefs.default_max_results, 10);
assert.equal(g0.prefs.enable_local_recall, true);
assert.equal(g0.prefs.enable_rerank, true);

// 2. Strict allowlist validation on customize set
await assert.rejects(() => callTool('customize', { action: 'set', prefs: { unknown_key: 1 } }), /unknown preference/);
await assert.rejects(() => callTool('customize', { action: 'set', prefs: { default_max_results: 99 } }), /default_max_results/);
await assert.rejects(() => callTool('customize', { action: 'set', prefs: { default_save_dir: '~//.search-engine' } }), /save_dir/);
await assert.rejects(() => callTool('customize', { action: 'set', prefs: { default_exclude_engines: ['not-an-engine'] } }), /unknown engine/);
await assert.rejects(() => callTool('customize', { action: 'set', prefs: { default_lang: 'en;rm' } }), /default_lang/);
await assert.rejects(() => callTool('customize', { action: 'set', prefs: { default_format: 'html' } }), /default_format/);

// 3. Persistent prefs drive scout/read behavior
const setRes = await callTool('customize', {
  action: 'set',
  prefs: {
    default_max_results: 2,
    default_lang: 'en',
    default_format: 'auto',
    default_save_dir: '~/custom-notes',
    default_exclude_engines: ['ddg', 'hacker-news', 'wikipedia'],
    enable_local_recall: false,
    enable_rerank: false
  }
});
assert.equal(setRes.ok, true);
assert.equal(setRes.prefs.default_max_results, 2);

// Inject a matching local page; enable_local_recall=false + enable_rerank=false must suppress both
storageData['pages|idx'] = {
  list: [{
    u: 'https://local.example.org/rust-ownership',
    title: 'Local Rust Ownership Page',
    host: 'local.example.org',
    chars: 900,
    date: Date.now(),
    excerpt: 'Rust ownership model alpha one beta two.'
  }]
};
rerankCalls = 0;
const s1 = await callTool('scout', { query: 'rust ownership model alpha' });
assert.equal(s1.results.length, 2, 'default_max_results=2 applied');
assert.ok(!s1.results.some(r => r.source_engine === 'local-pages'), 'enable_local_recall=false disables local-pages injection');
assert.equal(rerankCalls, 0, 'enable_rerank=false skips /rerank bridge call');
assert.equal(capturedWarns.length, 0, 'unexpected warnings: ' + capturedWarns.join(' | '));

// default_format='auto' returns structured JSON doc (not readable wrapper) without passing format arg
const r1 = await callTool('read', { url: 'https://one.example.org/a' });
assert.equal(r1.format, 'markdown');
assert.equal(r1.title, 'One Doc');
assert.equal(r1.content, undefined);

// Reset restores defaults
const resetRes = await callTool('customize', { action: 'reset' });
assert.equal(resetRes.prefs.default_max_results, 10);
assert.equal(resetRes.prefs.enable_local_recall, true);
assert.equal(resetRes.prefs.enable_rerank, true);

// 4. Corpus inspection, targeted forget, and full clear
await new Promise(r => setTimeout(r, 40));
const cl0 = await callTool('customize', { action: 'corpus_list' });
assert.equal(cl0.count, 2);
const cf = await callTool('customize', { action: 'corpus_forget', url: 'https://local.example.org/rust-ownership' });
assert.equal(cf.removed, 1);
assert.equal(cf.remaining, 1);
assert.equal((await callTool('customize', { action: 'corpus_list' })).count, 1);

const cc = await callTool('customize', { action: 'corpus_clear' });
assert.equal(cc.cleared, 1);
assert.equal((await callTool('customize', { action: 'corpus_list' })).count, 0);

// 5. ML stats & reset
storageData['se|clf'] = { rows: [{ u: 'x', x: [], y: 'clean', t: 1 }], trainedCount: 0 };
storageData['se|triples'] = [{ q: 'a', t: [], s: [], ts: 1 }];
const mls = await callTool('customize', { action: 'ml_stats' });
assert.equal(mls.result_clf_rows, 1);
assert.equal(mls.rerank_triples, 1);
const mlr = await callTool('customize', { action: 'ml_reset' });
assert.equal(mlr.ok, true);
assert.equal((await callTool('customize', { action: 'ml_stats' })).result_clf_rows, 0);

// 6. Fork setup + package script verification in an isolated temp directory
const tmpFork = fs.mkdtempSync(path.join(os.tmpdir(), 'se-fork-test-'));
try {
  fs.cpSync(path.join(repoDir, 'extension'), path.join(tmpFork, 'extension'), { recursive: true });
  fs.cpSync(path.join(repoDir, 'bridge'), path.join(tmpFork, 'bridge'), { recursive: true });
  fs.cpSync(path.join(repoDir, 'scripts'), path.join(tmpFork, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(repoDir, 'antigem-plugins.json'), path.join(tmpFork, 'antigem-plugins.json'));

  execFileSync('bash', [path.join(tmpFork, 'scripts/fork-setup.sh'), 'alice/custom-search', 'custom-search', 'Alice Search'], { encoding: 'utf8' });
  const mFork = JSON.parse(fs.readFileSync(path.join(tmpFork, 'extension/manifest.json'), 'utf8'));
  assert.equal(mFork.id, 'custom-search');
  assert.equal(mFork.name, 'Alice Search');
  assert.equal(mFork.homepage_url, 'https://github.com/alice/custom-search');

  const pFork = JSON.parse(fs.readFileSync(path.join(tmpFork, 'antigem-plugins.json'), 'utf8'));
  assert.equal(pFork.name, 'alice plugins');
  assert.equal(pFork.plugins[0].id, 'custom-search');

  assert.ok(fs.readFileSync(path.join(tmpFork, 'bridge/se-bridge'), 'utf8').includes('DEFAULT_ISSUE_REPO = "alice/custom-search"'));
  assert.ok(fs.readFileSync(path.join(tmpFork, 'extension/worker.js'), 'utf8').includes("const DEFAULT_ISSUE_REPO = 'alice/custom-search';"));

  const outZip = path.join(tmpFork, 'dist/custom-search.zip');
  execFileSync('bash', [path.join(tmpFork, 'scripts/package-extension.sh'), outZip], { encoding: 'utf8' });
  assert.ok(fs.existsSync(outZip) && fs.statSync(outZip).size > 10000);
} finally {
  fs.rmSync(tmpFork, { recursive: true, force: true });
}

assert.equal(capturedWarns.length, 0, 'unexpected warnings: ' + capturedWarns.join(' | '));
console.log('ALL_CUSTOMIZE_AND_FORK_TESTS_PASSED');
