import hashlib
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from flask import Flask

from web.library.trash import library_trash, library_trash_restore as worker


class TrashRestoreTaskStateTests(unittest.TestCase):
    def setUp(self):
        self._task_patch = mock.patch.object(
            worker, "_trash_restore_task", {"state": "idle", "id": ""}
        )
        self._task_patch.start()
        self.addCleanup(self._task_patch.stop)

    def _begin(self, kind="trash_restore", batch_key="batch-1", total=3):
        return worker.begin(kind, batch_key, total)

    def test_begin_creates_same_batch_reuse_and_other_batch_busy(self):
        task, mode = self._begin()
        self.assertEqual(mode, "created")
        self.assertIsInstance(task, dict)
        for field in ("id", "state", "done"):
            self.assertIn(field, task)
        task_id = task["id"]
        self.assertTrue(task_id)

        same, mode_same = self._begin()
        self.assertEqual(mode_same, "reused")
        self.assertEqual(same["id"], task_id)

        other, mode_other = self._begin(batch_key="batch-2")
        self.assertEqual(mode_other, "busy")
        self.assertEqual(other["id"], task_id)
        self.assertEqual(worker.snapshot()["id"], task_id)

    def test_snapshot_returns_shallow_copy_isolated(self):
        task, mode = self._begin()
        self.assertEqual(mode, "created")
        snap = worker.snapshot()
        self.assertIsInstance(snap, dict)
        self.assertEqual(snap["id"], task["id"])
        worker._update(task["id"], done=1)
        self.assertEqual(snap.get("done"), 0)
        self.assertEqual(worker.snapshot()["done"], 1)

    def test_finish_error_allows_new_task_and_old_task_is_stale(self):
        task, _ = self._begin(total=1)
        old_id = task["id"]
        worker.finish(old_id, error="boom", message="failed")
        self.assertEqual(worker.snapshot()["state"], "error")

        new_task, mode = self._begin(batch_key="batch-new", total=1)
        self.assertEqual(mode, "created")
        self.assertNotEqual(new_task["id"], old_id)

        worker._update(old_id, done=5)
        worker.finish(old_id, result={"ok": False})
        self.assertEqual(worker.snapshot()["id"], new_task["id"])
        self.assertEqual(worker.snapshot()["state"], "running")
        self.assertNotEqual(worker.snapshot().get("done"), 5)

    def test_new_task_progress_and_finish_done(self):
        task, _ = self._begin(total=2)
        task_id = task["id"]
        worker._update(task_id, done=1)
        self.assertEqual(worker.snapshot()["done"], 1)
        worker.finish(task_id, result={"restored": 1}, message="ok")
        snap = worker.snapshot()
        self.assertEqual(snap["state"], "done")
        self.assertEqual(snap["id"], task_id)

    def _run_failure_case(self, config, expected_error):
        if isinstance(config, Exception):
            services = mock.Mock()
            services.config.side_effect = config
        else:
            services = mock.Mock()
            services.config.return_value = config
        reporter = mock.Mock()
        mark_dirty = mock.Mock()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        with mock.patch.object(
            worker.paths, "user_data", return_value=Path(tmp.name)
        ):
            task, mode = worker.begin("artwork", "key", 1)
            self.assertEqual(mode, "created")
            task_id = task["id"]
            worker.run(
                task_id,
                "artwork",
                ["7"],
                [],
                services=services,
                get_trash_root=mock.Mock(side_effect=OSError("offline")),
                reporter=reporter,
                mark_dirty=mark_dirty,
            )
            snap = worker.snapshot()
            self.assertEqual(snap["state"], "error", expected_error)
            self.assertEqual(snap["error"], expected_error)
            services.db.assert_not_called()
            mark_dirty.assert_not_called()
            new_task, new_mode = worker.begin("artwork", "key", 1)
            self.assertEqual(new_mode, "created")
            self.assertNotEqual(new_task["id"], task_id)

    def test_start_failure_allows_resubmitting_same_batch(self):
        services = mock.Mock()
        app = Flask(__name__)
        library_trash.register_trash(app, services, _apply_rel_moves=mock.Mock(), _trash_abs=mock.Mock(), _trash_root=mock.Mock(), reporter=mock.Mock(), mark_dirty=mock.Mock())
        client = app.test_client()
        url, body = "/api/library/trash/restore/task", {"kind": "artwork", "ids": ["7"]}
        with mock.patch.object(library_trash, "threading") as threads:
            threads.Thread.return_value.start.side_effect = [RuntimeError("thread unavailable"), None]
            r1 = client.post(url, json=body)
            self.assertEqual(r1.status_code, 500)
            t1 = client.get(url).get_json()["task"]
            self.assertEqual(t1["state"], "error")
            self.assertIn("thread unavailable", t1["error"])
            old_id = t1["id"]
            r2 = client.post(url, json=body)
            self.assertEqual(r2.status_code, 200)
            t2 = client.get(url).get_json()["task"]
            self.assertEqual(t2["state"], "running")
            self.assertNotEqual(t2["id"], old_id)
            self.assertIs(threads.Thread.call_args.kwargs["target"], worker.run)
            self.assertIs(threads.Thread.call_args.kwargs["kwargs"]["services"], services)
            self.assertEqual(threads.Thread.return_value.start.call_count, 2)

    def test_run_error_when_trash_root_unavailable(self):
        self._run_failure_case({"paths": {"img_subdir": "img"}}, "offline")

    def test_run_error_when_config_raises(self):
        self._run_failure_case(RuntimeError("config fail"), "config fail")


class TrashRestoreFileOpsTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        root = Path(self._tmp.name)
        self.img_root = root / "img_root"
        self.trash_root = root / "trash_root"
        self.img_root.mkdir()
        self.trash_root.mkdir()

    def _write(self, base, rel, data):
        path = Path(base) / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return path

    def _f(self, data, src="x.jpg", dst="a/x.jpg"):
        return {
            "src": src,
            "dst": dst,
            "md5": hashlib.md5(data).hexdigest(),
        }

    def test_move_file_moved(self):
        data = b"hello-bytes"
        self._write(self.trash_root, "x.jpg", data)
        f = self._f(data)
        self.assertEqual(worker._move_file(f, self.trash_root, self.img_root), "moved")
        self.assertEqual((self.img_root / f["dst"]).read_bytes(), data)
        self.assertFalse((self.trash_root / f["src"]).exists())

    def test_move_file_already_keeps_both(self):
        data = b"same-bytes"
        self._write(self.trash_root, "x.jpg", data)
        self._write(self.img_root, "a/x.jpg", data)
        f = self._f(data)
        self.assertEqual(worker._move_file(f, self.trash_root, self.img_root), "already")
        self.assertEqual((self.trash_root / "x.jpg").read_bytes(), data)
        self.assertEqual((self.img_root / "a/x.jpg").read_bytes(), data)

    def test_move_file_conflict_raises_and_leaves_both(self):
        trash_data = b"trash-data"
        img_data = b"img-data"
        self._write(self.trash_root, "x.jpg", trash_data)
        self._write(self.img_root, "a/x.jpg", img_data)
        f = self._f(trash_data)
        with self.assertRaises(FileExistsError):
            worker._move_file(f, self.trash_root, self.img_root)
        self.assertEqual((self.trash_root / "x.jpg").read_bytes(), trash_data)
        self.assertEqual((self.img_root / "a/x.jpg").read_bytes(), img_data)

    def test_drop_duplicate_removes_trash_copy(self):
        data = b"dupe-bytes"
        self._write(self.trash_root, "x.jpg", data)
        self._write(self.img_root, "a/x.jpg", data)
        f = self._f(data)
        self.assertEqual(worker._drop_duplicate(f, self.trash_root, self.img_root), "")
        self.assertFalse((self.trash_root / "x.jpg").exists())
        self.assertEqual((self.img_root / "a/x.jpg").read_bytes(), data)

    def test_drop_duplicate_keeps_trash_when_target_replaced(self):
        data = b"orig-bytes"
        self._write(self.trash_root, "x.jpg", data)
        self._write(self.img_root, "a/x.jpg", data)
        f = self._f(data)
        self._write(self.img_root, "a/x.jpg", b"changed-bytes")
        result = worker._drop_duplicate(f, self.trash_root, self.img_root)
        self.assertTrue(result)
        self.assertEqual((self.trash_root / "x.jpg").read_bytes(), data)

    def test_rollback_success_returns_empty_and_moves_back(self):
        data = b"rollback-bytes"
        self._write(self.trash_root, "x.jpg", data)
        f = self._f(data)
        self.assertEqual(worker._move_file(f, self.trash_root, self.img_root), "moved")
        errors = worker._rollback([f], self.trash_root, self.img_root)
        self.assertEqual(errors, [])
        self.assertEqual((self.trash_root / "x.jpg").read_bytes(), data)
        self.assertFalse((self.img_root / "a/x.jpg").exists())

    def test_rollback_conflict_returns_error_and_no_overwrite(self):
        data = b"rollback-orig"
        self._write(self.trash_root, "x.jpg", data)
        f = self._f(data)
        self.assertEqual(worker._move_file(f, self.trash_root, self.img_root), "moved")
        occupied = b"new-occupant"
        self._write(self.trash_root, "x.jpg", occupied)
        errors = worker._rollback([f], self.trash_root, self.img_root)
        self.assertTrue(errors)
        self.assertEqual((self.trash_root / "x.jpg").read_bytes(), occupied)
        self.assertEqual((self.img_root / "a/x.jpg").read_bytes(), data)


if __name__ == "__main__":
    unittest.main()
