import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { webcrypto } from 'node:crypto';

const extDir = process.env.SE_EXT_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../extension');
const storageData = {};
const writtenFiles = [];
let messageHandler = null;
let fetchBehavior = 'ok';
let bridgeCalls = [];

const longBody = Array.from({ length: 45 }, (_, i) =>
  `Paragraph ${i + 1}: Rust memory safety relies on ownership, borrowing, and lifetimes checked at compile time without a garbage collector. Section ${i + 1} explains zero-cost abstractions, thread safety guarantees, Send and Sync marker traits, aliasing XOR mutability rules, and deterministic RAII resource cleanup across async tasks and unsafe FFI boundaries.`
).join('\n\n');

const htmlPage = `<!doctype html><html lang="en"><head><title>Rust Memory Safety</title></head><body><main><h1>Rust Memory Safety</h1>${longBody.split('\n\n').map(p => `<p>${p}</p>`).join('')}</main></body></html>`;

const baitBody = Array.from({ length: 30 }, (_, i) =>
  `Paragraph ${i + 1}: Fresh baked sourdough bread recipes with flour, water, yeast, and oven baking temperatures for golden loaves.`
).join('\n\n');
const baitHtml = `<!doctype html><html lang="en"><head><title>Rust Memory Safety Quantum Benchmarks</title></head><body><main>${baitBody.split('\n\n').map(p => `<p>${p}</p>`).join('')}</main></body></html>`;

const distilledText = Array.from({ length: 8 }, (_, i) =>
  `Paragraph ${i + 1}: Rust memory safety relies on ownership, borrowing, and lifetimes checked at compile time without a garbage collector.`
).join('\n');

const sandbox = {
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  URL,
  URLSearchParams,
  TextEncoder,
  TextDecoder,
  Blob,
  FormData,
  Request,
  Response,
  Headers,
  AbortController,
  AbortSignal,
  crypto: webcrypto,
  performance,
  structuredClone,
  atob,
  btoa,
  Event,
  EventTarget,
  MessageEvent,
  navigator: { userAgent: 'TestHost/1.0', language: 'en', languages: ['en'] },
  location: new URL('http://127.0.0.1/worker.js'),
  fetch: async (url, opts) => {
    const u = String(url);
    if (u === 'http://127.0.0.1:8771/embed') {
      const payload = JSON.parse(opts.body);
      return new Response(JSON.stringify({ ok: true, vectors: payload.texts.map(() => Array(384).fill(0)) }), {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    }
    if (u.startsWith('http://127.0.0.1:8771/distill')) {
      const payload = JSON.parse(opts.body);
      bridgeCalls.push(payload);
      return new Response(JSON.stringify({ ok: true, text: distilledText }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    if (u === 'https://example.com/rust') {
      if (fetchBehavior === 'fail') throw new Error('network down');
      return new Response(htmlPage, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    if (u === 'https://example.com/bait') {
      return new Response(baitHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    if (u === 'https://example.com/data.csv') {
      const csv = 'id,level,danger\n' + Array.from({ length: 120 }, (_, i) => `${i + 1},level-${i + 1},${(i % 5) + 1}`).join('\n');
      return new Response(csv, { status: 200, headers: { 'content-type': 'text/csv; charset=utf-8' } });
    }
    if (u === 'https://example.com/api') {
      const j = JSON.stringify({ rows: Array.from({ length: 80 }, (_, i) => ({ id: i, name: 'item-' + i })) });
      return new Response(j, { status: 200, headers: { 'content-type': 'application/json' } });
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
          if (!keys) return { ...storageData };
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
      create: async () => ({ id: 1 }),
      remove: async () => {}
    },
    antigem: {
      readFile: async ({ path: p }) => {
        if (p === '~/.search-engine/bridge.json') {
          return JSON.stringify({ url: 'http://127.0.0.1:8771', token: 'test-token' });
        }
        throw new Error('ENOENT: ' + p);
      },
      writeFile: async ({ path: p, data }) => {
        writtenFiles.push({ path: p, length: data.length, data });
        return { path: p };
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
    context,
    identifier: full,
    initializeImportMeta: meta => { meta.url = pathToFileURL(full).href; }
  });
  modules.set(full, mod);
  return mod;
};
const linker = (specifier, ref) => load(path.relative(extDir, path.resolve(path.dirname(ref.identifier), specifier)));
const workerMod = await load('worker.js');
await workerMod.link(linker);
await workerMod.evaluate();

const callTool = (tool, args) => new Promise((resolve, reject) => {
  assert.ok(messageHandler, 'onMessage listener registered');
  messageHandler({ type: 'mcp_tool_call', tool, args }, {}, res => {
    if (res && res.isError) reject(new Error(res.content[0].text));
    else resolve(res);
  });
});

// 1. Fresh path + distill:true + max_chars:3000 + save:true
bridgeCalls = [];
const fresh = await callTool('read', {
  url: 'https://example.com/rust',
  distill: true,
  max_chars: 3000,
  query: 'ownership borrowing lifetimes',
  save: true,
  format: 'auto'
});
assert.equal(fresh.distilled, true, 'fresh path must set distilled=true');
assert.equal(fresh.text, distilledText, 'fresh path must return distilled text');
assert.equal(fresh.chars, distilledText.length);
assert.equal(fresh.truncated, false);
assert.equal(fresh.next_offset, undefined);
assert.equal(fresh.truncation_boundary, undefined);
assert.ok(fresh.saved_to, 'saved_to must be preserved');
assert.ok(writtenFiles[0].length > fresh.chars, 'saved archive must remain full uncapped doc');
assert.equal(bridgeCalls.length, 1);
assert.equal(bridgeCalls[0].max_chars, 3000);

// 2. Cache hit path + distill:true (no max_chars, defaults to 4000 budget)
bridgeCalls = [];
const cached = await callTool('read', {
  url: 'https://example.com/rust',
  distill: true,
  format: 'auto'
});
assert.equal(cached.cached, true, 'cache path must hit');
assert.equal(cached.distilled, true, 'cache path must set distilled=true');
assert.equal(cached.text, distilledText);
assert.equal(bridgeCalls.length, 1);
assert.equal(bridgeCalls[0].max_chars, 4000);

// 3. Short query extract already <= budget skips unnecessary bridge call
bridgeCalls = [];
const shortExtract = await callTool('read', {
  url: 'https://example.com/rust',
  distill: true,
  max_chars: 10000,
  query: 'ownership borrowing lifetimes',
  format: 'auto'
});
assert.equal(shortExtract.distilled, undefined, 'extract <= budget skips distill');
assert.equal(bridgeCalls.length, 0);

// 4. Offset > 0 skips distillation (explicit pagination)
bridgeCalls = [];
const paged = await callTool('read', {
  url: 'https://example.com/rust',
  distill: true,
  max_chars: 1000,
  offset: 500,
  format: 'auto'
});
assert.equal(paged.distilled, undefined, 'offset > 0 should not distill');
assert.equal(paged.offset, 500);
assert.equal(bridgeCalls.length, 0);

// 5. Bait-and-switch verdict is attached AND skips distillation
bridgeCalls = [];
const bait = await callTool('read', {
  url: 'https://example.com/bait',
  distill: true,
  query: 'rust quantum benchmarks',
  format: 'auto'
});
assert.ok(bait.verdict && bait.verdict.bait_switch, 'bait_switch verdict must be attached');
assert.equal(bait.distilled, undefined, 'bait_switch page must skip distillation');
assert.equal(bridgeCalls.length, 0);

// 6. Structured data (CSV / JSON) skips distillation even with distill:true
bridgeCalls = [];
const csvDoc = await callTool('read', {
  url: 'https://example.com/data.csv',
  distill: true,
  query: 'danger 5',
  format: 'auto'
});
assert.equal(csvDoc.distilled, undefined, 'CSV must skip distillation');
assert.equal(csvDoc.text.split('\n').length, 121, 'all CSV rows preserved');
const jsonDoc = await callTool('read', {
  url: 'https://example.com/api',
  distill: true,
  format: 'auto'
});
assert.equal(jsonDoc.distilled, undefined, 'JSON must skip distillation');
assert.equal(bridgeCalls.length, 0);

console.log('ALL_DISTILL_TESTS_PASSED');
