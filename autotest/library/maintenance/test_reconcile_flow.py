"""导入收尾对账顺序与 /api/library/sync 只读/不全路径的单元测试。

覆盖 web.library.maintenance.library_reconcile.finish_import 的真实执行顺序, 以及
web.library.library_catalog.register_listing 的 sync 端点在 periodic / 扫描不全时
严禁补作者、清孤儿、登记外来文件的行为。全部使用 mock services 与临时目录,
不接触真实图库、账号与配置。
"""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest import mock

from flask import Flask

from web.library import library_catalog
from web.library.library_catalog import register_listing
from web.library.maintenance.library_reconcile import finish_import


class _Rep:
    """最小 ReconcileReport 替身。"""

    def __init__(self, new_pages_linked=0, scan_incomplete=False, root_available=True):
        self.missing_ids = []
        self.empty_dirs = []
        self.corrupt_files = []
        self.scanned_images = 0
        self.new_pages_linked = new_pages_linked
        self.db_artwork_count = 0
        self.scan_incomplete = scan_incomplete
        self.root_available = root_available
        self.pages_relinked = 0

    def total_issues(self):
        return 0


class _SmokeTempDir:
    """临时图片根目录 (用完即删), 提供 img_root 属性。"""

    def __init__(self):
        self._td = tempfile.TemporaryDirectory()
        self.img_root = Path(self._td.name)

    def __enter__(self):
        return self.img_root

    def __exit__(self, *exc):
        self._td.cleanup()
        return False


class _FakeDB:
    def __init__(self, log):
        self._log = log
        self.orphans_removed = {"tags": 1, "authors": 2, "pages": 3}

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def cleanup_orphans(self):
        self._log.append("cleanup_orphans")
        return self.orphans_removed

    def foreign_unregistered_files(self, disk_rels):
        self._log.append("foreign_unregistered_files")
        return []

    def register_foreign_files(self, rows, img_root=None):
        self._log.append("register_foreign_files")
        return 0

    def refresh_foreign_sources(self):
        self._log.append("refresh_foreign_sources")
        return 0


class _FakeServices:
    """记录调用顺序的 services 替身。"""

    def __init__(self, reps, organize_moves=0, log=None):
        self._reps = list(reps)
        self._organize_moves = organize_moves
        self.log = log if log is not None else []
        self.reconcile_calls = []
        self.metadata_kicks = 0

    def cached_reconcile(self, force=False, write=True, skip_rels=None):
        self.reconcile_calls.append({"force": force, "write": write,
                                     "skip_rels": skip_rels})
        self.log.append("reconcile")
        if len(self._reps) > 1:
            return self._reps.pop(0)
        return self._reps[0]

    def db(self):
        self.log.append("db")
        return _FakeDB(self.log)

    def adopt_authors_from_folders(self, db, img_root):
        self.log.append("adopt_authors")
        return 1

    def kick_metadata_fill(self):
        self.metadata_kicks += 1
        self.log.append("kick_metadata_fill")


class FinishImportOrderTest(unittest.TestCase):
    def _run(self, services, *, moves, ingest=(), organize_moves=0):
        def record_ingested_conversions(img_root, ingest_records):
            services.log.append("record_ingested_conversions")
            return 0

        def organize_loose_images(img_root):
            services.log.append("organize_loose_images")
            return moves

        rep = finish_import(
            services, Path("ignored"), list(ingest),
            record_ingested_conversions=record_ingested_conversions,
            organize_loose_images=organize_loose_images)
        return rep

    def test_full_flow_with_moves_reconciles_twice(self):
        first, second = _Rep(new_pages_linked=0), _Rep(new_pages_linked=2)
        services = _FakeServices([first, second])
        rep = self._run(services, moves=3)
        self.assertIs(rep, second)
        self.assertEqual(services.log, [
            "reconcile",
            "record_ingested_conversions",
            "db",
            "adopt_authors",
            "cleanup_orphans",
            "organize_loose_images",
            "reconcile",
            "kick_metadata_fill",
        ])
        self.assertEqual(len(services.reconcile_calls), 2)
        self.assertTrue(all(c["force"] for c in services.reconcile_calls))
        # 元数据补全按「最终」报告的 new_pages_linked 判断
        self.assertEqual(services.metadata_kicks, 1)

    def test_no_moves_scans_once_and_uses_first_rep(self):
        rep0 = _Rep(new_pages_linked=1)
        services = _FakeServices([rep0])
        rep = self._run(services, moves=0)
        self.assertIs(rep, rep0)
        self.assertEqual(len(services.reconcile_calls), 1)
        self.assertEqual(services.metadata_kicks, 1)
        self.assertEqual(services.log.count("reconcile"), 1)

    def test_incomplete_first_scan_only_records_conversions(self):
        rep0 = _Rep(new_pages_linked=5, scan_incomplete=True)
        services = _FakeServices([rep0, _Rep(new_pages_linked=9)])
        rep = self._run(services, moves=4)
        self.assertIs(rep, rep0)
        self.assertEqual(services.log, ["reconcile", "record_ingested_conversions"])
        self.assertEqual(len(services.reconcile_calls), 1)
        self.assertEqual(services.metadata_kicks, 0)

    def test_unavailable_root_only_records_conversions(self):
        rep0 = _Rep(new_pages_linked=3, root_available=False)
        services = _FakeServices([rep0])
        rep = self._run(services, moves=2)
        self.assertIs(rep, rep0)
        self.assertEqual(services.log, ["reconcile", "record_ingested_conversions"])
        self.assertEqual(services.metadata_kicks, 0)

    def test_second_scan_incomplete_skips_metadata(self):
        first = _Rep(new_pages_linked=0)
        second = _Rep(new_pages_linked=7, scan_incomplete=True)
        services = _FakeServices([first, second])
        rep = self._run(services, moves=1)
        self.assertIs(rep, second)
        self.assertEqual(len(services.reconcile_calls), 2)
        self.assertEqual(services.metadata_kicks, 0)


class _CatalogServices:
    """/api/library/sync 端点用的 services 替身。"""

    def __init__(self, rep, img_root):
        self._rep = rep
        self._img_root = img_root
        self.auto_png_calls = 0
        self.log = []
        self.reconcile_calls = []
        self.metadata_kicks = 0

    def config(self):
        return {"paths": {"img_subdir": "img"}}

    def cached_reconcile(self, force=False, write=True, skip_rels=None):
        self.reconcile_calls.append({"force": force, "write": write,
                                     "skip_rels": skip_rels})
        self.log.append("reconcile")
        return self._rep

    def db(self):
        self.log.append("db")
        return _FakeDB(self.log)

    def adopt_authors_from_folders(self, db, img_root):
        self.log.append("adopt_authors")
        return 1

    def kick_metadata_fill(self):
        self.metadata_kicks += 1


def _make_app(services):
    app = Flask(__name__)
    register_listing(
        app, services,
        _auto_png_convert_new_disk_files=lambda root: (0, 0, [], []),
        _lib_items=lambda *a, **k: [],
        _lib_pages=lambda *a, **k: [],
        _reconcile_to_json=lambda rep: {
            "missing_ids": [], "empty_dirs": [], "corrupt_files": [],
            "scanned_images": 0, "new_pages_linked": rep.new_pages_linked,
            "pages_relinked": 0, "db_artwork_count": 0, "total_issues": 0,
            "duplicates": [], "conflicts": [], "root_available": True,
            "scan_incomplete": bool(getattr(rep, "scan_incomplete", False)),
            "unreadable_dirs": [], "pending": [], "normalize_pending": [],
        },
        _with_dl_state=lambda *a, **k: a[0],
    )
    return app


class CatalogSyncReadOnlyTest(unittest.TestCase):
    def test_periodic_skips_all_writes(self):
        with _SmokeTempDir() as root:
            services = _CatalogServices(_Rep(new_pages_linked=0), root)
            app = _make_app(services)
            with mock.patch("web.library.library_catalog.paths.user_data",
                            return_value=str(root)):
                resp = app.test_client().post("/api/library/sync?periodic=1")
            self.assertEqual(resp.status_code, 200)
            body = resp.get_json()
            self.assertEqual(body["authors_adopted"], 0)
            self.assertEqual(body["orphans_removed"], 0)
            self.assertNotIn("foreign_registered", body)
            # 只读扫描: 绝不写库, 绝不补作者/清孤儿/登记外来文件
            self.assertEqual(services.log, ["reconcile"])
            self.assertEqual(services.reconcile_calls[0]["write"], False)
            self.assertEqual(services.reconcile_calls[0]["force"], False)
            self.assertEqual(services.metadata_kicks, 0)

    def test_manual_incomplete_scan_skips_writes(self):
        with _SmokeTempDir() as root:
            rep = _Rep(new_pages_linked=4, scan_incomplete=True)
            services = _CatalogServices(rep, root)
            app = _make_app(services)
            with mock.patch("web.library.library_catalog.paths.user_data", return_value=str(root)):
                resp = app.test_client().post("/api/library/sync")
            self.assertEqual(resp.status_code, 200)
            body = resp.get_json()
            self.assertEqual(body["authors_adopted"], 0)
            self.assertEqual(body["orphans_removed"], 0)
            self.assertNotIn("foreign_registered", body)
            self.assertEqual(services.log, ["reconcile"])
            self.assertEqual(services.reconcile_calls[0]["force"], True)
            # 扫描不全时即便 new_pages_linked>0 也不触发元数据补全
            self.assertEqual(services.metadata_kicks, 0)

    def test_manual_complete_scan_adopts_authors_and_cleans_orphans(self):
        with _SmokeTempDir() as root:
            rep = _Rep(new_pages_linked=2)
            services = _CatalogServices(rep, root)
            app = _make_app(services)
            with mock.patch("web.library.library_catalog.paths.user_data",
                            return_value=str(root)):
                resp = app.test_client().post("/api/library/sync")
            self.assertEqual(resp.status_code, 200)
            body = resp.get_json()
            # 正例对照: 完整扫描才补作者、清孤儿 (旧接口 orphans_removed 为各表计数之和)
            self.assertEqual(body["authors_adopted"], 1)
            self.assertEqual(body["orphans_removed"], 1 + 2 + 3)
            self.assertEqual(body["foreign_registered"], 0)
            self.assertIn("sources_refined", body)
            self.assertEqual(services.log, [
                "reconcile", "db", "adopt_authors", "cleanup_orphans", "db",
                "foreign_unregistered_files", "register_foreign_files",
                "refresh_foreign_sources",
            ])
            self.assertEqual(services.reconcile_calls[0]["force"], True)
            self.assertEqual(services.metadata_kicks, 1)


if __name__ == "__main__":
    unittest.main()
