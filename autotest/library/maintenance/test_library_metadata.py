"""web.library.maintenance.library_metadata 后台补全/启动修整的模拟单测。

全程 mock: 假 threading.Thread 只捕获 target, 手动调用回收;
假 DB / 假登录 / 假网络 session; 不起真实线程、不联网、不读写真实数据。
"""

from __future__ import annotations

import sys
import types
import unittest
from contextlib import contextmanager
from unittest import mock

from web.library.maintenance import library_metadata as lm


class FakeReporter:
    def __init__(self):
        self.logs: list[str] = []
        self.warns: list[str] = []

    def log(self, msg):
        self.logs.append(str(msg))

    def warn(self, msg):
        self.warns.append(str(msg))


class CapturingThread:
    """只捕获 target, 不启动真实线程。"""

    created: list["CapturingThread"] = []
    fail_on_start = False

    def __init__(self, target=None, daemon=None, **kw):
        self.target = target
        self.daemon = daemon
        self.started = False
        CapturingThread.created.append(self)

    def start(self):
        if CapturingThread.fail_on_start:
            raise RuntimeError("thread start failed")
        self.started = True

    def join(self, *a, **kw):
        return None


class FakeArt:
    def __init__(self, page_count=8, bookmark_count=3):
        self.title = "t"
        self.author_id = "a1"
        self.author_name = "作者"
        self.illust_type = types.SimpleNamespace(value="illust")
        self.tags = ["x"]
        self.publish_date = "2024-01-01"
        self.is_r18 = False
        self.image_urls = ["http://x/1.jpg"]
        self.page_count = page_count
        self.bookmark_count = bookmark_count
        self.ai_type = 0


class FakeDB:
    def __init__(self, ids=None):
        self.ids = list(ids or [])
        self.upserts: list[tuple] = []
        self.ai_types: list[tuple] = []
        self.assert_budget = 0
        self.authors = {"a1": {"name": "干净名字", "aliases": []}}
        self.conn = mock.MagicMock()

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def works_missing_metadata(self, limit=100):
        # 有限队列: 每次取出一批; 队列耗尽即返回空列表 (真实库语义: 补完后不再返回)
        self.missing_calls = getattr(self, "missing_calls", 0) + 1
        self.assert_budget += 1
        if self.assert_budget > 20:
            raise AssertionError("works_missing_metadata 被请求超过 20 次, 疑似无限循环")
        if self.ids:
            batch, self.ids = list(self.ids), []
            return batch
        return []

    def upsert_artwork_metadata(self, aid, **kw):
        self.upserts.append((aid, kw))

    def set_artwork_ai_type(self, aid, val):
        self.ai_types.append((aid, val))

    def mark_artwork_deleted(self, aid, flag):
        pass

    def get_author(self, aid):
        return self.authors.get(aid)

    def upsert_author(self, *a, **kw):
        pass


@contextmanager
def patched_env(**over):
    """统一 patch: 假线程 + 两个 running 状态复位。"""
    CapturingThread.created = []
    CapturingThread.fail_on_start = False
    meta = dict(lm._meta_fill_state)
    page = dict(lm._page_count_fill_state)
    with mock.patch.object(lm.threading, "Thread", CapturingThread), \
         mock.patch.dict(lm._meta_fill_state, over.get("meta", {"running": False})), \
         mock.patch.dict(lm._page_count_fill_state, over.get("page", {"running": False})):
        yield
    lm._meta_fill_state.clear()
    lm._meta_fill_state.update(meta)
    lm._page_count_fill_state.clear()
    lm._page_count_fill_state.update(page)
    CapturingThread.fail_on_start = False


def fake_open_db(db):
    return lambda: db


def make_http_module(art_factory, error=None):
    mod = types.ModuleType("core.search_client")

    def http_fetch_illust(session, aid):
        if error is not None:
            raise error
        return art_factory(aid)

    mod.http_fetch_illust = http_fetch_illust
    mod.build_pixiv_http_session = lambda cookies: object()
    mod.ArtworkNotFoundError = type("ArtworkNotFoundError", (Exception,), {})
    mod.http_fetch_user_name = lambda sess, aid: "新名"
    return mod


def fake_sec_module(session_factory=None):
    mod = types.ModuleType("utils.sec")
    mod.load_cookies_smart = lambda path, upgrade=False: {"c": 1}
    return mod


class _Base(unittest.TestCase):
    def run_captured(self):
        """手动调用捕获到的 target, 模拟线程体执行。"""
        self.assertEqual(len(CapturingThread.created), 1)
        th = CapturingThread.created[0]
        self.assertTrue(th.started)
        self.assertTrue(th.daemon)
        th.target()


class StartFillTests(_Base):
    def test_same_kind_reentry_blocked(self):
        with patched_env():
            ran = []
            self.assertIsNotNone(lm._start_fill(lm._meta_fill_state, lambda: ran.append(1)))
            self.assertIsNone(lm._start_fill(lm._meta_fill_state, lambda: ran.append(2)))
            # 未执行 target 前 running 仍为 True, 第二次被拦截
            self.assertTrue(lm._meta_fill_state["running"])
            self.assertEqual(len(CapturingThread.created), 1)
            lm._meta_fill_state["running"] = False

    def test_different_kind_coexist(self):
        with patched_env():
            a = lm._start_fill(lm._meta_fill_state, lambda: None)
            b = lm._start_fill(lm._page_count_fill_state, lambda: None)
            self.assertIsNotNone(a)
            self.assertIsNotNone(b)
            self.assertEqual(len(CapturingThread.created), 2)
            self.assertTrue(lm._meta_fill_state["running"])
            self.assertTrue(lm._page_count_fill_state["running"])
            for th in CapturingThread.created:
                th.target()
            self.assertFalse(lm._meta_fill_state["running"])
            self.assertFalse(lm._page_count_fill_state["running"])

    def test_thread_construct_failure_releases_and_retries(self):
        with patched_env():
            def boom(*a, **kw):
                raise RuntimeError("no thread")
            with mock.patch.object(lm.threading, "Thread", boom):
                with self.assertRaises(RuntimeError):
                    lm._start_fill(lm._meta_fill_state, lambda: None)
            self.assertFalse(lm._meta_fill_state["running"])
            self.assertIsNotNone(lm._start_fill(lm._meta_fill_state, lambda: None))

    def test_thread_start_failure_releases_and_retries(self):
        with patched_env():
            CapturingThread.fail_on_start = True
            with self.assertRaises(RuntimeError):
                lm._start_fill(lm._meta_fill_state, lambda: None)
            self.assertFalse(lm._meta_fill_state["running"])
            CapturingThread.fail_on_start = False
            self.assertIsNotNone(lm._start_fill(lm._meta_fill_state, lambda: None))

    def test_task_exception_still_releases_running(self):
        with patched_env():
            def task():
                raise ValueError("x")
            lm._start_fill(lm._page_count_fill_state, task)
            th = CapturingThread.created[0]
            with self.assertRaises(ValueError):
                th.target()
            self.assertFalse(lm._page_count_fill_state["running"])


class MetadataFillTests(_Base):
    def kick(self, db, reporter, session, **over):
        kwargs = dict(
            open_db=fake_open_db(db),
            get_config=lambda: {"paths": {"img_subdir": "img"}},
            reporter=reporter,
            pixiv_http_session=lambda: session,
            get_search_client=lambda: None,
            cancel_event=mock.Mock(is_set=lambda: False),
            cached_reconcile=lambda force=False: {},
            organize_loose_images=lambda root: 0,
            mark_dirty=mock.Mock(),
        )
        kwargs.update(over)
        lm.kick_metadata_fill(limit=100, **kwargs)

    def test_reporter_raises_then_running_released(self):
        db = FakeDB(ids=["1"])
        bad_rep = mock.Mock(side_effect=RuntimeError("boom"))
        with patched_env(), \
                mock.patch.dict(sys.modules, {"core.search_client": make_http_module(lambda a: FakeArt())}):
            self.kick(db, bad_rep, None)
            self.assertTrue(lm._meta_fill_state["running"])
            th = CapturingThread.created[0]
            # reporter() 初始化失败且无 rep 可告警 → 异常外抛, 但仍释放 running
            with self.assertRaises(RuntimeError):
                th.target()
            self.assertFalse(lm._meta_fill_state["running"])
            self.assertEqual(db.upserts, [])

    def test_not_logged_in_early_return_releases_running(self):
        db = FakeDB(ids=["1"])
        rep = FakeReporter()
        sc = mock.Mock()
        sc.driver = mock.Mock()
        sc.ensure_login.return_value = False
        sc.fetch_logged_in_user.return_value = None
        mark = mock.Mock()
        with patched_env(), \
                mock.patch.dict(sys.modules, {"core.search_client": make_http_module(lambda a: FakeArt())}):
            self.kick(db, lambda: rep, None, get_search_client=lambda: sc, mark_dirty=mark)
            self.assertTrue(lm._meta_fill_state["running"])
            # 未登录: 手动执行 target 后 running 必须释放, 且不登记脏域
            th = CapturingThread.created[0]
            th.target()
            self.assertFalse(lm._meta_fill_state["running"])
            mark.assert_not_called()
            self.assertTrue(any("未登录" in m for m in rep.logs + rep.warns))

    def test_success_backfill_and_notify(self):
        # 明确两轮队列: 第一轮原 id, 第二轮空列表 (补齐后不再有缺项)
        batches = [["1", "2"], []]
        queries = []

        class QueueDB(FakeDB):
            def works_missing_metadata(self, limit=100):
                queries.append(limit)
                if len(queries) > 5:
                    raise AssertionError("补全未收敛: 第 5 次仍请求下一批")
                return batches.pop(0) if batches else []

        db = QueueDB(ids=[])
        rep = FakeReporter()
        mark = mock.Mock()
        with patched_env(), \
                mock.patch.dict(sys.modules, {
                    "core.search_client": make_http_module(lambda a: FakeArt()),
                }), \
                mock.patch.object(lm.time, "sleep", lambda *a: None):
            self.kick(db, lambda: rep, object(), mark_dirty=mark)
            th = CapturingThread.created[0]
            th.target()
            self.assertFalse(lm._meta_fill_state["running"])
            # 断言确实请求了下一批且据此确认全部完成 (两轮: 有 id -> 空列表)
            self.assertEqual(queries, [100, 100])
            self.assertEqual([u[0] for u in db.upserts], ["1", "2"])
            self.assertEqual(db.ai_types, [("1", 0), ("2", 0)])
            mark.assert_called_once_with("artworks", "authors", "facets", "stats")
            self.assertTrue(any("补全结束" in m for m in rep.logs))


class PageCountFillTests(_Base):
    def test_offline_normalize_success_and_failure(self):
        rep = FakeReporter()

        class OkDB:
            def __enter__(self):
                return self
            def __exit__(self, *a):
                return False
            def normalize_all_timestamps(self):
                return 3

        n = lm.normalize_timestamps_at_startup(open_db=lambda: OkDB(), reporter=lambda: rep)
        self.assertEqual(n, 3)
        self.assertTrue(any("3" in m for m in rep.logs))

        class BadDB(OkDB):
            def normalize_all_timestamps(self):
                raise OSError("db broken")

        n2 = lm.normalize_timestamps_at_startup(open_db=lambda: BadDB(), reporter=lambda: rep)
        self.assertEqual(n2, 0)
        self.assertTrue(any("时间戳格式统一失败" in m for m in rep.warns))

    def test_normalize_failure_with_broken_reporter_returns_zero(self):
        def bad_rep():
            raise RuntimeError("no reporter")

        class BadDB:
            def __enter__(self):
                return self
            def __exit__(self, *a):
                return False
            def normalize_all_timestamps(self):
                raise OSError("x")

        self.assertEqual(
            lm.normalize_timestamps_at_startup(open_db=lambda: BadDB(), reporter=bad_rep), 0)

    def test_backfill_success_backfill_and_notify(self):
        art = FakeArt(page_count=12, bookmark_count=9)
        db = FakeDB(ids=[])
        db.conn.execute.return_value.fetchall.return_value = [{"artwork_id": "7"}]
        rep = FakeReporter()
        mark = mock.Mock()
        http = make_http_module(lambda a: art)
        sec = fake_sec_module()
        with patched_env(), \
                mock.patch.dict(sys.modules, {"core.search_client": http, "utils.sec": sec}), \
                mock.patch.object(lm.time, "sleep", lambda *a: None), \
                mock.patch.object(lm.lifecycle, "is_quitting", lambda: False):
            lm.backfill_page_counts(open_db=fake_open_db(db), reporter=lambda: rep,
                                    cookies_path=lambda: "c.bin", mark_dirty=mark)
            th = CapturingThread.created[0]
            th.target()
            self.assertFalse(lm._page_count_fill_state["running"])
            self.assertEqual(db.upserts[0][0], "7")
            self.assertEqual(db.upserts[0][1]["page_count"], 12)
            mark.assert_called_once_with("artworks", "stats")
            self.assertTrue(any("页数回填完成" in m for m in rep.logs))

    def test_backfill_no_session_skips_without_dirty(self):
        db = FakeDB(ids=[])
        rep = FakeReporter()
        mark = mock.Mock()
        http = make_http_module(lambda a: FakeArt())
        http.build_pixiv_http_session = lambda cookies: None
        with patched_env(), \
                mock.patch.dict(sys.modules, {"core.search_client": http, "utils.sec": fake_sec_module()}):
            lm.backfill_page_counts(open_db=fake_open_db(db), reporter=lambda: rep,
                                    cookies_path=lambda: "c.bin", mark_dirty=mark)
            CapturingThread.created[0].target()
            self.assertFalse(lm._page_count_fill_state["running"])
            mark.assert_not_called()
            self.assertTrue(any("未登录" in m for m in rep.warns))


class ReadableAuthorTests(unittest.TestCase):
    def test_readable_author_name_falls_back(self):
        db = FakeDB()
        self.assertEqual(lm.readable_author_name(db, "a1", "ｘｘ"), "干净名字")

        db2 = FakeDB()
        db2.authors = {"a2": {"name": "!!!", "aliases": ["正常曾用名_123456", "!!"]}}
        self.assertEqual(lm.readable_author_name(db2, "a2", "???"), "正常曾用名")

        db3 = FakeDB()
        db3.authors = {"a3": {"name": "", "aliases": []}}
        self.assertEqual(lm.readable_author_name(db3, "a3", "??"), "??")


if __name__ == "__main__":
    unittest.main()
