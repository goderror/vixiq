"""在临时应用里验证心跳与退出。仅手动运行模拟线程的目标，所有退出动作均已替换。"""
import atexit
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, call, patch

from utils import paths


_QUIT = "/api/app/quit"


class TestLifecycleRoutes(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(paths, "writable_root", return_value=root))
        self.enterContext(patch.object(paths, "_CFG_CACHE", {}))
        self.enterContext(patch.object(paths, "_CLEANUP_REGISTERED", True))
        self.enterContext(patch("utils.activity_log.start"))
        self.enterContext(patch("utils.activity_log.log"))
        self.enterContext(patch("socket.socket.connect", side_effect=AssertionError("不应联网")))
        if "core.wallpaper_trace" not in sys.modules:
            from core import wallpaper_trace
            atexit.unregister(wallpaper_trace._flush_md5_cache)
        from web.system import activity, lifecycle
        from web import server
        from web.media import thumbs

        self.server = server
        self.lifecycle = lifecycle
        self.enterContext(patch.dict(activity._ACT_STATE))
        self.enterContext(patch.object(server, "_config", {"paths": {}, "web": {}}))
        self.enterContext(patch.object(server, "_db", side_effect=AssertionError("不应访问图库")))
        self.enterContext(patch.object(server, "_heartbeat", {"last": 0, "ever": False, "bye_at": 0}))
        self.enterContext(patch.object(server, "_quit_hook", None))
        self.enterContext(patch.object(lifecycle, "_quitting", False))
        self.cleanup = Mock()
        self.enterContext(patch("web.system.lifecycle.os._exit", self.cleanup.exit))
        self.enterContext(patch("web.system.lifecycle.time", SimpleNamespace(time=time.time, sleep=self.cleanup.sleep)))
        self.assertIsNot(time.sleep, self.cleanup.sleep)
        self.enterContext(patch.object(server, "_cancel_event", self.cleanup.cancel))
        self.enterContext(patch.object(thumbs, "abort_warm", self.cleanup.abort_warm))
        self.enterContext(patch.object(server, "_kill_browsers_fast", self.cleanup.close_browsers))
        self.hub = self.enterContext(patch.object(server, "_hub", Mock()))
        self.hub.client_count.return_value = 1
        self.reporter = self.enterContext(patch.object(server, "_reporter")).return_value
        self.thread = self.enterContext(patch("web.system.lifecycle.threading.Thread"))
        self.app = server.create_app()
        self.client = self.app.test_client()

    def run_cleanup(self):
        self.thread.return_value.start.assert_called_once_with()
        worker = self.thread.call_args.kwargs
        # 广播失败时也要解除等待，否则退出线程会永久阻塞。
        self.assertTrue(worker["args"][0].is_set())
        worker["target"](*worker["args"])
        self.assertEqual(self.cleanup.mock_calls, [
            call.sleep(0.8), call.quit_hook(), call.cancel.set(), call.abort_warm(),
            call.close_browsers(), call.exit(0),
        ])

    def test_route_owners_and_methods(self):
        rules = [(r.rule, r.endpoint, r.methods - {"HEAD", "OPTIONS"})
                 for r in self.app.url_map.iter_rules()
                 if self.app.view_functions[r.endpoint].__module__ == "web.system.lifecycle"]
        self.assertEqual(rules, [
            ("/api/heartbeat", "api_heartbeat", {"GET"}),
            ("/api/bye", "api_bye", {"POST"}),
            (_QUIT, "api_app_quit", {"POST"}),
        ])

    def test_fresh_heartbeat_cancels_pending_bye_across_apps(self):
        peer = self.server.create_app().test_client()
        with patch("web.system.lifecycle.time.time", return_value=100):
            self.assertEqual(self.client.get("/api/heartbeat").get_json(), {"ok": True})
        with patch("web.system.lifecycle.time.time", return_value=102):
            self.assertEqual(self.client.post("/api/bye").get_json(), {"ok": True})
        self.assertEqual(self.server._heartbeat, {"ever": True, "last": 100, "bye_at": 102})
        with patch("web.system.lifecycle.time.time", return_value=105):
            peer.get("/api/heartbeat")
            self.assertIsNone(self.client.get("/api/diag/liveness").get_json()["bye_ago"])
        self.assertEqual(self.server._heartbeat, {"ever": True, "last": 105, "bye_at": 0})
        self.hub.publish.assert_not_called()
        self.thread.assert_not_called()

    def test_quit_once_across_apps_then_delayed_cleanup_with_late_hook(self):
        peer = self.server.create_app().test_client()
        self.server.set_quit_hook(self.cleanup.quit_hook)
        self.assertEqual(self.client.post(_QUIT).get_json(), {"status": "quitting"})
        self.assertTrue(self.lifecycle.is_quitting())
        self.assertEqual(peer.post(_QUIT).get_json(), {"status": "already_quitting"})
        self.thread.assert_called_once()
        self.hub.publish.assert_called_once_with({"type": "app_quit"})
        self.assertEqual(self.cleanup.mock_calls, [])
        self.run_cleanup()

    def test_locked_request_does_not_start_exit(self):
        self.server._config["web"]["access_pin"] = "654321"
        response = self.client.post(_QUIT, headers={"CF-Ray": "synthetic"})
        self.assertEqual(response.status_code, 401)
        self.assertTrue(response.get_json()["need_pin"])
        self.assertFalse(self.lifecycle.is_quitting())
        self.thread.assert_not_called()
        self.hub.publish.assert_not_called()
        self.assertEqual(self.cleanup.mock_calls, [])

    def test_failed_thread_creation_or_start_can_retry_without_false_quit(self):
        event = self.enterContext(patch("web.system.lifecycle.threading.Event", wraps=self.lifecycle.threading.Event))
        for target in (event, self.thread, self.thread.return_value.start):
            target.side_effect = RuntimeError("模拟失败")
            reply = self.client.post(_QUIT)
            self.assertEqual(reply.status_code, 500)
            self.assertEqual(reply.get_json()["status"], "error")
            self.assertFalse(self.lifecycle.is_quitting())
            self.hub.publish.assert_not_called()
            self.assertEqual(self.cleanup.mock_calls, [])
            target.side_effect = None
        self.thread.reset_mock()
        self.assertEqual(self.client.post(_QUIT).get_json(), {"status": "quitting"})
        self.thread.return_value.start.assert_called_once_with()
        self.hub.publish.assert_called_once_with({"type": "app_quit"})

    def test_notification_and_cleanup_failures_do_not_skip_remaining_steps(self):
        self.server.set_quit_hook(self.cleanup.quit_hook)
        for action in (self.reporter.log, self.hub.publish, self.cleanup.quit_hook,
                       self.cleanup.cancel.set, self.cleanup.abort_warm, self.cleanup.close_browsers):
            action.side_effect = RuntimeError("模拟回调失败")
        self.assertEqual(self.client.post(_QUIT).get_json(), {"status": "quitting"})
        self.hub.publish.assert_called_once_with({"type": "app_quit"})
        self.run_cleanup()
