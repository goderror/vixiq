"""登录路由、共享浏览器与账号回填的离线回归。只使用临时数据和模拟浏览器。"""

import atexit
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from flask import Flask


_AUTH_RULES = [
    ("GET", "/api/auth/status", "api_auth_status"),
    ("GET", "/api/auth/avatar", "api_auth_avatar"),
    ("POST", "/api/auth/login", "api_auth_login"),
    ("GET", "/api/auth/login-status", "api_auth_login_status"),
    ("POST", "/api/auth/cancel-login", "api_auth_cancel_login"),
    ("POST", "/api/auth/show-browser", "api_auth_show_browser"),
    ("POST", "/api/auth/hide-browser", "api_auth_hide_browser"),
    ("POST", "/api/auth/reset-client", "api_auth_reset"),
    ("POST", "/api/auth/logout", "api_auth_logout"),
]


class TestAuthRoutes(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.cookies = root / "cookies.bin"
        self.enterContext(patch("utils.paths.user_config_path", return_value=root / "user.json"))
        self.enterContext(patch("utils.paths.user_data", return_value=self.cookies))
        self.enterContext(patch("utils.paths.data_root", return_value=root))
        self.enterContext(patch("utils.paths.browser_temp_root", return_value=root / "browser"))
        self.enterContext(patch("utils.activity_log.start"))
        self.enterContext(patch("utils.activity_log.log"))
        self.enterContext(patch("utils.audit_log.record"))
        self.enterContext(patch("socket.socket.connect", side_effect=AssertionError("不应联网")))

        from web.account import auth, pixiv_account

        self.auth = auth
        self.accounts = pixiv_account
        self.enterContext(patch.object(auth, "_manual_driver", None))
        self.enterContext(patch.object(auth, "_login_attempt", None))
        self.enterContext(patch.object(auth, "_login_state",
                                       {"state": "idle", "msg": "", "account": None}))
        self.enterContext(patch.object(pixiv_account, "_account_probing", False))
        self.enterContext(patch.object(pixiv_account, "_account_revision", 0))
        self.urlopen = self.enterContext(patch.object(auth, "urlopen"))

        # 只排队不启动线程，测试可按指定顺序运行过期与当前登录任务。
        self.pending = []
        self.enterContext(patch("threading.Thread.start", autospec=True,
                                side_effect=lambda thread: self.pending.append(thread.run)))
        self.info = {"user_id": "123", "name": "demo"}
        self.driver = Mock(current_url="https://www.pixiv.net/")
        self.make_browser = self.enterContext(patch(
            "utils.browser.make_browser", return_value=(self.driver, None)))
        self.fetch_user = self.enterContext(patch(
            "utils.browser.fetch_pixiv_user", return_value=self.info))
        self.save_cookies = self.enterContext(patch("core.auth.save_cookies", return_value=True))
        self.get_client = Mock()
        self.reset_client = Mock()
        self.reporter = Mock()
        self.config = {"paths": {"cookies_filename": self.cookies.name}, "web": {"access_pin": ""}}
        app = Flask(__name__)
        app.testing = True
        auth.register(app, get_config=lambda: self.config, cookies_path=lambda: self.cookies,
                      load_account=pixiv_account.load_account, get_search_client=self.get_client,
                      reset_search_client=self.reset_client, reporter=self.reporter)
        self.client = app.test_client()

    def _run(self, *, polls=1):
        self.assertEqual(len(self.pending), 1)
        with patch("time.sleep", side_effect=[None] * polls + [AssertionError("不应反复等待")]):
            self.pending.pop()()

    def _login_status(self):
        return self.client.get("/api/auth/login-status").get_json()

    def _isolated_server(self):
        # 首次导入 server 会登记壁纸缓存退出写入，届时临时路径已撤销。
        # 只撤销本用例触发的登记，保留其它测试在此之前注册的回调。
        if "core.wallpaper_trace" not in sys.modules:
            from core import wallpaper_trace
            atexit.unregister(wallpaper_trace._flush_md5_cache)
        from web import server

        self.enterContext(patch.object(server, "_config", self.config))
        self.enterContext(patch.object(server, "_db", side_effect=AssertionError("不应访问数据库")))
        self.enterContext(patch.object(server, "_search_client", None))
        self.enterContext(patch.object(server, "_search_client_headless", True))
        return server

    def test_rules(self):
        server = self._isolated_server()
        app = server.create_app()
        actual = []
        for rule in app.url_map.iter_rules():
            owner = app.view_functions[rule.endpoint].__module__
            if rule.rule.startswith("/api/auth/") or owner == "web.account.auth":
                actual.append((rule.methods - {"HEAD", "OPTIONS"}, rule.rule, rule.endpoint, owner))
        self.assertEqual(actual, [({m}, p, e, "web.account.auth") for m, p, e in _AUTH_RULES])
        actions = [(r.methods - {"HEAD", "OPTIONS"}, r.endpoint,
                    app.view_functions[r.endpoint].__module__)
                   for r in app.url_map.iter_rules() if r.rule == "/api/pixiv-actions"]
        self.assertEqual(actions, [
            ({"GET"}, "api_pixiv_actions_get", "web.account.pixiv_account"),
            ({"POST"}, "api_pixiv_actions_set", "web.account.pixiv_account"),
        ])

    def test_server_uses_current_account_and_reset_callback(self):
        server = self._isolated_server()
        client = server.create_app().test_client()
        with patch.object(server, "_load_account", return_value=self.info), \
                patch.object(server, "_reset_search_client") as reset:
            self.assertEqual(client.get("/api/auth/status").get_json()["account"], self.info)
            self.assertEqual(client.post("/api/auth/reset-client").get_json(), {"status": "ok"})
            reset.assert_called_once()

    def test_cleanup_respects_starting_browser_and_shutdown_cancels_it(self):
        server = self._isolated_server()
        root = self.cookies.parent
        self.client.post("/api/auth/login")
        self.assertIn("browser", server._temp_active_reasons(root))
        with patch.object(server, "_reset_search_client") as reset:
            server._close_all_browsers()
            reset.assert_called_once()
        self._run()
        self.make_browser.assert_not_called()
        self.assertNotIn("browser", server._temp_active_reasons(root))

    def test_fast_exit_detaches_login_browser_without_waiting_for_quit(self):
        server = self._isolated_server()
        self.client.post("/api/auth/login")
        self._run()
        self.driver.service.process.pid = 12345
        with patch.object(server.proc, "run") as run, \
                patch("utils.browser.kill_orphan_browser_tree") as cleanup:
            server._kill_browsers_fast()
            run.assert_called_once()
            self.assertEqual(run.call_args.args[0][-1], "12345")
            cleanup.assert_called_once()
        self.driver.quit.assert_not_called()
        self.assertFalse(self.auth.manual_browser_busy())
        self.assertEqual(self._login_status()["state"], "idle")

    def test_status_and_missing_avatar(self):
        self.assertEqual(self.client.get("/api/auth/status").get_json(), {
            "cookies_exist": False, "cookies_file": str(self.cookies), "account": None})
        self.assertEqual(self.client.get("/api/auth/avatar").status_code, 204)
        self.urlopen.assert_not_called()
        self.cookies.touch()
        self.accounts.save_account(self.info)
        self.assertEqual(self.client.get("/api/auth/status").get_json(), {
            "cookies_exist": True, "cookies_file": str(self.cookies), "account": self.info})
        self.assertFalse(self.pending)

    def test_login_success_is_consumed_once(self):
        self.assertEqual(self.client.post("/api/auth/login").get_json(), {"status": "opening"})
        self.assertEqual(self._login_status()["state"], "waiting")
        self.assertEqual(self.client.post("/api/auth/login").get_json(), {"status": "already_open"})
        self.make_browser.assert_not_called()
        self._run()
        self.make_browser.assert_called_once_with(
            headless=False, reporter=self.reporter.return_value, config=self.config)
        self.save_cookies.assert_called_once_with(self.driver, self.cookies, self.reporter.return_value)
        self.reset_client.assert_called_once()
        result = self._login_status()
        self.assertEqual(result["state"], "success")
        self.assertEqual(result["account"], self.info)
        self.assertEqual(self._login_status()["state"], "idle")
        self.assertEqual(self.accounts.load_account(), self.info)

    def test_avatar_uses_referer_and_handles_unavailable_image(self):
        self.accounts.save_account({**self.info, "avatar": "https://example.invalid/avatar"})
        response = self.urlopen.return_value.__enter__.return_value
        response.read.return_value = b"synthetic"
        response.headers = {"Content-Type": "image/png"}
        img = self.client.get("/api/auth/avatar")
        self.assertEqual((img.status_code, img.content_type, img.data), (200, "image/png", b"synthetic"))
        self.assertEqual(img.headers["Cache-Control"], "max-age=86400")
        self.assertEqual(self.urlopen.call_args.args[0].get_header("Referer"), "https://www.pixiv.net/")
        self.urlopen.side_effect = OSError("离线")
        self.assertEqual(self.client.get("/api/auth/avatar").status_code, 204)

    def test_cancel_while_browser_is_starting_closes_unpublished_window(self):
        def create(**kwargs):
            self.client.post("/api/auth/cancel-login")
            return self.driver, None

        self.make_browser.side_effect = create
        self.client.post("/api/auth/login")
        self._run()
        self.driver.quit.assert_called_once()
        self.driver.get.assert_not_called()
        self.assertFalse(self.auth.manual_browser_busy())
        self.assertEqual(self._login_status()["state"], "idle")
        self.save_cookies.assert_not_called()

    def test_logout_while_user_info_is_in_flight_prevents_save(self):
        def late_result(driver):
            self.client.post("/api/auth/logout")
            return self.info

        self.fetch_user.side_effect = late_result
        self.client.post("/api/auth/login")
        self._run()
        self.driver.quit.assert_called_once()
        self.reset_client.assert_called_once()
        self.save_cookies.assert_not_called()
        self.assertIsNone(self.accounts.load_account())
        self.assertEqual(self._login_status(), {"state": "idle", "account": None, "msg": ""})

    def test_timeout_releases_waiting_and_preserves_window_until_closed(self):
        self.client.post("/api/auth/login")
        with patch.object(self.auth, "_POLL_TIMEOUT", 0):
            self._run()
        state = self._login_status()
        self.assertEqual(state["state"], "idle")
        self.assertIn("超时", state["msg"])
        self.assertTrue(self.auth.manual_browser_busy())
        self.driver.quit.assert_not_called()
        self.client.post("/api/auth/cancel-login")
        self.driver.quit.assert_called_once()
        self.assertFalse(self.auth.manual_browser_busy())

    def test_login_error_allows_retry(self):
        self.make_browser.side_effect = RuntimeError("浏览器启动失败")
        self.client.post("/api/auth/login")
        self._run()
        state = self._login_status()
        self.assertEqual(state["state"], "idle")
        self.assertIn("浏览器启动失败", state["msg"])
        self.save_cookies.assert_not_called()
        self.assertIsNone(self.accounts.load_account())
        self.make_browser.side_effect = None
        self.client.post("/api/auth/login")
        self._run()
        self.assertEqual(self._login_status()["state"], "success")

    def test_thread_start_failure_allows_retry(self):
        with patch("threading.Thread.start", side_effect=RuntimeError("线程不足")):
            self.client.post("/api/auth/login")
        state = self._login_status()
        self.assertEqual(state["state"], "idle")
        self.assertIn("线程不足", state["msg"])
        self.assertFalse(self.auth.manual_browser_busy())
        self.make_browser.assert_not_called()
        self.client.post("/api/auth/login")
        self._run()
        self.assertEqual(self._login_status()["state"], "success")

    def test_cookie_save_retries_before_publishing_account(self):
        self.save_cookies.side_effect = [False, True]
        self.client.post("/api/auth/login")
        with patch.object(self.accounts, "save_account", wraps=self.accounts.save_account) as save:
            self._run(polls=2)
        self.assertEqual(self.save_cookies.call_count, 2)
        save.assert_called_once_with(self.info)
        self.reset_client.assert_called_once()
        self.assertEqual(self._login_status()["state"], "success")
        self.assertEqual(self.accounts.load_account(), self.info)

    def test_cancel_before_open_does_not_overwrite_next_login(self):
        self.client.post("/api/auth/login")
        self.assertTrue(self.auth.manual_browser_busy())
        self.assertEqual(self.client.post("/api/auth/cancel-login").get_json(), {"status": "ok"})
        self.assertFalse(self.auth.manual_browser_busy())
        self.assertEqual(self._login_status()["state"], "idle")
        stale = self.pending.pop()
        self.client.post("/api/auth/login")
        with patch("time.sleep", side_effect=AssertionError("已取消，不应再轮询")):
            stale()
        self.make_browser.assert_not_called()
        self.assertEqual(self._login_status()["state"], "waiting")
        self.save_cookies.assert_not_called()
        self.assertIsNone(self.accounts.load_account())
        self.reset_client.assert_not_called()
        self._run()
        self.assertEqual(self._login_status()["state"], "success")
        self.client.post("/api/auth/cancel-login")
        self.driver.quit.assert_called_once()
        self.assertIsNone(self.auth._manual_driver)

    def test_shared_browser(self):
        self.assertEqual(self.client.post("/api/auth/show-browser").get_json(), {"status": "opening"})
        self._run()
        self.get_client.assert_called_once_with(headless=False)
        browser = self.get_client.return_value
        browser.ensure_login.assert_called_once()
        browser.driver.get.assert_called_once_with("https://www.pixiv.net/")
        self.assertEqual(self.client.post("/api/auth/hide-browser").get_json(), {"status": "ok"})
        self.reset_client.assert_called_once()
        self.assertEqual(self.client.post("/api/auth/reset-client").get_json(), {"status": "ok"})
        self.assertEqual(self.reset_client.call_count, 2)
        self.make_browser.assert_not_called()

    def test_logout(self):
        self.cookies.touch()
        self.accounts.save_account(self.info)
        for removed in (True, False):
            self.assertEqual(self.client.post("/api/auth/logout").get_json(),
                             {"status": "ok", "cookies_removed": removed})
            self.assertFalse(self.cookies.exists())
            self.assertIsNone(self.accounts.load_account())
        self.assertEqual(self.reset_client.call_count, 2)

    def test_account_probe_on_status(self):
        self.cookies.touch()
        browser = self.get_client.return_value
        browser.fetch_logged_in_user.return_value = self.info
        for _ in range(2):
            self.assertIsNone(self.client.get("/api/auth/status").get_json()["account"])
        self._run()
        browser.ensure_login.assert_called_once()
        browser.fetch_logged_in_user.assert_called_once()
        self.assertEqual(self.accounts.load_account(), self.info)
        self.make_browser.assert_not_called()
        self.reset_client.assert_not_called()

    def test_logout_during_login(self):
        self.assertEqual(self.client.post("/api/auth/login").get_json(), {"status": "opening"})
        self.assertEqual(self.client.post("/api/auth/logout").get_json(),
                         {"status": "ok", "cookies_removed": False})
        self._run()
        self.assertEqual(self._login_status()["state"], "idle")
        self.save_cookies.assert_not_called()
        self.assertIsNone(self.accounts.load_account())
        self.reset_client.assert_called_once()

    def test_old_probe_cannot_restore_logged_out_account(self):
        self.cookies.touch()
        self.get_client.return_value.fetch_logged_in_user.return_value = self.info
        self.assertIsNone(self.client.get("/api/auth/status").get_json()["account"])
        self.client.post("/api/auth/logout")
        self.cookies.touch()
        self._run()
        self.get_client.assert_not_called()
        self.assertIsNone(self.accounts.load_account())
        self.assertIsNone(self.client.get("/api/auth/status").get_json()["account"])
        self._run()
        self.assertEqual(self.accounts.load_account(), self.info)


if __name__ == "__main__":
    unittest.main()
