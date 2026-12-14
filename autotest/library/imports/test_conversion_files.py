"""library_conversion_files 纯函数单元测试。"""
from __future__ import annotations

import unittest
from pathlib import Path
from unittest import mock

from PIL import Image

from autotest.tempdir import _SmokeTempDir
from web.library.imports import library_conversion_files as lcf


def _png(path: Path, mode: str, size=(4, 3), color=(255, 0, 0, 128)):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    im = Image.new(mode, size, color if mode != "RGB" else color[:3])
    im.save(str(path), "PNG")
    return path


class _Ctx:
    """临时目录 + 隔离的 paths.user_data；open_db 由夹具自身通过参数注入。"""

    def __init__(self):
        self.tmp = _SmokeTempDir()
        self.root = Path(self.tmp.name)
        self.img_root = self.root / "img"
        self.img_root.mkdir()
        self.rows = {}
        self.open_db = mock.Mock(side_effect=self._open_db)
        self._p1 = mock.patch.object(
            lcf.paths, "user_data", side_effect=lambda _name: str(self.img_root))

    def __enter__(self):
        self._p1.start()
        return self

    def __exit__(self, *exc):
        self._p1.stop()
        self.tmp.cleanup()
        return False

    def _open_db(self):
        rows = self.rows

        class _DB:
            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

            def get_page_conversion(self, aid, page):
                return rows.get((aid, page))

        return _DB()


class TestImageActualInfo(unittest.TestCase):
    def test_static_png(self):
        with _SmokeTempDir() as d:
            p = _png(Path(d) / "a.png", "RGBA")
            info = lcf.image_actual_info(p)
        self.assertEqual(info["actual_format"], "png")
        self.assertEqual(info["frames"], 1)
        self.assertTrue(info["static_png"])
        self.assertTrue(info["readable"])

    def test_unreadable(self):
        with _SmokeTempDir() as d:
            p = Path(d) / "bad.png"
            p.write_bytes(b"not an image")
            info = lcf.image_actual_info(p)
        self.assertFalse(info["readable"])
        self.assertFalse(info["static_png"])
        self.assertIsNone(info["actual_format"])
        self.assertIn("image_error", info)


class TestEncodeJpg(unittest.TestCase):
    def test_rgba_to_white_background(self):
        with _SmokeTempDir() as d:
            src = Path(d) / "a.png"
            im = Image.new("RGBA", (3, 2), (0, 0, 0, 0))
            im.paste((0, 0, 255, 255), (0, 0, 1, 1))
            im.save(str(src), "PNG")
            out = Path(d) / "sub" / "a.jpg"
            res = lcf.encode_jpg(src, 90, out)
            with Image.open(out) as chk:
                px = chk.convert("RGB").getpixel((2, 1))
        self.assertTrue(res["has_alpha"])
        self.assertEqual(res["background"], "white")
        self.assertEqual((res["width"], res["height"]), (3, 2))
        self.assertEqual(out.suffix, ".jpg")
        self.assertGreaterEqual(min(px), 245)

    def test_reject_multi_frame(self):
        with _SmokeTempDir() as d:
            src = Path(d) / "anim.png"
            frames = [Image.new("RGB", (2, 2), c) for c in ((255, 0, 0), (0, 255, 0))]
            frames[0].save(str(src), "PNG", save_all=True, append_images=frames[1:])
            with self.assertRaises(ValueError):
                lcf.encode_jpg(src, 90, Path(d) / "anim.jpg")

    def test_reject_non_png(self):
        with _SmokeTempDir() as d:
            src = Path(d) / "a.jpg"
            Image.new("RGB", (2, 2)).save(str(src), "JPEG")
            with self.assertRaises(ValueError):
                lcf.encode_jpg(src, 90, Path(d) / "b.jpg")


class TestJpgSourceIdentity(unittest.TestCase):
    def test_md5_matches_content(self):
        import hashlib
        with _SmokeTempDir() as d:
            p = Path(d) / "x.png"
            p.write_bytes(b"hello-identity")
            ident = lcf.jpg_source_identity(p)
        self.assertEqual(ident["source_md5"],
                         hashlib.md5(b"hello-identity").hexdigest())
        self.assertEqual(ident["source_size"], len(b"hello-identity"))
        self.assertTrue(ident["source_mtime_ns"])


class TestJpgConvertTargets(unittest.TestCase):
    def _config(self):
        return {"paths": {"img_subdir": "img"}}

    def test_success_returns_target(self):
        with _Ctx() as ctx:
            _png(ctx.img_root / "f" / "p1.png", "RGB")
            ctx.rows[("a1", 1)] = {"local_path": "f/p1.png",
                                   "current_format": "png"}
            rec, src, rel, target, err = lcf.jpg_convert_targets(
                "a1", 1, config=self._config(), open_db=ctx.open_db,
                image_actual_info=lcf.image_actual_info)
        self.assertIsNone(err)
        self.assertEqual(rel, "f/p1.jpg")
        self.assertEqual(target.name, "p1.jpg")
        self.assertEqual(src.name, "p1.png")

    def test_missing_page_and_missing_file(self):
        with _Ctx() as ctx:
            self.assertEqual(
                lcf.jpg_convert_targets("a1", 9, config=self._config(),
                                        open_db=ctx.open_db,
                                        image_actual_info=lcf.image_actual_info)[4][1],
                404)
            ctx.rows[("a1", 1)] = {"local_path": "f/none.png"}
            self.assertEqual(
                lcf.jpg_convert_targets("a1", 1, config=self._config(),
                                        open_db=ctx.open_db,
                                        image_actual_info=lcf.image_actual_info)[4][1],
                409)

    def test_already_jpg_and_conflict(self):
        with _Ctx() as ctx:
            _png(ctx.img_root / "f" / "p1.png", "RGB")
            ctx.rows[("a1", 1)] = {"local_path": "f/p1.png",
                                   "current_format": "jpeg"}
            err = lcf.jpg_convert_targets("a1", 1, config=self._config(),
                                          open_db=ctx.open_db,
                                          image_actual_info=lcf.image_actual_info)[4]
            self.assertIn("JPG", err[0])
            ctx.rows[("a1", 1)] = {"local_path": "f/p1.png",
                                   "current_format": "png"}
            (ctx.img_root / "f" / "p1.jpg").write_bytes(b"x")
            err = lcf.jpg_convert_targets("a1", 1, config=self._config(),
                                          open_db=ctx.open_db,
                                          image_actual_info=lcf.image_actual_info)[4]
            self.assertIn("冲突", err[0])

    def test_unsupported_via_injected_probe(self):
        with _Ctx() as ctx:
            _png(ctx.img_root / "f" / "p1.png", "RGB")
            ctx.rows[("a1", 1)] = {"local_path": "f/p1.png",
                                   "current_format": "png"}
            probe = mock.Mock(return_value={"static_png": False, "readable": True,
                                            "actual_format": "gif", "frames": 3})
            err = lcf.jpg_convert_targets("a1", 1, config=self._config(),
                                          open_db=ctx.open_db,
                                          image_actual_info=probe)[4]
        probe.assert_called_once()
        self.assertEqual(err[2]["frames"], 3)
        self.assertTrue(err[2]["unsupported_format"])


class TestRemoveIfIdentity(unittest.TestCase):
    def _identity(self, p: Path):
        from utils.hashutil import md5_of
        return md5_of(str(p)), p.stat().st_size

    def test_removes_when_identity_matches(self):
        with _SmokeTempDir() as d:
            p = Path(d) / "a.jpg"
            p.write_bytes(b"payload")
            md5, size = self._identity(p)
            self.assertTrue(lcf.remove_if_identity(p, md5, size))
            self.assertFalse(p.exists())

    def test_keeps_on_bad_params(self):
        with _SmokeTempDir() as d:
            p = Path(d) / "a.jpg"
            p.write_bytes(b"payload")
            md5, size = self._identity(p)
            self.assertFalse(lcf.remove_if_identity(p, "", size))
            self.assertFalse(lcf.remove_if_identity(p, md5, size + 1))
            self.assertFalse(lcf.remove_if_identity(p, "0" * 32, size))
            gone = Path(d) / "missing.jpg"
            self.assertFalse(lcf.remove_if_identity(gone, md5, size))
            self.assertTrue(p.exists())

    def test_keeps_new_file_when_swapped_before_unlink(self):
        with _SmokeTempDir() as d:
            target = Path(d) / "a.jpg"
            target.write_bytes(b"old-content")
            md5, size = self._identity(target)
            new_file = Path(d) / "new.jpg"
            new_file.write_bytes(b"new-content")  # 与 old-content 等长
            self.assertEqual(len(b"old-content"), len(b"new-content"))

            import utils.file_identity as fi
            real = fi.unlink_if_identity

            def swapping(path, expected, *a, **kw):
                # 转调真函数前把目标换成新文件
                new_file.replace(path)
                return real(path, expected, *a, **kw)

            with mock.patch.object(fi, "unlink_if_identity", side_effect=swapping) as spy:
                result = lcf.remove_if_identity(target, md5, size)
            spy.assert_called_once()
            self.assertFalse(result)
            self.assertTrue(target.exists())
            self.assertEqual(target.read_bytes(), b"new-content")


if __name__ == "__main__":
    unittest.main()
