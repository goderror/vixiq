"""批量认领 (web.library.sources.library_claims claim-batch) 的独立注册与线程行为自检。"""
from __future__ import annotations

import tempfile
import threading
import unittest
from contextlib import nullcontext
from types import SimpleNamespace
from unittest import mock

from flask import Flask

from autotest.wallpaper.test_wallpaper_duplicates import WallpaperFixture
from web.library.sources import library_claims, library_source_search

MOD = "core.search_client.http_fetch_illust"


def _join(threads, release, limit=5):
    """先放开 mock 的闸门, 再有限 join, 断言后台线程已结束。"""
    release.set()
    for th in threads:
        th.join(limit)
    for th in threads:
        assert not th.is_alive(), "后台线程未结束"


def _services():
    db = mock.Mock()
    db.claim_pixiv_work.return_value = {
        "rel_moves": [], "pages": [0], "title": "demo"}
    return SimpleNamespace(
        config=lambda: {"paths": {"img_subdir": "img"}},
        db=lambda: nullcontext(db),
    ), db


class ClaimBatchTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.services, self.db = _services()

    def _make(self):
        app = Flask("t" + str(id(self)))
        library_claims.register(
            app, self.services,
            _pixiv_http_session=lambda: object(),
            _labels=lambda ids: {},
            mark_dirty=mock.Mock(),
        )
        return app.test_client()

    def _run(self, app, items, fetch):
        """同一 app 上跑一次批量认领: 等 mock fetch 进入 → 重复提交 409 →
        放开闸门并等线程真正结束 → 返回最终进度。"""
        entered, release = threading.Event(), threading.Event()
        threads = []

        def spy(session, pid):
            threads.append(threading.current_thread())
            entered.set()
            release.wait(5)
            return fetch(session, pid)

        with mock.patch.object(library_claims.paths, "user_data",
                               return_value=self.tmp.name), \
                mock.patch.object(library_claims.audit_log, "record"), \
                mock.patch(MOD, side_effect=spy) as f:
            try:
                r = app.post("/api/library/claim-batch", json={"items": items})
                self.assertEqual(r.status_code, 200)
                self.assertTrue(entered.wait(5))
                # 任务进行中再提交 → 409
                self.assertEqual(app.post("/api/library/claim-batch",
                                          json={"items": items}).status_code, 409)
            finally:
                _join(threads, release)
        self.f = f
        return app.get("/api/library/claim-batch/status").get_json()

    def test_batch_flow(self):
        app = self._make()
        calls = []

        def fetch(session, pid):
            calls.append(pid)
            raise PermissionError("403")

        items = [{"artwork_id": "local_a", "pixiv_id": "123"},
                 {"artwork_id": "local_b", "pixiv_id": "456"}]
        st = self._run(app, items, fetch)
        self.assertEqual((st["failed"], st["ok"], st["done"], st["total"]), (1, 0, 1, 2))
        self.assertEqual([r["artwork_id"] for r in st["results"]], ["local_a"])
        self.assertTrue(st["error"])
        self.assertEqual(len(calls), 1)
        self.assertEqual(self.f.call_count, 1)
        self.db.claim_pixiv_work.assert_not_called()

        # 中断后同一 app 再次提交 (重复项合并为一条) 能成功
        dup = [{"artwork_id": "local_a", "pixiv_id": "123"},
               {"artwork_id": "local_a", "pixiv_id": "123"}]
        def fetch_ok(session, pid):
            return SimpleNamespace(title="t", pages=1)

        st = self._run(app, dup, fetch_ok)
        self.assertEqual((st["total"], st["ok"], st["failed"]), (1, 1, 0))
        self.assertEqual(self.f.call_count, 1)
        self.assertEqual(self.db.claim_pixiv_work.call_count, 1)


class SourceProgressTest(WallpaperFixture):
    def test_batch_source_search_preserves_local_ids(self):
        """命中的站外 ID 恰好也是另一件图库作品的 ID，应用目标仍须指向原作品。"""
        from web import server as ws

        # 只在来源模块同步执行任务，避免替换其他模块的线程或计时器。
        def inline_thread(*, target, daemon):
            return SimpleNamespace(start=target)

        a, b = "700001", "1700001"
        with mock.patch.dict(ws._SRC_SEARCH, running=False), \
                mock.patch.dict(ws._config, paths={"img_subdir": "img"}), \
                mock.patch.object(library_source_search, "threading",
                                  SimpleNamespace(Thread=inline_thread)), \
                mock.patch("core.reverse_search.ReverseSearch") as reverse:
            search = reverse.return_value.__enter__.return_value.search_by_image
            search.side_effect = [
                {"site": "pixiv", "artwork_id": b, "url": "https://example.invalid/"},
                {"artwork_id": None},
            ]
            r = self.client.post("/api/library/batch-source-search",
                                 json={"artwork_ids": [a, b]})
            self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
            self.assertEqual(r.get_json()["status"], "started")
            self.assertEqual(search.call_count, 2)
            bat = ws._SRC_SEARCH["batch"]
            self.assertEqual([i["artwork_id"] for i in bat["items"]], [a, b])
            self.assertEqual([i["matched_artwork_id"] for i in bat["items"]],
                             [b, None])
            self.assertEqual([i["status"] for i in bat["items"]],
                             ["hit", "miss"])
            self.assertEqual(bat["done"], 2)
            self.assertEqual(ws._SRC_SEARCH["done"], 2)
            self.assertFalse(ws._SRC_SEARCH["running"])

    def test_batch_source_search_reuses_running_progress(self):
        from web import server as ws
        with mock.patch.dict(ws._SRC_SEARCH, running=True, phase="mock",
                             total=5, done=2), \
                mock.patch("core.reverse_search.ReverseSearch",
                           side_effect=AssertionError("network not allowed")) as reverse:
            r = self.client.post("/api/library/batch-source-search",
                                 json={"artwork_ids": ["unit_test"]})
            self.assertEqual(r.status_code, 409)
            st = self.client.get("/api/reverse/status").get_json()["src_search"]
            self.assertEqual((st["phase"], st["total"], st["done"]), ("mock", 5, 2))
            reverse.assert_not_called()


if __name__ == "__main__":
    unittest.main()
