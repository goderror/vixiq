"""壁纸相关 helper 的单元测试: 归属联表、确认目标、回收索引清理。

全部使用内存 SQLite 与临时目录, 不碰真实数据库/配置/回收站/桌面/网络。
"""

from __future__ import annotations

import sqlite3
import unittest
from pathlib import Path
from unittest import mock

from autotest.tempdir import _SmokeTempDir
from web.wallpaper import wallpaper_targets
from web.wallpaper.wallpaper_matches import artwork_meta
from web.wallpaper.wallpaper_targets import (
    _WALL_INDEX_WARNING,
    cleanup_recycled_index,
    stable_targets,
    targets,
)


def _mem_conn() -> sqlite3.Connection:
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    conn.executescript(
        """
        CREATE TABLE artworks (
            artwork_id TEXT PRIMARY KEY,
            title TEXT,
            author_id TEXT,
            is_r18 INTEGER,
            trashed_at TEXT,
            deleted_at TEXT
        );
        CREATE TABLE authors (author_id TEXT PRIMARY KEY, name TEXT);
        CREATE TABLE tags (tag_id INTEGER PRIMARY KEY, tag_name TEXT);
        CREATE TABLE artwork_tags (artwork_id TEXT, tag_id INTEGER);
        """
    )
    conn.execute("INSERT INTO authors VALUES ('au1', '作者一')")
    conn.execute("INSERT INTO authors VALUES ('au2', NULL)")
    conn.executemany(
        "INSERT INTO tags VALUES (?, ?)",
        [(1, "tagA"), (2, "tagB"), (3, "tagC")],
    )
    return conn


def _local_file_id(st) -> str:
    return f"{int(getattr(st, 'st_dev', 0) or 0)}:{int(getattr(st, 'st_ino', 0) or 0)}"


class ArtworkMetaTest(unittest.TestCase):
    """artwork_meta: 分块、去重、回收站过滤、标签只读关联。"""

    def setUp(self):
        self.conn = _mem_conn()

    def tearDown(self):
        self.conn.close()

    def _insert(self, aid, *, trashed=False, deleted=False, author="au1", title="t"):
        self.conn.execute(
            "INSERT INTO artworks VALUES (?, ?, ?, ?, ?, ?)",
            (
                aid,
                title,
                author,
                0,
                "2024-01-01" if trashed else None,
                "2024-01-02" if deleted else None,
            ),
        )

    def test_chunks_larger_than_400_all_resolved(self):
        ids = [f"a{i}" for i in range(950)]
        for aid in ids:
            self._insert(aid)
        meta = artwork_meta(self.conn, ids)
        self.assertEqual(len(meta), 950)
        self.assertEqual(set(meta), set(ids))
        # 分块后每块独立查询, 结果字段齐全
        self.assertEqual(meta["a0"]["author_name"], "作者一")
        self.assertTrue(meta["a0"]["valid"])
        self.assertTrue(meta["a0"]["not_deleted"])

    def test_duplicates_and_blank_ids_normalized(self):
        self._insert("a1")
        meta = artwork_meta(self.conn, ["a1", "a1", " a1 ", "", None, "  "])
        self.assertEqual(list(meta), ["a1"])

    def test_missing_ids_absent_and_empty_input(self):
        self.assertEqual(artwork_meta(self.conn, []), {})
        self.assertEqual(artwork_meta(self.conn, None), {})
        self._insert("a1")
        meta = artwork_meta(self.conn, ["a1", "ghost"])
        self.assertIn("a1", meta)
        self.assertNotIn("ghost", meta)

    def test_trashed_artwork_keeps_row_but_no_tags(self):
        self._insert("a1")
        self._insert("a2", trashed=True)
        self.conn.executemany(
            "INSERT INTO artwork_tags VALUES (?, ?)",
            [("a1", 2), ("a1", 1), ("a2", 3)],
        )
        meta = artwork_meta(self.conn, ["a1", "a2"])
        # 已进回收站的记录仍可取到标题, 但 valid=False 且不回退标签
        self.assertIn("a2", meta)
        self.assertFalse(meta["a2"]["valid"])
        self.assertEqual(meta["a2"]["tags"], [])
        self.assertEqual(meta["a1"]["tags"], ["tagA", "tagB"])

    def test_deleted_flag_and_missing_author_name(self):
        self._insert("a1", deleted=True, author="au2")
        meta = artwork_meta(self.conn, ["a1"])["a1"]
        self.assertTrue(meta["valid"])
        self.assertFalse(meta["not_deleted"])
        # authors.name 为 NULL 时回落到 author_id
        self.assertEqual(meta["author_name"], "au2")


class TargetHelpersTest(unittest.TestCase):
    """stable_targets / targets: 真实临时文件上的签名校验。"""

    def setUp(self):
        self._tmp_ctx = _SmokeTempDir()
        self.tmp = Path(self.enterContext(self._tmp_ctx)).resolve()
        self.wall_dir = self.tmp / "wall"
        self.wall_dir.mkdir()
        # 图库目录固定落在临时目录下, 不读真实配置
        self.img_root = self.tmp / "img"
        self.img_root.mkdir()
        self._patch = mock.patch.object(
            wallpaper_targets.paths,
            "user_data",
            lambda sub="img": self.img_root,
        )
        self._patch.start()
        self.get_config = lambda: {"paths": {"img_subdir": "img"}}

    def tearDown(self):
        self._patch.stop()

    def _make(self, name: str, data: bytes = b"x") -> Path:
        p = self.wall_dir / name
        p.write_bytes(data)
        return p

    def _kwargs(self):
        return {
            "get_config": self.get_config,
            "wallpaper_file": lambda: None,
            "candidates_dir": lambda _cur: self.wall_dir,
            "file_id": _local_file_id,
        }

    def _target_kwargs(self):
        kwargs = self._kwargs()
        kwargs.pop("file_id", None)
        return kwargs

    def _signature(self, name: str) -> dict:
        p = self.wall_dir / name
        st = p.stat()
        return {
            "name": name,
            "path": str(p.resolve()),
            "size": st.st_size,
            "mtime_ns": str(st.st_mtime_ns),
            "file_id": _local_file_id(st),
        }

    def test_stable_targets_accepts_matching_files(self):
        self._make("a.jpg")
        self._make("b.jpg", b"bbb")
        data = {
            "wall_dir": str(self.wall_dir),
            "targets": [self._signature("a.jpg"), self._signature("b.jpg")],
        }
        wall_dir, ok, refused = stable_targets(data, **self._kwargs())
        self.assertEqual(refused, [])
        self.assertEqual(wall_dir, self.wall_dir)
        self.assertEqual([n for n, _ in ok], ["a.jpg", "b.jpg"])
        for _, path in ok:
            self.assertEqual(path.parent, self.wall_dir)

    def test_stable_targets_detects_size_change(self):
        self._make("a.jpg")
        item = self._signature("a.jpg")
        (self.wall_dir / "a.jpg").write_bytes(b"changed-size")
        _, ok, refused = stable_targets(
            {"wall_dir": str(self.wall_dir), "targets": [item]}, **self._kwargs()
        )
        self.assertEqual(ok, [])
        self.assertEqual(len(refused), 1)

    def test_stable_targets_rejects_bad_or_missing_target(self):
        self._make("a.jpg")
        bad = self._signature("a.jpg")
        bad["file_id"] = "0:0"
        gone = {"name": "missing.jpg"}
        for item in (bad, gone):
            _, ok, refused = stable_targets(
                {"wall_dir": str(self.wall_dir), "targets": [item]}, **self._kwargs()
            )
            self.assertEqual(ok, [])
            self.assertEqual(len(refused), 1)
        cases = [
            ({"wall_dir": "", "targets": [self._signature("a.jpg")]}, "壁纸夹"),
            ({"wall_dir": str(self.wall_dir), "targets": []}, "5000"),
            (
                {"wall_dir": str(self.wall_dir), "targets": [{"name": "../a.jpg"}]},
                "只接受",
            ),
        ]
        for data, hint in cases:
            _, ok, refused = stable_targets(data, **self._kwargs())
            self.assertEqual(ok, [])
            self.assertTrue(refused and any(hint in r for r in refused), refused)

    def test_targets_ok_and_duplicates(self):
        self._make("a.jpg")
        got, refused = targets(
            ["a.jpg", "a.jpg", ""], self.wall_dir, **self._target_kwargs()
        )
        self.assertEqual(refused, [])
        self.assertEqual([n for n, _ in got], ["a.jpg", "a.jpg"])

    def test_targets_rejects_escape_missing_and_image_dir(self):
        self._make("a.jpg")
        (self.img_root / "g.jpg").write_bytes(b"g")
        got, refused = targets(
            ["../a.jpg", "nope.jpg", str(self.img_root / "g.jpg"), "a.jpg"],
            self.wall_dir,
            **self._target_kwargs(),
        )
        self.assertEqual([n for n, _ in got], ["a.jpg"])
        self.assertEqual(len(refused), 3)

    def test_targets_without_wall_dir_refuses(self):
        kwargs = self._target_kwargs()
        kwargs["candidates_dir"] = lambda _cur: None
        got, refused = targets(["a.jpg"], **kwargs)
        self.assertEqual(got, [])
        self.assertTrue(refused)

    def test_cleanup_recycled_index_contract(self):
        self.assertIsNone(cleanup_recycled_index([], open_db=mock.Mock()))
        self.assertIsNone(cleanup_recycled_index(["", "  "], open_db=mock.Mock()))

        deleted = []

        class _Db:
            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

            def delete_wallpaper_file_indices(self, names):
                deleted.append(list(names))

        self.assertIsNone(cleanup_recycled_index(["a.jpg"], open_db=_Db))
        self.assertEqual(deleted, [["a.jpg"]])

        def _broken_open_db():
            raise sqlite3.OperationalError("boom")

        with self.assertLogs("web.wallpaper.wallpaper_targets", level="ERROR"):
            self.assertEqual(
                cleanup_recycled_index(["a.jpg"], open_db=_broken_open_db),
                _WALL_INDEX_WARNING,
            )
        # 提示固定, 不含路径或异常细节
        self.assertNotIn("boom", _WALL_INDEX_WARNING)
        self.assertNotIn("a.jpg", _WALL_INDEX_WARNING)


if __name__ == "__main__":
    unittest.main()
