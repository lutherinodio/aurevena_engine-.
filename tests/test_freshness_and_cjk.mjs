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
  for (const okTwoWord of ['sue storm', 'ai agents', 'go slices']) {
    assert.doesNotThrow(() => validateSearchQuery(okTwoWord), `expected "${okTwoWord}" to pass`);
  }
  for (const badTwoWord of ['hi ok', 'a b']) {
    assert.throws(() => validateSearchQuery(badTwoWord), /anomaly:under-specified/);
  }
});
