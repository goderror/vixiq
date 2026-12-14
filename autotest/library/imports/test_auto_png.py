"""使用临时图库和 SQLite 验证磁盘同步时的自动 PNG 转换。"""
import hashlib
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from PIL import Image

from db.store import PixivDatabase
from utils import config, file_identity, paths
from web import server


class AutoPngConvertTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.img = self.root / "img"
        self.img.mkdir()
        self.src = self.img / "992001_p0.jpg"
        self.png = self.src.with_suffix(".png")
        Image.new("RGB", (8, 8), "red").save(self.src)
        self.original = self.src.read_bytes()
        self.md5 = hashlib.md5(self.original).hexdigest()
        self.enterContext(mock.patch.object(paths, "writable_root", return_value=self.root))
        self.enabled = self.enterContext(mock.patch.object(config, "ingest_auto_png", return_value=True))
        self.enterContext(mock.patch.object(server, "_db", self.open_db))
        self.enterContext(mock.patch.object(server, "_recycle_files", return_value=(0, [])))

    def open_db(self):
        return PixivDatabase(str(self.root / "pixiv.db"))

    def convert(self):
        return server._auto_png_convert_new_disk_files(self.img)

    def pending(self):
        with self.open_db() as db:
            rows = db.conn.execute(
                "SELECT local_path, pending_recycle, pending_recycle_md5, pending_recycle_size "
                "FROM pages"
            ).fetchall()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["local_path"], self.png.name)
        return rows[0]

    def test_convert_jpeg_to_png_and_remove_source(self):
        self.assertEqual(self.convert(), (1, 0, [], []))
        self.assertFalse(self.src.exists())
        with Image.open(self.png) as image:
            self.assertEqual((image.format, image.size), ("PNG", (8, 8)))
        self.assertFalse(self.pending()["pending_recycle"])

    def test_source_replaced_keeps_new_file(self):
        replacement = self.root / "replacement.jpg"
        Image.new("RGB", (8, 8), "blue").save(replacement)
        new_bytes = replacement.read_bytes()
        unlink = file_identity.unlink_if_identity

        def swap_before_delete(path, expected):
            replacement.replace(path)
            return unlink(path, expected)

        with mock.patch.object(file_identity, "unlink_if_identity", side_effect=swap_before_delete) as hook:
            converted, failed, errors, blocked = self.convert()
        hook.assert_called_once()
        self.assertEqual(hook.call_args.args[1]["md5"], self.md5)
        self.assertEqual((converted, failed, blocked), (1, 0, [self.src.name]))
        self.assertIn("原文件已变化", errors[0]["reason"])
        self.assertEqual(self.src.read_bytes(), new_bytes)
        self.assertTrue(self.png.is_file())
        self.assertFalse(self.pending()["pending_recycle"])

    def check_pending(self, **mock_options):
        with mock.patch.object(file_identity, "unlink_if_identity", **mock_options) as hook:
            converted, failed, errors, blocked = self.convert()
        hook.assert_called_once()
        self.assertEqual(Path(hook.call_args.args[0]), self.src)
        self.assertEqual((converted, failed, blocked), (1, 0, [self.src.name]))
        self.assertIn("待回收", errors[0]["reason"])
        self.assertEqual(self.src.read_bytes(), self.original)
        self.assertTrue(self.png.is_file())
        row = self.pending()
        self.assertEqual(row["pending_recycle"], self.src.name)
        self.assertEqual(row["pending_recycle_md5"], self.md5)
        self.assertEqual(row["pending_recycle_size"], len(self.original))

    def test_unlink_not_removed_sets_pending_fingerprint(self):
        self.check_pending(return_value=("kept", "busy"))

    def test_unlink_raises_keeps_source(self):
        self.check_pending(side_effect=PermissionError("denied"))

    def test_disabled_switch_still_calls_cleanup_pending(self):
        self.enabled.return_value = False
        with mock.patch("web.library.imports.library_auto_png.cleanup_pending", return_value=(2, [], [])) as cleanup:
            self.assertEqual(self.convert(), (0, 0, [], []))
        cleanup.assert_called_once()
        self.assertEqual(self.src.read_bytes(), self.original)
        self.assertFalse(self.png.exists())
