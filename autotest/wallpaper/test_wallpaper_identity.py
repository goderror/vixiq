"""web.wallpaper.wallpaper_identity 身份升级独占/复用/启动失败回归 (纯内存与临时目录, 不起线程)。"""

import copy
import hashlib
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from autotest.tempdir import _SmokeTempDir
from web.wallpaper import wallpaper_identity as wi
from web.wallpaper import wallpaper_state as ws

_IDLE = {"status": "idle", "stage": "", "mode": "", "done": 0, "total": 0,
         "current": "", "error": "", "at": 0.0, "result": None}


def _timer_mock(instances, *, start_error=None):
    """Timer 替身工厂: 记录构造/start 调用, 支持 daemon 属性赋值, 不启动线程。"""
    def _factory(interval, func, args=(), kwargs=None):
        job = MagicMock(name="Timer")
        job.interval = interval
        job.func = func
        job.args = args
        job.kwargs = kwargs or {}
        job.daemon = False
        job.started = False
        job.start.side_effect = start_error
        instances.append(job)
        return job
    return _factory


class _Guard:
    """身份写入门禁替身: 记录参数, 提交前读到的令牌可配置。"""

    def __init__(self, path, token=None, *, status="ok", current=None):
        self.path = path
        self.token = token
        self.status = status
        self.current = token if current is None else current
        self.entered = False
        self.exited = False

    def __enter__(self):
        self.entered = True
        return {"status": self.status}

    def __exit__(self, *exc):
        self.exited = True
        return False

    def current_token(self):
        return self.current


class WallpaperIdentityStateTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(_SmokeTempDir())).resolve()
        self.enterContext(patch.dict(ws._WALL_FILES, copy.deepcopy(_IDLE), clear=True))
        self.enterContext(patch.dict(ws._WALL_IDENTITY_ATTEMPTED, {}, clear=True))
        self.jobs = []
        self.enterContext(patch.object(wi.threading, "Timer", _timer_mock(self.jobs)))

    # ── 独占 / 复用 / 跳过 ──
    def test_identity_scan_not_counted_as_user_scan(self):
        with ws._WALL_FILES_LOCK:
            ws._WALL_FILES.update({"status": "scanning", "mode": "identity"})
        self.assertFalse(wi.scan_active())

    def test_user_scan_blocks_identity_start(self):
        with ws._WALL_FILES_LOCK:
            ws._WALL_FILES.update({"status": "scanning", "mode": "scan"})
        calls = []
        ok = wi.start_identity_upgrade(
            self.root, [{"name": "a.jpg", "size": 1, "mtime_ns": 2, "token": "t"}],
            upgrade_task=lambda *a: calls.append(a))
        self.assertFalse(ok)
        self.assertEqual(calls, [])
        self.assertEqual(self.jobs, [])
        with ws._WALL_FILES_LOCK:
            self.assertEqual(ws._WALL_FILES["mode"], "scan")
            self.assertEqual(ws._WALL_FILES["status"], "scanning")
        self.assertEqual(ws._WALL_IDENTITY_ATTEMPTED, {})

    def test_same_directory_and_fingerprint_reused(self):
        cands = [{"name": "a.jpg", "size": 10, "mtime_ns": 5, "token": "tok"}]
        self.assertTrue(wi.start_identity_upgrade(
            self.root, cands, upgrade_task=lambda *a: None))
        job = self.jobs[-1]
        job.start.assert_called_once_with()
        self.assertTrue(job.daemon)
        self.assertEqual(job.args, (self.root, ["a.jpg"]))
        self.assertEqual(job.func.__name__, "<lambda>")
        self.assertEqual(job.interval, 2.5)

        # 任务体已被替换, 手动模拟其写入 attempted 的行为
        with ws._WALL_IDENTITY_LOCK:
            ws._WALL_IDENTITY_ATTEMPTED[wi._wall_identity_key(self.root, "a.jpg")] = (10, 5, "tok")
        with ws._WALL_FILES_LOCK:
            ws._WALL_FILES.update({"status": "done", "mode": ""})
        ok = wi.start_identity_upgrade(
            self.root, cands, upgrade_task=lambda *a: None)
        self.assertFalse(ok)
        self.assertEqual(len(self.jobs), 1)

    def test_same_key_with_new_fingerprint_requeued(self):
        key = wi._wall_identity_key(self.root, "a.jpg")
        with ws._WALL_IDENTITY_LOCK:
            ws._WALL_IDENTITY_ATTEMPTED[key] = (10, 5, "tok-old")
        self.assertTrue(wi.start_identity_upgrade(
            self.root, [{"name": "a.jpg", "size": 10, "mtime_ns": 6, "token": "tok-new"}],
            upgrade_task=lambda *a: None))
        self.assertEqual(self.jobs[-1].args[1], ["a.jpg"])

    def test_different_dir_same_name_not_shared(self):
        key = wi._wall_identity_key(self.root, "a.jpg")
        with ws._WALL_IDENTITY_LOCK:
            ws._WALL_IDENTITY_ATTEMPTED[key] = (10, 5, "tok")
        other = self.root / "sub"
        self.assertTrue(wi.start_identity_upgrade(
            other, [{"name": "a.jpg", "size": 10, "mtime_ns": 5, "token": "tok"}],
            upgrade_task=lambda *a: None))

    # ── 共享锁状态 ──
    def test_shared_state_matches_claimed_domain(self):
        with ws._WALL_FILES_LOCK:
            ws._WALL_FILES.update({"status": "scanning", "mode": "identity"})
        self.assertTrue(wi.start_identity_upgrade(
            self.root, [{"name": "a.jpg", "size": 1, "mtime_ns": 1, "token": "t"}],
            upgrade_task=lambda *a: None))
        self.assertEqual(self.jobs, [])
        with ws._WALL_FILES_LOCK:
            self.assertEqual(ws._WALL_FILES["total"], 0)
            self.assertEqual(ws._WALL_FILES["status"], "scanning")

    # ── 启动失败与重试 ──
    def test_timer_construct_failure_rolls_back_and_retries(self):
        with patch.object(wi.threading, "Timer",
                          MagicMock(side_effect=RuntimeError("no thread"))):
            ok = wi.start_identity_upgrade(
                self.root, [{"name": "a.jpg", "size": 1, "mtime_ns": 1, "token": "t"}],
                upgrade_task=lambda *a: None)
        self.assertFalse(ok)
        with ws._WALL_FILES_LOCK:
            self.assertEqual(ws._WALL_FILES["status"], "error")
            self.assertEqual(ws._WALL_FILES["mode"], "identity")
            self.assertEqual(ws._WALL_FILES["error"], "身份核验启动失败: RuntimeError")
            self.assertEqual(ws._WALL_FILES["done"], 0)
        # attempted 未写入 → 重试仍可再排队
        self.assertTrue(wi.start_identity_upgrade(
            self.root, [{"name": "a.jpg", "size": 1, "mtime_ns": 1, "token": "t"}],
            upgrade_task=lambda *a: None))
        self.jobs[-1].start.assert_called_once_with()
        self.assertEqual(self.jobs[-1].args, (self.root, ["a.jpg"]))

    def test_start_failure_rolls_back_and_retries(self):
        bad = []
        with patch.object(wi.threading, "Timer",
                          _timer_mock(bad, start_error=OSError("cannot start"))):
            ok = wi.start_identity_upgrade(
                self.root, [{"name": "a.jpg", "size": 1, "mtime_ns": 1, "token": "t"},
                            {"name": "b.jpg", "size": 2, "mtime_ns": 2, "token": "u"}],
                upgrade_task=lambda *a: None)
        self.assertFalse(ok)
        self.assertEqual(len(bad), 1)
        bad[0].start.assert_called_once_with()
        self.assertTrue(bad[0].daemon)
        with ws._WALL_FILES_LOCK:
            self.assertEqual(ws._WALL_FILES["status"], "error")
            self.assertEqual(ws._WALL_FILES["error"], "身份核验启动失败: OSError")
            self.assertEqual(ws._WALL_FILES["mode"], "identity")
        with ws._WALL_IDENTITY_LOCK:
            self.assertEqual(ws._WALL_IDENTITY_ATTEMPTED, {})
        self.assertTrue(wi.start_identity_upgrade(
            self.root, [{"name": "a.jpg", "size": 1, "mtime_ns": 1, "token": "t"}],
            upgrade_task=lambda *a: None))

    # ── 任务失败释放与文件一致性 ──
    def test_task_failure_releases_rows_and_keeps_mode(self):
        name = "a.jpg"
        target = self.root / name
        target.write_bytes(b"abc")
        key = wi._wall_identity_key(self.root, name)
        real_stat = target.stat()
        real_token = "tok"
        row = {"file_name": name, "artwork_id": "w1", "dir": str(self.root),
               "mtime": 1.0, "size": 3, "change_token": "old",
               "md5": hashlib.md5(b"abc").hexdigest()}
        db = MagicMock()
        db.__enter__.return_value = db
        db.conn.execute.return_value.fetchone.return_value = row
        guard = _Guard(target, real_token)
        guard.current_token = MagicMock(side_effect=RuntimeError("token unavailable"))

        with patch.object(wi, "_content_guard", return_value=guard) as make_guard:
            wi.identity_upgrade_task(
                self.root, [name], open_db=lambda: db, list_files=lambda _: [row],
                candidates_dir=lambda: self.root, file_change_token=lambda _: real_token,
                content_check=lambda *a, **kw: {"status": "ok"})
        make_guard.assert_called_once_with(target.resolve(), token=real_token)
        guard.current_token.assert_called_once_with()
        self.assertTrue(guard.entered and guard.exited)
        db.update_wallpaper_file_identities.assert_not_called()
        with ws._WALL_IDENTITY_LOCK:
            self.assertNotIn(key, ws._WALL_IDENTITY_ATTEMPTED)
        with ws._WALL_FILES_LOCK:
            self.assertEqual(ws._WALL_FILES["status"], "error")
            self.assertEqual(ws._WALL_FILES["mode"], "identity")
            self.assertIn("RuntimeError: token unavailable", ws._WALL_FILES["error"])
            self.assertIsNone(ws._WALL_FILES["result"])
            self.assertEqual(ws._WALL_FILES["current"], "")
        self.assertEqual(target.read_bytes(), b"abc")
        # 失败后重试: attempted 已撤销 → 重新排队并成功启动
        self.assertTrue(wi.start_identity_upgrade(
            self.root, [{"name": name, "size": real_stat.st_size,
                         "mtime_ns": real_stat.st_mtime_ns, "token": real_token}],
            upgrade_task=lambda *a: None))
        self.jobs[-1].start.assert_called_once_with()

    def test_task_success_reports_domain_counts(self):
        good = self.root / "a.jpg"
        good.write_bytes(b"abc")
        st = good.stat()
        md5 = hashlib.md5(b"abc").hexdigest()
        gone = "b.jpg"
        calls = []
        guards = []

        rows_by_name = {
            "a.jpg": {"file_name": "a.jpg", "artwork_id": "w1",
                      "dir": str(self.root), "mtime": 1.0, "size": 3,
                      "md5": md5.upper(), "change_token": "old"},
            gone: {"file_name": gone, "artwork_id": "",
                   "dir": str(self.root), "mtime": 1.0, "size": 3,
                   "md5": md5, "change_token": "old"},
        }

        db = MagicMock()
        db.__enter__.return_value = db
        def read_row(sql, params):
            return SimpleNamespace(fetchone=lambda: rows_by_name.get(params[0]))

        def write_rows(rows):
            calls.append(list(rows))
            return len(rows)

        db.conn.execute.side_effect = read_row
        db.update_wallpaper_file_identities.side_effect = write_rows

        def token(p):
            return {"a.jpg": "tok", gone: "tok-b"}[Path(p).name]

        def content_check(p, token=None):
            self.assertEqual(Path(p).resolve(), good.resolve())
            self.assertEqual(token, "tok")
            return {"status": "ok"}

        def make_guard(p, token=None):
            g = _Guard(Path(p).resolve(), token)
            guards.append(g)
            return g

        with patch.object(wi, "file_md5", wraps=wi.file_md5) as checksum, \
                patch.object(wi, "_content_guard", make_guard):
            wi.identity_upgrade_task(
                self.root, ["a.jpg", gone], open_db=lambda: db,
                list_files=lambda _db: [
                    {"file_name": "a.jpg", "artwork_id": "w1"},
                    {"file_name": "b.jpg"},
                ],
                candidates_dir=lambda: self.root, file_change_token=token,
                content_check=content_check)

        # 真实写入路径被走到: 恰一次, 参数由实际文件状态与门禁决定
        self.assertEqual(len(calls), 1)
        checksum.assert_called_once_with(good.resolve())
        self.assertEqual([g.token for g in guards], ["tok"])
        self.assertTrue(guards[0].entered and guards[0].exited)
        (written,) = calls[0]
        self.assertEqual(list(written), [
            str(self.root), st.st_mtime, int(st.st_size), md5, "tok", "a.jpg",
            str(self.root), 1.0, 3, md5, "old"])
        with ws._WALL_FILES_LOCK:
            result = ws._WALL_FILES["result"]
            self.assertEqual(ws._WALL_FILES["status"], "done")
            self.assertEqual(ws._WALL_FILES["mode"], "")
        self.assertEqual(result["mode"], "identity")
        self.assertEqual(result["total"], 2)
        self.assertEqual(result["owned"], 1)
        self.assertEqual(result["orphan"], 1)
        self.assertEqual(result["upgraded"], 1)
        self.assertEqual(result["skipped"], 1)
        self.assertEqual(result["checked"], 2)
        self.assertEqual(result["dupes"], 0)
        self.assertEqual(result["hash_bytes"], 3)
        self.assertEqual(result["hashed"], 1)
        self.assertEqual(result["changed"], 0)
        self.assertEqual(result["failed"], 0)
        self.assertEqual(result["stale"], 0)
        self.assertEqual(result["late"], 0)
        with ws._WALL_IDENTITY_LOCK:
            self.assertIn(wi._wall_identity_key(self.root, "a.jpg"),
                          ws._WALL_IDENTITY_ATTEMPTED)


if __name__ == "__main__":
    unittest.main()
