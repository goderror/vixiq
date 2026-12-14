"""验证备份任务表按应用实例隔离，并覆盖两类删除接口，全程只用临时目录。"""
from pathlib import Path
import threading
import unittest

from web.library.backup.library_backup_jobs import build_jobs
from web import server as ws
from autotest.wallpaper.test_wallpaper_duplicates import WallpaperFixture

TIMEOUT = 5.0
OWN = b'own-synthetic-fixture'


class BackupJobsIsolationTests(unittest.TestCase):
    def test_two_instances_are_isolated(self):
        first = build_jobs(mark_dirty=lambda *a, **kw: None)
        second = build_jobs(mark_dirty=lambda *a, **kw: None)

        started = threading.Event()
        release = threading.Event()
        seen = {}

        def work(jid):
            seen['worker'] = threading.current_thread()
            seen['worker_jid'] = jid
            started.set()
            if not release.wait(TIMEOUT):
                raise RuntimeError('未按时收到释放信号')
            return {'jid': jid, 'value': 7}

        jid = first.start('backup', ['copy'], work)
        try:
            self.assertTrue(started.wait(TIMEOUT), '工作线程未启动')
            self.assertIs(seen.get('worker_jid'), jid)
            self.assertIsNotNone(first.get(jid))
            self.assertIsNone(second.get(jid), '运行中泄漏了对方任务')

            # 读取快照后改写，不得污染内部状态
            snapshot = first.get(jid)
            if isinstance(snapshot, dict):
                snapshot['state'] = 'tampered'
                snapshot['result'] = 'tampered'
            self.assertNotEqual(first.get(jid).get('state'), 'tampered')
        finally:
            release.set()
            worker = seen.get('worker')
            if worker is not None:
                worker.join(TIMEOUT)
        self.assertIsNotNone(worker)
        self.assertFalse(worker.is_alive(), '工作线程未能有界退出')

        snapshot = first.get(jid)
        self.assertIsNotNone(snapshot)
        self.assertEqual(snapshot['state'], 'ok')
        self.assertEqual(snapshot['result'], {'jid': jid, 'value': 7})
        self.assertIsNone(second.get(jid), '完成后泄漏了对方任务')


class BackupDeletionTests(WallpaperFixture):
    """删除接口回归：只用临时目录内的自建合成文件，不触碰真实备份。"""

    def _delete_dirs(self):
        # 先确认三条路径都落在 self.root 上，再往其中放数据。
        self.assertEqual(Path(ws.paths.data_root()).resolve(), self.root)
        self.assertEqual(ws._config['paths']['img_subdir'], 'img')
        img = self.root / 'img'
        self.assertEqual(self.img.resolve(), img.resolve())
        with ws._db() as db:
            backup = Path(db.backup_dir).resolve()
        self.assertEqual(backup.parent, self.root)
        return img, backup

    def _own_file(self, path):
        path.parent.mkdir(exist_ok=True)
        with path.open('xb') as stream:
            stream.write(OWN)
        return path

    def _verify_delete(self, endpoint, field, folder, valid, invalid):
        """错误名与越界名被拒；合法请求只删指定文件，重复请求被拒。"""
        inside = self._own_file(folder / valid)
        sibling = self._own_file(folder / invalid)
        outside = self._own_file(self.root / valid)

        def call(value):
            return self.client.post('/api/library/' + endpoint,
                                    json={field: value}).status_code

        self.assertIn(call(invalid), (400, 404))
        self.assertIn(call('../' + valid), (400, 404))
        self.assertTrue(inside.is_file())
        self.assertEqual(call(valid), 200)
        self.assertFalse(inside.exists())
        self.assertIn(call(valid), (400, 404))
        for kept in (sibling, outside):
            self.assertEqual(kept.read_bytes(), OWN)

    def test_image_backup_delete(self):
        img, _backup = self._delete_dirs()
        self._verify_delete('backup/delete', 'rel', img,
                            'demo.png.bak-20260101-150000', 'demo.png')

    def test_database_backup_delete(self):
        _img, backup = self._delete_dirs()
        self._verify_delete('db-backup/delete', 'name', backup,
                            'pixiv_backup_demo.zip', 'notes.zip')


if __name__ == '__main__':
    unittest.main()
