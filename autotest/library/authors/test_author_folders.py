"""用临时图片目录和内存数据库核对作者目录、归集与批量移动。"""
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from db.store import PSt, WSt, PixivDatabase
from web.library.authors import library_author_folders as folders
from web.library.authors import library_author_moves as moves


class _Base(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.data = Path(tmp.name).resolve()
        self.img = self.data / "img"
        self.img.mkdir()
        self.config = {"paths": {"img_subdir": "img"}}
        user_data = mock.patch("utils.paths.user_data", side_effect=self.data.joinpath)
        user_data.start()
        self.addCleanup(user_data.stop)
        self.db = PixivDatabase(":memory:")
        self.addCleanup(self.db.close)
        self.db.upsert_author("11", "旧名")
        self.db.upsert_author("22", "新名")

    def _work(self, rel, *, aid="400", author="11"):
        self.db.change_work_status(aid, WSt.DONE, title="样例", author_id=author, total_pages=1)
        self.db.mark_page_status(aid, 0, PSt.DONE, local_path=rel)
        src = self.img / rel
        src.parent.mkdir(parents=True, exist_ok=True)
        src.write_bytes(b"original")
        return src

    def _assert_path(self, path):
        rel = path.relative_to(self.img).as_posix()
        self.assertEqual(self.db.get_page_info("400", 0).local_path, rel)
        self.assertEqual(path.read_bytes(), b"original")


class SyncAuthorFolderTest(_Base):
    def test_rename_keeps_section_and_updates_page(self):
        src = self._work("分区/曾用名_11/400_p0.jpg")
        count = folders.sync_author_folder(self.db, "11", "旧名", config=self.config)
        self.assertEqual(count, 1)
        self.assertFalse(src.parent.exists())
        self._assert_path(self.img / "分区/旧名_11/400_p0.jpg")

    def test_rename_conflict_does_not_overwrite(self):
        src = self._work("曾用名_11/400_p0.jpg")
        target = self.img / "旧名_11/400_p0.jpg"
        target.parent.mkdir()
        target.write_bytes(b"keep")
        count = folders.sync_author_folder(self.db, "11", "旧名", config=self.config)
        self.assertEqual(count, 0)
        self.assertEqual(target.read_bytes(), b"keep")
        self._assert_path(src)

    def test_old_id_used_for_source_folder(self):
        src = self._work("曾用名_local_3/400_p0.jpg", author="22")
        count = folders.sync_author_folder(self.db, "22", "新名", old_id="local_3",
                                           config=self.config)
        self.assertEqual(count, 1)
        self.assertFalse(src.parent.exists())
        self._assert_path(self.img / "新名_22/400_p0.jpg")

    def test_noop_when_folder_missing(self):
        rel = "已缺失_11/400_p0.jpg"
        self.db.change_work_status("400", WSt.DONE, author_id="11", total_pages=1)
        self.db.mark_page_status("400", 0, PSt.DONE, local_path=rel)
        self.assertEqual(folders.sync_author_folder(self.db, "11", "旧名", config=self.config), 0)
        self.assertEqual(self.db.get_page_info("400", 0).local_path, rel)
        self.assertEqual(list(self.img.iterdir()), [])


class GatherWorksTest(_Base):
    def test_gather_scoped_failures(self):
        rel = "散图/400_p0.jpg"
        self._work(rel)
        self._work("散图/401_p0.jpg", aid="401")
        plan = {"id": 1, "type": "move", "auto": True, "files": [rel], "to": "旧名_11"}
        build = mock.Mock(return_value=[
            plan, dict(plan, id=2, files=["散图/401_p0.jpg"]),
            dict(plan, id=3, auto=False), dict(plan, id=4, type="rename"),
        ])
        apply = mock.Mock(return_value={"moved": 0, "failed": ["冲突"], "stale": ["已变化"]})
        result = folders.gather_works_into_author_folder(
            self.db, ["400"], config=self.config, build_plans=build, apply_plans=apply)
        build.assert_called_once_with(self.db, self.img)
        apply.assert_called_once_with(self.db, self.img, [1])
        self.assertEqual(result, {"moved": 0, "failed": ["冲突", "已变化"], "dests": ["旧名_11"]})

    def test_gather_with_real_plans(self):
        from web.library.maintenance.library_tidy_apply import apply_plans
        from web.library.maintenance.library_tidy_plans import build_plans

        src = self._work("400_p0.jpg")
        other = self._work("401_p0.jpg", aid="401", author="22")
        result = folders.gather_works_into_author_folder(
            self.db, ["400"], config=self.config,
            build_plans=build_plans, apply_plans=apply_plans)
        self.assertEqual(result, {"moved": 1, "failed": [], "dests": ["旧名_11"]})
        self.assertFalse(src.exists())
        self._assert_path(self.img / "旧名_11/400_p0.jpg")
        self.assertTrue(other.is_file())
        self.assertEqual(self.db.get_page_info("401", 0).local_path, other.name)


class BatchAuthorPlaceTest(_Base):
    def setUp(self):
        super().setUp()
        wallpaper = mock.patch.object(moves, "wallpaper_file", return_value=None)
        self.wall = wallpaper.start()
        self.addCleanup(wallpaper.stop)
        self.src = self._work("旧名_11/400_p0.jpg")
        self.dst = self.img / "新名_22/400_p0.jpg"
        self.record = self.data / "library_batch_author_unrecovered.json"

    def _place(self, status, **kw):
        result = moves.batch_author_place(self.db, self.img, ["400"], "22", **kw)
        self.assertEqual(result["counts"][status], 1, result)
        item, = result["items"]
        self.assertEqual(item["status"], status)
        self.assertEqual(result["attempted"], 1)
        self.assertEqual(result["author_updated"], int(status == "moved"))
        self.assertEqual(item["author_saved"], status == "moved")
        author = self.db.get_artwork_metadata("400")["author_id"]
        self.assertEqual(author, "22" if status == "moved" else "11")
        return item

    def test_place_success(self):
        item = self._place("moved")
        self.assertEqual(item["moved"], 1)
        self.assertTrue(item["author_saved"])
        self.assertFalse(self.src.exists())
        self._assert_path(self.dst)

    def test_conflict_keeps_existing(self):
        self.dst.parent.mkdir()
        self.dst.write_bytes(b"keep")
        item = self._place("skipped")
        self.assertIn("目标已存在", item["reason"])
        self.assertEqual(self.dst.read_bytes(), b"keep")
        self._assert_path(self.src)

    def test_db_write_failure_rolls_back(self):
        with mock.patch.object(self.db, "relink_artwork_move", side_effect=RuntimeError("busy")) as save:
            item = self._place("failed")
        save.assert_called_once()
        self.assertIn("已回退", item["reason"])
        self._assert_path(self.src)
        self.assertFalse(self.dst.exists())
        self.assertFalse(self.record.exists())
        self._place("moved", retry=True, expected_by_id={"400": item["retry"]})
        self._assert_path(self.dst)

    def test_retry_rejects_modified_source(self):
        self.wall.return_value = str(self.src)
        item = self._place("skipped")
        self.assertIn("桌面", item["reason"])
        self.wall.return_value = None
        self.src.write_bytes(b"changed content")
        result = self._place("stale", retry=True, expected_by_id={"400": item["retry"]})
        self.assertIn("源文件内容已变化", result["reason"])
        self.assertEqual(self.src.read_bytes(), b"changed content")
        self.assertFalse(self.dst.exists())
        self.assertEqual(self.db.get_page_info("400", 0).local_path, "旧名_11/400_p0.jpg")

    def test_second_page_move_failure_restores_first(self):
        second_rel = "旧名_11/400_p1.jpg"
        second_src = self.img / second_rel
        self.db.mark_page_status("400", 1, PSt.DONE, local_path=second_rel)
        second_src.write_bytes(b"original")
        second_dst = self.img / "新名_22/400_p1.jpg"
        first_moved = []
        orig_rename = Path.rename

        def rename(path, target):
            if Path(path) == second_src and Path(target) == second_dst:
                first_moved.append(self.dst.exists())
                raise OSError("busy")
            return orig_rename(path, target)

        with mock.patch.object(Path, "rename", new=rename):
            item = self._place("failed")
        self.assertEqual(first_moved, [True])
        self.assertIn("移动失败，已回退", item["reason"])
        self.assertEqual(self.src.read_bytes(), b"original")
        self.assertEqual(second_src.read_bytes(), b"original")
        self.assertEqual(self.db.get_page_info("400", 0).local_path, "旧名_11/400_p0.jpg")
        self.assertEqual(self.db.get_page_info("400", 1).local_path, second_rel)
        self.assertFalse(self.dst.exists())
        self.assertFalse(second_dst.exists())
        self.assertFalse(self.record.exists())

    def test_failed_rollback_records_unrecovered(self):
        with mock.patch.object(self.db, "relink_artwork_move", side_effect=RuntimeError("busy")), \
                mock.patch.object(moves.library_moves, "revert_files", return_value={"ok": False}):
            item = self._place("unrecovered")
        self.assertFalse(item["rolled_back"])
        self.assertEqual(item["record_error"], "")
        entry, = json.loads(self.record.read_text(encoding="utf-8"))
        self.assertEqual(entry, item["unrecovered"])
        self.assertEqual(entry["artwork_id"], "400")
        self.assertEqual(entry["status"], "db_failed_rollback_failed")
        self.assertTrue(entry["db_ok"])
        self.assertFalse(entry["files_ok"])
        self.assertEqual(self.db.get_page_info("400", 0).local_path, "旧名_11/400_p0.jpg")
        self.assertFalse(self.src.exists())
        self.assertEqual(self.dst.read_bytes(), b"original")


if __name__ == "__main__":
    unittest.main()
