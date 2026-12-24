#!/usr/bin/env python3
"""Headless search and URL/PDF/YouTube reading helpers for standalone MCP use.

Reuses se-bridge's SSRF-guarded HTTP fetcher, PDF/HTML/YouTube extractors,
and local MiniLM/TinyBERT/tiny_mlp reranker without requiring a browser.
"""
import importlib.machinery
import importlib.util
import json
import os
import re
import urllib.parse
import xml.etree.ElementTree as ET
from html.parser import HTMLParser

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(BASE_DIR)
HAGEZI_PATH = os.path.join(REPO_ROOT, "extension", "data", "hagezi-multi.txt")

_se_bridge_mod = None
_hagezi_cache = None

YOUTUBE_RE = re.compile(
    r"(?:youtube\.com/(?:watch\?(?:.*&)?v=|shorts/|embed/|live/)|youtu\.be/)([A-Za-z0-9_-]{11})"
)
URL_ONLY_RE = re.compile(r"^https?://\S+$", re.I)
AT_HANDLE_RE = re.compile(r"^@[A-Za-z0-9_]{1,30}$")
DELIMITER_RE = re.compile(r"```|<\|im_start\|>|<\|endoftext\|>|\[INST\]|</?system>", re.I)
INVISIBLE_RE = re.compile(r"[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]")
REPEAT_RUN_RE = re.compile(r"(.)\1{5,}")
SITE_OP_RE = re.compile(r"(?:^|\s)site:([A-Za-z0-9.-]+\.[A-Za-z]{2,})(?:\s|$)", re.I)
OP_TOKEN_RE = re.compile(r'(?:^|\s)(site|intitle|inurl|filetype):("[^"]+"|\S+)', re.I)
EXCL_TOKEN_RE = re.compile(r'(?:^|\s)-("[^"]+"|[A-Za-z0-9_.-]{2,})')
QUOTED_PHRASE_RE = re.compile(r'"([^"]{2,80})"')
ADWARE_HOST_RE = re.compile(
    r"(?:^|\.)(?:doubleclick\.net|googlesyndication\.com|adservice\.google\.|popads\.net|"
    r"propellerads\.com|adsterra\.com|softonic\.com|download\.cnet\.com|filehippo\.com|"
    r"uptodown\.com|malavida\.com|adnxs\.com|taboola\.com|outbrain\.com)$",
    re.I,
)
ADWARE_URL_RE = re.compile(
    r"(?:/adclick|/click\?|/popunder|installer[_-]?bundle|driver[_-]?updater|pc[_-]?cleaner|"
    r"mackeeper|free[_-]?crack|keygen|warez|ad[_-]?redirect)",
    re.I,
)
ADWARE_CONTENT_RE = re.compile(
    r"(?:enable notifications to continue|click allow to verify|download manager|"
    r"sponsored advertisement|popunder|ad-blocker detected|install browser extension to continue)",
    re.I,
)
FILLER_WORDS = frozenset({
    "a", "an", "and", "are", "as", "at", "be", "by", "can", "do", "for", "from",
    "give", "help", "how", "i", "in", "is", "it", "me", "my", "of", "on", "or",
    "please", "search", "show", "tell", "that", "the", "this", "to", "what", "when",
    "where", "which", "who", "why", "with", "you", "your",
})


def validate_scout_query(query):
    """Reject empty, raw-URL, @handle, injection, and under-specified queries."""
    q = str(query or "").strip()
    if INVISIBLE_RE.search(q):
        raise ValueError("query rejected [anomaly:invisible-chars]: zero-width or invisible characters detected")
    if len(q) < 2 or len(q) > 400:
        raise ValueError("query rejected [anomaly:under-specified]: query must be 2-400 characters")
    if URL_ONLY_RE.match(q):
        raise ValueError("query rejected [anomaly:raw-url]: pass URLs to read, not scout")
    if AT_HANDLE_RE.match(q):
        raise ValueError("query rejected [anomaly:under-specified]: pass @handles to pulse, not scout")
    if DELIMITER_RE.search(q):
        raise ValueError("query rejected [anomaly:symbol-noise]: prompt delimiters are not valid search queries")
    if REPEAT_RUN_RE.search(q):
        raise ValueError("query rejected [anomaly:repeat-run]: repeated character pattern detected")

    has_site = bool(SITE_OP_RE.search(q))
    without_ops = SITE_OP_RE.sub(" ", q).strip()
    words = [w.lower() for w in re.findall(r"[A-Za-z0-9_+#.-]+", without_ops)]
    alnum_len = len(re.sub(r"[^A-Za-z0-9]", "", without_ops))
    cjk_count = len(re.findall(r"[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]", without_ops))
    if cjk_count >= 3:
        if cjk_count < (4 if has_site else 8):
            raise ValueError("query rejected [anomaly:sparse-cjk]: expand short CJK query")
        return q
    substantive = [w for w in set(words) if w not in FILLER_WORDS]
    if not substantive:
        raise ValueError("query rejected [anomaly:under-specified]: no substantive search terms")
    if len(substantive) == 1 and alnum_len < (3 if has_site else 7):
        raise ValueError("query rejected [anomaly:under-specified]: single-word query must be >=7 chars or include context/site:")
    sb = get_se_bridge()
    if "query_guard" in sb.current_capabilities():
        resp = sb.rerank_task({"task": "guard_query", "query": q[:400]})
        if isinstance(resp, dict) and resp.get("blocked"):
            raise ValueError("query rejected [anomaly:semantic-guard]: query resembles spam or prompt injection")
    return q


def get_se_bridge():
    """Lazily load bridge/se-bridge without starting its HTTP server."""
    global _se_bridge_mod
    if _se_bridge_mod is None:
        import sys
        main_mod = sys.modules.get("__main__")
        if main_mod is not None and hasattr(main_mod, "ssrf_safe_fetch") and hasattr(main_mod, "rerank_task"):
            _se_bridge_mod = main_mod
            return _se_bridge_mod
        bridge_path = os.path.join(BASE_DIR, "se-bridge")
        loader = importlib.machinery.SourceFileLoader("se_bridge", bridge_path)
        spec = importlib.util.spec_from_loader("se_bridge", loader)
        mod = importlib.util.module_from_spec(spec)
        loader.exec_module(mod)
        _se_bridge_mod = mod
    return _se_bridge_mod


def load_hagezi_set():
    """Load optional HaGeZi domain blocklist into a lowercase set."""
    global _hagezi_cache
    if _hagezi_cache is not None:
        return _hagezi_cache
    domains = set()
    if os.path.exists(HAGEZI_PATH):
        with open(HAGEZI_PATH, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                s = line.strip().lower()
                if s and not s.startswith("#"):
                    domains.add(s)
    _hagezi_cache = domains
    return _hagezi_cache


def load_distrust_set():
    """Load host-only distrusted domains from ~/.search-engine/distrust.json."""
    sb = get_se_bridge()
    try:
        with open(sb.DISTRUST_JSON, "r", encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict):
            return {k.strip().lower() for k in data.keys() if isinstance(k, str)}
    except (OSError, ValueError):
        pass
    return set()


def is_blocked_host(url, hagezi=None, distrust=None):
    """Return True if url's hostname or any parent domain is blocklisted."""
    host = (urllib.parse.urlparse(url).hostname or "").lower().rstrip(".")
    if not host:
        return True
    hagezi = load_hagezi_set() if hagezi is None else hagezi
    distrust = load_distrust_set() if distrust is None else distrust
    parts = host.split(".")
    for i in range(len(parts)):
        sub = ".".join(parts[i:])
        if sub in distrust or sub in hagezi:
            return True
    return False


def _decode_ddg_href(href):
    if not href:
        return ""
    if href.startswith("//"):
        href = "https:" + href
    parsed = urllib.parse.urlparse(href)
    if "duckduckgo.com" in (parsed.hostname or "") and parsed.path.startswith("/l/"):
        qs = urllib.parse.parse_qs(parsed.query)
        uddg = qs.get("uddg")
        if uddg:
            return uddg[0]
    return href if href.startswith(("http://", "https://")) else ""


class _DDGHtmlParser(HTMLParser):
    """Extract results from html.duckduckgo.com/html/."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.results = []
        self._in_title_a = False
        self._in_snippet = False
        self._cur_url = ""
        self._cur_title = []
        self._cur_snippet = []

    def handle_starttag(self, tag, attrs):
        attr = dict(attrs)
        cls = attr.get("class", "")
        if tag == "a" and ("result__a" in cls or "result-link" in cls):
            url = _decode_ddg_href(attr.get("href", ""))
            if url:
                self._flush_pending()
                self._in_title_a = True
                self._cur_url = url
                self._cur_title = []
                self._cur_snippet = []
        elif tag in ("a", "div", "td", "span") and ("result__snippet" in cls or "result-snippet" in cls):
            if self._cur_url:
                self._in_snippet = True

    def handle_endtag(self, tag):
        if tag == "a" and self._in_title_a:
            self._in_title_a = False
        elif self._in_snippet and tag in ("a", "div", "td", "span"):
            self._in_snippet = False
            self._flush_pending()

    def handle_data(self, data):
        if self._in_title_a:
            self._cur_title.append(data)
        elif self._in_snippet:
            self._cur_snippet.append(data)

    def _flush_pending(self):
        if self._cur_url:
            title = " ".join("".join(self._cur_title).split())
            snippet = " ".join("".join(self._cur_snippet).split())
            self.results.append({
                "url": self._cur_url,
                "title": title or self._cur_url,
                "snippet": snippet,
                "engine": "duckduckgo",
            })
            self._cur_url = ""
            self._cur_title = []
            self._cur_snippet = []

    def close(self):
        super().close()
        self._flush_pending()


def detect_adware_flags(url, title="", text="", hagezi=None, distrust=None):
    """Return adware/PUP/tracker flags for a URL and optional extracted text."""
    flags = []
    parsed = urllib.parse.urlparse(url or "")
    host = (parsed.hostname or "").lower().rstrip(".")
    if is_blocked_host(url, hagezi=hagezi, distrust=distrust):
        flags.append("adware:blocklist")
    if host and ADWARE_HOST_RE.search(host):
        flags.append(f"adware:host({host})")
    if ADWARE_URL_RE.search(url or "") or ADWARE_URL_RE.search(title or ""):
        flags.append("adware:url-pattern")
    if text and len(ADWARE_CONTENT_RE.findall(text[:20000])) >= 2:
        flags.append("adware:content-pattern")
    return flags


def parse_query_commands(query):
    """Extract compound search operators (site:, intitle:, inurl:, filetype:, -excl, phrases)."""
    cmds = {"sites": [], "intitle": [], "inurl": [], "filetype": [], "exclude": [], "phrases": []}
    for m in OP_TOKEN_RE.finditer(query):
        op = m.group(1).lower()
        val = m.group(2).strip('"').lower()
        if op == "site":
            cmds["sites"].append(val.rstrip("."))
        elif op in cmds:
            cmds[op].append(val)
    for m in EXCL_TOKEN_RE.finditer(query):
        cmds["exclude"].append(m.group(1).strip('"').lower())
    cleaned = OP_TOKEN_RE.sub(" ", query)
    cleaned = EXCL_TOKEN_RE.sub(" ", cleaned)
    for m in QUOTED_PHRASE_RE.finditer(cleaned):
        cmds["phrases"].append(m.group(1).lower())
    return cmds


def apply_query_commands(results, cmds):
    """Enforce hard operators (site:, -exclude, filetype:) and rank-boost soft ones."""
    if not any(cmds.values()):
        return results
    hard = []
    for r in results:
        url = r.get("url", "")
        parsed = urllib.parse.urlparse(url)
        host = (parsed.hostname or "").lower().rstrip(".")
        title_low = (r.get("title") or "").lower()
        snip_low = (r.get("snippet") or "").lower()
        blob = f"{title_low} {snip_low} {url.lower()}"
        if cmds["sites"] and not any(host == s or host.endswith("." + s) for s in cmds["sites"]):
            continue
        if cmds["filetype"] and not any(parsed.path.lower().endswith("." + ft.lstrip(".")) for ft in cmds["filetype"]):
            continue
        if cmds["exclude"] and any(ex in blob for ex in cmds["exclude"]):
            continue
        boost = 0
        if cmds["intitle"] and all(t in title_low for t in cmds["intitle"]):
            boost += 2
        if cmds["inurl"] and all(u in url.lower() for u in cmds["inurl"]):
            boost += 2
        if cmds["phrases"] and all(p in blob for p in cmds["phrases"]):
            boost += 2
        hard.append((boost, r))
    hard.sort(key=lambda pair: pair[0], reverse=True)
    return [r for _, r in hard]


def vector_wall_partition(query, results, sim_threshold=0.92):
    """Separate cross-engine results in MiniLM vector space (link < > link wall)."""
    if len(results) < 2:
        return results
    sb = get_se_bridge()
    if "embed" not in sb.current_capabilities():
        return results
    head = results[:24]
    texts = [query[:500]] + [f"{r.get('title', '')} — {r.get('snippet', '')}"[:600] for r in head]
    resp = sb.rerank_task({"task": "embed_texts", "texts": texts, "kind": "document"})
    vecs = resp.get("vectors") if isinstance(resp, dict) else None
    if not isinstance(vecs, list) or len(vecs) != len(texts):
        return results
    q_vec = vecs[0]
    c_vecs = vecs[1:]

    def _dot(a, b):
        return sum(x * y for x, y in zip(a, b))

    kept = []
    kept_vecs = []
    for item, vec in zip(head, c_vecs):
        q_sim = _dot(q_vec, vec)
        max_peer = 0.0
        merged_into = None
        for k_item, k_vec in zip(kept, kept_vecs):
            sim = _dot(vec, k_vec)
            if sim > max_peer:
                max_peer = sim
            if sim >= sim_threshold and item.get("engine") != k_item.get("engine"):
                merged_into = k_item
                break
        if merged_into is not None:
            engines = merged_into["vec_wall"].setdefault("engines", [merged_into.get("engine", "")])
            eng = item.get("engine", "")
            if eng and eng not in engines:
                engines.append(eng)
            continue
        copy = dict(item)
        copy["vec_wall"] = {
            "query_sim": round(q_sim, 4),
            "max_peer_sim": round(max_peer, 4),
            "engines": [copy.get("engine", "")],
        }
        kept.append(copy)
        kept_vecs.append(vec)
    return kept + results[len(head):]


def parse_ddg_html(html_text, max_results=10):
    parser = _DDGHtmlParser()
    parser.feed(html_text or "")
    parser.close()
    return parser.results[:max_results]


def parse_bing_rss(xml_text, max_results=10):
    root = ET.fromstring(xml_text)
    out = []
    for item in root.findall(".//item"):
        title = (item.findtext("title") or "").strip()
        link = (item.findtext("link") or "").strip()
        desc = (item.findtext("description") or "").strip()
        if link.startswith(("http://", "https://")):
            out.append({
                "url": link,
                "title": title or link,
                "snippet": " ".join(desc.split()),
                "engine": "bing-rss",
            })
        if len(out) >= max_results:
            break
    return out


def _fetch_text(url, timeout=15, headers=None, max_bytes=2 * 1024 * 1024):
    sb = get_se_bridge()
    req_headers = {"Accept-Language": "en-US,en;q=0.9"}
    if headers:
        req_headers.update(headers)
    final_url, status, hdrs, data = sb.ssrf_safe_fetch(
        url, headers=req_headers, timeout=timeout, max_bytes=max_bytes
    )
    return final_url, status, hdrs, data.decode("utf-8", "replace")


def search_duckduckgo(query, max_results=10, freshness=None, news=False):
    params = {"q": query}
    df_map = {"day": "d", "week": "w", "month": "m", "year": "y"}
    if freshness in df_map:
        params["df"] = df_map[freshness]
    if news:
        params["iar"] = "news"
    qs = urllib.parse.urlencode(params)
    url = "https://html.duckduckgo.com/html/?" + qs
    try:
        _, status, _, body = _fetch_text(url, timeout=12)
        if status == 200:
            hits = parse_ddg_html(body, max_results=max_results)
            if hits:
                return hits, None
        return [], f"duckduckgo HTTP {status}"
    except Exception as e:
        return [], str(e)


def search_anysearch(query, max_results=10):
    """Query AnySearch unified search API (no API key required; shared per-IP quota)."""
    sb = get_se_bridge()
    payload = json.dumps({
        "query": query,
        "max_results": max(1, min(int(max_results), 20)),
        "format": "json",
    }).encode("utf-8")
    try:
        _, status, _, data = sb.ssrf_safe_fetch(
            "https://api.anysearch.com/v1/search",
            headers={"Content-Type": "application/json"},
            timeout=15,
            max_bytes=2 * 1024 * 1024,
            method="POST",
            body=payload,
        )
        if status != 200:
            return [], f"anysearch HTTP {status}"
        obj = json.loads(data.decode("utf-8", "replace"))
        if obj.get("code") not in (None, 0):
            return [], f"anysearch error: {obj.get('message', 'unknown')}"
        rows = (obj.get("data") or obj).get("results") or []
        hits = []
        for r in rows:
            url = (r.get("url") or "").strip()
            if not url.startswith(("http://", "https://")):
                continue
            snippet = (r.get("snippet") or r.get("content") or "").strip()
            hits.append({
                "url": url,
                "title": (r.get("title") or url).strip(),
                "snippet": " ".join(snippet.split())[:400],
                "engine": "anysearch",
            })
        return hits[:max_results], None
    except Exception as e:
        return [], str(e)


def search_bing_rss(query, max_results=10):
    url = "https://www.bing.com/search?" + urllib.parse.urlencode({"q": query, "format": "rss", "count": max_results})
    try:
        _, status, _, body = _fetch_text(url, timeout=12)
        if status != 200:
            return [], f"bing-rss HTTP {status}"
        return parse_bing_rss(body, max_results=max_results), None
    except Exception as e:
        return [], str(e)


def search_wikipedia(query, max_results=10, lang="en"):
    lang = re.sub(r"[^a-zA-Z-]", "", lang or "en")[:8] or "en"
    url = f"https://{lang}.wikipedia.org/w/api.php?" + urllib.parse.urlencode({
        "action": "query",
        "list": "search",
        "srsearch": query,
        "srlimit": min(max_results, 20),
        "format": "json",
    })
    try:
        _, status, _, body = _fetch_text(url, timeout=12)
        if status != 200:
            return [], f"wikipedia HTTP {status}"
        data = json.loads(body)
        hits = []
        for item in data.get("query", {}).get("search", []):
            title = item.get("title", "")
            snippet = re.sub(r"<[^>]+>", "", item.get("snippet", ""))
            page_url = f"https://{lang}.wikipedia.org/wiki/" + urllib.parse.quote(title.replace(" ", "_"))
            hits.append({"url": page_url, "title": title, "snippet": " ".join(snippet.split()), "engine": "wikipedia"})
        return hits[:max_results], None
    except Exception as e:
        return [], str(e)


def search_arxiv(query, max_results=10):
    url = "https://export.arxiv.org/api/query?" + urllib.parse.urlencode({
        "search_query": f"all:{query}",
        "start": 0,
        "max_results": min(max_results, 20),
    })
    try:
        _, status, _, body = _fetch_text(url, timeout=15)
        if status != 200:
            return [], f"arxiv HTTP {status}"
        ns = {"atom": "http://www.w3.org/2005/Atom"}
        root = ET.fromstring(body)
        hits = []
        for entry in root.findall("atom:entry", ns):
            title = " ".join((entry.findtext("atom:title", "", ns) or "").split())
            summary = " ".join((entry.findtext("atom:summary", "", ns) or "").split())
            link = (entry.findtext("atom:id", "", ns) or "").strip()
            if link:
                hits.append({"url": link, "title": title or link, "snippet": summary[:400], "engine": "arxiv"})
        return hits[:max_results], None
    except Exception as e:
        return [], str(e)


def search_github(query, max_results=10):
    url = "https://api.github.com/search/repositories?" + urllib.parse.urlencode({
        "q": query,
        "per_page": min(max_results, 20),
    })
    try:
        _, status, _, body = _fetch_text(url, timeout=12, headers={"Accept": "application/vnd.github+json"})
        if status != 200:
            return [], f"github HTTP {status}"
        data = json.loads(body)
        hits = []
        for repo in data.get("items", []):
            hits.append({
                "url": repo.get("html_url", ""),
                "title": repo.get("full_name", ""),
                "snippet": (repo.get("description") or "")[:300],
                "engine": "github",
            })
        return [h for h in hits if h["url"]][:max_results], None
    except Exception as e:
        return [], str(e)


def search_npm(query, max_results=10):
    url = "https://registry.npmjs.org/-/v1/search?" + urllib.parse.urlencode({
        "text": query,
        "size": min(max_results, 20),
    })
    try:
        _, status, _, body = _fetch_text(url, timeout=12)
        if status != 200:
            return [], f"npm HTTP {status}"
        data = json.loads(body)
        hits = []
        for obj in data.get("objects", []):
            pkg = obj.get("package") or {}
            pkg_url = (pkg.get("links") or {}).get("npm") or ""
            if pkg_url:
                hits.append({
                    "url": pkg_url,
                    "title": f"{pkg.get('name', '')}@{pkg.get('version', '')}",
                    "snippet": (pkg.get("description") or "")[:300],
                    "engine": "npm",
                })
        return hits[:max_results], None
    except Exception as e:
        return [], str(e)


def search_hn(query, max_results=10):
    url = "https://hn.algolia.com/api/v1/search?" + urllib.parse.urlencode({
        "query": query,
        "hitsPerPage": min(max_results, 20),
    })
    try:
        _, status, _, body = _fetch_text(url, timeout=12)
        if status != 200:
            return [], f"hacker-news HTTP {status}"
        data = json.loads(body)
        hits = []
        for h in data.get("hits", []):
            target = h.get("url") or f"https://news.ycombinator.com/item?id={h.get('objectID', '')}"
            hits.append({
                "url": target,
                "title": h.get("title") or target,
                "snippet": f"HN points={h.get('points', 0)} comments={h.get('num_comments', 0)}",
                "engine": "hacker-news",
            })
        return hits[:max_results], None
    except Exception as e:
        return [], str(e)


def search_openalex(query, max_results=10):
    url = "https://api.openalex.org/works?" + urllib.parse.urlencode({
        "search": query,
        "per-page": min(max_results, 20),
    })
    try:
        _, status, _, body = _fetch_text(url, timeout=12)
        if status != 200:
            return [], f"openalex HTTP {status}"
        data = json.loads(body)
        hits = []
        for w in data.get("results", []):
            target = w.get("doi") or w.get("id") or ""
            if target:
                hits.append({
                    "url": target,
                    "title": w.get("title") or target,
                    "snippet": f"OpenAlex year={w.get('publication_year', '')} cited_by={w.get('cited_by_count', 0)}",
                    "engine": "openalex",
                })
        return hits[:max_results], None
    except Exception as e:
        return [], str(e)


def search_stackexchange(query, max_results=10):
    url = "https://api.stackexchange.com/2.3/search/advanced?" + urllib.parse.urlencode({
        "order": "desc",
        "sort": "relevance",
        "q": query,
        "site": "stackoverflow",
        "pagesize": min(max_results, 20),
    })
    try:
        _, status, _, body = _fetch_text(url, timeout=12)
        if status != 200:
            return [], f"stackexchange HTTP {status}"
        data = json.loads(body)
        hits = []
        for item in data.get("items", []):
            link = item.get("link") or ""
            if link:
                hits.append({
                    "url": link,
                    "title": item.get("title") or link,
                    "snippet": f"score={item.get('score', 0)} answers={item.get('answer_count', 0)}",
                    "engine": "stackexchange",
                })
        return hits[:max_results], None
    except Exception as e:
        return [], str(e)


def rrf_merge(lists, max_results=10, k=60):
    """Reciprocal Rank Fusion across engine result lists, deduplicated by URL."""
    scores = {}
    items = {}
    for lst in lists:
        for idx, item in enumerate(lst):
            url = item.get("url", "")
            if not url:
                continue
            scores[url] = scores.get(url, 0.0) + 1.0 / (k + idx + 1)
            if url not in items:
                items[url] = dict(item)
    ranked = sorted(items.values(), key=lambda x: scores[x["url"]], reverse=True)
    return ranked[:max_results]


def _maybe_rerank(query, results):
    """Apply se-bridge neural/geometric reranker when models are installed."""
    if len(results) < 2:
        return results
    sb = get_se_bridge()
    if "rerank" not in sb.current_capabilities():
        return results
    cands = [f"{r.get('title', '')} — {r.get('snippet', '')}"[:800] for r in results[:32]]
    docs = [
        {
            "url": r.get("url", "")[:300],
            "host": (urllib.parse.urlparse(r.get("url", "")).hostname or "")[:120],
            "source_engine": r.get("engine", "")[:40],
        }
        for r in results[:32]
    ]
    resp = sb.rerank_task({"query": query[:500], "candidates": cands, "docs": docs})
    scores = resp.get("scores") if isinstance(resp, dict) else None
    if not isinstance(scores, list) or len(scores) != len(cands):
        return results
    head = [r for _, r in sorted(zip(scores, results[:len(cands)]), key=lambda p: p[0], reverse=True)]
    return head + results[len(cands):]


def headless_read_one(url, query="", max_chars=8000, offset=0, distill=False):
    """Fetch and extract a single web page, PDF, or YouTube transcript."""
    sb = get_se_bridge()
    url = str(url or "").strip()
    if not url.startswith(("http://", "https://")):
        raise ValueError("invalid url: must start with http:// or https://")

    yt_match = YOUTUBE_RE.search(url)
    if yt_match:
        out = sb.youtube_transcript(yt_match.group(1))
        text = out.get("transcript", "")
        title = f"YouTube transcript ({yt_match.group(1)})"
        kind = "youtube"
    elif urllib.parse.urlparse(url).path.lower().endswith(".pdf"):
        out = sb.fetch_pdf_text(url)
        text = out.get("text", "")
        title = out.get("title") or url
        kind = "pdf"
    else:
        out = sb.fetch_http_text(url, timeout=15)
        status = int(out.get("status") or 200)
        if status >= 400:
            raise RuntimeError(f"HTTP {status}")
        body = out.get("body", "")
        ctype = str(out.get("content_type") or "").lower()
        if "html" in ctype or "<html" in body[:512].lower():
            ext = sb.extract_html(body)
            text = ext.get("text", "")
            title = ext.get("title") or url
        else:
            text = body
            title = url
        kind = "html"

    if distill and query and len(text) >= 500 and "rerank" in sb.current_capabilities():
        budget = max_chars if max_chars > 0 else 4000
        resp = sb.rerank_task({"task": "distill", "query": query[:500], "text": text[:80000], "budget_chars": budget})
        if isinstance(resp, dict) and isinstance(resp.get("distilled"), str):
            text = resp["distilled"]

    total_chars = len(text)
    off = max(0, int(offset or 0))
    if max_chars and max_chars > 0:
        sliced = text[off:off + max_chars]
        next_offset = off + len(sliced) if (off + len(sliced)) < total_chars else None
    else:
        sliced = text[off:]
        next_offset = None

    hagezi = load_hagezi_set()
    distrust = load_distrust_set()
    adware_flags = detect_adware_flags(
        out.get("url", url) if isinstance(out, dict) else url,
        title=title,
        text=sliced,
        hagezi=hagezi,
        distrust=distrust,
    )
    return {
        "url": out.get("url", url) if isinstance(out, dict) else url,
        "title": title,
        "kind": kind,
        "text": sliced,
        "total_chars": total_chars,
        "offset": off,
        "next_offset": next_offset,
        "flags": adware_flags,
        "adware_flagged": bool(adware_flags),
        "untrusted": True,
    }


SUPPORTED_ENGINES = frozenset({
    "duckduckgo", "bing-rss", "anysearch", "wikipedia", "arxiv",
    "github", "npm", "hacker-news", "openalex", "stackexchange",
})
VALID_FORMATS = ("readable", "auto")
VALID_FRESHNESS = ("day", "week", "month", "year")
SCOUT_ALLOWED_KEYS = frozenset({
    "query", "engines", "exclude_engines", "max_results", "freshness",
    "news", "merge", "lang", "fetch_top", "content_chars", "format", "page", "context",
})
READ_ALLOWED_KEYS = frozenset({"url", "urls", "query", "max_chars", "offset", "distill", "format"})


def _check_unknown_keys(args, allowed, tool_name):
    if not isinstance(args, dict):
        raise ValueError(f"invalid argument: {tool_name} arguments must be an object")
    unknown = sorted(set(args.keys()) - allowed)
    if unknown:
        raise ValueError(f"invalid argument: unknown {tool_name} parameter(s): {', '.join(unknown)}")


def _require_int_range(args, key, default, lo, hi):
    if key not in args or args[key] is None:
        return default
    val = args[key]
    if isinstance(val, bool) or not isinstance(val, int):
        raise ValueError(f"invalid argument: {key} must be an integer between {lo} and {hi}")
    if val < lo or val > hi:
        raise ValueError(f"invalid argument: {key} must be between {lo} and {hi}")
    return val


def _require_bool(args, key, default=False):
    if key not in args or args[key] is None:
        return default
    val = args[key]
    if not isinstance(val, bool):
        raise ValueError(f"invalid argument: {key} must be a boolean")
    return val


def _require_enum(args, key, allowed, default=None):
    if key not in args or args[key] is None:
        return default
    val = args[key]
    if not isinstance(val, str) or val not in allowed:
        raise ValueError(f"invalid argument: {key} must be one of {', '.join(allowed)}")
    return val


def _validate_engine_list(args, key):
    if key not in args or args[key] is None:
        return None
    val = args[key]
    if not isinstance(val, list) or not all(isinstance(e, str) for e in val):
        raise ValueError(f"invalid argument: {key} must be an array of engine names")
    bad = [e for e in val if e not in SUPPORTED_ENGINES]
    if bad:
        raise ValueError(f"invalid argument: unsupported engine(s) in {key}: {', '.join(bad)}")
    return val


def headless_read(args):
    """Handle `read` tool arguments in standalone headless mode."""
    _check_unknown_keys(args, READ_ALLOWED_KEYS, "read")
    raw_urls = args.get("urls")
    raw_url = args.get("url")
    if raw_urls is not None:
        if not isinstance(raw_urls, list) or not raw_urls or len(raw_urls) > 12:
            raise ValueError("invalid argument: urls must be a list of 1-12 URLs")
        urls = [str(u).strip() if isinstance(u, str) else "" for u in raw_urls]
    elif raw_url is not None:
        if not isinstance(raw_url, str) or not raw_url.strip():
            raise ValueError("invalid argument: url must be a non-empty http(s) URL")
        urls = [raw_url.strip()]
    else:
        raise ValueError("invalid argument: urls (non-empty list) or url is required")
    for u in urls:
        if not u.startswith(("http://", "https://")):
            raise ValueError("invalid argument: each url must start with http:// or https://")

    raw_q = args.get("query")
    if raw_q is not None and (not isinstance(raw_q, str) or len(raw_q) > 500):
        raise ValueError("invalid argument: query must be a string <= 500 chars")
    query = raw_q or ""
    max_chars = _require_int_range(args, "max_chars", 8000, 0, 500000)
    offset = _require_int_range(args, "offset", 0, 0, 5000000)
    distill = _require_bool(args, "distill", False)
    fmt = _require_enum(args, "format", VALID_FORMATS, "readable")

    docs = []
    for u in urls:
        try:
            docs.append(headless_read_one(u, query=query, max_chars=max_chars, offset=offset, distill=distill))
        except Exception as e:
            docs.append({"url": u, "error": str(e), "untrusted": True})

    if fmt == "auto":
        return {"ok": True, "documents": docs}

    blocks = []
    for d in docs:
        if "error" in d:
            blocks.append(f"## {d['url']}\nError: {d['error']}")
            continue
        meta = f"(kind={d['kind']}, chars={len(d['text'])}/{d['total_chars']}"
        if d["next_offset"] is not None:
            meta += f", next_offset={d['next_offset']}"
        if d.get("flags"):
            meta += f", ADWARE_FLAGS={','.join(d['flags'])}"
        meta += ")"
        blocks.append(f"## {d['title']}\nURL: {d['url']} {meta}\n\n{d['text']}")
    return "\n\n---\n\n".join(blocks)


def headless_scout(args):
    """Handle `scout` tool arguments in standalone headless mode."""
    _check_unknown_keys(args, SCOUT_ALLOWED_KEYS, "scout")
    if not isinstance(args.get("query"), str):
        raise ValueError("invalid argument: query must be a string")
    query = validate_scout_query(args["query"])

    max_results = _require_int_range(args, "max_results", 10, 1, 20)
    engines = _validate_engine_list(args, "engines")
    exclude = set(_validate_engine_list(args, "exclude_engines") or [])
    freshness = _require_enum(args, "freshness", VALID_FRESHNESS, None)
    news = _require_bool(args, "news", False)
    merge = _require_bool(args, "merge", False)
    raw_lang = args.get("lang")
    if raw_lang is not None and (not isinstance(raw_lang, str) or not (1 <= len(raw_lang.strip()) <= 8)):
        raise ValueError("invalid argument: lang must be a 1-8 char string")
    lang = (raw_lang or "en").strip()
    fetch_top = _require_int_range(args, "fetch_top", 0, 0, 5)
    content_chars = _require_int_range(args, "content_chars", 4000, 0, 500000)
    fmt = _require_enum(args, "format", VALID_FORMATS, "readable")
    _require_int_range(args, "page", 1, 1, 10)

    engine_map = {
        "duckduckgo": lambda: search_duckduckgo(query, max_results, freshness=freshness, news=news),
        "bing-rss": lambda: search_bing_rss(query, max_results),
        "anysearch": lambda: search_anysearch(query, max_results),
        "wikipedia": lambda: search_wikipedia(query, max_results, lang=lang),
        "arxiv": lambda: search_arxiv(query, max_results),
        "github": lambda: search_github(query, max_results),
        "npm": lambda: search_npm(query, max_results),
        "hacker-news": lambda: search_hn(query, max_results),
        "openalex": lambda: search_openalex(query, max_results),
        "stackexchange": lambda: search_stackexchange(query, max_results),
    }

    lists = []
    errors = {}
    if isinstance(engines, list) and engines:
        targets = [e for e in engines if e in engine_map and e not in exclude]
        if not targets:
            raise ValueError("no supported engines selected")
        for name in targets:
            hits, err = engine_map[name]()
            if hits:
                lists.append(hits)
            if err:
                errors[name] = err
    else:
        if "duckduckgo" not in exclude:
            hits, err = engine_map["duckduckgo"]()
            if hits:
                lists.append(hits)
            if err:
                errors["duckduckgo"] = err
        if (merge or not lists) and "bing-rss" not in exclude:
            hits, err = engine_map["bing-rss"]()
            if hits:
                lists.append(hits)
            if err:
                errors["bing-rss"] = err
        if (merge or not lists) and "anysearch" not in exclude:
            hits, err = engine_map["anysearch"]()
            if hits:
                lists.append(hits)
            if err:
                errors["anysearch"] = err
        if merge and "wikipedia" not in exclude:
            hits, err = engine_map["wikipedia"]()
            if hits:
                lists.append(hits)
            if err:
                errors["wikipedia"] = err

    cmds = parse_query_commands(query)
    merged = rrf_merge(lists, max_results=max_results * 3) if lists else []
    merged = apply_query_commands(merged, cmds)
    hagezi = load_hagezi_set()
    distrust = load_distrust_set()
    filtered = [r for r in merged if not is_blocked_host(r["url"], hagezi=hagezi, distrust=distrust)]
    walled = vector_wall_partition(query, filtered)
    ranked = _maybe_rerank(query, walled)[:max_results]
    for r in ranked:
        r_flags = detect_adware_flags(r.get("url", ""), title=r.get("title", ""), text=r.get("snippet", ""), hagezi=hagezi, distrust=distrust)
        if r_flags:
            r["flags"] = r_flags
            r["adware_flagged"] = True

    inline_docs = []
    if fetch_top > 0 and ranked:
        for r in ranked[:fetch_top]:
            try:
                inline_docs.append(headless_read_one(r["url"], query=query, max_chars=content_chars))
            except Exception as e:
                inline_docs.append({"url": r["url"], "error": str(e), "untrusted": True})

    if fmt == "auto":
        return {
            "ok": True,
            "query": query,
            "commands": cmds,
            "results": ranked,
            "inline_reads": inline_docs,
            "engine_errors": errors,
        }

    lines = [f"# Search: {query}", ""]
    if not ranked:
        lines.append("No results returned.")
    for i, r in enumerate(ranked, 1):
        eng_label = "/".join((r.get("vec_wall") or {}).get("engines") or [r.get("engine", "")])
        flag_str = f" [ADWARE: {', '.join(r['flags'])}]" if r.get("flags") else ""
        lines.append(f"{i}. [{r['title']}]({r['url']}) ({eng_label}){flag_str}")
        if r.get("snippet"):
            lines.append(f"   {r['snippet']}")
    if errors:
        lines.extend(["", "Engine notes: " + "; ".join(f"{k}: {v}" for k, v in errors.items())])
    if inline_docs:
        lines.extend(["", "## Inline Extracts"])
        for d in inline_docs:
            if "error" in d:
                lines.append(f"### {d['url']}\nError: {d['error']}")
            else:
                lines.append(f"### {d['title']}\nURL: {d['url']}\n\n{d['text']}")
    return "\n".join(lines)
