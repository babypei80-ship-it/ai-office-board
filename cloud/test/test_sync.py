#!/usr/bin/env python3
"""sync.py 本地自测：不连真实 Cloudflare。"""

from __future__ import annotations

import json
import os
import stat
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import sync  # noqa: E402


GITHUB = {
    "id": "github",
    "name": "GitHub发布官",
    "role": "GitHub发布",
    "model": "Grok Bot",
    "status": "waiting",
    "task": "等用户确认推送",
    "updated_at": "2026-11-27T00:12:17+08:00",
}
INSTABOX = {
    "id": "instabox",
    "name": "服务器管家",
    "role": "服务器与托管管理",
    "model": "",
    "status": "idle",
    "task": "等待正式任务",
    "updated_at": "2026-11-26T23:20:32+08:00",
}


class FakeStatusServer:
    def __init__(self):
        self.requests = []
        self.status_code = 200
        self.response_body = b'{"ok":true,"written":true}'
        self.fail_times = 0
        parent = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                return

            def do_PUT(self):
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length)
                record = {
                    "path": self.path,
                    "auth": self.headers.get("Authorization"),
                    "ua": self.headers.get("User-Agent"),
                    "ctype": self.headers.get("Content-Type"),
                    "body": body,
                }
                parent.requests.append(record)
                if parent.fail_times > 0:
                    parent.fail_times -= 1
                    self.send_response(503)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(b'{"error":"unavailable"}')
                    return
                self.send_response(parent.status_code)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(parent.response_body)

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    @property
    def url(self) -> str:
        host, port = self.httpd.server_address
        return f"http://127.0.0.1:{port}/status"

    def start(self):
        self.thread.start()

    def stop(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=2)


class SyncTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="ai-office-sync-test-")
        self.dir = Path(self.tmp.name)
        self.status_dir = self.dir / "status"
        self.status_dir.mkdir()
        self.state_file = self.dir / "state" / "last-ok.hash"
        self.token_file = self.dir / "sync-token"
        self.token_file.write_text("test-sync-token\n", encoding="utf-8")
        os.chmod(self.token_file, 0o600)
        self.server = FakeStatusServer()
        self.server.start()

    def tearDown(self):
        self.server.stop()
        self.tmp.cleanup()

    def write_json(self, name: str, obj, *, raw: bytes | None = None) -> Path:
        path = self.status_dir / name
        if raw is not None:
            path.write_bytes(raw)
        else:
            path.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")
        return path

    def run_sync(self, **kwargs):
        opts = dict(
            status_dir=self.status_dir,
            state_file=self.state_file,
            url=self.server.url,
            token_file=self.token_file,
            force=False,
            dry_run=False,
            max_attempts=3,
            sleep_fn=lambda _s: None,
        )
        opts.update(kwargs)
        return sync.run_once(**opts)

    def test_merge_stable_hash_and_latest_updated_at(self):
        self.write_json("github.json", GITHUB)
        self.write_json("instabox.json", INSTABOX)
        payload = sync.merge_status_dir(self.status_dir)
        self.assertEqual(set(payload["items"]), {"github", "instabox"})
        self.assertEqual(payload["updated_at"], GITHUB["updated_at"])
        self.assertEqual(len(payload["hash"]), 64)

        # 键顺序变化不应影响 hash
        self.write_json(
            "github.json",
            {k: GITHUB[k] for k in sorted(GITHUB.keys(), reverse=True)},
        )
        again = sync.merge_status_dir(self.status_dir)
        self.assertEqual(again["hash"], payload["hash"])

    def test_ignore_tmp_hidden_and_skip_bad_json(self):
        self.write_json("github.json", GITHUB)
        self.write_json("instabox.json.tmp", INSTABOX)
        self.write_json(".secret.json", INSTABOX)
        (self.status_dir / "notes.txt").write_text("nope", encoding="utf-8")
        self.write_json("broken.json", None, raw=b"{this is not json")
        self.write_json("noid.json", {"name": "x", "status": "idle"})
        payload = sync.merge_status_dir(self.status_dir)
        self.assertEqual(set(payload["items"]), {"github"})
        self.assertIn("github", payload["items"])

    def test_hash_unchanged_does_not_push(self):
        self.write_json("github.json", GITHUB)
        first = self.run_sync()
        self.assertTrue(first["pushed"])
        self.assertEqual(len(self.server.requests), 1)
        second = self.run_sync()
        self.assertFalse(second["pushed"])
        self.assertEqual(len(self.server.requests), 1)
        self.assertEqual(self.state_file.read_text(encoding="utf-8").strip(), first["hash"])

    def test_hash_change_and_force_push(self):
        self.write_json("github.json", GITHUB)
        self.run_sync()
        changed = dict(GITHUB, task="新任务")
        self.write_json("github.json", changed)
        second = self.run_sync()
        self.assertTrue(second["pushed"])
        self.assertEqual(len(self.server.requests), 2)

        third = self.run_sync(force=True)
        self.assertTrue(third["pushed"])
        self.assertEqual(len(self.server.requests), 3)

    def test_dry_run_prints_no_request_and_skips_token(self):
        self.write_json("github.json", GITHUB)
        # dry-run 即使口令文件权限不对也不该去读、更不该发请求
        os.chmod(self.token_file, 0o644)
        result = self.run_sync(dry_run=True)
        self.assertTrue(result["dry_run"])
        self.assertFalse(result["pushed"])
        self.assertEqual(len(self.server.requests), 0)
        self.assertFalse(self.state_file.exists())

    def test_token_permission_must_be_600(self):
        self.write_json("github.json", GITHUB)
        os.chmod(self.token_file, 0o644)
        with self.assertRaises(RuntimeError) as ctx:
            self.run_sync()
        self.assertIn("600", str(ctx.exception))
        self.assertEqual(len(self.server.requests), 0)

        os.chmod(self.token_file, 0o777)
        with self.assertRaises(RuntimeError):
            self.run_sync()
        self.assertEqual(len(self.server.requests), 0)

        os.chmod(self.token_file, 0o600)
        result = self.run_sync()
        self.assertTrue(result["pushed"])
        self.assertEqual(len(self.server.requests), 1)

    def test_put_payload_and_headers_to_local_server(self):
        self.write_json("github.json", GITHUB)
        self.write_json("instabox.json", INSTABOX)
        result = self.run_sync()
        self.assertTrue(result["pushed"])
        self.assertEqual(len(self.server.requests), 1)
        req = self.server.requests[0]
        self.assertEqual(req["path"], "/status")
        self.assertEqual(req["auth"], "Bearer test-sync-token")
        self.assertEqual(req["ua"], "ai-office-sync/1.0")
        self.assertIn("application/json", req["ctype"])
        body = json.loads(req["body"].decode("utf-8"))
        self.assertEqual(set(body["items"]), {"github", "instabox"})
        self.assertEqual(body["hash"], result["hash"])
        self.assertEqual(body["updated_at"], GITHUB["updated_at"])

    def test_retry_on_http_error_then_success(self):
        self.write_json("github.json", GITHUB)
        self.server.fail_times = 2
        result = self.run_sync(max_attempts=3, sleep_fn=lambda _s: None)
        self.assertTrue(result["pushed"])
        self.assertEqual(len(self.server.requests), 3)

    def test_cli_once_dry_run_and_perm_exit_code(self):
        self.write_json("github.json", GITHUB)
        code = sync.main(
            [
                "--once",
                "--dry-run",
                "--status-dir",
                str(self.status_dir),
                "--state-file",
                str(self.state_file),
                "--token-file",
                str(self.token_file),
                "--url",
                self.server.url,
            ]
        )
        self.assertEqual(code, 0)
        self.assertEqual(len(self.server.requests), 0)

        os.chmod(self.token_file, 0o644)
        code = sync.main(
            [
                "--once",
                "--force",
                "--status-dir",
                str(self.status_dir),
                "--state-file",
                str(self.state_file),
                "--token-file",
                str(self.token_file),
                "--url",
                self.server.url,
            ]
        )
        self.assertEqual(code, 2)
        self.assertEqual(len(self.server.requests), 0)

    def test_does_not_read_default_cloudflare_token_path(self):
        """dry-run 使用默认 token 路径字符串，但不得去打开它。"""
        self.write_json("github.json", GITHUB)
        # 不传 token_file 且 dry-run，run_once 不应尝试读取默认路径。
        result = sync.run_once(
            status_dir=self.status_dir,
            state_file=self.state_file,
            url=self.server.url,
            token_file=None,
            force=False,
            dry_run=True,
        )
        self.assertTrue(result["dry_run"])
        self.assertEqual(sync.DEFAULT_TOKEN_FILE, os.path.expanduser("~/cloudflare/sync-token"))


class CliLoopSmokeTest(unittest.TestCase):
    def test_loop_stops_on_interrupt_after_one_cycle(self):
        with tempfile.TemporaryDirectory() as tmp:
            status_dir = Path(tmp) / "status"
            status_dir.mkdir()
            (status_dir / "github.json").write_text(
                json.dumps(GITHUB, ensure_ascii=False), encoding="utf-8"
            )
            state_file = Path(tmp) / "hash"
            token_file = Path(tmp) / "token"
            token_file.write_text("test-sync-token\n", encoding="utf-8")
            os.chmod(token_file, 0o600)

            calls = {"n": 0}
            real_run = sync.run_once

            def wrapped(**kwargs):
                calls["n"] += 1
                result = {
                    "pushed": False,
                    "dry_run": True,
                    "hash": "x",
                    "payload": {"hash": "x", "items": {}},
                }
                raise KeyboardInterrupt

            orig = sync.run_once
            sync.run_once = lambda **kwargs: wrapped(**kwargs)
            try:
                code = sync.main(
                    [
                        "--loop",
                        "--interval",
                        "0.01",
                        "--dry-run",
                        "--status-dir",
                        str(status_dir),
                        "--state-file",
                        str(state_file),
                        "--token-file",
                        str(token_file),
                        "--url",
                        "http://127.0.0.1:9/status",
                    ]
                )
                self.assertEqual(code, 0)
                self.assertEqual(calls["n"], 1)
            finally:
                sync.run_once = orig


if __name__ == "__main__":
    unittest.main()
