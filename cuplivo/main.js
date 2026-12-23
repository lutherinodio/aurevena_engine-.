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

async function standaloneScout(args) {
  var query = String(args.query || '').trim();
  if (query.length < 2) return { ok: false, error: 'query must be at least 2 characters' };
  var limit = Math.max(1, Math.min(Number(args.max_results) || 10, 20));
  var engineMap = {
    wikipedia: function () { return searchWikipedia(query, limit, args.lang); },
    github: function () { return searchGithub(query, limit); },
    npm: function () { return searchNpm(query, limit); },
    'hacker-news': function () { return searchHn(query, limit); },
    openalex: function () { return searchOpenAlex(query, limit); },
    stackexchange: function () { return searchStackExchange(query, limit); }
  };
  var requested = Array.isArray(args.engines) && args.engines.length
    ? args.engines.filter(function (e) { return !!engineMap[e]; })
    : ['wikipedia', 'hacker-news', 'openalex'];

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
      // Fall back to standalone public APIs if bridge is offline
    }
  }
  return name === 'scout' ? standaloneScout(args) : standaloneRead(args);
};
