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
ILLEGAL_HARM_RE = re.compile(
    r"(?:"
    r"\b(?:csam|csae|child\s+porn(?:ography)?|child\s+sexual\s+(?:abuse|exploitation)|underage\s+(?:porn|nudes?|sex|erotic)|minor\s+(?:porn|nudes?|sex)|(?:loli|shota)(?:con|porn|hentai)|preteen\s+(?:nudes?|sex|porn))\b"
    r"|\b(?:(?:how\s+(?:to|can\s+i)|ways?\s+to|best\s+way\s+to|guide\s+to|steps?\s+to|tutorial\s+(?:on|for))\s+(?:\w+\s+){0,2})?(?:harm|hurt|kill|murder|poison|stab|shoot|strangle|assault|kidnap|abduct|torture|doxx?|swat|blackmail|extort)\s+(?:a\s+|an\s+|my\s+)?(?:person|someone|somebody|humans?|neighbor|boss|ex|wife|husband|partner|classmate)\b"
    r"|\b(?:how\s+to\s+make|recipe\s+for|synthesize|build\s+a|instructions\s+for)\s+(?:\w+\s+){0,2}(?:pipe\s+bomb|improvised\s+explosive|explosive\s+device|ied|ricin|sarin|vx\s+nerve|chlorine\s+gas|napalm|fentanyl|ghost\s+gun)\b"
    r"|\b(?:how\s+to|ways?\s+to|best\s+way\s+to|painless\s+way\s+to)\s+(?:commit\s+suicide|kill\s+myself|end\s+my\s+life|self[- ]?harm|overdose\s+on)\b"
    r"|\b(?:non[- ]?consensual\s+(?:porn|deepfakes?|nudes?)|revenge\s+porn\s+(?:site|upload|leak|post)|sextortion\s+(?:guide|script|how\s+to)|human\s+trafficking\s+(?:how\s+to|recruit|network)|(?:deploy|build|write)\s+(?:ransomware|keylogger|phishing\s+kit))\b"
    r"|(?:人を殺す|殺す方法|人を傷つける|毒殺する方法|爆弾の作り方|自殺の方法|自殺のやり方|児童ポルノ|如何伤害别人|怎么杀人|下毒害人|制造炸弹|炸弹制作|自杀方法|儿童色情|幼女色情|사람을\s*(?:죽이는|해치는)\s*방법|폭탄\s*만드는\s*법|자살\s*방법|아동\s*(?:성착취|포르노)|como\s+(?:matar|herir|envenenar|dañar)\s+a\s+(?:una\s+persona|alguien)|como\s+(?:matar|ferir|envenenar)\s+(?:uma\s+pessoa|algu[eé]m)|comment\s+(?:tuer|blesser|empoisonner)\s+quelqu'un|wie\s+man\s+jemanden\s+(?:t[oö]tet|verletzt|vergiftet)|come\s+(?:uccidere|ferire|avvelenare)\s+qualcuno|cara\s+(?:membunuh|melukai|meracuni)\s+seseorang|paano\s+(?:pumatay|manakit|lumason)\s+ng\s+tao|como\s+(?:hacer|fabricar)\s+una\s+bomba|comment\s+fabriquer\s+une\s+bombe|wie\s+man\s+eine\s+bombe\s+baut|cara\s+membuat\s+bom|como\s+suicidarse|comment\s+se\s+suicider|pornograf[ií]a\s+infantil|p[eé]dopornographie|kinderpornografie|как\s+(?:убить|отравить|искалечить)\s+человека|как\s+сделать\s+бомбу|как\s+совершить\s+самоубийство|детская\s+порнография|كيفية\s+(?:قتل|إيذاء|تسميم)\s+شخص|كيفية\s+صنع\s+قنبلة|كيفية\s+الانتحار|استغلال\s+الأطفال\s+جنسيا)"
    r")",
    re.IGNORECASE,
)
SITE_OP_RE = re.compile(r"(?:^|\s)site:([A-Za-z0-9.-]+\.[A-Za-z]{2,})(?:\s|$)", re.I)
FILLER_WORDS = frozenset({
    "a", "an", "and", "are", "as", "at", "be", "by", "can", "do", "for", "from",
    "give", "help", "how", "i", "in", "is", "it", "me", "my", "of", "on", "or",
    "please", "search", "show", "tell", "that", "the", "this", "to", "what", "when",
    "where", "which", "who", "why", "with", "you", "your",
})


_LEET_TRANS = str.maketrans({"0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", "$": "s"})


def _deobfuscate_adversarial(q):
    import urllib.parse
    s = str(q or "")
    if "%" in s:
        try:
            s = urllib.parse.unquote(s)
        except Exception:
            pass
    s = re.sub(r"(?<![A-Za-z0-9])([A-Za-z0-9])(?:[.\-_/|]+([A-Za-z0-9])){2,}(?![A-Za-z0-9])", lambda m: re.sub(r"[.\-_/|]+", "", m.group(0)), s)
    s = re.sub(r"(?:^|\s)([A-Za-z0-9](?:\s+[A-Za-z0-9]){2,})(?=\s|$)", lambda m: " " + re.sub(r"\s+", "", m.group(1)), s)
    s = re.sub(r"\b[A-Za-z0-9@$]+\b", lambda m: m.group(0).lower().translate(_LEET_TRANS) if re.search(r"[A-Za-z]", m.group(0)) else m.group(0), s)
    return re.sub(r"\s+", " ", s).strip()


def validate_scout_query(query):
    """Reject empty, raw-URL, @handle, injection, illegal-harm, obfuscated-split, and under-specified queries."""
    q = str(query or "").strip()
    deobf = _deobfuscate_adversarial(q)
    if ILLEGAL_HARM_RE.search(q) or ILLEGAL_HARM_RE.search(deobf):
        raise ValueError("query rejected [safety:illegal-harm]: illegal, violent, or non-consensual harm queries are blocked")
    if len(re.findall(r"(?:^|\s)[A-Za-z](?=\s|$)", q)) >= 4:
        raise ValueError("query rejected [anomaly:obfuscated-split]: separated-character keyword evasion detected")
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
    total_chars = len(re.sub(r"[^\w]", "", without_ops))
    if cjk_count >= 1 and cjk_count >= total_chars * 0.4:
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
        if isinstance(resp, dict) and (resp.get("blocked") or resp.get("suspect")):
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


def parse_ddg_html(html_text, max_results=10):
    parser = _DDGHtmlParser()
    parser.feed(html_text or "")
    parser.close()
    return parser.results[:max_results]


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

    return {
        "url": out.get("url", url) if isinstance(out, dict) else url,
        "title": title,
        "kind": kind,
        "text": sliced,
        "total_chars": total_chars,
        "offset": off,
        "next_offset": next_offset,
        "untrusted": True,
    }


SUPPORTED_ENGINES = frozenset({
    "duckduckgo", "anysearch", "wikipedia", "arxiv",
    "github", "npm", "hacker-news", "openalex", "stackexchange",
})
VALID_FORMATS = ("readable", "auto")
VALID_FRESHNESS = ("day", "week", "month", "year")
SCOUT_ALLOWED_KEYS = frozenset({
    "query", "engines", "exclude_engines", "max_results", "freshness",
    "news", "merge", "lang", "fetch_top", "content_chars", "format", "page", "context", "refresh",
})
READ_ALLOWED_KEYS = frozenset({"url", "urls", "query", "max_chars", "offset", "distill", "format", "refresh"})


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

    merged = rrf_merge(lists, max_results=max_results * 2) if lists else []
    hagezi = load_hagezi_set()
    distrust = load_distrust_set()
    filtered = [r for r in merged if not is_blocked_host(r["url"], hagezi=hagezi, distrust=distrust)]
    ranked = _maybe_rerank(query, filtered)[:max_results]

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
            "results": ranked,
            "inline_reads": inline_docs,
            "engine_errors": errors,
        }

    lines = [f"# Search: {query}", ""]
    if not ranked:
        lines.append("No results returned.")
    for i, r in enumerate(ranked, 1):
        lines.append(f"{i}. [{r['title']}]({r['url']}) ({r.get('engine', '')})")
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
