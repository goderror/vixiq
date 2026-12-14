import json
import threading
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from utils import paths, activity_log


class TestReverseRoutes(unittest.TestCase):
    """在隔离环境验证反搜路由、任务状态与结果清理。"""

    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory())).resolve()
        self.inbox = self.root / 'inbox'
        self.inbox.mkdir(parents=True, exist_ok=True)
        self.enterContext(patch.object(paths, 'user_config_path', return_value=self.root / 'user.json'))
        self.enterContext(patch.object(paths, 'user_data', return_value=self.inbox))
        self.enterContext(patch.object(paths, 'data_root', return_value=self.root))
        self.enterContext(patch.object(paths, 'browser_temp_root', return_value=self.root / 'browser'))
        self.enterContext(patch.object(activity_log, 'start'))
        self.enterContext(patch.object(activity_log, 'log'))

        from web.system import activity
        from web import server
        from web.search import reverse_search, reverse_adopt
        from web.account import auth
        self.server = server
        self.search = reverse_search
        self.adopt = reverse_adopt

        self.enterContext(patch.dict(activity._ACT_STATE))
        self.enterContext(patch.dict(server._SRC_SEARCH, {'running': False}))
        self.enterContext(patch.dict(reverse_search._REVERSE_PROGRESS, {'running': False}))
        self.enterContext(patch.dict(reverse_adopt._ADOPT_TASK, {'id': 'active', 'status': 'running'}))
        self.enterContext(patch.dict(reverse_adopt._ADOPT_TASK_EVENTS, {}, clear=True))
        self.enterContext(patch.object(reverse_adopt, '_ADOPT_EXEC_LOCK', threading.Lock()))
        self.enterContext(patch.object(auth, '_manual_driver', None))
        self.enterContext(patch.object(server, '_search_client', None))
        self.enterContext(patch.object(server, '_db', side_effect=AssertionError('不应访问数据库')))

        self.app = server.create_app()
        self.app.testing = True
        self.client = self.app.test_client()

        self.enterContext(patch('threading.Thread.start', side_effect=AssertionError('不应启动线程')))

    def test_routes(self):
        S = 'web.search.reverse_search'
        A = 'web.search.reverse_adopt'
        expected = [
            ('/api/reverse/status', {'GET'}, 'api_reverse_status', S),
            ('/api/reverse/adopt/task', {'POST'}, 'api_reverse_adopt_task_start', A),
            ('/api/reverse/adopt/task', {'GET'}, 'api_reverse_adopt_task_status', A),
            ('/api/reverse/adopt', {'POST'}, 'api_reverse_adopt', A),
            ('/api/reverse/discard', {'POST'}, 'api_reverse_discard', S),
            ('/api/reverse/clear', {'POST'}, 'api_reverse_clear', S),
            ('/api/reverse/clear-result', {'POST'}, 'api_reverse_clear_result', S),
            ('/api/reverse/run', {'POST'}, 'api_reverse_run', S),
            ('/api/reverse/upload', {'POST'}, 'api_reverse_upload', S),
        ]
        actual = []
        for rule in self.app.url_map.iter_rules():
            owner = self.app.view_functions[rule.endpoint].__module__
            if rule.rule == '/api/reverse' or rule.rule.startswith('/api/reverse/') or owner in (S, A):
                actual.append((rule.rule, rule.methods - {'HEAD', 'OPTIONS'}, rule.endpoint, owner))
        self.assertEqual(actual, expected)

    def test_progress_and_temp_cleanup_guard(self):
        self.assertIs(self.server._REVERSE_PROGRESS, self.search._REVERSE_PROGRESS)
        for rp, sr in [(True, False), (False, True), (True, True), (False, False)]:
            self.search._REVERSE_PROGRESS['running'] = rp
            self.server._SRC_SEARCH['running'] = sr
            resp = self.client.get('/api/reverse/status')
            self.assertEqual(resp.status_code, 200)
            data = resp.get_json()
            self.assertEqual(data['progress']['running'], rp)
            self.assertEqual(data['src_search']['running'], sr)
            reasons = self.server._temp_active_reasons(self.root)
            self.assertEqual('browser' in reasons, rp or sr)

    def test_search_busy(self):
        self.search._REVERSE_PROGRESS.update(running=True, done=2, total=5)
        resp = self.client.post('/api/reverse/run', json={})
        self.assertEqual(resp.status_code, 409)
        self.assertEqual(self.search._REVERSE_PROGRESS['done'], 2)
        self.assertEqual(self.search._REVERSE_PROGRESS['total'], 5)

    def test_prune_missing_and_outside_results(self):
        sub = self.inbox / 'not_found'
        sub.mkdir(parents=True, exist_ok=True)
        (sub / 'b.png').write_bytes(b'b')
        outside = self.root / 'outside.png'
        outside.write_bytes(b'outside-bytes')
        payload = {
            'failed': [{'file': 'b.png'}, {'file': 'gone.png'}, {'file': '../outside.png'}],
            'success': [{'file': 'done.png'}],
        }
        result_file = self.root / 'reverse_results.json'
        result_file.write_text(json.dumps(payload), encoding='utf-8')

        resp = self.client.get('/api/reverse/status')
        self.assertEqual(resp.status_code, 200)
        expected = {'failed': [{'file': 'b.png'}], 'success': [{'file': 'done.png'}]}
        self.assertEqual(resp.get_json()['last_result'], expected)
        self.assertEqual(json.loads(result_file.read_text(encoding='utf-8')), expected)
        self.assertEqual(outside.read_bytes(), b'outside-bytes')

    def test_adopt_task_id_and_empty_input(self):
        resp = self.client.get('/api/reverse/adopt/task?id=active')
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json()['task']['id'], 'active')

        resp = self.client.get('/api/reverse/adopt/task?id=other')
        self.assertEqual(resp.status_code, 404)
        self.assertIsNone(resp.get_json()['task'])

        resp = self.client.post('/api/reverse/adopt/task', json={})
        self.assertEqual(resp.status_code, 400)

    def test_adopt_start_error_releases_lock(self):
        url = '/api/reverse/adopt/task'
        data = {'files': ['a.png']}
        self.adopt._ADOPT_TASK.update(id='', status='idle', batch_key='')
        with patch.object(paths, 'user_data', side_effect=OSError('inbox unavailable')):
            resp = self.client.post(url, json=data)
        self.assertEqual(resp.status_code, 500)
        self.assertFalse(self.adopt._ADOPT_EXEC_LOCK.locked())
        self.assertEqual(self.adopt._ADOPT_TASK['status'], 'idle')
        self.assertEqual(self.adopt._ADOPT_TASK_EVENTS, {})

        # 目录恢复后应确实尝试启动线程。模拟线程资源不足，检查错误状态与锁。
        with patch('threading.Thread.start', side_effect=RuntimeError('thread unavailable')) as start:
            resp = self.client.post(url, json=data)
        start.assert_called_once()
        self.assertEqual(resp.status_code, 200)
        tid = resp.get_json()['task']['id']
        state = self.client.get(url, query_string={'id': tid})
        self.assertEqual(state.status_code, 200)
        task = state.get_json()['task']
        self.assertEqual(task['status'], 'error')
        self.assertIn('thread unavailable', task['error'])
        self.assertFalse(self.adopt._ADOPT_EXEC_LOCK.locked())
        self.server._db.assert_not_called()

    def _run_offline(self, mode, action):
        # 只替换反搜模块对 threading 的引用，在当前线程完成整个后台流程。
        thread = self.enterContext(patch.object(self.search, 'threading')).Thread
        thread.return_value.start.side_effect = lambda: thread.call_args.kwargs['target']()
        search = self.enterContext(patch('core.reverse_search.ReverseSearch'))
        source = self.enterContext(patch('core.reverse_source.ReverseSource'))
        selected, unused = (search, source) if mode == 'saucenao' else (source, search)
        run = selected.return_value.__enter__.return_value.run
        run.side_effect = action
        (self.inbox / 'a.png').write_bytes(b'probe')
        response = self.client.post('/api/reverse/run', json={
            'mode': mode, 'archive': False, 'files': ['a.png'],
        })
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()['status'], 'started')
        run.assert_called_once()
        self.assertFalse(run.call_args.kwargs['archive'])
        self.assertEqual(run.call_args.kwargs['files'], ['a.png'])
        unused.assert_not_called()
        self.server._db.assert_not_called()
        progress = self.search._REVERSE_PROGRESS
        self.assertFalse(progress['running'])
        self.assertIsNotNone(progress['finished_at'])
        result = json.loads((self.root / 'reverse_results.json').read_text('utf-8'))
        self.assertEqual(result['mode'], mode)
        return result

    def test_run_progress_and_result(self):
        seen = []

        def simulated(**kwargs):
            kwargs['on_progress'](1, 3, 'a.png', 'searching')
            state = self.search._REVERSE_PROGRESS
            seen.append((state['running'], state['done'], state['total']))
            return {'success': [{'file': 'a.png', 'artwork_id': '990123'}],
                    'failed': [], 'skipped': [], 'conflict': [], 'in_library': []}

        result = self._run_offline('saucenao', simulated)
        self.assertEqual(seen, [(True, 1, 3)])
        self.assertFalse(self.search._REVERSE_PROGRESS['error'])
        self.assertEqual(result['success'][0]['artwork_id'], '990123')

    def test_run_error_releases_busy(self):
        result = self._run_offline('id', RuntimeError('offline failure'))
        state = self.search._REVERSE_PROGRESS
        self.assertEqual(state['phase'], 'error')
        self.assertIn('offline failure', state['error'])
        self.assertIn('offline failure', result['failed'][0]['reason'])
        self.assertEqual(result['success'], [])

    def test_run_single_flight_then_target_init_error(self):
        (self.inbox / 'a.png').write_bytes(b'probe')
        body = {'mode': 'id', 'archive': False, 'files': ['a.png']}
        thread = self.enterContext(patch.object(self.search, 'threading')).Thread
        resp = self.client.post('/api/reverse/run', json=body)
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json()['status'], 'started')
        thread.return_value.start.assert_called_once()
        self.assertTrue(self.search._REVERSE_PROGRESS['running'])

        resp = self.client.post('/api/reverse/run', json=body)
        self.assertEqual(resp.status_code, 409)
        thread.return_value.start.assert_called_once()

        target = thread.call_args.kwargs['target']
        with patch.object(paths, 'user_data', side_effect=OSError('inbox unavailable')):
            target()
        progress = self.search._REVERSE_PROGRESS
        self.assertFalse(progress['running'])
        self.assertEqual(progress['phase'], 'error')
        self.assertIn('inbox unavailable', progress['error'])
        self.server._db.assert_not_called()

    def test_run_thread_start_failure_releases_busy(self):
        (self.inbox / 'a.png').write_bytes(b'probe')
        thread = self.enterContext(patch.object(self.search, 'threading')).Thread
        thread.return_value.start.side_effect = RuntimeError('thread unavailable')
        resp = self.client.post('/api/reverse/run', json={
            'mode': 'id', 'archive': False, 'files': ['a.png'],
        })
        thread.return_value.start.assert_called_once()
        self.assertEqual(resp.status_code, 500)
        self.assertFalse(self.search._REVERSE_PROGRESS['running'])
        self.server._db.assert_not_called()


if __name__ == '__main__':
    unittest.main()
