import contextlib
import logging
import sqlite3
import types
import unittest
from unittest import mock

from db.store import PixivDatabase
from web import server


def make_db():
    conn = sqlite3.connect(':memory:')
    conn.execute('CREATE TABLE wallpaper_files(file_name TEXT PRIMARY KEY)')
    conn.executemany(
        'INSERT INTO wallpaper_files(file_name) VALUES (?)',
        [('a',), ('b',), ('keep',)],
    )
    conn.commit()
    db = types.SimpleNamespace(conn=conn)
    db.delete_wallpaper_file_indices = types.MethodType(
        PixivDatabase.delete_wallpaper_file_indices, db
    )
    return conn, db


def db_factory(db):
    """_db() 是 callable, 返回的 PixivDatabase 支持 with → 这里给 callable + 单层上下文。

    不能用 nullcontext(db) 直接当替换值: mock.patch.object 会把它当函数调用,
    报 TypeError: 'nullcontext' object is not callable。
    """
    return mock.Mock(return_value=contextlib.nullcontext(db))


def remaining(conn):
    return sorted(r[0] for r in conn.execute('SELECT file_name FROM wallpaper_files'))


class RecycleIndexTest(unittest.TestCase):
    def test_deletes_only_listed(self):
        conn, db = make_db()
        with mock.patch.object(server, '_db', db_factory(db)) as patched:
            result = server._wall_cleanup_recycled_index(['a', 'b'])
        self.assertIsNone(result)
        patched.assert_called_once_with()
        self.assertEqual(remaining(conn), ['keep'])
        conn.close()

    def test_empty_list_skips_db(self):
        sentinel = mock.Mock(side_effect=AssertionError('db accessed'))
        with mock.patch.object(server, '_db', sentinel):
            result = server._wall_cleanup_recycled_index([])
        self.assertIsNone(result)
        sentinel.assert_not_called()

    def test_trigger_rollback_returns_warning(self):
        conn, db = make_db()
        conn.execute(
            "CREATE TRIGGER block_b BEFORE DELETE ON wallpaper_files "
            "WHEN OLD.file_name='b' "
            "BEGIN SELECT RAISE(ABORT,'simulated secret'); END"
        )
        conn.commit()
        with mock.patch.object(server, '_db', db_factory(db)):
            with self.assertLogs('web.wallpaper.wallpaper_targets', level='ERROR') as cm:
                result = server._wall_cleanup_recycled_index(['a', 'b'])
        # 日志必须证明: 真的是触发器抛出的 IntegrityError, 不是别的异常被吞掉
        self.assertEqual(len(cm.records), 1)
        self.assertEqual(cm.records[0].levelno, logging.ERROR)
        exc = cm.records[0].exc_info[1]
        self.assertIsInstance(exc, sqlite3.IntegrityError)
        self.assertIn('simulated secret', str(exc))
        self.assertIsInstance(result, str)
        self.assertIn('索引', result)
        self.assertIn('重新扫描', result)
        self.assertNotIn('simulated secret', result)
        self.assertNotIn('ABORT', result)
        # 事务已整体回滚: 'a' 的删除也被撤销, 不是部分生效
        self.assertEqual(remaining(conn), ['a', 'b', 'keep'])
        self.assertFalse(conn.in_transaction)
        conn.close()

    def test_missing_is_success(self):
        conn, db = make_db()
        with mock.patch.object(server, '_db', db_factory(db)):
            result = server._wall_cleanup_recycled_index(['missing', 'keep'])
        self.assertIsNone(result)
        self.assertEqual(remaining(conn), ['a', 'b'])
        conn.close()


if __name__ == '__main__':
    unittest.main()
