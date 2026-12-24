import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { webcrypto } from 'node:crypto';

const extDir = process.env.SE_EXT_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../extension');
const MANIFEST_URL = 'https://raw.githubusercontent.com/lutherinodio/aurevena_engine-./main/extension/manifest.json';

async function loadWorker({ localVersion = '1.34.0', remoteVersion = '1.35.0' } = {}) {
  const storageData = {};
  const fetchedUrls = [];
  let messageHandler = null;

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
      fetchedUrls.push(u);
      if (u === MANIFEST_URL) {
        return new Response(JSON.stringify({ version: remoteVersion }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      throw new Error('unexpected fetch: ' + u);
    },
    chrome: {
      runtime: {
        getManifest: () => ({ version: localVersion }),
        onMessage: { addListener: fn => { messageHandler = fn; } },
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} }
      },
      storage: {
        local: {
          get: async keys => {
            if (keys === null || keys === undefined) return Object.assign({}, storageData);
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
        readFile: async () => ({ ok: false, error: 'not found' }),
        writeFile: async () => ({ ok: true })
      }
    }
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);

  const modCache = new Map();
  async function linkModule(specifier, referencingModule) {
    const resolved = path.resolve(path.dirname(fileURLToPath(referencingModule.identifier)), specifier);
    if (modCache.has(resolved)) return modCache.get(resolved);
    const code = fs.readFileSync(resolved, 'utf8');
    const mod = new vm.SourceTextModule(code, { context: ctx, identifier: pathToFileURL(resolved).href });
    modCache.set(resolved, mod);
    await mod.link(linkModule);
    await mod.evaluate();
    return mod;
  }

  const workerPath = path.join(extDir, 'worker.js');
  const workerMod = new vm.SourceTextModule(fs.readFileSync(workerPath, 'utf8'), {
    context: ctx,
    identifier: pathToFileURL(workerPath).href
  });
  await workerMod.link(linkModule);
  await workerMod.evaluate();

  const callTool = (tool, args = {}) => new Promise((resolve, reject) => {
    messageHandler({ type: 'mcp_tool_call', tool, args }, {}, (res) => {
      if (res && res.isError) reject(new Error(res.content?.[0]?.text || 'tool error'));
      else resolve(res);
    });
  });

  return { callTool, fetchedUrls };
}

test('outdated extension blocks scout, read, and pulse before making search or page fetches', async () => {
  const { callTool, fetchedUrls } = await loadWorker({ localVersion: '1.34.0', remoteVersion: '1.35.0' });

  for (const [tool, args] of [
    ['scout', { query: 'python asyncio' }],
    ['read', { urls: ['https://example.org/doc'] }],
    ['pulse', { topic: 'rust 1.90' }]
  ]) {
    await assert.rejects(
      () => callTool(tool, args),
      (err) => {
        assert.match(err.message, /update required \[update_required\]/i);
        assert.match(err.message, /v1\.34\.0 is outdated \(latest: v1\.35\.0\)/);
        return true;
      },
      `${tool} should fail when outdated`
    );
  }

  // Only the GitHub manifest check should have been fetched (cached across calls)
  assert.deepEqual(fetchedUrls, [MANIFEST_URL]);
});

test('non-query tool customize still works when update is available', async () => {
  const { callTool, fetchedUrls } = await loadWorker({ localVersion: '1.34.0', remoteVersion: '1.35.0' });
  const res = await callTool('customize', { action: 'get' });
  assert.ok(res && res.prefs, 'customize should return prefs');
  assert.deepEqual(fetchedUrls, []);
});
