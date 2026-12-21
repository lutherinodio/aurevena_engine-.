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
const { isPrivateHost } = await import(pathToFileURL(path.join(extDir, 'lib/net.js')).href);
const { buildWeightedQueryTokens } = await import(pathToFileURL(path.join(extDir, 'lib/query-guard.js')).href);
const { htmlToMarkdown } = await import(pathToFileURL(path.join(extDir, 'lib/html.js')).href);

// 1. vetHostsLocal loads real 3.9 MB HaGeZi file and catches domains, subdomains, and trailing dots
const hageziPath = path.join(extDir, 'data/hagezi-multi.txt');
const firstHost = fs.existsSync(hageziPath)
  ? fs.readFileSync(hageziPath, 'utf8').split('\n').map(s => s.trim()).find(s => s && !s.startsWith('#'))
  : 'bad-fixture.example';
assert.ok(firstHost, 'found sample HaGeZi domain');
const vetRes = await vetHostsLocal([firstHost, 'www.' + firstHost, 'sub.' + firstHost, firstHost + '.', 'en.wikipedia.org']);
assert.ok(getHostVetCount() >= 2, 'loaded HaGeZi host set');
assert.equal(vetRes[firstHost], 'hagezi-multi');
assert.equal(vetRes['www.' + firstHost], 'hagezi-multi');
assert.equal(vetRes['sub.' + firstHost], 'hagezi-multi');
assert.equal(vetRes[firstHost + '.'], 'hagezi-multi');
assert.equal(vetRes['en.wikipedia.org'], undefined);

// 1b. SSRF trailing dot, Hiragana tokenization, and <pre> generic preservation
assert.equal(isPrivateHost('localhost.'), true);
assert.equal(isPrivateHost('127.0.0.1.'), true);
const hiToks = buildWeightedQueryTokens('とうきょう めとろ 路線');
assert.ok(hiToks.weighted.some(t => t.low.includes('とう')), 'Hiragana tokens preserved');
const preMd = htmlToMarkdown('<pre><code class="language-rust">fn main() { let v: Vec<String> = Vec::new(); }</code></pre>', 'https://example.org');
assert.ok(preMd.includes('Vec<String>'), 'preformatted generics must not be stripped as HTML tags');
const wikiHtml = `
  <div id="toc" class="toc"><h2>Contents</h2><ul><li><a href="#Org">1 Org</a></li></ul></div>
  <i><div class="hatnote">See <a href="/wiki/YoRHa_(Stage_Play)">YoRHa (Stage Play)</a>.</div></i>
  <aside class="portable-infobox"><h2 class="pi-title">YoRHa</h2><div class="pi-data"><h3>Type</h3><div>Elite; <span>Force</span></div></div></aside>
  <p>The <a href="/wiki/Android">androids</a>, deployed in <i>Hiryū </i>and <a href="/wiki/Aji_(K)">aji [K]</a>.<sup class="reference"><a href="#cite_note-1"><span class="cite-bracket">&#91;</span>1<span class="cite-bracket">&#93;</span></a></sup></p>
  <p><img alt="9S Black Box" src="data:image/gif;base64,R0lGODlhAQAB" data-src="https://static.wikia.nocookie.net/nier/images/5/52/9S_Black_Box.png/revision/latest/scale-to-width-down/180"></p>
  <p><span style="display:none;"><a href="/wiki/2B">2B</a></span><span typeof="mw:File"><a href="/wiki/2B"><img width="25" height="25" src="https://static.wikia.nocookie.net/nier/images/2b.png/revision/latest/scale-to-width-down/25"></a></span><a href="/wiki/2B">2B</a></p>
`;
const wikiMd = htmlToMarkdown(wikiHtml, 'https://nier.fandom.com/wiki/YoRHa');
assert.ok(!wikiMd.includes('## Contents'), 'MediaWiki #toc stripped');
assert.ok(wikiMd.includes('[YoRHa (Stage Play)](https://nier.fandom.com/wiki/YoRHa_%28Stage_Play%29)'), 'hatnote link + paren escaping preserved');
assert.ok(wikiMd.indexOf('## YoRHa (Infobox)') < wikiMd.indexOf('deployed in'), 'Infobox kept inline at top rather than appended after references');
assert.ok(wikiMd.includes('[androids](https://nier.fandom.com/wiki/Android), deployed'), 'no stray space before comma');
assert.ok(wikiMd.includes('*Hiryū* and [aji \\[K\\]](https://nier.fandom.com/wiki/Aji_%28K%29).') && !wikiMd.includes('[1]'), 'balanced italics, escaped brackets, reference [Numbers] stripped cleanly');
assert.ok(wikiMd.includes('![9S Black Box](https://static.wikia.nocookie.net/nier/images/5/52/9S_Black_Box.png/revision/latest/scale-to-width-down/400)'), 'lazy data-src image recovered and upscaled');
assert.equal((wikiMd.match(/\[2B\]\(https:\/\/nier\.fandom\.com\/wiki\/2B\)/g) || []).length, 1, 'display:none duplicate text link stripped');
assert.ok(wikiMd.includes('scale-to-width-down/400'), 'small thumbnail kept and upscaled for preview instead of stripped');
const jaUnspaced = '1927年に日本初の地下鉄が開業した。焼き菓子レシピは関係ない。2004年に東京メトロが発足し9路線を運営する。';
const jaDistilled = distillFallback('地下鉄 開業 東京メトロ 路線', jaUnspaced, 250);
assert.ok(jaDistilled.includes('東京メトロ'), 'unspaced Japanese sentences split cleanly');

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
