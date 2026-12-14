"""运行诊断和操作记录回归，所有可写文件均在临时目录。"""

import atexit
import os
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from utils import audit_log, config, paths


_OPS = "/api/logs/operations"
_CLEAR = _OPS + "/clear"
_LIVE = "/api/diag/liveness"


class TestDiagnosticsRoutes(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(paths, "writable_root", return_value=root))
        self.enterContext(patch.object(paths, "_CFG_CACHE", {}))
        self.enterContext(patch.object(paths, "_CLEANUP_REGISTERED", True))
        self.enterContext(patch("utils.activity_log.start"))
        self.enterContext(patch("utils.activity_log.log"))
        if "core.wallpaper_trace" not in sys.modules:
            from core import wallpaper_trace
            atexit.unregister(wallpaper_trace._flush_md5_cache)
        from web.system import activity, dirty
        from web import server
        from web.system.event_bus import EventHub

        self.enterContext(patch.dict(activity._ACT_STATE))
        self.enterContext(patch.object(server, "_config", config.load_config()))
        self.enterContext(patch.object(server, "_db", side_effect=AssertionError("不应访问图库")))
        self.enterContext(patch.object(dirty, "_dirty_state", {"rev": 0, "scopes": {}}))
        self.enterContext(patch.object(server, "_heartbeat", {"ever": False, "last": 0, "bye_at": 0}))
        self.hub = self.enterContext(patch.object(server, "_hub", EventHub()))
        self.queue = self.hub.subscribe()
        self.addCleanup(self.hub.unsubscribe, self.queue)
        self.server = server
        self.errors = paths.user_data("logs/errors.log")
        self.app = server.create_app()
        self.app.testing = True
        self.client = self.app.test_client()
        self.reporter = self.enterContext(patch.object(server, "_reporter")).return_value

    def test_route_order_methods_endpoints_and_owners(self):
        expected = [
            ("/api/activity", {"POST"}, "api_activity_report", "web.system.activity"),
            ("/api/activity/tail", {"GET"}, "api_activity_tail", "web.system.activity"),
            ("/api/health", {"GET"}, "api_health", "web.system.diagnostics"),
            (_LIVE, {"GET"}, "api_diag_liveness", "web.system.diagnostics"),
            (_OPS, {"GET"}, "api_logs_operations", "web.system.operations"),
            (_CLEAR, {"POST"}, "api_logs_operations_clear", "web.system.operations"),
            ("/api/version", {"GET"}, "api_version", "web.system.diagnostics"),
        ]
        urls = {item[0] for item in expected}
        actual = [(r.rule, r.methods - {"HEAD", "OPTIONS"}, r.endpoint,
                   self.app.view_functions[r.endpoint].__module__)
                  for r in self.app.url_map.iter_rules() if r.rule in urls]
        self.assertEqual(actual, expected)

    def test_logging_hooks_keep_access_guard_and_dirty_order(self):
        before = self.app.before_request_funcs[None]
        after = self.app.after_request_funcs[None]
        self.assertEqual([f.__name__ for f in before], ["_guard_access", "_act_timer_start"])
        self.assertEqual([f.__name__ for f in reversed(after)], ["_mark_dirty_after_write", "_act_log_request"])
        self.assertEqual(before[-1].__module__, "web.system.activity")
        self.assertEqual(after[0].__module__, "web.system.activity")
        handler = self.app.error_handler_spec[None][None][Exception]
        self.assertEqual(handler.__module__, "web.system.diagnostics")
        self.server._config["web"]["access_pin"] = "654321"
        with patch("utils.activity_log.tail") as tail, patch("utils.activity_log.log") as log:
            headers = {"CF-Ray": "test"}
            self.assertEqual(self.client.get("/api/activity/tail", headers=headers).status_code, 401)
            reply = self.client.post("/api/activity", json={"events": [{"k": "NAV"}]}, headers=headers)
            self.assertEqual(reply.status_code, 401)
            tail.assert_not_called()
            log.assert_not_called()

    def test_health_survives_missing_data_drive(self):
        cookie = paths.user_data("test-cookie")
        cookie.touch()
        with patch.object(self.server, "_cookies_path", return_value=cookie) as cookies_path:
            self.assertTrue(self.client.get("/api/health").get_json()["cookies_exist"])
            cookies_path.side_effect = FileNotFoundError("未挂载")
            response = self.client.get("/api/health")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json(), {"ok": True, "app": "vixiq", "cookies_exist": False})

    def test_liveness_reads_shared_signals_without_resetting_them(self):
        self.assertEqual(self.client.get(_LIVE).get_json(), {
            "pid": os.getpid(), "clients": 1, "ever_heartbeat": False, "hb_ago": None, "bye_ago": None,
        })
        self.hub.unsubscribe(self.queue)
        with patch("time.time", return_value=100):
            self.client.get("/api/heartbeat")
        with patch("time.time", return_value=105):
            self.client.post("/api/bye")
        with patch("time.time", return_value=106.22):
            before = self.server._heartbeat.copy()
            self.assertEqual(self.client.get(_LIVE).get_json(), {
                "pid": os.getpid(), "clients": 0, "ever_heartbeat": True, "hb_ago": 6.2, "bye_ago": 1.2,
            })
            self.assertEqual(self.server._heartbeat, before)

    def test_version_uses_same_asset_fingerprint_as_homepage(self):
        info = self.client.get("/api/version").get_json()
        self.assertEqual(info["status"], "ok")
        self.assertEqual(info["python"], sys.version.split()[0])
        self.assertEqual(info["frozen"], bool(getattr(sys, "frozen", False)))
        self.assertEqual(Path(info["executable"]), Path(sys.executable))
        self.assertRegex(info["built_at"], r"^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$")
        self.assertTrue(info["frontend"])
        self.assertIn(f'app.js?v={info["frontend"]}"', self.client.get("/").get_data(as_text=True))

    def test_filter_then_clear_only_operations_and_notify_once(self):
        self.errors.write_text("保留", encoding="utf-8")
        audit_log.record("add", "旧")
        latest = audit_log.record("add", "新", ids=["123"])
        audit_log.record("delete", "移除")
        result = self.client.get(_OPS, query_string={"kind": " add ", "limit": 1}).get_json()
        self.assertEqual(result, {"items": [latest], "total": 3,
                                  "counts": {"add": 2, "update": 0, "delete": 1}})
        self.assertEqual(len(self.client.get(_OPS + "?limit=x").get_json()["items"]), 3)
        self.assertTrue(self.queue.empty())
        self.assertEqual(self.client.post(_CLEAR).get_json(), {"status": "ok", "cleared": 3})
        self.assertEqual(self.client.get(_OPS).get_json()["items"], [])
        self.assertEqual(self.errors.read_text(encoding="utf-8"), "保留")
        self.assertEqual(self.queue.get_nowait(), {
            "type": "dirty", "rev": 1, "scopes": {"ops": {"rev": 1, "ids": []}},
        })
        self.assertTrue(self.queue.empty())

    def test_broken_rows_do_not_hide_other_operations(self):
        first = audit_log.record("add", "旧记录")
        with paths.user_data("logs/operations.jsonl").open("ab") as f:
            f.write(b'broken\n\xff\nnull\n[]\n{"kind":[]}\n{"kind":"delete","ids":"bad"}\n')
        last = audit_log.record("update", "新记录")
        self.assertEqual(self.client.get(_OPS).get_json(), {
            "items": [last, {"kind": "delete"}, first], "total": 3,
            "counts": {"add": 1, "update": 1, "delete": 1},
        })
        self.assertEqual(self.client.post(_CLEAR).get_json(), {"status": "ok", "cleared": 8})
        self.assertFalse(paths.user_data("logs/operations.jsonl").exists())

    def test_read_failure_is_distinct_from_empty_history(self):
        self.assertEqual(self.client.get(_OPS).get_json()["items"], [])
        entry = audit_log.record("add", "必须保留")
        with patch.object(Path, "open", side_effect=PermissionError("占用")):
            response = self.client.get(_OPS)
        self.assertEqual(response.status_code, 500)
        self.assertEqual(response.get_json()["status"], "error")
        self.assertNotIn("items", response.get_json())
        self.assertEqual(self.client.get(_OPS).get_json()["items"], [entry])
        self.assertTrue(self.queue.empty())

    def test_failed_clear_preserves_file_and_can_retry_without_spurious_notification(self):
        audit_log.record("add", "保留")
        file = paths.user_data("logs/operations.jsonl")
        original = file.read_bytes()
        for method in ("open", "unlink"):
            with self.subTest(method=method):
                with patch.object(Path, method, side_effect=PermissionError("占用")):
                    response = self.client.post(_CLEAR)
                self.assertEqual(response.status_code, 500)
                self.assertEqual(response.get_json()["status"], "error")
                self.assertEqual(file.read_bytes(), original)
                self.assertTrue(self.queue.empty())
        self.assertEqual(self.client.post(_CLEAR).get_json(), {"status": "ok", "cleared": 1})
        self.assertEqual(self.client.post(_CLEAR).get_json(), {"status": "ok", "cleared": 0})

    def test_access_guard_blocks_external_clear_without_pin(self):
        self.server._config["web"]["access_pin"] = "123456"
        audit_log.record("add", "保留")
        response = self.client.post(_CLEAR, headers={"CF-Ray": "test"})
        self.assertEqual(response.status_code, 401)
        self.assertEqual(audit_log.read()["total"], 1)
        self.assertTrue(self.queue.empty())

    def test_http_errors_pass_through_without_exception_log(self):
        self.assertEqual(self.client.get("/api/diag/missing").status_code, 404)
        self.assertEqual(self.client.get(_CLEAR).status_code, 405)
        self.assertFalse(self.errors.exists())
        self.reporter.error.assert_not_called()

    def test_failure_logs_traceback_but_returns_only_first_line(self):
        failing_view = Mock(side_effect=RuntimeError("写入失败\n详细原因"))
        with patch.dict(self.app.view_functions, api_logs_operations_clear=failing_view):
            response = self.client.post(_CLEAR)
        self.assertEqual(response.status_code, 500)
        self.assertEqual(response.get_json(), {
            "status": "error", "path": _CLEAR, "error": "RuntimeError: 写入失败",
        })
        log = self.errors.read_text(encoding="utf-8")
        for part in ("POST " + _CLEAR, "Traceback", "详细原因"):
            self.assertIn(part, log)
        self.reporter.error.assert_called_once()
        self.assertTrue(self.queue.empty())

    def test_database_lock_returns_conflict_even_when_reporting_fails(self):
        self.reporter.error.side_effect = OSError("无法报告")
        failing_view = Mock(side_effect=sqlite3.OperationalError("database is locked"))
        with patch.object(paths, "data_root", side_effect=OSError("数据根不可用")), \
                patch.dict(self.app.view_functions, api_logs_operations_clear=failing_view):
            response = self.client.post(_CLEAR)
        self.assertEqual(response.status_code, 409)
        self.assertTrue(response.get_json()["locked"])
        self.assertEqual(response.get_json()["path"], _CLEAR)
        self.assertTrue(self.queue.empty())
