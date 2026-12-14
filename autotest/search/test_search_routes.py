import unittest
from contextlib import nullcontext
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import ANY, Mock, patch

from core.models import ArtworkInfo
from utils import activity_log, paths
from web.search import online_search


class TestSearchRoutes(unittest.TestCase):
    """通过完整应用验证网络搜索的路由归属和离线响应。"""

    def setUp(self):
        # server 在首次导入时加载配置，先隔离目录。
        root = Path(self.enterContext(TemporaryDirectory()))
        self.enterContext(patch.object(paths, 'user_config_path', return_value=root / 'user.json'))
        self.enterContext(patch.object(paths, 'user_data', return_value=root))
        self.enterContext(patch.object(paths, 'data_root', return_value=root))
        self.enterContext(patch.object(activity_log, 'start'))
        self.enterContext(patch.object(activity_log, 'log'))
        from web.system import activity
        from web import server

        self.enterContext(patch.dict(activity._ACT_STATE))
        self.db = Mock()
        self.db.get_first_local_paths.return_value = {}
        self.db.artwork_download_states.return_value = {'123': 'downloaded'}
        self.db.get_artwork_metadata.return_value = {}
        self.enterContext(patch.object(server, '_db', return_value=nullcontext(self.db)))

        self.sc = Mock()
        self.enterContext(patch.object(server, '_get_search_client', return_value=self.sc))
        self.reset_client = self.enterContext(patch.object(server, '_reset_search_client'))
        self.enterContext(patch.object(server, '_pixiv_http_session_module', return_value=None))
        self.enterContext(patch.object(server, '_pixiv_http_session', return_value=None))
        self.enterContext(patch.dict(online_search._feed_cache, clear=True))
        self.enterContext(patch.dict(online_search._ai_fill_cache, clear=True))

        self.app = server.create_app()
        self.app.testing = True
        self.client = self.app.test_client()

    def test_routes_registered(self):
        rules = []
        for rule in self.app.url_map.iter_rules():
            owner = self.app.view_functions[rule.endpoint].__module__
            path = rule.rule
            if (owner == 'web.search.online_search' or path == '/api/search'
                    or path.startswith('/api/search/')
                    or (path.startswith('/api/artwork/') and path.endswith('/pages'))):
                rules.append((path, rule.methods - {'HEAD', 'OPTIONS'}, rule.endpoint, owner))
        self.assertEqual(rules, [
            ('/api/search', {'GET'}, 'api_search', 'web.search.online_search'),
            ('/api/artwork/<artwork_id>/pages', {'GET'}, 'api_artwork_pages', 'web.search.online_search'),
            ('/api/search/feed', {'GET'}, 'api_search_feed', 'web.search.online_search'),
        ])

    def test_search_keyword_and_scope(self):
        self.sc.execute.return_value = {
            'type': 'keyword', 'keyword': 'cat', 'related_authors': [],
            'works': [ArtworkInfo('123', '456', 'cat', ai_type=1)],
        }
        resp = self.client.get('/api/search?q=cat')
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertEqual(data['status'], 'ok')
        self.assertEqual(data['works'][0]['dl_state'], 'downloaded')
        self.sc.execute.assert_called_once()

        self.sc.execute_scoped.return_value = {
            'type': 'keyword_authors', 'keyword': 'cat', 'authors': [],
        }
        resp = self.client.get('/api/search?q=cat&scope=author&offset=8')
        self.assertEqual(resp.status_code, 200)
        self.sc.execute_scoped.assert_called_once_with(ANY, 'author', offset=8)
        self.assertEqual(resp.get_json().get('works_offset'), 8)
        self.assertEqual(resp.get_json().get('type'), 'keyword_authors')

    def test_search_blank_and_error(self):
        resp = self.client.get('/api/search?q=  ')
        self.assertEqual(resp.status_code, 400)
        self.sc.execute.assert_not_called()

        self.sc.execute.side_effect = RuntimeError('boom')
        resp = self.client.get('/api/search?q=cat')
        self.assertEqual(resp.status_code, 500)
        self.assertEqual(resp.get_json()['status'], 'error')
        self.reset_client.assert_called_once()

    def test_artwork_pages_need_login(self):
        resp = self.client.get('/api/artwork/123/pages')
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json()['status'], 'need_login')

    def test_feed_cache(self):
        self.sc.search_ranking.side_effect = [
            [ArtworkInfo('123', '456', 'cat', ai_type=1)],
            [ArtworkInfo('124', '456', 'frog', ai_type=1)],
        ]
        self.sc.search_discovery.return_value = [ArtworkInfo('789', '456', 'dog', ai_type=1)]

        def fetch(kind):
            resp = self.client.get(f'/api/search/feed?kind={kind}&hide_ai=0')
            self.assertEqual(resp.status_code, 200)
            data = resp.get_json()
            self.assertNotIn('warn', data)
            return [w['artwork_id'] for w in data['works']]

        self.assertEqual(fetch('ranking'), ['123'])
        self.assertEqual(fetch('discovery'), ['789'])
        self.assertEqual(fetch('ranking'), ['123'])
        self.sc.search_ranking.assert_called_once()
        self.sc.search_discovery.assert_called_once()

        online_search._feed_cache['ranking'] = (0, online_search._feed_cache['ranking'][1])
        self.assertEqual(fetch('ranking'), ['124'])
        self.assertEqual(self.sc.search_ranking.call_count, 2)

    def test_feed_ai_fill_uses_feed_session(self):
        # 创建应用后只替换推荐会话，作品详情仍保持未登录。
        sentinel = object()
        self.enterContext(patch('web.server._pixiv_http_session', return_value=sentinel))
        self.sc.search_ranking.return_value = [ArtworkInfo('123', '456', 'cat', ai_type=0)]
        fetch = Mock(return_value=ArtworkInfo('123', '456', 'cat', ai_type=2))
        url = '/api/search/feed?kind=ranking&hide_ai=1'
        with patch('core.search_client.http_fetch_illust', fetch):
            first = self.client.get(url).get_json()
            second = self.client.get(url).get_json()

        fetch.assert_called_once()
        self.assertIs(fetch.call_args.args[0], sentinel)
        self.assertEqual(fetch.call_args.args[1], '123')
        self.assertEqual(first['ai_filled'], 1)
        self.assertEqual(first['works'][0]['ai_type'], 2)
        self.assertEqual(second['ai_filled'], 0)
        self.assertEqual(second['works'][0]['ai_type'], 2)
        self.sc.search_ranking.assert_called_once()


if __name__ == '__main__':
    unittest.main()
