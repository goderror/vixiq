"""web/library/imports/library_import_plans.py 回归: 计划过滤、三类目标、快照变更/消失、
复制前后源变更不入库、入库失败仍清理临时目录并保留源文件。

全部使用 tempfile 真实小文件与假对象, 不接触真实账号/数据库/图库。
"""
from __future__ import annotations

import os
import shutil
from contextlib import nullcontext
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from web.library.imports import library_import_plans as plans


class _FakeServices:
    """模拟 LibraryServices: 只用 new/cleanup_ingest_tmpdir 与 db 等收尾接口。"""

    def __init__(self, root: Path):
        self.root = root
        self.cleaned = []
        self.reconcile_calls = 0
        self.kicked = 0
        self.adopted = 0

    def new_ingest_tmpdir(self) -> Path:
        self.root.mkdir(parents=True, exist_ok=True)
        return Path(tempfile.mkdtemp(dir=self.root))

    def cleanup_ingest_tmpdir(self, tmpdir: Path) -> None:
        self.cleaned.append(tmpdir)
        shutil.rmtree(tmpdir)

    def db(self):
        return nullcontext(SimpleNamespace(
            register_foreign_file=lambda rel: True,
            cleanup_orphans=lambda: None,
        ))

    def cached_reconcile(self, force: bool = False):
        self.reconcile_calls += 1
        return SimpleNamespace(new_pages_linked=0, conflicts=[])

    def adopt_authors_from_folders(self, db, img_root) -> None:
        self.adopted += 1

    def kick_metadata_fill(self) -> None:
        self.kicked += 1


class PlanBuildTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        # build_plan 内部会对 img_root/input_root 做 resolve() (Windows 下会把 8.3
        # 短名 ADMINI~1 展开成长名), 夹具也先 resolve 再比对, 避免路径字面量不等
        self.img_root = (self.root / "img").resolve()
        self.input_root = (self.root / "input").resolve()
        self.img_root.mkdir()
        self.input_root.mkdir()
        # paths.user_data 用假实现重定向到临时目录, 不碰真实数据目录
        self._patch_paths = mock.patch.object(
            plans.paths, "user_data",
            side_effect=lambda sub: self.root / sub if sub == "img" else self.input_root,
        )
        self._patch_paths.start()
        self.config = {"paths": {"img_subdir": "img", "input_subdir": "input"}}

    def tearDown(self):
        self._patch_paths.stop()
        self._tmp.cleanup()

    def _mk(self, name: str, data: bytes = b"x") -> Path:
        p = self.root / "src" / name
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
        return p

    def test_missing_source_rejected(self):
        res_plan, label, err = plans.build_plan(
            {}, config=self.config, custom_src_dir="#其他来源#")
        self.assertIsNone(res_plan)
        self.assertEqual(err[1], 400)
        self.assertEqual(label, "")

    def test_folder_scan_filters_non_images(self):
        self._mk("100_p0.jpg")
        self._mk("cover.txt")
        res_plan, label, err = plans.build_plan(
            {"path": str(self._mk("a.png").parent)},
            config=self.config, custom_src_dir="#其他来源#")
        self.assertIsNone(err)
        names = sorted(p[0].name for p in res_plan)
        self.assertEqual(names, ["100_p0.jpg", "a.png"])
        self.assertEqual(label, str((self.root / "src").resolve()))

    def test_forbidden_source_directory(self):
        res_plan, _label, err = plans.build_plan(
            {"path": str(self.img_root)}, config=self.config,
            custom_src_dir="#其他来源#")
        self.assertIsNone(res_plan)
        self.assertEqual(err[1], 400)
        # 上级目录同样被拦截 (防止整棵树被搬走)
        res_plan2, _l2, err2 = plans.build_plan(
            {"path": str(self.root)}, config=self.config,
            custom_src_dir="#其他来源#")
        self.assertIsNone(res_plan2)
        self.assertEqual(err2[1], 400)

    def test_three_destinations(self):
        files = [self._mk("123_p0.jpg"), self._mk("other.webp")]
        res_plan, label, err = plans.build_plan(
            {"paths": [str(f) for f in files]}, config=self.config,
            custom_src_dir="#其他来源#")
        self.assertIsNone(err)
        self.assertEqual(label, "选中的 2 张图片")
        kinds = {p[0].name: (p[1], p[2]) for p in res_plan}
        self.assertEqual(kinds["123_p0.jpg"], (self.img_root, "pixiv"))
        self.assertEqual(kinds["other.webp"], (self.input_root, "reverse"))
        # make_custom_artworks 打开后, 无 ID 图片改入 #其他来源#/, 有 ID 的仍入 img/
        res_custom, _lc, err_c = plans.build_plan(
            {"paths": [str(f) for f in files], "make_custom_artworks": True},
            config=self.config, custom_src_dir="#其他来源#")
        self.assertIsNone(err_c)
        kinds2 = {p[0].name: (p[1], p[2]) for p in res_custom}
        self.assertEqual(kinds2["123_p0.jpg"], (self.img_root, "pixiv"))
        self.assertEqual(kinds2["other.webp"],
                         (self.img_root / "#其他来源#", "custom"))

    def test_snapshot_detects_change_and_disappear(self):
        keep = self._mk("keep.jpg", b"aa")
        gone = self._mk("gone.jpg", b"bb")
        snap = plans.snapshot([(keep, self.img_root, "pixiv"),
                               (gone, self.input_root, "reverse")])
        self.assertEqual(len(snap), 2)
        self.assertEqual(plans.check_snapshot(snap), [])
        gone.unlink()
        self.assertEqual([c["reason"] for c in plans.check_snapshot(snap)],
                         ["文件已消失"])
        keep.write_bytes(b"changed-size")
        st = os.stat(str(keep))
        os.utime(str(keep), ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000))
        reasons = {c["name"]: c["reason"] for c in plans.check_snapshot(snap)}
        self.assertEqual(reasons, {"keep.jpg": "文件已变化", "gone.jpg": "文件已消失"})


class ExecutePlanTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.src = (self.root / "src").resolve()
        self.src.mkdir()
        self.img_root = (self.root / "img").resolve()
        self.img_root.mkdir()
        self.input_root = (self.root / "input").resolve()
        self.input_root.mkdir()
        self.services = _FakeServices(self.root / "tmp")

    def tearDown(self):
        self._tmp.cleanup()

    def _run(self, plan, expected, ingest, progress=None):
        with mock.patch.object(plans.audit_log, "record", lambda *a, **k: None):
            return plans.execute_plan(
                plan, self.img_root, "src", progress_cb=progress, expected=expected,
                services=self.services,
                ingest_image_file=ingest,
                record_ingested_conversions=lambda *_a, **_k: None,
                organize_loose_images=lambda _r: False,
            )

    def _ingest_ok(self, tmp_src, dest_root, img_root):
        dest_root.mkdir(parents=True, exist_ok=True)
        target = dest_root / Path(tmp_src).name
        target.write_bytes(Path(tmp_src).read_bytes())
        return {"kind": "imported", "name": Path(target).name, "target": target,
                "ok": True, "note": "", "record_conversion": False}

    def test_kind_routing_and_tempdir_cleanup(self):
        f1 = self.src / "123_p0.jpg"
        f1.write_bytes(b"a")
        f2 = self.src / "plain.png"
        f2.write_bytes(b"b")
        plan = [(f1, self.img_root, "pixiv"),
                (f2, self.img_root / "#其他来源#", "custom")]
        progress = mock.Mock()
        res = self._run(plan, None, self._ingest_ok, progress)
        self.assertEqual(res["imported"], ["123_p0.jpg"])
        self.assertEqual(len(res["custom_created"]), 1)
        self.assertTrue(res["custom_created"][0].startswith("#其他来源#/plain.png"))
        # progress_cb(done, total): 每张处理完 (含 finally) 回调一次, 分母恒为计划张数
        self.assertEqual(progress.call_args_list, [mock.call(1, 2), mock.call(2, 2)])
        self.assertEqual((self.img_root / "123_p0.jpg").read_bytes(), b"a")
        custom_target = self.img_root / "#其他来源#" / "plain.png"
        self.assertTrue(custom_target.exists())
        self.assertEqual(custom_target.read_bytes(), b"b")
        self.assertEqual(len(self.services.cleaned), 1)
        self.assertFalse(self.services.cleaned[0].exists())

    def test_source_changed_before_copy_not_ingested(self):
        f = self.src / "123_p0.jpg"
        f.write_bytes(b"orig")
        snap = plans.snapshot([(f, self.img_root, "pixiv")])
        f.write_bytes(b"mutated-content")
        calls = []
        res = self._run([(f, self.img_root, "pixiv")], snap,
                        lambda *a: calls.append(a) or self._ingest_ok(*a))
        self.assertEqual(calls, [])
        self.assertEqual(res["source_changed"][0]["reason"], "源文件已变化")
        self.assertEqual(res["imported"], [])
        self.assertTrue(f.exists())   # 源文件留在原处

    def test_source_gone_before_copy_not_ingested(self):
        f = self.src / "123_p0.jpg"
        f.write_bytes(b"orig")
        snap = plans.snapshot([(f, self.img_root, "pixiv")])
        f.unlink()
        res = self._run([(f, self.img_root, "pixiv")], snap, self._ingest_ok)
        self.assertEqual(res["source_changed"][0]["reason"], "源文件已消失")
        self.assertEqual(res["imported"], [])

    def test_source_changed_during_copy_drops_copy(self):
        f = self.src / "123_p0.jpg"
        f.write_bytes(b"orig")
        snap = plans.snapshot([(f, self.img_root, "pixiv")])
        observed = {}

        def ingest(tmp_src, dest_root, img_root):
            observed["tmp"] = Path(tmp_src)
            return self._ingest_ok(tmp_src, dest_root, img_root)

        def fake_copy2(src, dst):
            Path(dst).write_bytes(b"orig")
            with open(src, "ab") as fh:      # 复制期间源文件被追加
                fh.write(b"-appended")
            return str(dst)

        calls = []
        with mock.patch("shutil.copy2", side_effect=fake_copy2):
            res = self._run([(f, self.img_root, "pixiv")], snap,
                            lambda *a: calls.append(a) or ingest(*a))
        self.assertEqual(calls, [])                       # 未入库
        self.assertEqual(res["source_changed"][0]["reason"], "源文件已变化")
        self.assertNotIn("tmp", observed)
        self.assertTrue(f.exists())
        self.assertEqual(res["imported"], [])

    def test_ingest_failure_keeps_source_and_cleans_temp(self):
        f = self.src / "123_p0.jpg"
        f.write_bytes(b"payload")
        plan = [(f, self.img_root, "pixiv")]

        def boom(tmp_src, dest_root, img_root):
            raise RuntimeError("ingest exploded")

        res = self._run(plan, None, boom)
        self.assertEqual(res["failed"], ["123_p0.jpg"])
        self.assertEqual(res["imported"], [])
        self.assertTrue(f.exists())
        self.assertEqual(f.read_bytes(), b"payload")
        self.assertEqual(len(self.services.cleaned), 1)
        self.assertFalse(self.services.cleaned[0].exists())

    def test_copy_failure_counted_and_cleaned(self):
        f = self.src / "123_p0.jpg"
        f.write_bytes(b"payload")
        snap = plans.snapshot([(f, self.img_root, "pixiv")])
        progress = mock.Mock()
        with mock.patch("shutil.copy2", side_effect=OSError("disk full")):
            res = self._run([(f, self.img_root, "pixiv")], snap,
                            self._ingest_ok, progress)
        self.assertEqual(res["failed"], ["123_p0.jpg"])
        progress.assert_called_once_with(1, 1)          # 复制失败仍计入已处理
        self.assertEqual(res["imported"], [])
        self.assertEqual(f.read_bytes(), b"payload")
        self.assertTrue(f.exists())
        self.assertFalse((self.img_root / "123_p0.jpg").exists())
        self.assertEqual(len(self.services.cleaned), 1)
        self.assertFalse(self.services.cleaned[0].exists())


if __name__ == "__main__":
    unittest.main()
