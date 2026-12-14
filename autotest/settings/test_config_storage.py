"""用同一份临时 user.json 验证并发合并和写入失败保护。"""
import json
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from utils import config, paths


class ConfigStorageTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(paths, "writable_root", return_value=root))
        self.file = paths.user_config_path()
        self.initial = {"paths": {"img_subdir": "临时图库"}, "web": {"port": 1234}}
        self.file.write_text(json.dumps(self.initial, ensure_ascii=False), encoding="utf-8-sig")
        self.before = self.file.read_bytes()

    def test_bom_and_unrelated_sections_survive(self):
        config.save_user_config({"web": {"mobile_enabled": False}})
        saved = json.loads(self.file.read_text(encoding="utf-8"))
        self.assertEqual(saved["paths"], self.initial["paths"])
        self.assertEqual(saved["web"], {"port": 1234, "mobile_enabled": False})
        self.assertEqual(set(saved), {"paths", "web"})

    def test_simultaneous_edits_do_not_lose_sibling_keys(self):
        barrier = threading.Barrier(8, timeout=10)

        def save(index):
            barrier.wait()
            config.save_user_config({"options": {str(index): index}})

        with ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(save, range(8)))
        self.assertEqual(config.load_config()["options"], {str(i): i for i in range(8)})
        self.assertEqual(config.load_config()["paths"]["img_subdir"], "临时图库")

    def test_invalid_file_cannot_be_overwritten_by_a_partial_update(self):
        for raw in (b'{"paths":', b'[]', b'null', b'\xff'):
            with self.subTest(raw=raw):
                self.file.write_bytes(raw)
                with self.assertRaises(ValueError):
                    config.save_user_config({"launcher": {"tray_enabled": True}})
                self.assertEqual(self.file.read_bytes(), raw)

    def test_unreadable_file_is_not_treated_as_empty(self):
        with patch("builtins.open", side_effect=PermissionError("受限")):
            with self.assertRaises(PermissionError):
                config.save_user_config({"launcher": {"tray_enabled": True}})
        self.assertEqual(self.file.read_bytes(), self.before)

    def test_serialization_failure_preserves_original(self):
        with self.assertRaises(TypeError):
            config.save_user_config({"unsupported": object()})
        self.assertEqual(self.file.read_bytes(), self.before)
        self.assertEqual(list(self.file.parent.iterdir()), [self.file])

    def test_failed_replacement_retains_original_and_allows_retry(self):
        with patch.object(config.os, "replace", side_effect=PermissionError("正在使用")) as replace:
            with self.assertRaises(PermissionError):
                config.save_user_config({"web": {"port": 2345}})
        temporary, destination = replace.call_args.args
        self.assertEqual(destination, self.file)
        self.assertEqual(Path(temporary).parent, self.file.parent)
        self.assertEqual(self.file.read_bytes(), self.before)
        self.assertFalse(Path(temporary).exists())
        config.save_user_config({"web": {"port": 2345}})
        self.assertEqual(config.load_config()["web"]["port"], 2345)


if __name__ == "__main__":
    unittest.main()
