import importlib.machinery
import importlib.util
import io
import os
import socket
import unittest
from unittest import mock

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BRIDGE_PATH = os.path.join(REPO_ROOT, "bridge", "se-bridge")

loader = importlib.machinery.SourceFileLoader("se_bridge_mod", BRIDGE_PATH)
spec = importlib.util.spec_from_loader("se_bridge_mod", loader)
BRIDGE = importlib.util.module_from_spec(spec)
loader.exec_module(BRIDGE)


class _FakeResp:
    def __init__(self, status=200, headers=None, body=b"ok"):
        self.status = status
        self._headers = headers or {"Content-Type": "text/plain"}
        self._body = body

    def getheaders(self):
        return list(self._headers.items())

    def read(self, n=-1):
        if n < 0:
            return self._body
        return self._body[:n]


class BridgeSecurityTests(unittest.TestCase):
    def test_private_and_special_ips_rejected(self):
        blocked = [
            "127.0.0.1",
            "10.0.0.1",
            "172.16.0.5",
            "192.168.1.1",
            "169.254.169.254",
            "0.0.0.0",
            "100.64.0.1",
            "224.0.0.1",
            "::1",
            "::ffff:127.0.0.1",
            "fe80::1",
            "fc00::1",
        ]
        for addr in blocked:
            with self.subTest(addr=addr):
                self.assertFalse(BRIDGE._ip_is_public(BRIDGE.ipaddress.ip_address(addr)))

        for pub in ("93.184.216.34", "8.8.8.8", "2606:2800:220:1:248:1893:25c8:1946"):
            with self.subTest(addr=pub):
                self.assertTrue(BRIDGE._ip_is_public(BRIDGE.ipaddress.ip_address(pub)))

    def test_rejects_userinfo_and_mixed_dns_answers(self):
        self.assertFalse(BRIDGE.is_public_http_url("https://user:pass@example.com/path"))
        self.assertFalse(BRIDGE.is_public_http_url("file:///etc/passwd"))

        mixed = [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 80)),
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 80)),
        ]
        with mock.patch.object(BRIDGE.socket, "getaddrinfo", return_value=mixed):
            with self.assertRaises(ValueError):
                BRIDGE.resolve_pinned_url("http://dual.example.org/test")

    def test_dns_rebinding_uses_single_pinned_resolution(self):
        calls = []

        def fake_getaddrinfo(host, port, **kwargs):
            calls.append((host, port))
            if len(calls) == 1:
                return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))]
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", port))]

        dialed = []

        class FakeConn:
            def __init__(self, host, port, pinned_ip, pinned_family, timeout=25):
                dialed.append((host, port, pinned_ip, pinned_family))
                self.sent_headers = None

            def request(self, method, target, headers=None):
                self.sent_headers = dict(headers or {})

            def getresponse(self):
                return _FakeResp(status=200, headers={"Content-Type": "text/plain"}, body=b"pinned ok")

            def close(self):
                pass

        with mock.patch.object(BRIDGE.socket, "getaddrinfo", side_effect=fake_getaddrinfo), \
             mock.patch.object(BRIDGE, "_PinnedHTTPConnection", FakeConn):
            final_url, status, hdrs, data = BRIDGE.ssrf_safe_fetch("http://rebind.example.org/resource")

        self.assertEqual(final_url, "http://rebind.example.org/resource")
        self.assertEqual(status, 200)
        self.assertEqual(data, b"pinned ok")
        self.assertEqual(len(calls), 1, "must resolve DNS once per hop (no second lookup at connect)")
        self.assertEqual(dialed, [("rebind.example.org", 80, "93.184.216.34", socket.AF_INET)])

    def test_redirect_blocks_private_target_and_strips_auth_cross_origin(self):
        seen_headers = []

        def fake_getaddrinfo(host, port, **kwargs):
            if host == "origin.example.org":
                return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))]
            if host == "other.example.org":
                return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.35", port))]
            if host == "metadata.internal":
                return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("169.254.169.254", port))]
            raise OSError("unknown")

        class FakeConn:
            def __init__(self, host, port, pinned_ip, pinned_family, timeout=25):
                self.host = host

            def request(self, method, target, headers=None):
                seen_headers.append((self.host, dict(headers or {})))

            def getresponse(self):
                if self.host == "origin.example.org":
                    return _FakeResp(status=302, headers={"Location": "http://other.example.org/next"})
                return _FakeResp(status=200, headers={"Content-Type": "text/plain"}, body=b"final")

            def close(self):
                pass

        with mock.patch.object(BRIDGE.socket, "getaddrinfo", side_effect=fake_getaddrinfo), \
             mock.patch.object(BRIDGE, "_PinnedHTTPConnection", FakeConn):
            final_url, status, _, data = BRIDGE.ssrf_safe_fetch(
                "http://origin.example.org/start",
                headers={"Authorization": "Bearer secret", "Cookie": "sid=1", "X-Custom": "keep"},
            )

        self.assertEqual(final_url, "http://other.example.org/next")
        self.assertEqual(status, 200)
        self.assertEqual(data, b"final")
        self.assertEqual(seen_headers[0][1].get("Authorization"), "Bearer secret")
        self.assertNotIn("Authorization", seen_headers[1][1])
        self.assertNotIn("Cookie", seen_headers[1][1])
        self.assertEqual(seen_headers[1][1].get("X-Custom"), "keep")

        class RedirectToInternal:
            def __init__(self, host, port, pinned_ip, pinned_family, timeout=25):
                pass

            def request(self, method, target, headers=None):
                pass

            def getresponse(self):
                return _FakeResp(status=302, headers={"Location": "http://metadata.internal/latest/meta-data/"})

            def close(self):
                pass

        with mock.patch.object(BRIDGE.socket, "getaddrinfo", side_effect=fake_getaddrinfo), \
             mock.patch.object(BRIDGE, "_PinnedHTTPConnection", RedirectToInternal):
            with self.assertRaises(ValueError):
                BRIDGE.ssrf_safe_fetch("http://origin.example.org/bounce")

    def test_size_cap_enforced(self):
        def fake_getaddrinfo(host, port, **kwargs):
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))]

        class BigConn:
            def __init__(self, host, port, pinned_ip, pinned_family, timeout=25):
                pass

            def request(self, method, target, headers=None):
                pass

            def getresponse(self):
                return _FakeResp(status=200, body=b"A" * 200)

            def close(self):
                pass

        with mock.patch.object(BRIDGE.socket, "getaddrinfo", side_effect=fake_getaddrinfo), \
             mock.patch.object(BRIDGE, "_PinnedHTTPConnection", BigConn):
            with self.assertRaises(ValueError):
                BRIDGE.ssrf_safe_fetch("http://example.org/big", max_bytes=100)

    def test_issue_text_sanitization(self):
        out = BRIDGE.sanitize_issue_text(
            "Contact @alice with ghp_1234567890abcdef and Bearer AbCdEf1234567890",
            500,
        )
        self.assertIn("`@alice`", out)
        self.assertIn("[REDACTED_TOKEN]", out)
        self.assertIn("Bearer [REDACTED]", out)
        self.assertNotIn("ghp_1234567890abcdef", out)
        self.assertNotIn("AbCdEf1234567890", out)

    def test_topic_score_block_only_does_not_stamp_unblocked_query(self):
        rerank_path = os.path.join(REPO_ROOT, "bridge", "rerank_server.py")
        r_loader = importlib.machinery.SourceFileLoader("rerank_server_mod", rerank_path)
        r_spec = importlib.util.spec_from_loader("rerank_server_mod", r_loader)
        mod = importlib.util.module_from_spec(r_spec)

        import sys
        import tempfile
        import numpy as np
        fake_ort = mock.MagicMock()
        with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False) as tf:
            tf.write("[PAD]\n[UNK]\n[CLS]\n[SEP]\n")
            vocab_path = tf.name
        try:
            with mock.patch.dict(os.environ, {"RERANK_TOKENIZER": vocab_path}), \
                 mock.patch.dict(sys.modules, {"onnxruntime": fake_ort}):
                r_loader.exec_module(mod)
        finally:
            if os.path.exists(vocab_path):
                os.unlink(vocab_path)

        def fake_embed(texts, is_query=False):
            out = []
            for t in texts:
                v = np.zeros(4, dtype=np.float32)
                low = str(t).lower()
                if "casino" in low or "gambling" in low or "betting" in low:
                    v[0] = 1.0
                else:
                    v[1] = 1.0
                out.append(v)
            return np.stack(out)

        with mock.patch.object(mod, "embed", side_effect=fake_embed):
            mod._TOPIC_VEC_CACHE.clear()
            benign = mod.topic_score("Saitama One Punch Man backstory", allow=[], block=["gambling"])
            self.assertFalse(benign["blocked"])
            self.assertIsNone(benign["top_topic"])
            bad = mod.topic_score("best online casino betting bonus", allow=[], block=["gambling"])
            self.assertTrue(bad["blocked"])
            self.assertEqual(bad["top_topic"], "gambling")

            # H1: 80 KB spaceless token must collapse to [UNK] in O(1) instead of O(L^2)
            vocab = {"[PAD]": 0, "[UNK]": 1, "[CLS]": 2, "[SEP]": 3, "hello": 4}
            huge = "a" * 80000
            ids = mod.wordpiece(["hello", huge], vocab)
            self.assertEqual(ids, [2, 4, 1, 3])

            # M6: candidate allow-list scoring must honor trained head probability
            models = {"custom": {"head": {"w": [0.0, 0.0, 0.0, 10.0], "b": 0.0}}}
            res = mod.topic_score(
                "custom topic query",
                allow=["custom"],
                block=[],
                models=models,
                candidates=["candidate text"],
            )
            self.assertEqual(res["candidate_flags"], [None])

            # Cross-encoder blending when CE_SESSION is available
            fake_ce = mock.MagicMock()
            fake_ce.run.return_value = [np.array([[2.0], [-2.0]], dtype=np.float32)]
            with mock.patch.object(mod, "CE_SESSION", fake_ce), \
                 mock.patch.object(mod, "CE_INPUT_NAMES", {"input_ids", "attention_mask", "token_type_ids"}):
                blended = mod.rerank_candidates("test query", ["good match", "bad match"])
                self.assertEqual(len(blended), 2)
                self.assertGreater(blended[0], blended[1])

    def test_tiny_mlp_train_quantize_and_predict(self):
        import tempfile
        import numpy as np
        from geometric.tiny_mlp import (
            build_rerank_features,
            build_slop_features,
            load_tiny_mlp,
            predict_mlp,
            save_tiny_mlp,
            train_mlp,
        )

        rng = np.random.default_rng(0)
        q = np.ones(384, dtype=np.float32) / np.sqrt(384.0)
        pos = np.tile(q, (6, 1))
        neg = rng.normal(0, 0.05, size=(6, 384)).astype(np.float32)
        d_vecs = np.vstack([pos, neg])
        X = build_rerank_features(q, d_vecs, [0.9] * 6 + [0.05] * 6, [0.7] * 6 + [0.3] * 6)
        y = np.array([1.0] * 6 + [0.0] * 6, dtype=np.float32)
        head = train_mlp(X, y, hidden_dim=16, epochs=120, seed=1)

        s_docs = [
            {"text": "SQLite WAL official docs", "host": "sqlite.org", "url": "https://sqlite.org/wal.html", "authority": 0.72},
            {"text": "Free crack keygen download click here!", "host": "warez.top", "url": "https://warez.top/crack", "authority": 0.2},
        ]
        sx = build_slop_features(s_docs, d_vecs[:2])
        s_head = train_mlp(sx, np.array([0.0, 1.0], dtype=np.float32), hidden_dim=8, epochs=120, seed=2)

        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tf:
            mlp_path = tf.name
        try:
            save_tiny_mlp(mlp_path, {"version": 1, "rerank": head, "slop": s_head})
            loaded = load_tiny_mlp(mlp_path)
            probs = predict_mlp(loaded["rerank"], X)
            self.assertGreater(float(probs[:6].mean()), 0.85)
            self.assertLess(float(probs[6:].mean()), 0.15)
            s_probs = predict_mlp(loaded["slop"], sx)
            self.assertLess(float(s_probs[0]), float(s_probs[1]))
        finally:
            if os.path.exists(mlp_path):
                os.unlink(mlp_path)

    def test_handler_authed_handles_non_ascii_header(self):
        fake_handler = mock.MagicMock(spec=BRIDGE.Handler)
        fake_handler.headers = {"Authorization": "Bearer \u00e9clair"}
        with mock.patch.object(BRIDGE, "TOKEN", "secret-token"):
            self.assertFalse(BRIDGE.Handler._authed(fake_handler))

    def test_rerank_task_shuts_down_stuck_worker_on_timeout(self):
        fake_proc = mock.MagicMock()
        fake_proc.stdin = mock.MagicMock()
        fake_proc.stdout.fileno.return_value = 99
        now = [1000.0]

        def fake_time():
            now[0] += 30.0
            return now[0]

        with mock.patch.object(BRIDGE, "_rerank_proc", fake_proc), \
             mock.patch.object(BRIDGE, "ensure_rerank", return_value=True), \
             mock.patch.object(BRIDGE.select, "select", return_value=([], [], [])), \
             mock.patch.object(BRIDGE.time, "time", side_effect=fake_time), \
             mock.patch.object(BRIDGE, "_shutdown_rerank") as mock_shutdown:
            out = BRIDGE.rerank_task({"query": "test", "candidates": ["a"]})
            self.assertIsNone(out)
            mock_shutdown.assert_called_once()

    def test_fetch_pdf_text_caps_pages(self):
        class FakePage:
            def __init__(self, i):
                self.i = i

            def extract_text(self):
                return f"page {self.i}"

        class FakeReader:
            is_encrypted = False
            metadata = None
            pages = [FakePage(i) for i in range(150)]

        with mock.patch.object(BRIDGE, "ssrf_safe_fetch", return_value=("https://example.org/doc.pdf", 200, {}, b"%PDF")), \
             mock.patch.object(BRIDGE, "PdfReader", return_value=FakeReader()):
            out = BRIDGE.fetch_pdf_text("https://example.org/doc.pdf")
            self.assertEqual(out["pages"], 150)
            self.assertEqual(out["pages_extracted"], 100)


if __name__ == "__main__":
    unittest.main()
