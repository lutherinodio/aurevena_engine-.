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
  <i><div class="hatnote">See <a href="/wiki/YoRHa_(Stage_Play)">YoRHa (Stage Play)</a> and <i><a href="/wiki/Project_YoRHa">Project YoRHa</a></i>.</div></i>
  <aside class="portable-infobox"><h2 class="pi-title">YoRHa</h2><div class="pi-data"><h3>Type</h3><div>Elite; <span>Force</span></div></div></aside>
  <h2>Design<a class="headerlink" href="#Design" title="Link to this heading">¶</a></h2>
  <p>The <a href="/wiki/Android">androids</a>, deployed in <i>Hiryū </i>and <a href="/wiki/Aji_(K)">aji [K]</a> with <code><a href="/wiki/Loop">while</a></code>.<sup class="reference"><a href="#cite_note-1"><span class="cite-bracket">&#91;</span>1<span class="cite-bracket">&#93;</span></a></sup></p>
  <figure><a href="/wiki/File:9S_Black_Box.png"><img alt="9S Black Box (Ver1)" src="data:image/gif;base64,R0lGODlhAQAB" data-src="https://static.wikia.nocookie.net/nier/images/5/52/9S_Black_Box.png/revision/latest/scale-to-width-down/180"></a><figcaption>9S Black Box<br />(Ver1)</figcaption></figure>
  <p><span style="display:none;"><a href="/wiki/Pod_153">Pod 153</a></span><span typeof="mw:File"><a href="/wiki/Pod_153"><img width="80" height="80" alt="Pod 153" data-src="https://static.wikia.nocookie.net/nier/images/a/a9/Pod_153_Icon.png/revision/latest/scale-to-width-down/80"></a></span><br><a href="/wiki/Pod_153">Pod 153</a></p>
  <ul><li><span typeof="mw:File"><a href="https://static.wikia.nocookie.net/nier/images/1/17/Pod_567_Icon.png/revision/latest" class="mw-file-description image"><img width="25" height="25" alt="Pod 567 Icon" src="data:image/gif;base64,R0lGODlhAQAB" data-src="https://static.wikia.nocookie.net/nier/images/1/17/Pod_567_Icon.png/revision/latest/scale-to-width-down/25"></a></span> <a href="/wiki/Pod_567">Pod 567</a></li></ul>
  <table><tr><th>Key</th><th>Val</th></tr><tr><td>Paradigms</td><td><a href="/wiki/Multi">Multi</a>:\n<a href="/wiki/Fn">Fn</a>&nbsp;<img width="20" height="20" alt="Edit" src="https://en.wikipedia.org/edit.png"></td></tr><tr><td></td><td></td></tr></table>
  <p><svg class="octicon" width="16" height="16"><path d="M0 0"></path></svg><a href="/t/a">a</a><a href="/t/b">b</a></p>
  <svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" viewBox="0 0 8 8"><path d="M2 4z"></path></svg>
  <p>Caped Baldy hero citation test<sup><a href="#ref5">5</a></sup> and formula 10<sup>2</sup> stays intact.</p>
  <p>Saitama began as an ordinary salaried office worker living in Z-City and followed an intense daily training routine for three years to break his limiter.</p>
  <p>Saitama began as an ordinary salaried office worker living in Z-City and followed an intense daily training routine for three years to break his limiter.</p>
  <svg width="240" height="120"><rect width="200" height="80"/></svg>
`;
const wikiMd = htmlToMarkdown(wikiHtml, 'https://nier.fandom.com/wiki/YoRHa');
assert.ok(!wikiMd.includes('```svg\n<svg xmlns="http://www.w3.org/2000/svg" width="1em"'), 'em/small viewBox UI SVG dot icon stripped');
assert.ok(wikiMd.includes('Caped Baldy hero citation test and formula 102 stays intact.') || (wikiMd.includes('Caped Baldy hero citation test and') && !wikiMd.includes('test5')), 'citation link sup stripped without turning math sup into reference');
assert.equal((wikiMd.match(/ordinary salaried office worker/g) || []).length, 1, 'exact repeated long SEO paragraphs collapsed to one');
assert.ok(!wikiMd.includes('## Contents'), 'MediaWiki #toc stripped');
assert.ok(wikiMd.includes('## Design') && !wikiMd.includes('¶'), 'Sphinx/docs headerlink pilcrow stripped');
assert.ok(wikiMd.includes('*See [YoRHa (Stage Play)](https://nier.fandom.com/wiki/YoRHa_%28Stage_Play%29) and [Project YoRHa](https://nier.fandom.com/wiki/Project_YoRHa).*') && !wikiMd.includes('_See '), 'hatnote uses *...* italics without colliding with _ in URLs or nested <i>');
assert.ok(wikiMd.indexOf('## YoRHa (Infobox)') < wikiMd.indexOf('deployed in'), 'Infobox kept inline at top rather than appended after references');
assert.ok(wikiMd.includes('[androids](https://nier.fandom.com/wiki/Android), deployed'), 'no stray space before comma');
assert.ok(wikiMd.includes('[`while`](https://nier.fandom.com/wiki/Loop)'), 'code-wrapped link formatted as [`label`](url), not `[label](url)`');
assert.ok(wikiMd.includes('*Hiryū* and [aji \\[K\\]](https://nier.fandom.com/wiki/Aji_%28K%29) with') && !wikiMd.includes('[1]'), 'balanced italics, escaped brackets, reference [Numbers] stripped cleanly');
assert.ok(wikiMd.includes('![9S Black Box (Ver1)](https://static.wikia.nocookie.net/nier/images/5/52/9S_Black_Box.png/revision/latest/scale-to-width-down/400)'), 'lazy data-src image recovered, unwrapped from [![, and upscaled');
assert.ok(!wikiMd.includes('[![') && !wikiMd.includes('Caption: 9S Black Box'), 'linked-image [![ wrapper and redundant 2-line caption echo removed');
assert.equal((wikiMd.match(/\[Pod 153\]\(https:\/\/nier\.fandom\.com\/wiki\/Pod_153\)/g) || []).length, 1, 'display:none duplicate text link stripped');
assert.ok(wikiMd.includes('![Pod 153](https://static.wikia.nocookie.net/nier/images/a/a9/Pod_153_Icon.png/revision/latest/scale-to-width-down/400)'), '80x80 portrait kept and upscaled for preview');
assert.ok(wikiMd.includes('- [Pod 567](https://nier.fandom.com/wiki/Pod_567)') && !wikiMd.includes('Pod 567 Icon'), 'tiny 25x25 inline bullet icon stripped cleanly');
assert.ok(wikiMd.includes('| Paradigms | [Multi](https://nier.fandom.com/wiki/Multi): [Fn](https://nier.fandom.com/wiki/Fn) |') && !wikiMd.includes('| | |') && !wikiMd.includes('\u00A0'), 'multi-line table cell flattened to valid single-line GFM row, empty rows/NBSP/20px icon removed');
assert.ok(wikiMd.includes('[a](https://nier.fandom.com/t/a) [b](https://nier.fandom.com/t/b)'), 'adjacent pill links separated cleanly');
assert.ok(!wikiMd.includes('```svg\n\n```') && wikiMd.includes('<rect width="200" height="80"/>'), 'UI SVG icon dropped and real SVG diagram XML preserved inside fence');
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
