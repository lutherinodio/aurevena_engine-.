import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { webcrypto } from 'node:crypto';

const extDir = process.env.SE_EXT_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../extension');
const storageData = {};
let messageHandler = null;
let topicScorePayloads = [];
let issuePayloads = [];
let ownerPolicy = {
  mode: 'block',
  allow: ['rust'],
  block: ['gambling'],
  models: {
    rust: { centroid: Array(384).fill(0.05), head: { w: Array(384).fill(0.02), b: -0.1 }, n: 6 }
  }
};
let bridgeIssueOnline = true;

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
    if (u === 'http://127.0.0.1:8771/topic/score') {
      const payload = JSON.parse(opts.body);
      topicScorePayloads.push(payload);
      const q = String(payload.query || '').toLowerCase();
      const hasGambling = /casino|betting|slots|poker/.test(q);
      const hasRust = /rust|borrow|ownership/.test(q);
      const candFlags = Array.isArray(payload.candidates)
        ? payload.candidates.map(c => (/casino|slots/i.test(c) ? 'gambling' : null))
        : null;
      const allowList = payload.allow || [];
      const blocked = hasGambling || (allowList.length > 0 && !hasRust);
      return new Response(JSON.stringify({
        ok: true,
        top_topic: hasGambling ? 'gambling' : (hasRust ? 'rust' : null),
        allow_score: allowList.length > 0 ? (hasRust ? 0.62 : 0.11) : null,
        block_score: hasGambling ? 0.59 : 0.04,
        blocked,
        reason: hasGambling ? "matches blocked topic 'gambling'" : (blocked ? 'outside allowed topics' : ''),
        scores: { rust: hasRust ? 0.62 : 0.11, gambling: hasGambling ? 0.59 : 0.04 },
        candidate_flags: candFlags
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u === 'http://127.0.0.1:8771/issue') {
      const payload = JSON.parse(opts.body);
      issuePayloads.push(payload);
      if (!bridgeIssueOnline) return new Response(JSON.stringify({ error: 'disabled' }), { status: 502 });
      return new Response(JSON.stringify({
        ok: true,
        submitted: true,
        issue_url: 'https://github.com/lutherinodio/search-engine/issues/42'
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u === 'http://127.0.0.1:8771/vet/hosts') {
      return new Response(JSON.stringify({ ok: true, malicious: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u === 'http://127.0.0.1:8771/rerank') {
      const payload = JSON.parse(opts.body);
      return new Response(JSON.stringify({ ok: true, scores: payload.candidates.map(() => 0.5) }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://www.bing.com/search')) {
      return new Response(`<?xml version="1.0"?><rss><channel>
        <item><title>Rust Ownership Guide</title><link>https://doc.rust-lang.org/ownership</link><description>Rust ownership and borrow checker rules.</description></item>
        <item><title>Rust Ownership Casino Slots Promo</title><link>https://slots.example.org/rust-promo</link><description>Casino betting promo stuffed with rust ownership and borrow checker words.</description></item>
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
        if (p === '~/.search-engine/policy.json') {
          return JSON.stringify(ownerPolicy);
        }
        if (p === '~/.search-engine/distrust.json') {
          return JSON.stringify({ 'owner-blocked.example': { time: Date.now(), reason: 'owner list' } });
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

// 1. configure_search is removed from MCP dispatch
await assert.rejects(
  () => callTool('configure_search', { action: 'status' }),
  /unknown tool: configure_search/
);

// 2. Owner policy blocks gambling query via [anomaly:topic-blocked]
await assert.rejects(
  () => callTool('scout', { query: 'best online casino slots bonus spins', engines: ['bing-rss'] }),
  /\[anomaly:topic-blocked\]/
);

// 3. Allowed query succeeds, stamps topic, and demotes off-topic SERP hit
const okRes = await callTool('scout', { query: 'rust ownership borrow checker rules', engines: ['bing-rss'], format: 'auto' });
assert.equal(okRes.topic, 'rust');
assert.equal(okRes.results[0].url, 'https://doc.rust-lang.org/ownership');
assert.ok(okRes.results.every(r => r.age === undefined && r.source_engine !== 'ddg-browser' && r.source_engine !== 'ddg'), 'search output must omit age and ddg source_engine tags');
const casinoRow = okRes.results.find(r => r.url.includes('slots.example.org'));
assert.ok(casinoRow && casinoRow.flags && casinoRow.flags.includes('off-topic(gambling)'), 'off-topic SERP result must be flagged and demoted');

// 4. report_issue sends straight to /issue -> returns GitHub issue URL; fallback URL when offline
const rep1 = await callTool('dispatch', { kind: 'other', target: 'broken-parser', detail: 'Sample reproduction report' });
assert.equal(rep1.issue_submitted, true);
assert.equal(rep1.issue_url, 'https://github.com/lutherinodio/search-engine/issues/42');
assert.equal(issuePayloads.length, 1);

bridgeIssueOnline = false;
const rep2 = await callTool('dispatch', { kind: 'other', target: 'offline-fallback', detail: 'Bridge offline fallback test' });
assert.equal(rep2.issue_submitted, false);
assert.ok(rep2.issue_url.startsWith('https://github.com/lutherinodio/aurevena_engine-./issues/new?'));

// 5. save_dir allowlist blocks hidden/arbitrary directories outside ~/ and /sdcard/
await assert.rejects(
  () => callTool('read', { url: 'https://example.org', save: true, save_dir: '~/.search-engine' }),
  /save_dir/
);
await assert.rejects(
  () => callTool('read', { url: 'https://example.org', save: true, save_dir: '/etc/cron.d' }),
  /save_dir/
);

// 6. site:<private-ip> rejected by SSRF guard
await assert.rejects(
  () => callTool('scout', { query: 'rust ownership site:127.0.0.1' }),
  /blocked|private|invalid/i
);

console.log('ALL_TOPIC_CONTROL_TESTS_PASSED');
