"""web.library 子包（含嵌套）模块路由基线校验（只建 app，不起服务、不碰真实配置/图库）。"""
import tempfile
import unittest
from collections import Counter
from pathlib import Path
from unittest import mock

from web import server as ws
from utils import paths

PREFIX = "/api/library/"

EXPECTED = {
    'catalog': ['GET stats', 'GET breakdown', 'GET recent', 'GET search', 'GET missing',
                'GET items', 'POST sync', 'GET health', 'GET facets',
                'GET download-status'],
    'conversion': ['POST open-folder', 'GET page-conversion', 'POST convert-to-jpg/preview',
                   'POST convert-to-jpg', 'POST convert-to-jpg/retry-recycle'],
    'normalize': ['POST normalize-pending/preview', 'POST normalize-pending/preview/job',
                  'GET normalize-pending/preview/job/<job_id>', 'POST normalize-pending/apply',
                  'POST normalize-pending/apply/job',
                  'GET normalize-pending/apply/job/<job_id>'],
    'trash': ['GET missing-items', 'POST clean-missing/task', 'GET clean-missing/task',
              'POST clean-missing', 'POST deleted-flag', 'POST delete', 'POST delete-pages',
              'GET trash/count', 'GET trash/list', 'POST trash/preview', 'POST trash/restore',
              'GET trash/restore/task', 'POST trash/restore/task', 'POST trash/purge'],
    'edit': ['POST merge-pages', 'POST split-pages', 'POST reorder-pages', 'POST set-author',
             'POST pixiv-author', 'POST tags', 'POST update', 'POST batch-update',
             'POST complement'],
    'tidy': ['POST dedup', 'POST tidy/preview', 'POST tidy/apply',
             'POST tidy/apply/job', 'GET tidy/apply/job/<job_id>', 'POST tidy/adopt-claim'],
    'backup_versions': ['GET backups', 'GET backup-img', 'POST backup/restore',
                        'POST backup/delete'],
    'backups': ['POST db-backup/job', 'GET db-backup/job/<jid>', 'GET db-backups',
                'POST db-backup/compare', 'POST db-backup/restore',
                'POST db-backup/save-as', 'POST db-backup/delete', 'POST backup'],
    'imports': ['POST import', 'POST pick-folder', 'POST pick-files', 'POST import-from-path',
                'POST import-from-path/job', 'GET import-from-path/job/<job_id>'],
    'authors': ['GET authors', 'POST author-edit', 'POST author-bind-pixiv',
                'GET author-duplicates', 'POST author-merge'],
    'author_refresh': ['GET author-status-targets', 'POST author-status-refresh',
                       'POST author-refresh', 'POST refresh-scope',
                       'POST author-reconcile', 'POST claim-image'],
    'author_actions': ['GET author-follow-targets', 'POST author-delete',
                       'POST author-add'],
    'sources': ['GET source-detect', 'POST source-set'],
    'claims': ['POST claim-pixiv', 'POST claim-scan', 'GET claim-batch/status',
               'POST claim-batch'],
    'source_search': ['POST source-search', 'POST batch-source-search'],
    'similar': ['POST similar', 'GET similar/task', 'POST similar/task'],
}

# 每个 EXPECTED key 到完整业务模块路径的真实映射（静态，不按前缀推断）。
MODULE_PATHS = {
    'catalog': 'web.library.library_catalog',
    'conversion': 'web.library.imports.library_conversion',
    'normalize': 'web.library.imports.library_normalize',
    'trash': 'web.library.trash.library_trash',
    'edit': 'web.library.library_edit',
    'tidy': 'web.library.maintenance.library_tidy',
    'backup_versions': 'web.library.backup.library_backup_versions',
    'backups': 'web.library.backup.library_backups',
    'imports': 'web.library.imports.library_imports',
    'authors': 'web.library.authors.library_authors',
    'author_refresh': 'web.library.authors.library_author_refresh',
    'author_actions': 'web.library.authors.library_author_actions',
    'sources': 'web.library.sources.library_sources',
    'claims': 'web.library.sources.library_claims',
    'source_search': 'web.library.sources.library_source_search',
    'similar': 'web.library.library_similar',
}
PATH_TO_KEY = {path: key for key, path in MODULE_PATHS.items()}
assert set(MODULE_PATHS) == set(EXPECTED), 'MODULE_PATHS 必须与 EXPECTED 键一一对应'

# 关注类接口不使用 /api/library/ 前缀，逐条写绝对路径。
ABS_EXPECTED = {
    'author_actions': ['GET /api/authors/follow-state',
                       'GET /api/pixiv/follow-status',
                       'POST /api/pixiv/follow'],
}

MODULES = sorted(MODULE_PATHS.values())

CHECK_MODULE = 'web.library.maintenance.library_check'
TASKS_PREFIX = '/api/tasks/'
CHECK_ENDPOINTS = {
    'check': ['api_library_check', 'api_library_check_status', 'api_library_check_items',
              'api_library_check_report', 'api_library_check_report_dismiss',
              'api_library_check_ignore', 'api_library_check_ignored',
              'api_library_self_check', 'api_library_self_check_status',
              'api_library_self_check_last', 'api_library_self_check_dismiss'],
    'tasks': ['api_tasks_interrupted', 'api_tasks_resume', 'api_tasks_ack'],
}

CHECK_EXPECTED = {
    'check': ['POST check', 'GET check-status', 'GET check-items', 'GET check-report',
              'POST check-report/dismiss', 'POST check-ignore', 'GET check-ignored',
              'POST self-check', 'GET self-check-status', 'GET self-check-last',
              'POST self-check-dismiss'],
    'tasks': ['GET interrupted', 'POST resume', 'POST ack'],
}


def _expected_list():
    pairs = []
    for key, module in MODULE_PATHS.items():
        for spec in EXPECTED[key]:
            method, path = spec.split(' ', 1)
            pairs.append((method, PREFIX + path, module))
    for key, specs in ABS_EXPECTED.items():
        for spec in specs:
            method, path = spec.split(' ', 1)
            pairs.append((method, path, MODULE_PATHS[key]))
    for group, prefix in (('check', PREFIX), ('tasks', TASKS_PREFIX)):
        for spec in CHECK_EXPECTED[group]:
            method, path = spec.split(' ', 1)
            pairs.append((method, prefix + path, CHECK_MODULE))
    return pairs


class LibraryRoutesTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._td = tempfile.TemporaryDirectory()
        root = Path(cls._td.name)
        cls._patches = [
            mock.patch.object(paths, 'user_data', lambda *a, **k: root),
            mock.patch.object(paths, 'data_root', lambda *a, **k: root),
        ]
        for p in cls._patches:
            p.start()
        cls.app = ws.create_app()

    @classmethod
    def tearDownClass(cls):
        for p in reversed(cls._patches):
            p.stop()
        cls._td.cleanup()

    def _actual(self):
        out = []
        for rule in self.app.url_map.iter_rules():
            module = self.app.view_functions[rule.endpoint].__module__
            # /api/library/ 路由已全部拆分并登记，非登记模块注册的该前缀路由也不跳过
            if module not in MODULES and module != CHECK_MODULE and not rule.rule.startswith(PREFIX):
                continue
            for method in sorted(rule.methods - {'HEAD', 'OPTIONS'}):
                out.append((method, rule.rule, module, rule.endpoint))
        return out

    def test_expected_matches_actual_without_gaps_or_dupes(self):
        actual = self._actual()
        actual_pairs = Counter((m, p, mod) for m, p, mod, _ in actual)
        expected_pairs = Counter(_expected_list())
        self.assertEqual([], list((expected_pairs - actual_pairs).elements()),
                         "缺失路由")
        self.assertEqual([], list((actual_pairs - expected_pairs).elements()),
                         "多余路由")
        self.assertEqual([], [k for k, v in actual_pairs.items() if v > 1], "重复注册")

    def test_each_route_registered_once_in_app(self):
        all_pairs = Counter()
        for rule in self.app.url_map.iter_rules():
            for method in rule.methods - {'HEAD', 'OPTIONS'}:
                all_pairs[(method, rule.rule)] += 1
        for method, path, _mod in _expected_list():
            self.assertEqual(1, all_pairs[(method, path)], f"{method} {path} 注册次数")
        abs_paths = {p for _m, p, _mod in _expected_list() if not p.startswith(PREFIX)}
        dupes = sorted(k for k, v in all_pairs.items()
                       if v > 1 and (k[1].startswith(PREFIX) or k[1] in abs_paths))
        self.assertEqual([], dupes, f"路由全 app 内重复注册：{dupes}")

    def test_abs_follow_routes_owned_by_author_actions(self):
        """承诺的 3 条关注类绝对路径必须由 web.library.authors.library_author_actions 唯一注册。"""
        for spec in ABS_EXPECTED['author_actions']:
            method, path = spec.split(' ', 1)
            modules = {self.app.view_functions[r.endpoint].__module__
                       for r in self.app.url_map.iter_rules()
                       if r.rule == path and method in r.methods}
            self.assertEqual({MODULE_PATHS['author_actions']}, modules,
                             f"{method} {path}")

    def test_server_library_routes_only_shrink(self):
        """剩余 /api/library/ 路由已全部迁出，web.server 不得再注册该前缀下任何路由。"""
        leftovers = sorted(f"{sorted(r.methods - {'HEAD', 'OPTIONS'})} {r.rule}"
                           for r in self.app.url_map.iter_rules()
                           if r.rule.startswith(PREFIX)
                           and self.app.view_functions[r.endpoint].__module__ == 'web.server')
        self.assertEqual([], leftovers, f"web.server 仍注册 /api/library/ 路由：{leftovers}")

    def test_module_grouping_per_key(self):
        actual = self._actual()
        for module in MODULES:
            key = PATH_TO_KEY[module]
            got = sorted(f"{m} {p[len(PREFIX):] if p.startswith(PREFIX) else p}"
                         for m, p, mod, _ in actual if mod == module)
            expected = sorted([f"{m} {p}" for m, p in
                               (s.split(' ', 1) for s in EXPECTED[key])] +
                              ABS_EXPECTED.get(key, []))
            self.assertEqual(expected, got, module)

    def test_check_and_tasks_grouping(self):
        """校验 11+3 条路由落在 web.library.maintenance.library_check, 方法路径与端点名都精确匹配。"""
        actual = self._actual()
        got = [(m, p, ep) for m, p, mod, ep in actual if mod == CHECK_MODULE]
        by_endpoint = {(ep, m, p) for m, p, ep in got}
        expected = {(ep, m, prefix + path)
                    for group, prefix in (('check', PREFIX), ('tasks', TASKS_PREFIX))
                    for ep, spec in zip(CHECK_ENDPOINTS[group], CHECK_EXPECTED[group])
                    for m, path in [spec.split(' ', 1)]}
        self.assertEqual(sorted(expected), sorted(by_endpoint), CHECK_MODULE)
        self.assertEqual(14, len(got))

    def test_new_modules_do_not_touch_server(self):
        """已迁出的 sources/claims/source_search 8 条路由不得仍由 web.server 注册，也不得回写 server。"""
        for key in ('sources', 'claims', 'source_search'):
            module = MODULE_PATHS[key]
            for spec in EXPECTED[key]:
                method, path = spec.split(' ', 1)
                modules = {self.app.view_functions[r.endpoint].__module__
                           for r in self.app.url_map.iter_rules()
                           if r.rule == PREFIX + path and method in r.methods}
                self.assertEqual({module}, modules, f"{method} {path}")
                self.assertNotIn('web.server', modules, f"{method} {path}")


if __name__ == '__main__':
    unittest.main()
