"""用临时图片和内存队列验证重下修复，启动器只记录请求。"""
import unittest
from contextlib import nullcontext
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock
from unittest.mock import Mock, patch

from flask import Flask

from core.models import DownloadStrategy
from db.store import PSt, WSt, PixivDatabase
from web.download import cart


class RepairPreflightTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.db = PixivDatabase(":memory:")
        self.addCleanup(self.db.close)
        self.proxy = Mock(wraps=self.db)
        self.enterContext(patch.object(cart.paths, "user_data", return_value=self.root))
        self.enterContext(patch.object(cart.audit_log, "record"))
        self.lock = Lock()
        # 代理真实 Lock：默认委托 acquire/release，用例可改成 acquire 失败来模拟抢锁失败。
        self.start_lock = Mock(
            wraps=self.lock, acquire=Mock(side_effect=self.lock.acquire),
            release=Mock(side_effect=self.lock.release))
        self.busy = Mock(return_value=False)
        self.launch = Mock(side_effect=lambda **kw: self.assertTrue(self.lock.locked()))
        app = Flask(__name__)
        app.testing = True
        cart.register_actions(
            app, get_db=lambda: nullcontext(self.proxy),
            get_config=lambda: {"paths": {"img_subdir": "img"}},
            launch=self.launch, is_busy=self.busy, stop_tasks=Mock(), start_lock=self.start_lock,
        )
        self.client = app.test_client()

    def seed(self, aid="701", pages=1):
        self.db.change_work_status(aid, WSt.DONE, title="测试", total_pages=pages)
        for page in range(pages):
            src = self.root / f"{aid}_{page}.png"
            src.write_bytes(b"original")
            self.db.mark_page_status(aid, page, PSt.DONE, local_path=src.name)
        return src

    def repair(self, *ids):
        resp = self.client.post("/api/cart/repair", json={"ids": list(ids)})
        self.assertFalse(self.lock.locked())
        self.assertEqual(resp.status_code, 200)
        return resp.get_json()

    def assert_rejected(self):
        data = self.repair("701")
        self.assertEqual(data["added"], 0)
        self.assertEqual(data["item_ids"], [])
        self.assertEqual(data["backed_up"], 0)
        self.assertEqual(data["skipped"][0]["code"], "backup_failed")
        self.assertIn("无法核验", data["skipped"][0]["reason"])
        self.assertFalse(self.db.queue_list())
        self.launch.assert_not_called()

    def test_read_failure_never_means_empty_pages(self):
        src = self.seed()
        for op in (self.proxy.get_artwork_metadata, self.proxy.conn.execute):
            with self.subTest(op=op), patch.object(op, "side_effect", RuntimeError("read failed")):
                self.assert_rejected()
        self.assertEqual(src.read_bytes(), b"original")
        self.assertFalse(src.with_suffix(".png.bak").exists())

    def test_inaccessible_or_non_file_is_not_missing(self):
        src = self.seed()
        real_stat = Path.stat

        def denied(path, *args, **kwargs):
            if path == src:
                raise PermissionError("inaccessible")
            return real_stat(path, *args, **kwargs)

        with patch.object(Path, "stat", denied):
            self.assert_rejected()
        self.assertEqual(src.read_bytes(), b"original")
        src.unlink()
        src.mkdir()
        self.assert_rejected()

    def test_backup_exception_or_unknown_result_is_refused(self):
        self.seed()
        for result in (
            FileNotFoundError(), None, {},
            {"action": "unknown"},
            # 声称已复制但缺 bak_md5/bak_size 等核验字段，应视为无法核验
            {"action": "copy", "bak_path": "701_0.png.bak"},
            # 声称复用了 .bak 并回传 32 位 md5/size，但 .bak 实际不存在
            {"action": "reuse", "bak_md5": "0" * 32, "bak_size": 8},
        ):
            with self.subTest(result=result), patch.object(
                cart, "ensure_overwrite_backup", side_effect=[result]
            ):
                self.assert_rejected()

    def test_failed_backup_publish_preserves_both_files(self):
        src = self.seed()
        bak = src.with_suffix(".png.bak")
        bak.write_bytes(b"previous")
        with patch("utils.file_backup.os.replace", side_effect=OSError("publish failed")):
            self.assert_rejected()
        self.assertEqual(src.read_bytes(), b"original")
        self.assertEqual(bak.read_bytes(), b"previous")
        self.assertEqual(set(self.root.iterdir()), {src, bak})

    def test_only_verified_works_are_started(self):
        bad = self.seed(pages=2)
        good = self.seed("702")
        good.with_suffix(".png.bak").write_bytes(b"original")
        self.seed("703").unlink()
        self.db.change_work_status("704", WSt.NOT_YET, title="尚无页面", total_pages=1)
        real_backup = cart.ensure_overwrite_backup

        def verify(src, *args, **kwargs):
            self.assertTrue(self.lock.locked())
            if Path(src) == bad:
                raise PermissionError("blocked")
            return real_backup(src, *args, **kwargs)

        with patch.object(cart, "ensure_overwrite_backup", side_effect=verify):
            data = self.repair("701", "702", "703", "704")
        self.assertEqual(data["added"], 3)
        self.assertEqual(data["backed_up"], 1)
        self.assertEqual(data["backup_reused"], 1)
        self.assertEqual([i["artwork_id"] for i in data["skipped"]], ["701"])
        items = self.db.queue_list()
        self.assertEqual({i["artwork_id"] for i in items}, {"702", "703", "704"})
        self.assertCountEqual(data["item_ids"], [i["id"] for i in items])
        self.launch.assert_called_once_with(only_ids=data["item_ids"], strategy=DownloadStrategy.OVERWRITE)

    def test_busy_or_contested_start_never_prepares_a_repair(self):
        def post():
            return self.client.post("/api/cart/repair", json={"ids": ["701"]})

        with patch.object(self.start_lock, "acquire", return_value=False) as acquire:
            self.assertEqual(post().status_code, 409)
            acquire.assert_called_once_with(blocking=False)
        self.start_lock.release.assert_not_called()

        self.busy.return_value = True
        self.assertEqual(post().status_code, 409)
        self.assertFalse(self.lock.locked())

        self.busy.side_effect = RuntimeError("busy check failed")
        with self.assertRaises(RuntimeError):
            post()
        self.assertFalse(self.lock.locked())
        self.proxy.get_artwork_metadata.assert_not_called()
        self.launch.assert_not_called()
