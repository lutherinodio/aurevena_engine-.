import json
import os
import subprocess
import sys
import unittest
from unittest import mock

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BRIDGE_DIR = os.path.join(REPO_ROOT, "bridge")
if BRIDGE_DIR not in sys.path:
    sys.path.insert(0, BRIDGE_DIR)

import headless_search as hs  # noqa: E402
import mcp_server  # noqa: E402


class TestMcpServerProtocol(unittest.TestCase):
    def test_initialize_and_tools_list(self):
        init_resp = mcp_server.handle_message({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
        self.assertEqual(init_resp["id"], 1)
        self.assertEqual(init_resp["result"]["serverInfo"]["name"], "aurevena-search")
        self.assertIn("tools", init_resp["result"]["capabilities"])

        notif = mcp_server.handle_message({"jsonrpc": "2.0", "method": "notifications/initialized"})
        self.assertIsNone(notif)

        list_resp = mcp_server.handle_message({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
        names = [t["name"] for t in list_resp["result"]["tools"]]
        self.assertEqual(names, ["scout", "read", "rerank", "embed", "dispatch"])

    def test_unknown_method_and_unknown_tool(self):
        bad_method = mcp_server.handle_message({"jsonrpc": "2.0", "id": 3, "method": "nope"})
        self.assertEqual(bad_method["error"]["code"], -32601)

        bad_tool = mcp_server.handle_message({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {"name": "nonexistent", "arguments": {}},
        })
        self.assertTrue(bad_tool["result"]["isError"])

    def test_stdio_roundtrip_subprocess(self):
        payload = "\n".join([
            json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}),
            json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}),
            json.dumps({"jsonrpc": "2.0", "id": 2, "method": "ping"}),
            json.dumps({"jsonrpc": "2.0", "id": 3, "method": "tools/list"}),
        ]) + "\n"
        proc = subprocess.run(
            [sys.executable, os.path.join(BRIDGE_DIR, "mcp_server.py")],
            input=payload,
            text=True,
            capture_output=True,
            timeout=15,
            check=True,
        )
        lines = [json.loads(line) for line in proc.stdout.strip().splitlines() if line.strip()]
        self.assertEqual([x["id"] for x in lines], [1, 2, 3])
        self.assertEqual(lines[1]["result"], {})
        self.assertEqual(len(lines[2]["result"]["tools"]), 5)


class TestHeadlessSearch(unittest.TestCase):
    def test_parse_ddg_html_and_decode_uddg(self):
        html = (
            '<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa">Alpha Doc</a>'
            '<a class="result__snippet">First snippet here.</a></div>'
            '<div class="result"><a class="result__a" href="https://example.org/b">Beta Doc</a>'
            '<div class="result__snippet">Second snippet.</div></div>'
        )
        hits = hs.parse_ddg_html(html, max_results=5)
        self.assertEqual(len(hits), 2)
        self.assertEqual(hits[0]["url"], "https://example.com/a")
        self.assertEqual(hits[0]["title"], "Alpha Doc")
        self.assertEqual(hits[0]["snippet"], "First snippet here.")
        self.assertEqual(hits[1]["url"], "https://example.org/b")

    def test_parse_bing_rss_and_rrf_merge(self):
        rss = (
            "<rss><channel>"
            "<item><title>One</title><link>https://a.example/1</link><description>Desc 1</description></item>"
            "<item><title>Two</title><link>https://b.example/2</link><description>Desc 2</description></item>"
            "</channel></rss>"
        )
        hits = hs.parse_bing_rss(rss, max_results=5)
        self.assertEqual(len(hits), 2)
        merged = hs.rrf_merge([hits, [hits[1]]], max_results=5)
        self.assertEqual(merged[0]["url"], "https://b.example/2")

    def test_blocklist_parent_domain_matching(self):
        self.assertTrue(hs.is_blocked_host("https://sub.ad.bad.example/path", hagezi={"bad.example"}, distrust=set()))
        self.assertTrue(hs.is_blocked_host("https://spam.example/x", hagezi=set(), distrust={"spam.example"}))
        self.assertFalse(hs.is_blocked_host("https://docs.python.org/3/", hagezi={"bad.example"}, distrust=set()))

    def test_scout_falls_back_to_bing_rss_and_filters_blocked(self):
        rss = (
            "<rss><channel>"
            "<item><title>Good</title><link>https://docs.python.org/3/</link><description>Official docs</description></item>"
            "<item><title>Blocked</title><link>https://tracker.bad.example/</link><description>Tracker</description></item>"
            "</channel></rss>"
        ).encode("utf-8")

        def fake_fetch(url, headers=None, timeout=15, max_bytes=2097152):
            if "duckduckgo.com" in url:
                return url, 202, {}, b"<html>blocked</html>"
            return url, 200, {}, rss

        sb = hs.get_se_bridge()
        with mock.patch.object(sb, "ssrf_safe_fetch", side_effect=fake_fetch), \
             mock.patch.object(hs, "load_hagezi_set", return_value={"bad.example"}), \
             mock.patch.object(hs, "load_distrust_set", return_value=set()), \
             mock.patch.object(hs, "_maybe_rerank", side_effect=lambda q, r: r):
            out = hs.headless_scout({"query": "python docs", "format": "auto"})
        self.assertTrue(out["ok"])
        self.assertEqual([r["url"] for r in out["results"]], ["https://docs.python.org/3/"])
        self.assertIn("duckduckgo", out["engine_errors"])

    def test_read_pagination_and_youtube_routing(self):
        sb = hs.get_se_bridge()
        html_doc = f"<html><head><title>Ex</title></head><body><p>{'A' * 25}</p></body></html>"
        with mock.patch.object(
            sb,
            "fetch_http_text",
            return_value={"ok": True, "url": "https://example.com", "status": 200, "content_type": "text/html", "body": html_doc},
        ):
            page1 = hs.headless_read({"url": "https://example.com", "max_chars": 10, "offset": 0, "format": "auto"})
            self.assertEqual(page1["documents"][0]["title"], "Ex")
            self.assertEqual(page1["documents"][0]["text"], "A" * 10)
            self.assertEqual(page1["documents"][0]["next_offset"], 10)
            page2 = hs.headless_read({"url": "https://example.com", "max_chars": 20, "offset": 10, "format": "auto"})
            self.assertEqual(page2["documents"][0]["text"], "A" * 15)
            self.assertIsNone(page2["documents"][0]["next_offset"])

        with mock.patch.object(sb, "youtube_transcript", return_value={"ok": True, "transcript": "hello world", "lang": "en"}) as yt:
            yt_out = hs.headless_read({"url": "https://youtu.be/dQw4w9WgXcQ", "format": "auto"})
            yt.assert_called_once_with("dQw4w9WgXcQ")
            self.assertEqual(yt_out["documents"][0]["kind"], "youtube")
            self.assertEqual(yt_out["documents"][0]["text"], "hello world")

    def test_validate_scout_query_and_anysearch_parser(self):
        for bad in ("hi", "https://example.com", "@alice", "aaaaaaa", "please help me"):
            with self.assertRaises(ValueError):
                hs.validate_scout_query(bad)
        self.assertEqual(hs.validate_scout_query("python asyncio"), "python asyncio")

        for bad_scout in (
            {"query": "python asyncio", "format": "json"},
            {"query": "python asyncio", "freshness": "decade"},
            {"query": "python asyncio", "max_results": 99},
            {"query": "python asyncio", "max_results": True},
            {"query": "python asyncio", "engines": ["bogus"]},
            {"query": "python asyncio", "bogus_key": 1},
            {"query": "python asyncio", "fetch_top": -1},
            {"query": "python asyncio", "merge": "yes"},
        ):
            with self.assertRaises(ValueError):
                hs.headless_scout(bad_scout)

        for bad_read in (
            {"url": "ftp://example.com"},
            {"urls": ["https://example.com"] * 13},
            {"url": "https://example.com", "format": "html"},
            {"url": "https://example.com", "max_chars": -5},
            {"url": "https://example.com", "distill": "yes"},
            {"url": "https://example.com", "unknown": 1},
        ):
            with self.assertRaises(ValueError):
                hs.headless_read(bad_read)

        sb = hs.get_se_bridge()
        payload = json.dumps({
            "code": 0,
            "data": {"results": [{"title": "Asyncio", "url": "https://docs.python.org/3/library/asyncio.html", "snippet": "Concurrency"}]},
        }).encode("utf-8")
        with mock.patch.object(sb, "ssrf_safe_fetch", return_value=("https://api.anysearch.com/v1/search", 200, {}, payload)):
            hits, err = hs.search_anysearch("python asyncio", max_results=5)
        self.assertIsNone(err)
        self.assertEqual(hits[0]["engine"], "anysearch")
        self.assertEqual(hits[0]["url"], "https://docs.python.org/3/library/asyncio.html")

    def test_compound_commands_vector_wall_and_adware_flags(self):
        cmds = hs.parse_query_commands('site:python.org intitle:asyncio filetype:html -deprecated "event loop"')
        self.assertEqual(cmds["sites"], ["python.org"])
        self.assertEqual(cmds["intitle"], ["asyncio"])
        self.assertEqual(cmds["filetype"], ["html"])
        self.assertEqual(cmds["exclude"], ["deprecated"])
        self.assertEqual(cmds["phrases"], ["event loop"])

        sample = [
            {"url": "https://docs.python.org/3/library/asyncio-task.html", "title": "Coroutines", "snippet": "tasks"},
            {"url": "https://docs.python.org/3/library/asyncio.html", "title": "asyncio event loop", "snippet": "good"},
            {"url": "https://docs.python.org/3/library/old.html", "title": "asyncio deprecated", "snippet": "event loop"},
            {"url": "https://other.org/asyncio.html", "title": "asyncio event loop", "snippet": "wrong site"},
        ]
        kept = hs.apply_query_commands(sample, cmds)
        # Hard filters drop other.org and -deprecated; intitle:/phrase boost asyncio.html first without starving results
        self.assertEqual(
            [r["url"] for r in kept],
            [
                "https://docs.python.org/3/library/asyncio.html",
                "https://docs.python.org/3/library/asyncio-task.html",
            ],
        )

        # Vector wall deduplicates cross-engine near-identical vectors
        sb = hs.get_se_bridge()
        vecs = [
            [1.0, 0.0],  # query
            [0.95, 0.312],  # engine A hit
            [0.95, 0.312],  # engine B duplicate
            [0.0, 1.0],     # distinct engine B hit
        ]
        results = [
            {"url": "https://a.example/1", "title": "A", "snippet": "x", "engine": "duckduckgo"},
            {"url": "https://b.example/1", "title": "A dup", "snippet": "x", "engine": "anysearch"},
            {"url": "https://b.example/2", "title": "B", "snippet": "y", "engine": "anysearch"},
        ]
        with mock.patch.object(sb, "current_capabilities", return_value=["embed"]), \
             mock.patch.object(sb, "rerank_task", return_value={"vectors": vecs}):
            walled = hs.vector_wall_partition("query", results, sim_threshold=0.92)
        self.assertEqual(len(walled), 2)
        self.assertEqual(walled[0]["vec_wall"]["engines"], ["duckduckgo", "anysearch"])

        # Adware flags
        flags = hs.detect_adware_flags("https://dl.softonic.com/adclick?x=1", text="Enable notifications to continue. Click allow to verify.")
        self.assertTrue(any("softonic.com" in f for f in flags))
        self.assertIn("adware:url-pattern", flags)
        self.assertIn("adware:content-pattern", flags)


class TestCuplivoStreamableHttp(unittest.TestCase):
    def test_http_mcp_endpoint_and_cuplivo_config(self):
        import io
        from http.server import ThreadingHTTPServer
        import threading
        import urllib.request
        import urllib.error

        sb = hs.get_se_bridge()
        old_tok = sb.TOKEN
        sb.TOKEN = "test-cuplivo-token"
        server = ThreadingHTTPServer(("127.0.0.1", 0), sb.Handler)
        port = server.server_address[1]
        t = threading.Thread(target=server.serve_forever, daemon=True)
        t.start()
        try:
            base = f"http://127.0.0.1:{port}/mcp"
            # 401 without bearer token
            req_unauth = urllib.request.Request(base, data=b'{"jsonrpc":"2.0","id":1,"method":"ping"}', method="POST")
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(req_unauth, timeout=5)
            self.assertEqual(ctx.exception.code, 401)

            # 200 initialize with bearer token
            headers = {"Authorization": "Bearer test-cuplivo-token", "Content-Type": "application/json"}
            req_init = urllib.request.Request(
                base,
                data=b'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}',
                headers=headers,
                method="POST",
            )
            with urllib.request.urlopen(req_init, timeout=5) as resp:
                self.assertEqual(resp.status, 200)
                body = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(body["result"]["serverInfo"]["name"], "aurevena-search")

            # 202 on notification
            req_notif = urllib.request.Request(
                base,
                data=b'{"jsonrpc":"2.0","method":"notifications/initialized"}',
                headers=headers,
                method="POST",
            )
            with urllib.request.urlopen(req_notif, timeout=5) as resp:
                self.assertEqual(resp.status, 202)

            # 204 on DELETE
            req_del = urllib.request.Request(base, headers={"Authorization": "Bearer test-cuplivo-token"}, method="DELETE")
            with urllib.request.urlopen(req_del, timeout=5) as resp:
                self.assertEqual(resp.status, 204)

            # 204 on OPTIONS CORS preflight
            req_opt = urllib.request.Request(base, method="OPTIONS")
            with urllib.request.urlopen(req_opt, timeout=5) as resp:
                self.assertEqual(resp.status, 204)
                self.assertEqual(resp.headers.get("Access-Control-Allow-Origin"), "*")

            # REST /scout (400 on anomalous query, 200 on valid mocked query)
            rest_scout = f"http://127.0.0.1:{port}/scout"
            with self.assertRaises(urllib.error.HTTPError) as ctx_bad:
                urllib.request.urlopen(
                    urllib.request.Request(rest_scout, data=b'{"query":"hi"}', headers=headers, method="POST"),
                    timeout=5,
                )
            self.assertEqual(ctx_bad.exception.code, 400)

            with mock.patch.object(hs, "headless_scout", return_value={"ok": True, "query": "python asyncio", "results": []}):
                with urllib.request.urlopen(
                    urllib.request.Request(rest_scout, data=b'{"query":"python asyncio","format":"auto"}', headers=headers, method="POST"),
                    timeout=5,
                ) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertTrue(json.loads(resp.read().decode("utf-8"))["ok"])

            # REST /read
            rest_read = f"http://127.0.0.1:{port}/read"
            with mock.patch.object(hs, "headless_read", return_value="## Ex\nhello"):
                with urllib.request.urlopen(
                    urllib.request.Request(rest_read, data=b'{"url":"https://example.com"}', headers=headers, method="POST"),
                    timeout=5,
                ) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertEqual(json.loads(resp.read().decode("utf-8"))["text"], "## Ex\nhello")
        finally:
            sb.TOKEN = old_tok
            server.shutdown()
            server.server_close()

    def test_cuplivo_plugin_manifest_valid(self):
        manifest_path = os.path.join(REPO_ROOT, "plugin.json")
        self.assertTrue(os.path.exists(manifest_path))
        with open(manifest_path, "r", encoding="utf-8") as f:
            manifest = json.load(f)
        self.assertEqual(manifest["schema"], 1)
        self.assertEqual(manifest["runtime"], "js")
        self.assertLessEqual(len(manifest["id"]), 64)
        for desc in manifest["description"].values():
            self.assertLessEqual(len(desc), 80)
        self.assertTrue(os.path.exists(os.path.join(REPO_ROOT, manifest["entry"])))
        self.assertTrue(os.path.exists(os.path.join(REPO_ROOT, manifest["icon"])))
        self.assertIn("tools", manifest["capabilities"])
        self.assertIn("http", manifest["capabilities"])
        self.assertIn("storage", manifest["capabilities"])
        tool_names = [t["name"] for t in manifest["tools"]]
        self.assertEqual(tool_names, ["scout", "read", "configure_bridge"])


if __name__ == "__main__":
    unittest.main()
