"""隔离验证图库下载状态查询和相似检索临时文件的生命周期。"""
import tempfile
import threading
import unittest
from contextlib import nullcontext
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from flask import Flask
from werkzeug.datastructures import FileStorage

from autotest.wallpaper.test_wallpaper_duplicates import WallpaperFixture
from web.library import library_catalog, library_similar
from web import server as ws


class LibraryLookupTest(unittest.TestCase):
    def setUp(self):
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        self.root = Path(td.name)
        path_patch = mock.patch.object(library_similar.paths, 'user_data', return_value=self.root)
        path_patch.start()
        self.addCleanup(path_patch.stop)
        self.db = mock.Mock()
        services = SimpleNamespace(db=lambda: nullcontext(self.db),
                                   config=lambda: {"paths": {"img_subdir": "img"}})
        app = Flask(__name__)
        library_catalog.register_download_status(app, services)
        library_similar.register(app, services)
        self.client = app.test_client()

    def _leftovers(self):
        return sorted(p.name for p in self.root.rglob("sim_query_*"))

    def test_download_status(self):
        self.db.artwork_download_states.return_value = ['10', '20']
        self.db.author_queue_state.return_value = ['30', '40']
        r = self.client.get('/api/library/download-status?ids=10,,20&author_ids=30,40')
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.get_json(), {'works': ['10', '20'], 'authors': ['30', '40']})
        self.db.artwork_download_states.assert_called_once_with(['10', '20'])
        self.db.author_queue_state.assert_called_once_with(['30', '40'])

        self.db.reset_mock()
        self.db.artwork_download_states.return_value = []
        self.db.author_queue_state.return_value = []
        r = self.client.get('/api/library/download-status')
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.get_json(), {'works': [], 'authors': []})
        self.db.artwork_download_states.assert_called_once_with([])
        self.db.author_queue_state.assert_called_once_with([])

    def _post_failing(self, url):
        keep = self.root / "keep.txt"
        keep.write_bytes(b"old")
        written = []

        def fake_save(upload, dst):
            dst.write(b"tiny")
            written.append(dst)
            raise OSError('simulated')

        with mock.patch.object(FileStorage, 'save',
                               autospec=True, side_effect=fake_save):
            r = self.client.post(url, data={'image': (BytesIO(b"\x89PNG"), "a.png")},
                                 content_type='multipart/form-data')
        self.assertEqual(r.status_code, 500)
        body = r.get_json()
        self.assertIsInstance(body, dict)
        self.assertEqual(body.get('status'), 'error')
        self.assertIn('simulated', body['message'])
        self.assertEqual(len(written), 1)
        self.assertTrue(written[0].closed)
        self.assertEqual(self._leftovers(), [])
        self.assertEqual(keep.read_bytes(), b"old")

    def test_similar_entry_cleans_up(self):
        self._post_failing('/api/library/similar')

    def test_similar_task_entry_cleans_up(self):
        self._post_failing('/api/library/similar/task')

    def test_save_query_image_unique_names(self):
        uploads = [FileStorage(stream=BytesIO(b), filename="query.png") for b in (b"one", b"two")]
        with mock.patch.object(library_similar.time, 'time', return_value=1700000000):
            p1, p2 = [Path(library_similar._save_query_image(upload)) for upload in uploads]
        self.assertNotEqual(p1, p2)
        for p in (p1, p2):
            self.assertTrue(p.resolve().is_relative_to(self.root.resolve()))
        self.assertEqual(p1.read_bytes(), b"one")
        self.assertEqual(p2.read_bytes(), b"two")

    def _saved_suffix(self, filename):
        upload = FileStorage(
            stream=BytesIO(b"img"), filename=filename)
        path = Path(library_similar._save_query_image(upload))
        self.assertTrue(path.resolve().is_relative_to(self.root.resolve()))
        self.assertEqual(path.read_bytes(), b"img")
        return path.suffix

    def test_save_query_image_keeps_lowercased_suffix(self):
        self.assertEqual(self._saved_suffix("photo.JpG"), ".jpg")
        self.assertEqual(self._saved_suffix("photo.jpeg2000"), ".jpeg2000")

    def test_save_query_image_falls_back_to_png(self):
        self.assertEqual(self._saved_suffix("photo.123456789"), ".png")
        self.assertEqual(self._saved_suffix("photo.jp-g"), ".png")
        self.assertEqual(self._saved_suffix("photo."), ".png")
        self.assertEqual(self._saved_suffix(""), ".png")


class SharedIndexTest(WallpaperFixture):
    """图库相似检索与壁纸溯源共用同一个索引单例的回归。"""

    def test_shared_searcher_across_endpoints(self):
        """首次建库后三个入口复用同一实例, 临时查询图清理干净, 后台任务正常收尾。"""
        calls, threads, done = [], [], threading.Event()

        class Search:
            db_names = ['library-demo.png']

            def search(self, query, top_k, **kwargs):
                calls.append((Path(query), top_k, Path(query).read_bytes()))
                if kwargs.get('strict_query'):
                    threads.append(threading.current_thread())
                    done.set()
                return []

            def refresh(self, **kwargs):
                pass

        img = self.img / 'library-demo.png'
        img.write_bytes(b'wallpaper')
        with mock.patch.object(library_similar, '_ls_searcher', None), \
                mock.patch.dict(library_similar._SIM_TASK), \
                mock.patch('core.local_search.ImageSearcher', return_value=Search()) as construct:
            ws._wall_orb_candidates(img, self.img)
            self.assertIs(library_similar._ls_searcher, construct.return_value)

            def send(endpoint, payload):
                return self.client.post('/api/library/similar' + endpoint,
                                        data={'image': (BytesIO(payload), 'same.jpg')})

            sync = send('', b'sync')
            self.assertEqual(sync.status_code, 200, sync.get_json())
            task = send('/task', b'async')
            self.assertEqual(task.status_code, 200, task.get_json())
            tid = task.get_json()['task']['id']
            self.assertTrue(done.wait(5), '后台检索未进入 strict_query 阶段')
            threads[0].join(5)
            self.assertFalse(threads[0].is_alive(), '后台检索线程未结束')
            result = self.client.get('/api/library/similar/task', query_string={'id': tid})
            self.assertEqual(result.status_code, 200)
            body = result.get_json()['task']
            self.assertFalse(body['error'])
            self.assertEqual(body['status'], 'done')
            self.assertEqual(body['result']['build']['index_size'], 1)
            for args in ({}, {'id': 'wrong'}):
                idle = self.client.get('/api/library/similar/task', query_string=args)
                self.assertEqual(idle.status_code, 404)
                self.assertIsNone(idle.get_json()['task'])
            self.assertEqual([(k, b) for _, k, b in calls],
                             [(5, b'wallpaper'), (12, b'sync'), (12, b'async')])
            self.assertTrue(img.is_file())
            self.assertTrue(all(not p.exists() for p, _, _ in calls[1:]))
            construct.assert_called_once()
            self.assertIs(library_similar._ls_searcher, construct.return_value)


if __name__ == '__main__':
    unittest.main()
