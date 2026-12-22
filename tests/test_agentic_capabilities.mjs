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
let lastArxivUrl = '';
let ddgTabSeq = 100;
const ddgTabs = {};
const ddgExpanded = {};
const bingCalls = [];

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
    if (u.startsWith('https://export.arxiv.org/api/query')) {
      lastArxivUrl = u;
      return new Response(`<?xml version='1.0' encoding='UTF-8'?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <entry>
    <id>http://arxiv.org/abs/1706.03762v7</id>
    <title>Attention Is All You Need</title>
    <published>2026-12-20T18:00:00Z</published>
    <updated>2026-12-20T18:00:00Z</updated>
    <summary>Dominant sequence transduction models are based on complex recurrent or convolutional neural networks.</summary>
    <link href="http://arxiv.org/abs/1706.03762v7" rel="alternate" type="text/html"/>
    <link href="http://arxiv.org/pdf/1706.03762v7" rel="related" type="application/pdf" title="pdf"/>
    <arxiv:doi>10.48550/arXiv.1706.03762</arxiv:doi>
    <arxiv:primary_category term="cs.CL"/>
    <author><name>Ashish Vaswani</name></author>
    <author><name>Noam Shazeer</name></author>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/2501.00001v1</id>
    <title>Old Transformer Note</title>
    <published>2025-01-05T10:00:00Z</published>
    <summary>Older archival note outside the month window.</summary>
    <link href="http://arxiv.org/abs/2501.00001v1" rel="alternate" type="text/html"/>
    <arxiv:primary_category term="cs.LG"/>
    <author><name>Jane Doe</name></author>
  </entry>
</feed>`, { status: 200, headers: { 'content-type': 'application/atom+xml' } });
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
      bingCalls.push(u);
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
    tabs: {
      query: async () => [],
      create: async ({ url }) => {
        const s = String(url);
        if (s.includes('Albert%20Einstein') || s.includes('Anthropic%20Claude') || s.includes('TabThrowProbe') || s.includes('TabNullProbe')) {
          const id = ++ddgTabSeq;
          ddgTabs[id] = s;
          return { id, status: 'complete', url: s, title: 'DuckDuckGo' };
        }
        throw new Error('no tab');
      },
      get: async (id) => (ddgTabs[id] ? { id, status: 'complete', url: ddgTabs[id], title: 'DuckDuckGo' } : null),
      remove: async (id) => { delete ddgTabs[id]; delete ddgExpanded[id]; }
    },
    scripting: {
      executeScript: async ({ target, func }) => {
        const id = target && target.tabId;
        const tabUrl = ddgTabs[id] || '';
        if (tabUrl.includes('TabThrowProbe')) throw new Error('injected script failure');
        if (tabUrl.includes('TabNullProbe')) return [{ result: null }];
        if (func && String(func).includes('.click()')) {
          ddgExpanded[id] = true;
          return [{ result: true }];
        }
        if (tabUrl.includes('iar=news')) {
          return [{
            result: {
              pageTitle: 'claude news at DuckDuckGo',
              newsVertical: true,
              results: [
                { title: 'Anthropic announces Claude update for developers', url: 'https://news.example.org/claude-update', snippet: 'TechNews · 2 hours ago', age: '2 hours ago', publisher_url: 'https://news.example.org/claude-update' },
                { title: 'Claude API pricing and benchmarks comparison', url: 'https://daily.example.org/claude-bench', snippet: 'DevDaily · 4 hours ago', age: '4 hours ago', publisher_url: 'https://daily.example.org/claude-bench' },
                { title: 'Anthropic Claude multi-agent workflows adopted across coding tools', url: 'https://code.example.org/agents', snippet: 'CodePress · 6 hours ago', age: '6 hours ago', publisher_url: 'https://code.example.org/agents' }
              ]
            }
          }];
        }
        if (tabUrl.includes('duckduckgo.com')) {
          const topics = [
            'General Relativity', 'Photoelectric Effect', 'Special Relativity', 'Brownian Motion', 'Mass Energy Equivalence',
            'Bose Condensate Statistics', 'Quantum Entanglement', 'Unified Field Theory', 'Cosmological Constant', 'Gravitational Waves',
            'Nobel Lecture 1921', 'Princeton Institute Letters', 'Zurich Polytechnic Notebooks', 'Solvay Conference Debates',
            'Annus Mirabilis Papers', 'Mercury Perihelion Precession', 'Lorentz Covariance Proofs', 'Spacetime Curvature Tensor',
            'Stimulated Emission Lasers', 'Specific Heat Solid Models'
          ];
          const base = topics.slice(0, 10).map((topic, idx) => ({
            title: `${topic} — Albert Einstein`,
            url: `https://physics${idx + 1}.example.org/einstein/${topic.toLowerCase().replace(/\s+/g, '-')}`,
            snippet: `Detailed physics treatise on ${topic}, Albert Einstein, relativity, and theory.`,
            sitelinks: idx === 0 ? [{ title: 'Biography', url: 'https://physics1.example.org/einstein/bio' }] : []
          }));
          const extra = ddgExpanded[id]
            ? topics.slice(10).map((topic, idx) => ({
              title: `${topic} Historical Monograph`,
              url: `https://physics${idx + 11}.example.org/einstein/${topic.toLowerCase().replace(/\s+/g, '-')}`,
              snippet: `Expanded archival monograph covering ${topic}, Albert Einstein, relativity, and physics theory.`
            }))
            : [];
          return [{
            result: {
              pageTitle: 'Albert Einstein at DuckDuckGo',
              hasMoreResults: true,
              results: base.concat(extra),
              duckAssist: {
                summary: 'Albert Einstein was a theoretical physicist known for relativity and the photoelectric effect.',
                sources: [{ title: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Albert_Einstein' }]
              },
              infobox: {
                summary: 'German-born theoretical physicist who developed the theory of relativity.',
                links: [{ title: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Albert_Einstein' }]
              },
              relatedQueries: ['albert einstein biography', 'albert einstein equations'],
              didYouMean: 'Including results for albert einstein'
            }
          }];
        }
        return [{ result: null }];
      }
    },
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
const netMod = await load('lib/net.js');
const corpusMod = await load('lib/corpus.js');
const distillMod = await load('lib/distill.js');
const hostVetMod = await load('lib/host-vet.js');
const topicMod = await load('lib/topic-control.js');
const guardMod = await load('lib/query-guard.js');
const clfMod = await load('lib/clf-train.js');
const fetchMod = await load('lib/fetch-page.js');

const callTool = (tool, args) => new Promise((resolve, reject) => {
  messageHandler({ type: 'mcp_tool_call', tool, args }, {}, res => {
    if (res && res.isError) reject(new Error(res.content[0].text));
    else resolve(res);
  });
});

// 1. Explicit vertical search engines: github, npm, openalex
const ghRes = await callTool('scout', { query: 'python interpreter', engines: ['github'], format: 'auto' });
assert.equal(ghRes.engine, 'github');
assert.equal(ghRes.results[0].url, 'https://github.com/python/cpython');
assert.ok(ghRes.results[0].snippet.includes('64000') && ghRes.results[0].snippet.includes('PSF-2.0'));

const npmRes = await callTool('scout', { query: 'onnxruntime binding', engines: ['npm'], format: 'auto' });
assert.equal(npmRes.engine, 'npm');
assert.equal(npmRes.results[0].url, 'https://www.npmjs.com/package/onnxruntime-node');
assert.ok(npmRes.results[0].title.includes('v1.20.0'));

const oaRes = await callTool('scout', { query: 'attention transformer mechanism', engines: ['openalex'], freshness: 'year', format: 'auto' });
assert.equal(oaRes.engine, 'openalex');
assert.equal(oaRes.results[0].url, 'https://arxiv.org/abs/1706.03762');
assert.ok(oaRes.results[0].snippet.includes('Dominant sequence transduction models use attention'));

const arxRes = await callTool('scout', {
  query: 'attention transformer cat:cs.CL -survey',
  engines: ['arxiv'],
  freshness: 'month',
  format: 'auto'
});
assert.ok(lastArxivUrl.includes('cat%3Acs.CL') && lastArxivUrl.includes('AND') && lastArxivUrl.includes('ANDNOT') && lastArxivUrl.includes('sortBy=submittedDate'), 'arXiv query preserves cat:, boolean AND/ANDNOT, and freshness sort');
assert.equal(arxRes.engine, 'arxiv');
assert.equal(arxRes.results.length, 1, 'month freshness filter drops 2025 entry when 2026 entry matches');
assert.equal(arxRes.results[0].url, 'https://arxiv.org/abs/1706.03762');
assert.equal(arxRes.results[0].date, '2026-12-20');
assert.ok(arxRes.results[0].snippet.includes('cs.CL') && arxRes.results[0].snippet.includes('Ashish Vaswani'));
assert.ok(arxRes.results[0].sitelinks.some(s => s.title === 'PDF' && s.url === 'https://arxiv.org/pdf/1706.03762v7'));
assert.ok(arxRes.results[0].sitelinks.some(s => s.title === 'DOI' && s.url === 'https://doi.org/10.48550/arXiv.1706.03762'));

lastArxivUrl = '';
const siteArx = await callTool('scout', { query: 'site:arxiv.org 1706.03762', format: 'auto' });
assert.equal(siteArx.engine, 'arxiv');
assert.ok(lastArxivUrl.includes('id_list=1706.03762'), 'site:arxiv.org routes direct ID queries to arXiv id_list');

lastArxivUrl = '';
const prefixArx = await callTool('scout', { query: 'arXiv:1706.03762v7', format: 'auto' });
assert.equal(prefixArx.engine, 'arxiv');
assert.ok(lastArxivUrl.includes('id_list=1706.03762v7'), 'arXiv:<id> passes query guard and routes to arXiv id_list');

oa429 = true;
let oaFallback;
try {
  oaFallback = await callTool('scout', { query: 'crossref fallback attention transformer', engines: ['openalex'], freshness: 'year', format: 'auto' });
} finally {
  oa429 = false;
}
assert.equal(oaFallback.engine, 'openalex');
assert.equal(oaFallback.results[0].url, 'https://doi.org/10.48550/arXiv.1706.03762');
assert.ok(oaFallback.results[0].snippet.includes('Crossref fallback abstract text.'));

// 2. Auto-routing on site:github.com enriches without needing explicit engines
const siteGh = await callTool('scout', { query: 'site:github.com cpython interpreter', format: 'auto' });
assert.ok(siteGh.results.some(r => r.url === 'https://github.com/python/cpython'));

// 3. Dispatch engineCanary supports newly added vertical engines
const canGh = await callTool('dispatch', { action: 'report', kind: 'engine', target: 'github', query: 'cpython' });
assert.equal(canGh.status, 'not-reproduced');
const canNpm = await callTool('dispatch', { action: 'report', kind: 'engine', target: 'npm', query: 'onnxruntime' });
assert.equal(canNpm.status, 'not-reproduced');
const canArx = await callTool('dispatch', { action: 'report', kind: 'engine', target: 'arxiv', query: 'transformer' });
assert.equal(canArx.status, 'not-reproduced');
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
let ghFallback;
try {
  ghFallback = await callTool('read', { url: 'https://github.com/owner/ratelimit', format: 'auto' });
} finally {
  ghRepo403 = false;
}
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
  <div class="wikia-slideshow-toolbar"><div><span class="wikia-slideshow-toolbar-counter">1/2</span></div></div>
  <ul class="wikia-slideshow-images"><li><a class="image"><img data-src="https://static.wikia.nocookie.net/onepunchman/images/9/97/Serious_Sneeze_hits_the_Jupiter.png/revision/latest/scale-to-width-down/200?cb=20220723042644" alt="Saitama dispersing gases."></a><div class="wikia-slideshow-image-caption">Saitama dispersing gases.</div></li></ul>
  <ul><li><figure><a class="image"><img data-src="https://static.wikia.nocookie.net/onepunchman/images/d/df/Saitama_using_Serious_Table_Flip_against_Garou.png/revision/latest/scale-to-width-down/200?cb=20220827041312" alt="Saitama performs Serious Table Flip."></a><figcaption>Saitama performs <b>Serious Table Flip</b>.</figcaption></figure><b>Serious Table Flip</b>: Flips ground near <a href="https://en.wikipedia.org/wiki/Star_system" class="extiw">star systems</a><sup><small><span class="explain" title="This is a link to Wikipedia">W</span></small></sup>.</li></ul>
`;
const mdOut = htmlMod.namespace.htmlToMarkdown(richHtml, 'https://onepunchman.fandom.com/wiki/Saitama');
assert.ok(!mdOut.startsWith('Skip to content'), 'leading skip link removed');
assert.ok(mdOut.includes('```python\ndef hi():'), 'highlight-source-python preserves fence language');
assert.ok(mdOut.includes('```bash\necho ok\n```'), 'data-lang preserves fence language');
assert.ok(mdOut.includes('**More info**') && mdOut.includes('Inside accordion.'), 'details/summary formatted cleanly');
assert.ok(mdOut.includes('**Term A**') && mdOut.includes(': Definition A'), 'dl/dt/dd formatted cleanly');
assert.ok(!mdOut.includes('- !['), 'list images unwrapped from bullet prefix');
assert.ok(!mdOut.includes('1/2'), 'slideshow counter stripped');
assert.ok(!mdOut.includes('star systemsW') && mdOut.includes('[star systems](https://en.wikipedia.org/wiki/Star_system).'), 'Fandom W badge stripped');
assert.equal((mdOut.match(/Saitama performs/g) || []).length, 1, 'duplicate bold figcaption inside figure+li collapsed');

// 5b. html.js edge-case & quadratic-guard tests: Mermaid, nested table/list, entity-encoded data-mw, nested <article>, unclosed tags
const edgeHtml = `
  <pre class="mermaid">graph TD\nA --> B\nB &lt; C</pre>
  <math data-mw="{&quot;body&quot;:{&quot;extsrc&quot;:&quot;a &lt; b &amp; c&quot;}}"></math>
  <aside class="portable-infobox"><div class="pi-data"><h3>Example</h3><div><pre data-lang="js">const x = 1;</pre></div></div></aside>
  <table><tr><th>H</th></tr><tr><td>Outer<table><tr><td>Inner</td></tr></table>Tail</td></tr></table>
  <ul><li>Top<ul><li>Nested</li></ul></li></ul>
`;
const edgeMd = htmlMod.namespace.htmlToMarkdown(edgeHtml, 'https://example.org/edge');
assert.ok(edgeMd.includes('```mermaid\ngraph TD\nA --> B\nB < C\n```'), 'Mermaid preserves -->, <, and newlines');
assert.ok(edgeMd.includes('$a < b & c$'), 'entity-encoded double-quoted data-mw math preserved');
assert.ok(edgeMd.includes('Inner') && edgeMd.includes('Tail'), 'nested <table> keeps outer tail intact');
assert.ok(edgeMd.includes('- Top') && edgeMd.includes('Nested'), 'nested <ul> converted cleanly');
assert.ok(edgeMd.includes('const x = 1;'), 'pre inside infobox preserved');

const nestedArtHtml = '<div><article><section><article>inner art</article></section><p>outer tail content</p></article></div>';
const mainArt = htmlMod.namespace.extractMainContentHtml(nestedArtHtml);
assert.ok(mainArt.includes('inner art') && mainArt.includes('outer tail content'), 'nested <article> does not truncate at inner </article>');
assert.equal(htmlMod.namespace.extractMainContentHtml('<article>one</article><article>two</article>'), '', 'multiple top-level <article> blocks do not return single article');

const hostileUnclosed = '<p>ok</p>' + '<a href="x '.repeat(5000);
const t0 = Date.now();
const strippedHostile = htmlMod.namespace.stripTags(hostileUnclosed);
assert.ok(strippedHostile.includes('ok') && (Date.now() - t0) < 500, 'stripTags stays linear on thousands of unclosed tags');

// 5c. net.js edge-case tests: devalueDecode guard & cache index pruning serialization
assert.equal(netMod.namespace.devalueDecode([]), null);
assert.equal(netMod.namespace.devalueDecode(null), null);
const safeObj = netMod.namespace.devalueDecode([{ a: 1, __proto__: 1, constructor: 1, prototype: 1 }, 42]);
assert.equal(Object.prototype.hasOwnProperty.call(safeObj, 'prototype'), false);
assert.equal(Object.prototype.hasOwnProperty.call(safeObj, 'constructor'), false);
await netMod.namespace.cachePut('se|q43|k1', { ok: 1 }, 50);
await new Promise(r => setTimeout(r, 70));
assert.equal(await netMod.namespace.cacheGet('se|q43|k1'), null);
await netMod.namespace.cachePut('se|q43|k2', { ok: 2 }, 5000);
assert.ok(!Object.prototype.hasOwnProperty.call(storageData['se|cidx'] || {}, 'se|q43|k1'), 'expired key pruned from se|cidx without racing cachePut');

// 6. corpus.js unit behavior + concurrent indexPage serialization
assert.equal(corpusMod.namespace.canonicalLocalKey('https://www.example.com/wiki/Page/?render=fresh&utm_source=x'), 'https://example.com/wiki/Page');
const cleanedSnip = corpusMod.namespace.formatLocalSnippet('## Heading\n\n![Logo](https://cdn.example/a.png)\nRead [the docs](https://example.com/a) closely.');
assert.equal(cleanedSnip, 'Heading Read the docs closely.');
await Promise.all([
  corpusMod.namespace.indexPage({ url: 'https://concurrent-a.example.org/p1', title: 'Concurrent A', fullText: 'A'.repeat(450) }),
  corpusMod.namespace.indexPage({ url: 'https://concurrent-b.example.org/p2', title: 'Concurrent B', fullText: 'B'.repeat(450) })
]);
const idxUrls = (storageData['pages|idx'] && storageData['pages|idx'].list || []).map(x => x.u);
assert.ok(idxUrls.includes('https://concurrent-a.example.org/p1') && idxUrls.includes('https://concurrent-b.example.org/p2'), 'concurrent indexPage writes preserve all pages');

// 6b. distill, host-vet, topic-control, clf-train, query-guard, & fetch-page hardening checks
assert.equal(distillMod.namespace.distillFallback('q', null, 500), '');
assert.equal(distillMod.namespace.distillFallback('q', 'Short.', NaN), '');

assert.equal(Object.keys(await hostVetMod.namespace.vetHostsLocal(['invalid host/path', null])).length, 0);

assert.equal(await topicMod.namespace.evaluateQueryTopic('   '), null);
const demotedNull = await topicMod.namespace.demoteOffTopicResults([null], 'rust');
assert.equal(demotedNull.length, 1);
assert.equal(demotedNull[0], null);

assert.equal((await clfMod.namespace.trainLogreg([], [], ['a'], 3)).length, 0);
assert.equal(clfMod.namespace.trainAutoencoder([], 3), null);
const longRows = Array.from({ length: 12 }, (_, i) => ({ x: [i, i + 1], y: i < 6 ? 'clean' : 'anomaly' }));
assert.ok(clfMod.namespace.trainClassifierLocal(longRows) !== null);

assert.equal(guardMod.namespace.parseQueryParts('rust site:"Example.com/"').siteFilter, 'example.com');
assert.doesNotThrow(() => guardMod.namespace.assessLinks([null, { url: 'invalid' }], 'test'));
const tScan0 = Date.now();
guardMod.namespace.scanPromptInjection('[INST] '.repeat(2000) + 'normal text');
assert.ok((Date.now() - tScan0) < 300, 'scanPromptInjection stays fast on unpaired [INST] tokens');

assert.equal(fetchMod.namespace.detectBotGate({ headers: { 'CF-Mitigated': 'challenge' } }, ''), 'Cloudflare Turnstile/JS challenge');
const readableEsc = fetchMod.namespace.formatReadableOutput({
  title: 'Test',
  url: 'https://example.org',
  text: 'Body text',
  links: [{ title: 'A [B]', url: 'https://example.org/Path_(1)' }]
});
assert.ok(readableEsc.includes('[A \\[B\\]](https://example.org/Path_%281%29)'), 'formatReadableOutput escapes link brackets and URL parens');
const searchMd = fetchMod.namespace.formatReadableSearch({
  query: 'test',
  engine: 'ddg',
  result_count: 1,
  duck_assist: { summary: 'Concise answer', sources: [{ title: 'Wiki', url: 'https://en.wikipedia.org/wiki/Test' }], untrusted: true },
  results: [{ url: 'https://example.org', title: 'Example', content: '# Inner Title\n\n## Sub\n\nBody text.', content_chars: 30 }]
});
assert.ok(!searchMd.includes('[object Object]') && searchMd.includes('Concise answer'), 'formatReadableSearch renders duck_assist.summary object cleanly');
assert.ok(searchMd.includes('#### Inner Title') && searchMd.includes('##### Sub'), 'formatReadableSearch demotes extract headings');

// 7. Full DuckDuckGo SPA features: rich extras (duck_assist, infobox, related_queries, did_you_mean),
//    #more-results in-tab pagination for max_results > 10, Full DDG News vertical (iar=news), and tab cleanup on failure
const bingCountBeforeDdg = bingCalls.length;
const ddgRich = await callTool('scout', { query: 'Albert Einstein relativity physics theory', max_results: 15, format: 'auto' });
assert.equal(ddgRich.engine, 'ddg');
assert.equal(ddgRich.results.length, 15, 'clicks #more-results inside same full DDG tab to satisfy max_results=15');
assert.ok(ddgRich.duck_assist && ddgRich.duck_assist.untrusted === true && ddgRich.duck_assist.summary.includes('theoretical physicist'));
assert.ok(ddgRich.infobox && ddgRich.infobox.links[0].url === 'https://en.wikipedia.org/wiki/Albert_Einstein');
assert.deepEqual(ddgRich.related_queries, ['albert einstein biography', 'albert einstein equations']);
assert.equal(ddgRich.did_you_mean, 'Including results for albert einstein');

const ddgNews = await callTool('scout', { query: 'Anthropic Claude developer news update', news: true, engines: ['ddg'], freshness: 'day', format: 'auto' });
assert.equal(ddgNews.news, true);
assert.equal(ddgNews.engine, 'ddg');
assert.equal(ddgNews.results.length, 3);
assert.equal(ddgNews.results[0].url, 'https://news.example.org/claude-update');
assert.match(String(ddgNews.results[0].date || ''), /^\d{4}-\d{2}-\d{2}$/, 'normalizeResultDates stamps ISO date on relative news age');
assert.equal(bingCalls.length, bingCountBeforeDdg, 'Full DDG handled both queries without unexpected bing-rss fallback');

assert.equal(capturedWarns.length, 0, 'unexpected warnings before negative DDG probes: ' + capturedWarns.join(' | '));
await assert.rejects(
  () => callTool('scout', { query: 'TabThrowProbe failure check', engines: ['ddg'] }),
  /injected script failure|search failed/
);
assert.equal(capturedWarns.length, 1);
assert.match(capturedWarns.pop(), /injected script failure/);

await assert.rejects(
  () => callTool('scout', { query: 'TabNullProbe failure check', engines: ['ddg'] }),
  /no results|search failed/
);
assert.equal(capturedWarns.length, 1);
assert.match(capturedWarns.pop(), /no results/);
assert.equal(Object.keys(ddgTabs).length, 0, 'all DDG tabs closed after happy-path and failing searches');

// 8. worker.js validation & sliding-window clf checks
await assert.rejects(
  () => callTool('read', { url: 'https://api.example.org/status.json', format: 'html' }),
  /invalid argument: format must be readable, auto, text, or markdown/
);
await assert.rejects(
  () => callTool('read', { url: 'https://api.example.org/status.json', save: true, save_dir: '~\\evil' }),
  /save_dir/
);
for (const badDir of ['~//.search-engine', '~/notes/.git', '~/notes/./sub', '~/notes/../secret', '~/' + 'a'.repeat(305), '~/bad$dir']) {
  await assert.rejects(
    () => callTool('read', { url: 'https://api.example.org/status.json', save: true, save_dir: badDir }),
    /save_dir/
  );
}
await assert.rejects(
  () => callTool('dispatch', { action: 'report', kind: 'engine', target: 'nonexistent-engine' }),
  /unknown engine target/
);
await assert.rejects(
  () => callTool('scout', { query: '---' }),
  /the query had no readable text/
);

const fakeVec = Array(12).fill(0.1);
storageData['se|clf'] = {
  rows: Array.from({ length: 500 }, (_, i) => ({ u: `https://seed-${i}.example.org/a`, x: fakeVec, y: i < 200 ? 'storefront-blog' : 'clean', t: i })),
  trainedCount: 495
};
await callTool('scout', { query: 'typescript schema validation sliding clf', engines: ['npm'] });
const clfAfter = storageData['se|clf'];
assert.ok(clfAfter && clfAfter.rows.length <= 500 && clfAfter.rows.some(r => r && r.u && r.u.includes('npmjs.com')), 'se|clf slides past 500 rows instead of stalling');

// 9. Numeric 429 in URL/path must classify as private/fetch error, not rate limit
await assert.rejects(
  () => callTool('read', { url: 'http://127.0.0.1/429' }),
  /SE\[se_forbidden_private\]/
);

assert.equal(capturedWarns.length, 0, 'unexpected warnings: ' + capturedWarns.join(' | '));
console.log('ALL_AGENTIC_CAPABILITIES_TESTS_PASSED');
