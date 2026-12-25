import {
  FETCH_TIMEOUT_MS, assertPublicUrl, bridgeRequest, fetchJsonChecked, fetchWithTimeout, hostOf, httpText, httpTextWithTlsFallback, isHttpUrl, readCappedResponseBody, resolveGoogleNewsArticleUrl, sleep
} from './net.js';
import {
  WIKI_LANGS, applyCap, cleanText, collapseWhitespace, detectLang, extractHtmlLang,
  extractLinks, extractMainContentHtml, extractMetadata, htmlToMarkdown, htmlToText, outlineOf,
  parseDateLike, parseRssItems, parseSitemapXml, stripLeadingIconBlocks
} from './html.js';
import { filterByQuery, leadBlock, scanPromptInjection } from './query-guard.js';

const WIKIMEDIA_HOST_RE = /(^|\.)(wikipedia|wiktionary|wikiquote|wikibooks|wikinews|wikiversity|wikivoyage|wikimedia)\.org$|^www\.mediawiki\.org$/i;
export function mediawikiApiTarget(parsed) {
  const host = parsed.hostname.toLowerCase();
  let apiPath = '';
  let hostLang = '';
  let allowLangPrefix = false;
  if (/(^|\.)(fandom\.com|wiki\.gg)$/.test(host)) {
    apiPath = '/api.php';
    allowLangPrefix = true;
  } else if (/(^|\.)miraheze\.org$/i.test(host)) {
    // Miraheze farm: MediaWiki with /w/api.php, same as Wikimedia
    apiPath = '/w/api.php';
  } else if (WIKIMEDIA_HOST_RE.test(host)) {
    apiPath = '/w/api.php';
    const sub = host.split('.')[0];
    if (WIKI_LANGS.has(sub)) hostLang = sub;
  } else {
    return null;
  }
  let title = '';
  const pathRe = allowLangPrefix
    ? /^\/(?:([a-z]{2,3}(?:-[a-z0-9]{2,4})?)\/)?wiki\/(.+?)\/?$/i
    : /^\/wiki\/(.+?)\/?$/;
  const m = parsed.pathname.match(pathRe);
  if (m) {
    const langPrefix = allowLangPrefix && m[1] ? m[1].toLowerCase() : '';
    const rawSlug = allowLangPrefix ? m[2] : m[1];
    if (langPrefix) {
      apiPath = '/' + langPrefix + apiPath;
      if (!hostLang) hostLang = langPrefix.split('-')[0];
    }
    try { title = decodeURIComponent(rawSlug).replace(/_/g, ' '); } catch (e) { title = rawSlug.replace(/_/g, ' '); }
  } else if (/^\/(?:[a-z]{2,3}(?:-[a-z0-9]{2,4})?\/)?w\/index\.php$/i.test(parsed.pathname)) {
    // /w/index.php?title=X (&oldid=) is a common link form that previously
    // skipped the API path entirely; the parse API with redirects=1 serves
    // the current revision for oldid links — imperfect for pinned revisions,
    // still better than falling through to raw HTML scraping
    try {
      const t = new URL('https://' + parsed.hostname + parsed.pathname + parsed.search).searchParams.get('title');
      if (t) title = t.replace(/_/g, ' ');
    } catch (e) { title = ''; }
  }
  if (!title || /^Special:/i.test(title)) return null;
  return { host: parsed.hostname, apiBase: 'https://' + parsed.hostname + apiPath, title: title, lang: hostLang };
}

const MAX_EXTRACTED_LINKS = 200;

function mediawikiParseUrl(apiBase, title) {
  return apiBase + '?action=parse&page=' + encodeURIComponent(title)
    + '&prop=text&formatversion=2&format=json&redirects=1';
}

async function mediawikiPlainText(apiBase, title) {
  const extractsUrl = apiBase + '?action=query&prop=extracts&explaintext=1'
    + '&redirects=1&format=json&utf8=1&titles=' + encodeURIComponent(title);
  const { body } = await httpTextWithTlsFallback(extractsUrl);
  const data = JSON.parse(body);
  const pages = data && data.query && data.query.pages ? data.query.pages : null;
  if (pages) {
    const first = Object.values(pages)[0];
    const extract = first && typeof first.extract === 'string' ? first.extract.trim() : '';
    if (extract) {
      return { title: typeof first.title === 'string' ? first.title : '', text: extract };
    }
  }
  const parsed = JSON.parse((await httpTextWithTlsFallback(mediawikiParseUrl(apiBase, title))).body);
  const html = parsed && parsed.parse && typeof parsed.parse.text === 'string' ? parsed.parse.text : '';
  if (!html) return null;
  const text = htmlToText(html);
  if (!text) return null;
  return { title: parsed.parse && typeof parsed.parse.title === 'string' ? parsed.parse.title : '', text: text };
}

async function mediawikiMarkdown(apiBase, title, baseUrl) {
  const parsed = JSON.parse((await httpTextWithTlsFallback(mediawikiParseUrl(apiBase, title))).body);
  const html = parsed && parsed.parse && typeof parsed.parse.text === 'string' ? parsed.parse.text : '';
  if (!html) return null;
  const md = stripLeadingIconBlocks(htmlToMarkdown(html, baseUrl));
  if (!md) return null;
  return {
    title: parsed.parse && typeof parsed.parse.title === 'string' ? parsed.parse.title : '',
    text: md,
    links: extractLinks(html, baseUrl, MAX_EXTRACTED_LINKS)
  };
}

// Self-contained page-injected extractor for chrome.scripting.executeScript.
// Captures clean text, sanitized main HTML (for markdown mode), JSON-LD + meta, and links.
export function tabExtractPage() {
  const title = String(document.title || '');
  const lang = String((document.documentElement && document.documentElement.lang) || '').split(/[-_]/)[0].toLowerCase();
  const mainEl = document.querySelector('main, article, [role="main"]');
  const mainText = mainEl ? String(mainEl.innerText || '').trim() : '';
  const bodyText = String(document.body ? document.body.innerText : '').trim();
  const useMain = mainEl && mainText.length >= 250 && (bodyText.length < 1000 || mainText.length >= bodyText.length * 0.2);
  const text = useMain ? mainText : bodyText;
  const rootEl = useMain ? mainEl : document.body;
  let cleanHtml = '';
  if (rootEl) {
    try {
      const clone = rootEl.cloneNode(true);
      for (const el of clone.querySelectorAll('script, style, noscript, template, iframe, nav, footer, aside, [aria-hidden="true"]')) {
        el.remove();
      }
      const rawHtml = String(clone.innerHTML || '');
      if (rawHtml.length <= 1500000) cleanHtml = rawHtml;
    } catch (e) { /* keep empty */ }
  }
  const linkRoot = useMain ? mainEl : document;
  const links = [];
  const seen = new Set();
  const curBase = location.href.split('#')[0];
  const pushLinks = (root) => {
    for (const a of root.querySelectorAll('a[href]')) {
      if (links.length >= 200) break;
      const href = a.href || '';
      if (!/^https?:/i.test(href) || seen.has(href) || href.split('#')[0] === curBase) continue;
      const label = (a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      if (!label) continue;
      seen.add(href);
      links.push({ title: label, url: href });
    }
  };
  pushLinks(linkRoot);
  if (links.length < 5 && useMain) pushLinks(document);
  const metaPick = (sel) => {
    const el = document.querySelector(sel);
    return el ? String(el.getAttribute('content') || el.getAttribute('href') || '').trim() : '';
  };
  const metadata = {};
  const ogTitle = metaPick('meta[property="og:title"]') || metaPick('meta[name="twitter:title"]');
  const desc = metaPick('meta[property="og:description"]') || metaPick('meta[name="description"]');
  const siteName = metaPick('meta[property="og:site_name"]');
  const pubTime = metaPick('meta[property="article:published_time"]') || metaPick('meta[name="date"]');
  const canonical = metaPick('link[rel="canonical"]');
  if (ogTitle) metadata.title = ogTitle;
  if (desc) metadata.description = desc;
  if (siteName) metadata.site_name = siteName;
  if (pubTime) metadata.published_time = pubTime;
  if (canonical && /^https?:/i.test(canonical)) metadata.canonical = canonical;
  for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const parsed = JSON.parse(String(s.textContent || '').trim());
      const items = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed['@graph']) ? parsed['@graph'] : [parsed]);
      for (const obj of items) {
        if (!obj || typeof obj !== 'object') continue;
        if (!metadata.title && typeof (obj.headline || obj.name) === 'string') metadata.title = (obj.headline || obj.name).trim();
        if (!metadata.description && typeof obj.description === 'string') metadata.description = obj.description.trim();
        if (!metadata.published_time && typeof obj.datePublished === 'string') metadata.published_time = obj.datePublished.trim();
        if (!metadata.author && obj.author) {
          const a = Array.isArray(obj.author) ? obj.author[0] : obj.author;
          if (typeof a === 'string') metadata.author = a.trim();
          else if (a && typeof a.name === 'string') metadata.author = a.name.trim();
        }
      }
    } catch (e) { /* ignore invalid JSON-LD */ }
  }
  return {
    finalUrl: String(location.href || ''),
    lang: /^[a-z]{2,3}$/.test(lang) ? lang : '',
    title: title,
    text: text,
    html: cleanHtml,
    links: links,
    metadata: Object.keys(metadata).length > 0 ? metadata : null
  };
}

export const GOOGLE_REDIRECT_NOTICE_RE = /^Redirect Notice\b|The (?:previous )?page you were on is trying to send you to|invalid web address/i;

const GOOGLE_INFRA_HOST_RE = /(?:^|\.)(?:google\.com|gstatic\.com|googleusercontent\.com|googleapis\.com)$/i;

export function extractGoogleRedirectTarget(urlStr, links) {
  let isGoogleRedirectPage = false;
  let isGoogleNewsUrl = false;
  try {
    const u = new URL(urlStr);
    isGoogleRedirectPage = /(?:^|\.)google\.com$/i.test(u.hostname) && u.pathname === '/url';
    isGoogleNewsUrl = u.hostname.toLowerCase() === 'news.google.com';
    if (isGoogleRedirectPage) {
      const target = u.searchParams.get('q') || u.searchParams.get('url') || '';
      if (/^https?:\/\//i.test(target) && !GOOGLE_INFRA_HOST_RE.test(hostOf(target))) {
        return target;
      }
    }
  } catch (e) { /* ignore */ }
  if ((isGoogleRedirectPage || isGoogleNewsUrl) && Array.isArray(links)) {
    for (const l of links) {
      if (l && typeof l.url === 'string' && /^https?:\/\//i.test(l.url) && !GOOGLE_INFRA_HOST_RE.test(hostOf(l.url))) {
        return l.url;
      }
    }
  }
  return '';
}

export async function renderPageInTab(url, options) {
  if (typeof chrome.tabs === 'undefined' || typeof chrome.scripting === 'undefined') {
    throw new Error('tabs/scripting APIs unavailable');
  }
  assertPublicUrl(url);
  const waitRedirectHost = options && options.waitRedirectHost ? String(options.waitRedirectHost).toLowerCase() : '';
  const pollMs = 350;
  const maxPolls = Math.max(4, Math.ceil(((options && options.maxWaitMs) || 20000) / pollMs));
  const tab = await chrome.tabs.create({ url: url, active: false });
  try {
    let info = null;
    let leftRedirectAt = -1;
    for (let i = 0; i < maxPolls; i++) {
      await sleep(pollMs);
      try { info = await chrome.tabs.get(tab.id); } catch (e) { info = null; break; }
      if (!info) break;
      if (info.url && /^https?:/i.test(info.url)) assertPublicUrl(info.url);
      const curHost = hostOf(info.url || '');
      const stillGoogle = waitRedirectHost === 'news.google.com' && /(?:^|\.)google\.com$/i.test(curHost);
      const hasRedirectTarget = !!extractGoogleRedirectTarget(info.url || '', null);
      if (waitRedirectHost && (hasRedirectTarget || (curHost && curHost !== waitRedirectHost && !stillGoogle))) {
        if (leftRedirectAt < 0) leftRedirectAt = i;
        // Stop waiting on slow third-party publisher trackers once redirected URL is settled.
        if (info.status === 'complete' || (i - leftRedirectAt) >= 10) break;
      } else if (!waitRedirectHost && info.status === 'complete') {
        break;
      }
    }
    await sleep(350);
    let payload = null;
    let lastExecErr = null;
    const maxExtractTries = waitRedirectHost ? 2 : 4;
    for (let attempt = 0; attempt < maxExtractTries; attempt++) {
      if (attempt > 0) {
        for (let p = 0; p < 12; p++) {
          await sleep(500);
          try { info = await chrome.tabs.get(tab.id); } catch (e) { break; }
          if (info && info.status === 'complete') break;
        }
      }
      try { info = await chrome.tabs.get(tab.id); } catch (e) { /* keep last info */ }
      if (!info) throw new Error('tab vanished before load');
      if (info.url && /^https?:/i.test(info.url)) assertPublicUrl(info.url);
      try {
        const inj = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: tabExtractPage,
          args: []
        });
        payload = inj && inj[0] && inj[0].result ? inj[0].result : null;
        lastExecErr = null;
      } catch (e) {
        lastExecErr = e;
        payload = null;
      }
      const txt = payload && payload.text ? payload.text.trim() : '';
      const stillChallenge = txt.length < 80 || /just a moment|verify you are human|checking your browser/i.test(txt);
      if (waitRedirectHost) {
        const pHost = hostOf((payload && payload.finalUrl) || info.url || '');
        const stillGoogle = waitRedirectHost === 'news.google.com' && /(?:^|\.)google\.com$/i.test(pHost) && !extractGoogleRedirectTarget((payload && payload.finalUrl) || info.url || '', payload && payload.links);
        if (payload && pHost && pHost !== waitRedirectHost && !stillGoogle) break;
      } else if (payload && !stillChallenge) {
        break;
      }
    }
    if (lastExecErr && !payload) throw lastExecErr;
    if (!payload || (!waitRedirectHost && (!payload.text || payload.text.trim().length < 80))) {
      throw new Error('rendered page still unreadable (login wall or empty)');
    }
    if (payload.finalUrl && /^https?:/i.test(payload.finalUrl)) assertPublicUrl(payload.finalUrl);
    return payload;
  } finally {
    chrome.tabs.remove(tab.id).catch(() => {});
  }
}

export function looksUnreadable(text, body) {
  const trimmed = String(text || '').trim();
  if (/just a moment|verify you are human|checking your browser|enable javascript/i.test(trimmed)) return true;
  // Login-wall boilerplate shells (YouTube/IG/FB/TikTok): chrome links with no
  // content — serving them as "text" is garbage-out.
  if (/^(?:terms\s+privacy|log\s*in\s+to\s+see|see\s+posts,?\s+photos|press\s+copyright)/i.test(trimmed)) return true;
  if (/terms\s+privacy[^|]{0,80}press\s+copyright/i.test(trimmed) && trimmed.length < 400) return true;
  if (GOOGLE_REDIRECT_NOTICE_RE.test(trimmed)) return true;
  if (trimmed.length === 0) return true;
  if (trimmed.length < 100 && /<script\b|http-equiv=["']refresh/i.test(body)) return true;
  if (trimmed.length < 400 && body.length > 3000) return true;
  if (body.length > 8000 && trimmed.length < body.length / 40) return true;
  return false;
}

function finalTitleFallback(parsed) {
  const seg = parsed.pathname.split('/').filter(Boolean).pop() || parsed.hostname;
  try { return decodeURIComponent(seg).replace(/[-_]+/g, ' ').trim(); } catch (e) { return seg; }
}

const GH_RESERVED_OWNERS = new Set(['topics', 'explore', 'orgs', 'settings', 'search', 'sponsors', 'trending', 'features', 'marketplace', 'pricing', 'login', 'signup', 'about', 'notifications', 'stars', 'issues', 'pulls']);

function githubRawTarget(parsed) {
  if (parsed.hostname.toLowerCase() !== 'github.com') return null;
  const m = parsed.pathname.match(/^\/([^/]+)\/([^/]+)\/blob\/(.+)$/);
  if (!m) return null;
  return {
    rawUrl: 'https://raw.githubusercontent.com/' + m[1] + '/' + m[2] + '/' + m[3],
    title: m[1] + '/' + m[2] + ': ' + decodeURIComponent(m[3].split('/').pop() || m[3]),
    isMarkdown: /\.(md|markdown|mdx)$/i.test(m[3])
  };
}

function githubStructuredTarget(parsed) {
  if (parsed.hostname.toLowerCase() !== 'github.com') return null;
  const parts = parsed.pathname.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  const owner = parts[0];
  const repo = parts[1].replace(/\.git$/i, '');
  if (!owner || !repo || GH_RESERVED_OWNERS.has(owner.toLowerCase())) return null;
  if (parts.length === 2) {
    return { kind: 'repo', owner, repo, canonical: 'https://github.com/' + owner + '/' + repo };
  }
  if (parts.length >= 4 && (parts[2] === 'issues' || parts[2] === 'pull') && /^\d+$/.test(parts[3])) {
    return { kind: parts[2] === 'pull' ? 'pr' : 'issue', owner, repo, number: parts[3], canonical: 'https://github.com/' + owner + '/' + repo + '/' + parts[2] + '/' + parts[3] };
  }
  return null;
}

async function fetchGithubStructuredDoc(target) {
  const ghHeaders = { accept: 'application/vnd.github+json' };
  const apiBase = 'https://api.github.com/repos/' + encodeURIComponent(target.owner) + '/' + encodeURIComponent(target.repo);
  if (target.kind === 'repo') {
    const repo = await fetchJsonChecked(apiBase, { headers: ghHeaders }, 'github-repo', 10000);
    if (!repo || !repo.full_name) return null;
    let readme = '';
    try {
      const rmResp = await fetchWithTimeout(apiBase + '/readme', { headers: { accept: 'application/vnd.github.raw+json' } }, 8000);
      if (rmResp && rmResp.ok) readme = (await readCappedResponseBody(rmResp, apiBase + '/readme')).trim();
    } catch (e) { /* README optional */ }
    const topics = Array.isArray(repo.topics) && repo.topics.length ? repo.topics.join(', ') : '';
    const lines = [
      '# ' + repo.full_name,
      repo.description ? '\n' + repo.description : '',
      '',
      '- **Stars**: ' + (repo.stargazers_count || 0) + ' · **Forks**: ' + (repo.forks_count || 0) + ' · **Open Issues**: ' + (repo.open_issues_count || 0),
      '- **Language**: ' + (repo.language || 'n/a') + ' · **License**: ' + (repo.license && repo.license.spdx_id ? repo.license.spdx_id : 'n/a') + ' · **Branch**: `' + (repo.default_branch || 'main') + '`'
    ];
    if (topics) lines.push('- **Topics**: ' + topics);
    if (repo.homepage && isHttpUrl(repo.homepage)) lines.push('- **Homepage**: ' + repo.homepage);
    if (repo.pushed_at) lines.push('- **Updated**: ' + String(repo.pushed_at).slice(0, 10));
    if (readme) lines.push('', '---', '', readme);
    const links = [];
    if (repo.homepage && isHttpUrl(repo.homepage)) links.push({ title: 'Homepage', url: repo.homepage });
    const fullText = lines.filter(l => l !== undefined).join('\n').replace(/\n{3,}/g, '\n\n').trim();
    return {
      url: target.canonical,
      title: repo.full_name + (repo.description ? ' — ' + repo.description.slice(0, 80) : ''),
      status: 200,
      content_type: 'text/markdown',
      source: 'github-api',
      format: 'markdown',
      language: detectLang(fullText, 'en'),
      metadata: { stars: repo.stargazers_count, language: repo.language || '', license: repo.license ? repo.license.spdx_id : '', canonical: target.canonical },
      links: links,
      fullText: fullText
    };
  }
  const issueUrl = apiBase + '/issues/' + target.number;
  const issue = await fetchJsonChecked(issueUrl, { headers: ghHeaders }, 'github-issue', 10000);
  if (!issue || !issue.title) return null;
  let comments = [];
  if (issue.comments > 0) {
    try {
      const rawC = await fetchJsonChecked(issueUrl + '/comments?per_page=12', { headers: ghHeaders }, 'github-comments', 8000);
      if (Array.isArray(rawC)) comments = rawC;
    } catch (e) { /* comments optional */ }
  }
  const labels = Array.isArray(issue.labels) ? issue.labels.map(l => l && l.name).filter(Boolean).join(', ') : '';
  const kindLabel = target.kind === 'pr' ? 'Pull Request' : 'Issue';
  const lines = [
    '# ' + target.owner + '/' + target.repo + ' #' + target.number + ': ' + issue.title,
    '',
    '- **Type**: ' + kindLabel + ' · **State**: `' + (issue.state || 'unknown') + '` · **Author**: `@' + ((issue.user && issue.user.login) || 'unknown') + '`',
    '- **Created**: ' + String(issue.created_at || '').slice(0, 10) + (issue.updated_at ? ' · **Updated**: ' + String(issue.updated_at).slice(0, 10) : '')
  ];
  if (labels) lines.push('- **Labels**: ' + labels);
  if (issue.body) lines.push('', String(issue.body).trim());
  if (comments.length > 0) {
    lines.push('', '## Comments (' + comments.length + ')');
    for (const c of comments) {
      if (!c || !c.body) continue;
      lines.push('', '### @' + ((c.user && c.user.login) || 'user') + ' (' + String(c.created_at || '').slice(0, 10) + ')', '', String(c.body).trim());
    }
  }
  const fullText = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return {
    url: target.canonical,
    title: '#' + target.number + ' ' + issue.title + ' · ' + target.owner + '/' + target.repo,
    status: 200,
    content_type: 'text/markdown',
    source: 'github-api',
    format: 'markdown',
    language: detectLang(fullText, 'en'),
    metadata: { state: issue.state, author: (issue.user && issue.user.login) || '', published_time: issue.created_at || '', canonical: target.canonical },
    links: [],
    fullText: fullText
  };
}

function npmPackageTarget(parsed) {
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (host !== 'npmjs.com') return null;
  const m = parsed.pathname.match(/^\/package\/(@[^/]+\/[^/]+|[^/]+)(?:\/|$)/i);
  if (!m) return null;
  const pkg = decodeURIComponent(m[1]);
  return { pkg, canonical: 'https://www.npmjs.com/package/' + pkg };
}

async function fetchNpmPackageDoc(target) {
  const encoded = target.pkg.startsWith('@')
    ? ('@' + target.pkg.slice(1).split('/').map(encodeURIComponent).join('%2F'))
    : encodeURIComponent(target.pkg);
  const data = await fetchJsonChecked('https://registry.npmjs.org/' + encoded, { headers: { accept: 'application/json' } }, 'npm-registry', 10000);
  if (!data || !data.name) return null;
  const latestVer = data['dist-tags'] && data['dist-tags'].latest ? data['dist-tags'].latest : '';
  const verInfo = (latestVer && data.versions && data.versions[latestVer]) || {};
  const depsCount = verInfo.dependencies ? Object.keys(verInfo.dependencies).length : 0;
  const repoRaw = (verInfo.repository && verInfo.repository.url) || (data.repository && data.repository.url) || '';
  const repoUrl = String(repoRaw).replace(/^git\+/, '').replace(/\.git$/i, '');
  const keywords = Array.isArray(data.keywords) && data.keywords.length ? data.keywords.slice(0, 10).join(', ') : '';
  const lines = [
    '# ' + data.name + (latestVer ? '@' + latestVer : ''),
    data.description ? '\n' + data.description : '',
    '',
    '- **License**: ' + (verInfo.license || data.license || 'n/a') + ' · **Dependencies**: ' + depsCount
  ];
  if (data.time && data.time[latestVer]) lines.push('- **Published**: ' + String(data.time[latestVer]).slice(0, 10));
  if (isHttpUrl(data.homepage)) lines.push('- **Homepage**: ' + data.homepage);
  if (isHttpUrl(repoUrl)) lines.push('- **Repository**: ' + repoUrl);
  if (keywords) lines.push('- **Keywords**: ' + keywords);
  if (typeof data.readme === 'string' && data.readme.trim() && data.readme.trim() !== 'ERROR: No README data found!') {
    lines.push('', '---', '', data.readme.trim());
  }
  const links = [];
  if (isHttpUrl(data.homepage)) links.push({ title: 'Homepage', url: data.homepage });
  if (isHttpUrl(repoUrl)) links.push({ title: 'Repository', url: repoUrl });
  const fullText = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return {
    url: target.canonical,
    title: data.name + (latestVer ? '@' + latestVer : '') + ' · npm',
    status: 200,
    content_type: 'text/markdown',
    source: 'npm-registry',
    format: 'markdown',
    language: detectLang(fullText, 'en'),
    metadata: { version: latestVer, license: String(verInfo.license || data.license || ''), canonical: target.canonical },
    links: links,
    fullText: fullText
  };
}

function pypiPackageTarget(parsed) {
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (host !== 'pypi.org') return null;
  const m = parsed.pathname.match(/^\/project\/([^/]+)(?:\/|$)/i);
  if (!m) return null;
  const pkg = decodeURIComponent(m[1]);
  return { pkg, canonical: 'https://pypi.org/project/' + encodeURIComponent(pkg) + '/' };
}

async function fetchPypiPackageDoc(target) {
  const data = await fetchJsonChecked('https://pypi.org/pypi/' + encodeURIComponent(target.pkg) + '/json', { headers: { accept: 'application/json' } }, 'pypi', 10000);
  const info = data && data.info;
  if (!info || !info.name) return null;
  const lines = [
    '# ' + info.name + (info.version ? ' ' + info.version : ''),
    info.summary ? '\n' + info.summary : '',
    '',
    '- **License**: ' + (info.license || 'n/a') + (info.requires_python ? ' · **Requires Python**: `' + info.requires_python + '`' : '')
  ];
  if (info.author) lines.push('- **Author**: ' + info.author);
  const links = [];
  const urls = info.project_urls && typeof info.project_urls === 'object' ? info.project_urls : {};
  for (const [label, href] of Object.entries(urls)) {
    if (isHttpUrl(href)) {
      lines.push('- **' + label + '**: ' + href);
      if (links.length < 20) links.push({ title: label, url: href });
    }
  }
  if (info.description && info.description.trim()) lines.push('', '---', '', info.description.trim());
  const fullText = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return {
    url: target.canonical,
    title: info.name + (info.version ? ' ' + info.version : '') + ' · PyPI',
    status: 200,
    content_type: 'text/markdown',
    source: 'pypi-json',
    format: 'markdown',
    language: detectLang(fullText, 'en'),
    metadata: { version: info.version || '', author: info.author || '', canonical: target.canonical },
    links: links,
    fullText: fullText
  };
}

function arxivAbsTarget(parsed) {
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (host !== 'arxiv.org') return null;
  const m = parsed.pathname.match(/^\/abs\/([a-z-]+\/\d{7}|\d{4}\.\d{4,5}(?:v\d+)?)\/?$/i);
  if (!m) return null;
  return { id: m[1], canonical: 'https://arxiv.org/abs/' + m[1], pdfUrl: 'https://arxiv.org/pdf/' + m[1] };
}

async function fetchArxivAbsDoc(target) {
  const { body, resp } = await httpTextWithTlsFallback(target.canonical, { timeoutMs: 12000 });
  if (!body || !/<meta[^>]+citation_title/i.test(body)) return null;
  const metaAll = (name) => {
    const out = [];
    const re = new RegExp('<meta\\b[^>]*\\bname=["\']' + name + '["\'][^>]*\\bcontent=(?:"([^"]*)"|\'([^\']*)\')', 'gi');
    let mm;
    while ((mm = re.exec(body)) !== null) {
      const val = cleanText(mm[1] !== undefined ? mm[1] : mm[2]);
      if (val) out.push(val);
    }
    return out;
  };
  const title = metaAll('citation_title')[0] || ('arXiv:' + target.id);
  const authors = metaAll('citation_author');
  const dateStr = metaAll('citation_date')[0] || '';
  const pdfUrl = metaAll('citation_pdf_url')[0] || target.pdfUrl;
  const subjM = body.match(/<td\b[^>]*class="[^"]*subjects[^"]*"[^>]*>([\s\S]*?)<\/td>/i);
  const subjects = subjM ? cleanText(subjM[1]) : '';
  const absM = body.match(/<blockquote\b[^>]*class="[^"]*abstract[^"]*"[^>]*>([\s\S]*?)<\/blockquote>/i);
  const abstract = absM ? cleanText(absM[1]).replace(/^Abstract:\s*/i, '') : '';
  if (!abstract && authors.length === 0) return null;
  const lines = [
    '# ' + title,
    '',
    '- **arXiv ID**: `' + target.id + '`' + (dateStr ? ' · **Date**: ' + dateStr : ''),
    authors.length ? '- **Authors**: ' + authors.slice(0, 20).join(', ') + (authors.length > 20 ? ' et al.' : '') : '',
    subjects ? '- **Subjects**: ' + subjects : '',
    '- **PDF**: ' + pdfUrl,
    '',
    '## Abstract',
    abstract || 'No abstract extracted.'
  ].filter(l => l !== '');
  return {
    url: (resp && resp.url) || target.canonical,
    title: title,
    status: (resp && resp.status) || 200,
    content_type: 'text/markdown',
    source: 'arxiv-abs',
    format: 'markdown',
    language: detectLang(abstract || title, 'en'),
    metadata: { title, author: authors.slice(0, 5).join(', '), published_time: dateStr, canonical: target.canonical },
    links: [{ title: 'PDF (' + target.id + ')', url: pdfUrl }],
    fullText: lines.join('\n')
  };
}

function feedXmlToMarkdown(xml, baseUrl) {
  const isAtom = /<feed\b/i.test(xml) && /<entry\b/i.test(xml);
  const feedTitleM = xml.match(/<(?:title)[^>]*>([\s\S]*?)<\/title>/i);
  const feedTitle = feedTitleM ? cleanText(feedTitleM[1]) : '';
  const lines = [];
  if (feedTitle) lines.push('# ' + feedTitle, '');
  const links = [];
  if (isAtom) {
    const re = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
    let m;
    while ((m = re.exec(xml)) !== null && links.length < 30) {
      const e = m[1];
      const title = cleanText((e.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '');
      const linkM = e.match(/<link\b[^>]*\bhref=(?:"([^"]*)"|'([^']*)')[^>]*>/i);
      const hrefRaw = linkM ? (linkM[1] !== undefined ? linkM[1] : linkM[2]) : '';
      let href = '';
      try { href = new URL(hrefRaw, baseUrl).href; } catch (err) { href = ''; }
      const dateRaw = cleanText((e.match(/<(?:updated|published)[^>]*>([\s\S]*?)<\/(?:updated|published)>/i) || [])[1] || '');
      const summary = cleanText((e.match(/<(?:summary|content)[^>]*>([\s\S]*?)<\/(?:summary|content)>/i) || [])[1] || '').slice(0, 400);
      if (!title) continue;
      const safeTitle = title.replace(/[\r\n]+/g, ' ').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
      lines.push('## ' + (isHttpUrl(href) ? '[' + safeTitle + '](' + href + ')' : title));
      if (dateRaw) lines.push('*' + (parseDateLike(dateRaw, Date.now()) || dateRaw) + '*');
      if (summary) lines.push('', summary);
      lines.push('');
      if (isHttpUrl(href)) links.push({ title: title.slice(0, 120), url: href });
    }
  } else {
    const items = parseRssItems(xml, 30);
    for (const it of items) {
      if (!it.title) continue;
      const href = isHttpUrl(it.link) ? it.link : '';
      const safeTitle = it.title.replace(/[\r\n]+/g, ' ').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
      lines.push('## ' + (href ? '[' + safeTitle + '](' + href + ')' : it.title));
      if (it.date) lines.push('*' + (parseDateLike(it.date, Date.now()) || it.date) + '*');
      if (it.desc) lines.push('', it.desc.slice(0, 400));
      lines.push('');
      if (href) links.push({ title: it.title.slice(0, 120), url: href });
    }
  }
  const md = lines.join('\n').trim();
  return md ? { title: feedTitle, text: md, links: links } : null;
}

function sitemapXmlToMarkdown(xml, baseUrl) {
  const parsed = parseSitemapXml(xml, 5000);
  const lines = [];
  const links = [];
  if (parsed.sitemaps.length > 0) {
    for (const loc of parsed.sitemaps) {
      let href = '';
      try { href = new URL(loc, baseUrl).href; } catch (e) { href = ''; }
      if (!isHttpUrl(href)) continue;
      lines.push(href);
      if (links.length < MAX_EXTRACTED_LINKS) links.push({ title: href.slice(0, 120), url: href });
    }
  } else {
    for (const u of parsed.urls) {
      let href = '';
      try { href = new URL(u.loc, baseUrl).href; } catch (e) { href = ''; }
      if (!isHttpUrl(href)) continue;
      lines.push(u.lastmod ? (href + ' ' + u.lastmod) : href);
      if (links.length < MAX_EXTRACTED_LINKS) links.push({ title: href.slice(0, 120), url: href });
    }
  }
  const text = lines.join('\n').trim();
  return text ? { text: text, links: links } : null;
}

function youtubeVideoTarget(parsed) {
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  let id = '';
  if (host === 'youtu.be') {
    const m = parsed.pathname.match(/^\/([A-Za-z0-9_-]{11})(?:\/|$)/);
    if (m) id = m[1];
  } else if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com' || host === 'youtube-nocookie.com') {
    if (parsed.pathname === '/watch') {
      const v = parsed.searchParams.get('v') || '';
      if (/^[A-Za-z0-9_-]{11}$/.test(v)) id = v;
    } else {
      const m = parsed.pathname.match(/^\/(?:shorts|live|embed)\/([A-Za-z0-9_-]{11})(?:\/|$)/);
      if (m) id = m[1];
    }
  }
  return id ? { id: id, canonical: 'https://www.youtube.com/watch?v=' + id } : null;
}

function extractAssignedJson(html, varName) {
  const idx = html.indexOf(varName);
  if (idx < 0) return null;
  const start = html.indexOf('{', idx + varName.length);
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  const maxEnd = Math.min(html.length, start + 2000000);
  for (let i = start; i < maxEnd; i++) {
    const ch = html[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(html.slice(start, i + 1)); } catch (e) { return null; }
      }
    }
  }
  return null;
}

function formatDurationSec(secRaw) {
  const sec = parseInt(secRaw, 10);
  if (!Number.isFinite(sec) || sec < 0) return '';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h > 0 ? h + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0') : m + ':' + String(s).padStart(2, '0');
}

function parseYouTubeWatchHtml(html, yt, status) {
  const player = extractAssignedJson(html, 'ytInitialPlayerResponse');
  if (!player || !player.videoDetails) return null;
  const vd = player.videoDetails;
  const mf = (player.microformat && player.microformat.playerMicroformatRenderer) || {};
  const tracks = (player.captions && player.captions.playerCaptionsTracklistRenderer && Array.isArray(player.captions.playerCaptionsTracklistRenderer.captionTracks))
    ? player.captions.playerCaptionsTracklistRenderer.captionTracks : [];
  const capLangs = [];
  for (const tr of tracks) {
    if (!tr || !tr.languageCode) continue;
    const tag = tr.languageCode + (tr.kind === 'asr' ? ' (auto)' : '');
    if (!capLangs.includes(tag)) capLangs.push(tag);
  }
  const title = collapseWhitespace(vd.title || '');
  const author = collapseWhitespace(vd.author || mf.ownerChannelName || '');
  const channelUrl = vd.channelId ? 'https://www.youtube.com/channel/' + vd.channelId : '';
  const duration = formatDurationSec(vd.lengthSeconds);
  const views = vd.viewCount ? Number(vd.viewCount).toLocaleString('en-US') : '';
  const pubDate = typeof mf.publishDate === 'string' ? mf.publishDate : '';
  const desc = String(vd.shortDescription || '').trim();
  const lines = [];
  if (title) lines.push('# ' + title, '');
  if (author) lines.push('- **Channel**: ' + (channelUrl ? '[' + author + '](' + channelUrl + ')' : author));
  if (duration) lines.push('- **Duration**: ' + duration);
  if (views) lines.push('- **Views**: ' + views);
  if (pubDate) lines.push('- **Published**: ' + pubDate);
  if (mf.category) lines.push('- **Category**: ' + mf.category);
  if (capLangs.length) lines.push('- **Captions**: ' + capLangs.join(', '));
  if (desc) lines.push('', '## Description', '', desc);
  lines.push('', '## Transcript', '', 'Timed transcripts run via `se-bridge` (`scripts/start-bridge.sh`, `yt-dlp`) when the native helper is running (in-worker YouTube `timedtext` is blocked by the `pot` gate).');
  const fullText = lines.join('\n').trim();
  const links = [];
  const seen = new Set();
  if (channelUrl) { seen.add(channelUrl); links.push({ title: author || 'Channel', url: channelUrl }); }
  const urlRe = /https?:\/\/[^\s<>"')]+/gi;
  let u;
  while ((u = urlRe.exec(desc)) !== null && links.length < 30) {
    const clean = u[0].replace(/[.,;:!?]+$/, '');
    if (isHttpUrl(clean) && !seen.has(clean)) {
      seen.add(clean);
      links.push({ title: hostOf(clean) || clean, url: clean });
    }
  }
  const metadata = {
    title: title,
    author: author,
    published_time: pubDate,
    duration_seconds: vd.lengthSeconds ? Number(vd.lengthSeconds) : undefined,
    views: vd.viewCount ? Number(vd.viewCount) : undefined,
    caption_languages: capLangs,
    canonical: yt.canonical
  };
  if (channelUrl) metadata.channel_url = channelUrl;
  for (const k of Object.keys(metadata)) {
    if (metadata[k] === undefined || metadata[k] === '') delete metadata[k];
  }
  return {
    url: yt.canonical,
    title: title || yt.id,
    status: status || 200,
    content_type: 'text/markdown',
    source: 'youtube-player',
    format: 'markdown',
    language: detectLang(title + ' ' + desc, extractHtmlLang(html)),
    metadata: metadata,
    links: links,
    fullText: fullText
  };
}

export function xStatusTarget(parsed) {
  const host = parsed.hostname.toLowerCase().replace(/^(?:www|mobile)\./, '');
  if (host !== 'x.com' && host !== 'twitter.com') return null;
  const m = parsed.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/status(?:es)?\/(\d{1,25})(?:\/|$)/i);
  if (!m) return null;
  return {
    handle: m[1],
    id: m[2],
    canonical: 'https://x.com/' + m[1] + '/status/' + m[2]
  };
}

function formatXStatusDoc(st, data, via) {
  const lines = [];
  if (via === 'fxtwitter') {
    const t = data.tweet;
    const author = t.author || {};
    const name = collapseWhitespace(author.name || st.handle);
    const screen = author.screen_name || st.handle;
    const authorUrl = 'https://x.com/' + screen;
    const title = name + ' (@' + screen + ') on X';
    lines.push('# ' + title, '');
    if (t.created_at) lines.push('- **Posted**: ' + t.created_at);
    const stats = [];
    if (typeof t.likes === 'number') stats.push(t.likes + ' likes');
    if (typeof t.retweets === 'number') stats.push(t.retweets + ' reposts');
    if (typeof t.replies === 'number') stats.push(t.replies + ' replies');
    if (typeof t.views === 'number') stats.push(t.views + ' views');
    if (stats.length) lines.push('- **Engagement**: ' + stats.join(', '));
    lines.push('', String(t.text || '').trim());
    if (t.quote && t.quote.text) {
      const qa = t.quote.author || {};
      lines.push('', '> **Quoted @' + (qa.screen_name || 'user') + '**: ' + String(t.quote.text).replace(/\n/g, '\n> '));
    }
    const links = [{ title: '@' + screen, url: authorUrl }];
    const mediaList = (t.media && Array.isArray(t.media.all)) ? t.media.all : [];
    for (const med of mediaList) {
      if (med && isHttpUrl(med.url)) {
        lines.push('', '![' + (med.type || 'media') + '](' + med.url + ')');
        links.push({ title: 'media:' + (med.type || 'file'), url: med.url });
      }
    }
    const fullText = lines.join('\n').trim();
    return {
      url: st.canonical,
      title: title,
      status: 200,
      content_type: 'text/markdown',
      source: 'x-post',
      format: 'markdown',
      language: detectLang(String(t.text || ''), t.lang || ''),
      metadata: {
        title: title,
        author: name + ' (@' + screen + ')',
        published_time: t.created_at || '',
        canonical: st.canonical
      },
      links: links,
      fullText: fullText
    };
  }
  const authorName = collapseWhitespace(data.author_name || st.handle);
  const authorUrl = isHttpUrl(data.author_url) ? data.author_url : 'https://x.com/' + st.handle;
  const title = authorName + ' (@' + st.handle + ') on X';
  const bodyText = htmlToText(data.html || '');
  const fullText = '# ' + title + '\n\n' + bodyText;
  return {
    url: st.canonical,
    title: title,
    status: 200,
    content_type: 'text/markdown',
    source: 'x-oembed',
    format: 'markdown',
    language: detectLang(bodyText),
    metadata: { title: title, author: authorName, canonical: st.canonical },
    links: [{ title: authorName, url: authorUrl }].concat(extractLinks(data.html || '', st.canonical, 199)),
    fullText: fullText
  };
}

export async function fetchXStatus(st) {
  try {
    const resp = await fetchWithTimeout('https://api.fxtwitter.com/' + encodeURIComponent(st.handle) + '/status/' + st.id, { headers: { accept: 'application/json' } }, 8000);
    if (resp.ok) {
      const data = JSON.parse(await resp.text());
      if (data && data.tweet && typeof data.tweet.text === 'string') {
        return formatXStatusDoc(st, data, 'fxtwitter');
      }
    }
  } catch (e) { /* fall back to official oEmbed */ }
  try {
    const oeUrl = 'https://publish.twitter.com/oembed?omit_script=true&url=' + encodeURIComponent(st.canonical);
    const resp = await fetchWithTimeout(oeUrl, { headers: { accept: 'application/json' } }, 8000);
    if (resp.ok) {
      const data = JSON.parse(await resp.text());
      if (data && typeof data.html === 'string') {
        return formatXStatusDoc(st, data, 'oembed');
      }
    }
  } catch (e) { /* fall through */ }
  return null;
}

export function detectBotGate(resp, body) {
  const rawHeaders = resp && resp.headers;
  const h = (name) => {
    if (!rawHeaders) return '';
    if (typeof rawHeaders.get === 'function') return rawHeaders.get(name) || '';
    const low = name.toLowerCase();
    for (const k of Object.keys(rawHeaders)) {
      if (k.toLowerCase() === low) return rawHeaders[k] || '';
    }
    return '';
  };
  const status = resp && Number.isFinite(resp.status) ? resp.status : 0;
  if (/challenge/i.test(h('cf-mitigated')) || /\/cdn-cgi\/challenge-platform/i.test(body)) {
    return 'Cloudflare Turnstile/JS challenge';
  }
  if (/challenges\.cloudflare\.com\/turnstile/i.test(body)) {
    const isInterstitial = status !== 200
      || /<title[^>]*>\s*(?:Just a moment|Attention Required|Verify you are human)/i.test(body)
      || /Enable JavaScript and cookies to continue|Checking if the site connection is secure/i.test(body)
      || body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().length < 1500;
    if (isInterstitial) return 'Cloudflare Turnstile/JS challenge';
  }
  if (h('x-datadome') || /geo\.captcha-delivery\.com|datadome\.co/i.test(body)) {
    return 'DataDome anti-bot gate';
  }
  if (/_pxCaptcha|perimeterx\.net|px-captcha/i.test(body)) {
    return 'PerimeterX anti-bot gate';
  }
  if (/hcaptcha\.com\/1\/api\.js|google\.com\/recaptcha\/(?:api\.js|challengepage)|arkoselabs\.com|Checking your browser before accessing/i.test(body)) {
    return 'CAPTCHA challenge';
  }
  if (/captcha/i.test(h('x-amzn-waf-action'))) {
    return 'AWS WAF CAPTCHA';
  }
  if (/You['’]?ve been blocked by network security/i.test(body)) {
    return 'Reddit network security gate';
  }
  return '';
}

export function europePmcArticleTarget(parsed) {
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (host === 'europepmc.org') {
    const m = parsed.pathname.match(/^\/(?:article|abstract)\/([A-Za-z]+)\/([A-Za-z0-9._-]+)\/?$/);
    if (m) return { src: m[1].toUpperCase(), id: m[2] };
  }
  if (host === 'pubmed.ncbi.nlm.nih.gov') {
    const m = parsed.pathname.match(/^\/(\d+)\/?$/);
    if (m) return { src: 'MED', id: m[1] };
  }
  return null;
}

async function fetchEuropePmcArticle(target, parsed, format) {
  const epmcQuery = target.src === 'PMC'
    ? ('PMCID:' + (/^PMC/i.test(target.id) ? target.id.toUpperCase() : 'PMC' + target.id))
    : ('EXT_ID:' + target.id + ' AND SRC:' + target.src);
  const apiUrl = 'https://www.ebi.ac.uk/europepmc/webservices/rest/search?query='
    + encodeURIComponent(epmcQuery)
    + '&resultType=core&format=json';
  const data = await fetchJsonChecked(apiUrl, { headers: { accept: 'application/json' } }, 'europepmc', 10000);
  const results = Array.isArray(data && data.resultList && data.resultList.result) ? data.resultList.result : [];
  const rec = results[0];
  if (!rec) return null;

  const isMd = format !== 'text';
  const title = cleanText(rec.title || '').replace(/\.$/, '') || (target.src + ' ' + target.id);
  const journalTitle = rec.journalInfo && rec.journalInfo.journal && rec.journalInfo.journal.title
    ? cleanText(rec.journalInfo.journal.title)
    : (rec.bookOrReportDetails && rec.bookOrReportDetails.publisher ? cleanText(rec.bookOrReportDetails.publisher) : cleanText(rec.journalTitle || ''));
  const pubDate = rec.firstPublicationDate || (rec.pubYear ? String(rec.pubYear) : '');
  const abstract = cleanText(rec.abstractText || '');
  const authors = rec.authorList && Array.isArray(rec.authorList.author)
    ? rec.authorList.author.map(a => {
      const name = cleanText(a.fullName || '');
      const aff = a.authorAffiliationDetailsList && Array.isArray(a.authorAffiliationDetailsList.authorAffiliation) && a.authorAffiliationDetailsList.authorAffiliation[0]
        ? cleanText(a.authorAffiliationDetailsList.authorAffiliation[0].affiliation || '')
        : '';
      return aff ? name + ' (' + aff + ')' : name;
    }).filter(Boolean)
    : [];
  const meshTerms = rec.meshHeadingList && Array.isArray(rec.meshHeadingList.meshHeading)
    ? rec.meshHeadingList.meshHeading.map(m => cleanText(m.descriptorName || '')).filter(Boolean)
    : [];

  const links = [];
  const fullUrls = rec.fullTextUrlList && Array.isArray(rec.fullTextUrlList.fullTextUrl) ? rec.fullTextUrlList.fullTextUrl : [];
  for (const fu of fullUrls) {
    if (fu && isHttpUrl(fu.url) && !links.some(l => l.url === fu.url)) {
      links.push({ title: cleanText((fu.site || '') + (fu.documentStyle ? ' ' + fu.documentStyle : '')).trim() || fu.url, url: fu.url });
    }
  }
  if (rec.pmcid) {
    const pmcUrl = 'https://pmc.ncbi.nlm.nih.gov/articles/' + encodeURIComponent(rec.pmcid) + '/';
    if (!links.some(l => l.url === pmcUrl)) links.unshift({ title: 'PMC Open Access Full Text (' + rec.pmcid + ')', url: pmcUrl });
  }

  const lines = [isMd ? '# ' + title : title];
  const citeBits = [];
  if (journalTitle) citeBits.push(journalTitle);
  if (pubDate) citeBits.push(pubDate);
  if (rec.journalInfo && rec.journalInfo.volume) citeBits.push('Vol. ' + rec.journalInfo.volume + (rec.journalInfo.issue ? '(' + rec.journalInfo.issue + ')' : ''));
  if (rec.pageInfo) citeBits.push('pp. ' + rec.pageInfo);
  if (typeof rec.citedByCount === 'number') citeBits.push('Cited ' + rec.citedByCount + 'x');
  if (rec.isOpenAccess === 'Y') citeBits.push('Open Access');
  if (citeBits.length > 0) lines.push(citeBits.join(' | '));

  const idBits = [];
  if (rec.pmid) idBits.push('PMID: ' + rec.pmid);
  if (rec.pmcid) idBits.push('PMCID: ' + rec.pmcid);
  if (rec.doi) idBits.push('DOI: https://doi.org/' + rec.doi);
  if (idBits.length > 0) lines.push(idBits.join(' | '));

  if (rec.authorString) lines.push((isMd ? '**Authors:** ' : 'Authors: ') + cleanText(rec.authorString));
  lines.push('');
  lines.push(isMd ? '## Abstract' : 'Abstract');
  lines.push(abstract || 'No abstract available in Europe PMC record.');
  if (authors.length > 0) {
    lines.push('');
    lines.push(isMd ? '## Author Affiliations' : 'Author Affiliations');
    for (const a of authors) lines.push((isMd ? '- ' : '* ') + a);
  }
  if (meshTerms.length > 0) {
    lines.push('');
    lines.push(isMd ? '## MeSH Terms' : 'MeSH Terms');
    lines.push(meshTerms.join(', '));
  }
  if (links.length > 0) {
    lines.push('');
    lines.push(isMd ? '## Full-Text & External Links' : 'Full-Text & External Links');
    for (const l of links) lines.push(isMd ? '- [' + l.title + '](' + l.url + ')' : '* ' + l.title + ': ' + l.url);
  }

  if (rec.pmcid && (rec.isOpenAccess === 'Y' || target.src === 'PMC')) {
    try {
      const pmcDoc = await fetchPageDocument(new URL('https://pmc.ncbi.nlm.nih.gov/articles/' + encodeURIComponent(rec.pmcid) + '/'), format, { noTab: true, timeoutMs: 10000 });
      if (pmcDoc && pmcDoc.fullText && pmcDoc.fullText.length > 400) {
        lines.push('');
        lines.push(isMd ? '## Full Text (' + rec.pmcid + ')' : 'Full Text (' + rec.pmcid + ')');
        lines.push(pmcDoc.fullText);
      }
    } catch (e) { /* keep abstract + metadata on transient PMC fetch failure */ }
  }

  const textOut = lines.join('\n').trim();
  const outFormat = isMd ? 'markdown' : 'text';
  return {
    url: parsed.href,
    title: title,
    status: 200,
    content_type: outFormat === 'markdown' ? 'text/markdown' : 'text/plain',
    source: 'europepmc-api',
    format: outFormat,
    language: detectLang(textOut, 'en'),
    metadata: {
      pmid: rec.pmid || '',
      pmcid: rec.pmcid || '',
      doi: rec.doi || '',
      journal: journalTitle,
      published_time: pubDate,
      open_access: rec.isOpenAccess === 'Y'
    },
    links: links.slice(0, MAX_EXTRACTED_LINKS),
    fullText: textOut
  };
}

const RENDER_CHALLENGE_RE = /just a moment|attention required|verify you are (?:human|browser)|making sure you['’]?re not a bot|checking your browser|cf-turnstile|enable javascript and cookies|data ?dome|anubis|plz wait/i;

function renderedChallenge(rendered) {
  if (!rendered) return true;
  const text = (rendered.text || '').trim();
  // challenge marker in title/first-600 must ALSO be page-shaped (<3k): real
  // articles that quote challenge boilerplate in prose are longer
  const hay = ((rendered.title || '') + '\n' + text.slice(0, 600)).toLowerCase();
  if (RENDER_CHALLENGE_RE.test(hay) && text.length < 3000) return true;
  // near-empty render after a gate → challenge; 120 keeps tiny-but-real pages
  return text.length < 120;
}

function formatRenderedTabDoc(rendered, fallbackUrl, status, format, extraMeta) {
  const finalUrl = rendered.finalUrl || fallbackUrl;
  let outText = rendered.text || '';
  let outFormat = 'text';
  if (format !== 'text' && rendered.html) {
    const md = htmlToMarkdown(rendered.html, finalUrl);
    if (md && md.length >= 60) {
      outText = md;
      outFormat = 'markdown';
    }
  }
  const meta = extraMeta ? Object.assign({}, extraMeta, rendered.metadata || {}) : rendered.metadata;
  return {
    url: finalUrl,
    title: rendered.title || fallbackUrl,
    status: status,
    content_type: outFormat === 'markdown' ? 'text/markdown' : 'text/plain',
    source: 'rendered-tab',
    format: outFormat,
    language: detectLang(outText, rendered.lang),
    metadata: meta && Object.keys(meta).length > 0 ? meta : null,
    links: rendered.links || [],
    fullText: outText
  };
}

export async function fetchPageDocument(parsed, format, options) {
  const timeoutMs = (options && options.timeoutMs) || FETCH_TIMEOUT_MS;
  const maxTabMs = (options && options.maxTabMs) || 20000;
  const noTab = !!(options && options.noTab);
  const mwTarget = mediawikiApiTarget(parsed);
  if (mwTarget) {
    let article = null;
    let source = '';
    let outFormat = 'text';
    let mwLastError = '';
    if (format !== 'text') {
      try {
        const md = await mediawikiMarkdown(mwTarget.apiBase, mwTarget.title, parsed.href);
        if (md && md.text.length > 200) {
          article = md;
          source = 'mediawiki-markdown';
          outFormat = 'markdown';
        }
      } catch (e) {
        console.warn('search-engine: mediawiki markdown failed: ' + (e && e.message ? e.message : String(e)));
      }
    }
    if (!article) {
      try {
        const plain = await mediawikiPlainText(mwTarget.apiBase, mwTarget.title);
        if (plain && plain.text.length > 200) {
          article = plain;
          source = 'mediawiki-api';
        }
      } catch (e) {
        mwLastError = (e && e.message ? e.message : String(e));
        console.warn('search-engine: mediawiki extract failed: ' + mwLastError);
      }
    }
    if (article) {
      return {
        url: parsed.href,
        title: article.title || mwTarget.title,
        status: 200,
        content_type: outFormat === 'markdown' ? 'text/markdown' : 'text/plain',
        source: source,
        format: outFormat,
        language: detectLang(article.text, mwTarget.lang),
        links: article.links || [],
        fullText: article.text
      };
    }
    if (mwLastError) console.warn('search-engine: mediawiki api unavailable for ' + parsed.hostname + ': ' + mwLastError + ' — falling back to standard fetch');
  }

  const yt = youtubeVideoTarget(parsed);
  if (yt) {
    const yResp = await fetchWithTimeout(yt.canonical, {}, FETCH_TIMEOUT_MS);
    assertPublicUrl(yResp.url || yt.canonical);
    const yHtml = await readCappedResponseBody(yResp, yResp.url || yt.canonical);
    if (yResp.ok) {
      const doc = parseYouTubeWatchHtml(yHtml, yt, yResp.status);
      if (doc) {
        const ytRes = await bridgeRequest('/youtube/transcript', { video_id: yt.id, lang: doc.language || 'en' }, 25000);
        if (ytRes && ytRes.ok && ytRes.transcript) {
          const marker = '\n\n## Transcript\n\n';
          const idx = doc.fullText.indexOf(marker);
          const head = idx >= 0 ? doc.fullText.slice(0, idx) : doc.fullText;
          doc.fullText = head + '\n\n## Transcript (' + (ytRes.lang || doc.language || 'en') + ')\n\n' + ytRes.transcript;
          doc.source = 'youtube-player+python';
        }
        return doc;
      }
    }
    const ytRes = await bridgeRequest('/youtube/transcript', { video_id: yt.id, lang: 'en' }, 25000);
    if (ytRes && ytRes.ok && ytRes.transcript) {
      const fullText = '# YouTube Video ' + yt.id + '\n\n## Transcript (' + (ytRes.lang || 'en') + ')\n\n' + ytRes.transcript;
      return {
        url: yt.canonical,
        title: yt.id,
        status: yResp.status || 200,
        content_type: 'text/markdown',
        source: 'python-ytdlp',
        format: 'markdown',
        language: detectLang(ytRes.transcript, ytRes.lang || 'en'),
        metadata: { canonical: yt.canonical },
        links: [],
        fullText: fullText
      };
    }
    if (yResp.ok) {
      // Player data absent (EU-consent interstitial or gated watch page): the
      // generic HTML path would serve the 146-char "Terms Privacy Press
      // Copyright" shell as content. Clear consent in a rendered tab once —
      // tab cookies are shared with the worker fetch — then retry the direct
      // parse before failing honestly. Transcripts live container-side anyway.
      if (!noTab) {
        let cleared = false;
        try {
          const rendered = await renderPageInTab(yt.canonical, { maxWaitMs: maxTabMs });
          cleared = !!rendered && !renderedChallenge(rendered);
        } catch (e) { cleared = false; }
        if (cleared) {
          const r2 = await fetchWithTimeout(yt.canonical, {}, 12000);
          if (r2.ok) {
            const html2 = await r2.text();
            const doc2 = parseYouTubeWatchHtml(html2, yt, r2.status);
            if (doc2) return doc2;
          }
        }
      }
      throw new Error('youtube player data unavailable (bot-gated watch page) for ' + yt.canonical + ' — start se-bridge via scripts/start-bridge.sh for yt-dlp transcripts');
    }
    const ytGate = detectBotGate(yResp, yHtml);
    if (ytGate) {
      throw new Error('HTTP ' + yResp.status + ' ' + ytGate + ' (anti-bot/CAPTCHA gate cannot be bypassed) for ' + yt.canonical);
    }
    throw new Error('HTTP ' + yResp.status + ' from ' + hostOf(yt.canonical) + ' (youtube watch page unavailable; start se-bridge via scripts/start-bridge.sh for yt-dlp transcripts)');
  }

  const xPost = xStatusTarget(parsed);
  if (xPost) {
    const doc = await fetchXStatus(xPost);
    if (doc) return doc;
  }

  const epmcTarget = europePmcArticleTarget(parsed);
  if (epmcTarget) {
    try {
      const doc = await fetchEuropePmcArticle(epmcTarget, parsed, format);
      if (doc) return doc;
    } catch (e) { /* fall through to standard fetch */ }
  }

  const ghRaw = githubRawTarget(parsed);
  if (ghRaw) {
    try {
      const rResp = await fetchWithTimeout(ghRaw.rawUrl, {}, FETCH_TIMEOUT_MS);
      if (rResp.ok) {
        // image/binary blob links must not surface as garbled "text"
        const rawType = rResp.headers.get('content-type') || '';
        if (!/text\/|json|xml|javascript|markdown|plain|utf-?8|charset/i.test(rawType)) {
          throw new Error('github raw: non-text content type (' + rawType + ') for ' + parsed.href);
        }
        const rawBody = await readCappedResponseBody(rResp, ghRaw.rawUrl);
        const outFormat = (ghRaw.isMarkdown && format !== 'text') || format === 'markdown' ? 'markdown' : 'text';
        return {
          url: parsed.href,
          title: ghRaw.title,
          status: rResp.status,
          content_type: rResp.headers.get('content-type') || 'text/plain',
          source: 'github-raw',
          format: outFormat,
          language: detectLang(rawBody),
          metadata: { raw_url: ghRaw.rawUrl },
          fullText: rawBody.trim()
        };
      }
    } catch (e) { /* fall back to standard HTML fetch */ }
  }

  const ghStruct = githubStructuredTarget(parsed);
  if (ghStruct) {
    try {
      const doc = await fetchGithubStructuredDoc(ghStruct);
      if (doc) return doc;
    } catch (e) { /* fall back to standard HTML fetch on 403/404 */ }
  }

  const npmPkg = npmPackageTarget(parsed);
  if (npmPkg) {
    try {
      const doc = await fetchNpmPackageDoc(npmPkg);
      if (doc) return doc;
    } catch (e) { /* fall back to standard HTML fetch */ }
  }

  const pypiPkg = pypiPackageTarget(parsed);
  if (pypiPkg) {
    try {
      const doc = await fetchPypiPackageDoc(pypiPkg);
      if (doc) return doc;
    } catch (e) { /* fall back to standard HTML fetch */ }
  }

  const arxivAbs = arxivAbsTarget(parsed);
  if (arxivAbs) {
    try {
      const doc = await fetchArxivAbsDoc(arxivAbs);
      if (doc) return doc;
    } catch (e) { /* fall back to standard HTML fetch */ }
  }

  if (parsed.hostname.toLowerCase() === 'news.google.com' && (parsed.pathname.startsWith('/rss/articles/') || parsed.pathname.startsWith('/articles/'))) {
    const fastTarget = await resolveGoogleNewsArticleUrl(parsed.href, 2500);
    if (fastTarget) {
      try {
        const resolvedFast = assertPublicUrl(fastTarget);
        const doc = await fetchPageDocument(resolvedFast, format, { timeoutMs: 10000 });
        doc.metadata = Object.assign({ resolved_from: parsed.href }, doc.metadata || {});
        return doc;
      } catch (e) { /* fall through to tab resolution if fast-decoded origin requires tab */ }
    }
    const rendered = await renderPageInTab(parsed.href, { waitRedirectHost: 'news.google.com', maxWaitMs: 18000 });
    const redirectTarget = extractGoogleRedirectTarget(rendered.finalUrl || '', rendered.links);
    const candidateHref = redirectTarget || rendered.finalUrl || '';
    const candidateHost = hostOf(candidateHref);
    if (candidateHref && candidateHost && !/(?:^|\.)google\.com$/i.test(candidateHost)) {
      const resolvedUrl = assertPublicUrl(candidateHref);
      const hasTabText = !!(rendered.text && rendered.text.trim().length >= 80 && !GOOGLE_REDIRECT_NOTICE_RE.test(rendered.text.trim()));
      try {
        const doc = await fetchPageDocument(resolvedUrl, format, { noTab: hasTabText, timeoutMs: 10000 });
        doc.metadata = Object.assign({ resolved_from: parsed.href }, doc.metadata || {});
        return doc;
      } catch (e) {
        if (hasTabText) {
          return formatRenderedTabDoc(rendered, resolvedUrl.href, 200, format, { resolved_from: parsed.href });
        }
        throw e;
      }
    }
    if (GOOGLE_REDIRECT_NOTICE_RE.test(rendered.text || '') || !candidateHref || /(?:^|\.)google\.com$/i.test(candidateHost)) {
      throw new Error('Google News redirect failed (Redirect Notice / unresolved publisher URL) for ' + parsed.href);
    }
  }

async function extractPdfViaBridge(pdfUrl, status, parsed) {
  const pdf = await bridgeRequest('/extract/pdf', { url: pdfUrl }, 25000);
  if (pdf && pdf.text) {
    const meta = {};
    if (pdf.title) meta.title = pdf.title;
    if (pdf.author) meta.author = pdf.author;
    if (pdf.pages) meta.pages = pdf.pages;
    if (pdf.pages_extracted) meta.pages_extracted = pdf.pages_extracted;
    return {
      url: pdf.url || pdfUrl,
      title: pdf.title || finalTitleFallback(parsed),
      status: status || 200,
      content_type: 'application/pdf',
      source: 'python-pdf',
      format: 'markdown',
      language: detectLang(pdf.text),
      metadata: Object.keys(meta).length > 0 ? meta : null,
      links: [],
      fullText: pdf.text
    };
  }
  if (pdf && pdf._bridgeError) {
    throw new Error('PDF extraction failed: ' + pdf._bridgeError);
  }
  return null;
}

async function parseFetchedBody(parsed, finalRespUrl, status, contentType, body, format, options, defaultSource, botGate) {
  const maxTabMs = (options && options.maxTabMs) || 20000;
  const noTab = !!(options && options.noTab);
  const isTextual = contentType === '' || /text\/|html|json|xml|javascript|yaml|toml|csv|ndjson/i.test(contentType);
  if (!isTextual) throw new Error('unsupported content type: ' + contentType + ' (not a text document)');
  const looksLikeHtmlDoc = /^\s*<(!doctype|html)/i.test(body);
  const isSitemap = !looksLikeHtmlDoc && /<(?:urlset|sitemapindex)\b/i.test(body);
  const isHtml = !isSitemap && (contentType.includes('html') || looksLikeHtmlDoc);
  const isFeed = !isHtml && !isSitemap && (/xml|rss|atom/i.test(contentType) || /^\s*<\?xml/i.test(body)) && /<(?:rss|feed)\b/i.test(body);

  if (isSitemap) {
    const sm = sitemapXmlToMarkdown(body, finalRespUrl);
    if (sm) {
      return {
        url: finalRespUrl,
        title: finalTitleFallback(parsed),
        status: status,
        content_type: contentType || 'application/xml',
        source: defaultSource === 'http' ? 'sitemap-xml' : 'sitemap-xml+' + defaultSource,
        format: format === 'text' ? 'text' : 'markdown',
        language: 'en',
        links: sm.links,
        fullText: sm.text
      };
    }
  }

  if (isFeed) {
    const feed = feedXmlToMarkdown(body, finalRespUrl);
    if (feed) {
      return {
        url: finalRespUrl,
        title: feed.title || finalTitleFallback(parsed),
        status: status,
        content_type: contentType || 'application/xml',
        source: defaultSource === 'http' ? 'feed-xml' : 'feed-xml+' + defaultSource,
        format: 'markdown',
        language: detectLang(feed.text),
        links: feed.links,
        fullText: feed.text
      };
    }
  }

  let title = '';
  if (isHtml) {
    const m = body.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (m) title = collapseWhitespace(m[1].replace(/<[^>]*>/g, ''));
  }
  const isJson = /json/i.test(contentType) && !isHtml;
  let text;
  let outFormat = 'text';
  if (isHtml) {
    text = htmlToText(body);
  } else if (isJson) {
    try {
      const pretty = JSON.stringify(JSON.parse(body), null, 2);
      if (format !== 'text') {
        text = '```json\n' + pretty + '\n```';
        outFormat = 'markdown';
      } else {
        text = pretty;
      }
    } catch (e) { text = body.trim(); }
  } else {
    text = collapseWhitespace(body);
  }

  let finalText = text;
  let finalTitle = title;
  let source = defaultSource;
  let metadata = null;
  let links = [];
  let htmlLang = '';
  if (isHtml) {
    htmlLang = extractHtmlLang(body);
    metadata = extractMetadata(body, parsed.href);
    if (metadata && metadata.title && !finalTitle) finalTitle = metadata.title;
    const mainHtml = extractMainContentHtml(body);
    let contentHtml = body;
    const wantMarkdown = format !== 'text';
    if (mainHtml) {
      const mainOut = wantMarkdown ? htmlToMarkdown(mainHtml, parsed.href) : htmlToText(mainHtml);
      if (mainOut.length >= 250 && (text.length < 1000 || mainOut.length >= text.length * 0.2)) {
        finalText = mainOut;
        contentHtml = mainHtml;
        if (wantMarkdown) outFormat = 'markdown';
      }
    }
    if (contentHtml === body && wantMarkdown) {
      finalText = htmlToMarkdown(body, parsed.href);
      outFormat = 'markdown';
    }
    links = extractLinks(contentHtml, parsed.href, MAX_EXTRACTED_LINKS);
    if (links.length < 5 && contentHtml !== body) {
      links = extractLinks(body, parsed.href, MAX_EXTRACTED_LINKS);
    }
    if (format !== 'text' && (finalText.length < 600 || (body.length > 15000 && finalText.length < body.length * 0.03))) {
      const tr = await bridgeRequest('/extract/html', { html: body.slice(0, 2000000), url: finalRespUrl }, 8000);
      if (tr && tr.text && tr.text.length > Math.max(250, finalText.length * 1.4)) {
        finalText = tr.text;
        source = defaultSource + '+trafilatura';
        outFormat = 'markdown';
        if (tr.title && !finalTitle) finalTitle = tr.title;
        if (tr.author || tr.published_time || tr.site_name) {
          metadata = Object.assign({}, metadata || {}, {
            ...(tr.author && !(metadata && metadata.author) ? { author: tr.author } : {}),
            ...(tr.published_time && !(metadata && metadata.published_time) ? { published_time: tr.published_time } : {}),
            ...(tr.site_name && !(metadata && metadata.site_name) ? { site_name: tr.site_name } : {})
          });
        }
      }
    }
    if (looksUnreadable(finalText, body)) {
      if (botGate) {
        throw new Error('HTTP ' + status + ' ' + botGate + ' (anti-bot/CAPTCHA gate cannot be bypassed) for ' + parsed.href);
      }
      if (!noTab) {
        try {
          const rendered = await renderPageInTab(parsed.href, { maxWaitMs: maxTabMs });
          const rDoc = formatRenderedTabDoc(rendered, finalRespUrl, status, format, metadata);
          finalText = rDoc.fullText;
          if (rDoc.title) finalTitle = rDoc.title;
          htmlLang = rDoc.language;
          if (rDoc.metadata) metadata = rDoc.metadata;
          if (rDoc.links && rDoc.links.length > 0) links = rDoc.links;
          source = 'rendered-tab';
          outFormat = rDoc.format;
        } catch (e) {
          console.warn('search-engine: tab render failed: ' + (e && e.message ? e.message : String(e)));
          if (!finalText.trim() || GOOGLE_REDIRECT_NOTICE_RE.test(finalText.trim())) {
            throw new Error('page returned empty or redirect-notice content (HTTP ' + status + '); ' + (e && e.message ? e.message : 'tab render failed'));
          }
          metadata = metadata || { warning: 'page appears to require JavaScript or login; text may be incomplete' };
        }
      }
    }
    if (GOOGLE_REDIRECT_NOTICE_RE.test(finalText.trim())) {
      throw new Error('Google Redirect Notice interstitial (unresolved target URL) for ' + parsed.href);
    }
  }

  return {
    url: finalRespUrl,
    title: finalTitle || finalTitleFallback(parsed),
    status: status,
    content_type: contentType,
    source: source,
    format: outFormat,
    language: detectLang(finalText, htmlLang),
    metadata: metadata,
    links: links,
    fullText: finalText
  };
}

  const resp = await fetchWithTimeout(parsed.href, {}, timeoutMs);
  const finalRespUrl = resp.url || parsed.href;
  assertPublicUrl(finalRespUrl);
  const contentType = resp.headers.get('content-type') || '';
  const looksLikePdfPath = /\.pdf(?:$|[?#])/i.test(parsed.pathname);
  const isPdfUrl = looksLikePdfPath && !/text\/|html|json|xml/i.test(contentType);
  if ((resp.ok && (/application\/pdf/i.test(contentType) || isPdfUrl)) || (looksLikePdfPath && (resp.status === 403 || resp.status === 429))) {
    const cancelBody = () => {
      try { if (resp.body && typeof resp.body.cancel === 'function') resp.body.cancel().catch(() => {}); } catch (e) { /* ignore */ }
    };
    let pdfDoc = null;
    try {
      pdfDoc = await extractPdfViaBridge(finalRespUrl, resp.status, parsed);
    } catch (e) {
      cancelBody();
      throw e;
    }
    if (pdfDoc) {
      cancelBody();
      return pdfDoc;
    }
    if (resp.ok) {
      cancelBody();
      throw new Error('unsupported content type: application/pdf (start se-bridge via scripts/start-bridge.sh for pypdf extraction)');
    }
  }
  if (resp.ok && resp.status !== 202 && contentType && !/text\/|html|json|xml|javascript|yaml|toml|csv|ndjson/i.test(contentType)) {
    try { if (resp.body && typeof resp.body.cancel === 'function') resp.body.cancel().catch(() => {}); } catch (e) { /* ignore */ }
    throw new Error('unsupported content type: ' + contentType + ' (not a text document)');
  }
  const body = await readCappedResponseBody(resp, finalRespUrl);
  const wafChallenge = !!(resp.headers.get('x-amzn-waf-action') || '').trim();
  const botGate = detectBotGate(resp, body);
  const emptyOrChallenge202 = (resp.status === 202 && (wafChallenge || body.trim().length < 400))
    || resp.status === 204 || resp.status === 205;
  const softHttpErrMatch = (resp.status === 200 && body.trim().length < 600)
    ? body.match(/<title>\s*(40[0134]|429|50[0234])\b|^\s*(40[0134]|429|50[0234])\s+(?:Bad Request|Unauthorized|Forbidden|Not Found|Too Many Requests|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout)\b/i)
    : null;
  const effectiveStatus = softHttpErrMatch ? Number(softHttpErrMatch[1] || softHttpErrMatch[2]) : resp.status;
  if (!resp.ok || emptyOrChallenge202 || softHttpErrMatch) {
    if (effectiveStatus === 403 || effectiveStatus === 429 || effectiveStatus === 503 || emptyOrChallenge202) {
      const br = await bridgeRequest('/fetch', { url: parsed.href, timeout: Math.min(Math.ceil(timeoutMs / 1000), 15) }, Math.min(timeoutMs + 2000, 18000));
      if (br && br.ok && br.status >= 200 && br.status < 300 && typeof br.body === 'string') {
        const brUrl = br.url || parsed.href;
        assertPublicUrl(brUrl);
        const brCt = br.content_type || '';
        const brGate = detectBotGate({ headers: br.headers }, br.body);
        const brEmpty202 = br.status === 202 && (!!(br.headers && br.headers['x-amzn-waf-action']) || br.body.trim().length < 400);
        if (!brGate && !brEmpty202) {
          if (/application\/pdf/i.test(brCt)) {
            const pdfDoc = await extractPdfViaBridge(brUrl, br.status, parsed);
            if (pdfDoc) return pdfDoc;
          } else {
            return parseFetchedBody(parsed, brUrl, br.status, brCt, br.body, format, options, 'bridge-tls', '');
          }
        }
      }
    }
    // Bot gates get one rendered-tab attempt before the refusal: a real tab
    // often clears the JS challenge on its own (fandom.com lesson — gated is
    // not unreachable). Only a render that still lands on the challenge throws.
    if (!noTab && botGate) {
      let rendered = null;
      try {
        rendered = await renderPageInTab(parsed.href, { maxWaitMs: maxTabMs });
      } catch (e) { rendered = null; }
      if (rendered && !renderedChallenge(rendered)) {
        // content actually served through the tab; report success, not the gate status
        return formatRenderedTabDoc(rendered, finalRespUrl, 200, format, null);
      }
      throw new Error('HTTP ' + resp.status + ' ' + botGate + ' (anti-bot/CAPTCHA gate cannot be bypassed' + (rendered ? ' even via rendered tab' : '') + ') for ' + parsed.href);
    }
    if (!noTab && (resp.status === 403 || resp.status === 429 || emptyOrChallenge202)) {
      let rendered;
      try {
        rendered = await renderPageInTab(parsed.href, { maxWaitMs: maxTabMs });
      } catch (e) {
        throw new Error('HTTP ' + resp.status + ' rendered-tab failed: ' + (e && e.message ? e.message : String(e)));
      }
      if (renderedChallenge(rendered)) {
        throw new Error('HTTP ' + resp.status + ' anti-bot/empty challenge persisted via rendered tab for ' + parsed.href);
      }
      // content served through the tab; report success, not the gate status
      return formatRenderedTabDoc(rendered, finalRespUrl, 200, format, null);
    }
    throw new Error('HTTP ' + resp.status + (wafChallenge ? ' WAF challenge' : '') + ' for ' + parsed.href);
  }

  return parseFetchedBody(parsed, finalRespUrl, resp.status, contentType, body, format, options, 'http', botGate);
}

export function formatFetchOutput(doc, maxChars, offset, query, includeLinks, extraFlags, opts) {
  let workingText = doc.fullText;
  let queryMatched;
  if (query) {
    const filtered = filterByQuery(workingText, query);
    queryMatched = filtered.matched;
    workingText = filtered.text;
    // Keep the article lead in front of section extracts so hydrated
    // results retain basic context even when matches start mid-document.
    if (filtered.matched && opts && opts.focusLead) {
      const lead = leadBlock(doc.fullText);
      if (lead && !('\n' + workingText + '\n').includes('\n' + lead + '\n')) {
        workingText = lead + '\n\n' + workingText;
      }
    }
  }
  const paged = applyCap(workingText, maxChars, offset);
  const out = {
    url: doc.url,
    title: doc.title,
    status: doc.status,
    content_type: doc.content_type,
    source: doc.source,
    format: doc.format,
    language: doc.language,
    untrusted: true,
    chars: paged.chars,
    total_chars: paged.total_chars,
    offset: paged.offset,
    remaining_chars: paged.remaining_chars,
    truncated: paged.truncated,
    text: paged.text
  };
  if (paged.truncation_boundary) out.truncation_boundary = paged.truncation_boundary;
  if (paged.total_chars > paged.chars) out.saved_chars = paged.total_chars - paged.chars;
  if (query && queryMatched && paged.total_chars > paged.chars) out.extract_saved_chars = paged.total_chars - paged.chars;
  if (paged.next_offset !== undefined) out.next_offset = paged.next_offset;
  if (query) out.query_matched = !!queryMatched;
  const outline = outlineOf(workingText, 80);
  if (outline.length > 0) out.outline = outline;
  if (doc.redirect) out.redirect = doc.redirect;
  const injection = scanPromptInjection(workingText);
  if (injection.length > 0) out.injection_warnings = injection;
  if (doc.metadata) out.metadata = doc.metadata;
  if (includeLinks && doc.links && doc.links.length > 0) out.links = doc.links;
  if (extraFlags) Object.assign(out, extraFlags);
  return out;
}

function formatCacheLabel(out) {
  if (!out || !out.cached) return '';
  if (out.stale) return 'Cached (stale)';
  const ageMs = Number(out.cache_age_ms);
  if (!Number.isFinite(ageMs) || ageMs < 0) return 'Cached';
  const secs = Math.round(ageMs / 1000);
  if (secs < 60) return 'Cached (' + secs + 's)';
  const mins = Math.round(secs / 60);
  if (mins < 60) return 'Cached (' + mins + 'm)';
  return 'Cached (' + Math.round(mins / 60) + 'h)';
}

export function formatReadableOutput(out) {
  if (!out || typeof out !== 'object') return '';
  if (out.ok === false || out.error) {
    return '# Error: ' + (out.url || 'unknown') + '\n\n' + (out.error || 'fetch failed');
  }
  const lines = [];
  const title = out.title ? String(out.title).trim() : 'Untitled';
  lines.push('# ' + title);
  const metaParts = [];
  if (out.url) metaParts.push('URL: ' + out.url);
  if (out.source) metaParts.push('Source: ' + out.source);
  if (out.status) metaParts.push('HTTP ' + out.status);
  if (out.language) metaParts.push('Lang: ' + out.language);
  const charSummary = out.total_chars && out.total_chars !== out.chars
    ? out.chars + '/' + out.total_chars + ' chars'
    : (out.chars || 0) + ' chars';
  metaParts.push(charSummary);
  if (out.distilled) metaParts.push(out.distill_mode ? 'Distilled (' + out.distill_mode + ')' : 'Distilled');
  if (out.cached) metaParts.push(formatCacheLabel(out));
  lines.push('', '> ' + metaParts.join(' · ') + ' *(untrusted web data)*');

  const notices = [];
  if (out.redirect && out.redirect.to) {
    notices.push('Redirect: ' + out.redirect.from + ' -> ' + out.redirect.to + (out.redirect.cross_domain ? ' (cross-domain)' : ''));
  }
  if (out.metadata && out.metadata.author) notices.push('Author: ' + out.metadata.author);
  if (out.metadata && out.metadata.published_time) notices.push('Published: ' + out.metadata.published_time);
  if (Array.isArray(out.injection_warnings) && out.injection_warnings.length > 0) {
    notices.push('Prompt-injection flags: ' + out.injection_warnings.join(', '));
  }
  if (out.verdict) {
    const vf = Object.keys(out.verdict).filter(k => out.verdict[k] === true);
    if (vf.length > 0) notices.push('Verdict flags: ' + vf.join(', '));
  }
  if (out.saved_to) notices.push('Saved to: ' + out.saved_to);
  if (out.save_error) notices.push('Save error: ' + out.save_error);
  if (Array.isArray(out.warnings)) {
    for (const w of out.warnings) if (w) notices.push('Warning: ' + w);
  }
  if (notices.length > 0) {
    lines.push('');
    for (const n of notices) lines.push('- ' + n);
  }

  if (Array.isArray(out.outline) && out.outline.length > 0) {
    lines.push('', '## Outline', '');
    for (const h of out.outline.slice(0, 24)) {
      const indent = '  '.repeat(Math.max(0, (Number(h.level) || 1) - 1));
      lines.push(indent + '- ' + h.title + (Number.isFinite(h.offset) ? ' *(offset ' + h.offset + ')*' : ''));
    }
    if (out.outline.length > 24) lines.push('- ... (+' + (out.outline.length - 24) + ' more headings)');
  }

  const body = String(out.text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (body) lines.push('', '---', '', body);

  if (Array.isArray(out.links) && out.links.length > 0) {
    lines.push('', '## Links (' + out.links.length + ')', '');
    for (const lk of out.links.slice(0, 30)) {
      const linkTitle = String(lk.title || lk.url).replace(/\[/g, '\\[').replace(/\]/g, '\\]');
      const linkHref = String(lk.url || '').replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\*/g, '%2A');
      lines.push('- [' + linkTitle + '](' + linkHref + ')');
    }
    if (out.links.length > 30) lines.push('- ... (+' + (out.links.length - 30) + ' more links)');
  }

  if (out.truncated && out.next_offset !== undefined) {
    const start = out.offset || 0;
    const end = start + (out.chars || 0);
    lines.push('', '> Showing chars ' + start + '–' + end + ' of ' + out.total_chars + ' (`next_offset: ' + out.next_offset + '`).');
  }
  return lines.join('\n').trim();
}

export function formatReadableBatch(batch) {
  if (!batch || !Array.isArray(batch.results)) return '';
  const header = 'Batch read: ' + batch.ok_count + '/' + batch.count + ' succeeded'
    + (batch.failed_count ? ', ' + batch.failed_count + ' failed' : '');
  const sections = batch.results.map(item => formatReadableOutput(item));
  return header + '\n\n' + sections.join('\n\n---\n\n');
}

function demoteMarkdownHeadings(md, shift) {
  let inFence = false;
  return String(md || '').split('\n').map(line => {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      return line;
    }
    if (inFence) return line;
    const m = line.match(/^(#{1,6})(\s+.*)$/);
    if (!m) return line;
    const lvl = Math.min(6, m[1].length + shift);
    return '#'.repeat(lvl) + m[2];
  }).join('\n');
}

export function formatReadableSearch(out) {
  if (!out || typeof out !== 'object') return '';
  const escTitle = s => String(s || '').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
  const escHref = s => String(s || '').replace(/\(/g, '%28').replace(/\)/g, '%29');
  const formatRichSummary = (heading, val) => {
    if (!val) return;
    const text = typeof val === 'string'
      ? val.trim()
      : String(val.summary || val.text || val.answer || '').trim();
    const sources = (val && typeof val === 'object' && Array.isArray(val.sources)) ? val.sources : [];
    if (!text && sources.length === 0) return;
    lines.push('', heading, '');
    if (text) lines.push(text);
    if (sources.length > 0) {
      lines.push('');
      for (const s of sources.slice(0, 6)) {
        if (!s || !s.url) continue;
        lines.push('- [' + escTitle(s.title || s.url) + '](' + escHref(s.url) + ')');
      }
    }
  };
  const lines = [];
  lines.push('# Search: ' + (out.query || ''));
  const meta = [];
  if (out.engine) meta.push('Engine: ' + out.engine);
  if (Number.isFinite(out.page) && out.page > 1) meta.push('Page ' + out.page);
  if (Number.isFinite(out.result_count)) meta.push(out.result_count + ' results');
  if (out.lang) meta.push('Lang: ' + out.lang);
  if (Number.isFinite(out.elapsed_ms)) meta.push(out.elapsed_ms + 'ms');
  if (out.topic) meta.push('Topic: ' + out.topic);
  if (out.cached) meta.push(formatCacheLabel(out));
  lines.push('', '> ' + meta.join(' · ') + ' *(untrusted web snippets)*');

  if (out.topic_warning) lines.push('', '> **Topic warning:** ' + out.topic_warning);
  if (Array.isArray(out.warnings) && out.warnings.length > 0) {
    lines.push('', '> **Warnings:** ' + out.warnings.join(' · '));
  }
  formatRichSummary('## Summary', out.duck_assist);
  formatRichSummary('## AI Overview', out.ai_overview);
  if (out.infobox && typeof out.infobox === 'object') {
    const ib = out.infobox;
    const ibDesc = String(ib.description || ib.summary || '').trim();
    const ibFacts = Array.isArray(ib.facts) ? ib.facts.slice(0, 12) : [];
    if (ib.title || ibDesc || ibFacts.length > 0) {
      lines.push('', '## Infobox: ' + (ib.title || 'Info'), '');
      if (ibDesc) lines.push(ibDesc);
      if (ibFacts.length > 0) {
        lines.push('');
        for (const f of ibFacts) {
          if (f && (f.label || f.key)) lines.push('- **' + (f.label || f.key) + ':** ' + (f.value || ''));
        }
      }
    }
  }

  const results = Array.isArray(out.results) ? out.results : [];
  lines.push('', '## Results (' + results.length + ')');
  if (results.length === 0) {
    lines.push('', '*No matching results.*');
  }
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (!r || typeof r !== 'object') continue;
    const href = escHref(r.url || '');
    const title = escTitle(r.title || r.url || 'Untitled');
    let host = '';
    try { host = new URL(r.publisher_url || r.url).hostname.replace(/^www\./, ''); } catch (e) { /* ignore */ }
    const tags = [];
    if (host) tags.push('`' + host + '`');
    if (r.date) tags.push(r.date);
    if (r.source_engine && r.source_engine !== out.engine) tags.push(r.source_engine);
    if (Array.isArray(r.flags) && r.flags.length > 0) tags.push('flags: `' + r.flags.join('`, `') + '`');
    lines.push('', (i + 1) + '. **[' + title + '](' + href + ')**' + (tags.length > 0 ? ' — ' + tags.join(' · ') : ''));
    if (r.snippet) lines.push('   ' + String(r.snippet).replace(/\s+/g, ' ').trim());
    if (Array.isArray(r.sitelinks) && r.sitelinks.length > 0) {
      const sl = r.sitelinks.slice(0, 4)
        .filter(s => s && s.url)
        .map(s => '[' + escTitle(s.title || s.url) + '](' + escHref(s.url) + ')');
      if (sl.length > 0) lines.push('   - Links: ' + sl.join(' · '));
    }
    if (r.content_error) lines.push('   - Extract error: `' + r.content_error + '`');
    if (r.content) {
      const cMeta = [];
      if (Number.isFinite(r.content_chars)) cMeta.push(r.content_chars + ' chars');
      if (r.content_truncated) cMeta.push('truncated');
      lines.push('', '### Extract (' + (i + 1) + (cMeta.length ? ' · ' + cMeta.join(', ') : '') + ')', '', demoteMarkdownHeadings(String(r.content).trim(), 3), '', '---');
    }
  }

  if (out.site_map && Array.isArray(out.site_map.paths) && out.site_map.paths.length > 0) {
    lines.push('', '## Site Map (' + out.site_map.paths.length + ' paths)', '');
    for (const p of out.site_map.paths.slice(0, 40)) lines.push('- ' + p);
    if (out.site_map.paths.length > 40) lines.push('- ... (+' + (out.site_map.paths.length - 40) + ' more paths)');
  }
  if (Number.isFinite(out.next_page)) {
    lines.push('', '> Next page: pass `page: ' + out.next_page + '` to `scout`.');
  }
  if (Array.isArray(out.people_also_ask) && out.people_also_ask.length > 0) {
    lines.push('', '## People Also Ask', '');
    for (const q of out.people_also_ask.slice(0, 10)) lines.push('- ' + q);
  }
  if (Array.isArray(out.related_queries) && out.related_queries.length > 0) {
    lines.push('', '## Related Queries', '', out.related_queries.slice(0, 10).map(q => '`' + q + '`').join(' · '));
  }
  return lines.join('\n').trim();
}
