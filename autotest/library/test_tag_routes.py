import unittest
import pathlib
import tempfile
from unittest.mock import patch


class TestTagRoutes(unittest.TestCase):
    _TAG_RULES = [
        ("GET", "/api/tags/categories", "api_tag_categories", "web.library.tags"),
        ("POST", "/api/tags/categories", "api_tag_categories_create", "web.library.tags"),
        ("POST", "/api/tags/categories/<cid>", "api_tag_categories_update", "web.library.tags"),
        ("DELETE", "/api/tags/categories/<cid>", "api_tag_categories_delete", "web.library.tags"),
        ("GET", "/api/tags", "api_tags", "web.library.tags"),
        ("POST", "/api/tags/<int:tag_id>/categories", "api_tag_set_categories", "web.library.tags"),
        ("GET", "/api/tags/page", "api_tags_page", "web.library.tags"),
        ("POST", "/api/tags/batch", "api_tags_batch", "web.library.tags"),
        ("POST", "/api/tags/<int:tag_id>/edit", "api_tag_edit", "web.library.tags"),
        ("POST", "/api/tags/pick-folder", "api_tag_category_pick_folder", "web.library.tags"),
        ("POST", "/api/tags/categories/<cid>/apply/preview", "api_tag_category_apply_preview", "web.library.tag_apply"),
        ("POST", "/api/tags/categories/<cid>/apply/job", "api_tag_category_apply_job", "web.library.tag_apply"),
        ("GET", "/api/tags/categories/<cid>/apply/job/<job_id>", "api_tag_category_apply_job_status", "web.library.tag_apply"),
    ]

    def setUp(self):
        self.tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.root = pathlib.Path(self.tmp)
        self.img = self.root / "img"
        self.img.mkdir()
        self.enterContext(patch("utils.paths.user_config_path", return_value=self.root / "user.json"))
        self.enterContext(patch("utils.paths.user_data", return_value=self.img))
        self.enterContext(patch("utils.paths.data_root", return_value=self.root))
        self.enterContext(patch("utils.paths.browser_temp_root", return_value=self.root / "browser"))
        self.enterContext(patch("utils.activity_log.start"))
        self.enterContext(patch("utils.activity_log.log"))
        self.enterContext(patch("utils.audit_log.record"))
        self.pick_folder = self.enterContext(patch("utils.folder_dialog.pick_folder"))
        from web.system import activity
        from web import server
        self.enterContext(patch.dict(activity._ACT_STATE))
        self.enterContext(patch.object(
            server, "_config",
            {"paths": {"img_subdir": "img"}, "web": {"access_pin": ""}},
        ))
        self.enterContext(patch.object(server, "_db", side_effect=AssertionError("不应访问数据库")))
        self.enterContext(patch.object(server, "mark_dirty"))
        self.enterContext(patch.object(
            server, "_paths_snapshot",
            return_value={"effective": {"img": str(self.img)}},
        ))
        self.app = server.create_app()
        self.app.testing = True
        self.client = self.app.test_client()
        # 仅模拟 Thread，使任务停在 running 状态以观察互斥
        self.thread = self.enterContext(patch("threading.Thread"))

    def test_routes(self):
        actual = []
        for rule in self.app.url_map.iter_rules():
            owner = self.app.view_functions[rule.endpoint].__module__
            if (owner in {"web.library.tags", "web.library.tag_apply"} or rule.rule == "/api/tags"
                    or rule.rule.startswith("/api/tags/")):
                actual.append((rule.methods - {"HEAD", "OPTIONS"}, rule.rule, rule.endpoint, owner))
        expected = [({m}, path, endpoint, owner) for m, path, endpoint, owner in self._TAG_RULES]
        self.assertEqual(actual, expected)

    def test_local_folder_boundaries(self):
        inside = self.img / "inside"
        inside.mkdir()
        outside = self.root / "outside"
        outside.mkdir()

        def post(picked):
            self.pick_folder.return_value = picked
            return self.client.post(
                "/api/tags/pick-folder",
                json={},
                environ_base={"REMOTE_ADDR": "127.0.0.1"},
            )

        resp = post(str(inside))
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertTrue(body.get("ok"))
        self.assertEqual(body.get("rel"), "inside")

        out = post(str(outside))
        self.assertEqual(out.status_code, 400)
        self.assertFalse(out.get_json().get("ok"))

    def test_remote_folder(self):
        for remote, headers in (
            ("10.0.0.2", None),
            ("127.0.0.1", {"CF-Ray": "abc"}),
            ("127.0.0.1", {"X-Forwarded-For": "1.1.1.1"}),
        ):
            with self.subTest(remote=remote, headers=headers):
                resp = self.client.post(
                    "/api/tags/pick-folder",
                    headers=headers,
                    json={},
                    environ_base={"REMOTE_ADDR": remote},
                )
                self.assertEqual(resp.status_code, 403)
                body = resp.get_json()
                self.assertFalse(body.get("ok"))
                self.assertTrue(body.get("remote"))
                self.pick_folder.assert_not_called()

    def test_snapshot_required(self):
        for body in ({}, {"artwork_ids": ["1"]}):
            with self.subTest(body=body):
                resp = self.client.post("/api/tags/categories/alpha/apply/job", json=body)
                self.assertEqual(resp.status_code, 400)
                self.thread.assert_not_called()

    def test_tag_blocks_tidy(self):
        body = {"artwork_ids": ["1"], "expected": [{"artwork_id": "1"}]}
        resp = self.client.post("/api/tags/categories/alpha/apply/job", json=body)
        self.assertEqual(resp.status_code, 200)
        job_id = resp.get_json()["job_id"]
        status = self.client.get(f"/api/tags/categories/alpha/apply/job/{job_id}")
        self.assertEqual(status.status_code, 200)
        data = status.get_json()
        self.assertEqual(data.get("state"), "running")
        self.assertEqual(data.get("cid"), "alpha")
        self.assertEqual(data.get("kind"), "tag_category_apply")
        cross = self.client.get(f"/api/tags/categories/beta/apply/job/{job_id}")
        self.assertEqual(cross.status_code, 404)
        again = self.client.post("/api/tags/categories/beta/apply/job", json=body)
        self.assertEqual(again.status_code, 409)
        self.assertEqual(again.get_json()["job_id"], job_id)
        tidy = self.client.post("/api/library/tidy/apply/job", json={})
        self.assertEqual(tidy.status_code, 200)
        tidy_data = tidy.get_json()
        self.assertTrue(tidy_data["reused"])
        self.assertEqual(tidy_data["job_id"], job_id)
        self.thread.return_value.start.assert_called_once()

    def test_tidy_blocks_tag(self):
        body = {"artwork_ids": ["1"], "expected": [{"artwork_id": "1"}]}
        tidy = self.client.post("/api/library/tidy/apply/job", json={})
        self.assertEqual(tidy.status_code, 200)
        job_id = tidy.get_json()["job_id"]
        status = self.client.get(f"/api/tags/categories/alpha/apply/job/{job_id}")
        self.assertEqual(status.status_code, 404)
        tag = self.client.post("/api/tags/categories/alpha/apply/job", json=body)
        self.assertEqual(tag.status_code, 409)
        self.assertEqual(tag.get_json()["job_id"], job_id)
        self.thread.return_value.start.assert_called_once()

    def test_thread_start_failure_does_not_block_tidy(self):
        """标签分类任务 start 首次抛错: 原接口 500, 且不得卡住后续整理任务。"""
        body = {"artwork_ids": ["1"], "expected": [{"artwork_id": "1"}]}
        self.thread.return_value.start.side_effect = [RuntimeError("can't start"), None]
        failed = self.client.post("/api/tags/categories/alpha/apply/job", json=body)
        self.assertEqual(failed.status_code, 500)
        self.assertEqual(self.thread.return_value.start.call_count, 1)
        tidy = self.client.post("/api/library/tidy/apply/job", json={})
        self.assertEqual(tidy.status_code, 200)
        tidy_data = tidy.get_json()
        self.assertFalse(tidy_data.get("reused"))
        self.assertTrue(tidy_data["job_id"])
        self.assertNotEqual(tidy_data["job_id"], (failed.get_json() or {}).get("job_id"))
        self.assertEqual(self.thread.call_count, 2)
        self.assertEqual(self.thread.return_value.start.call_count, 2)
        status = self.client.get(f"/api/library/tidy/apply/job/{tidy_data['job_id']}")
        self.assertEqual(status.status_code, 200)
        self.assertEqual(status.get_json().get("state"), "running")

    def test_tidy_thread_start_failure_does_not_block_tag(self):
        """图库整理任务 start 首次抛错: 原接口 500, 且不得卡住后续标签分类任务。"""
        body = {"artwork_ids": ["1"], "expected": [{"artwork_id": "1"}]}
        self.thread.return_value.start.side_effect = [RuntimeError("can't start"), None]
        failed = self.client.post("/api/library/tidy/apply/job", json={})
        self.assertEqual(failed.status_code, 500)
        self.assertEqual(self.thread.return_value.start.call_count, 1)
        tag = self.client.post("/api/tags/categories/alpha/apply/job", json=body)
        self.assertEqual(tag.status_code, 200)
        tag_data = tag.get_json()
        self.assertEqual(tag_data.get("status"), "ok")
        self.assertTrue(tag_data["job_id"])
        self.assertNotEqual(tag_data["job_id"], (failed.get_json() or {}).get("job_id"))
        self.assertEqual(self.thread.call_count, 2)
        self.assertEqual(self.thread.return_value.start.call_count, 2)
        status = self.client.get(f"/api/tags/categories/alpha/apply/job/{tag_data['job_id']}")
        self.assertEqual(status.status_code, 200)
        self.assertEqual(status.get_json().get("state"), "running")


if __name__ == "__main__":
    unittest.main()
