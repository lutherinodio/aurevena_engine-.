import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { webcrypto } from 'node:crypto';

const extDir = process.env.SE_EXT_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../extension');
const storageData = {};
let messageHandler = null;
let ghRepo403 = false;
let oa429 = false;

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
    if (u.startsWith('https://api.github.com/search/repositories')) {
      return new Response(JSON.stringify({
        items: [{
          full_name: 'python/cpython',
          html_url: 'https://github.com/python/cpython',
          stargazers_count: 64000,
          language: 'Python',
          license: { spdx_id: 'PSF-2.0' },
          topics: ['python', 'interpreter'],
          description: 'The Python programming language.',
          pushed_at: '2026-12-20T00:00:00Z'
        }]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u === 'https://api.github.com/repos/owner/ratelimit') {
      if (ghRepo403) return new Response(JSON.stringify({ message: 'rate limit' }), { status: 403 });
    }
    if (u === 'https://github.com/owner/ratelimit') {
      return new Response('<!doctype html><html><head><title>owner/ratelimit Fallback</title></head><body><main><h1>owner/ratelimit</h1><p>' + 'Fallback HTML content after GitHub API 403 rate limit. '.repeat(10) + '</p></main></body></html>', {
        status: 200, headers: { 'content-type': 'text/html' }
      });
    }
    if (u === 'https://api.github.com/repos/acme/async-kit') {
      return new Response(JSON.stringify({
        full_name: 'acme/async-kit',
        description: 'Structured async helpers',
        stargazers_count: 420,
        forks_count: 30,
        open_issues_count: 4,
        language: 'TypeScript',
        license: { spdx_id: 'MIT' },
        default_branch: 'main',
        topics: ['async', 'typescript'],
        homepage: 'https://acme.example.org/async-kit',
        pushed_at: '2026-12-18T12:00:00Z'
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u === 'https://api.github.com/repos/acme/async-kit/readme') {
      return new Response('# async-kit\n\nInstall via `npm install async-kit`.\n', {
        status: 200, headers: { 'content-type': 'text/plain' }
      });
    }
    if (u === 'https://api.github.com/repos/acme/async-kit/issues/42') {
      return new Response(JSON.stringify({
        number: 42,
        title: 'Support AbortSignal cancellation',
        state: 'open',
        user: { login: 'devuser' },
        created_at: '2026-12-10T00:00:00Z',
        updated_at: '2026-12-12T00:00:00Z',
        labels: [{ name: 'enhancement' }],
        comments: 1,
        body: 'Please forward AbortSignal to inner timers.'
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://api.github.com/repos/acme/async-kit/issues/42/comments')) {
      return new Response(JSON.stringify([{
        user: { login: 'maintainer' },
        created_at: '2026-12-11T00:00:00Z',
        body: 'PR welcome — check net.js timer cleanup.'
      }]), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://registry.npmjs.org/-/v1/search')) {
      return new Response(JSON.stringify({
        objects: [{
          package: {
            name: 'onnxruntime-node',
            version: '1.20.0',
            description: 'ONNX Runtime native Node binding',
            keywords: ['onnx', 'ml'],
            date: '2026-12-01T00:00:00Z',
            links: { npm: 'https://www.npmjs.com/package/onnxruntime-node' }
          }
        }]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u === 'https://registry.npmjs.org/@scope%2Fpkg') {
      return new Response(JSON.stringify({
        name: '@scope/pkg',
        description: 'Scoped utility package',
        'dist-tags': { latest: '2.4.0' },
        license: 'Apache-2.0',
        homepage: 'https://scope.example.org/pkg',
        repository: { url: 'git+https://github.com/scope/pkg.git' },
        keywords: ['utils'],
        time: { '2.4.0': '2026-11-15T00:00:00Z' },
        versions: { '2.4.0': { license: 'Apache-2.0', dependencies: { a: '1.0.0', b: '2.0.0' } } },
        readme: '# @scope/pkg\n\nTyped helpers for Node.'
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u === 'https://pypi.org/pypi/pypdf/json') {
      return new Response(JSON.stringify({
        info: {
          name: 'pypdf',
          version: '5.1.0',
          summary: 'A pure-python PDF library',
          license: 'BSD-3-Clause',
          requires_python: '>=3.8',
          author: 'Mathieu Fenniak',
          project_urls: { Homepage: 'https://pypdf.readthedocs.io/' },
          description: 'Read, split, merge, and extract PDF text in Python.'
        }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://api.openalex.org/works')) {
      if (oa429) return new Response(JSON.stringify({ message: 'budget exhausted' }), { status: 429 });
      return new Response(JSON.stringify({
        results: [{
          id: 'https://openalex.org/W12345',
          title: 'Attention Is All You Need',
          publication_year: 2017,
          publication_date: '2017-06-12',
          cited_by_count: 140000,
          open_access: { oa_url: 'https://arxiv.org/abs/1706.03762' },
          primary_location: { landing_page_url: 'https://arxiv.org/abs/1706.03762' },
          abstract_inverted_index: { Dominant: [0], sequence: [1], transduction: [2], models: [3], use: [4], attention: [5] }
        }]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://api.crossref.org/works')) {
      return new Response(JSON.stringify({
        message: {
          items: [{
            DOI: '10.48550/arXiv.1706.03762',
            title: ['Crossref Attention Fallback Paper'],
            URL: 'https://doi.org/10.48550/arXiv.1706.03762',
            'is-referenced-by-count': 999,
            published: { 'date-parts': [[2025, 4, 10]] },
            abstract: '<jats:p>Crossref fallback abstract text.</jats:p>'
          }]
        }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u === 'https://arxiv.org/abs/1706.03762') {
      return new Response(`<!doctype html><html><head>
        <meta name="citation_title" content="Attention Is All You Need">
        <meta name="citation_author" content="Ashish Vaswani">
        <meta name="citation_author" content="Noam Shazeer">
        <meta name="citation_date" content="2017/06/12">
        <meta name="citation_pdf_url" content="https://arxiv.org/pdf/1706.03762">
      </head><body>
        <td class="tablecell subjects"><span class="primary-subject">Computation and Language (cs.CL)</span></td>
        <blockquote class="abstract">Abstract: We propose the Transformer architecture based solely on attention mechanisms.</blockquote>
      </body></html>`, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (u === 'https://api.example.org/status.json') {
      return new Response('{"ok":true,"services":["search","read"],"count":2}', {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    }
    if (u.startsWith('https://www.bing.com/search')) {
      return new Response(`<?xml version="1.0"?><rss><channel><item><title>Fallback</title><link>https://example.org/f</link><description>Fallback desc</description></item></channel></rss>`, {
        status: 200, headers: { 'content-type': 'application/xml' }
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
    antigem: { readFile: async () => { throw new Error('ENOENT'); } }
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

const htmlMod = await load('lib/html.js');
const corpusMod = await load('lib/corpus.js');

const callTool = (tool, args) => new Promise((resolve, reject) => {
  messageHandler({ type: 'mcp_tool_call', tool, args }, {}, res => {
    if (res && res.isError) reject(new Error(res.content[0].text));
    else resolve(res);
  });
});

// 1. Explicit vertical search engines: github, npm, openalex
const ghRes = await callTool('scout', { query: 'python interpreter', engines: ['github'] });
assert.equal(ghRes.engine, 'github');
assert.equal(ghRes.results[0].url, 'https://github.com/python/cpython');
assert.ok(ghRes.results[0].snippet.includes('64000') && ghRes.results[0].snippet.includes('PSF-2.0'));

const npmRes = await callTool('scout', { query: 'onnxruntime binding', engines: ['npm'] });
assert.equal(npmRes.engine, 'npm');
assert.equal(npmRes.results[0].url, 'https://www.npmjs.com/package/onnxruntime-node');
assert.ok(npmRes.results[0].title.includes('v1.20.0'));

const oaRes = await callTool('scout', { query: 'attention transformer mechanism', engines: ['openalex'], freshness: 'year' });
assert.equal(oaRes.engine, 'openalex');
assert.equal(oaRes.results[0].url, 'https://arxiv.org/abs/1706.03762');
assert.ok(oaRes.results[0].snippet.includes('Dominant sequence transduction models use attention'));

oa429 = true;
const oaFallback = await callTool('scout', { query: 'crossref fallback attention transformer', engines: ['openalex'], freshness: 'year' });
oa429 = false;
assert.equal(oaFallback.engine, 'openalex');
assert.equal(oaFallback.results[0].url, 'https://doi.org/10.48550/arXiv.1706.03762');
assert.ok(oaFallback.results[0].snippet.includes('Crossref fallback abstract text.'));

// 2. Auto-routing on site:github.com enriches without needing explicit engines
const siteGh = await callTool('scout', { query: 'site:github.com cpython interpreter' });
assert.ok(siteGh.results.some(r => r.url === 'https://github.com/python/cpython'));

// 3. Dispatch engineCanary supports newly added vertical engines
const canGh = await callTool('dispatch', { action: 'report', kind: 'engine', target: 'github', query: 'cpython' });
assert.equal(canGh.status, 'not-reproduced');
const canNpm = await callTool('dispatch', { action: 'report', kind: 'engine', target: 'npm', query: 'onnxruntime' });
assert.equal(canNpm.status, 'not-reproduced');
const canOa = await callTool('dispatch', { action: 'report', kind: 'engine', target: 'openalex', query: 'attention' });
assert.equal(canOa.status, 'not-reproduced');

// 4. Structured read fast-paths: GitHub repo + issue, npm scoped package, PyPI JSON, arXiv abs, and 403 fallback
const ghRepoDoc = await callTool('read', { url: 'https://github.com/acme/async-kit', format: 'auto' });
assert.equal(ghRepoDoc.source, 'github-api');
assert.ok(ghRepoDoc.text.includes('Stars**: 420') && ghRepoDoc.text.includes('npm install async-kit'));

const ghIssueDoc = await callTool('read', { url: 'https://github.com/acme/async-kit/issues/42', format: 'auto' });
assert.equal(ghIssueDoc.source, 'github-api');
assert.ok(ghIssueDoc.text.includes('Support AbortSignal cancellation') && ghIssueDoc.text.includes('@maintainer'));

ghRepo403 = true;
const ghFallback = await callTool('read', { url: 'https://github.com/owner/ratelimit', format: 'auto' });
assert.equal(ghFallback.source, 'http');
assert.ok(ghFallback.text.includes('Fallback HTML content'));

const npmDoc = await callTool('read', { url: 'https://www.npmjs.com/package/@scope/pkg', format: 'auto' });
assert.equal(npmDoc.source, 'npm-registry');
assert.ok(npmDoc.text.includes('@scope/pkg@2.4.0') && npmDoc.text.includes('Dependencies**: 2'));

const pypiDoc = await callTool('read', { url: 'https://pypi.org/project/pypdf/', format: 'auto' });
assert.equal(pypiDoc.source, 'pypi-json');
assert.ok(pypiDoc.text.includes('pypdf 5.1.0') && pypiDoc.text.includes('>=3.8'));

const arxivDoc = await callTool('read', { url: 'https://arxiv.org/abs/1706.03762', format: 'auto', include_links: true });
assert.equal(arxivDoc.source, 'arxiv-abs');
assert.ok(arxivDoc.text.includes('Ashish Vaswani') && arxivDoc.text.includes('Transformer architecture'));
assert.ok(arxivDoc.links.some(l => l.url === 'https://arxiv.org/pdf/1706.03762'));

// 5. Pretty-printed fenced JSON formatting + HTML-to-Markdown upgrades
const jsonDoc = await callTool('read', { url: 'https://api.example.org/status.json', format: 'auto' });
assert.equal(jsonDoc.format, 'markdown');
assert.ok(jsonDoc.text.startsWith('```json\n') && jsonDoc.text.includes('"search"'));

const richHtml = `
  <a href="#main">Skip to content</a>
  <div class="highlight highlight-source-python"><pre>def hi():\n    return 1</pre></div>
  <pre data-lang="bash">echo ok</pre>
  <details><summary>More info</summary><p>Inside accordion.</p></details>
  <dl><dt>Term A</dt><dd>Definition A</dd></dl>
`;
const mdOut = htmlMod.namespace.htmlToMarkdown(richHtml, 'https://example.org/doc');
assert.ok(!mdOut.startsWith('Skip to content'), 'leading skip link removed');
assert.ok(mdOut.includes('```python\ndef hi():'), 'highlight-source-python preserves fence language');
assert.ok(mdOut.includes('```bash\necho ok\n```'), 'data-lang preserves fence language');
assert.ok(mdOut.includes('**More info**') && mdOut.includes('Inside accordion.'), 'details/summary formatted cleanly');
assert.ok(mdOut.includes('**Term A**') && mdOut.includes(': Definition A'), 'dl/dt/dd formatted cleanly');

// 6. corpus.js unit behavior
assert.equal(corpusMod.namespace.canonicalLocalKey('https://www.example.com/wiki/Page/?render=fresh&utm_source=x'), 'https://example.com/wiki/Page');
const cleanedSnip = corpusMod.namespace.formatLocalSnippet('## Heading\n\n![Logo](https://cdn.example/a.png)\nRead [the docs](https://example.com/a) closely.');
assert.equal(cleanedSnip, 'Heading Read the docs closely.');

console.log('ALL_AGENTIC_CAPABILITIES_TESTS_PASSED');
