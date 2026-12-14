import copy
import hashlib
import tempfile
import threading
import unittest
from contextlib import closing
from pathlib import Path
from unittest import mock

from db.store import PixivDatabase, PSt, ReconcileReport, WSt
from web.library.trash import library_missing as worker, library_trash
from flask import Flask


class TestLibraryMissing(unittest.TestCase):
    def setUp(self):
        self._snapshot_patch = mock.patch.object(worker, "_MISS_TASK", copy.deepcopy(worker._MISS_TASK))
        self.task = self.enterContext(self._snapshot_patch)
        self.task.clear()
        self.task.update({"id": None, "status": "idle", "ids": []})

        self.lock = threading.Lock()
        self.enterContext(mock.patch.object(worker, "_MISS_EXEC_LOCK", self.lock))

        self.fake_threading = mock.MagicMock()
        self.enterContext(mock.patch.object(worker, "threading", self.fake_threading))

        self.services = mock.Mock()
        self.services.cached_reconcile.side_effect = RuntimeError("scan failed")
        self.mark_dirty = mock.Mock()

        self.app = Flask(__name__)
        library_trash.register_missing(self.app, self.services, mark_dirty=self.mark_dirty)
        self.client = self.app.test_client()

    def _post_async(self, ids=None, recycle_files=True):
        payload = {"ids": ids if ids is not None else ["11", "22"]}
        if recycle_files is not None:
            payload["recycle_files"] = recycle_files
        return self.client.post("/api/library/clean-missing/task", json=payload)

    def _run_target(self):
        thread = self.fake_threading.Thread
        target = thread.call_args.kwargs["target"]
        target()

    def test_async_ok_shape(self):
        resp = self._post_async()
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertEqual(data["status"], "ok")
        task = data["task"]
        self.assertIn("id", task)
        self.assertEqual(task["status"], "running")
        self.assertEqual(task["ids"], ["11", "22"])

    def test_sync_busy_409_when_lock_held(self):
        with self.lock:
            resp = self.client.post("/api/library/clean-missing", json={"ids": ["11"], "recycle_files": True})
        self.assertEqual(resp.status_code, 409)

    def test_get_task_ok_and_missing(self):
        resp = self._post_async()
        task_id = resp.get_json()["task"]["id"]
        got = self.client.get("/api/library/clean-missing/task?id=" + task_id)
        self.assertEqual(got.status_code, 200)
        self.assertEqual(got.get_json()["task"]["id"], task_id)
        self.assertEqual(self.client.get("/api/library/clean-missing/task").status_code, 404)
        self.assertEqual(self.client.get("/api/library/clean-missing/task?id=bogus").status_code, 404)

    def test_dedup_reverse_batch_and_same_id(self):
        first = self._post_async(["11", "22"], recycle_files=True)
        self.assertEqual(first.status_code, 200)
        first_task_id = first.get_json()["task"]["id"]
        second = self._post_async(["22", "11", "11"], recycle_files=True)
        self.assertEqual(second.status_code, 200)
        second_data = second.get_json()
        self.assertTrue(second_data["already"])
        self.assertEqual(second_data["task"]["id"], first_task_id)

    def test_recycle_files_diff_409(self):
        first = self._post_async(["11", "22"], recycle_files=True)
        self.assertEqual(first.status_code, 200)
        second = self._post_async(["22", "11"], recycle_files=False)
        self.assertEqual(second.status_code, 409)

    def test_comma_collision_no_reuse(self):
        first = self._post_async(["1,2", "3"])
        self.assertEqual(first.status_code, 200)
        self._run_target()
        second = self._post_async(["1", "2,3"])
        self.assertEqual(second.status_code, 200)
        self.assertFalse(second.get_json().get("already", False))

    def test_missing_ids_400(self):
        resp = self.client.post("/api/library/clean-missing/task", json={"recycle_files": True})
        self.assertEqual(resp.status_code, 400)

    def test_snapshot_deep_copy(self):
        self._post_async(["11", "22"])
        snap = worker.snapshot(self.task["id"])
        snap["ids"].append("99")
        self.assertEqual(self.task["ids"], ["11", "22"])

    def test_mutual_lock_sync_async(self):
        self._post_async()
        resp = self.client.post("/api/library/clean-missing", json={"ids": ["33"], "recycle_files": True})
        self.assertEqual(resp.status_code, 409)

    def test_thread_start_error_500_then_retry(self):
        self.fake_threading.Thread.side_effect = RuntimeError("start failed")
        resp = self._post_async()
        self.assertEqual(resp.status_code, 500)
        self.assertFalse(self.lock.locked())
        self.fake_threading.Thread.side_effect = None
        retry = self._post_async()
        self.assertEqual(retry.status_code, 200)

    def test_uuid_error_500_then_retry(self):
        self.assertFalse(self.lock.locked())
        with mock.patch.object(worker.uuid, "uuid4", side_effect=RuntimeError("uuid failed")):
            resp = self._post_async()
        self.assertEqual(resp.status_code, 500)
        self.assertFalse(self.lock.locked())
        retry = self._post_async()
        self.assertEqual(retry.status_code, 200)

    def test_scan_error_releases_lock_and_no_db(self):
        resp = self._post_async()
        self.assertEqual(resp.status_code, 200)
        task_id = resp.get_json()["task"]["id"]
        self._run_target()
        self.assertEqual(self.task["status"], "error")
        self.assertFalse(self.lock.locked())
        self.services.db.assert_not_called()
        self.mark_dirty.assert_not_called()
        old = self.client.get("/api/library/clean-missing/task?id=" + task_id)
        self.assertEqual(old.status_code, 200)
        self.assertEqual(old.get_json()["task"]["status"], "error")
        new_resp = self._post_async(["33", "44"])
        self.assertEqual(new_resp.status_code, 200)
        new_task_id = new_resp.get_json()["task"]["id"]
        self.assertNotEqual(new_task_id, task_id)
        old_after = self.client.get("/api/library/clean-missing/task?id=" + task_id)
        self.assertEqual(old_after.status_code, 404)

    def test_db_failure_skips_recycle_then_retry_succeeds(self):
        # Windows 的临时目录可能用短路径，注入和断言使用相同的绝对路径。
        tmp = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        img = tmp / "img"
        img.mkdir()
        dbfile = str(tmp / "db.sqlite")

        def session():
            return closing(PixivDatabase(dbfile))

        aid = "991501"
        with session() as db:
            db.upsert_author("1", "作者甲")
            db.change_work_status(aid, WSt.DONE, title="test", author_id="1", total_pages=1)
            db.mark_page_status(
                aid,
                0,
                PSt.DONE,
                local_path="gone/991501_p0.jpg",
                md5=hashlib.md5(b"x").hexdigest(),
            )

        extra = "residual/old.jpg"
        (img / extra).parent.mkdir(parents=True)
        (img / extra).write_bytes(b"keep")

        services = mock.Mock()
        services.db.side_effect = session
        services.config.return_value = {"paths": {"img_subdir": "img"}}
        services.labels_inline.return_value = "test"
        services.recycle_files.return_value = (1, [])
        services.cached_reconcile.return_value = ReconcileReport(
            missing_ids=[aid],
            root_available=True,
            scan_incomplete=False,
            empty_dirs=[],
            corrupt_files=[],
            scanned_images=0,
            new_pages_linked=0,
            db_artwork_count=1,
            unreadable_dirs=[],
        )

        self.enterContext(mock.patch.object(worker.paths, "user_data", side_effect=tmp.joinpath))
        self.enterContext(mock.patch.object(worker.audit_log, "record"))
        notify = mock.Mock()

        def run_one():
            started = worker.start(services, [aid], True, mark_dirty=notify)
            self.assertEqual(started["status"], "ok")
            thread = self.fake_threading.Thread
            thread.call_args.kwargs["target"]()
            return worker.snapshot(started["task"]["id"])

        with mock.patch.object(
            PixivDatabase,
            "get_local_paths_by_artwork",
            return_value={aid: ["gone/991501_p0.jpg", extra]},
        ):
            with mock.patch.object(
                PixivDatabase, "delete_artworks", side_effect=RuntimeError("db blocked")
            ) as delete_mock:
                snap = run_one()

            self.assertEqual(delete_mock.call_count, 1)
            # 批次已完成，单条写库失败计入 failed。
            self.assertEqual(snap["status"], "done")
            self.assertEqual(snap["result"]["failed"], 1)
            self.assertEqual(snap["result"]["cleaned"], 0)
            with session() as db:
                self.assertIsNotNone(db.get_artwork_metadata(aid))
            self.assertEqual((img / extra).read_bytes(), b"keep")
            services.recycle_files.assert_not_called()
            notify.assert_not_called()

            snap2 = run_one()
            self.assertEqual(snap2["status"], "done")
            self.assertEqual(snap2["result"]["cleaned"], 1)
            self.assertEqual(snap2["result"]["failed"], 0)
            self.assertEqual(snap2["result"]["recycled"], 1)
            with session() as db:
                self.assertFalse(db.get_artwork_metadata(aid))
            self.assertEqual(services.recycle_files.call_count, 1)
            expected = str((img / extra).resolve())
            self.assertEqual(services.recycle_files.call_args.args[0], [expected])
            self.assertEqual(notify.call_count, 1)


if __name__ == "__main__":
    unittest.main()
