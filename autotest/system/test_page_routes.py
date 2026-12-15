"""使用临时静态目录验证首页、版本与 PWA 文件响应。"""
import os
import tempfile
import unittest
from pathlib import Path

from flask import Flask

from web.system import diagnostics, pages


def make_client(directory):
    # 错开 Flask 内置的静态地址，确保 /static 实际命中项目自己的视图。
    app = Flask(__name__, static_folder=str(directory), static_url_path="/builtin")
    app.testing = True
    render_index = pages.register(app)
    diagnostics.register_version(app, render_index_html=render_index)
    return app.test_client()


class TestPageRoutes(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.client = make_client(self.root)

    def test_homepage_and_version_follow_asset_changes(self):
        names = ("app.js", "style.css", "wallpaper/wallpaper-admin.js")
        index = self.root / "index.html"
        html = "首页 " + " ".join(f"/static/{name}?v=build.1" for name in names)
        index.write_text(html, encoding="utf-8")
        for name, stamp in zip(names, (1700000000, 1700000002, 1700000004)):
            path = self.root / name
            path.parent.mkdir(exist_ok=True)
            path.touch()
            os.utime(path, (stamp, stamp))

        def check(version):
            with self.client.get("/") as resp:
                self.assertEqual(resp.status_code, 200)
                self.assertEqual(resp.mimetype, "text/html")
                self.assertTrue(resp.cache_control.no_cache)
                self.assertEqual(resp.get_data(as_text=True), html.replace("build.1", version))
            self.assertEqual(self.client.get("/api/version").get_json()["frontend"], version)

        check("build.1-1700000000-1700000002-1700000004")
        asset_path = "/static/wallpaper/wallpaper-admin.js?v=build.1"
        with self.client.get(asset_path) as asset:
            self.assertEqual(asset.status_code, 200)
            self.assertIn(asset.mimetype, ("text/javascript", "application/javascript"))
        os.utime(self.root / "style.css", (1700000020, 1700000020))
        check("build.1-1700000000-1700000020-1700000004")
        (self.root / "wallpaper" / "wallpaper-admin.js").unlink()
        with self.client.get(asset_path) as asset:
            self.assertEqual(asset.status_code, 404)
        check("build.1-1700000000-1700000020-0")
        self.assertEqual(index.read_text(encoding="utf-8"), html)

    def test_applications_keep_separate_directories(self):
        other = Path(self.enterContext(tempfile.TemporaryDirectory()))
        second = make_client(other)
        for directory, label in ((self.root, b"first"), (other, b"second")):
            (directory / "index.html").write_bytes(label)
            (directory / "icons").mkdir()
            (directory / "icons" / "icon.png").write_bytes(label)
        for client, label in ((self.client, b"first"), (second, b"second")):
            for url in ("/", "/static/icons/icon.png?v=2"):
                with self.subTest(label=label, url=url), client.get(url) as resp:
                    self.assertEqual(resp.get_data(), label)

    def test_root_resources_preserve_media_type_and_cache_policy(self):
        for name, mime in (("favicon.ico", "image/x-icon"),
                           ("manifest.webmanifest", "application/manifest+json"),
                           ("sw.js", "application/javascript")):
            payload = name.encode()
            (self.root / name).write_bytes(payload)
            with self.subTest(name=name), self.client.get("/" + name) as resp:
                self.assertEqual(resp.status_code, 200)
                self.assertEqual(resp.mimetype, mime)
                self.assertEqual(resp.get_data(), payload)
                if name == "sw.js":
                    self.assertEqual(resp.headers["Service-Worker-Allowed"], "/")
                    self.assertTrue(resp.cache_control.no_cache)
                else:
                    self.assertEqual(resp.cache_control.max_age, 86400)

    def test_static_files_support_conditional_requests_like_flask(self):
        (self.root / "app.js").write_bytes(b"const ready = true")
        with self.client.get("/builtin/app.js") as builtin:
            etag = builtin.headers["ETag"]
        with self.client.get("/static/app.js?v=1", headers={"If-None-Match": etag}) as resp:
            self.assertEqual(resp.status_code, 304)
            self.assertEqual(resp.get_data(), b"")

    def test_missing_files_are_not_replaced_by_another_page(self):
        for url in ("/", "/static/app.js", "/favicon.ico", "/manifest.webmanifest", "/sw.js"):
            with self.subTest(url=url), self.client.get(url) as resp:
                self.assertEqual(resp.status_code, 404)
        self.assertEqual(self.client.get("/api/version").get_json()["frontend"], "")
