"""系统设置接口回归。配置只写临时目录，桌面、浏览器与网络均使用模拟对象。"""

import atexit
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from autotest.tempdir import _SmokeTempDir
from utils import config, paths


_ROUTES = {
    "web.settings.settings": [
        ("GET", "/api/onboarding", "api_onboarding_status"),
        ("POST", "/api/onboarding/complete", "api_onboarding_complete"),
        ("GET", "/api/env", "api_env"),
        ("GET", "/api/safemode", "api_safemode_get"),
        ("POST", "/api/safemode", "api_safemode_set"),
        ("GET", "/api/ingest", "api_ingest_get"),
        ("POST", "/api/ingest", "api_ingest_set"),
        ("GET", "/api/launcher", "api_launcher_get"),
        ("POST", "/api/launcher", "api_launcher_set"),
        ("GET", "/api/tunnel", "api_tunnel_get"),
        ("POST", "/api/tunnel", "api_tunnel_set"),
    ],
    "web.settings.path_settings": [
        ("GET", "/api/paths", "api_paths_get"),
        ("POST", "/api/paths", "api_paths_set"),
        ("POST", "/api/paths/pick", "api_paths_pick"),
    ],
    "web.settings.temp_cleanup": [
        ("POST", "/api/paths/temp/clean/task", "api_paths_temp_clean_task_start"),
        ("GET", "/api/paths/temp/clean/task", "api_paths_temp_clean_task_status"),
        ("POST", "/api/paths/temp/clean", "api_paths_temp_clean"),
    ],
    "web.settings.ai_settings": [
        ("GET", "/api/ai", "api_ai_get"),
        ("POST", "/api/ai/test", "api_ai_test"),
        ("POST", "/api/ai/run", "api_ai_run"),
    ],
}


class TestSettingsRoutes(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(_SmokeTempDir()))
        self.enterContext(patch.object(paths, "writable_root", return_value=self.root))
        self.enterContext(patch.object(paths, "_CFG_CACHE", {}))
        self.enterContext(patch.object(paths, "_CLEANUP_REGISTERED", True))
        self.enterContext(patch("utils.activity_log.start"))
        self.log = self.enterContext(patch("utils.activity_log.log"))
        self.enterContext(patch("utils.audit_log.record"))
        self.enterContext(patch("socket.socket.connect", side_effect=AssertionError("不应联网")))
        self.file = paths.user_config_path()
        config.save_user_config({
            "launcher": {"tray_enabled": True, "existing": "保留"},
            "ingest": {"auto_png": False, "existing": 1},
            "safemode": {"enabled": False, "blur_mode": False},
            "web": {"access_pin": "", "mobile_enabled": False},
        })

        # 单独运行本测试时勿让壁纸缓存退出回调在路径恢复后写入真实目录。
        if "core.wallpaper_trace" not in sys.modules:
            from core import wallpaper_trace
            atexit.unregister(wallpaper_trace._flush_md5_cache)
        from web.system import activity, dirty
        from web import server

        self.server = server
        self.enterContext(patch.object(server, "_config", config.load_config()))
        self.dirty_state = self.enterContext(patch.object(dirty, "_dirty_state", {"rev": 0, "scopes": {}}))
        self.enterContext(patch.dict(activity._ACT_STATE))
        self.enterContext(patch.object(server, "_db", side_effect=AssertionError("不应访问数据库")))
        for hook in ("_launcher_apply", "_tunnel_status", "_tunnel_set"):
            self.enterContext(patch.object(server, hook, None))
        self.app = server.create_app()
        self.app.testing = True
        self.client = self.app.test_client()

    def _saved(self):
        return json.loads(self.file.read_text(encoding="utf-8"))

    def test_routes_keep_methods_endpoints_and_order(self):
        expected = [({method}, path, endpoint, owner)
                    for owner, items in _ROUTES.items() for method, path, endpoint in items]
        paths_under_test = {entry[1] for entry in expected}
        actual = []
        for rule in self.app.url_map.iter_rules():
            owner = self.app.view_functions[rule.endpoint].__module__
            if rule.rule in paths_under_test or owner in _ROUTES:
                actual.append((rule.methods - {"HEAD", "OPTIONS"}, rule.rule, rule.endpoint, owner))
        self.assertEqual(actual, expected)

    def test_onboarding_complete_persists_without_login(self):
        self.assertEqual(self.client.get("/api/onboarding").get_json(), {"needed": True})
        self.assertEqual(self.client.post("/api/onboarding/complete").get_json(), {"ok": True})
        self.assertEqual(self.client.get("/api/onboarding").get_json(), {"needed": False})
        self.assertTrue(self._saved()["onboarding"]["completed_at"])

    def test_env_uses_bundled_driver_major_version(self):
        fake = self.root / "driver"
        fake.touch()
        with patch("utils.browser._edge_info", return_value=("edge", "124.0.1")), \
                patch("utils.browser._driver_version", side_effect=["124.1.0", "125.1.0"]), \
                patch.object(paths, "resource", return_value=fake):
            self.assertEqual(self.client.get("/api/env").get_json()["driver"],
                             {"bundled": True, "version": "124.1.0", "matched": True})
            self.assertFalse(self.client.get("/api/env").get_json()["driver"]["matched"])

    def test_safemode_and_ingest_take_effect_without_restarting(self):
        self.client.post("/api/safemode", json={"enabled": True, "blur_mode": True})
        self.assertEqual(self.client.get("/api/safemode").get_json(),
                         {"enabled": True, "blur_mode": False})
        self.assertTrue({"settings", "artworks"} <= self.dirty_state["scopes"].keys())
        self.client.post("/api/ingest", json={"auto_png": True, "unknown": True})
        self.assertEqual(self.client.get("/api/ingest").get_json(), {"auto_png": True})
        self.assertTrue(config.ingest_auto_png())
        self.assertEqual(self._saved()["ingest"], {"auto_png": True, "existing": 1})

    def test_unknown_switches_never_write(self):
        before = self.file.read_bytes()
        for route in ("/api/launcher", "/api/ingest", "/api/paths"):
            with self.subTest(route=route):
                response = self.client.post(route, json={"unrelated": True})
                self.assertEqual(response.status_code, 400)
                self.assertFalse(response.get_json()["ok"])
        self.assertEqual(self.file.read_bytes(), before)

    def test_launcher_uses_late_hook_and_only_saves_supported_keys(self):
        seen = []

        def apply(changes):
            seen.append((changes, self._saved()["launcher"]))
            return {"auto_open_browser": "startup_only"}

        self.server.set_launcher_apply(apply)
        change = {"auto_open_browser": True}
        response = self.client.post("/api/launcher", json={**change, "extra": True})
        self.assertEqual(response.get_json(), {"ok": True, **change, "applied": {
            "auto_open_browser": "startup_only"}})
        self.assertEqual(seen, [(change, {"tray_enabled": True, "existing": "保留", **change})])
        self.assertEqual(set(self.client.get("/api/launcher").get_json()), set(config.LAUNCHER_DEFAULTS))
        self.server.set_launcher_apply(None)
        self.assertIsNone(self.client.post("/api/launcher", json=change).get_json()["applied"])

    def test_launcher_reports_application_error_after_saving(self):
        self.server.set_launcher_apply(Mock(side_effect=RuntimeError("模拟托盘异常")))
        resp = self.client.post("/api/launcher", json={"tray_enabled": False})
        self.assertTrue(resp.get_json()["ok"])
        self.assertEqual(resp.get_json()["applied"], {"error": "模拟托盘异常"})
        self.assertFalse(self._saved()["launcher"]["tray_enabled"])

    def test_failed_save_does_not_change_runtime_or_invoke_callbacks(self):
        apply = Mock()
        toggle = Mock()
        self.server.set_launcher_apply(apply)
        self.server.set_tunnel_ctl(None, toggle)
        before = self.file.read_bytes()
        with patch.object(config, "save_user_config", side_effect=OSError("只读")):
            for route, body in (("/api/launcher", {"wall_widget": True}),
                                ("/api/tunnel", {"on": True, "pin": "234567"}),
                                ("/api/ingest", {"auto_png": True}),
                                ("/api/safemode", {"enabled": True}),
                                ("/api/onboarding/complete", {})):
                with self.subTest(route=route):
                    resp = self.client.post(route, json=body)
                    self.assertEqual(resp.status_code, 500)
                    self.assertIn("只读", resp.get_json()["error"])
        apply.assert_not_called()
        toggle.assert_not_called()
        self.assertEqual(self.server._config["web"]["access_pin"], "")
        self.assertEqual(self.file.read_bytes(), before)
        self.assertEqual(self.dirty_state["rev"], 0)

    def test_tunnel_pin_updates_live_guard_before_late_hook(self):
        pin = "384727"
        self.assertFalse(self.client.get("/api/tunnel").get_json()["connected"])
        peer = self.server.create_app().test_client()
        seen = []

        def toggle(enabled):
            seen.append((enabled, self._saved()["web"]["access_pin"],
                         self.server._config["web"]["access_pin"]))
            return {"ok": True}

        self.server.set_tunnel_ctl(lambda: {"running": True}, toggle)
        response = self.client.post("/api/tunnel", json={"pin": pin, "on": True})
        self.assertEqual(response.get_json(), {"ok": True, "enabled": True})
        self.assertEqual(seen, [(True, pin, pin)])
        status = self.client.get("/api/tunnel").get_json()
        self.assertTrue(status["connected"] and status["running"] and status["pin_set"])
        self.assertNotIn(pin, str(status))
        locked = peer.get("/api/tunnel", headers={"CF-Ray": "synthetic"})
        self.assertEqual(locked.status_code, 401)
        self.assertTrue(locked.get_json()["need_pin"])

    def test_tunnel_log_masks_pin_but_keeps_ordinary_fields(self):
        pin = "891275"
        self.log.reset_mock()
        response = self.client.post("/api/tunnel", json={"pin": pin, "ACCESS_PIN": pin,
                                                        "pin_set": True, "mapping": "visible"})
        self.assertEqual(response.get_json(), {"ok": True, "pin_set": True})
        bodies = [call.kwargs["body"] for call in self.log.call_args_list
                  if call.args[:2] == ("HTTP", "POST /api/tunnel")]
        self.assertEqual(len(bodies), 1)
        self.assertNotIn(pin, str(self.log.call_args_list))
        self.assertIn("pin_set=True", bodies[0])
        self.assertIn("mapping=visible", bodies[0])

    def test_tunnel_accepts_saved_non_ascii_digits_and_handles_wrong_input(self):
        pin = "１２３４５６"
        saved = self.client.post("/api/tunnel", json={"pin": pin})
        self.assertEqual(saved.get_json(), {"ok": True, "pin_set": True})
        headers = {"CF-Ray": "synthetic"}
        denied = self.client.post("/unlock", data={"pin": "错误输入"}, headers=headers)
        self.assertEqual(denied.status_code, 401)
        self.assertEqual(self.client.get("/api/tunnel", headers=headers).status_code, 401)
        accepted = self.client.post("/unlock", data={"pin": pin}, headers=headers)
        self.assertEqual(accepted.status_code, 302)
        self.assertEqual(self.client.get("/api/tunnel", headers=headers).status_code, 200)

    def test_tunnel_rejects_invalid_pin_before_switching(self):
        toggle = Mock()
        self.server.set_tunnel_ctl(None, toggle)
        for bad in ("", "123", "1234567890123", "abcd"):
            with self.subTest(pin=bad):
                self.assertEqual(self.client.post("/api/tunnel", json={"pin": bad, "on": True}).status_code, 400)
        toggle.assert_not_called()
        self.assertFalse(self._saved()["web"]["access_pin"])

    def test_path_snapshot_reflects_saved_values_before_restart(self):
        running_root = paths.data_root()
        data = self.root / "new-data"
        change = {"data_root_override": str(data), "img_subdir": "art"}
        response = self.client.post("/api/paths", json=change).get_json()
        self.assertTrue(response["restart_required"])
        self.assertEqual(self._saved()["paths"], change)
        self.assertEqual(Path(response["effective"]["img"]), data / "art")
        self.assertEqual(self.client.get("/api/paths").get_json(), {
            key: response[key] for key in ("saved", "defaults", "effective", "sizes")})
        self.assertEqual(paths.data_root(), running_root)
        self.assertEqual(self.server._config["paths"]["img_subdir"], "img")

    def test_invalid_paths_do_not_change_config(self):
        before = self.file.read_bytes()
        for key, bad in (("img_subdir", ".."), ("img_subdir", "a/b"),
                         ("data_root_override", "relative"), ("temp_root_override", "relative")):
            with self.subTest(field=key):
                response = self.client.post("/api/paths", json={key: bad})
                self.assertEqual(response.status_code, 400)
                self.assertFalse(response.get_json()["ok"])
        self.assertEqual(self.file.read_bytes(), before)

    def test_picker_cancel_failure_and_save(self):
        before = self.file.read_bytes()
        target = self.root / "new-temp"
        with patch("utils.folder_dialog.pick_folder", side_effect=[None, OSError("不可用"), str(target)]):
            cancelled = self.client.post("/api/paths/pick", json={"which": "temp"})
            self.assertTrue(cancelled.get_json()["cancelled"])
            failed = self.client.post("/api/paths/pick", json={"which": "temp"})
            self.assertEqual(failed.status_code, 500)
            self.assertIn("不可用", failed.get_json()["error"])
            self.assertEqual(self.file.read_bytes(), before)
            saved = self.client.post("/api/paths/pick", json={"which": "temp"}).get_json()
        self.assertTrue(saved["ok"] and saved["saved"] and saved["restart_required"])
        self.assertEqual(self._saved()["paths"], {"temp_root_override": str(target)})


if __name__ == "__main__":
    unittest.main()
