"""HTML 接口与偏好的最小回归，仅使用合成数据库。"""
from datetime import date, datetime
from concurrent.futures import ThreadPoolExecutor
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
import zstandard

from tests import test_core as fixtures
from analysis.basic import chat_history, longest_text
from analysis.text_stats import text_statistics
from core.errors import UserError
from core.messages import conversation_table, resolve_self_username
from core.message_types import REFERENCE_TYPE
from web.data import analysis_data
from web.preferences import Preferences
from web.server import create_app
from web.service import Service
from web.tasks import BusyError
from core.workspace import file_hash, raw_databases, read_manifest, save_manifest, write_json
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

    def test_empty_contact_query_returns_empty_list(self):
        with closing(sqlite3.connect(self.root / "active/decrypted/contact.db")) as connection:
            connection.execute("UPDATE contact SET local_type = 3")
            connection.commit()
        self.service._activate(verify=False)
        self.assertEqual(self.client.get("/api/contacts").get_json(), {"contacts": []})

    def make_groups(self):
        plain = self.root / "active" / "decrypted"
        with closing(sqlite3.connect(plain / "contact.db")) as connection:
            connection.executemany("INSERT INTO contact VALUES (?, ?, ?, ?)", [
                ("team@chatroom", "演示群", "小组", 2), ("empty@chatroom", "空群", "", 2),
                ("member_a", "同名", "", 3), ("member_b", "同名", "", 3),
            ])
            connection.commit()
        table = conversation_table("team@chatroom")
        compressed = zstandard.ZstdCompressor().compress("member_a:\r\n合成群聊消息".encode())
        reply = "synthetic_self:\n<msg><appmsg><title>回复</title><type>57</type></appmsg></msg>"
        shards = [
            [(1, 41, "member_a:\n你好", None), (3, 42, "", None), (1, 3, "我在", None),
             (10000, 41, "系统通知", None), (1, 999, "未识别正文", None), (3, 27, "", None)],
            [(1, 42, "", compressed), (3, 42, "", None), (REFERENCE_TYPE, 17, reply, None)],
        ]
        for index, messages in enumerate(shards):
            with closing(sqlite3.connect(plain / f"message_{index}.db")) as connection:
                connection.executemany("INSERT INTO Name2Id (rowid, user_name) VALUES (?, ?)", [
                    (27, "team@chatroom"), (41 + index, "member_a"), (42 - index, "member_b"),
                ])
                timestamp = int(datetime(2024, 5, 1 + index, 12).timestamp())
                connection.execute(f'CREATE TABLE "{table}" (local_type, real_sender_id, message_content, compress_content, create_time)')
                connection.executemany(f'INSERT INTO "{table}" VALUES (?, ?, ?, ?, ?)',
                                       [(*row, timestamp + n) for n, row in enumerate(messages)])
                if index == 0:
                    connection.execute("INSERT INTO Name2Id (user_name) VALUES ('extra@chatroom')")
                    extra = conversation_table("extra@chatroom")
                    connection.execute(f'CREATE TABLE "{extra}" AS SELECT * FROM "{table}" WHERE real_sender_id = 999')
                connection.commit()
        self.service._activate(verify=False)

    def test_groups_are_separate_from_friends_and_can_have_no_known_speakers(self):
        self.make_groups()
        friends = self.client.get("/api/contacts").get_json()["contacts"]
        self.assertEqual([person["username"] for person in friends], ["synthetic_user"])
        groups = self.client.get("/api/contacts?kind=group").get_json()["contacts"]
        by_id = {group["username"]: group for group in groups}
        self.assertEqual(set(by_id), {"team@chatroom", "empty@chatroom", "extra@chatroom"})
        self.assertEqual(by_id["team@chatroom"]["display_name"], "小组")
        self.assertIn("演示群", by_id["team@chatroom"]["label"])
        self.assertEqual(by_id["team@chatroom"]["last_message_time"], "2024-05-02T12:00:02")
        self.assertFalse(by_id["empty@chatroom"]["has_messages"])
        for username, total in [("empty@chatroom", 0), ("extra@chatroom", 1)]:
            result = self.service.analyze({"username": username, "part": "overview"})
            self.assertEqual(result["metrics"]["total"], total)
            self.assertEqual(result["group"], {"speakers": 0, "ranking": []})
        self.assertNotIn("group", self.service.analyze({"username": "synthetic_user", "part": "overview"}))

    def test_group_ranking_uses_verified_members_and_global_dates(self):
        self.make_groups()
        query = {"username": "team@chatroom"}
        result = self.client.post("/api/analysis", json=query).get_json()
        metrics = result["metrics"]
        self.assertEqual((metrics["total"], metrics["mine"], metrics["other"]), (9, 2, 4))
        self.assertEqual((result["system_count"], result["unknown_count"]), (1, 2))
        self.assertEqual(result["group"]["speakers"], 3)
        rows = result["group"]["ranking"]
        self.assertEqual([(row["成员"], row["消息数量"], row["活跃天数"]) for row in rows],
                         [("同名（member_a）", 3, 2), ("我", 2, 2), ("同名（member_b）", 1, 1)])
        self.assertEqual(rows[0]["占比"], 50)
        self.assertEqual(result["charts"]["daily"]["counts"], {"我": [1, 1], "对方": [2, 2], "总计": [6, 3]})
        self.assertEqual(result["longest"][0]["内容"], "合成群聊消息")
        self.assertEqual(result["longest"][0]["发送者"], rows[0]["成员"])
        self.assertEqual(result["text_stats"]["total"]["all_chars"], 12)
        second = {"start": "2024-05-02", "end": "2024-05-02"}
        data = self.service.analyze({**query, "part": "overview", "global": second,
                                     "charts": {"daily": {"start": "2024-05-01", "end": "2024-05-01"}}})
        self.assertEqual(data["group"]["speakers"], 2)
        self.assertEqual(data["group"]["ranking"][0]["消息数量"], 2)
        self.assertEqual(data["charts"]["daily"]["count"], 6)
        self.assertEqual(data["charts"]["cumulative"]["counts"]["总计"], [9])
        self.assertNotIn("合成群聊消息", str(data))

    def test_old_page_cannot_load_or_save_for_a_new_account(self):
        old = self.service.active_info["account"]
        query = {"account": old, "username": "synthetic_user", "part": "overview"}
        self.assertEqual(self.client.post("/api/analysis", json=query).status_code, 200)
        # 用另一来源模拟切换账号，两个账号恰好都有同一位好友。
        active = self.root / "active"
        manifest = read_manifest(active)
        manifest["source"] = str(self.root.parent / "second" / "synthetic_self_abcd" / "db_storage")
        save_manifest(active, manifest)
        self.service._activate(verify=False)
        current = self.service.active_info["account"]
        self.assertNotEqual(old, current)
        self.assertEqual(self.client.get("/api/contacts", query_string={"account": old}).status_code, 409)
        self.assertEqual(self.client.post("/api/analysis", json=query).status_code, 409)
        settings = {"account": old, "username": "synthetic_user",
                    "remember": dict.fromkeys(("contact", "theme", "dates", "viewports"), True)}
        self.assertEqual(self.client.put("/api/preferences", json=settings).status_code, 409)
        self.assertEqual(self.service.preferences.read()["accounts"], {})
        self.assertEqual(self.client.post("/api/analysis", json={**query, "account": current}).status_code, 200)

    def test_daily_rollover_reloads_future_messages_across_all_statistics(self):
        query = {"username": "synthetic_user"}
        with patch("web.service.date", wraps=date) as clock:
            clock.today.return_value = date(2026, 9, 1)
            self.assertEqual(self.service.contacts()[0]["last_message_time"], "2026-09-01T22:00:01")
            first = self.service.analyze(query)
            version = self.service.status()["active"]["data_version"]
            self.assertEqual(first["available"]["last"], "2026-09-01")
            self.assertEqual(first["available"]["count"], 2)
            self.assertEqual(first["metrics"]["total"], 2)
            self.assertEqual(first["history"]["days"], {"2026-09-01": 2})
            self.assertEqual(first["charts"]["cumulative"]["counts"]["总计"], [2])
            self.assertEqual(first["text_stats"]["total"]["all_chars"], 3)
            self.assertEqual(first["longest"][0]["字符数"], 3)
            self.assertTrue(any("暂时排除" in warning for warning in first["warnings"]))

            clock.today.return_value = date(2026, 9, 2)
            self.assertEqual(self.service.contacts()[0]["last_message_time"], "2026-09-02T01:00:00")
            with self.assertRaises(BusyError):
                self.service.analyze({**query, "part": "text", "data_version": version})
            updated = self.service.analyze({**query, "part": "overview", "history_version": version})
            self.assertNotEqual(updated["data_version"], version)
            self.assertEqual(updated["available"]["count"], 4)
            self.assertEqual(updated["history"]["days"]["2026-09-02"], 2)
            self.assertEqual(updated["warnings"], [])
            self.assertEqual(self.service.analyze({**query, "part": "text"})["text_stats"]["total"]["all_chars"], 805)

    def test_contact_switch_reuses_only_the_current_workspace_identity(self):
        plain = self.root / "active" / "decrypted"
        with closing(sqlite3.connect(plain / "contact.db")) as connection:
            connection.execute("INSERT INTO contact VALUES ('synthetic_other', '另一好友', '', 1)")
            connection.commit()
        table = conversation_table("synthetic_other")
        with closing(sqlite3.connect(plain / "message_1.db")) as connection:
            connection.execute("INSERT INTO Name2Id (rowid, user_name) VALUES (3, 'synthetic_other')")
            connection.execute(f'CREATE TABLE "{table}" (local_type INTEGER, real_sender_id INTEGER, create_time INTEGER)')
            connection.execute(f'INSERT INTO "{table}" VALUES (3, 3, 1700000000)')
            connection.commit()
        self.service._activate(verify=False)
        with patch("web.service.resolve_self_username", wraps=resolve_self_username) as resolve:
            query = {"username": "synthetic_user", "part": "overview"}
            first = self.service.analyze(query)
            other = self.service.analyze({**query, "username": "synthetic_other"})
            self.assertEqual((other["metrics"]["mine"], other["metrics"]["other"]), (0, 1))
            self.assertEqual(self.service.analyze(query)["metrics"], first["metrics"])
            self.assertEqual(resolve.call_count, 1)
            self.service._activate(verify=False)
            self.service.analyze(query)
            self.assertEqual(resolve.call_count, 2)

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

    def test_overview_skips_text_work_and_longest_respects_global_dates(self):
        query = {"username": "synthetic_user", "global": {"start": "2026-09-01", "end": "2026-09-01"}}
        with patch("web.service.text_statistics", wraps=text_statistics) as calculate, \
                patch("web.data.longest_text", wraps=longest_text) as rank:
            overview = self.service.analyze({**query, "part": "overview"})
            calculate.assert_not_called()
            rank.assert_not_called()
            self.assertNotIn("longest", overview)
            self.assertNotIn("text_stats", overview)
            self.assertEqual(overview["longest_count"], 1)
            self.assertEqual(overview["metrics"]["total"], 2)
            self.assertNotIn("你好", str(overview))
            query["data_version"] = overview["data_version"]
            longest = self.service.analyze({**query, "part": "longest"})
            self.assertEqual(list(longest), ["longest"])
            self.assertEqual([row["字符数"] for row in longest["longest"]], [3])
            calculate.assert_not_called()
            with patch("web.service.analysis_data", side_effect=AssertionError("不应重算图表")):
                text = self.service.analyze({**query, "part": "text"})
            self.assertEqual(text["text_stats"]["total"]["all_chars"], 805)
            full = self.service.analyze(query)
            self.assertEqual(full["longest"], longest["longest"])
            self.assertEqual(full["text_stats"], text["text_stats"])
            self.assertEqual(full["charts"], overview["charts"])
            calculate.assert_called_once()

    def test_independent_date_ranges_match_for_sorted_and_unsorted_messages(self):
        first = {"start": "2026-09-01", "end": "2026-09-01"}
        last = {"start": "2026-09-02", "end": "2026-09-02"}
        query = {"username": "synthetic_user", "part": "overview", "global": last,
                 "charts": {"daily": first, "heatmap": first, "hourly": last}}
        expected = self.service.analyze(query)
        expected.pop("data_version")
        _, frame, shards = self.service.message_cache
        self.assertEqual(analysis_data(frame.iloc[[2, 0, 3, 1]], query, shards), expected)
        self.assertEqual(expected["charts"]["daily"]["dates"], [first["start"]])
        self.assertEqual(expected["charts"]["cumulative"]["counts"]["总计"], [4])

    def test_one_chart_matches_overview_without_other_sections(self):
        query = {"username": "synthetic_user", "part": "overview"}
        interval = {"start": "2026-09-02", "end": "2026-09-02"}
        names = ("daily", "cumulative", "hourly", "heatmap")
        data = self.service.analyze({**query, "charts": {name: interval for name in names}})
        version = data["data_version"]
        with patch("web.data._summary", side_effect=AssertionError("不应计算概况")), \
                patch("web.data.chat_history", side_effect=AssertionError("不应计算日历")), \
                patch("web.service.text_statistics", side_effect=AssertionError("不应分词")):
            for name in names:
                with self.subTest(name=name):
                    response = self.client.post("/api/analysis", json={
                        **query, "part": "chart", "chart": name, "charts": {name: interval}, "data_version": version,
                    })
                    self.assertEqual(response.get_json(), {"charts": {name: data["charts"][name]}})
            self.assertEqual(data["charts"]["cumulative"]["counts"]["总计"], [4])
            self.assertEqual(self.client.post("/api/analysis", json={**query, "part": "chart", "chart": "bad"}).status_code, 400)
            self.assertEqual(self.client.post("/api/analysis", json={
                **query, "part": "chart", "chart": "daily", "data_version": "stale",
            }).status_code, 409)

    def test_follow_latest_in_one_pass_and_reuse_unchanged_history(self):
        day = {"start": "2026-09-01", "end": "2026-09-01"}
        query = {"username": "synthetic_user", "part": "overview", "global": day,
                 "charts": {"daily": day, "hourly": day}, "follow_latest": {"global": True, "daily": True, "hourly": False}}
        first = self.service.analyze({**query, "history_version": "old"})
        self.assertIn("history", first)
        self.assertEqual(first["metrics"]["total"], 4)
        self.assertEqual(first["charts"]["daily"]["count"], 4)
        self.assertEqual(first["charts"]["hourly"]["count"], 2)
        with patch("web.data.chat_history", side_effect=AssertionError("相同版本无需重新聚合日历")):
            updated = self.service.analyze({**query, "history_version": first["data_version"], "follow_latest": {"global": False}})
        self.assertNotIn("history", updated)
        self.assertEqual(updated["metrics"]["total"], 2)
        chart = self.service.analyze({**query, "part": "chart", "chart": "daily"})
        self.assertEqual(chart["charts"]["daily"], first["charts"]["daily"])
        with self.assertRaises(UserError):
            self.service.analyze({**query, "follow_latest": {"global": "false"}})

    def test_tokenizing_does_not_block_day_or_publish_into_new_workspace(self):
        query = {"username": "synthetic_user"}
        version = self.service.analyze({**query, "part": "overview"})["data_version"]
        entered, release = Event(), Event()

        def delayed(frame):
            entered.set()
            self.assertTrue(release.wait(5))
            return {}

        with patch("web.service.text_statistics", side_effect=delayed), ThreadPoolExecutor(max_workers=2) as pool:
            text = pool.submit(self.service.analyze, {**query, "part": "text", "data_version": version})
            try:
                self.assertTrue(entered.wait(2))
                day = pool.submit(self.service.analyze, {**query, "day": "2026-09-02"})
                self.assertEqual(day.result(timeout=2)["metrics"]["total"], 2)
                # 模拟载入不同版本的合成数据，旧请求不得写入新缓存。
                with closing(sqlite3.connect(self.root / "active/decrypted/contact.db")) as connection:
                    connection.execute("CREATE TABLE synthetic_change (value TEXT)")
                with patch("web.service.validate_workspace"):
                    updated = self.service.analyze({**query, "part": "overview"})
                self.assertNotEqual(updated["data_version"], version)
            finally:
                release.set()
            with self.assertRaises(BusyError):
                text.result(timeout=2)
        self.assertIsNone(self.service.text_stats_cache)
        with self.assertRaises(BusyError):
            self.service.analyze({**query, "part": "longest", "data_version": version})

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

    def test_unchanged_preferences_and_ignored_words_skip_writes(self):
        payload = {"account": self.service.active_info["account"], "username": "synthetic_user",
                   "remember": dict.fromkeys(("contact", "theme", "dates", "viewports"), False),
                   "follow_latest": {"global": True}}
        with patch("web.preferences.write_json", wraps=write_json) as write:
            first = self.client.put("/api/preferences", json=payload).get_json()
            # 主题记忆关闭，切换显示主题不会改变需要保存的设置。
            for theme in ("light", "dark"):
                saved = self.client.put("/api/preferences", json={**payload, "theme": theme})
                self.assertEqual(saved.get_json(), first)
            self.assertEqual(write.call_count, 1)
            for ignored in (True, True, False, False):
                result = self.client.put("/api/words/ignored", json={"word": "测试", "ignored": ignored})
                self.assertEqual(result.get_json()["ignored_words"], ["测试"] if ignored else [])
            self.assertEqual(write.call_count, 3)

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
            hidden = self.client.post("/api/analysis", json={"username": "synthetic_user", "part": "text"}).get_json()["text_stats"]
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

    def test_failed_full_verify_invalidates_cached_analysis_until_rechecked(self):
        payload = {"username": "synthetic_user"}
        self.assertEqual(self.client.post("/api/analysis", json=payload).status_code, 200)
        with patch("web.service.validate_workspace", side_effect=[UserError("合成校验失败"), None]):
            for expected in ("failed", "complete"):
                self.client.post("/api/tasks", json={"action": "verify"})
                for _ in range(200):
                    if not self.service.tasks.busy:
                        break
                    time.sleep(.01)
                status = self.service.status()
                self.assertEqual(status["task"]["state"], expected)
                self.assertEqual(status["active"]["valid"], expected == "complete")
                if expected == "failed":
                    self.assertTrue(status["active"]["error"])
                    self.assertIsNone(self.service.contacts_cache)
                    self.assertIsNone(self.service.message_cache)
                    self.assertIsNone(self.service.text_stats_cache)
                    self.assertEqual(self.client.post("/api/analysis", json=payload).status_code, 400)
        self.assertEqual(self.client.get("/api/contacts").status_code, 200)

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
