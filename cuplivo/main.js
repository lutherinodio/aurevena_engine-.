// Cuplivo JS plugin entry for Aurevena Search.
// Delegates to local se-bridge (/mcp) when configured, or falls back to
// CORS-friendly public APIs directly inside Cuplivo's WebView runtime.

var DEFAULT_BRIDGE_URL = 'http://127.0.0.1:8771';
var BRIDGE_STORE_KEY = 'bridge_config';

async function loadBridgeConfig() {
  try {
    var cfg = await cuplivo.store('get', BRIDGE_STORE_KEY);
    if (cfg && typeof cfg === 'object' && typeof cfg.token === 'string' && cfg.token) {
      return {
        url: (typeof cfg.url === 'string' && cfg.url ? cfg.url : DEFAULT_BRIDGE_URL).replace(/\/+$/, ''),
        token: cfg.token
      };
    }
  } catch (e) {
    // storage unavailable or empty; fall back to standalone APIs
  }
  return null;
}

async function callBridgeMcp(cfg, toolName, args) {
  var resp = await fetch(cfg.url + '/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + cfg.token
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'tools/call',
      params: { name: toolName, arguments: args || {} }
    })
  });
  if (!resp.ok) {
    throw new Error('se-bridge HTTP ' + resp.status);
  }
  var data = await resp.json();
  if (data.error) {
    throw new Error(data.error.message || 'MCP error');
  }
  var content = data.result && data.result.content;
  var text = Array.isArray(content) && content[0] && typeof content[0].text === 'string'
    ? content[0].text
    : JSON.stringify(data.result || {});
  if (data.result && data.result.isError) {
    throw new Error(text);
  }
  return text;
}

async function fetchJson(url, headers) {
  var resp = await fetch(url, { headers: headers || {} });
  if (!resp.ok) throw new Error('HTTP ' + resp.status + ' for ' + url);
  return resp.json();
}

async function searchWikipedia(query, limit, lang) {
  var l = String(lang || 'en').replace(/[^a-zA-Z-]/g, '').slice(0, 8) || 'en';
  var url = 'https://' + l + '.wikipedia.org/w/api.php?action=query&list=search&origin=*&format=json&srlimit=' +
    limit + '&srsearch=' + encodeURIComponent(query);
  var data = await fetchJson(url);
  var items = (data.query && data.query.search) || [];
  return items.map(function (it) {
    return {
      title: it.title,
      url: 'https://' + l + '.wikipedia.org/wiki/' + encodeURIComponent(String(it.title || '').replace(/ /g, '_')),
      snippet: String(it.snippet || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
      engine: 'wikipedia'
    };
  });
}

async function searchGithub(query, limit) {
  var url = 'https://api.github.com/search/repositories?per_page=' + limit + '&q=' + encodeURIComponent(query);
  var data = await fetchJson(url, { Accept: 'application/vnd.github+json' });
  return (data.items || []).map(function (r) {
    return {
      title: r.full_name,
      url: r.html_url,
      snippet: String(r.description || '').slice(0, 300),
      engine: 'github'
    };
  });
}

async function searchNpm(query, limit) {
  var url = 'https://registry.npmjs.org/-/v1/search?size=' + limit + '&text=' + encodeURIComponent(query);
  var data = await fetchJson(url);
  return (data.objects || []).map(function (o) {
    var p = o.package || {};
    return {
      title: (p.name || '') + '@' + (p.version || ''),
      url: (p.links && p.links.npm) || ('https://www.npmjs.com/package/' + encodeURIComponent(p.name || '')),
      snippet: String(p.description || '').slice(0, 300),
      engine: 'npm'
    };
  });
}

async function searchHn(query, limit) {
  var url = 'https://hn.algolia.com/api/v1/search?hitsPerPage=' + limit + '&query=' + encodeURIComponent(query);
  var data = await fetchJson(url);
  return (data.hits || []).map(function (h) {
    var target = h.url || ('https://news.ycombinator.com/item?id=' + (h.objectID || ''));
    return {
      title: h.title || target,
      url: target,
      snippet: 'HN points=' + (h.points || 0) + ' comments=' + (h.num_comments || 0),
      engine: 'hacker-news'
    };
  });
}

async function searchOpenAlex(query, limit) {
  var url = 'https://api.openalex.org/works?per-page=' + limit + '&search=' + encodeURIComponent(query);
  var data = await fetchJson(url);
  return (data.results || []).map(function (w) {
    return {
      title: w.title || w.id,
      url: w.doi || w.id,
      snippet: 'OpenAlex year=' + (w.publication_year || '') + ' cited_by=' + (w.cited_by_count || 0),
      engine: 'openalex'
    };
  }).filter(function (x) { return !!x.url; });
}

async function searchStackExchange(query, limit) {
  var url = 'https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=relevance&site=stackoverflow&pagesize=' +
    limit + '&q=' + encodeURIComponent(query);
  var data = await fetchJson(url);
  return (data.items || []).map(function (it) {
    return {
      title: it.title || it.link,
      url: it.link,
      snippet: 'score=' + (it.score || 0) + ' answers=' + (it.answer_count || 0),
      engine: 'stackexchange'
    };
  }).filter(function (x) { return !!x.url; });
}

function rrfMerge(lists, limit) {
  var scores = {};
  var byUrl = {};
  for (var i = 0; i < lists.length; i++) {
    var lst = lists[i] || [];
    for (var j = 0; j < lst.length; j++) {
      var item = lst[j];
      if (!item || !item.url) continue;
      scores[item.url] = (scores[item.url] || 0) + 1 / (60 + j + 1);
      if (!byUrl[item.url]) byUrl[item.url] = item;
    }
  }
  return Object.keys(byUrl)
    .sort(function (a, b) { return scores[b] - scores[a]; })
    .slice(0, limit)
    .map(function (u) { return byUrl[u]; });
}

async function searchAnySearch(query, limit) {
  var resp = await fetch('https://api.anysearch.com/v1/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: query, max_results: limit, format: 'json' })
  });
  if (!resp.ok) throw new Error('AnySearch HTTP ' + resp.status);
  var payload = await resp.json();
  if (payload.code !== undefined && payload.code !== 0) {
    throw new Error(payload.message || 'AnySearch API error');
  }
  var rows = (payload.data && payload.data.results) || payload.results || [];
  return rows.map(function (r) {
    return {
      title: r.title || r.url,
      url: r.url,
      snippet: String(r.snippet || r.content || '').slice(0, 300),
      engine: 'anysearch'
    };
  }).filter(function (x) { return !!x.url; });
}

var FILLER_SET = {
  a: 1, an: 1, and: 1, are: 1, as: 1, at: 1, be: 1, by: 1, can: 1, do: 1, for: 1,
  from: 1, give: 1, help: 1, how: 1, i: 1, in: 1, is: 1, it: 1, me: 1, my: 1, of: 1,
  on: 1, or: 1, please: 1, search: 1, show: 1, tell: 1, that: 1, the: 1, this: 1,
  to: 1, what: 1, when: 1, where: 1, which: 1, who: 1, why: 1, with: 1, you: 1, your: 1
};

function validateScoutQuery(raw) {
  var q = String(raw || '').trim();
  if (/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/.test(q)) {
    throw new Error('query rejected [anomaly:invisible-chars]: invisible characters detected');
  }
  if (q.length < 2 || q.length > 400) {
    throw new Error('query rejected [anomaly:under-specified]: query must be 2-400 characters');
  }
  if (/^https?:\/\/\S+$/i.test(q)) {
    throw new Error('query rejected [anomaly:raw-url]: pass URLs to read, not scout');
  }
  if (/^@[A-Za-z0-9_]{1,30}$/.test(q)) {
    throw new Error('query rejected [anomaly:under-specified]: bare @handle is not a search query');
  }
  if (/```|<\|im_start\|>|<\|endoftext\|>|\[INST\]|<\/?system>/i.test(q)) {
    throw new Error('query rejected [anomaly:symbol-noise]: prompt delimiters are not valid search queries');
  }
  if (/(.)\1{5,}/.test(q)) {
    throw new Error('query rejected [anomaly:repeat-run]: repeated character pattern detected');
  }
  var hasSite = /(?:^|\s)site:[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?:\s|$)/i.test(q);
  var withoutOps = q.replace(/(?:^|\s)site:[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?:\s|$)/ig, ' ').trim();
  var words = withoutOps.toLowerCase().match(/[a-z0-9_+#.-]+/g) || [];
  var alnumLen = withoutOps.replace(/[^a-z0-9]/ig, '').length;
  var cjkMatches = withoutOps.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || [];
  if (cjkMatches.length >= 3) {
    if (cjkMatches.length < (hasSite ? 4 : 8)) {
      throw new Error('query rejected [anomaly:sparse-cjk]: expand short CJK query');
    }
    return q;
  }
  var substantive = [];
  var seen = {};
  for (var i = 0; i < words.length; i++) {
    if (!FILLER_SET[words[i]] && !seen[words[i]]) {
      seen[words[i]] = 1;
      substantive.push(words[i]);
    }
  }
  if (!substantive.length) {
    throw new Error('query rejected [anomaly:under-specified]: no substantive search terms');
  }
  if (substantive.length === 1 && alnumLen < (hasSite ? 3 : 7)) {
    throw new Error('query rejected [anomaly:under-specified]: single-word query must be >=7 chars or include context/site:');
  }
  return q;
}

async function standaloneScout(args) {
  var query = validateScoutQuery(args.query);
  var limit = Math.max(1, Math.min(Number(args.max_results) || 10, 20));
  var engineMap = {
    anysearch: function () { return searchAnySearch(query, limit); },
    wikipedia: function () { return searchWikipedia(query, limit, args.lang); },
    github: function () { return searchGithub(query, limit); },
    npm: function () { return searchNpm(query, limit); },
    'hacker-news': function () { return searchHn(query, limit); },
    openalex: function () { return searchOpenAlex(query, limit); },
    stackexchange: function () { return searchStackExchange(query, limit); }
  };
  var requested = Array.isArray(args.engines) && args.engines.length
    ? args.engines.filter(function (e) { return !!engineMap[e]; })
    : ['anysearch', 'wikipedia', 'hacker-news'];

  var settled = await Promise.all(requested.map(function (name) {
    return engineMap[name]().then(
      function (hits) { return { name: name, hits: hits }; },
      function (err) { return { name: name, hits: [], error: String(err.message || err) }; }
    );
  }));
  var lists = settled.map(function (s) { return s.hits; });
  var results = rrfMerge(lists, limit);
  var errors = {};
  for (var i = 0; i < settled.length; i++) {
    if (settled[i].error) errors[settled[i].name] = settled[i].error;
  }
  if (args.format === 'auto') {
    return { ok: true, mode: 'standalone', query: query, results: results, engine_errors: errors };
  }
  var lines = ['# Search (standalone): ' + query, ''];
  if (!results.length) lines.push('No results returned. Configure local se-bridge for DuckDuckGo/Bing.');
  for (var k = 0; k < results.length; k++) {
    var r = results[k];
    lines.push((k + 1) + '. [' + r.title + '](' + r.url + ') (' + r.engine + ')');
    if (r.snippet) lines.push('   ' + r.snippet);
  }
  return { ok: true, text: lines.join('\n') };
}

function htmlToText(html) {
  if (typeof DOMParser !== 'undefined') {
    var doc = new DOMParser().parseFromString(html, 'text/html');
    var junk = doc.querySelectorAll('script, style, noscript, nav, footer');
    for (var i = 0; i < junk.length; i++) junk[i].remove();
    var title = (doc.title || '').trim();
    var bodyText = ((doc.body && doc.body.innerText) || '').replace(/\n{3,}/g, '\n\n').trim();
    return { title: title, text: bodyText };
  }
  return { title: '', text: String(html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() };
}

async function standaloneRead(args) {
  var urls = Array.isArray(args.urls) && args.urls.length ? args.urls.slice(0, 12) : (args.url ? [args.url] : []);
  if (!urls.length) return { ok: false, error: 'url or urls is required' };
  var maxChars = args.max_chars === 0 ? 0 : (Number(args.max_chars) || 8000);
  var offset = Math.max(0, Number(args.offset) || 0);
  var docs = [];
  for (var i = 0; i < urls.length; i++) {
    var u = String(urls[i] || '').trim();
    try {
      var resp = await fetch(u);
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      var raw = await resp.text();
      var parsed = htmlToText(raw);
      var slice = maxChars > 0 ? parsed.text.slice(offset, offset + maxChars) : parsed.text.slice(offset);
      docs.push({ url: u, title: parsed.title || u, text: slice, total_chars: parsed.text.length, untrusted: true });
    } catch (e) {
      docs.push({ url: u, error: String(e.message || e) + ' (tip: configure se-bridge for non-CORS/PDF/YouTube)' });
    }
  }
  if (args.format === 'auto') return { ok: true, mode: 'standalone', documents: docs };
  return {
    ok: true,
    text: docs.map(function (d) {
      return d.error ? ('## ' + d.url + '\nError: ' + d.error) : ('## ' + d.title + '\nURL: ' + d.url + '\n\n' + d.text);
    }).join('\n\n---\n\n')
  };
}

window.cuplivoTool = async function (name, args) {
  args = args || {};
  if (name === 'configure_bridge') {
    var url = (typeof args.url === 'string' && args.url ? args.url : DEFAULT_BRIDGE_URL).replace(/\/+$/, '');
    var token = typeof args.token === 'string' ? args.token.trim() : '';
    if (!token) return { ok: false, error: 'token is required' };
    var resp = await fetch(url + '/health', { headers: { Authorization: 'Bearer ' + token } });
    if (!resp.ok) return { ok: false, error: 'bridge /health returned HTTP ' + resp.status };
    var health = await resp.json();
    await cuplivo.store('set', BRIDGE_STORE_KEY, { url: url, token: token });
    return { ok: true, url: url, capabilities: health.capabilities || [] };
  }

  if (name !== 'scout' && name !== 'read') {
    return { ok: false, error: 'unknown tool: ' + name };
  }

  var cfg = await loadBridgeConfig();
  if (cfg) {
    try {
      var bridgeText = await callBridgeMcp(cfg, name, args);
      return { ok: true, mode: 'se-bridge', text: bridgeText };
    } catch (e) {
      if (/\[anomaly:|invalid argument:/i.test(String(e && e.message))) {
        return { ok: false, error: String(e.message) };
      }
      // Fall back to standalone public APIs if bridge is offline
    }
  }
  try {
    return name === 'scout' ? await standaloneScout(args) : await standaloneRead(args);
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
};
