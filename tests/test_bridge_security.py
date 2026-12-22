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


if __name__ == "__main__":
    unittest.main()
