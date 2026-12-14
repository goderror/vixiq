"""用隔离图库验证转换、回收及重试不会移走后来写入的同名图片。"""
import hashlib
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image

from autotest.tempdir import _SmokeTempDir
from db.store import PSt, WSt, PixivDatabase
from utils import config, paths
from web.library.imports import library_conversion_previews
from web import server


class ConversionRecycleTest(unittest.TestCase):
    aid = "990901"
    jpg_route = "/api/library/convert-to-jpg"

    def setUp(self):
        self.root = Path(self.enterContext(_SmokeTempDir())).resolve()
        self.img = self.root / "img"
        self.img.mkdir()
        self.claims = []
        self.busy = False
        self.enterContext(patch.object(paths, "writable_root", return_value=self.root))
        self.enterContext(patch.object(paths, "user_data", side_effect=lambda rel: self.root / rel))
        self.enterContext(patch.object(config, "ingest_auto_png", return_value=False))
        self.enterContext(patch.object(server, "_db", self.db))
        self.enterContext(patch.object(server, "_recycle_files", self.recycle))
        self.enterContext(patch.object(server, "_kick_metadata_fill"))
        self.enterContext(patch.object(server, "_reconcile_state", {"ts": 0, "rep": None}))
        self.enterContext(patch.object(server, "_config", {
            **server._config,
            "paths": {**server._config["paths"], "img_subdir": "img", "input_subdir": "input"},
        }))
        self.enterContext(patch.object(library_conversion_previews, "_JPG_PREVIEWS", {}))
        self.enterContext(patch.object(library_conversion_previews, "_NORMALIZE_PREVIEWS", {}))
        for func in ("utils.activity_log.start", "utils.activity_log.log", "utils.audit_log.record"):
            self.enterContext(patch(func))
        self.client = server.create_app().test_client()

    def db(self):
        return PixivDatabase(str(self.root / "pixiv.db"))

    def seed(self, fmt):
        self.src = self.img / f"{self.aid}_p0.{fmt}"
        Image.new("RGB", (40, 30), "red").save(self.src)
        self.original = self.src.read_bytes()
        other = self.root / f"other.{fmt}"
        Image.new("RGB", (40, 30), "blue").save(other)
        self.new = other.read_bytes()
        with self.db() as db:
            db.change_work_status(self.aid, WSt.DONE, title=self.aid, total_pages=1, author_id="1")
            db.mark_page_status(self.aid, 0, PSt.DONE, local_path=self.src.name,
                                md5=hashlib.md5(self.original).hexdigest(),
                                file_size_bytes=len(self.original))

    def recycle(self, items):
        claim, = map(Path, items)
        if claim.resolve().parent != self.img or claim == self.src:
            raise AssertionError("回收只能操作同目录的已核验副本")
        self.claims.append((claim.read_bytes(), self.src.exists()))
        if self.busy:
            return 0, ["模拟回收失败"]
        self.src.write_bytes(self.new)
        claim.unlink()
        return 1, []

    def jpg(self):
        args = {"artwork_id": self.aid, "page_num": 0, "quality": 80}
        preview = self.client.post(self.jpg_route + "/preview", json=args).get_json()
        self.assertIn("preview_id", preview)
        args.update(preview_id=preview["preview_id"], confirm=True)
        result = self.client.post(self.jpg_route, json=args)
        self.assertEqual(result.status_code, 200, result.get_json())
        return result.get_json()

    def check_result(self, suffix):
        self.assertEqual(self.claims, [(self.original, False)])
        self.assertEqual(self.src.read_bytes(), self.new)
        target = self.src.with_suffix(suffix)
        self.assertTrue(target.is_file())
        with self.db() as db:
            rec = db.get_page_conversion(self.aid, 0)
        self.assertEqual(rec["local_path"], target.name)
        self.assertFalse(rec["pending_recycle"])
        self.assertFalse(list(self.img.glob(".vixiq-recycle-*")))

    def test_jpg_keeps_file_written_during_recycle(self):
        self.seed("png")
        result = self.jpg()
        self.assertIn("新文件已保留", result["disk_note"])
        self.check_result(".jpg")

    def test_pending_clear_failure_reports_without_deleting_new_file(self):
        self.seed("png")
        with patch.object(PixivDatabase, "clear_pending_recycle_if", return_value=0) as clear:
            result = self.jpg()
        self.assertGreaterEqual(clear.call_count, 1)
        self.assertTrue(self.src.with_suffix(".jpg").is_file())
        with self.db() as db:
            rec = db.get_page_conversion(self.aid, 0)
        self.assertTrue(rec["pending_recycle"])
        self.assertEqual(self.src.read_bytes(), self.new)
        self.assertIn("未能确认清除", result["disk_note"])

    def test_retry_keeps_file_written_during_recycle(self):
        self.seed("png")
        self.busy = True
        self.assertTrue(self.jpg()["retry_recycle"])
        self.assertEqual(self.src.read_bytes(), self.original)
        self.assertEqual(self.claims, [(self.original, False)])
        self.claims.clear()
        self.busy = False
        result = self.client.post(self.jpg_route + "/retry-recycle",
                                  json={"artwork_id": self.aid, "page_num": 0})
        self.assertEqual(result.status_code, 200, result.get_json())
        self.assertEqual(result.get_json(), {"status": "ok", "retried": 1, "pending": False})
        self.check_result(".jpg")

    def test_normalize_keeps_file_written_during_recycle(self):
        self.seed("jpg")
        route = "/api/library/normalize-pending"
        preview = self.client.post(route + "/preview").get_json()
        self.assertEqual(preview["status"], "ok", preview)
        item = next(x for x in preview["items"] if x["path"] == self.src.name)
        selection = {"path": item["path"], "preview_id": item["preview_id"]}
        result = self.client.post(route + "/apply", json={"items": [selection], "recycle_old": True})
        self.assertEqual(result.get_json()["converted"], 1, result.get_json())
        self.check_result(".png")

    def test_changed_target_restores_original(self):
        self.seed("png")
        target = self.src.with_suffix(".jpg")
        calls = []
        injected = None

        def stub(items):
            nonlocal injected
            claim, = map(Path, items)
            if claim.resolve().parent != self.img or claim == self.src:
                raise AssertionError("回收只能操作同目录的已核验副本")
            calls.append((claim, self.src.exists(), claim.read_bytes()))
            if target.is_file():
                injected = b"changed-target-content"
                target.write_bytes(injected)
            claim.unlink()
            return 1, []

        with patch.object(server, "_recycle_files", side_effect=stub) as fake:
            result = self.jpg()
        self.assertEqual(fake.call_count, 1)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][2], self.original)
        self.assertTrue(result["retry_recycle"])
        self.assertIn("回收失败", result["disk_note"])
        self.assertEqual(self.src.read_bytes(), self.original)
        self.assertEqual(target.read_bytes(), injected)
        self.assertFalse(list(self.img.glob(".vixiq-recycle-*")))
        self.assertTrue(result["recycle_failed"])
        self.assertEqual(result["recycled"], 0)
        self.assertNotIn("新 JPG 已生效", result["disk_note"])
