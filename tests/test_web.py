"""HTML 接口与偏好的最小回归，仅使用合成数据库。"""
from datetime import date
from contextlib import closing
import json
from pathlib import Path
import shutil
import sqlite3
from threading import Event
import time
import unittest
from unittest.mock import patch

import pandas as pd

from tests import test_core as fixtures
from analysis.basic import chat_history
from analysis.text_stats import text_statistics
from core.errors import UserError
from core.messages import conversation_table
from web.preferences import Preferences
from web.server import create_app
from web.service import Service
from core.workspace import file_hash, raw_databases, read_manifest, save_manifest
from core.decrypt import check_integrity


class WebTests(unittest.TestCase):
    def setUp(self):
        fixture = fixtures.CoreTests()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        self.root = fixture.root / "workspace"
        self.enterContext(patch("core.workspace.WORKSPACE_ROOT", self.root))
        plain = self.root / "active" / "decrypted"
        plain.mkdir(parents=True)
        for path in fixture.make_messages():
            shutil.copyfile(path, plain / path.name)
        with sqlite3.connect(plain / "contact.db") as connection:
            connection.execute("CREATE TABLE contact(username TEXT, nick_name TEXT, remark TEXT, local_type INTEGER)")
            connection.execute("INSERT INTO contact VALUES ('synthetic_user','测试名字','测试备注',1)")
        connection.close()
        manifest = {"source": str(fixture.root / "synthetic_self_abcd" / "db_storage"), "version": "4.1.13.65",
                    "created_at": "2026-09-20T12:00:00", "decrypted": {p.name: "fixture" for p in plain.iterdir()}}
        metadata = self.root / "active" / "metadata"
        metadata.mkdir()
        (metadata / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        with patch("web.service.detect_version", return_value="4.1.13.65"):
            self.service = Service(self.root)
        self.service._activate(verify=False)
        self.app = create_app(self.service, initialize=False)
        self.client = self.app.test_client()

    def test_analysis_and_local_interfaces(self):
        self.assertEqual(self.client.get("/api/health").get_json(), {"app": "wxchat-analysis"})
        contacts = self.client.get("/api/contacts").get_json()["contacts"]
        self.assertEqual(contacts[0]["label"], "测试备注 - 测试名字 - synthetic_user")
        self.assertEqual((contacts[0]["display_name"], contacts[0]["nick_name"], contacts[0]["wechat_id"]),
                         ("测试备注", "测试名字", "synthetic_user"))
        self.assertTrue(contacts[0]["has_messages"])
        self.assertEqual(contacts[0]["last_message_time"], "2026-09-02T01:00:00")
        response = self.client.post("/api/analysis", json={"username": "synthetic_user"})
        self.assertEqual(response.status_code, 200)
        result = response.get_json()
        self.assertEqual((result["metrics"]["total"], result["metrics"]["mine"], result["metrics"]["other"]), (4, 2, 2))
        self.assertEqual(result["longest"][0]["字符数"], 800)
        self.assertEqual(sum(result["charts"]["daily"]["counts"]["总计"]), 4)
        self.assertEqual(sum(map(sum, result["charts"]["hourly"]["hours"])), 4)
        self.assertEqual(result["charts"]["daily"]["bounds"][1], "2026-09-02T23:59:59.999")
        response = self.client.post("/api/analysis", json={"username": "synthetic_user", "global": {"start": "2026-09-02", "end": "2026-09-02"}})
        self.assertEqual(response.get_json()["metrics"]["total"], 2)
        empty = self.client.post("/api/analysis", json={"username": "synthetic_user", "global": {"start": "2020-01-01", "end": "2020-01-02"}}).get_json()
        self.assertEqual(empty["metrics"]["total"], 0)
        self.assertEqual(self.client.get("/api/status", headers={"Host": "external.example"}).status_code, 403)
        self.assertEqual(self.client.put("/api/preferences", json={}, headers={"Origin": "https://external.example"}).status_code, 403)
        self.assertNotIn("keys", self.client.get("/api/status").get_json()["active"])
        self.assertEqual(self.client.get("/").status_code, 200)

    def test_history_uses_calendar_order_and_exact_milestone_dates(self):
        dates = ([date(2024, 2, 29)] * 9_000 + [date(2023, 12, 31)] * 999
                 + [date(2024, 1, 1)] + [date(2025, 1, 1)] * 40_000)
        history = chat_history(pd.DataFrame({"date": dates}))
        self.assertEqual(history["days"]["2024-02-29"], 9_000)
        self.assertEqual([item["date"] for item in history["milestones"]],
                         ["2023-12-31", "2024-01-01", "2024-02-29", "2025-01-01"])
        self.assertEqual(chat_history(pd.DataFrame({"date": []}))["days"], {})

    def test_day_details_do_not_tokenize_or_change_full_history(self):
        def query(**kwargs):
            return self.client.post("/api/analysis", json={"username": "synthetic_user", **kwargs})

        with patch("web.service.text_statistics") as tokenize:
            first = query(day="2026-09-01").get_json()
            self.assertEqual(first["metrics"], {"total": 2, "mine": 1, "other": 1})
            self.assertEqual(first["characters"]["total"], {"chinese_chars": 2, "all_chars": 3})
            self.assertEqual(first["hours"], [0] * 22 + [2, 0])
            self.assertEqual({row["消息类型"] for row in first["types"]}, {"文字", "图片"})
            second = query(day="2026-09-02").get_json()
            self.assertEqual(second["characters"]["other"]["all_chars"], 800)
            self.assertEqual(second["hours"][:2], [1, 1])
            self.assertNotIn("长文字", str(second))
            self.assertEqual(query(day="2020-01-01").get_json()["metrics"]["total"], 0)
            self.assertEqual(query(day="2026-02-30").status_code, 400)
            tokenize.assert_not_called()
        filtered = query(**{"global": {"start": "2026-09-02", "end": "2026-09-02"}}).get_json()
        self.assertEqual(filtered["history"]["days"], {"2026-09-01": 2, "2026-09-02": 2})
        self.assertEqual(filtered["history"]["milestones"][0], {"target": 1, "date": "2026-09-01"})
        self.assertIsNone(filtered["history"]["milestones"][1]["date"])
        self.assertEqual(filtered["text_stats"]["total"]["all_chars"], 805)

    def test_cumulative_chart_does_not_reset_when_dates_change(self):
        initial = self.client.post("/api/analysis", json={"username": "synthetic_user"}).get_json()
        chart = initial["charts"]["cumulative"]
        self.assertEqual(chart["counts"], {"我": [1, 2], "对方": [1, 2], "总计": [2, 4]})
        self.assertEqual(chart["counts"]["总计"][-1], initial["available"]["count"])
        narrowed = self.client.post("/api/analysis", json={
            "username": "synthetic_user", "global": {"start": "2026-09-02", "end": "2026-09-02"},
        }).get_json()
        self.assertEqual(narrowed["metrics"]["total"], 2)
        self.assertEqual(narrowed["charts"]["cumulative"]["counts"]["总计"], [4])
        independent = self.client.post("/api/analysis", json={
            "username": "synthetic_user", "global": {"start": "2026-09-02", "end": "2026-09-02"},
            "charts": {"cumulative": {"start": "2026-09-01", "end": "2026-09-06"}},
        }).get_json()
        self.assertEqual(independent["charts"]["daily"]["count"], 2)
        self.assertEqual(independent["charts"]["cumulative"], chart)
        after = self.client.post("/api/analysis", json={
            "username": "synthetic_user", "charts": {"cumulative": {"start": "2026-09-05", "end": "2026-09-06"}},
        }).get_json()["charts"]["cumulative"]
        self.assertIsNone(after["bounds"])
        self.assertEqual(after["count"], 0)

    def test_text_stats_ignore_dates_and_invalidate_with_message_cache(self):
        with patch("web.service.text_statistics", wraps=text_statistics) as calculate:
            first = self.client.post("/api/analysis", json={"username": "synthetic_user"}).get_json()
            expected = first["text_stats"]
            self.assertEqual(expected["total"]["all_chars"], 805)
            narrowed = self.client.post("/api/analysis", json={
                "username": "synthetic_user", "global": {"start": "2026-09-01", "end": "2026-09-01"},
                "charts": {"daily": {"start": "2020-01-01", "end": "2020-01-02"}},
            }).get_json()
            self.assertEqual(narrowed["metrics"]["total"], 2)
            self.assertEqual(narrowed["text_stats"], expected)
            empty_dates = self.client.post("/api/analysis", json={
                "username": "synthetic_user", "global": {"start": "2020-01-01", "end": "2020-01-02"},
            }).get_json()
            self.assertEqual(empty_dates["metrics"]["total"], 0)
            self.assertEqual(empty_dates["text_stats"], expected)
            self.assertEqual(calculate.call_count, 1)

            # 副本数据发生变化后，沿用已有版本检查，重新加载消息及文字统计。
            plain = self.root / "active" / "decrypted" / "message_0.db"
            with sqlite3.connect(plain) as connection:
                connection.execute(f'UPDATE "{conversation_table("synthetic_user")}" SET message_content = ? WHERE local_id = 1', ("新增文字",))
            with patch("web.service.validate_workspace") as validate:
                updated = self.client.post("/api/analysis", json={"username": "synthetic_user"}).get_json()
            validate.assert_called_once()
            self.assertEqual(calculate.call_count, 2)
            self.assertEqual(updated["text_stats"]["total"]["all_chars"], 806)

            contacts = self.service.contacts()
            with patch.object(self.service, "contacts", return_value=contacts + [{"username": "synthetic_empty"}]):
                second = self.client.post("/api/analysis", json={"username": "synthetic_empty"}).get_json()
                self.assertEqual(second["text_stats"]["total"]["all_chars"], 0)
                self.client.post("/api/analysis", json={"username": "synthetic_user"})
            self.assertEqual(calculate.call_count, 4)

    def test_four_independent_preferences_and_restart(self):
        payload = {"remember": dict.fromkeys(("theme", "contact", "dates", "viewports"), True),
                   "theme": "dark", "username": "synthetic_user",
                   "dates": {name: {"start": "2026-09-01", "end": "2026-09-02"} for name in ("global", "cumulative")},
                   "viewports": {name: ["2026-09-01", "2026-09-02T23:59:59.999"] for name in ("daily", "cumulative")}}
        self.assertEqual(self.client.put("/api/preferences", json=payload).status_code, 200)
        saved = Preferences(self.root / "preferences.json").read()
        account = saved["accounts"][self.service.active_info["account"]]
        self.assertEqual(saved["theme"], "dark")
        self.assertEqual(account["selected_contact"], "synthetic_user")
        self.assertEqual(account["views"]["synthetic_user"]["dates"], payload["dates"])
        self.assertEqual(account["views"]["synthetic_user"]["viewports"], payload["viewports"])
        payload["remember"].update(theme=False, dates=False)
        self.client.put("/api/preferences", json=payload)
        saved = self.service.preferences.read()
        self.assertNotIn("theme", saved)
        view = saved["accounts"][self.service.active_info["account"]]["views"]["synthetic_user"]
        self.assertNotIn("dates", view)
        self.assertIn("viewports", view)
        (self.root / "preferences.json").write_text("{broken", encoding="utf-8")
        self.assertIn("warning", self.service.preferences.read())

    def test_following_and_contact_list_preferences_survive_restart(self):
        flags = dict.fromkeys(("theme", "contact", "dates", "viewports"), False)
        follows = {"global": True, "daily": False, "cumulative": True, "hourly": True, "heatmap": False}
        payload = {"remember": flags, "username": "synthetic_user", "follow_latest": follows,
                   "contact_list": {"only_with_messages": False, "sort": "name"}}
        response = self.client.put("/api/preferences", json=payload)
        self.assertEqual(response.status_code, 200)
        restarted = Preferences(self.root / "preferences.json").read()
        view = restarted["accounts"][self.service.active_info["account"]]["views"]["synthetic_user"]
        self.assertEqual(view["follow_latest"], follows)
        self.assertNotIn("dates", view)
        self.assertEqual(restarted["contact_list"], payload["contact_list"])
        self.client.put("/api/words/ignored", json={"word": "测试", "ignored": True})
        self.client.put("/api/preferences", json=payload)
        self.assertEqual(Preferences(self.root / "preferences.json").read()["ignored_words"], ["测试"])

    def test_ignore_and_restore_backfill_top_ten_without_retokenizing(self):
        vocabulary = ["word" + chr(ord("a") + i) for i in range(15)]
        content = " ".join(word for i, word in enumerate(vocabulary) for _ in range(15 - i))
        plain = self.root / "active" / "decrypted" / "message_0.db"
        with closing(sqlite3.connect(plain)) as connection:
            connection.execute(f'UPDATE "{conversation_table("synthetic_user")}" SET message_content = ? WHERE local_id = 1', (content,))
            connection.commit()
        self.service._activate(verify=False)
        with patch("web.service.text_statistics", wraps=text_statistics) as calculate:
            initial = self.client.post("/api/analysis", json={"username": "synthetic_user"}).get_json()["text_stats"]
            top = initial["words"][0]["词语"]
            self.assertNotIn("_word_counters", initial)
            self.assertEqual(self.client.put("/api/words/ignored", json={"word": top, "ignored": True}).status_code, 200)
            hidden = self.client.post("/api/analysis", json={"username": "synthetic_user"}).get_json()["text_stats"]
            self.assertEqual(len(hidden["words"]), 10)
            self.assertNotIn(top, {item["词语"] for item in hidden["words"]})
            self.assertEqual(hidden["total"], initial["total"])
            self.assertEqual(Preferences(self.root / "preferences.json").read()["ignored_words"], [top])
            self.client.put("/api/words/ignored", json={"word": top, "ignored": False})
            restored = self.client.post("/api/analysis", json={"username": "synthetic_user"}).get_json()["text_stats"]
            self.assertEqual(restored, initial)
            self.assertEqual(calculate.call_count, 1)

    def test_single_task_and_failed_refresh_keeps_active(self):
        entered, release = Event(), Event()
        def fail(version, progress):
            entered.set()
            release.wait(5)
            raise UserError("合成更新失败")
        with patch("web.service.refresh_workspace", side_effect=fail):
            response = self.client.post("/api/tasks", json={"action": "refresh"})
            self.assertEqual(response.status_code, 202)
            self.assertTrue(entered.wait(2))
            try:
                self.assertEqual(self.client.post("/api/tasks", json={"action": "refresh"}).status_code, 409)
                self.assertEqual(self.client.post("/api/analysis", json={"username": "synthetic_user"}).status_code, 409)
            finally:
                release.set()
            for _ in range(100):
                if not self.service.tasks.busy:
                    break
                time.sleep(.01)
        self.assertEqual(self.service.tasks.snapshot()["state"], "failed")
        self.assertTrue(self.service.active_info["valid"])
        self.assertEqual(self.client.post("/api/analysis", json={"username": "synthetic_user"}).get_json()["metrics"]["total"], 4)

    def test_full_verify_task_runs_forced_validation(self):
        with patch("web.service.validate_workspace") as validate:
            response = self.client.post("/api/tasks", json={"action": "verify"})
            self.assertEqual(response.status_code, 202)
            for _ in range(200):
                if not self.service.tasks.busy:
                    break
                time.sleep(.01)
        self.assertEqual(self.service.tasks.snapshot()["state"], "complete")
        self.assertTrue(self.service.active_info["valid"])
        validate.assert_called_once()
        self.assertTrue(validate.call_args.kwargs.get("force"))

    def test_copy_extract_decrypt_end_to_end_preserves_preferences_and_source(self):
        source = Path(self.service.active_info["source"])
        (source / "contact").mkdir(parents=True)
        (source / "message").mkdir()
        for plain in (self.root / "active" / "decrypted").glob("*.db"):
            folder = "contact" if plain.name == "contact.db" else "message"
            shutil.copyfile(plain, source / folder / plain.name)
        before = {str(path.relative_to(source)): file_hash(path) for path in source.rglob("*.db")}
        self.service.preferences.save({"remember": {"theme": True, "contact": False, "dates": False, "viewports": False}, "theme": "dark"}, "")
        keys = {name: b"M" * 32 for name in ("contact.db", "message_0.db", "message_1.db")}
        def decrypt_fixture(pending, progress):
            manifest = read_manifest(pending)
            hashes = {}
            for name, raw in raw_databases(pending).items():
                plain = pending / "decrypted" / name
                shutil.copyfile(raw, plain)
                check_integrity(plain)
                hashes[name] = file_hash(plain)
            manifest.update(stage="ready", decrypted=hashes)
            save_manifest(pending, manifest)
        def run(action):
            response = self.client.post("/api/tasks", json={"action": action, "source": str(source), "version": "4.1.13.65"})
            self.assertEqual(response.status_code, 202)
            for _ in range(200):
                if not self.service.tasks.busy:
                    break
                time.sleep(.01)
            self.assertEqual(self.service.tasks.snapshot()["state"], "complete")
        with patch("web.service.verify_key", side_effect=lambda key, _: len(key) == 32), patch("web.service.extract_keys", return_value=keys), patch("web.service.decrypt_workspace", side_effect=decrypt_fixture):
            run("copy")
            self.assertFalse(any(self.service.pending_info["keys"].values()))
            run("extract")
            self.assertTrue(all(self.service.pending_info["keys"].values()))
            run("decrypt")
        self.assertEqual(self.service.preferences.read()["theme"], "dark")
        self.assertTrue((self.root / "previous").exists())
        self.assertEqual(self.client.post("/api/analysis", json={"username": "synthetic_user"}).get_json()["metrics"]["total"], 4)
        self.assertEqual(before, {str(path.relative_to(source)): file_hash(path) for path in source.rglob("*.db")})
