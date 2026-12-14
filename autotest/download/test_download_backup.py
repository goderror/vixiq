import io
import os
import sqlite3
import tempfile
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from PIL import Image

from core.crawler import PixivDownloader, UgoiraError
from db.store import PixivDatabase
from utils import file_backup


def _make_png(path, color):
    os.makedirs(os.path.dirname(str(path)) or ".", exist_ok=True)
    Image.new("RGB", (8, 8), color).save(str(path), format="PNG")


class DownloadBackupTest(unittest.TestCase):
    def setUp(self):
        self.root = root = self.enterContext(tempfile.TemporaryDirectory())
        self.db = PixivDatabase(":memory:")
        self.addCleanup(self.db.close)
        self.d = PixivDownloader.__new__(PixivDownloader)
        self.d.save_folder = root
        self.d.db = self.db
        self.d.config = {}
        self.d.reporter = Mock()
        # 正式旧图 123_p0.png / 旧备份 / 暂存候选
        self.final = os.path.join(root, "123_p0.png")
        self.bak = self.final + ".bak"
        self.stage = os.path.join(root, "stage_new.png")
        _make_png(self.final, (255, 0, 0))
        _make_png(self.bak, (0, 255, 0))
        _make_png(self.stage, (0, 0, 255))
        self.old_bytes = self._read(self.final)
        self.bak_bytes = self._read(self.bak)

    @staticmethod
    def _read(p):
        with open(p, "rb") as f:
            return f.read()

    def _call(self):
        return self.d._finalize_downloaded_page(
            "123", 0, str(self.stage), str(self.final),
            old_rel="123_p0.png", force_overwrite=True)

    def _assert_failed_keep(self, res):
        ok, conv = res
        self.assertFalse(ok)
        self.assertEqual(conv["reason"], "backup_failed")
        self.assertEqual(self._read(self.final), self.old_bytes)
        self.assertEqual(self._read(self.bak), self.bak_bytes)
        self.assertFalse(os.path.exists(self.stage))

    def test_register_error(self):
        with patch.object(self.db, "get_page_info",
                          side_effect=sqlite3.OperationalError("test")):
            self._assert_failed_keep(self._call())

    def test_read_denied_by_authorizer(self):
        def auth(action, arg1, arg2, dbname, source):
            if action == sqlite3.SQLITE_READ and arg1 == "pages":
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK

        self.db.conn.set_authorizer(auth)
        self.addCleanup(self.db.conn.set_authorizer, None)
        self._assert_failed_keep(self._call())

    def test_bak_unreadable_sig(self):
        real = file_backup.file_sig

        def fake(path, *a, **kw):
            if str(path).endswith(".bak"):
                return None, None
            return real(path, *a, **kw)

        with patch("utils.file_backup.file_sig", side_effect=fake):
            self._assert_failed_keep(self._call())

    def test_unknown_backup_action_rejected(self):
        # 仅 action 异常，其他字段保留合法格式。
        with patch("core.crawler.ensure_overwrite_backup",
                   return_value={"action": "weird",
                                 "bak_md5": "0123456789abcdef0123456789abcdef",
                                 "bak_size": len(self.bak_bytes)}):
            self._assert_failed_keep(self._call())

    def _prepare_gif(self):
        self.gif = Path(self.root) / "123.gif"
        self.gif_bak = Path(self.root) / "123.gif.bak"
        self.gif.write_bytes(b"old")
        self.gif_bak.write_bytes(b"older")
        self.d._should_abort = Mock(return_value=False)
        self.d._http_ctx = Mock(return_value={"headers": {}})
        self.d._http_get_json = Mock(return_value={"body": {
            "originalSrc": "https://example.invalid/n.zip",
            "frames": [{"file": "f.png", "delay": 10}],
        }})
        self.d._pick_author_dir = Mock(return_value=self.root)
        self.d._record_meta_info = Mock()
        self.d._fire_progress = Mock()
        self.d.not_found = []
        self.net = self.enterContext(patch("utils.net.urlopen"))
        data = io.BytesIO()
        with zipfile.ZipFile(data, "w") as z:
            z.write(self.stage, "f.png")
        self.net.return_value.__enter__.return_value.read.return_value = data.getvalue()

    def _run_gif(self):
        info = SimpleNamespace(author_name="test", author_id="7")
        return self.d._download_ugoira_http("123", {"headers": {}}, info,
                                            force_overwrite=True)

    def test_ugoira_backup_refuse_keeps_old(self):
        self._prepare_gif()
        refuse = {"action": "refuse", "reason": "备份不可核验"}
        with patch("core.crawler.ensure_overwrite_backup", return_value=refuse):
            with self.assertRaisesRegex(UgoiraError, "备份不可核验"):
                self._run_gif()
        self.net.assert_not_called()
        self.assertEqual(self.gif.read_bytes(), b"old")
        self.assertEqual(self.gif_bak.read_bytes(), b"older")

    def test_ugoira_success_replaces_and_keeps_old_bak(self):
        self._prepare_gif()
        self.assertEqual(self._run_gif(), (1, 1))
        self.assertEqual(self.gif_bak.read_bytes(), b"old")
        with Image.open(self.gif) as img:
            self.assertEqual((img.format, img.size), ("GIF", (8, 8)))
        self.assertFalse(list(self.gif.parent.glob(".vixiq-new-*")))

    def test_ugoira_late_edit_preserved(self):
        self._prepare_gif()

        def edit(*args):
            self.gif.write_bytes(b"user edit")
            return True

        self.net.return_value.__exit__.side_effect = edit
        with self.assertRaisesRegex(UgoiraError, "目标文件已变化"):
            self._run_gif()
        self.assertEqual(self.gif.read_bytes(), b"user edit")
        self.assertEqual(self.gif_bak.read_bytes(), b"old")
        self.assertFalse(list(self.gif.parent.glob(".vixiq-new-*")))

    def test_ugoira_late_same_size_backup_edit_preserved(self):
        """合图前把备份改成同长度内容，也不能被覆盖。"""
        self._prepare_gif()

        def edit(*args):
            self.gif_bak.write_bytes(b"alt")
            return True

        self.net.return_value.__exit__.side_effect = edit
        with self.assertRaisesRegex(UgoiraError, "动图备份已变化"):
            self._run_gif()
        self.assertEqual(self.gif.read_bytes(), b"old")
        self.assertEqual(self.gif_bak.read_bytes(), b"alt")
        self.assertFalse(list(self.gif.parent.glob(".vixiq-new-*")))

    def test_final_stat_denied_keeps_old(self):
        """正式文件的权限错误不能当作文件缺失。"""
        real_stat = Path.stat
        target = os.path.abspath(self.final)

        def fake_stat(p, *a, **kw):
            if os.path.abspath(str(p)) == target:
                raise PermissionError("denied")
            return real_stat(p, *a, **kw)

        with patch.object(Path, "stat", fake_stat):
            self._assert_failed_keep(self._call())

    def test_missing_old_file_redownload(self):
        os.remove(self.final)
        os.remove(self.bak)
        ok, conv = self._call()
        self.assertTrue(ok, conv)
        self.assertTrue(os.path.isfile(self.final))
        self.assertFalse(os.path.exists(self.stage))


if __name__ == "__main__":
    unittest.main()
