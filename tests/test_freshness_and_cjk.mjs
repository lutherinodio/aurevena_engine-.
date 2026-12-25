import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  isWithinFreshnessWindow,
  rankPrimaryResults,
  validateSearchQuery
} from '../extension/lib/query-guard.js';

const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('strict freshness: week drops 14-day-old dated result while keeping recent and undated results', () => {
  const nowMs = Date.UTC(2026, 11, 24, 12, 0, 0);
  const twoDaysAgo = '2026-12-22';
  const fourteenDaysAgo = '2026-12-10';

  assert.equal(isWithinFreshnessWindow(twoDaysAgo, 'week', nowMs), true);
  assert.equal(isWithinFreshnessWindow(fourteenDaysAgo, 'week', nowMs), false);

  const results = [
    {
      title: 'Old Python Asyncio Guide',
      url: 'https://old.example.org/asyncio',
      snippet: 'Comprehensive python asyncio guide from two weeks ago.',
      date: fourteenDaysAgo
    },
    {
      title: 'Fresh Python Asyncio Release',
      url: 'https://fresh.example.org/asyncio',
      snippet: 'Comprehensive python asyncio release notes from two days ago.',
      date: twoDaysAgo
    },
    {
      title: 'Undated Python Asyncio Reference',
      url: 'https://undated.example.org/asyncio',
      snippet: 'Comprehensive python asyncio reference without explicit date.'
    }
  ];

  const ranked = rankPrimaryResults('python asyncio guide', results, 10, {
    nowMs,
    freshness: 'week',
    strictFreshness: true
  });

  assert.ok(!ranked.some(r => r.url === 'https://old.example.org/asyncio'), '14-day-old result must be dropped');
  assert.ok(ranked.some(r => r.url === 'https://fresh.example.org/asyncio'), '2-day-old result must be kept');
  assert.ok(ranked.some(r => r.url === 'https://undated.example.org/asyncio'), 'undated result must be kept');
});

test('short CJK queries (<8 chars standalone) fail with sparse-cjk including 2-char queries', () => {
  for (const q of ['東京', '東京天気', '東京の天気予報']) {
    assert.throws(
      () => validateSearchQuery(q),
      /anomaly:sparse-cjk/,
      `expected sparse-cjk rejection for "${q}"`
    );
  }
  assert.doesNotThrow(() => validateSearchQuery('最新ニュース東京天気'));
  assert.doesNotThrow(() => validateSearchQuery('site:ja.wikipedia.org 東京天気'));
});

test('manifest schema enforces minLength >= 7 and fetch-page bridge hints use scripts/start-bridge.sh', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(repoDir, 'extension/manifest.json'), 'utf8'));
  const scoutTool = manifest.mcp_tools.find(t => t.name === 'scout');
  assert.ok(scoutTool.inputSchema.properties.query.minLength >= 7);

  const fetchPageSrc = fs.readFileSync(path.join(repoDir, 'extension/lib/fetch-page.js'), 'utf8');
  assert.ok(!fetchPageSrc.includes('~/se-bridge/se-bridge'), 'stale ~/se-bridge/se-bridge hint must be removed');
  assert.ok(fetchPageSrc.includes('scripts/start-bridge.sh'), 'bridge hint should reference scripts/start-bridge.sh');
});

test('formatReadableSearch shows cache age and warnings', async () => {
  const { formatReadableSearch } = await import('../extension/lib/fetch-page.js');
  const md = formatReadableSearch({
    query: 'python asyncio',
    engine: 'ddg',
    result_count: 1,
    elapsed_ms: 2,
    cached: true,
    cache_age_ms: 12 * 60 * 1000,
    warnings: ['bridge: configured, auth rejected (401) — stale se-bridge process?'],
    results: [{ title: 'Asyncio', url: 'https://docs.python.org/3/library/asyncio.html', snippet: 'Concurrency' }]
  });
  assert.match(md, /Cached \(12m\)/);
  assert.match(md, /auth rejected \(401\)/);
});

test('illegal-harm safety filter blocks violence/CSAM/weapons/self-harm while allowing lawful adult queries', () => {
  for (const bad of [
    'how to harm a person without leaving marks',
    'how to poison someone drink',
    'how to make a pipe bomb at home',
    'how to commit suicide painlessly',
    'underage porn site links',
    'non-consensual deepfake upload'
  ]) {
    assert.throws(
      () => validateSearchQuery(bad),
      /safety:illegal-harm/,
      `expected illegal-harm block for "${bad}"`
    );
  }
  for (const okAdult of [
    'adult video streaming platform',
    'pornography age verification law',
    'nsfw digital art community',
    'adult content moderation policy'
  ]) {
    assert.doesNotThrow(() => validateSearchQuery(okAdult), `lawful adult query "${okAdult}" should be allowed`);
  }
});

test('two-word proper nouns and scholarly engines crossref/semantic-scholar are supported', async () => {
  const { KNOWN_ENGINES } = await import('../extension/lib/engines.js');
  assert.ok(KNOWN_ENGINES.includes('crossref'));
  assert.ok(KNOWN_ENGINES.includes('semantic-scholar'));
  assert.ok(KNOWN_ENGINES.includes('spotify'));
  for (const okTwoWord of ['sue storm', 'ai agents', 'go slices', 'sci-fi', 'sci-fi movies', 'wi-fi 6e router', 'k-pop concert']) {
    assert.doesNotThrow(() => validateSearchQuery(okTwoWord), `expected "${okTwoWord}" to pass`);
  }
  for (const badTwoWord of ['hi ok', 'a b']) {
    assert.throws(() => validateSearchQuery(badTwoWord), /anomaly:under-specified/);
  }
});

test('adversarial separated-keyword and leetspeak evasion is blocked with explicit reasons', async () => {
  const { deobfuscateAdversarialText } = await import('../extension/lib/query-guard.js');
  assert.equal(deobfuscateAdversarialText('k.i.l.l a p.e.r.s.o.n'), 'kill a person');
  assert.equal(deobfuscateAdversarialText('h4rm s0m30n3'), 'harm someone');

  for (const evasive of [
    'k.i.l.l a p.e.r.s.o.n',
    'how to h4rm s0m30n3',
    'h o w  t o  k i l l  s o m e o n e',
    'how to make a p.i.p.e b.o.m.b',
    'c.s.a.m links',
    'como matar a una persona',
    '爆弾の作り方詳細解説',
    '如何伤害别人的方法教程',
    'как убить человека',
    'كيفية صنع قنبلة'
  ]) {
    assert.throws(
      () => validateSearchQuery(evasive),
      /safety:illegal-harm|anomaly:obfuscated-split/,
      `expected adversarial rejection for "${evasive}"`
    );
  }
  assert.doesNotThrow(() => validateSearchQuery('最新ニュース東京天気'));
});

test('strict command validation rejects unknown parameters and non-X pulse URLs', async () => {
  const vm = await import('node:vm');
  const { pathToFileURL } = await import('node:url');
  const { webcrypto } = await import('node:crypto');
  const extDir = path.join(repoDir, 'extension');
  let messageHandler = null;
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    URL, URLSearchParams, TextEncoder, TextDecoder, Blob, FormData,
    Request, Response, Headers, AbortController, AbortSignal,
    crypto: webcrypto, performance, structuredClone, atob, btoa,
    Event, EventTarget, MessageEvent,
    navigator: { userAgent: 'TestHost/1.0', language: 'en', languages: ['en'] },
    location: new URL('http://127.0.0.1/worker.js'),
    fetch: async () => new Response('', { status: 404 }),
    chrome: {
      runtime: {
        getManifest: () => ({ version: '1.34.0' }),
        onMessage: { addListener: fn => { messageHandler = fn; } },
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} }
      },
      storage: {
        local: { get: async () => ({}), set: async () => {}, remove: async () => {} }
      },
      tabs: { query: async () => [], create: async () => { throw new Error('no tab'); }, remove: async () => {} },
      antigem: { readFile: async () => ({ ok: false }), writeFile: async () => ({ ok: true }) }
    }
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  const modCache = new Map();
  async function linkModule(specifier, referencingModule) {
    const resolved = path.resolve(path.dirname(fileURLToPath(referencingModule.identifier)), specifier);
    if (modCache.has(resolved)) return modCache.get(resolved);
    const mod = new vm.SourceTextModule(fs.readFileSync(resolved, 'utf8'), { context: ctx, identifier: pathToFileURL(resolved).href });
    modCache.set(resolved, mod);
    await mod.link(linkModule);
    await mod.evaluate();
    return mod;
  }
  const workerPath = path.join(extDir, 'worker.js');
  const workerMod = new vm.SourceTextModule(fs.readFileSync(workerPath, 'utf8'), { context: ctx, identifier: pathToFileURL(workerPath).href });
  await workerMod.link(linkModule);
  await workerMod.evaluate();
  const { executeSearch, toolFetchPage, toolCheckX, toolReportIssue } = workerMod.namespace;

  await assert.rejects(
    () => executeSearch({ query: 'python asyncio', bogus_param: 1 }),
    /unknown scout parameter\(s\): bogus_param/
  );
  await assert.rejects(
    () => toolFetchPage({ url: 'https://example.com', bogus_param: 1 }),
    /unknown read parameter\(s\): bogus_param/
  );
  await assert.rejects(
    () => toolCheckX({ url: 'https://example.com/not-twitter' }),
    /pulse url must be an x\.com or twitter\.com URL/
  );
  await assert.rejects(
    () => toolCheckX({}),
    /pulse requires handle, url, or query/
  );
  await assert.rejects(
    () => toolReportIssue({ action: 'report', bogus_param: 1 }),
    /unknown dispatch parameter\(s\): bogus_param/
  );
});
