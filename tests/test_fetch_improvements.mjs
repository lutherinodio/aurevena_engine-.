import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { webcrypto } from 'node:crypto';
import { detectBotGate } from '../extension/lib/fetch-page.js';

const extDir = process.env.SE_EXT_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../extension');
const storageData = {};
const writtenFiles = {};
let messageHandler = null;
let bridgeFetchCalls = [];
let bridgePdfCalls = [];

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
    if (u === 'http://127.0.0.1:8771/fetch') {
      const payload = JSON.parse(opts.body);
      bridgeFetchCalls.push(payload.url);
      if (payload.url.includes('miraheze.org')) {
        return new Response(JSON.stringify({
          ok: true,
          url: payload.url,
          status: 200,
          content_type: 'application/json',
          headers: {},
          body: JSON.stringify({
            parse: {
              title: 'Backrooms Wiki Page',
              text: '<div class="mw-parser-output"><p>' + 'Backrooms lore and level survival guide details. '.repeat(12) + '</p></div>'
            }
          })
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (payload.url === 'https://gated.example.com/article') {
        return new Response(JSON.stringify({
          ok: true,
          url: 'https://gated.example.com/article',
          status: 200,
          content_type: 'text/html; charset=utf-8',
          headers: {},
          body: '<!doctype html><html lang="en"><head><title>TLS Gated Article</title></head><body><main><h1>TLS Gated Article</h1><p>' + 'Substantive article prose recovered via TLS fingerprint impersonation. '.repeat(12) + '</p></main></body></html>'
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (payload.url === 'https://captcha.example.com/blocked') {
        return new Response(JSON.stringify({
          ok: true,
          url: payload.url,
          status: 200,
          content_type: 'text/html',
          headers: { 'cf-mitigated': 'challenge' },
          body: '<html><head><title>Just a moment...</title></head><body><script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script></body></html>'
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: false, error: 'not found' }), { status: 502 });
    }
    if (u === 'http://127.0.0.1:8771/embed') {
      const payload = JSON.parse(opts.body);
      return new Response(JSON.stringify({ ok: true, vectors: payload.texts.map(() => Array(384).fill(0)) }), {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    }
    if (u === 'http://127.0.0.1:8771/extract/pdf') {
      const payload = JSON.parse(opts.body);
      bridgePdfCalls.push(payload.url);
      return new Response(JSON.stringify({
        ok: true,
        url: payload.url,
        title: 'Recovered PDF',
        pages: 3,
        pages_extracted: 3,
        text: 'Extracted PDF text content. '.repeat(20)
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://nier.fandom.com/api.php')) {
      const richWikiHtml = `
        <div class="mw-parser-output">
          <aside class="portable-infobox"><h2 class="pi-title">YoRHa</h2><img data-src="https://static.wikia.nocookie.net/nier/images/c/c5/YoRHa_Symbol.png/revision/latest/scale-to-width-down/180" src="data:image/gif;base64,R0lGODlhAQAB" alt="YoRHa Symbol"><div class="pi-data"><h3>Founded</h3><div>c. 11940<sup class="reference"><a href="#cite_note-1">[1]</a></sup></div></div></aside>
          <h2>Characters<a class="headerlink" href="#Characters">¶</a></h2>
          <p><span typeof="mw:File"><a href="/wiki/Pod_153"><img width="80" height="80" alt="Pod 153" src="data:image/gif;base64,R0lGODlhAQAB" data-src="https://static.wikia.nocookie.net/nier/images/a/a9/Pod_153_Icon.png/revision/latest/scale-to-width-down/80"></a></span><br><a href="/wiki/Pod_153">Pod 153</a></p>
          <ul><li><span typeof="mw:File"><a href="https://static.wikia.nocookie.net/nier/images/1/17/Pod_567_Icon.png/revision/latest"><img width="25" height="25" alt="Pod 567 Icon" src="data:image/gif;base64,R0lGODlhAQAB" data-src="https://static.wikia.nocookie.net/nier/images/1/17/Pod_567_Icon.png/revision/latest/scale-to-width-down/25"></a></span> <a href="/wiki/Pod_567">Pod 567</a></li></ul>
          <p>${'Elite android force deployed across Earth to fight machine lifeforms. '.repeat(6)}</p>
          <p>Uses <code><a href="/wiki/While">while</a></code> loops.</p>
          <svg class="octicon" width="16" height="16"><path d="M0 0"></path></svg>
          <table><tr><th>Role</th><th>Notes</th></tr><tr><td>Scanner</td><td>Recon\nunit <img width="20" height="20" alt="Edit" src="https://example.org/edit.png"></td></tr><tr><td></td><td></td></tr></table>
          <h2>References</h2>
          <ol><li id="cite_note-1"><span class="mw-cite-backlink"><a href="#cite_ref-1">↑</a></span> World Guide</li></ol>
        </div>`;
      return new Response(JSON.stringify({ parse: { title: 'YoRHa', text: richWikiHtml } }), {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    }
    if (u.includes('miraheze.org') || u === 'https://gated.example.com/article' || u === 'https://gated.example.com/paper.pdf') {
      return new Response('Forbidden', { status: 403, headers: { 'content-type': 'text/html' } });
    }
    if (u === 'https://captcha.example.com/blocked') {
      return new Response('Checking your browser before accessing', { status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' } });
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
    tabs: {
      query: async () => [],
      create: async () => { throw new Error('no tab in unit test'); },
      remove: async () => {}
    },
    antigem: {
      readFile: async ({ path: p }) => {
        if (p === '~/.search-engine/bridge.json') {
          return JSON.stringify({ url: 'http://127.0.0.1:8771', token: 'test-token' });
        }
        throw new Error('ENOENT');
      },
      writeFile: async ({ path: p, data }) => {
        writtenFiles[p] = data;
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

// 1. 403 HTML recovered via /fetch bridge TLS fallback (structured auto JSON)
bridgeFetchCalls = [];
const tlsDoc = await callTool('read', { url: 'https://gated.example.com/article', format: 'auto' });
assert.equal(tlsDoc.source, 'bridge-tls');
assert.equal(tlsDoc.title, 'TLS Gated Article');
assert.ok(tlsDoc.text.includes('TLS fingerprint impersonation'));
assert.equal(bridgeFetchCalls.length, 1);

// 2. MediaWiki 403 API recovered via httpTextWithTlsFallback
bridgeFetchCalls = [];
const mwDoc = await callTool('read', { url: 'https://test.miraheze.org/wiki/Level_0', format: 'auto' });
assert.equal(mwDoc.source, 'mediawiki-markdown');
assert.equal(mwDoc.title, 'Backrooms Wiki Page');
assert.ok(mwDoc.text.includes('Backrooms lore'));
assert.equal(bridgeFetchCalls.length, 1);

// 3. 403 .pdf recovered via /extract/pdf
bridgePdfCalls = [];
const pdfDoc = await callTool('read', { url: 'https://gated.example.com/paper.pdf', format: 'auto' });
assert.equal(pdfDoc.source, 'python-pdf');
assert.equal(pdfDoc.title, 'Recovered PDF');
assert.equal(bridgePdfCalls.length, 1);

// 4. CAPTCHA gate returned by /fetch is still rejected honestly
await assert.rejects(
  () => callTool('read', { url: 'https://captcha.example.com/blocked' }),
  /anti-bot\/CAPTCHA gate/
);

// 5. Default (omitted format) returns human-readable MCP text content for single URL and batch urls[]
const readableSingle = await callTool('read', { url: 'https://gated.example.com/article' });
assert.ok(Array.isArray(readableSingle.content) && readableSingle.content[0].type === 'text', 'readable returns MCP text content');
assert.ok(readableSingle.content[0].text.includes('# TLS Gated Article'), 'readable includes H1 title');
assert.ok(readableSingle.content[0].text.includes('Source: bridge-tls') && readableSingle.content[0].text.includes('untrusted web data'), 'readable includes metadata line');
assert.ok(readableSingle.content[0].text.includes('TLS fingerprint impersonation'), 'readable includes extracted body');

const readableBatch = await callTool('read', {
  urls: ['https://gated.example.com/article', 'https://captcha.example.com/blocked'],
  max_chars: 120
});
assert.ok(Array.isArray(readableBatch.content) && readableBatch.content[0].type === 'text', 'readable batch returns MCP text content');
assert.ok(readableBatch.content[0].text.includes('Batch read: 1/2 succeeded, 1 failed'), 'readable batch summarizes counts');
assert.ok(readableBatch.content[0].text.includes('# Error: https://captcha.example.com/blocked'), 'readable batch formats errors cleanly');

// 6. Full-page extract + saved .md end-to-end check on MediaWiki/Fandom HTML
const savedPage = await callTool('read', {
  url: 'https://nier.fandom.com/wiki/YoRHa',
  save: true,
  max_chars: 250
});
const savedMatch = readableText => (readableText.match(/- Saved to: ([^\n]+)/) || [])[1];
const savedFilePath = savedMatch(savedPage.content[0].text);
assert.ok(savedFilePath && writtenFiles[savedFilePath], 'saved full markdown file written');
const fullSaved = writtenFiles[savedFilePath];
assert.ok(fullSaved.includes('![Pod 153](https://static.wikia.nocookie.net/nier/images/a/a9/Pod_153_Icon.png/revision/latest/scale-to-width-down/400)'), 'portrait image recovered, upscaled, and emitted cleanly without [![ wrapper');
assert.ok(!fullSaved.includes('[![') && !fullSaved.includes('Pod 567 Icon') && !fullSaved.includes('[1]') && !fullSaved.includes('↑'), 'no linked-image syntax, no 25x25 inline bullet icon, no [1]/↑ clutter');
assert.ok(fullSaved.includes('- [Pod 567](https://nier.fandom.com/wiki/Pod_567)'), 'bullet text link preserved cleanly');
assert.ok(fullSaved.includes('[`while`](https://nier.fandom.com/wiki/While)'), 'code-wrapped link formatted properly');
assert.ok(fullSaved.includes('| Scanner | Recon unit |') && !fullSaved.includes('| | |'), 'table cell flattened and empty rows/20px icon stripped');
assert.ok(!fullSaved.includes('```svg') && !fullSaved.includes('¶'), 'UI octicon SVG and headerlink pilcrow stripped');

// detectBotGate: real Turnstile interstitial blocked; full HTTP 200 article with subscribe Turnstile widget allowed
assert.equal(detectBotGate({ status: 403, headers: {} }, '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script><title>Just a moment...</title>'), 'Cloudflare Turnstile/JS challenge');
assert.equal(detectBotGate({ status: 200, headers: { 'cf-mitigated': 'challenge' } }, '<article>' + 'x '.repeat(1200) + '</article>'), 'Cloudflare Turnstile/JS challenge');
assert.equal(detectBotGate({ status: 200, headers: {} }, '<article>' + 'GLM-4.5 benchmark analysis and open weights evaluation. '.repeat(45) + '</article><script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script>'), '');

console.log('ALL_FETCH_IMPROVEMENT_TESTS_PASSED');
