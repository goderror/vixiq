import unittest
from collections import deque
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

from core.models import DownloadStrategy
from utils import activity_log, paths

OVERWRITE = DownloadStrategy.OVERWRITE
ONLY_NEW = DownloadStrategy.ONLY_NEW


class TestDownloadRerun(unittest.TestCase):
    """离线验证购物车下载的单飞、补跑合并与取消位语义。"""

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
        if hasattr(download_tasks, '_cart_requests'):
            self.enterContext(patch.object(download_tasks, '_cart_requests', deque()))
        self.db = Mock()
        self.db.count_artworks_filtered.return_value = 0
        self.db.queue_list.return_value = []
        self.enterContext(patch.object(server, '_db', return_value=nullcontext(self.db)))
        self.enterContext(patch.object(server, '_reporter'))
        self.enterContext(patch.object(server, 'mark_dirty'))
        self.enterContext(patch.object(server, '_config', {}))
        self.enterContext(patch('utils.audit_log.record'))

        self.cancel = server._cancel_event
        self.busy = server._cart_busy
        self.rerun = download_tasks._cart_rerun
        self.assertIs(self.busy, download_tasks._cart_busy)
        self.assertIsNot(self.busy, self.rerun)
        for event in (self.cancel, self.busy, self.rerun):
            was_set = event.is_set()
            self.addCleanup(event.set if was_set else event.clear)
            event.clear()

        # 假引擎 首次调用且设了 hook 时执行 hook, 用于在轮内发请求或抛错。
        self.calls = []
        self.on_first = None
        self.engine = self.enterContext(patch('web.download.download_tasks.run_cart'))
        self.engine.side_effect = self._engine
        self.auto_bookmark = self.enterContext(
            patch('web.server._auto_bookmark_after_download'))
        self.workers = []
        self.threading = self.enterContext(patch.object(download_tasks, 'threading', Mock()))
        self.threading.Thread.side_effect = self._fake_thread
        self.launch = server._launch_run_cart

    # ---------- 帮助函数 ----------
    def _engine(self, _reporter, config=None, only_ids=None, strategy=None):
        self.calls.append((None if only_ids is None else list(only_ids), strategy))
        if len(self.calls) == 1 and self.on_first is not None:
            self.on_first()

    def _fake_thread(self, target=None, **_kwargs):
        """假线程 start 只登记 target 不并发。"""
        return SimpleNamespace(start=lambda: self.workers.append(target))

    def _run_once(self):
        """只执行一次登记的 worker 并确认没有第二个。"""
        self.assertEqual(len(self.workers), 1)
        self.workers.pop(0)()
        self.assertEqual(self.workers, [])

    def assert_reset(self):
        """忙标记 补跑标记 取消位都要复位。"""
        self.assertFalse(self.busy.is_set())
        self.assertFalse(self.rerun.is_set())
        self.assertFalse(self.cancel.is_set())

    # ---------- 用例 ----------
    def test_busy_request_becomes_one_rerun(self):
        """首轮尚未执行时发起普通下载，原来的修复范围和后续请求都要保留。"""
        self.db.queue_list.side_effect = None
        self.db.queue_list.return_value = [{'id': 1}, {'id': 2}]
        ids = [1]
        self.launch(ids, OVERWRITE)
        ids.append(99)
        self.assertEqual(len(self.workers), 1)
        self.launch(None, None)
        self.assertEqual(len(self.workers), 1)
        self._run_once()
        self.assertEqual(self.calls, [([1], OVERWRITE), (None, None)])
        # 首轮按指定范围只自动收藏 {1}，补跑按全队列收到 {1, 2}。
        scopes = [call.args[0] for call in self.auto_bookmark.call_args_list]
        self.assertEqual(scopes, [{1}, {1, 2}])
        self.assert_reset()

    def test_identical_pending_requests_coalesce(self):
        """轮内连续提交完全相同的请求只排队一次，补跑一次后释放忙标记。"""
        self.launch(None, None)

        def first_round():
            self.launch([2], OVERWRITE)
            self.launch([2], OVERWRITE)
            self.launch([2], OVERWRITE)

        self.on_first = first_round
        self.assertEqual(len(self.workers), 1)
        self._run_once()
        self.assertEqual(self.calls, [(None, None), ([2], OVERWRITE)])
        self.assert_reset()

    def test_rerun_scope_is_snapshot(self):
        """补跑按提交顺序使用各自的范围和策略，提交后修改列表不影响已排队的请求。"""
        self.launch(None, None)

        def first_round():
            ids = [2]
            self.launch(ids, OVERWRITE)
            ids.append(99)
            self.launch([3], ONLY_NEW)
            self.launch(None, None)

        self.on_first = first_round
        self.assertEqual(len(self.workers), 1)
        self._run_once()
        self.assertEqual(self.calls,
                         [(None, None), ([2], OVERWRITE), ([3], ONLY_NEW), (None, None)])
        self.assert_reset()

    def test_cancel_drops_rerun(self):
        """停止时丢弃待补跑的请求，下次启动可正常下载。"""
        self.launch(None, None)

        def first_round():
            self.launch([2], OVERWRITE)
            self.cancel.set()

        self.on_first = first_round
        self._run_once()
        self.assertEqual(self.calls, [(None, None)])
        self.assertFalse(self.busy.is_set())
        self.assertFalse(self.rerun.is_set())
        self.launch([3], OVERWRITE)
        self.assertFalse(self.cancel.is_set())
        self._run_once()
        self.assertEqual(self.calls, [(None, None), ([3], OVERWRITE)])
        self.assert_reset()

    def test_engine_error_then_restart(self):
        """引擎报错后可以重新启动。"""
        self.launch([5], OVERWRITE)
        self.on_first = _boom
        self._run_once()
        self.assertEqual(self.calls, [([5], OVERWRITE)])
        self.assert_reset()
        self.on_first = None
        self.launch(None, ONLY_NEW)
        self.assertEqual(len(self.workers), 1)
        self._run_once()
        self.assertEqual(self.calls, [([5], OVERWRITE), (None, ONLY_NEW)])
        self.assert_reset()

    def test_thread_start_error_then_restart(self):
        """线程启动失败后释放忙标记。"""
        self.threading.Thread.side_effect = lambda **_kw: SimpleNamespace(
            start=Mock(side_effect=RuntimeError('start boom')))
        self.launch(None, None)
        self.assertEqual(self.workers, [])
        self.assertEqual(self.engine.call_count, 0)
        self.assert_reset()
        self.threading.Thread.side_effect = self._fake_thread
        self.launch([7], ONLY_NEW)
        self._run_once()
        self.assertEqual(self.calls, [([7], ONLY_NEW)])
        self.assert_reset()


def _boom():
    raise RuntimeError('engine boom')


if __name__ == '__main__':
    unittest.main()
