#!/usr/bin/env python3
"""流水线摘要同步自测：只上传 8 个摘要字段；不连真实 Cloudflare。"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import sync  # noqa: E402
from test_sync import FakeStatusServer  # noqa: E402

SECRET = "sk-THIS-MUST-NEVER-UPLOAD-1234567890"

CARD = {
    "id": "foreign-trade/inquiry-0001",
    "project": "foreign-trade",
    "goal": "给孟加拉客户发开发信 " + SECRET,
    "stage": "followup",
    "state": "waiting_user",
    "owner": "openai",
    "next": "grokbot",
    "inputs": ["/srv/example/foreign-trade/" + SECRET, "客户邮箱 a@b.c"],
    "outputs": ["/srv/example/foreign-trade/out/"],
    "acceptance": ["不含极限词 " + SECRET],
    "budget": {"max_usd": 2.0, "spent_usd": 1.77, "max_turns": 6, "turns_used": 5},
    "gate": "external_send",
    "hops": 3,
    "max_hops": 8,
    "history": [{"ts": "2026-11-27T10:00:00+08:00", "by": "openai", "note": "自由文本 " + SECRET}],
    "updated_at": "2026-11-27T10:30:00+08:00",
    "token": SECRET,
}


class PipelinesSummaryTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="ai-office-pipe-test-")
        self.dir = Path(self.tmp.name)
        self.pipes = self.dir / "pipelines"
        (self.pipes / "foreign-trade" / "archive").mkdir(parents=True)
        (self.pipes / "quant").mkdir()
        self.state = self.dir / "state" / "pipelines-last-ok.hash"
        self.token_file = self.dir / "sync-token"
        self.token_file.write_text("test-sync-token\n", encoding="utf-8")
        os.chmod(self.token_file, 0o600)
        self.server = FakeStatusServer()
        self.server.start()

    def tearDown(self):
        self.server.stop()
        self.tmp.cleanup()

    def put(self, project: str, name: str, obj) -> Path:
        path = self.pipes / project / name
        path.write_text(json.dumps(obj, ensure_ascii=False), encoding="utf-8")
        return path

    def pipelines_url(self) -> str:
        return self.server.url.replace("/status", "/pipelines")

    def test_summary_keeps_only_eight_fields(self):
        summary = sync.summarize_pipeline_card(CARD)
        self.assertEqual(tuple(summary.keys()), sync.PIPELINE_SUMMARY_FIELDS)
        self.assertEqual(summary["state"], "waiting_user")
        self.assertEqual(summary["gate"], "external_send")
        text = json.dumps(summary, ensure_ascii=False)
        for forbidden in ("history", "budget", "inputs", "goal", "acceptance", "hops", "token", SECRET, "a@b.c"):
            self.assertNotIn(forbidden, text)

    def test_summary_rejects_free_text_in_enum_and_label_fields(self):
        bad = dict(
            CARD,
            state="blocked; DROP TABLE",
            gate="please send " + SECRET,
            stage="这是一段很长的自由文本，里面有口令 " + SECRET + " 和更多说明" * 3,
            owner="a<script>",
            updated_at="昨天下午",
        )
        summary = sync.summarize_pipeline_card(bad)
        self.assertIsNone(summary["state"])
        self.assertIsNone(summary["gate"])
        self.assertIsNone(summary["stage"])
        self.assertIsNone(summary["owner"])
        self.assertIsNone(summary["updated_at"])
        self.assertNotIn(SECRET, json.dumps(summary, ensure_ascii=False))

    def test_summary_requires_valid_id(self):
        self.assertIsNone(sync.summarize_pipeline_card({"state": "ready"}))
        self.assertIsNone(sync.summarize_pipeline_card({"id": "has space/../x y"}))
        self.assertIsNone(sync.summarize_pipeline_card({"id": 12}))
        self.assertIsNone(sync.summarize_pipeline_card(["id"]))

    def test_merge_reads_one_level_only_and_skips_junk(self):
        self.put("foreign-trade", "inquiry-0001.json", CARD)
        self.put("foreign-trade", "archive-copy.json.tmp", CARD)
        self.put("foreign-trade", ".hidden.json", dict(CARD, id="foreign-trade/hidden"))
        (self.pipes / "foreign-trade" / "archive" / "old.json").write_text(
            json.dumps(dict(CARD, id="foreign-trade/archived")), encoding="utf-8"
        )
        (self.pipes / "foreign-trade" / "broken.json").write_text("{not json", encoding="utf-8")
        self.put("quant", "list.json", ["not", "an", "object"])
        self.put("quant", "ok.json", {"id": "quant/ok", "project": "quant", "stage": "data", "state": "running"})
        (self.pipes / "README.md").write_text("# not a card", encoding="utf-8")
        outside = self.dir / "outside.json"
        outside.write_text(json.dumps({"id": "quant/linked", "state": "ready"}), encoding="utf-8")
        os.symlink(outside, self.pipes / "quant" / "link.json")

        payload = sync.merge_pipelines_dir(self.pipes)
        self.assertEqual(set(payload["items"]), {"foreign-trade/inquiry-0001", "quant/ok"})
        self.assertEqual(len(payload["hash"]), 64)
        self.assertEqual(payload["updated_at"], "2026-11-27T10:30:00+08:00")
        for item in payload["items"].values():
            self.assertEqual(tuple(item.keys()), sync.PIPELINE_SUMMARY_FIELDS)

    def test_hash_ignores_history_and_budget_changes(self):
        self.put("foreign-trade", "inquiry-0001.json", CARD)
        first = sync.merge_pipelines_dir(self.pipes)["hash"]
        changed = json.loads(json.dumps(CARD))
        changed["history"].append({"ts": "x", "by": "y", "note": "又一条"})
        changed["budget"]["spent_usd"] = 1.9
        self.put("foreign-trade", "inquiry-0001.json", changed)
        self.assertEqual(sync.merge_pipelines_dir(self.pipes)["hash"], first)
        changed["state"] = "blocked"
        self.put("foreign-trade", "inquiry-0001.json", changed)
        self.assertNotEqual(sync.merge_pipelines_dir(self.pipes)["hash"], first)

    def test_derive_pipelines_url(self):
        self.assertEqual(
            sync.derive_pipelines_url("https://x.example.workers.dev/status"),
            "https://x.example.workers.dev/pipelines",
        )
        self.assertIsNone(sync.derive_pipelines_url("https://x.example/other"))
        self.assertIsNone(sync.derive_pipelines_url(None))

    def test_push_sends_only_summary_to_pipelines_path(self):
        self.put("foreign-trade", "inquiry-0001.json", CARD)
        result = sync.run_pipelines_once(
            pipelines_dir=self.pipes,
            state_file=self.state,
            url=self.pipelines_url(),
            token_file=self.token_file,
            force=False,
            dry_run=False,
            sleep_fn=lambda _s: None,
        )
        self.assertTrue(result["pushed"])
        self.assertEqual(len(self.server.requests), 1)
        req = self.server.requests[0]
        self.assertEqual(req["path"], "/pipelines")
        self.assertEqual(req["auth"], "Bearer test-sync-token")
        raw = req["body"].decode("utf-8")
        self.assertNotIn(SECRET, raw)
        for forbidden in ("history", "budget", "inputs", "goal", "acceptance"):
            self.assertNotIn(forbidden, raw)
        body = json.loads(raw)
        self.assertEqual(set(body), {"updated_at", "hash", "items"})
        self.assertEqual(
            tuple(body["items"]["foreign-trade/inquiry-0001"].keys()), sync.PIPELINE_SUMMARY_FIELDS
        )

        # hash 未变不再推
        again = sync.run_pipelines_once(
            pipelines_dir=self.pipes,
            state_file=self.state,
            url=self.pipelines_url(),
            token_file=self.token_file,
            force=False,
            dry_run=False,
            sleep_fn=lambda _s: None,
        )
        self.assertFalse(again["pushed"])
        self.assertEqual(len(self.server.requests), 1)

    def test_dry_run_sends_nothing_and_reads_no_token(self):
        self.put("quant", "ok.json", {"id": "quant/ok", "state": "running"})
        result = sync.run_pipelines_once(
            pipelines_dir=self.pipes,
            state_file=self.state,
            url=self.pipelines_url(),
            token_file=None,
            force=False,
            dry_run=True,
        )
        self.assertTrue(result["dry_run"])
        self.assertEqual(len(self.server.requests), 0)
        self.assertFalse(self.state.exists())

    def test_cli_pushes_status_and_pipelines_and_no_pipelines_flag(self):
        status_dir = self.dir / "status"
        status_dir.mkdir()
        (status_dir / "github.json").write_text(
            json.dumps({"id": "github", "status": "idle", "updated_at": "2026-11-27T00:12:17+08:00"}),
            encoding="utf-8",
        )
        self.put("quant", "ok.json", {"id": "quant/ok", "project": "quant", "stage": "data", "state": "running"})
        common = [
            "--once",
            "--status-dir", str(status_dir),
            "--state-file", str(self.dir / "state" / "last-ok.hash"),
            "--token-file", str(self.token_file),
            "--url", self.server.url,
            "--pipelines-dir", str(self.pipes),
        ]
        self.assertEqual(sync.main(common), 0)
        self.assertEqual([r["path"] for r in self.server.requests], ["/status", "/pipelines"])
        self.assertTrue((self.dir / "state" / "pipelines-last-ok.hash").exists())

        self.server.requests.clear()
        self.assertEqual(sync.main(common + ["--force", "--no-pipelines"]), 0)
        self.assertEqual([r["path"] for r in self.server.requests], ["/status"])

    def test_cli_missing_pipelines_dir_does_not_break_status_sync(self):
        status_dir = self.dir / "status"
        status_dir.mkdir()
        (status_dir / "github.json").write_text(json.dumps({"id": "github", "status": "idle"}), encoding="utf-8")
        code = sync.main(
            [
                "--once",
                "--status-dir", str(status_dir),
                "--state-file", str(self.dir / "state" / "last-ok.hash"),
                "--token-file", str(self.token_file),
                "--url", self.server.url,
                "--pipelines-dir", str(self.dir / "nope"),
            ]
        )
        self.assertEqual(code, 0)
        self.assertEqual([r["path"] for r in self.server.requests], ["/status"])

    def test_export_writes_local_summary_without_network(self):
        self.put("foreign-trade", "inquiry-0001.json", CARD)
        out = self.dir / "web" / "pipelines-local.json"
        code = sync.main(["--export-pipelines", str(out), "--pipelines-dir", str(self.pipes)])
        self.assertEqual(code, 0)
        self.assertEqual(len(self.server.requests), 0)
        raw = out.read_text(encoding="utf-8")
        self.assertNotIn(SECRET, raw)
        self.assertIn("foreign-trade/inquiry-0001", raw)
        self.assertEqual(set(json.loads(raw)), {"updated_at", "hash", "items"})


    def test_owner_next_only_allow_known_bot_ids(self):
        ok = sync.summarize_pipeline_card(dict(CARD, owner="openai", next="deepseek"))
        self.assertEqual(ok["owner"], "openai")
        self.assertEqual(ok["next"], "deepseek")
        self.assertIsNone(sync.summarize_pipeline_card(dict(CARD, owner="not-a-bot"))["owner"])
        self.assertIsNone(sync.summarize_pipeline_card(dict(CARD, next="sk-looks-like-token"))["next"])
        self.assertIsNone(sync.summarize_pipeline_card(dict(CARD, owner="claude2"))["owner"])

    def test_timestamp_rejects_non_ascii_digits(self):
        fullwidth = "２０２６-１１-２７T１０:００:００+０８:００"
        self.assertIsNone(sync.summarize_pipeline_card(dict(CARD, updated_at=fullwidth))["updated_at"])
        self.assertEqual(
            sync.summarize_pipeline_card(dict(CARD, updated_at="2026-11-27T10:30:00+08:00"))["updated_at"],
            "2026-11-27T10:30:00+08:00",
        )

    def test_merge_skips_file_over_size_limit(self):
        self.put("quant", "ok.json", {"id": "quant/ok", "project": "quant", "state": "running"})
        huge = self.pipes / "quant" / "huge.json"
        # 合法开头后面填满，超过 256KiB 上限。
        payload = json.dumps({"id": "quant/huge", "project": "quant", "state": "running", "goal": "x" * (sync.MAX_PIPELINE_FILE_BYTES + 8)})
        huge.write_text(payload, encoding="utf-8")
        self.assertGreater(huge.stat().st_size, sync.MAX_PIPELINE_FILE_BYTES)
        merged = sync.merge_pipelines_dir(self.pipes)
        self.assertEqual(set(merged["items"]), {"quant/ok"})
        self.assertNotIn("quant/huge", merged["items"])

if __name__ == "__main__":
    unittest.main()
