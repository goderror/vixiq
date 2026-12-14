import sqlite3
import unittest

from db.wallpaper_store import WallpaperStoreMixin


class WallpaperStoreTests(unittest.TestCase):
    def setUp(self):
        self.db = WallpaperStoreMixin()
        self.db.conn = sqlite3.connect(":memory:")
        self.addCleanup(self.db.conn.close)
        self.db.conn.executescript(
            """
            CREATE TABLE wallpaper_groups(id INTEGER PRIMARY KEY, name TEXT);
            CREATE TABLE wallpaper_files(
                file_name TEXT PRIMARY KEY, favorite INTEGER DEFAULT 0,
                labels_json TEXT DEFAULT '', group_id INTEGER,
                artwork_id INTEGER, page_num INTEGER, match_kind TEXT,
                confidence REAL, file_name_extra TEXT);
            CREATE TABLE wallpaper_library_entries(
                id INTEGER PRIMARY KEY, favorite INTEGER DEFAULT 0,
                labels_json TEXT DEFAULT '', group_id INTEGER,
                owner_mode TEXT, owner_artwork_id INTEGER, owner_page_num INTEGER,
                wallpaper_name TEXT, removed_at TEXT, removed_reason TEXT DEFAULT '',
                updated_at TEXT, revision INTEGER DEFAULT 0);
            CREATE TABLE wallpaper_trash(
                id INTEGER PRIMARY KEY, original_name TEXT, original_dir TEXT,
                trash_rel TEXT, metadata_json TEXT);

            INSERT INTO wallpaper_groups(id, name) VALUES (1, 'g1');
            INSERT INTO wallpaper_files(file_name, group_id) VALUES ('a.jpg', 1);
            INSERT INTO wallpaper_files(file_name, group_id) VALUES ('b.jpg', 1);
            INSERT INTO wallpaper_library_entries(id, group_id, wallpaper_name)
                VALUES (10, 1, 'w1');
            """
        )

    def test_stale_revision_edit_rolls_back(self):
        db = self.db
        try:
            with db.conn:
                self.assertEqual(db.edit_wall_file('a.jpg', {'favorite': 1}), 1)
                self.assertEqual(
                    db.edit_wall_entry(10, 0, {'favorite': 1}), 1)
                # 模拟并发：revision 已被前面的 edit 增加，调用方用旧值再改
                self.assertEqual(
                    db.edit_wall_entry(10, 0, {'favorite': 0}), 0)
                raise ValueError('stale revision')
        except ValueError:
            pass
        row = db.conn.execute(
            'SELECT favorite, revision FROM wallpaper_library_entries WHERE id=10'
        ).fetchone()
        self.assertEqual(row, (0, 0))
        frow = db.conn.execute(
            'SELECT favorite FROM wallpaper_files WHERE file_name=?', ('a.jpg',)
        ).fetchone()
        self.assertEqual(frow, (0,))

    def test_delete_group_abort_preserves_data(self):
        db = self.db
        db.conn.execute(
            "CREATE TRIGGER t_group_del BEFORE DELETE ON wallpaper_groups "
            "BEGIN SELECT RAISE(ABORT, 'blocked'); END;"
        )
        with self.assertRaises(sqlite3.IntegrityError):
            with db.conn:
                db.delete_wall_group(1)
        self.assertEqual(
            db.conn.execute('SELECT COUNT(*) FROM wallpaper_groups').fetchone()[0], 1)
        files = db.conn.execute(
            'SELECT file_name, group_id FROM wallpaper_files ORDER BY file_name'
        ).fetchall()
        self.assertEqual(files, [('a.jpg', 1), ('b.jpg', 1)])
        entry = db.conn.execute(
            'SELECT group_id, revision FROM wallpaper_library_entries WHERE id=10'
        ).fetchone()
        self.assertEqual(entry, (1, 0))

        db.conn.execute('DROP TRIGGER t_group_del')
        with db.conn:
            db.delete_wall_group(1)
        self.assertEqual(
            db.conn.execute('SELECT COUNT(*) FROM wallpaper_groups').fetchone()[0], 0)
        self.assertEqual(
            db.conn.execute(
                'SELECT group_id FROM wallpaper_library_entries WHERE id=10'
            ).fetchone()[0], None)

    def test_trash_file_failure_keeps_old_index(self):
        db = self.db
        db.conn.execute(
            "CREATE TRIGGER t_file_del BEFORE DELETE ON wallpaper_files "
            "WHEN OLD.file_name='a.jpg' "
            "BEGIN SELECT RAISE(ABORT, 'no delete'); END;"
        )
        with self.assertRaises(sqlite3.IntegrityError):
            with db.conn:
                db.trash_wall_file(1, 'a.jpg', '/orig', 'r/a.jpg', '{}')
        self.assertEqual(
            db.conn.execute('SELECT COUNT(*) FROM wallpaper_trash').fetchone()[0], 0)
        self.assertEqual(
            db.conn.execute(
                "SELECT COUNT(*) FROM wallpaper_files WHERE file_name='a.jpg'"
            ).fetchone()[0], 1)

    def test_restore_and_whitelist(self):
        db = self.db
        with db.conn:
            db.edit_wall_entry(10, 0, {'removed_at': 'x'})
        with db.conn:
            self.assertEqual(db.remove_wall_entry(10, 0), 0)
        self.assertEqual(
            db.conn.execute('SELECT revision FROM wallpaper_library_entries '
                            'WHERE id=10').fetchone()[0], 1)
        with db.conn:
            self.assertEqual(db.restore_wall_entry(10), 1)
        row = db.conn.execute(
            'SELECT removed_at, revision FROM wallpaper_library_entries WHERE id=10'
        ).fetchone()
        self.assertIsNone(row[0])
        self.assertEqual(row[1], 2)

    def _entry_10(self):
        return self.db.conn.execute(
            'SELECT favorite, labels_json, group_id, wallpaper_name, removed_at, '
            'removed_reason, updated_at, revision '
            'FROM wallpaper_library_entries WHERE id=10').fetchone()

    def _wall_files(self):
        return self.db.conn.execute(
            'SELECT file_name, group_id FROM wallpaper_files '
            'ORDER BY file_name').fetchall()

    def test_entry_edit_unknown_column_rejected_without_partial_update(self):
        db = self.db
        before = self._entry_10()
        # 只有未知字段：必须抛 ValueError，不能当成“无可改字段”静默忽略
        with self.assertRaises(ValueError):
            with db.conn:
                db.edit_wall_entry(10, 0, {'bogus': 1})
        self.assertEqual(self._entry_10(), before)
        # 有效字段 + 未知字段：也必须整体拒绝，不能把 favorite 写进去
        with self.assertRaises(ValueError):
            with db.conn:
                db.edit_wall_entry(10, 0, {'favorite': 1, 'bogus': 1})
        self.assertEqual(self._entry_10(), before)
        # 白名单外的 updated_at / revision 同样属于不可编辑字段
        with self.assertRaises(ValueError):
            with db.conn:
                db.edit_wall_entry(10, 0, {'favorite': 1, 'updated_at': 'x'})
        self.assertEqual(self._entry_10(), before)
        with self.assertRaises(ValueError):
            with db.conn:
                db.edit_wall_entry(10, 0, {'favorite': 1, 'revision': 99})
        self.assertEqual(self._entry_10(), before)
        # 纯有效字段仍然正常写入
        with db.conn:
            self.assertEqual(db.edit_wall_entry(10, 0, {'favorite': 1}), 1)
        after = self._entry_10()
        self.assertEqual(after[0], 1)
        self.assertEqual(after[7], 1)

    def test_restore_wall_file_normal(self):
        db = self.db
        with db.conn:
            db.trash_wall_file(1, 'a.jpg', '/orig', 'r/a.jpg',
                               '{"file_name": "a.jpg", "group_id": 1}')
        self.assertEqual(
            db.conn.execute('SELECT COUNT(*) FROM wallpaper_trash').fetchone()[0], 1)
        self.assertNotIn(('a.jpg', 1), self._wall_files())
        with db.conn:
            self.assertEqual(
                db.restore_wall_file(1, {'file_name': 'a.jpg', 'group_id': 1}), 1)
        self.assertEqual(self._wall_files(), [('a.jpg', 1), ('b.jpg', 1)])
        self.assertEqual(
            db.conn.execute('SELECT COUNT(*) FROM wallpaper_trash').fetchone()[0], 0)

    def test_restore_wall_file_rejects_bad_metadata_and_keeps_trash(self):
        db = self.db
        db.conn.execute(
            "INSERT INTO wallpaper_trash(id, original_name, original_dir, "
            "trash_rel, metadata_json) VALUES (7, 'c.jpg', '/orig', 'r/c.jpg', '{}')")
        db.conn.commit()
        before_files = self._wall_files()
        before_trash = db.conn.execute(
            'SELECT id, original_name, original_dir, trash_rel, metadata_json '
            'FROM wallpaper_trash ORDER BY id').fetchall()

        bad_cases = [
            ('非 dict metadata', None),
            ('空 metadata', {}),
            ('缺 file_name', {'group_id': 1}),
            ('file_name 为空串', {'file_name': '   '}),
            ('file_name 非字符串', {'file_name': 123}),
            ('未知字段', {'file_name': 'c.jpg', 'bogus': 1}),
            ('有效名 + 未知字段', {'file_name': 'c.jpg', 'group_id': 1, 'bogus': 1}),
        ]
        for label, metadata in bad_cases:
            if label == '非 dict metadata':
                payload = ['file_name', 'c.jpg']
            else:
                payload = metadata
            with self.subTest(case=label):
                with self.assertRaises(ValueError):
                    with db.conn:
                        db.restore_wall_file(7, payload)
                self.assertEqual(
                    db.conn.execute('SELECT COUNT(*) FROM wallpaper_trash '
                                    'WHERE id=7').fetchone()[0], 1)
                self.assertEqual(self._wall_files(), before_files)

        # 校验失败后剩余回收记录与文件表都保持原样
        self.assertEqual(
            db.conn.execute('SELECT id, original_name, original_dir, trash_rel, '
                            'metadata_json FROM wallpaper_trash '
                            'ORDER BY id').fetchall(), before_trash)
        self.assertEqual(db.conn.execute(
            'SELECT COUNT(*) FROM wallpaper_files').fetchone()[0],
            len(before_files))
