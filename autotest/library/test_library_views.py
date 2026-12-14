"""web.server 图库组装/编辑字段兼容函数测试 (不连真实库, 不联网)。"""

from __future__ import annotations

import unittest
from pathlib import Path
from unittest import mock

from autotest.tempdir import _SmokeTempDir

from web.library import library_views
from web import server


class LibraryViewsTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(_SmokeTempDir())).resolve()
        self.img_root = self.root / "img"
        self.img_root.mkdir(parents=True, exist_ok=True)
        self.enterContext(mock.patch.object(
            server, "_config", {"paths": {"img_subdir": str(self.img_root)}}))
        self.enterContext(mock.patch.object(
            server, "_local_img_url", lambda rel, root=None: f"/api/local-img?p={rel}"))
        self.enterContext(mock.patch.object(
            server, "_labels", lambda want: {i: server._artwork_label({}, i) for i in want}))

    def test_artwork_label_missing_fields(self):
        self.assertEqual(server._artwork_label(None, "1"), "（无标题） · 来源 pixiv")
        self.assertEqual(
            server._artwork_label({"title": "5", "author_id": "5"}, "5"),
            "（无标题） · 来源 pixiv")

    def test_artwork_label_full(self):
        out = server._artwork_label(
            {"title": "T", "author_name": "A", "source": "twitter"}, "9")
        self.assertEqual(out, "《T》 · 作者 A · 来源 twitter")

    def test_artwork_label_deleted(self):
        out = server._artwork_label(
            {"title": "T", "deleted_at": "2024-01-01", "source_author": "S"}, "9")
        self.assertEqual(out, "（原作品已删除） · 作者 S · 来源 pixiv")

    def test_labels_inline_multi(self):
        self.assertEqual(server._labels_inline([]), "")
        out = server._labels_inline(["1", "2", "3", "4"], 2)
        self.assertTrue(out.endswith("；…等 4 个"))
        self.assertEqual(out.count("（无标题）"), 2)

    def test_with_dl_state_degrade(self):
        items = [{"artwork_id": 1}, {"artwork_id": 2}, {}]

        class BadDb:
            def artwork_download_states(self, ids):
                raise RuntimeError("boom")

        out = server._with_dl_state(BadDb(), list(items))
        self.assertNotIn("dl_state", out[0])

        class OkDb:
            def artwork_download_states(self, ids):
                self.ids = ids
                return {"1": "downloaded"}

        db = OkDb()
        out = server._with_dl_state(db, [{"artwork_id": 1}, {"artwork_id": "2"}])
        self.assertEqual(db.ids, ["1", "2"])
        self.assertEqual(out[0]["dl_state"], "downloaded")
        self.assertEqual(out[1]["dl_state"], "none")

        empty = [{"artwork_id": None}]
        self.assertEqual(server._with_dl_state(OkDb(), empty), empty)

    def test_lib_items_remote_and_pages(self):
        rows = [{"artwork_id": 7, "thumb_url": "http://x/t.jpg", "source": "ext_pixiv"}]
        page_list = {"7": [{"page_num": "1", "local_path": "a.jpg",
                            "file_size_bytes": 10, "width": 2, "height": 3}]}
        out = server._lib_items(rows, missing_set={"7"}, page_list=page_list)[0]
        self.assertEqual(out["tags"], [])
        self.assertFalse(out["has_local"])
        self.assertTrue(out["file_missing"])
        self.assertEqual(out["image_urls"], ["http://x/t.jpg"])
        self.assertEqual(out["pixiv_url"], "")
        self.assertEqual(out["author_name"], "未知作者")
        self.assertEqual(out["pixiv_url"], "")
        self.assertEqual(len(out["pages"]), 1)
        self.assertEqual(out["pages"][0]["page_num"], 1)
        self.assertEqual(out["pages"][0]["origin"], "web")
        self.assertEqual(out["pages"][0]["url"], "/api/local-img?p=a.jpg")

    def test_lib_items_local_file(self):
        (self.img_root / "b.jpg").write_bytes(b"12345")
        out = server._lib_items(
            [{"artwork_id": 8, "author_id": 3}],
            local_map={"8": "b.jpg"},
            name_fallback={"3": "作者B"},
            page_info={"8": {"file_size_bytes": 5, "width": 10, "height": 20}},
        )[0]
        self.assertTrue(out["has_local"])
        self.assertFalse(out["file_missing"])
        self.assertEqual(out["author_name"], "作者B")
        self.assertEqual((out["width"], out["height"]), (10, 20))
        self.assertEqual(out["file_size"], 5)
        self.assertEqual(Path(out["local_path"]).name, "b.jpg")

    def test_lib_pages_rows(self):
        (self.img_root / "c.jpg").write_bytes(b"x")
        out = server._lib_pages([
            {"artwork_id": 9, "local_path": "c.jpg", "source": "twitter"},
            {"artwork_id": 10, "local_path": "missing.jpg"},
        ])
        self.assertTrue(out[0]["has_local"])
        self.assertFalse(out[0]["file_missing"])
        self.assertEqual(out[0]["pixiv_url"], "")
        self.assertEqual(out[0]["tags"], [])
        self.assertTrue(out[1]["file_missing"])
        self.assertIsNone(out[1]["local_path"])

    def test_abs_path_cache_keyed_by_root_and_rel(self):
        root_a = self.root / "root_a"
        root_b = self.root / "root_b"
        root_a.mkdir(parents=True, exist_ok=True)
        root_b.mkdir(parents=True, exist_ok=True)
        (root_a / "same.jpg").write_bytes(b"a")
        rel = "same.jpg"
        with mock.patch.dict(library_views._ABS_PATH_CACHE, clear=True):
            with mock.patch.object(
                    server, "_config",
                    {"paths": {"img_subdir": str(root_a)}}):
                out_a = server._lib_pages([
                    {"artwork_id": 11, "local_path": rel}])[0]
            self.assertTrue(out_a["has_local"])
            self.assertFalse(out_a["file_missing"])
            self.assertEqual(Path(out_a["local_path"]),
                             (root_a / rel).resolve())
            self.assertTrue(Path(out_a["local_path"]).exists())
            with mock.patch.object(
                    server, "_config",
                    {"paths": {"img_subdir": str(root_b)}}):
                out_b = server._lib_pages([
                    {"artwork_id": 11, "local_path": rel}])[0]
            self.assertFalse(out_b["has_local"])
            self.assertTrue(out_b["file_missing"])
            self.assertIsNone(out_b["local_path"])
            with mock.patch.object(
                    server, "_config",
                    {"paths": {"img_subdir": str(root_a)}}):
                out_items = server._lib_items(
                    [{"artwork_id": 11}], local_map={"11": rel},
                    page_info={"11": {"file_size_bytes": 1,
                                      "width": 1, "height": 1}})[0]
            self.assertTrue(out_items["has_local"])
            self.assertFalse(out_items["file_missing"])
            self.assertEqual(Path(out_items["local_path"]),
                             (root_a / rel).resolve())
            self.assertTrue(Path(out_items["local_path"]).exists())
            self.assertEqual(
                library_views._ABS_PATH_CACHE.get((Path(root_a), rel)),
                (root_a / rel).resolve())

    def test_edit_dedupe_tags_and_int(self):
        self.assertEqual(
            server._edit_dedupe_tags(["a", " a ", "", None, "b", "a"]), ["a", "b"])
        self.assertEqual(server._edit_dedupe_tags(None), [])
        self.assertEqual(server._edit_int("42"), 42)
        self.assertEqual(server._edit_int(3), 3)
        self.assertIsNone(server._edit_int(""))
        self.assertIsNone(server._edit_int(None))
        self.assertIsNone(server._edit_int("abc"))


if __name__ == "__main__":
    unittest.main()
