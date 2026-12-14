"""预览令牌发放/领取单元测试。

被测模块: web.library.imports.library_conversion_previews (由 web/server.py 迁出的预览令牌实现)。
从 server.py 迁出的 API: jpg_preview_issue / jpg_preview_take /
normalize_preview_issue / normalize_preview_take (原函数名去掉首个下划线)。
"""

import threading
import time
import unittest
from pathlib import Path
from unittest import mock

from web.library.imports import library_conversion_previews as previews

# 纯模拟数据: src 仅随令牌登记, 不做任何文件读取, 故用假路径。
SRC = Path("/nonexistent/preview_src.png")

IDENT = {
    "source_md5": "md5-of-source",
    "source_size": 4321,
    "source_mtime_ns": "1700000000000000000",
}

JPG_REC = {
    "artwork_id": 7,
    "page_num": 2,
    "local_path": "comic\\chapter\\page.png",
    "md5": "registered-md5",
    "file_size_bytes": 999,
    "format_choice": "JPG",
}

JPG_INFO = {"actual_format": "png", "frames": 1}

NORM_ITEM = {
    "path": "comic\\chapter\\page.png",
    "target_rel": "comic\\chapter\\page_target.png",
    "artwork_id": "7",
    "page": 2,
    "foreign": False,
    "registered": "comic\\chapter\\page.png",
    "registered_exists": True,
    "format": "png",
}

NORM_PAGE = {"md5": "page-md5", "file_size_bytes": 999, "format_choice": "PNG"}


class _PreviewTestBase(unittest.TestCase):
    """每个用例用独立的临时字典, 不改动模块级全局状态。"""

    def setUp(self):
        self.jpg_store = {}
        self.norm_store = {}
        self._patchers = [
            mock.patch.object(previews, "_JPG_PREVIEWS", self.jpg_store),
            mock.patch.object(previews, "_NORMALIZE_PREVIEWS", self.norm_store),
        ]
        for p in self._patchers:
            p.start()
        self.addCleanup(self._stop_patchers)

    def _stop_patchers(self):
        for p in reversed(self._patchers):
            p.stop()

    def issue_jpg(self):
        return previews.jpg_preview_issue(
            JPG_REC, SRC, "comic/chapter/target.jpg", 85, JPG_INFO, IDENT)

    def issue_norm(self, page=None):
        return previews.normalize_preview_issue(
            NORM_ITEM, IDENT, 1234, NORM_PAGE if page is None else page)


class JpgPreviewTest(_PreviewTestBase):
    def test_issue_binds_registered_and_source_fields(self):
        token = self.issue_jpg()
        self.assertIsInstance(token, str)
        self.assertTrue(token)
        self.assertIn(token, self.jpg_store)

        data = self.jpg_store[token]
        # 登记信息
        self.assertEqual(data["aid"], "7")
        self.assertEqual(data["page"], 2)
        self.assertEqual(data["quality"], 85)
        self.assertEqual(data["rel"], "comic/chapter/page.png")
        self.assertEqual(data["target_rel"], "comic/chapter/target.jpg")
        self.assertEqual(data["registered_md5"], "registered-md5")
        self.assertEqual(data["registered_size"], 999)
        self.assertEqual(data["format_choice"], "jpg")
        # 源文件身份（逐项比对用）
        self.assertEqual(data["source_md5"], IDENT["source_md5"])
        self.assertEqual(data["source_size"], IDENT["source_size"])
        self.assertEqual(data["source_mtime_ns"], IDENT["source_mtime_ns"])
        self.assertEqual(data["actual_format"], "png")
        self.assertEqual(data["frames"], 1)
        self.assertLessEqual(abs(data["created_at"] - time.time()), 5)
        # 两个域互不串: jpg 令牌不应落到 normalize 表
        self.assertEqual(self.norm_store, {})

    def test_token_is_one_time(self):
        token = self.issue_jpg()
        first = previews.jpg_preview_take(token)
        self.assertIsNotNone(first)
        self.assertEqual(first["quality"], 85)
        # 已取走: 表内清除, 再次领取为 None
        self.assertEqual(self.jpg_store, {})
        self.assertIsNone(previews.jpg_preview_take(token))

    def test_take_expired_token_fails(self):
        token = self.issue_jpg()
        expire = time.time() + previews._JPG_PREVIEW_TTL + 10
        with mock.patch.object(previews.time, "time", return_value=expire):
            self.assertIsNone(previews.jpg_preview_take(token))
        # 过期令牌在 take 时已被弹出, 不再占用
        self.assertEqual(self.jpg_store, {})

    def test_issue_prunes_expired_entries(self):
        stale = "stale-token"
        self.jpg_store[stale] = {"created_at": time.time() - previews._JPG_PREVIEW_TTL - 5}
        fresh = "fresh-token"
        self.jpg_store[fresh] = {"created_at": time.time()}
        self.issue_jpg()
        self.assertNotIn(stale, self.jpg_store)
        self.assertIn(fresh, self.jpg_store)
        self.assertEqual(len(self.jpg_store), 2)  # 新令牌 + 未过期旧令牌


class NormalizePreviewTest(_PreviewTestBase):
    def test_issue_binds_item_page_and_source_fields(self):
        token = self.issue_norm()
        self.assertIn(token, self.norm_store)
        data = self.norm_store[token]
        self.assertEqual(data["path"], "comic/chapter/page.png")
        self.assertEqual(data["target_rel"], "comic/chapter/page_target.png")
        self.assertEqual(data["artwork_id"], "7")
        self.assertEqual(data["page"], 2)
        self.assertIs(data["foreign"], False)
        self.assertEqual(data["registered"], "comic/chapter/page.png")
        self.assertIs(data["registered_exists"], True)
        self.assertEqual(data["registered_md5"], "page-md5")
        self.assertEqual(data["registered_size"], "999")
        self.assertEqual(data["format_choice"], "png")
        self.assertEqual(data["format"], "png")
        self.assertEqual(data["png_size"], 1234)
        self.assertEqual(data["source_md5"], IDENT["source_md5"])
        self.assertEqual(data["source_size"], IDENT["source_size"])
        self.assertEqual(data["source_mtime_ns"], IDENT["source_mtime_ns"])
        self.assertEqual(self.jpg_store, {})

    def test_token_is_one_time(self):
        token = self.issue_norm()
        self.assertIsNotNone(previews.normalize_preview_take(token))
        self.assertIsNone(previews.normalize_preview_take(token))

    def test_take_expired_token_fails(self):
        token = self.issue_norm()
        expire = time.time() + previews._NORMALIZE_PREVIEW_TTL + 10
        with mock.patch.object(previews.time, "time", return_value=expire):
            self.assertIsNone(previews.normalize_preview_take(token))
        self.assertEqual(self.norm_store, {})

    def test_issue_prunes_expired_entries(self):
        stale = "stale-token"
        self.norm_store[stale] = {
            "created_at": time.time() - previews._NORMALIZE_PREVIEW_TTL - 5}
        self.issue_norm()
        self.assertNotIn(stale, self.norm_store)
        self.assertEqual(len(self.norm_store), 1)


class DomainIsolationTest(_PreviewTestBase):
    def test_tokens_not_interchangeable_between_domains(self):
        jpg_token = self.issue_jpg()
        norm_token = self.issue_norm()
        self.assertNotEqual(jpg_token, norm_token)

        # jpg 令牌不能走 normalize 领取, 反之亦然
        self.assertIsNone(previews.normalize_preview_take(jpg_token))
        self.assertIsNone(previews.jpg_preview_take(norm_token))

        # 跨域领取失败不应消耗本域令牌
        self.assertIn(jpg_token, self.jpg_store)
        self.assertIn(norm_token, self.norm_store)
        self.assertEqual(previews.jpg_preview_take(jpg_token)["quality"], 85)
        self.assertEqual(previews.normalize_preview_take(norm_token)["png_size"], 1234)


class ConcurrentTakeTest(_PreviewTestBase):
    def test_two_threads_same_token_only_one_wins(self):
        token = self.issue_jpg()
        barrier = threading.Barrier(2)
        results = []
        lock = threading.Lock()

        def worker():
            barrier.wait()
            got = previews.jpg_preview_take(token)
            with lock:
                results.append(got)

        threads = [threading.Thread(target=worker) for _ in range(2)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=10)
        for t in threads:
            self.assertFalse(t.is_alive())

        winners = [r for r in results if r is not None]
        self.assertEqual(len(results), 2)
        self.assertEqual(len(winners), 1)
        self.assertEqual(winners[0]["registered_md5"], "registered-md5")


if __name__ == "__main__":
    unittest.main()
