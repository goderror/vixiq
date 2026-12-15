"""web.library.maintenance.library_organize.organize_loose_images 的隔离用例 (临时目录, 不触真实库)。"""
import os
import unittest
from contextlib import nullcontext
from unittest.mock import Mock, patch
from pathlib import Path

from autotest.tempdir import _SmokeTempDir
from db.store import PixivDatabase, PSt, WSt
from web.library.maintenance import library_organize
from web.library.maintenance.library_organize import organize_loose_images


def _open_db(row):
    db = Mock()
    db.conn.execute.return_value.fetchone.return_value = row
    return lambda: nullcontext(db)


def _author_folder(_db, aid, name):
    return f"{name}_{aid}"


def _known_row():
    return {"aid": "123456", "name": "Alice"}


class OrganizeLooseImagesTest(unittest.TestCase):
    def test_nested_author_folder_preferred(self):
        with _SmokeTempDir() as tmp:
            root = Path(tmp)
            nested = root / "X图" / "Old_123456"
            nested.mkdir(parents=True)
            (root / "990001_p0.png").write_bytes(b"aaa")
            n = organize_loose_images(root, open_db=_open_db(_known_row()),
                                     author_folder_name=_author_folder)
            self.assertEqual(n, 1)
            self.assertTrue((nested / "990001_p0.png").exists())
            self.assertFalse((root / "Alice_123456").exists())

    def test_no_author_and_unsupported_untouched(self):
        with _SmokeTempDir() as tmp:
            root = Path(tmp)
            (root / "990001_p0.png").write_bytes(b"aaa")
            (root / "990001_p0.txt").write_bytes(b"aaa")
            n = organize_loose_images(root, open_db=_open_db(None),
                                     author_folder_name=_author_folder)
            self.assertEqual(n, 0)
            self.assertTrue((root / "990001_p0.png").exists())
            self.assertTrue((root / "990001_p0.txt").exists())
            self.assertEqual([p.name for p in root.iterdir()].count("Alice_123456"), 0)

    def test_same_size_diff_content_keeps_both(self):
        with _SmokeTempDir() as tmp:
            root = Path(tmp)
            tdir = root / "Alice_123456"
            tdir.mkdir()
            (tdir / "990001_p0.png").write_bytes(b"aaaa")
            (root / "990001_p0.png").write_bytes(b"bbbb")  # 同长度异内容
            n = organize_loose_images(root, open_db=_open_db(_known_row()),
                                     author_folder_name=_author_folder)
            self.assertEqual(n, 0)
            self.assertTrue((root / "990001_p0.png").exists())
            self.assertEqual((tdir / "990001_p0.png").read_bytes(), b"aaaa")

    def test_identical_content_dedups_source(self):
        with _SmokeTempDir() as tmp:
            root = Path(tmp)
            tdir = root / "Alice_123456"
            tdir.mkdir()
            (tdir / "990001_p0.png").write_bytes(b"same-bytes")
            (root / "990001_p0.png").write_bytes(b"same-bytes")
            n = organize_loose_images(root, open_db=_open_db(_known_row()),
                                     author_folder_name=_author_folder)
            # 缺少可靠的目标保护时必须保留两份。
            if os.name == "nt":
                self.assertEqual(n, 1)
                self.assertFalse((root / "990001_p0.png").exists())
            else:
                self.assertEqual(n, 0)
                self.assertEqual((root / "990001_p0.png").read_bytes(), b"same-bytes")
            self.assertEqual((tdir / "990001_p0.png").read_bytes(), b"same-bytes")

    def test_unknown_author_record_not_moved(self):
        with _SmokeTempDir() as tmp:
            root = Path(tmp)
            (root / "990001_p0.png").write_bytes(b"aaa")
            n = organize_loose_images(
                root, open_db=_open_db({"aid": "123456", "name": None}),
                author_folder_name=_author_folder)
            self.assertEqual(n, 0)
            self.assertTrue((root / "990001_p0.png").exists())

    def test_competing_target_is_not_overwritten(self):
        root = Path(self.enterContext(_SmokeTempDir()))
        src = root / "990001_p0.png"
        src.write_bytes(b"source")
        rename = library_organize.rename_no_overwrite

        def race(path, dest):
            dest.write_bytes(b"other")
            rename(path, dest)

        with patch.object(library_organize, "rename_no_overwrite", side_effect=race) as move:
            n = organize_loose_images(root, open_db=_open_db(_known_row()),
                                      author_folder_name=_author_folder)
        move.assert_called_once()
        self.assertEqual(n, 0)
        self.assertEqual(src.read_bytes(), b"source")
        self.assertEqual((root / "Alice_123456" / src.name).read_bytes(), b"other")

    def test_duplicate_cannot_be_verified(self):
        root = Path(self.enterContext(_SmokeTempDir()))
        src = root / "990001_p0.png"
        dest = root / "Alice_123456" / src.name
        dest.parent.mkdir()
        src.write_bytes(b"copy")
        dest.write_bytes(b"copy")
        with patch.object(library_organize, "content_guard",
                          return_value=nullcontext({"status": "blocked"})) as guard:
            n = organize_loose_images(root, open_db=_open_db(_known_row()),
                                      author_folder_name=_author_folder)
        guard.assert_called_once()
        self.assertEqual(n, 0)
        self.assertEqual(src.read_bytes(), b"copy")
        self.assertEqual(dest.read_bytes(), b"copy")

    def test_replacement_at_delete_is_preserved(self):
        root = Path(self.enterContext(_SmokeTempDir()))
        src = root / "990001_p0.png"
        dest = root / "Alice_123456" / src.name
        dest.parent.mkdir()
        src.write_bytes(b"same")
        dest.write_bytes(b"same")
        unlink = library_organize.unlink_if_identity

        def swap(path, expected):
            replaced = root / "replacement"
            replaced.write_bytes(b"late")
            replaced.replace(path)
            return unlink(path, expected)

        with patch.object(library_organize, "content_guard", return_value=nullcontext({"status": "ok"})), \
                patch.object(library_organize, "unlink_if_identity", side_effect=swap) as remove:
            n = organize_loose_images(root, open_db=_open_db(_known_row()),
                                      author_folder_name=_author_folder)
        remove.assert_called_once()
        self.assertEqual(n, 0)
        self.assertEqual(src.read_bytes(), b"late")
        self.assertEqual(dest.read_bytes(), b"same")

    def test_cannot_create_a_folder_outside_library(self):
        parent = Path(self.enterContext(_SmokeTempDir()))
        root = parent / "img"
        root.mkdir()
        src = root / "990001_p0.png"
        src.write_bytes(b"safe")
        n = organize_loose_images(root, open_db=_open_db(_known_row()),
                                  author_folder_name=lambda *_: "../outside")
        self.assertEqual(n, 0)
        self.assertEqual(src.read_bytes(), b"safe")
        self.assertFalse((parent / "outside").exists())

    def _row_12345(self):
        return {"aid": "12345", "name": "Bob"}

    def test_short_digit_id_reuses_old_folder(self):
        with _SmokeTempDir() as tmp:
            root = Path(tmp)
            old = root / "OldName_12345"
            old.mkdir()
            (root / "990001_p0.png").write_bytes(b"aaa")
            n = organize_loose_images(root, open_db=_open_db(self._row_12345()),
                                      author_folder_name=_author_folder)
            self.assertEqual(n, 1)
            self.assertTrue((old / "990001_p0.png").exists())
            self.assertFalse((root / "Bob_12345").exists())
            self.assertEqual(sorted(p.name for p in root.iterdir() if p.is_dir()),
                             ["OldName_12345"])

    def test_local_folder_never_chosen_for_digit_id(self):
        with _SmokeTempDir() as tmp:
            root = Path(tmp)
            local = root / "Bad_local_12345"
            local.mkdir()
            (root / "990001_p0.png").write_bytes(b"aaa")
            n = organize_loose_images(root, open_db=_open_db(self._row_12345()),
                                      author_folder_name=_author_folder)
            self.assertEqual(sorted(p.name for p in local.iterdir()), [])
            self.assertTrue((root / "Bob_12345" / "990001_p0.png").exists())
            self.assertEqual(n, 1)

    def test_walk_permission_error_keeps_sources(self):
        with _SmokeTempDir() as tmp:
            root = Path(tmp)
            src = root / "990001_p0.png"
            src.write_bytes(b"aaa")
            real_walk = os.walk

            def failing_walk(top, *args, **kwargs):
                for item in real_walk(top, *args, **kwargs):
                    yield item
                onerror = kwargs.get("onerror")
                if onerror is not None:
                    onerror(PermissionError(13, "denied", str(root)))

            with patch.object(os, "walk", side_effect=failing_walk):
                n = organize_loose_images(root, open_db=_open_db(_known_row()),
                                          author_folder_name=_author_folder)
            self.assertEqual(n, 0)
            self.assertEqual(src.read_bytes(), b"aaa")
            self.assertFalse((root / "Alice_123456").exists())

    def test_same_size_diff_at_2mb_tail_keeps_both(self):
        with _SmokeTempDir() as tmp:
            root = Path(tmp)
            tdir = root / "Alice_123456"
            tdir.mkdir()
            size = 2 * 1024 * 1024
            target = bytearray(size)
            source = bytearray(size)
            source[-1] = 1  # 只差最后一个字节, 仍在第二个 1MB 块
            (tdir / "990001_p0.png").write_bytes(bytes(target))
            (root / "990001_p0.png").write_bytes(bytes(source))
            n = organize_loose_images(root, open_db=_open_db(_known_row()),
                                      author_folder_name=_author_folder)
            self.assertEqual(n, 0)
            self.assertTrue((root / "990001_p0.png").exists())
            self.assertEqual((tdir / "990001_p0.png").read_bytes(), bytes(target))
            self.assertEqual((root / "990001_p0.png").read_bytes(), bytes(source))


class AdoptAuthorForFolderTest(unittest.TestCase):
    def setUp(self):
        tmp = Path(self.enterContext(_SmokeTempDir()))
        self.db = self.enterContext(PixivDatabase(str(tmp / "pixiv.db")))
        self.db.upsert_author("123456", "Alice")

    def add_page(self, wid, rel, author=None):
        self.db.change_work_status(wid, WSt.DONE, title=wid, total_pages=1, author_id=author)
        self.db.mark_page_status(wid, 0, PSt.DONE, local_path=rel)

    def authors(self):
        return dict(self.db.conn.execute("SELECT artwork_id, author_id FROM artworks"))

    def test_literal_match_only(self):
        self.add_page("990001", "Alice_123456/x.png")
        self.add_page("990002", "AliceX123456/y.png")
        self.add_page("990003", "Alice_123456/child/z.png")
        self.add_page("990004", "Alice_1234567/q.png")
        self.add_page("990005", "Alice_123456/old.png", "654321")
        self.db.adopt_author_for_folder("123456", "Alice_123456")
        self.assertEqual(self.authors(), {
            "990001": "123456", "990002": None, "990003": "123456",
            "990004": None, "990005": "654321",
        })

    def test_wildcard_chars_not_interpreted(self):
        self.add_page("990001", "group/A!%_123456/a.png")
        self.add_page("990002", "group/A!other_123456/b.png")
        self.add_page("990003", "group/A!%X123456/c.png")
        self.db.adopt_author_for_folder("123456", "group/A!%_123456")
        self.assertEqual(self.authors(), {
            "990001": "123456", "990002": None, "990003": None,
        })

    def test_library_root_is_not_an_author_folder(self):
        root = Path(self.enterContext(_SmokeTempDir())) / "Gallery_98765"
        child = root / "分类" / "Bob_24680"
        child.mkdir(parents=True)
        (root / "a.png").write_bytes(b"a")
        (child / "b.png").write_bytes(b"b")
        self.add_page("999210", "a.png")
        self.add_page("999211", "分类/Bob_24680/b.png")
        n = library_organize.adopt_authors_from_folders(self.db, root)
        self.assertEqual(n, 1)
        result = self.authors()
        self.assertIsNone(result["999210"])
        self.assertEqual(result["999211"], "24680")
        row = self.db.conn.execute(
            "SELECT 1 FROM authors WHERE author_id = ?", ("98765",)).fetchone()
        self.assertIsNone(row)
        self.assertEqual(library_organize.adopt_authors_from_folders(self.db, root), 0)

    def test_local_numeric_suffix_is_not_a_pixiv_author(self):
        root = Path(self.enterContext(_SmokeTempDir()))
        alice_dir = root / "Alice_local_12345"
        bob_dir = root / "Bob_24680"
        alice_dir.mkdir()
        bob_dir.mkdir()
        (alice_dir / "a.png").write_bytes(b"a")
        (bob_dir / "a.png").write_bytes(b"b")
        self.add_page("999200", "Alice_local_12345/a.png")
        self.add_page("999201", "Bob_24680/a.png")
        n = library_organize.adopt_authors_from_folders(self.db, root)
        self.assertEqual(n, 1)
        result = self.authors()
        self.assertIsNone(result["999200"])
        self.assertEqual(result["999201"], "24680")
        row = self.db.conn.execute(
            "SELECT 1 FROM authors WHERE author_id = ?", ("12345",)).fetchone()
        self.assertIsNone(row)
