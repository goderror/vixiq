"""用合成图片验证分级、单图显示及核验字节与最终响应的一致性。"""
import io
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from PIL import Image

from utils import paths
from web.media import thumb_cache
from web.media.media_safety import MediaSafety


def _png(rgb, size=(8, 8)):
    buf = io.BytesIO()
    Image.new("RGB", size, rgb).save(buf, format="PNG")
    return buf.getvalue()


def _bmp(rgb, size=(8, 8)):
    buf = io.BytesIO()
    Image.new("RGB", size, rgb).save(buf, format="BMP")
    return buf.getvalue()


class TestMediaSafety(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(paths, "data_root", return_value=self.root))
        self.load_config = Mock(return_value={"safemode": {"enabled": True}})
        self.content_check = Mock(return_value={"status": "unavailable"})
        self.media = MediaSafety(
            load_config=self.load_config,
            get_config=lambda: {"paths": {"img_subdir": "img"}},
            db=Mock(side_effect=OSError("模拟数据库不可用")),
            content_check=self.content_check,
            wall_artwork_meta=Mock(return_value={}),
            trash_root=lambda: self.root / "trash",
        )

    def test_safemode_toggle_effect_saved(self):
        s = self.media
        self.assertTrue(s.safemode_on())
        self.load_config.return_value = {"safemode": {"enabled": False}}
        self.assertFalse(s.safemode_on())
        self.load_config.return_value = {"safemode": {"enabled": True}}
        self.assertTrue(s.safemode_on())
        self.assertEqual(self.load_config.call_count, 3)

    def test_unreadable_reveal_still_placeholder(self):
        missing = self.root / "nope.png"
        resp = self.media.safe_media_response(missing, "wall", "x", False, reveal=True)
        self.content_check.assert_called_once_with(missing, need_data=True)
        self.assertEqual(resp.mimetype, "image/svg+xml")
        self.assertEqual(resp.headers.get("Cache-Control"), "no-store")

    def test_png_returns_verified_bytes_not_disk(self):
        s = self.media
        fp = self.root / "pic.png"
        verified = _png((255, 0, 0))
        fp.write_bytes(_png((0, 255, 0)))
        resp = s._media_bytes_response(fp, verified)
        self.assertEqual(resp.mimetype, "image/png")
        data = resp.get_data()
        self.assertEqual(data, verified)
        self.assertNotEqual(data, fp.read_bytes())

    def test_bmp_transcode_keeps_verified_same_size(self):
        s = self.media
        fp = self.root / "art.bmp"
        verified = _bmp((10, 20, 30), (8, 8))
        fp.write_bytes(_bmp((200, 100, 50), (8, 8)))
        resp = s._media_bytes_response(fp, verified)
        self.assertEqual(resp.mimetype, "image/jpeg")
        data = resp.get_data()
        self.assertTrue(data.startswith(b"\xff\xd8"), "expected JPEG SOI")
        with Image.open(io.BytesIO(data)) as out:
            self.assertEqual(out.format, "JPEG")
            self.assertEqual(out.size, (8, 8))
            for actual, expected in zip(out.convert("RGB").getpixel((0, 0)), (10, 20, 30)):
                self.assertAlmostEqual(actual, expected, delta=3)

    def test_decode_failure_bad_bmp_placeholder(self):
        s = self.media
        fp = self.root / "bad.bmp"
        bad = b"BM" + b"\x00" * 40
        fp.write_bytes(bad)
        resp = s._media_bytes_response(fp, bad)
        self.assertEqual(resp.mimetype, "image/svg+xml")
        self.assertEqual(resp.headers.get("Cache-Control"), "no-store")

    def test_branch_read_errors_placeholder(self):
        for root_key in ("wall", "trash", "img"):
            fp = self.root / root_key / "x.png"
            with self.subTest(root=root_key):
                self.content_check.reset_mock()
                resp = self.media.safe_media_response(fp, root_key, fp.name, False)
                self.content_check.assert_called_once_with(fp, need_data=True)
                self.assertEqual(resp.mimetype, "image/svg+xml")
                self.assertEqual(resp.headers.get("Cache-Control"), "no-store")

    def test_reveal_grants_only_explicit_verified_access(self):
        s = self.media
        fp = self.root / "wall" / "x.bmp"
        fp.parent.mkdir()
        verified = _bmp((10, 20, 30))
        fp.write_bytes(_bmp((200, 100, 50)))
        self.content_check.return_value = {
            "status": "ok",
            "md5": "abc",
            "data": verified,
        }
        resp = s.safe_media_response(fp, "wall", fp.name, False, reveal=True)
        self.assertEqual(resp.mimetype, "image/jpeg")
        self.content_check.assert_called_once_with(fp, need_data=True)
        resp2 = s.safe_media_response(fp, "wall", fp.name, False)
        self.assertEqual(resp2.mimetype, "image/svg+xml")
        self.assertEqual(resp2.headers.get("Cache-Control"), "no-store")

    def test_media_release_ok_requires_token_and_check(self):
        s = self.media
        fp = self.root / "wall" / "r.png"
        fp.parent.mkdir()
        self.content_check.reset_mock()
        self.assertFalse(s.media_release_ok(fp, ""))
        self.content_check.assert_not_called()
        self.content_check.return_value = {"status": "ok", "md5": "m", "data": b"x"}
        self.assertTrue(s.media_release_ok(fp, "t"))
        self.content_check.assert_called_once_with(fp, token="t")
        self.content_check.reset_mock()
        self.content_check.return_value = {"status": "unavailable"}
        self.assertFalse(s.media_release_ok(fp, "t"))
        self.content_check.assert_called_once_with(fp, token="t")

    def test_changed_wallpaper_cannot_use_cached_thumbnail(self):
        fp = self.root / "x.png"
        row = {"change_token": "old", "md5": "abc"}
        with patch.object(MediaSafety, "_wall_index_row", return_value=row), \
                patch.object(thumb_cache, "_thumb_cache_path") as cache:
            reply = self.media.safe_media_response(fp, "wall", fp.name, True)
        self.content_check.assert_called_once_with(fp, token="old")
        cache.assert_not_called()
        self.assertEqual(reply.mimetype, "image/svg+xml")

    def test_library_thumbnail_uses_only_verified_data_and_rating(self):
        fp = self.root / "img" / "x.png"
        fp.parent.mkdir()
        fp.write_bytes(_png((0, 0, 255)))
        verified = _png((255, 0, 0))
        self.content_check.return_value = {"status": "ok", "md5": "abc", "data": verified}
        for rating in (None, 1, 0):
            with self.subTest(rating=rating), \
                    patch.object(MediaSafety, "_library_media_rating", return_value=rating) as classify:
                reply = self.media.safe_media_response(fp, "img", fp.name, True)
                classify.assert_called_once_with(fp.name, "abc")
                if rating == 0:
                    self.assertEqual(reply.mimetype, "image/jpeg")
                    with Image.open(io.BytesIO(reply.get_data())) as thumb:
                        r, _, b = thumb.getpixel((0, 0))
                        self.assertGreater(r, 240)
                        self.assertLess(b, 15)
                else:
                    self.assertEqual(reply.mimetype, "image/svg+xml")

    def test_mask_response_static(self):
        resp = self.media._media_mask_response()
        self.assertEqual(resp.mimetype, "image/svg+xml")
        self.assertEqual(resp.headers.get("Cache-Control"), "no-store")


if __name__ == "__main__":
    unittest.main()
