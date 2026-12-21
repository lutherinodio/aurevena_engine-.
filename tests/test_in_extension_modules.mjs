import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const extDir = process.env.SE_EXT_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../extension');

globalThis.chrome = {
  runtime: {
    getURL: rel => pathToFileURL(path.join(extDir, rel)).href
  }
};
globalThis.fetch = async url => {
  const u = String(url);
  if (u.startsWith('file://')) {
    const fp = fileURLToPath(u);
    if (fs.existsSync(fp)) return new Response(fs.readFileSync(fp, 'utf8'), { status: 200 });
    if (u.endsWith('hagezi-multi.txt')) return new Response('bad-fixture.example\nphish-fixture.example\n', { status: 200 });
  }
  throw new Error('offline in test: ' + u);
};

const { vetHostsLocal, getHostVetCount } = await import(pathToFileURL(path.join(extDir, 'lib/host-vet.js')).href);
const { trainClassifierLocal } = await import(pathToFileURL(path.join(extDir, 'lib/clf-train.js')).href);
const { distillFallback } = await import(pathToFileURL(path.join(extDir, 'lib/distill.js')).href);

// 1. vetHostsLocal loads real 3.9 MB HaGeZi file and catches known domains
const hageziPath = path.join(extDir, 'data/hagezi-multi.txt');
const firstHost = fs.existsSync(hageziPath)
  ? fs.readFileSync(hageziPath, 'utf8').split('\n').map(s => s.trim()).find(s => s && !s.startsWith('#'))
  : 'bad-fixture.example';
assert.ok(firstHost, 'found sample HaGeZi domain');
const vetRes = await vetHostsLocal([firstHost, 'www.' + firstHost, 'en.wikipedia.org']);
assert.ok(getHostVetCount() >= 2, 'loaded HaGeZi host set');
assert.equal(vetRes[firstHost], 'hagezi-multi');
assert.equal(vetRes['www.' + firstHost], 'hagezi-multi');
assert.equal(vetRes['en.wikipedia.org'], undefined);

// 2. trainClassifierLocal (LogReg + Dense Autoencoder parity)
const rows = [];
for (let i = 0; i < 20; i++) {
  rows.push({ x: [0.2, 0, 0, 0.3, 0, 0.5, 0.6, 0.4, 0, 0, 0, 0], y: 'clean' });
}
for (let i = 0; i < 5; i++) {
  rows.push({ x: [0.9, 1, 1, 0.9, 1, 0, 0, 0.1, 1, 1, 2, 0], y: 'scam-lure-host' });
}
const trained = trainClassifierLocal(rows, 'both');
assert.ok(trained && trained.ae && trained.ae.threshold >= 1.5, 'AE trained with valid threshold');
assert.equal(trained.dim, 12);
assert.equal(trained.models.length, 2, 'LogReg models trained for both classes');
assert.ok(trained.models.every(m => m.w.length === 12 && Number.isFinite(m.b)));

// 3. distillFallback EN + JA
const jaDoc = [
  '# 東京地下鉄',
  '1927年に日本初の地下鉄として上野駅と浅草駅の間で開業したのが現在の銀座線である。',
  'クッキーを焼くにはオーブンを180度に予熱して生地を15分ほど焼き上げます。',
  '2004年に帝都高速度交通営団が民営化され、東京地下鉄株式会社として発足して9路線を運営する。',
  '[脚注 1](https://example.com)'
].join('\n');
const jaOut = distillFallback('東京地下鉄 開業 銀座線 民営化', jaDoc, 500);
assert.ok(jaOut.includes('銀座線') && jaOut.includes('2004年'), 'JA fallback retains query-relevant sentences');
assert.ok(!jaOut.includes('# 東京地下鉄'), 'headings stripped');
const enDoc = Array.from({ length: 12 }, (_, i) =>
  `Paragraph ${i + 1}: Rust memory safety avoids data races via compile-time ownership and borrowing rules across modules.`
).join('\n') + '\nPasta carbonara requires pecorino cheese, eggs, guanciale, and freshly ground black pepper for flavor.';
const enOut = distillFallback('Rust ownership memory safety', enDoc, 450);
assert.ok(enOut.length <= 450 && enOut.includes('Rust'), 'EN fallback obeys budget and keeps relevant prose');

console.log('ALL_IN_EXTENSION_MODULE_TESTS_PASSED');
