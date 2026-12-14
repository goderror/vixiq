"""离线验证设置页的临时清理和壁纸文案操作。"""
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from flask import Flask

from core import ai_text
from utils import config, paths
from web.settings import ai_settings
from web.library.imports import ingest_temp
from web.settings import temp_cleanup


class TempCleanupTests(unittest.TestCase):
    route = "/api/paths/temp/clean/task"

    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(temp_cleanup, "_TEMP_TASK_ROOT", root))
        self.enterContext(patch.object(temp_cleanup, "_TEMP_TASK", temp_cleanup._empty_task()))
        self.enterContext(patch.object(temp_cleanup, "_TEMP_TASK_EVENTS", {}))
        self.enterContext(patch.object(temp_cleanup, "_TEMP_EXEC_LOCK", threading.Lock()))
        self.enterContext(patch.object(paths, "browser_temp_root", return_value=root / "browser"))
        self.enterContext(patch.object(paths, "temp_root", return_value=root))
        self.root = root
        self.list_entries = paths.list_temp_entries
        self.remove_entry = paths.remove_temp_entry
        self.entries = self.enterContext(patch.object(paths, "list_temp_entries", return_value=[]))
        self.remove = self.enterContext(patch.object(paths, "remove_temp_entry"))
        self.services = temp_cleanup.TempCleanupServices(
            use_lock=threading.RLock(), client_lock=threading.Lock(), manual_lock=threading.Lock(),
            downloads_busy=Mock(return_value=False), browser_busy=Mock(return_value=False),
            get_paths=lambda: {"sizes": {}}, reporter=Mock(), mark_dirty=Mock(),
        )
        self.client = self.make_client()

    def make_client(self):
        app = Flask(__name__)
        app.testing = True
        temp_cleanup.register(app, self.services)
        return app.test_client()

    def test_startup_failure_never_leaves_a_running_task(self):
        for target in ("uuid.uuid4", "threading.Event", "copy.deepcopy", "threading.Thread.start"):
            with self.subTest(target=target):
                with patch(target, side_effect=RuntimeError("模拟初始化失败")):
                    _, task = temp_cleanup._temp_task_start(self.services)
                self.assertEqual(task["status"], "error")
                self.assertIn("模拟初始化失败", task["error"])
                self.assertFalse(temp_cleanup._TEMP_EXEC_LOCK.locked())
                for event in temp_cleanup._TEMP_TASK_EVENTS.values():
                    self.assertTrue(event.is_set())
        self.remove.assert_not_called()
        self.assertTrue(self.client.post("/api/paths/temp/clean").get_json()["ok"])

    def test_start_error_snapshot_matches_polling(self):
        with patch("threading.Thread.start", side_effect=RuntimeError("启动失败")):
            task = self.client.post(self.route).get_json()["task"]
        self.assertEqual(task["status"], "error")
        self.assertEqual(self.client.get(self.route, query_string={"id": task["id"]}).get_json()["task"], task)
        self.assertFalse(temp_cleanup._TEMP_EXEC_LOCK.locked())

    def test_apps_rejoin_one_task_and_reject_stale_id(self):
        peer = self.make_client()
        pending = []
        with patch("threading.Thread.start", autospec=True, side_effect=lambda t: pending.append(t.run)):
            task = self.client.post(self.route).get_json()["task"]
            self.assertEqual(peer.post(self.route).get_json(), {"status": "ok", "already": True, "task": task})
            self.assertEqual(len(pending), 1)
            pending.pop()()
            old = {"id": task["id"]}
            self.assertEqual(peer.get(self.route, query_string=old).get_json()["task"]["status"], "done")
            peer.post(self.route)
            self.assertEqual(self.client.get(self.route, query_string=old).status_code, 404)
            pending.pop()()
        self.assertFalse(temp_cleanup._TEMP_EXEC_LOCK.locked())

    def test_busy_checks_fail_closed(self):
        self.entries.return_value = [{"name": name} for name in ("downloads", "browser")]
        self.services.downloads_busy.side_effect = RuntimeError("无法读取下载状态")
        self.services.browser_busy.side_effect = RuntimeError("无法读取浏览器状态")
        response = self.client.post("/api/paths/temp/clean")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["skipped"], 2)
        self.remove.assert_not_called()

    def clean_ingest_dirs(self):
        # 运行真实扫描和删除，限制在 setUp 创建的独立临时目录内。
        self.entries.side_effect = self.list_entries
        self.remove.side_effect = self.remove_entry
        response = self.client.post(self.route)
        self.assertEqual(response.status_code, 200)
        task_id = response.get_json()["task"]["id"]
        task = temp_cleanup._temp_task_wait(task_id, timeout=10)
        self.assertEqual(task["status"], "done")
        return task

    def test_cleanup_keeps_active_ingest_and_removes_old_leftover(self):
        lock = self.services.use_lock
        active = ingest_temp.new_ingest_tmpdir(use_lock=lock)
        self.addCleanup(ingest_temp.cleanup_ingest_tmpdir, active, use_lock=lock)
        source = active / "copy.png"
        source.write_bytes(b"copy")
        stale = self.root / "vixiq-ingest-stale"
        stale.mkdir()
        (stale / "old.png").write_bytes(b"old")
        result = self.clean_ingest_dirs()
        self.assertEqual((result["cleaned"], result["skipped"], result["failed"]), (1, 1, 0))
        self.assertEqual(result["skipped_items"][0]["name"], active.name)
        self.assertEqual(self.remove.call_count, 1)
        self.assertEqual(source.read_bytes(), b"copy")
        self.assertFalse(stale.exists())

    def test_ingest_state_error_skips_entry(self):
        entry = self.root / "vixiq-ingest-x"
        entry.mkdir()
        with patch.object(ingest_temp, "is_active", side_effect=RuntimeError("状态不可读")):
            result = self.clean_ingest_dirs()
        self.assertEqual((result["cleaned"], result["skipped"], result["failed"]), (0, 1, 0))
        self.assertIn("状态不可读", result["skipped_items"][0]["reason"])
        self.remove.assert_not_called()
        self.assertTrue(entry.is_dir())

    def test_ingest_cleanup_failure_discards_registration(self):
        lock = self.services.use_lock
        tmpdir = ingest_temp.new_ingest_tmpdir(use_lock=lock)
        self.assertTrue(ingest_temp.is_active(tmpdir.name))
        with patch("shutil.rmtree", side_effect=OSError("占用中")):
            ingest_temp.cleanup_ingest_tmpdir(tmpdir, use_lock=lock)
        self.assertFalse(ingest_temp.is_active(tmpdir.name))
        self.assertTrue(tmpdir.is_dir())
        self.assertEqual(self.clean_ingest_dirs()["cleaned"], 1)
        self.assertFalse(tmpdir.exists())

    def test_ingest_cleanup_unregisters_when_root_unavailable(self):
        lock = self.services.use_lock
        tmpdir = ingest_temp.new_ingest_tmpdir(use_lock=lock)
        self.assertTrue(ingest_temp.is_active(tmpdir.name))
        with patch.object(paths, "temp_root", side_effect=OSError("临时根不可用")):
            ingest_temp.cleanup_ingest_tmpdir(tmpdir, use_lock=lock)
        self.assertTrue(tmpdir.is_dir())
        self.assertFalse(ingest_temp.is_active(tmpdir.name))
        self.assertEqual(self.clean_ingest_dirs()["cleaned"], 1)
        self.assertFalse(tmpdir.exists())

    def test_ingest_cleanup_rejects_root_and_unrelated_dirs(self):
        outside = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="vixiq-ingest-")))
        other = self.root / "other"
        other.mkdir()
        for candidate in (self.root, outside, other):
            with self.subTest(path=candidate):
                ingest_temp.cleanup_ingest_tmpdir(candidate, use_lock=self.services.use_lock)
                self.assertTrue(candidate.is_dir())
        lock = self.services.use_lock
        active = ingest_temp.new_ingest_tmpdir(use_lock=lock)
        self.addCleanup(ingest_temp.cleanup_ingest_tmpdir, active, use_lock=lock)
        nested = other / active.name
        nested.mkdir()
        payload = nested / "keep.tmp"
        payload.write_bytes(b"keep")
        ingest_temp.cleanup_ingest_tmpdir(nested, use_lock=lock)
        self.assertTrue(nested.is_dir())
        self.assertEqual(payload.read_bytes(), b"keep")
        self.assertTrue(active.is_dir())
        self.assertTrue(ingest_temp.is_active(active.name))


class AISettingsTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(paths, "writable_root", return_value=self.root))
        self.enterContext(patch.object(paths, "_CFG_CACHE", {}))
        self.enterContext(patch("socket.socket.connect", side_effect=AssertionError("禁止联网")))
        self.test_connection = self.enterContext(patch.object(ai_text, "test_connection"))
        self.generate = self.enterContext(patch.object(ai_text, "generate_now"))
        self.services = Mock()
        self.services.get_config.return_value = {"paths": {"img_subdir": "img"}}
        self.notify, self.dirty = Mock(), Mock()
        app = Flask(__name__)
        app.testing = True
        ai_settings.register(app, self.services, mark_dirty=self.dirty,
                             reporter=Mock(), notify_widget=self.notify)
        self.client = app.test_client()

    def test_blank_key_preserves_saved_value_and_test_never_reads_wallpaper(self):
        synthetic = "test-only-1234"
        config.save_user_config({"ai_text": {"api_key": synthetic}})
        self.test_connection.return_value = {"model": "offline", "ms": 4}
        r = self.client.post("/api/ai/test", json={"api_key": " ", "model": "offline"})
        self.assertEqual(r.get_json(), {"ok": True, "model": "offline", "ms": 4})
        self.assertEqual(config.load_config()["ai_text"]["api_key"], synthetic)
        status = self.client.get("/api/ai")
        self.assertEqual(status.get_json()["key_tail"], "1234")
        self.assertNotIn(synthetic.encode(), status.data)
        self.services.trace_current_wallpaper.assert_not_called()
        self.generate.assert_not_called()
        self.notify.assert_not_called()

    def test_save_failure_prevents_both_operations(self):
        with patch.object(config, "save_user_config", side_effect=OSError("模拟写入失败")):
            for action in ("test", "run"):
                result = self.client.post("/api/ai/" + action, json={"model": "offline"})
                self.assertEqual(result.status_code, 500)
        self.test_connection.assert_not_called()
        self.services.wallpaper_file.assert_not_called()
        self.generate.assert_not_called()
        self.dirty.assert_not_called()

    def test_only_success_enables_text_and_refreshes_widget(self):
        self.generate.side_effect = [ai_text.AIError("离线"), {"title": "标题", "mood": "文案"}]
        self.assertEqual(self.client.post("/api/ai/run", json={}).status_code, 502)
        self.assertFalse(config.load_config()["ai_text"]["enabled"])
        self.notify.assert_not_called()
        response = self.client.post("/api/ai/run", json={})
        self.assertEqual(response.get_json(), {"ok": True, "title": "标题", "mood": "文案"})
        saved = config.load_config()["ai_text"]
        self.assertTrue(saved["enabled"] and saved["vision"])
        self.assertIs(self.generate.call_args.args[0], self.services.trace_current_wallpaper.return_value)
        self.assertFalse(self.services.trace_current_wallpaper.call_args.kwargs["deep"])
        self.notify.assert_called_once()


if __name__ == "__main__":
    unittest.main()
