"""recycle_verified_file 的行为验证: 只用临时目录模拟, 不触碰系统回收站。"""
from __future__ import annotations

import hashlib
import tempfile
import unittest
from pathlib import Path

from web.library.trash.library_recycle import recycle_verified_file


def _md5_of(p: Path) -> str:
    h = hashlib.md5()
    h.update(p.read_bytes())
    return h.hexdigest()


def _fake_recycler(log):
    """模拟回收函数: 把文件挪进临时"回收站"目录, 不调用系统 API。"""

    def _recycle(paths):
        moved = []
        for p in paths:
            p = Path(p)
            if not p.is_file():
                continue
            dest = p.parent / f".faketrash-{p.name}"
            dest.write_bytes(p.read_bytes())
            p.unlink()
            moved.append(str(p))
            log.append(p.name)
        if not moved:
            return 0, list(paths)
        return len(moved), []

    return _recycle


class VerifiedRecycleTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.dir = Path(self._tmp.name)
        self.log: list[str] = []

    def _make(self, name: str, data: bytes) -> Path:
        p = self.dir / name
        p.write_bytes(data)
        return p

    def test_success_returns_three_tuple_and_removes_original(self):
        src = self._make("a.jpg", b"original-bytes")
        md5 = _md5_of(src)
        r = recycle_verified_file(
            src, md5, len(b"original-bytes"),
            recycle_files=_fake_recycler(self.log),
        )
        self.assertEqual(len(r), 3)
        ok, note, changed = r
        self.assertIs(ok, True)
        self.assertEqual(note, "")
        self.assertIs(changed, False)
        self.assertFalse(src.exists())
        self.assertEqual(len(self.log), 1)

    def test_fingerprint_mismatch_keeps_new_file(self):
        src = self._make("b.jpg", b"swapped-in")
        stale_md5 = hashlib.md5(b"old-content").hexdigest()
        r = recycle_verified_file(
            src, stale_md5, len(b"old-content"),
            recycle_files=_fake_recycler(self.log),
        )
        ok, note, changed = r
        self.assertIs(ok, False)
        self.assertIn("原件已被替换", note)
        self.assertIs(changed, True)
        self.assertEqual(self.log, [])
        self.assertTrue(src.is_file())
        self.assertEqual(src.read_bytes(), b"swapped-in")
        self.assertEqual([p.name for p in self.dir.iterdir()], ["b.jpg"])

    def test_ownership_lost_restores_original(self):
        src = self._make("c.jpg", b"owned-bytes")
        md5 = _md5_of(src)
        r = recycle_verified_file(
            src, md5, None, owned=lambda: (False, "页已切换"),
            recycle_files=_fake_recycler(self.log),
        )
        ok, note, changed = r
        self.assertIs(ok, False)
        self.assertIn("页已切换", note)
        self.assertIs(changed, True)
        self.assertEqual(self.log, [])
        self.assertTrue(src.is_file())
        self.assertEqual(src.read_bytes(), b"owned-bytes")
        self.assertEqual([p.name for p in self.dir.iterdir()], ["c.jpg"])

    def test_recycle_failure_restores_original(self):
        src = self._make("d.jpg", b"keep-me")
        md5 = _md5_of(src)

        def _boom(paths):
            raise OSError("recycler down")

        r = recycle_verified_file(src, md5, len(b"keep-me"), recycle_files=_boom)
        ok, note, changed = r
        self.assertIs(ok, False)
        self.assertIn("原件回收失败", note)
        self.assertIn("原件已退回原路径", note)
        self.assertIs(changed, False)
        self.assertTrue(src.is_file())
        self.assertEqual(src.read_bytes(), b"keep-me")
        self.assertEqual([p.name for p in self.dir.iterdir()], ["d.jpg"])

    def test_new_file_written_after_recycle_is_not_overwritten(self):
        src = self._make("e.jpg", b"old-bytes")
        md5 = _md5_of(src)
        base = _fake_recycler(self.log)

        def _recycle_then_write(paths):
            res = base(paths)
            # 回收成功后另一操作立即在原路径写入新文件
            src.write_bytes(b"brand-new")
            return res

        r = recycle_verified_file(
            src, md5, len(b"old-bytes"), recycle_files=_recycle_then_write
        )
        ok, note, changed = r
        self.assertIs(ok, True)
        self.assertIn("路径出现新文件", note)
        self.assertIs(changed, True)
        self.assertTrue(src.is_file())
        self.assertEqual(src.read_bytes(), b"brand-new")
        self.assertEqual(len(self.log), 1)


if __name__ == "__main__":
    unittest.main()
