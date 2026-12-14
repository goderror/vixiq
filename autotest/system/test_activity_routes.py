"""离线验证活动上报、HTTP 摘要及日志分卷。"""
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from flask import Flask, Response, jsonify

from utils import activity_log, paths
from web.system import activity


class TestActivityRoutes(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(paths, "data_root", return_value=root))
        self.enterContext(patch.object(activity_log, "_cfg", return_value={"console": False}))
        self.enterContext(patch.object(activity_log, "_BUF", []))
        self.enterContext(patch.dict(activity_log._STATE, started=False, last_retention=0, dropped=0))
        self.enterContext(patch.dict(activity._ACT_STATE, startup_logged=True))
        self.app = Flask(__name__)
        self.app.testing = True
        with patch.object(activity_log, "start"):
            activity.register(self.app, get_config=lambda: {"paths": {}})
        self.client = self.app.test_client()

    def test_old_controls_and_nested_fields_never_reach_log(self):
        events = [
            {"k": "CLICK", "m": "input#tunnel-pin", "f": {"text": "123456"}},
            {"k": "CHANGE", "m": "input#ai-key.wide", "f": {"value": "sample-key"}},
            {"k": "KEY", "m": "Ctrl+V", "f": {"target": "input#ai-key"}},
            {"k": "CLICK", "m": "button#tunnel-pin-save",
             "f": {"seq": 1, "Pin": "123456", "API-Key": "sample-key", "pin_set": True,
                   "more": [{"access_pin": "123456"}], "kind": "bad", "message": "bad"}},
        ]
        response = self.client.post("/api/activity", json={"events": events})
        self.assertEqual(response.get_json(), {"status": "ok", "logged": 1})
        # 直接读取实际落盘文本，避免被回读时的第二次遮挡掩盖。
        lines = activity_log.tail()["lines"]
        self.assertEqual(len(lines), 1)
        for part in ("button#tunnel-pin-save", "seq=1", "Pin=***", "API-Key=***", "pin_set=True"):
            self.assertIn(part, lines[0])
        for part in ("sample-key", "123456", "bad"):
            self.assertNotIn(part, lines[0])

    def test_invalid_events_and_batch_limit(self):
        for body in ([1], {"events": 1}, {"events": ["bad", None, {"m": {1: "bad"}}]}):
            self.assertEqual(self.client.post("/api/activity", json=body).get_json()["logged"], 0)
        with patch.object(activity_log, "log") as log:
            batch = [{"k": "NAV", "m": "切页"}] * 401
            result = self.client.post("/api/activity", json={"events": batch})
            self.assertEqual(result.get_json()["logged"], 400)
            self.assertEqual(log.call_count, 400)

    def test_http_summary_keeps_page_and_status_but_masks_secrets(self):
        @self.app.post("/api/example")
        def example():
            return jsonify(pin_set=True, api_key="fake-key", author_name="某人")

        self.client.post("/api/example?ACCESS_PIN=123456", json={
            "items": [{"artwork_id": "101", "page_num": 4}], "Cookie": "my-cookie",
            "password": "psw", "token": "abc", "nested": [[{"pin": "123456"}]],
        })
        self.client.get("/api/events")
        self.client.get("/api/heartbeat")
        self.client.get("/api/local-img")
        self.client.get("/api/activity/tail")
        lines = activity_log.tail()["lines"]
        self.assertEqual(len(lines), 1)
        for part in ("POST /api/example", "status=200", "cost=", "items[1]:101#4",
                     "ACCESS_PIN=***", "Cookie=***", "api_key=***", "pin_set=True", "author_name=某人"):
            self.assertIn(part, lines[0])
        for secret in ("123456", "my-cookie", "fake-key", "psw", "abc"):
            self.assertNotIn(secret, lines[0])

    def test_logging_does_not_consume_stream_or_break_response(self):
        chunks = iter([b'{"ok":true}'])
        for direct in (True, False):
            resp = Response(chunks, mimetype="application/json", direct_passthrough=direct)
            self.assertEqual(activity._act_resp_summary(resp), "")
        self.assertEqual(next(chunks), b'{"ok":true}')
        with patch.object(activity_log, "log", side_effect=OSError("磁盘不可用")):
            self.assertEqual(self.client.get("/api/missing").status_code, 404)

    def test_volume_order_exact_day_and_redaction_do_not_change_files(self):
        directory = paths.user_data("logs/activity")
        directory.mkdir()
        day = "2026-12-01"
        files = []
        for suffix, text in [("", "第一行"), (".2", "第二行"),
                             (".10", "CHANGE | input#ai-key  |  value=old-key\nbody=pin=123456\n最后一行")]:
            p = directory / f"activity-{day}{suffix}.log"
            p.write_text(text, encoding="utf-8")
            files.append(p)
        (directory / f"activity-{day}.copy.log").write_text("无关", encoding="utf-8")
        before = files[-1].read_bytes()
        tail = "/api/activity/tail"
        self.assertEqual(self.client.get(tail + "?n=1").get_json()["lines"], ["最后一行"])
        result = self.client.get(tail, query_string={"day": day, "n": 4}).get_json()
        self.assertEqual(result["files"], [p.name for p in files])
        self.assertEqual(result["lines"][0], "第二行")
        self.assertEqual(result["lines"][-1], "最后一行")
        self.assertNotIn("old-key", str(result))
        self.assertNotIn("123456", str(result))
        self.assertEqual(files[-1].read_bytes(), before)
        self.assertEqual(self.client.get(tail + "?day=*&n=bad").get_json()["files"], [])

    def test_flusher_startup_failure_can_retry_and_logs_start_once(self):
        activity._ACT_STATE["startup_logged"] = False

        def start(_):
            activity._start(lambda: {"paths": {}})

        with patch("threading.Thread.start", side_effect=RuntimeError("启动失败")):
            start(0)
            self.assertFalse(activity_log._STATE["started"])
            self.assertFalse(activity._ACT_STATE["startup_logged"])
        with patch("threading.Thread.start") as start_thread:
            start(0)
            start(0)
            start_thread.assert_called_once()
        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(start, range(8)))
        self.assertEqual(len(activity_log.tail()["lines"]), 1)
