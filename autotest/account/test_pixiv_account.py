"""离线验证 web.account.pixiv_account 的真实文件行为: 临时目录 + 模拟账号 + 假线程。

不碰真实 config / 凭据 / 网络: paths.data_root 与 paths.user_data 仅在 fixture 内打桩,
手动执行模拟线程, 保证探测时点在用例控制下。
"""
import json
import unittest
from pathlib import Path
from unittest import mock

from flask import Flask

from utils import paths
from web.account import pixiv_account as pa
from autotest.tempdir import _SmokeTempDir

COOKIE = "cookies.bin"


class AccountFixture(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(_SmokeTempDir()))
        self.cookie_file = self.root / COOKIE
        self.account_file = self.root / "account.json"
        self.enterContext(mock.patch.object(paths, "data_root", return_value=self.root))
        self.enterContext(mock.patch.object(paths, "user_data", side_effect=lambda name: self.root / name))
        self.enterContext(mock.patch.object(pa, "_account_probing", False))
        self.enterContext(mock.patch.object(pa, "_account_revision", 0))
        # 保留 Thread 的真实构造参数，只拦截启动，按需手动执行 run()。
        self.start = self.enterContext(mock.patch.object(pa.threading.Thread, "start", autospec=True))

    @staticmethod
    def make_client(login=True, info=None):
        client = mock.Mock()
        client.ensure_login.return_value = login
        client.fetch_logged_in_user.return_value = info
        return client

    def write_cookie(self):
        self.cookie_file.write_bytes(b"synthetic")

    def probe(self, get_client):
        self.start.reset_mock()
        pa.maybe_probe_account_background(lambda: self.cookie_file, get_client)
        if not self.start.called:
            return None
        self.start.assert_called_once()
        return self.start.call_args.args[0]


class AccountStoreTests(AccountFixture):
    def test_cookies_path_from_config(self):
        self.assertEqual(pa.cookies_path({"paths": {"cookies_filename": COOKIE}}), self.cookie_file)

    def test_http_session_uses_current_account_and_preserves_empty_cookie_handling(self):
        with mock.patch("utils.sec.load_cookies_smart", return_value=[]) as load, \
                mock.patch("core.search_client.build_pixiv_http_session") as build:
            self.assertIsNone(pa.http_session(self.cookie_file, pa.load_account, require_cookies=True))
            build.assert_not_called()
            pa.http_session(self.cookie_file, pa.load_account)
            build.assert_called_once_with([], "")
            load.return_value = [mock.sentinel.cookie]
            for user_id in (123, 456):
                pa.save_account({"user_id": user_id})
                session = pa.http_session(self.cookie_file, pa.load_account)
                self.assertIs(session, build.return_value)
                load.assert_called_with(str(self.cookie_file), upgrade=False)
                build.assert_called_with(load.return_value, str(user_id))

    def test_save_load_clear_roundtrip(self):
        self.assertIsNone(pa.load_account())
        pa.save_account({"user_id": "u1", "name": "假昵称"})
        self.assertEqual(pa.load_account(), {"user_id": "u1", "name": "假昵称"})
        self.assertEqual(
            json.loads(self.account_file.read_text(encoding="utf-8"))["user_id"], "u1")
        pa.clear_account()
        self.assertFalse(self.account_file.exists())
        self.assertIsNone(pa.load_account())
        self.assertGreaterEqual(pa._account_revision, 2)

    def test_invalid_payloads_are_none(self):
        self.account_file.write_text("{not json", encoding="utf-8")
        self.assertIsNone(pa.load_account())
        for bad in ([], {}, {"user_id": ""}, {"name": "x"}):
            self.account_file.write_text(json.dumps(bad), encoding="utf-8")
            self.assertIsNone(pa.load_account())


class AccountSettingsTests(unittest.TestCase):
    def setUp(self):
        app = Flask(__name__)
        app.testing = True
        self.session = mock.Mock()
        self.reporter = mock.Mock()
        pa.register(app, get_session=self.session, reporter=self.reporter)
        self.client = app.test_client()
        self.load = self.enterContext(mock.patch("utils.config.load_config"))
        self.save = self.enterContext(mock.patch("utils.config.save_user_config"))

    def test_read_rechecks_settings_and_login(self):
        self.load.side_effect = [{}, {"pixiv_actions": {"auto_bookmark": True, "bookmark_private": True}}]
        self.session.side_effect = [None, object()]
        for enabled in (False, True):
            self.assertEqual(self.client.get("/api/pixiv-actions").get_json(), {
                "auto_bookmark": enabled, "bookmark_private": enabled, "logged_in": enabled})
        self.save.assert_not_called()

    def test_write_updates_only_requested_settings(self):
        self.assertEqual(self.client.post("/api/pixiv-actions", json={"other": 1}).status_code, 400)
        self.save.assert_not_called()
        resp = self.client.post("/api/pixiv-actions", json={"bookmark_private": 1, "other": 1})
        self.assertEqual(resp.get_json(), {"ok": True, "bookmark_private": True})
        self.save.assert_called_once_with({"pixiv_actions": {"bookmark_private": True}})

    def test_write_failure_does_not_report_success(self):
        self.save.side_effect = OSError("只读")
        resp = self.client.post("/api/pixiv-actions", json={"auto_bookmark": True})
        self.assertEqual(resp.status_code, 500)
        self.assertEqual(resp.get_json(), {"ok": False, "error": "只读"})
        self.reporter.assert_not_called()


class ProbeStartTests(AccountFixture):
    def test_skip_without_cookies(self):
        thread = self.probe(lambda **kw: self.fail("无 cookie 不应创建客户端"))
        self.assertIsNone(thread)
        self.assertFalse(pa._account_probing)

    def test_skip_when_account_exists(self):
        self.write_cookie()
        pa.save_account({"user_id": "old"})
        revision = pa._account_revision
        thread = self.probe(lambda **kw: self.fail("资料已存在不应探测"))
        self.assertIsNone(thread)
        self.assertEqual(pa.load_account(), {"user_id": "old"})
        self.assertEqual(pa._account_revision, revision)

    def test_probe_starts_one_daemon(self):
        self.write_cookie()
        thread = self.probe(lambda **kw: None)
        self.assertIsNotNone(thread)
        self.assertTrue(thread.daemon)
        self.assertTrue(pa._account_probing)


class ProbeRunTests(AccountFixture):
    def test_success_writes_account_and_resets_flag(self):
        self.write_cookie()
        client = self.make_client(True, {"user_id": "u9", "name": "假"})
        getter = mock.Mock(return_value=client)
        thread = self.probe(getter)
        thread.run()
        getter.assert_called_once_with(headless=True)
        client.ensure_login.assert_called_once_with()
        client.fetch_logged_in_user.assert_called_once_with()
        self.assertEqual(pa.load_account(), {"user_id": "u9", "name": "假"})
        self.assertFalse(pa._account_probing)

    def test_not_logged_in_or_bad_info_writes_nothing(self):
        cases = [
            dict(login=False, info={"user_id": "u"}),
            dict(login=True, info=None),
            dict(login=True, info={}),
            dict(login=True, info={"name": "无uid"}),
        ]
        for case in cases:
            with self.subTest(case=case):
                self.write_cookie()
                thread = self.probe(mock.Mock(return_value=self.make_client(**case)))
                thread.run()
                self.assertIsNone(pa.load_account())
                self.assertFalse(pa._account_probing)

    def test_failure_is_retryable(self):
        self.write_cookie()

        def boom(**kw):
            raise RuntimeError("模拟网络失败")

        thread = self.probe(boom)
        thread.run()
        self.assertFalse(pa._account_probing)
        self.assertIsNone(pa.load_account())
        retry = self.probe(mock.Mock(
            return_value=self.make_client(True, {"user_id": "u2"})))
        self.assertIsNotNone(retry, "失败后应可再次探测")
        retry.run()
        self.assertEqual(pa.load_account(), {"user_id": "u2"})

    def test_cookie_deleted_before_result_is_not_rewritten(self):
        self.write_cookie()

        def drop_cookie(**kw):
            self.cookie_file.unlink()  # 探测已启动, 返回结果前 cookie 被删
            return self.make_client(True, {"user_id": "gone"})

        thread = self.probe(drop_cookie)
        self.assertTrue(pa._account_probing)
        thread.run()
        self.assertFalse(self.account_file.exists(), "cookie 已删, 结果不得补写")
        self.assertIsNone(pa.load_account())
        self.assertFalse(pa._account_probing)
        # 无 cookie 时不再探测
        self.assertIsNone(self.probe(lambda **kw: self.fail("无 cookie 不应探测")))
        # 补回 cookie 后方可重试并落盘
        self.write_cookie()
        rev_before = pa._account_revision
        retry = self.probe(mock.Mock(
            return_value=self.make_client(True, {"user_id": "u3"})))
        self.assertIsNotNone(retry, "cookie 恢复后应可重试")
        retry.run()
        self.assertEqual(pa.load_account(), {"user_id": "u3"})
        self.assertGreater(pa._account_revision, rev_before)

    def test_late_result_after_save_is_ignored(self):
        self.write_cookie()
        old = self.make_client(True, {"user_id": "stale"})
        thread = self.probe(mock.Mock(return_value=old))
        pa.save_account({"user_id": "fresh"})  # 探测在途时用户重新登录
        thread.run()
        self.assertEqual(pa.load_account(), {"user_id": "fresh"})
        self.assertFalse(pa._account_probing)

    def test_late_result_after_clear_does_not_revive(self):
        self.write_cookie()

        def clear_inside(**kw):
            pa.clear_account()  # 用户在探测期间退出登录, cookie 文件仍在
            return self.make_client(True, {"user_id": "ghost"})

        thread = self.probe(clear_inside)
        thread.run()
        self.assertTrue(self.cookie_file.exists())
        self.assertFalse(self.account_file.exists(), "退出后探测结果不得复活账号")
        self.assertIsNone(pa.load_account())
        self.assertFalse(pa._account_probing)

    def test_duplicate_start_ignored_while_probing(self):
        self.write_cookie()
        first = self.probe(lambda **kw: None)
        second = self.probe(lambda **kw: self.fail("进行中不应再启动"))
        self.assertIsNone(second)
        first.run()
        self.assertFalse(pa._account_probing)


class ProbeFailureTests(AccountFixture):
    def test_start_failure_then_retry(self):
        self.write_cookie()
        self.start.side_effect = RuntimeError("模拟线程启动失败")
        self.probe(mock.Mock())
        self.assertFalse(pa._account_probing)
        self.start.side_effect = None
        retry = self.probe(mock.Mock(return_value=self.make_client(True, {"user_id": "u5"})))
        retry.run()
        self.assertEqual(pa.load_account(), {"user_id": "u5"})
        self.assertFalse(pa._account_probing)

    def test_running_probe_skips_even_path_check(self):
        self.write_cookie()
        running = self.probe(lambda **kw: None)
        broken_path = mock.Mock(side_effect=OSError("模拟路径检查失败"))
        pa.maybe_probe_account_background(broken_path, mock.Mock())
        broken_path.assert_not_called()
        self.start.assert_called_once()
        self.assertTrue(pa._account_probing)
        running.run()
        self.assertFalse(pa._account_probing)

    def test_check_exception_then_retry(self):
        self.write_cookie()
        pa.maybe_probe_account_background(mock.Mock(side_effect=OSError("模拟检查失败")), mock.Mock())
        self.start.assert_not_called()
        self.assertFalse(pa._account_probing)
        retry = self.probe(mock.Mock(return_value=self.make_client(True, {"user_id": "u6"})))
        retry.run()
        self.assertEqual(pa.load_account(), {"user_id": "u6"})
        self.assertFalse(pa._account_probing)


if __name__ == "__main__":
    unittest.main()
