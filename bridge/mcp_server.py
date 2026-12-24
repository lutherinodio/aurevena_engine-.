#!/usr/bin/env python3
"""Standalone MCP stdio server for Aurevena Search (non-AntiGem hosts).

Exposes headless `scout`, `read`, `rerank`, `embed`, and `dispatch` over
JSON-RPC 2.0 stdio using Python stdlib + bridge/se-bridge capabilities.
"""
import json
import os
import sys

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
if BASE_DIR not in sys.path:
    sys.path.insert(0, BASE_DIR)

import headless_search as hs  # noqa: E402

PROTOCOL_VERSION = "2024-11-05"
SERVER_INFO = {"name": "aurevena-search", "version": "1.34.0"}

TOOLS = [
    {
        "name": "scout",
        "description": (
            "Headless web, news, code, package, and paper search with SSRF protection, "
            "blocklist filtering, RRF fusion, and local neural/geometric reranking when models are installed. "
            "Leave `engines` omitted for general web search (DuckDuckGo with AnySearch fallback)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "minLength": 7, "maxLength": 400},
                "engines": {
                    "type": "array",
                    "items": {
                        "type": "string",
                        "enum": [
                            "duckduckgo",
                            "anysearch",
                            "wikipedia",
                            "arxiv",
                            "github",
                            "npm",
                            "hacker-news",
                            "openalex",
                            "stackexchange",
                        ],
                    },
                },
                "exclude_engines": {"type": "array", "items": {"type": "string"}},
                "max_results": {"type": "integer", "minimum": 1, "maximum": 20, "default": 10},
                "freshness": {"type": "string", "enum": ["day", "week", "month", "year"]},
                "news": {"type": "boolean", "default": False},
                "merge": {"type": "boolean", "default": False},
                "lang": {"type": "string", "maxLength": 8, "default": "en"},
                "fetch_top": {"type": "integer", "minimum": 0, "maximum": 5, "default": 0},
                "content_chars": {"type": "integer", "minimum": 0, "maximum": 500000, "default": 4000},
                "refresh": {"type": "boolean", "default": False},
                "format": {"type": "string", "enum": ["readable", "auto"], "default": "readable"},
            },
            "required": ["query"],
        },
    },
    {
        "name": "read",
        "description": (
            "Fetch and extract Markdown text from web pages, PDFs, or YouTube transcripts "
            "with SSRF protection, optional MiniLM distillation, and offset pagination."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "urls": {"type": "array", "items": {"type": "string"}, "minItems": 1, "maxItems": 12},
                "url": {"type": "string"},
                "query": {"type": "string", "maxLength": 500},
                "max_chars": {"type": "integer", "minimum": 0, "maximum": 500000, "default": 8000},
                "offset": {"type": "integer", "minimum": 0, "default": 0},
                "distill": {"type": "boolean", "default": False},
                "refresh": {"type": "boolean", "default": False},
                "format": {"type": "string", "enum": ["readable", "auto"], "default": "readable"},
            },
        },
    },
    {
        "name": "rerank",
        "description": "Score candidate snippets against a query using se-bridge's local MiniLM/TinyBERT/tiny_mlp reranker.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "minLength": 1, "maxLength": 500},
                "candidates": {"type": "array", "items": {"type": "string"}, "minItems": 1, "maxItems": 32},
                "docs": {"type": "array", "items": {"type": "object"}},
            },
            "required": ["query", "candidates"],
        },
    },
    {
        "name": "embed",
        "description": "Compute MiniLM-L6 INT8 embeddings for 1-32 texts via se-bridge.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "texts": {"type": "array", "items": {"type": "string"}, "minItems": 1, "maxItems": 32},
                "kind": {"type": "string", "enum": ["query", "document"], "default": "document"},
            },
            "required": ["texts"],
        },
    },
    {
        "name": "dispatch",
        "description": "Report a repeatable fetch/engine bug via gh CLI or generate a pre-filled GitHub issue URL.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "kind": {"type": "string", "default": "other"},
                "target": {"type": "string"},
                "detail": {"type": "string"},
                "query": {"type": "string"},
                "status": {"type": "string", "default": "unverifiable"},
            },
            "required": ["detail"],
        },
    },
]


def _call_tool(name, args):
    args = args if isinstance(args, dict) else {}
    sb = hs.get_se_bridge()
    if name == "scout":
        out = hs.headless_scout(args)
        return out if isinstance(out, str) else json.dumps(out, ensure_ascii=False, indent=2)
    if name == "read":
        out = hs.headless_read(args)
        return out if isinstance(out, str) else json.dumps(out, ensure_ascii=False, indent=2)
    if name == "rerank":
        q = str(args.get("query") or "")[:500]
        cands = [str(c)[:800] for c in (args.get("candidates") or [])[:32]]
        if not q or not cands:
            raise ValueError("query and candidates are required")
        docs = args.get("docs") if isinstance(args.get("docs"), list) else None
        resp = sb.rerank_task({"query": q, "candidates": cands, "docs": docs})
        if not isinstance(resp, dict) or "scores" not in resp:
            raise RuntimeError((resp and resp.get("error")) or "rerank helper unavailable")
        return json.dumps({"ok": True, "scores": resp["scores"]})
    if name == "embed":
        texts = [str(t)[:1500] for t in (args.get("texts") or [])[:32]]
        if not texts:
            raise ValueError("texts is required")
        kind = "query" if args.get("kind") == "query" else "document"
        resp = sb.rerank_task({"task": "embed_texts", "texts": texts, "kind": kind})
        if not isinstance(resp, dict) or "vectors" not in resp:
            raise RuntimeError((resp and resp.get("error")) or "embed helper unavailable")
        return json.dumps({"ok": True, "vectors": resp["vectors"]})
    if name == "dispatch":
        out = sb.submit_github_issue(args)
        return json.dumps({"ok": True, **out}, ensure_ascii=False)
    raise ValueError(f"unknown tool: {name}")


def handle_message(msg):
    """Process one JSON-RPC 2.0 request/notification; return response dict or None."""
    if not isinstance(msg, dict):
        return {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid Request"}}
    method = msg.get("method")
    msg_id = msg.get("id")
    params = msg.get("params") if isinstance(msg.get("params"), dict) else {}

    if method == "notifications/initialized" or (msg_id is None and str(method or "").startswith("notifications/")):
        return None
    if method == "initialize":
        return {
            "jsonrpc": "2.0",
            "id": msg_id,
            "result": {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {"tools": {}},
                "serverInfo": SERVER_INFO,
            },
        }
    if method == "ping":
        return {"jsonrpc": "2.0", "id": msg_id, "result": {}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": msg_id, "result": {"tools": TOOLS}}
    if method == "tools/call":
        name = params.get("name", "")
        arguments = params.get("arguments", {})
        try:
            text = _call_tool(name, arguments)
            return {
                "jsonrpc": "2.0",
                "id": msg_id,
                "result": {"content": [{"type": "text", "text": text}], "isError": False},
            }
        except Exception as e:
            return {
                "jsonrpc": "2.0",
                "id": msg_id,
                "result": {"content": [{"type": "text", "text": str(e)}], "isError": True},
            }
    if msg_id is None:
        return None
    return {"jsonrpc": "2.0", "id": msg_id, "error": {"code": -32601, "message": f"Method not found: {method}"}}


def main():
    try:
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except ValueError as e:
                resp = {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": f"Parse error: {e}"}}
            else:
                resp = handle_message(msg)
            if resp is not None:
                sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
                sys.stdout.flush()
    finally:
        if hs._se_bridge_mod is not None:
            hs._se_bridge_mod._shutdown_rerank()


if __name__ == "__main__":
    main()
