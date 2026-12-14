"""用临时配置和 Flask 测试客户端验证访问密码及页面接线。"""
import atexit
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from utils import activity_log, paths


class TestAccessRoutes(unittest.TestCase):
    pin = "654321"
    proxy = {"CF-Ray": "synthetic"}

    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(paths, "writable_root", return_value=root))
        self.enterContext(patch.object(paths, "_CFG_CACHE", {}))
        self.enterContext(patch.object(paths, "_CLEANUP_REGISTERED", True))
        self.enterContext(patch.object(activity_log, "start"))
        self.log = self.enterContext(patch.object(activity_log, "log"))
        self.pick = self.enterContext(patch("utils.folder_dialog.pick_folder"))
        if "core.wallpaper_trace" not in sys.modules:
            from core import wallpaper_trace
            atexit.unregister(wallpaper_trace._flush_md5_cache)
        from web.system import activity
        from web import server

        self.server = server
        self.enterContext(patch.dict(activity._ACT_STATE))
        self.enterContext(patch.object(server, "_config", {
            "paths": {"img_subdir": "img"}, "web": {"access_pin": self.pin},
        }))
        self.enterContext(patch.object(server, "_db", side_effect=AssertionError("不应访问图库")))
        self.enterContext(patch.object(server, "mark_dirty"))
        self.app = server.create_app()
        self.app.testing = True
        self.client = self.app.test_client()

    def test_page_endpoints_and_first_hook(self):
        rules = [(r.rule, r.endpoint, r.methods - {"OPTIONS", "HEAD"})
                 for r in self.app.url_map.iter_rules()
                 if self.app.view_functions[r.endpoint].__module__ == "web.system.pages"]
        self.assertEqual(rules, [
            ("/", "index", {"GET"}),
            ("/static/<path:filename>", "static_files", {"GET"}),
            ("/favicon.ico", "favicon_ico", {"GET"}),
            ("/manifest.webmanifest", "manifest_webmanifest", {"GET"}),
            ("/sw.js", "service_worker", {"GET"}),
        ])
        self.assertEqual(self.app.url_map.bind("localhost").match("/static/app.js")[0], "static")
        self.assertFalse(any(r.rule == "/unlock" for r in self.app.url_map.iter_rules()))
        before = self.app.before_request_funcs[None]
        self.assertEqual([(f.__module__, f.__name__) for f in before],
                         [("web.system.access", "_guard_access"), ("web.system.activity", "_act_timer_start")])

    def test_direct_and_forwarded_requests_use_current_config(self):
        for addr in ("127.0.0.1", "::1"):
            local = {"REMOTE_ADDR": addr}
            self.assertEqual(self.client.get("/api/version", environ_base=local).status_code, 200)
            for header in ("CF-Connecting-IP", "CF-Ray", "X-Forwarded-For"):
                with self.subTest(addr=addr, header=header):
                    reply = self.client.get("/api/version", environ_base=local, headers={header: "synthetic"})
                    self.assertEqual(reply.status_code, 401)
                    self.assertEqual(reply.get_json(), {"ok": False, "need_pin": True, "error": "需要访问密码"})
        remote = {"REMOTE_ADDR": "192.0.2.1"}
        self.assertEqual(self.client.get("/api/version", environ_base=remote).status_code, 401)
        with patch.object(self.server, "_config", {"web": {"access_pin": ""}}):
            self.assertEqual(self.client.get("/api/version", environ_base=remote).status_code, 200)

    def test_locked_page_static_files_and_incorrect_pin(self):
        for url in ("/", "/unlock", "/static/app.js", "/favicon.ico", "/manifest.webmanifest", "/sw.js"):
            with self.subTest(url=url), self.client.get(url, headers=self.proxy) as response:
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.mimetype, "text/html")
                html = response.get_data(as_text=True)
                self.assertIn('action="/unlock"', html)
                self.assertIn('type="password"', html)
                self.assertNotIn(self.pin, html)
                self.assertNotIn("密码不对", html)
        wrong = self.client.post("/unlock", data={"pin": "没有通过"}, headers=self.proxy)
        self.assertEqual(wrong.status_code, 401)
        self.assertIn("密码不对", wrong.get_data(as_text=True))
        self.assertNotIn("Set-Cookie", wrong.headers)
        self.assertNotIn("没有通过", str(self.log.call_args_list))

    def test_unlock_keeps_local_only_actions_local_and_pin_changes_apply_immediately(self):
        accepted = self.client.post("/unlock?next=/", data={"pin": self.pin}, headers=self.proxy)
        self.assertEqual(accepted.status_code, 302)
        self.assertEqual(accepted.location, "/")
        cookie = self.client.get_cookie("vixiq_access")
        self.assertTrue(cookie.http_only)
        self.assertEqual(cookie.same_site, "Lax")
        self.assertEqual(cookie.max_age, 30 * 24 * 3600)
        self.assertNotIn(self.pin, str(self.log.call_args_list))
        self.assertEqual(self.client.get("/api/version", headers=self.proxy).status_code, 200)
        with self.client.get("/static/style.css", headers=self.proxy) as css:
            self.assertEqual(css.mimetype, "text/css")
        result = self.client.post("/api/tags/pick-folder", json={}, headers=self.proxy)
        self.assertEqual(result.status_code, 403)
        self.assertTrue(result.get_json()["remote"])
        self.pick.assert_not_called()

        local = self.app.test_client()
        saved = local.post("/api/tunnel", json={"pin": "778899"})
        self.assertEqual(saved.get_json(), {"ok": True, "pin_set": True})
        self.assertEqual(self.client.get("/api/version", headers=self.proxy).status_code, 401)
        new = self.client.post("/unlock", data={"pin": "778899"}, headers=self.proxy)
        self.assertEqual(new.status_code, 302)
        self.assertEqual(self.client.get("/api/version", headers=self.proxy).status_code, 200)

    def test_unlock_redirect_uses_local_destinations(self):
        for target, expected in (("/?tab=library", "/?tab=library"), ("https://example.org", "/"),
                                 ("//example.org", "/"), ("/bad\\path", "/"), ("/bad\npath", "/")):
            with self.subTest(target=target):
                reply = self.app.test_client().post("/unlock", headers=self.proxy,
                                                    query_string={"next": target}, data={"pin": self.pin})
                self.assertEqual(reply.status_code, 302)
                self.assertEqual(reply.location, expected)
