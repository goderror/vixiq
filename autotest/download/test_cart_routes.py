import unittest
from contextlib import nullcontext
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

from core.models import DownloadStrategy
from utils import activity_log, paths

CART_RULES = [
    ('/api/cart', 'GET', 'api_cart_list'),
    ('/api/cart/retry-failed', 'POST', 'api_cart_retry_failed'),
    ('/api/cart/<int:item_id>/retry', 'POST', 'api_cart_retry'),
    ('/api/cart', 'POST', 'api_cart_add'),
    ('/api/cart/batch-add', 'POST', 'api_cart_batch_add'),
    ('/api/cart/<int:item_id>', 'DELETE', 'api_cart_remove'),
    ('/api/cart/clear', 'POST', 'api_cart_clear'),
    ('/api/cart/download', 'POST', 'api_cart_download'),
    ('/api/cart/repair', 'POST', 'api_cart_repair'),
    ('/api/tasks/stop', 'POST', 'api_tasks_stop'),
]


class TestCartRoutes(unittest.TestCase):
    """通过完整应用验证购物车路由归属、批量入队、下载协调与停止恢复。"""

    def setUp(self):
        root = Path(self.enterContext(TemporaryDirectory()))
        self.enterContext(patch.object(paths, 'user_config_path', return_value=root / 'user.json'))
        self.enterContext(patch.object(paths, 'user_data', return_value=root))
        self.enterContext(patch.object(paths, 'data_root', return_value=root))
        self.enterContext(patch.object(activity_log, 'start'))
        self.enterContext(patch.object(activity_log, 'log'))
        from web.system import activity
        from web.download import download_tasks
        from web import server

        self.enterContext(patch.dict(activity._ACT_STATE))
        self.db = Mock()
        self.open_db = self.enterContext(patch.object(server, '_db', return_value=nullcontext(self.db)))
        self.enterContext(patch.object(server, '_reporter'))
        self.enterContext(patch.object(server, 'mark_dirty'))

        self.cancel = server._cancel_event
        self.busy = server._cart_busy
        self.assertIs(self.busy, download_tasks._cart_busy)
        for event in (self.cancel, self.busy, download_tasks._cart_rerun):
            self.addCleanup(event.set if event.is_set() else event.clear)
            event.clear()

        self.engine = self.enterContext(patch('web.download.download_tasks.run_cart'))
        self.bookmark = self.enterContext(patch('web.server._auto_bookmark_after_download'))
        self.enterContext(patch('utils.audit_log.record'))
        self.enterContext(patch('web.server._config', {}))
        # 只替换下载模块的线程入口，在请求内同步执行，以便核对结束状态。
        thread = self.enterContext(patch.object(download_tasks, 'threading')).Thread
        thread.return_value.start.side_effect = lambda: thread.call_args.kwargs['target']()

        self.app = server.create_app()
        self.app.testing = True
        self.client = self.app.test_client()

    def test_routes_registered(self):
        rules = []
        for rule in self.app.url_map.iter_rules():
            owner = self.app.view_functions[rule.endpoint].__module__
            methods = rule.methods - {'HEAD', 'OPTIONS'}
            path = rule.rule
            if (owner == 'web.download.cart' or path in ('/api/cart', '/api/tasks/stop')
                    or path.startswith('/api/cart/')):
                rules.append((path, methods, rule.endpoint, owner))
        self.assertEqual(rules, [
            (path, {method}, endpoint, 'web.download.cart') for path, method, endpoint in CART_RULES
        ])

    def test_batch_add_counts(self):
        self.db.queue_find_active.side_effect = [False, True, False]
        self.db.get_work_info.side_effect = [None, Mock(done=True)]
        self.db.queue_add.return_value = 11
        self.db.get_artwork_metadata.return_value = None
        resp = self.client.post('/api/cart/batch-add', json={'items': [
            {'artwork_id': '1'}, {'artwork_id': '2'}, {'artwork_id': '3'}, {'title': 'x'}]})
        self.assertEqual(resp.status_code, 200)
        self.db.queue_add.assert_called_once()
        self.assertEqual(self.db.queue_add.call_args.kwargs['artwork_id'], '1')
        data = resp.get_json()
        self.assertEqual((data['added'], data['in_queue'],
                          data['already_downloaded'], data['invalid'], data['skipped']),
                         (1, 1, 1, 1, 3))

    def test_retry_failed_only_starts_for_reset_items(self):
        launch = self.enterContext(patch('web.server._launch_run_cart'))
        self.db.queue_reset_failed.return_value = 0
        self.assertEqual(self.client.post('/api/cart/retry-failed').get_json()['resetted'], 0)
        launch.assert_not_called()
        self.db.queue_reset_failed.return_value = 2
        self.client.post('/api/cart/retry-failed')
        launch.assert_called_once_with()

    def test_retry_single_passes_ids(self):
        launch = self.enterContext(patch('web.server._launch_run_cart'))
        self.db.queue_list.return_value = [{'id': 7}]
        self.assertEqual(self.client.post('/api/cart/7/retry').status_code, 200)
        launch.assert_called_once_with([7])
        self.db.queue_update_status.assert_called_once_with(7, 'pending')
        launch.reset_mock()
        self.db.queue_list.return_value = []
        self.assertEqual(self.client.post('/api/cart/8/retry').status_code, 404)
        launch.assert_not_called()

    def test_download_bad_strategy_falls_back(self):
        launch = self.enterContext(patch('web.server._launch_run_cart'))
        self.assertEqual(self.client.post('/api/cart/download',
                                          json={'strategy': 'nope'}).status_code, 200)
        launch.assert_called_once_with(strategy=DownloadStrategy.ONLY_NEW)

    def test_repair_busy_no_db(self):
        self.busy.set()
        resp = self.client.post('/api/cart/repair', json={'ids': ['123']})
        self.assertEqual(resp.status_code, 409)
        self.open_db.assert_not_called()
        self.engine.assert_not_called()

    def test_stop_then_download_runs_engine(self):
        self.db.count_artworks_filtered.return_value = 1
        self.db.queue_list.return_value = [{'id': 5}]
        self.assertEqual(self.client.post('/api/tasks/stop').get_json()['status'], 'stopping')
        self.assertTrue(self.cancel.is_set())
        self.assertEqual(self.client.post('/api/cart/download').status_code, 200)
        self.assertFalse(self.cancel.is_set())
        self.engine.assert_called_once()
        self.db.queue_list.assert_called_once_with(status='pending')
        self.assertFalse(self.busy.is_set())
        self.bookmark.assert_called_once_with({5})


if __name__ == '__main__':
    unittest.main()
