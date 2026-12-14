"""library_ingest 单元测试: 只用临时目录与假 db, 不触碰真实图库/配置。"""
from __future__ import annotations

import errno
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from PIL import Image

from web.library.imports import library_ingest
from web.library.imports.library_ingest import _publish_ingest, ingest_image_file, record_ingested_conversions


class FakeDB:
    def __init__(self):
        self.pages = {}
        self.by_md5 = {}
        self.by_path = {}
        self.conversions = {}
        self.choices = {}
        self.marked = []

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def get_page_conversion(self, artwork_id, page_num):
        return self.choices.get((str(artwork_id), int(page_num)))

    def find_page_by_source_md5(self, md5):
        return self.by_md5.get(md5)

    def get_page_info(self, artwork_id, page_num):
        return self.pages.get((str(artwork_id), int(page_num)))

    def find_page_by_local_path(self, rel):
        return self.by_path.get(rel)

    def mark_page_status(self, artwork_id, page_num, status, local_path, **kw):
        self.marked.append((str(artwork_id), int(page_num), local_path, kw))

    def set_page_conversion(self, artwork_id, page_num, **kw):
        self.conversions[(str(artwork_id), int(page_num))] = kw


def _fake_publish_new_file(real):
    """同盘: 真正落盘但不覆盖; 跨盘模拟下由测试自行决定。"""

    def publish(src, target):
        src, target = Path(src), Path(target)
        try:
            # 'x' 模式: 目标已存在则 FileExistsError, 绝不覆盖
            with open(src, "rb") as fsrc, open(target, "xb") as fdst:
                shutil.copyfileobj(fsrc, fdst)
        except FileExistsError:
            raise
        src.unlink()

    return publish


class PublishIngestTest(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.root = Path(self._td.name)
        self.addCleanup(self._td.cleanup)

    def _src(self, name="a.jpg", data=b"payload"):
        p = self.root / name
        p.write_bytes(data)
        return p

    def test_same_volume_delegates_to_real_publish(self):
        src = self._src()
        target = self.root / "out" / "a.jpg"
        target.parent.mkdir()
        calls = []
        from core import image_format as ifmt
        real = ifmt._publish_new_file

        def wrapper(s, t):
            calls.append((Path(s), Path(t)))
            return real(s, t)

        with mock.patch.object(ifmt, "_publish_new_file", wrapper):
            _publish_ingest(src, target)
        self.assertEqual(calls, [(src, target)])
        self.assertEqual(target.read_bytes(), b"payload")
        self.assertFalse(src.exists())


class IngestImageFileTest(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.root = Path(self._td.name)
        self.addCleanup(self._td.cleanup)
        self.img_root = self.root / "lib"
        self.img_root.mkdir()
        self.inbox = self.root / "inbox"
        self.inbox.mkdir()
        self.db = FakeDB()

    def test_inbox_branch_moves_file_and_skips_conversion(self):
        src = self.inbox / "art.jpg"
        src.write_bytes(b"raw")
        with mock.patch("utils.config.ingest_auto_png", return_value=True):
            res = ingest_image_file(src, self.inbox / "out", self.img_root,
                                    open_db=lambda: self.db)
        self.assertEqual(res["kind"], "imported")
        self.assertFalse(res["converted"])
        self.assertFalse(res["record_conversion"])
        moved = self.inbox / "out" / "art.jpg"
        self.assertTrue(moved.is_file())
        self.assertEqual(moved.read_bytes(), b"raw")
        self.assertFalse(src.exists())

    def test_inbox_branch_same_name_keeps_existing(self):
        out = self.inbox / "out"
        out.mkdir()
        (out / "art.jpg").write_bytes(b"old")
        src = self.inbox / "art.jpg"
        src.write_bytes(b"raw")
        res = ingest_image_file(src, out, self.img_root, open_db=lambda: self.db)
        self.assertEqual((out / "art.jpg").read_bytes(), b"old")
        self.assertEqual((out / "art (2).jpg").read_bytes(), b"raw")
        self.assertEqual(res["name"], "art (2).jpg")

    def _make_jpeg(self, path):
        img = Image.new("RGB", (2, 2), (255, 0, 0))
        img.save(path, format="JPEG")
        return path.read_bytes()

    def test_library_publish_conflict_reports_failed_without_overwrite(self):
        src = self.root / "plain.jpg"
        new_bytes = self._make_jpeg(src)
        target = self.img_root / "plain.jpg"
        self.assertFalse(target.exists())
        from core import image_format as ifmt
        real = ifmt._publish_new_file

        def racing(s, t):
            # 临门落盘: 目标此前不存在, 由"别处"在此刻占用, 再委托真函数
            Path(t).write_bytes(b"squatter")
            return real(s, t)

        with mock.patch("utils.config.ingest_auto_png", return_value=False), \
                mock.patch.object(ifmt, "_publish_new_file", racing):
            res = ingest_image_file(src, self.img_root, self.img_root,
                                    open_db=lambda: self.db)
        self.assertEqual(res["kind"], "failed")
        self.assertIsNone(res["target"])
        self.assertEqual(target.read_bytes(), b"squatter")
        self.assertNotEqual(target.read_bytes(), new_bytes)
        self.assertTrue(src.exists())

    def test_inbox_publish_same_name_race_reports_failed_keeps_first(self):
        src = self.inbox / "art.jpg"
        src_bytes = b"raw"
        src.write_bytes(src_bytes)
        out = self.inbox / "out"
        out.mkdir()
        target = out / "art.jpg"
        from core import image_format as ifmt
        real = ifmt._publish_new_file

        def racing(s, t):
            # 收件箱落盘瞬间: 目标此前不存在, 由"另一个导入"同时写入
            Path(t).write_bytes(b"squatter")
            return real(s, t)

        with mock.patch.object(ifmt, "_publish_new_file", racing):
            res = ingest_image_file(src, out, self.img_root,
                                    open_db=lambda: self.db)
        self.assertEqual(res["kind"], "failed")
        self.assertIsNone(res["target"])
        self.assertEqual(target.read_bytes(), b"squatter")
        self.assertEqual(src.read_bytes(), src_bytes)
        self.assertTrue(src.exists())
        leftovers = [p.name for p in out.iterdir() if p.name != "art.jpg"]
        self.assertEqual(leftovers, [])

    def test_library_duplicate_name_renamed(self):
        src = self.root / "plain.jpg"
        new_bytes = self._make_jpeg(src)
        (self.img_root / "plain.jpg").write_bytes(b"old")
        from core import image_format as ifmt
        with mock.patch("utils.config.ingest_auto_png", return_value=False), \
                mock.patch.object(ifmt, "_publish_new_file",
                                  _fake_publish_new_file(ifmt._publish_new_file)):
            res = ingest_image_file(src, self.img_root, self.img_root,
                                    open_db=lambda: self.db)
        self.assertEqual(res["kind"], "imported")
        self.assertEqual(res["name"], "plain (2).jpg")
        self.assertEqual(res["target"], str(self.img_root / "plain (2).jpg"))
        self.assertEqual((self.img_root / "plain.jpg").read_bytes(), b"old")
        self.assertEqual((self.img_root / "plain (2).jpg").read_bytes(), new_bytes)

    def test_record_conversions_reuses_reconcile_state(self):
        target = self.img_root / "123_p0.png"
        target.write_bytes(b"img")
        state = {"ts": 1234.0}
        results = [{"kind": "imported", "target": str(target), "restored": True,
                    "record_conversion": True, "ok": True,
                    "source_format": "jpeg", "current_format": "png"}]
        n = record_ingested_conversions(self.img_root, results,
                                        open_db=lambda: self.db,
                                        reconcile_state=state)
        self.assertEqual(n, 1)
        self.assertEqual(state["ts"], 0.0)
        self.assertIn("123_p0.png", {m[2] for m in self.db.marked})
        self.assertIn(("123", 0), self.db.conversions)

    def test_record_conversions_skips_when_not_converted(self):
        target = self.img_root / "456_p0.jpg"
        target.write_bytes(b"img")
        results = [{"kind": "imported", "target": str(target),
                    "record_conversion": False, "ok": False}]
        n = record_ingested_conversions(self.img_root, results,
                                        open_db=lambda: self.db,
                                        reconcile_state={"ts": 1.0})
        self.assertEqual(n, 0)
        self.assertEqual(self.db.conversions, {})


class InboxPublishTest(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.root = Path(self._td.name)
        self.addCleanup(self._td.cleanup)

    def test_exdev_falls_back_to_copy_then_publish(self):
        src = self.root / "a.jpg"
        src.write_bytes(b"payload")
        target = self.root / "dst" / "a.jpg"
        target.parent.mkdir()
        from core import image_format as ifmt
        real = ifmt._publish_new_file
        calls = []

        def publish(s, t):
            s, t = Path(s), Path(t)
            calls.append(s.name)
            if s.name.startswith(".vixiq-ingest-"):
                real(s, t)
                return
            raise OSError(errno.EXDEV, "cross-device")

        real_copy2 = shutil.copy2
        with mock.patch.object(ifmt, "_publish_new_file", publish), \
                mock.patch.object(shutil, "copy2", real_copy2):
            _publish_ingest(src, target)
        self.assertTrue(target.is_file())
        self.assertEqual(target.read_bytes(), b"payload")
        self.assertFalse(src.exists())
        self.assertEqual(len(calls), 2)
        self.assertTrue(calls[1].startswith(".vixiq-ingest-"))
        leftovers = [p.name for p in target.parent.iterdir() if p.name != "a.jpg"]
        self.assertEqual(leftovers, [])

    def test_exdev_copy_failure_leaves_no_residue(self):
        src = self.root / "a.jpg"
        src.write_bytes(b"payload")
        target = self.root / "dst" / "a.jpg"
        target.parent.mkdir()
        from core import image_format as ifmt

        def always_exdev(s, t):
            raise OSError(errno.EXDEV, "cross-device")

        with mock.patch.object(ifmt, "_publish_new_file", always_exdev), \
                mock.patch("shutil.copy2", side_effect=OSError("copy failed")):
            with self.assertRaises(OSError):
                _publish_ingest(src, target)
        self.assertFalse(target.exists())
        self.assertTrue(src.exists())
        self.assertEqual(list(target.parent.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
