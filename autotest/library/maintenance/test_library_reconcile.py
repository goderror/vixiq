"""web.library.maintenance.library_reconcile.cached_reconcile 缓存/并发/异常语义离线测试。

只测缓存层: open_db、write_state、read_state、根目录均为注入/mock,
不接触真实配置、真实图库与账号库。
"""
import os
import threading
from concurrent.futures import ThreadPoolExecutor
import unittest
from pathlib import Path
from unittest import mock

from autotest.tempdir import _SmokeTempDir
from db.store import ReconcileReport
from web.library.maintenance import library_reconcile as lr

_IMGDIR = "test_imgs"


def _report(**kw):
    base = dict(
        missing_ids=[], empty_dirs=[], corrupt_files=[],
        scanned_images=0, new_pages_linked=0, db_artwork_count=0,
        root_available=True, scan_incomplete=False,
    )
    base.update(kw)
    return ReconcileReport(**base)


class _FakeDB:
    """模拟 open_db() 上下文的库对象, 记录调用。"""

    def __init__(self, owner, report=None, exc=None):
        self.owner = owner
        self.report = report
        self.exc = exc

    def __enter__(self):
        return self

    def __exit__(self, *exc_info):
        return False

    def reconcile_output(self, img_root, verify_corrupt=False, write=True,
                         skip_rels=None):
        self.owner.calls.append(
            dict(root=str(img_root), write=write,
                 skip=None if skip_rels is None else list(skip_rels))
        )
        self.owner.refresh_called = False
        if self.exc is not None:
            raise self.exc
        if callable(self.report):
            return self.report(write=write)
        return self.report

    def refresh_ext_titles(self):
        self.owner.refresh_called = True


class LibraryReconcileCacheTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(_SmokeTempDir()))
        self.config = {"paths": {"img_subdir": _IMGDIR}}
        self.calls = []
        self.refresh_called = False
        self.scripts = []  # 依次消费的 (report, exc)
        self.user_data_patch = mock.patch.object(
            lr.paths, "user_data",
            side_effect=lambda sub: str(self.root / sub),
        )
        self.user_data_patch.start()
        self.addCleanup(self.user_data_patch.stop)
        # 两份缓存均通过 write_state/read_state 注入独立 state, 无需碰模块级状态
        self.write_state = {}
        self.read_state = {}

    def _open_db(self):
        if self.scripts:
            report, exc = self.scripts.pop(0)
        else:
            report, exc = _report(), None
        return _FakeDB(self, report=report, exc=exc)

    def _call(self, *a, **kw):
        return lr.cached_reconcile(
            *a,
            config=self.config,
            open_db=self._open_db,
            write_state=self.write_state,
            read_state=self.read_state,
            **kw,
        )

    def _mkroot(self, name):
        p = os.path.join(self.root, name)
        os.makedirs(p, exist_ok=True)
        self.config["paths"]["img_subdir"] = name
        return p

    # ---- 用例 ----
    def test_first_call_scans_and_records_fields(self):
        rep = _report(scanned_images=7, missing_ids=[1])
        self.scripts.append((rep, None))
        got = self._call()
        self.assertIs(got, rep)
        self.assertEqual(got.scanned_images, 7)
        self.assertEqual(got.missing_ids, [1])
        self.assertEqual(len(self.calls), 1)
        self.assertTrue(self.calls[0]["write"])
        self.assertTrue(self.refresh_called)

    def test_cached_within_ttl_single_scan(self):
        self._mkroot("lib")
        self._call()
        self._call()
        self.assertEqual(len(self.calls), 1)

    def test_force_always_scans(self):
        self._mkroot("lib")
        self._call()
        self._call(force=True)
        self._call(force=True)
        self.assertEqual(len(self.calls), 3)

    def test_root_switch_isolated(self):
        self._mkroot("lib_a")
        self._call()
        self._mkroot("lib_b")
        self._call()
        self.assertEqual(len(self.calls), 2)
        self.assertIn("lib_a", self.calls[0]["root"])
        self.assertIn("lib_b", self.calls[1]["root"])

    def test_skip_sets_same_and_different(self):
        self._mkroot("lib")
        self._call(skip_rels=["a", "b"])
        self._call(skip_rels=["b", "a", "a"])  # 同集合, 顺序/重复无关
        self.assertEqual(len(self.calls), 1)
        self._call(skip_rels=["a"])
        self.assertEqual(len(self.calls), 2)
        self._call()  # None 与 [] 同键, 但与 ["a"] 不同
        self.assertEqual(len(self.calls), 3)
        self._call(skip_rels=[])
        self.assertEqual(len(self.calls), 3)

    def test_write_invalidates_read_cache(self):
        self._mkroot("lib")
        self._call(write=False)
        self._call(write=False)
        self.assertEqual(len(self.calls), 1)
        self.assertFalse(self.calls[0]["write"])
        self.assertFalse(self.refresh_called)  # 只读不刷新 ext 标题
        self._call(write=True)
        self.assertEqual(len(self.calls), 2)
        self.assertTrue(self.refresh_called)
        # 写后只读缓存失效, 只读需重扫
        self._call(write=False)
        self.assertEqual(len(self.calls), 3)

    def test_ttl_expiry_rescans(self):
        self._mkroot("lib")
        self._call()
        with mock.patch.object(lr, "_RECONCILE_TTL", 0.0):
            self._call()
        self.assertEqual(len(self.calls), 2)

    def test_incomplete_or_unavailable_not_reused(self):
        self._mkroot("lib")
        self.scripts.append((_report(scan_incomplete=True), None))
        self._call()
        self._call()
        self.assertEqual(len(self.calls), 2)
        self.scripts.append((_report(root_available=False), None))
        self._call(force=True)
        self._call()
        self.assertEqual(len(self.calls), 4)

    def test_root_unavailable_report(self):
        # 扫描报告 root_available=False -> 不复用, 每次都重新扫
        self._mkroot("lib")
        self.scripts.append((_report(root_available=False), None))
        self.scripts.append((_report(root_available=False), None))
        r1 = self._call()
        r2 = self._call()
        self.assertFalse(r1.root_available)
        self.assertFalse(r2.root_available)
        self.assertEqual(len(self.calls), 2)

    def test_scan_exception_propagates_and_retries(self):
        self._mkroot("lib")
        cached = _report(scanned_images=1)
        self.scripts.append((cached, None))
        self.assertIs(self._call(), cached)
        self.assertEqual(len(self.calls), 1)
        self.assertIs(self._call(), cached)  # 命中有效缓存, 未重扫
        self.assertEqual(len(self.calls), 1)
        # 强制扫描失败: 旧缓存必须已失效, 异常向外传播
        self.scripts.append((None, RuntimeError("boom")))
        with self.assertRaises(RuntimeError):
            self._call(force=True)
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(self.write_state.get("ts"), 0.0)
        self.assertIsNone(self.write_state.get("rep"))
        # 下一次普通调用必须真实重扫而不是复用旧缓存
        self._call()
        self.assertEqual(len(self.calls), 3)
        self._call()
        self.assertEqual(len(self.calls), 3)
        self.assertEqual(self.write_state["rep"].scanned_images, 0)

    def test_concurrent_same_request_scans_once(self):
        self._mkroot("lib")
        start = threading.Barrier(2, timeout=5)
        self.scripts.append((_report(scanned_images=3), None))

        def request():
            start.wait()
            return self._call()

        with ThreadPoolExecutor(max_workers=2) as pool:
            requests = [pool.submit(request) for _ in range(2)]
            first, second = (f.result(timeout=5) for f in requests)
        self.assertEqual(len(self.calls), 1)
        self.assertIs(first, second)
        self.assertEqual(first.scanned_images, 3)

    def test_concurrent_skip_sets_share_lock_but_not_reports(self):
        self._mkroot("lib")
        start = threading.Barrier(2, timeout=5)
        db = mock.MagicMock()
        db.__enter__.return_value = db
        db.reconcile_output.side_effect = lambda *args, **kw: _report(
            scanned_images=len(kw["skip_rels"]))

        def request(skips):
            start.wait()
            return lr.cached_reconcile(
                config=self.config, open_db=lambda: db, skip_rels=skips,
                write_state=self.write_state, read_state=self.read_state,
            )

        with ThreadPoolExecutor(max_workers=2) as pool:
            ab = pool.submit(request, ["a", "b"])
            c = pool.submit(request, ["c"])
            first, second = ab.result(timeout=5), c.result(timeout=5)
        self.assertEqual(db.reconcile_output.call_count, 2)
        self.assertEqual(first.scanned_images, 2)
        self.assertEqual(second.scanned_images, 1)
        self.assertIsNot(first, second)

    def test_cache_hit_reads_the_report_under_the_key_check_lock(self):
        # 锁外再读 rep 会拿到另一请求刚写入的报告。
        locked_on_hit = []

        class ProbeState(dict):
            def __getitem__(self, key):
                if key == "rep":
                    locked_on_hit.append(lr._reconcile_lock.locked())
                return super().__getitem__(key)

        self.write_state = ProbeState()
        self.read_state = ProbeState()
        for write in (True, False):
            with self.subTest(write=write):
                first = self._call(force=True, write=write, skip_rels=["a", "b"])
                count = len(self.calls)
                locked_on_hit.clear()
                second = self._call(write=write, skip_rels=["b", "a"])
                self.assertIs(first, second)
                self.assertEqual(len(self.calls), count)
                self.assertTrue(locked_on_hit)
                self.assertTrue(all(locked_on_hit))
