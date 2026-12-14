"""整理计划执行 (web.library.maintenance.library_tidy_apply.apply_plans) 的隔离测试。

前六项用 build_plans 回调注入合成计划, db 用 Mock, 临时目录里真实移动小文件;
另一项用真实规划 build_plans 配合内存库 PixivDatabase, 验证规划与执行联动。
全程临时目录隔离, 不联网、不读写真实数据。
"""
from __future__ import annotations

import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import MagicMock

from db.store import PixivDatabase, PSt, WSt
from web.library.maintenance.library_tidy_apply import apply_plans
from web.library.maintenance.library_tidy_plans import build_plans


def _plan(pid, ptype, frm, to, files=(), sources=(), auto=True):
    """按原函数实际字段构造计划: id/type/from/to/files/sources/auto/key。"""
    return {
        "id": pid,
        "key": f"{ptype}|{frm}|{to}",
        "type": ptype,
        "from": frm,
        "to": to,
        "files": list(files),
        "sources": list(sources),
        "auto": auto,
    }


def _source(path: str, size: int, mtime_ns: int) -> dict:
    return {"path": path, "size": size, "mtime_ns": mtime_ns}


def _make_db() -> MagicMock:
    db = MagicMock()
    db.relink_page_path.return_value = True
    db.rewrite_page_path_prefix.return_value = 0
    db.refresh_ext_titles.return_value = None
    return db


class TidyApplyTest(unittest.TestCase):
    def setUp(self):
        self._tmp = TemporaryDirectory()
        self.root = Path(self._tmp.name).resolve()
        self.addCleanup(self._tmp.cleanup)

    def _write(self, rel: str, data: bytes = b"x") -> Path:
        p = self.root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
        return p

    def _snapshot(self, rel: str) -> dict:
        st = (self.root / rel).stat()
        return _source(rel, st.st_size, st.st_mtime_ns)

    # 1) 预览后源文件被修改 → stale, 不移动
    def test_stale_source_snapshot_blocks_move(self):
        src = self._write("a/x.jpg", b"12")

        def build_plans(db, root):
            # 预览和执行分别读取磁盘，不能在两次调用中复用同一份快照。
            return [_plan(1, "move", "a", "b", ["a/x.jpg"],
                          [self._snapshot("a/x.jpg")])]

        db = _make_db()
        preview = build_plans(db, self.root)
        src.write_bytes(b"123456")
        res = apply_plans(db, self.root, expected=preview, build_plans=build_plans)
        self.assertEqual(res["moved"], 0)
        self.assertTrue(res["stale"])
        self.assertIn("源文件", res["stale"][0])
        self.assertEqual(res["failed"], [])
        self.assertTrue((self.root / "a/x.jpg").is_file())
        self.assertEqual(src.read_bytes(), b"123456")
        self.assertFalse((self.root / "b/x.jpg").exists())
        db.relink_page_path.assert_not_called()

    # 2) 目标已存在 → 不覆盖, 记 stale
    def test_existing_target_not_overwritten(self):
        self._write("a/x.jpg", b"new")
        self._write("b/x.jpg", b"old")
        plan = _plan(1, "move", "a", "b", ["a/x.jpg"])
        res = apply_plans(_make_db(), self.root, expected=[plan],
                          build_plans=lambda db, root: [plan])
        self.assertEqual(res["moved"], 0)
        self.assertTrue(res["stale"])
        self.assertEqual((self.root / "b/x.jpg").read_bytes(), b"old")
        self.assertTrue((self.root / "a/x.jpg").is_file())

    # 3) 正常移动 + db.relink_page_path 收到 (旧相对路径, 新相对路径)
    def test_move_and_relink(self):
        self._write("a/x.jpg", b"data")
        plan = _plan(1, "move", "a", "b", ["a/x.jpg"], [self._snapshot("a/x.jpg")])
        db = _make_db()
        res = apply_plans(db, self.root, expected=[plan],
                          build_plans=lambda db, root: [plan])
        self.assertEqual(res["moved"], 1)
        self.assertEqual(res["stale"], [])
        self.assertEqual(res["db_failed"], [])
        self.assertFalse((self.root / "a/x.jpg").exists())
        self.assertEqual((self.root / "b/x.jpg").read_bytes(), b"data")
        db.relink_page_path.assert_called_once_with("a/x.jpg", "b/x.jpg")

    # 4) 文件已移动但写库失败 → 文件在新位置, db_failed 明确记录阶段
    def test_db_failure_keeps_file_and_reports(self):
        self._write("a/x.jpg", b"data")
        plan = _plan(1, "move", "a", "b", ["a/x.jpg"])
        db = _make_db()
        db.relink_page_path.side_effect = RuntimeError("locked")
        res = apply_plans(db, self.root, expected=[plan],
                          build_plans=lambda db, root: [plan])
        self.assertEqual(res["moved"], 1)
        self.assertEqual(res["failed"], [])
        self.assertEqual(len(res["db_failed"]), 1)
        entry = res["db_failed"][0]
        self.assertEqual(entry["old"], "a/x.jpg")
        self.assertEqual(entry["new"], "b/x.jpg")
        self.assertEqual(entry["stage"], "relink_page_path")
        self.assertIn("locked", entry["error"])
        self.assertTrue((self.root / "b/x.jpg").is_file())

    # 5) 非自动项 (auto=False, 如 categorize/待确认) 永不执行
    def test_non_auto_plan_not_executed(self):
        self._write("a/x.jpg", b"data")
        plan = _plan(1, "move", "a", "b", ["a/x.jpg"], auto=False)
        db = _make_db()
        res = apply_plans(db, self.root, expected=[plan],
                          build_plans=lambda db, root: [plan])
        self.assertEqual(res["moved"], 0)
        self.assertEqual(res["failed"], [])
        self.assertTrue((self.root / "a/x.jpg").is_file())
        self.assertFalse((self.root / "b").exists())
        db.relink_page_path.assert_not_called()

    # 6) 非空目录不被移除: rmdir 阶段只 os.rmdir 空目录, 有残留即保留
    def test_non_empty_dir_kept(self):
        self._write("empty_dir/keep.jpg", b"data")
        plan = _plan(1, "rmdir", "empty_dir", "")
        res = apply_plans(_make_db(), self.root, expected=[plan],
                          build_plans=lambda db, root: [plan])
        self.assertEqual(res["rmdirs"], 0)
        self.assertEqual(res["rmdir_kept"], 1)
        self.assertTrue((self.root / "empty_dir/keep.jpg").is_file())

    # 7) 真实规划 + 内存库联动: 预览后源文件变化 → 执行被 stale 拦截;
    #    重新真实规划取新快照后可正常移动并写库。
    def test_real_build_plans_with_memory_db(self):
        db = PixivDatabase(":memory:")
        self.addCleanup(db.close)
        rel = "旧画师_11/222_p0.jpg"
        dst = "某画师_11/222_p0.jpg"
        src = self._write(rel, b"12")
        db.upsert_artwork_metadata("222", author_id="11", author_name="某画师",
                                   is_r18=0, page_count=1, work_status=WSt.DONE)
        db.mark_page_status("222", 0, PSt.DONE, local_path=rel)

        preview = build_plans(db, self.root)
        self.assertEqual(len(preview), 1)
        self.assertEqual(preview[0]["type"], "rename")
        self.assertTrue(preview[0]["auto"])
        self.assertTrue(src.is_file())
        self.assertFalse((self.root / dst).exists())

        src.write_bytes(b"123456")
        res = apply_plans(db, self.root, expected=preview)
        self.assertTrue(res["stale"])
        self.assertEqual(res["renamed"], 0)
        self.assertEqual(src.read_bytes(), b"123456")
        self.assertFalse((self.root / dst).exists())
        self.assertEqual(db.get_page_info("222", 0).local_path, rel)

        fresh = build_plans(db, self.root)
        res = apply_plans(db, self.root, expected=fresh)
        self.assertEqual(res["renamed"], 1)
        self.assertEqual(res["stale"], [])
        self.assertEqual(res["failed"], [])
        self.assertEqual(res["db_failed"], [])
        self.assertFalse((self.root / rel).exists())
        self.assertEqual((self.root / dst).read_bytes(), b"123456")
        self.assertEqual(db.get_page_info("222", 0).local_path, dst)


if __name__ == "__main__":
    unittest.main()
