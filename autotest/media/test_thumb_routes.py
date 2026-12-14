"""缩略图、图片代理与任务共享状态。仅访问临时图库，按用例顺序执行后台任务。"""

import atexit
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image


class TestThumbRoutes(unittest.TestCase):
    def setUp(self):
        tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.root = tmp / "a"
        self.root.mkdir()
        self.enterContext(patch("utils.paths.writable_root", return_value=tmp))
        self.enterContext(patch("utils.paths.data_root", lambda: self.root))
        self.enterContext(patch("utils.paths.user_config_path", return_value=tmp / "user.json"))
        self.enterContext(patch("utils.paths._CLEANUP_REGISTERED", True))
        self.enterContext(patch("utils.activity_log.start"))
        self.enterContext(patch("utils.activity_log.log"))
        self.enterContext(patch("utils.audit_log.record"))
        self.enterContext(patch("socket.socket.connect", side_effect=AssertionError("不应联网")))

        # 仅撤销本用例首次导入时登记的退出写入，避免临时路径复原后落到真实缓存。
        if "core.wallpaper_trace" not in sys.modules:
            from core import wallpaper_trace
            atexit.unregister(wallpaper_trace._flush_md5_cache)
        from web.system import activity
        from web import server
        from web.media import thumb_cache, thumbs

        self.server = server
        self.thumbs = thumbs
        self.cache = thumb_cache
        self.enterContext(patch.dict(activity._ACT_STATE))
        self.enterContext(patch.object(server, "_config", {
            "paths": {"img_subdir": "img", "input_subdir": "input"},
            "web": {"access_pin": ""},
        }))
        self.enterContext(patch.object(server, "candidates_dir", return_value=None))
        self.enterContext(patch.object(server, "_wallpaper_file", return_value=None))
        self.dirty = self.enterContext(patch.object(server, "mark_dirty"))
        self.reporter = self.enterContext(patch.object(server, "_reporter"))
        self.db = self.enterContext(patch.object(server, "_db"))
        db = self.db.return_value.__enter__.return_value
        db.conn.execute.return_value.fetchall.return_value = []
        self.enterContext(patch.object(thumbs, "_thumb_warm_state",
                                       {"running": False, "abort": False, "done": False}))
        self.enterContext(patch.object(thumbs, "_thumb_warm_thread", None))
        self.enterContext(patch.object(thumbs, "_thumb_task",
                                       {"id": "", "state": "idle", "kind": ""}))
        self.enterContext(patch.dict(thumb_cache._valid_names_cache,
                                     names=None, ts=0.0, skipped=[]))
        self.app = server.create_app()
        self.app.testing = True
        self.client = self.app.test_client()
        self.pending = []
        self.enterContext(patch("threading.Thread.start", autospec=True,
                                side_effect=lambda thread: self.pending.append(thread.run)))

    def _task(self):
        return self.client.get("/api/thumbs/task").get_json()["task"]

    def _start(self, action):
        return self.client.post("/api/thumbs/task", json={"action": action})

    def _run(self):
        self.assertEqual(len(self.pending), 1)
        self.pending.pop()()
        return self._task()

    def test_route_owners_and_order(self):
        actual = []
        for rule in self.app.url_map.iter_rules():
            owner = self.app.view_functions[rule.endpoint].__module__
            if (owner in {"web.media.thumbs", "web.media.image_routes"} or
                    rule.rule.startswith("/api/thumbs/") or
                    rule.rule in {"/api/local-img", "/api/img"}):
                actual.append((rule.methods - {"HEAD", "OPTIONS"}, rule.rule, rule.endpoint, owner))
        self.assertEqual(actual, [
            ({"GET"}, "/api/thumbs/stats", "api_thumbs_stats", "web.media.thumbs"),
            ({"GET"}, "/api/thumbs/task", "api_thumbs_task", "web.media.thumbs"),
            ({"POST"}, "/api/thumbs/task", "api_thumbs_task_start", "web.media.thumbs"),
            ({"POST"}, "/api/thumbs/warm", "api_thumbs_warm", "web.media.thumbs"),
            ({"POST"}, "/api/thumbs/clear", "api_thumbs_clear", "web.media.thumbs"),
            ({"POST"}, "/api/thumbs/clear-orphans", "api_thumbs_clear_orphans", "web.media.thumbs"),
            ({"GET"}, "/api/local-img", "api_local_img", "web.media.image_routes"),
            ({"GET"}, "/api/img", "api_img", "web.media.image_routes"),
        ])

    def test_automatic_and_manual_warm_share_one_job(self):
        started = self.server.warm_thumbs_background()
        self.assertEqual(started["state"], "running")
        self.assertEqual(self._task()["id"], started["id"])
        self.assertEqual(self.client.get("/api/thumbs/stats").get_json()["task"], started)
        reused = self._start("warm").get_json()
        self.assertTrue(reused["reused"])
        self.assertEqual(reused["task"]["id"], started["id"])
        legacy = self.client.post("/api/thumbs/warm")
        self.assertEqual(legacy.get_json()["status"], "already_running")
        self.assertEqual(self._start("clear-orphans").status_code, 409)
        self.assertEqual(self._run()["state"], "done")
        self.assertIsNone(self.server.warm_thumbs_background())
        manual = self.client.post("/api/thumbs/warm").get_json()
        self.assertEqual(manual["status"], "started")
        self.assertNotEqual(manual["task"]["id"], started["id"])
        self.assertEqual(self._run()["result"]["total"], 0)

    def test_invalid_and_competing_actions_leave_progress_unchanged(self):
        self.assertEqual(self._start("unknown").status_code, 400)
        self.assertEqual(self._task()["state"], "idle")
        task = self._start("clear-orphans").get_json()["task"]
        for action in ("warm", "clear", "clear-orphans"):
            with self.subTest(action=action):
                busy = self._start(action)
                self.assertEqual(busy.status_code, 409)
                self.assertTrue(busy.get_json()["busy"])
                self.assertEqual(busy.get_json()["task"], task)
        self.dirty.reset_mock()
        self.assertEqual(self._run()["state"], "done")
        self.dirty.assert_called_with("thumbs")

    def test_old_warm_progress_cannot_replace_clear(self):
        warm = self._start("warm").get_json()["task"]
        old_worker = self.pending.pop()
        clear = self._start("clear").get_json()["task"]
        self.assertNotEqual(warm["id"], clear["id"])
        self.thumbs._thumb_task_update(warm["id"], done=23, total=42)
        old_worker()
        self.assertEqual(self._task(), clear)
        final = self._run()
        self.assertEqual((final["id"], final["state"]), (clear["id"], "done"))

    def test_clear_timeout_keeps_cache_until_warm_stops(self):
        preview = self.cache._stable_thumb_path("img", "a.png")
        preview.write_bytes(b"preview")
        self._start("warm")
        old_worker = self.pending.pop()
        self._start("clear")
        with patch.object(self.thumbs, "_WAIT_STEPS", 0):
            final = self._run()
        result = final["result"]
        self.assertTrue(result["was_warming"])
        self.assertFalse(result["stopped_warm"])
        self.assertEqual(result["deleted"], 0)
        self.assertTrue(self.thumbs._thumb_warm_state["abort"])
        self.assertEqual(preview.read_bytes(), b"preview")
        old_worker()
        self.assertEqual(self._task(), final)
        self.assertEqual(self.client.post("/api/thumbs/clear").get_json()["deleted"], 1)
        self.assertFalse(preview.exists())

    def test_thread_start_failure_releases_job(self):
        for action in ("warm", "clear", "clear-orphans"):
            with self.subTest(action=action):
                with patch("threading.Thread.start", side_effect=RuntimeError()):
                    response = self._start(action)
                self.assertEqual(response.status_code, 500)
                self.assertEqual(self._task()["state"], "error")
                self.assertTrue(self._task()["error"])
                self.assertEqual(self._start(action).status_code, 200)
                self.assertEqual(self._run()["state"], "done")

    def test_worker_initialization_failure_is_retryable(self):
        self.reporter.side_effect = OSError("无法建立日志")
        self._start("warm")
        failed = self._run()
        self.assertEqual(failed["state"], "error")
        self.assertIn("无法建立日志", failed["error"])
        self.assertFalse(self.client.get("/api/thumbs/stats").get_json()["warming"])
        self.assertIsNone(self.thumbs._thumb_warm_thread)
        self.reporter.side_effect = None
        self.assertFalse(self._start("warm").get_json()["reused"])
        self.assertEqual(self._run()["state"], "done")

    def test_offline_database_prevents_legacy_orphan_deletion(self):
        stable = self.cache._stable_thumb_path("img", "missing.png")
        stable.write_bytes(b"preview")
        self.db.side_effect = OSError("临时库不可用")
        result = self.client.post("/api/thumbs/clear-orphans").get_json()
        self.assertFalse(result["scan_complete"])
        self.assertIn("db", result["skipped_roots"])
        self.assertEqual(result["deleted"], 0)
        self.assertEqual(stable.read_bytes(), b"preview")

    def test_switching_library_isolates_cache_and_stats(self):
        source = self.root / "img" / "a.png"
        Image.new("RGB", (20, 10)).save(source)
        with self.client.get("/api/local-img?p=a.png&thumb=1") as response:
            self.assertEqual(response.mimetype, "image/jpeg")
            preview = response.data
        original = self.cache._thumb_cache_path(source, "img", "a.png")
        self.assertEqual(original.read_bytes(), preview)
        self.assertEqual(self.client.get("/api/thumbs/stats").get_json()["orphans"], 0)

        # 相同缓存名在 A 对应有效图片，在 B 已失效。清空 B 不能沿用 A 的缓存目录。
        self.root = self.root.parent / "b"
        current = self.root / "thumbs" / original.name
        current.parent.mkdir(parents=True)
        current.write_bytes(b"stale")
        stats = self.client.get("/api/thumbs/stats").get_json()
        self.assertEqual((stats["count"], stats["size_bytes"], stats["orphans"]), (1, 5, 1))
        self.assertEqual(self.client.post("/api/thumbs/clear").get_json()["deleted"], 1)
        self.assertFalse(current.exists())
        self.assertEqual(original.read_bytes(), preview)
        self.assertTrue(source.is_file())

    def test_protected_missing_image_never_uses_stable_preview(self):
        self.cache._stable_thumb_path("img", "missing.png").write_bytes(b"preview")
        url = "/api/local-img?thumb=1&p=missing.png"
        cfg = {**self.server._config, "safemode": {"enabled": True}}
        with patch.object(self.server, "load_config", return_value=cfg):
            with self.client.get(url) as response:
                self.assertEqual(response.data, b"preview")
            with self.client.get(url + "&wp=1") as protected:
                self.assertEqual(protected.status_code, 404)
                self.assertNotIn(b"preview", protected.data)

    def test_interrupted_encode_leaves_no_partial_cache(self):
        source = self.root / "img" / "large.png"
        Image.new("RGBA", (960, 480)).save(source)
        limit = Image.MAX_IMAGE_PIXELS

        def interrupted(image, destination, *args, **kwargs):
            Path(destination).write_bytes(b"partial")
            raise OSError("模拟写入中断")

        with patch.object(Image.Image, "save", interrupted):
            self.assertIsNone(self.cache._get_thumb(source, "img", source.name))
        self.assertEqual(Image.MAX_IMAGE_PIXELS, limit)
        self.assertFalse(any(self.cache._thumb_dir().iterdir()))
        thumb = self.cache._get_thumb(source, "img", source.name)
        self.assertEqual(thumb.read_bytes(), self.cache._render_thumb_bytes(source.read_bytes()))
        with Image.open(thumb) as image:
            self.assertEqual((image.format, image.size), ("JPEG", (480, 240)))
            self.assertEqual(image.getpixel((0, 0)), (255, 255, 255))

    def test_remote_image_proxy_streams_and_closes_response(self):
        url = "/api/img?url=https://example.invalid/img.png"
        with patch("web.media.image_routes.urlopen") as fetch:
            self.assertEqual(self.client.get("/api/img").status_code, 400)
            fetch.assert_not_called()
            upstream = fetch.return_value
            upstream.headers = {"Content-Type": "image/png"}
            upstream.read.side_effect = [b"first", b"last", b""]
            with self.client.get(url) as response:
                self.assertEqual(response.data, b"firstlast")
                self.assertEqual(response.mimetype, "image/png")
                self.assertEqual(response.cache_control.max_age, 86400)
            upstream.close.assert_called_once()
            request = fetch.call_args.args[0]
            self.assertEqual(request.get_header("Referer"), "https://www.pixiv.net/")
            fetch.side_effect = OSError("离线")
            self.assertEqual(self.client.get(url).status_code, 502)
