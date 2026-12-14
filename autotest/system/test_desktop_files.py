"""桌面选择框 / 文件回收 / 应用内回收站物理层 的离线单测。

目标模块 web/system/desktop_files.py (由 web/server.py 513-697 迁出):
  _ps_dialog_preamble / _run_ps_dialog / pick_folder_dialog / pick_files_dialog /
  recycle_files, 以及 web/library/trash/library_trash_paths.py 的 trash_root / trash_abs / apply_rel_moves。

约束: 全部离线 —— 一律 mock desktop_files.proc.run 与 os.name, 绝不真正启动
PowerShell、绝不真实回收、绝不读写真实库账号/数据目录。
"""
from __future__ import annotations

import os
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from autotest.tempdir import _SmokeTempDir
from web.system import desktop_files as df
from web.library.trash import library_trash_paths as tpaths


def _fake_proc(stdout="", returncode=0):
    """伪造 subprocess.CompletedProcess 形态的返回值。"""
    return SimpleNamespace(stdout=stdout, stderr="", returncode=returncode)


class _Recorder:
    """记录 proc.run 的调用, 永不执行。"""

    def __init__(self, result):
        self.calls = []
        self._result = result

    def __call__(self, cmd, **kw):
        self.calls.append((cmd, kw))
        if isinstance(self._result, Exception):
            raise self._result
        return self._result


class PsDialogPreambleTest(unittest.TestCase):
    """_ps_dialog_preamble: 公共前缀内容 (无副作用, 纯字符串)。"""

    def test_preamble_contains_owner_gui_and_utf8(self):
        s = df._ps_dialog_preamble()
        self.assertIn("UTF8Encoding", s)
        self.assertIn("System.Windows.Forms", s)
        self.assertIn("IWin32Window", s)
        self.assertIn("GetForegroundWindow", s)
        # Add-Type 失败要降级成 $null owner, 不能抛出去
        self.assertIn("catch { $owner = $null }", s)


class RunPsDialogTest(unittest.TestCase):
    """_run_ps_dialog: 行切分/去空白 + 非 Windows 与异常返回空。"""

    def test_ok_splits_lines_and_strips_blank(self):
        rec = _Recorder(_fake_proc("  C:/a/b  \n\n D:/c.jpg \r\n"))
        with mock.patch.object(os, "name", "nt"), \
                mock.patch.object(df.proc, "run", rec):
            out = df._run_ps_dialog("dummy")
        self.assertEqual(out, ["C:/a/b", "D:/c.jpg"])
        self.assertEqual(len(rec.calls), 1)
        cmd, kw = rec.calls[0]
        self.assertEqual(cmd[:4], ["powershell", "-NoProfile", "-STA", "-Command"])
        self.assertEqual(cmd[4], "dummy")
        self.assertEqual(kw["timeout"], 300)
        self.assertEqual(kw["encoding"], "utf-8")

    def test_non_windows_returns_empty_without_spawning(self):
        rec = _Recorder(_fake_proc("X:/never"))
        with mock.patch.object(os, "name", "posix"), \
                mock.patch.object(df.proc, "run", rec):
            self.assertEqual(df._run_ps_dialog("dummy"), [])
        self.assertEqual(rec.calls, [], "非 Windows 不该启动进程")

    def test_exception_returns_empty(self):
        rec = _Recorder(RuntimeError("boom"))
        with mock.patch.object(os, "name", "nt"), \
                mock.patch.object(df.proc, "run", rec):
            self.assertEqual(df._run_ps_dialog("dummy"), [])


class PickDialogTest(unittest.TestCase):
    """pick_folder_dialog / pick_files_dialog: 取消=None/[], 成功取首行/全部行。"""

    def test_folder_ok_returns_first_line(self):
        rec = _Recorder(_fake_proc("D:/图库/新建 文件夹\n多余行\n"))
        with mock.patch.object(os, "name", "nt"), \
                mock.patch.object(df.proc, "run", rec):
            out = df.pick_folder_dialog()
        self.assertEqual(out, "D:/图库/新建 文件夹")
        self.assertIn("FolderBrowserDialog", rec.calls[0][0][4])
        self.assertIn("ShowNewFolderButton = $false", rec.calls[0][0][4])

    def test_folder_cancel_returns_none(self):
        rec = _Recorder(_fake_proc(""))
        with mock.patch.object(os, "name", "nt"), \
                mock.patch.object(df.proc, "run", rec):
            self.assertIsNone(df.pick_folder_dialog())

    def test_files_ok_returns_all_paths(self):
        stdout = "D:/图库/中文 名.jpg\nD:/图库/pic 2.png\n"
        rec = _Recorder(_fake_proc(stdout))
        with mock.patch.object(os, "name", "nt"), \
                mock.patch.object(df.proc, "run", rec):
            out = df.pick_files_dialog()
        self.assertEqual(out, ["D:/图库/中文 名.jpg", "D:/图库/pic 2.png"])
        self.assertIn("Multiselect = $true", rec.calls[0][0][4])

    def test_files_cancel_returns_empty(self):
        rec = _Recorder(_fake_proc(""))
        with mock.patch.object(os, "name", "nt"), \
                mock.patch.object(df.proc, "run", rec):
            self.assertEqual(df.pick_files_dialog(), [])


class RecycleFilesTest(unittest.TestCase):
    """recycle_files: 成功/部分失败/错误返回/异常 + 临时清单文件必定清理。"""

    def _run(self, paths, result):
        """跑 recycle_files, 同时记录 proc 看到的清单文件路径与内容。"""
        captured = {}

        def _run_recorder(cmd, **kw):
            env = kw.get("env") or {}
            lst = next((v for v in env.values()
                        if isinstance(v, str) and v.endswith(".txt")), None)
            captured["path"] = lst
            captured["exists_during_run"] = bool(lst) and Path(lst).is_file()
            captured["text"] = Path(lst).read_text(encoding="utf-8") if lst else ""
            captured["cmd"] = cmd
            return result

        with mock.patch.object(os, "name", "nt"), \
                mock.patch.object(df.proc, "run", _run_recorder):
            out = df.recycle_files(paths)
        return out, captured

    def test_all_ok_and_temp_list_cleaned(self):
        paths = ["D:/图库/中文 名.jpg", "D:/图库/b.png"]
        out, cap = self._run(paths, _fake_proc("2\n"))
        self.assertEqual(out, (2, []))
        self.assertTrue(cap["exists_during_run"], "清单文件应已写入并传给进程")
        self.assertEqual(cap["text"], "\n".join(paths))
        self.assertEqual(cap["cmd"][:4],
                         ["powershell", "-NoProfile", "-STA", "-Command"])
        self.assertFalse(Path(cap["path"]).exists(), "临时清单必须被清理")

    def test_partial_failure_reports_bad_paths(self):
        paths = ["D:/图库/中文 名.jpg", "D:/图库/b.png"]
        out, cap = self._run(paths, _fake_proc("1\nD:/图库/b.png\n"))
        self.assertEqual(out, (1, ["D:/图库/b.png"]))
        self.assertFalse(Path(cap["path"]).exists())

    def test_success_count_short_reports_missing_paths(self):
        paths = ["D:/图库/中文 名.jpg", "D:/图库/b.png", "D:/图库/c.png"]
        # 只报成功 1 条、无 bad 行 → 成功数不足, 应把未确认成功的路径列为失败
        out, cap = self._run(paths, _fake_proc("1\n"))
        self.assertEqual(out, (1, paths))
        self.assertFalse(Path(cap["path"]).exists())

    def test_exception_cleans_temp_list(self):
        paths = ["D:/图库/中文 名.jpg"]
        seen = {}

        def _boom(cmd, **kw):
            env = kw.get("env") or {}
            lst = next((v for v in env.values()
                        if isinstance(v, str) and v.endswith(".txt")), None)
            seen["path"] = lst
            seen["exists_during_run"] = bool(lst) and Path(lst).is_file()
            raise OSError("no ps")

        with mock.patch.object(os, "name", "nt"), \
                mock.patch.object(df.proc, "run", _boom):
            out = df.recycle_files(paths)
        self.assertEqual(out, (0, paths))
        self.assertTrue(seen["exists_during_run"], "异常前清单已写入")
        self.assertFalse(Path(seen["path"]).exists(), "异常路径也必须清理清单")

    def test_nonzero_exit_marks_all_failed_and_cleans(self):
        paths = ["D:/图库/中文 名.jpg"]
        out, cap = self._run(paths, _fake_proc("1\n", returncode=3))
        self.assertEqual(out, (0, paths))
        self.assertFalse(Path(cap["path"]).exists())

    def test_exception_returns_all_failed(self):
        paths = ["D:/图库/中文 名.jpg"]
        # proc 抛异常 → 整体失败, 不启动任何命令 (rec 会先读清单再抛)
        with mock.patch.object(os, "name", "nt"), \
                mock.patch.object(df.proc, "run", side_effect=OSError("no ps")):
            out = df.recycle_files(paths)
        self.assertEqual(out, (0, paths))

    def test_empty_or_blank_paths_short_circuit(self):
        rec = _Recorder(_fake_proc("0\n"))
        with mock.patch.object(os, "name", "nt"), \
                mock.patch.object(df.proc, "run", rec):
            self.assertEqual(df.recycle_files([]), (0, []))
            # 空白路径先被过滤掉, 所以过滤器清空后同样直接返回 (0, [])
            self.assertEqual(df.recycle_files(["", "  "]), (0, []))
        self.assertEqual(rec.calls, [], "空清单不该启动 PowerShell")


class TrashPathsTest(unittest.TestCase):
    """trash_root / trash_abs / apply_rel_moves —— 只在临时目录里动文件。"""

    def test_trash_root_uses_user_data_trash(self):
        with mock.patch.object(tpaths.paths, "user_data",
                               lambda name: f"C:/fake/{name}"):
            root = tpaths.trash_root()
        self.assertEqual(root, Path("C:/fake/trash"))

    def test_trash_abs_normalizes_backslash(self):
        with mock.patch.object(tpaths, "trash_root", lambda: Path("C:/fake/trash")):
            self.assertEqual(tpaths.trash_abs("a\\b\\c.jpg"),
                             Path("C:/fake/trash/a/b/c.jpg"))
            self.assertEqual(tpaths.trash_abs(""), Path("C:/fake/trash"))

    def test_apply_rel_moves_relative_move_and_no_overwrite(self):
        base = Path(self.enterContext(_SmokeTempDir())).resolve()
        src = base / "src"
        dst = base / "dst"
        (src / "中文 目录").mkdir(parents=True)
        (src / "中文 目录" / "图 1.jpg").write_bytes(b"A")
        (src / "b.png").write_bytes(b"B")
        (dst / "b.png").parent.mkdir(parents=True, exist_ok=True)
        (dst / "b.png").write_bytes(b"OLD")

        ok, bad = tpaths.apply_rel_moves(
            [("中文 目录\\图 1.jpg", "x/图 1.jpg"), ("b.png", "b.png")], src, dst)

        self.assertEqual(ok, 1)
        self.assertEqual(len(bad), 1)
        self.assertIn("目标已存在", bad[0])
        self.assertEqual((dst / "x" / "图 1.jpg").read_bytes(), b"A")
        self.assertFalse((src / "中文 目录" / "图 1.jpg").exists())
        self.assertEqual((dst / "b.png").read_bytes(), b"OLD", "不得覆盖已有目标")
        self.assertTrue((src / "b.png").is_file(), "未移动的源文件必须留在原处")

    def test_apply_rel_moves_missing_source_and_exception(self):
        base = Path(self.enterContext(_SmokeTempDir())).resolve()
        src = base / "src"
        dst = base / "dst"
        src.mkdir()
        ok, bad = tpaths.apply_rel_moves([("nope.jpg", "a/nope.jpg")], src, dst)
        self.assertEqual(ok, 0)
        self.assertEqual(len(bad), 1)
        self.assertIn("源文件不存在", bad[0])
        self.assertFalse((dst / "a").exists())

        # 替换 os.replace 抛错 → 归入失败描述, 不中断, 源文件仍在
        # 平台分别走 os.rename (Windows) / os.link (其余), 逐一对 mock
        (src / "c.jpg").write_bytes(b"C")
        with mock.patch.object(tpaths.os, "rename", side_effect=OSError("busy")), \
                mock.patch.object(tpaths.os, "link", side_effect=OSError("busy")):
            ok, bad = tpaths.apply_rel_moves([("c.jpg", "c.jpg")], src, dst)
        self.assertEqual(ok, 0)
        self.assertIn("c.jpg", bad[0])
        self.assertIn("busy", bad[0])
        self.assertTrue((src / "c.jpg").is_file())

    def test_apply_rel_moves_rejects_out_of_bounds_and_continues(self):
        base = Path(self.enterContext(_SmokeTempDir())).resolve()
        src = base / "src"
        dst = base / "dst"
        (src / "sub").mkdir(parents=True)
        (src / "good.jpg").write_bytes(b"G")
        (src / "sub" / "ok.jpg").write_bytes(b"S")
        dst.mkdir()
        outside = base / "outside"
        outside.mkdir()
        if os.name == "nt":
            # Windows 联接不要求开启开发者模式。
            import _winapi
            _winapi.CreateJunction(str(outside), str(dst / "sym"))
        else:
            (dst / "sym").symlink_to(outside, target_is_directory=True)
        # 顺序: 越界项在前, 同批正常文件必须在后面继续成功
        moves = [
            ("good.jpg", "../escape/x.jpg"),
            ("good.jpg", str(outside / "absolute.jpg")),
            ("good.jpg", "a/../../escape2.jpg"),
            ("good.jpg", "sym/x.jpg"),
            ("sub\\ok.jpg", "nested/ok.jpg"),
        ]
        ok, bad = tpaths.apply_rel_moves(moves, src, dst)
        self.assertEqual(ok, 1)
        self.assertEqual(len(bad), 4)
        self.assertEqual((dst / "nested" / "ok.jpg").read_bytes(), b"S")
        self.assertFalse((src / "sub" / "ok.jpg").exists())
        self.assertEqual((src / "good.jpg").read_bytes(), b"G")
        self.assertFalse((base / "escape").exists())
        self.assertFalse((base / "escape2.jpg").exists())
        self.assertEqual(list(outside.iterdir()), [])

    def test_apply_rel_moves_target_created_before_move_not_overwritten(self):
        base = Path(self.enterContext(_SmokeTempDir())).resolve()
        src = base / "src"
        dst = base / "dst"
        src.mkdir()
        (src / "race.jpg").write_bytes(b"NEW")
        (src / "fine.jpg").write_bytes(b"F")
        target = dst / "race.jpg"
        names = ("rename",) if tpaths.os.name == "nt" else ("link",)
        real = {n: getattr(os, n) for n in names}
        called = []

        def sneak(name):
            fn = real[name]

            def _wrapped(a, b, *args, **kw):
                if Path(b) == target and not target.exists():
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(b"PRE")
                    called.append(name)
                return fn(a, b, *args, **kw)

            return _wrapped

        with mock.patch.object(tpaths.os, names[0], side_effect=sneak(names[0])):
            ok, bad = tpaths.apply_rel_moves(
                [("race.jpg", "race.jpg"), ("fine.jpg", "fine.jpg")], src, dst)
        self.assertEqual(called, list(names))
        self.assertEqual(ok, 1)
        self.assertEqual(len(bad), 1)
        self.assertEqual(target.read_bytes(), b"PRE", "抢先创建的目标不得被覆盖")
        self.assertEqual((src / "race.jpg").read_bytes(), b"NEW")
        self.assertEqual((dst / "fine.jpg").read_bytes(), b"F")
        self.assertFalse((src / "fine.jpg").exists())


class ServerAliasTest(unittest.TestCase):
    """server 保留旧名别名 (只校验指向, 不触发任何网络/库访问)。"""

    def test_server_aliases_point_to_desktop_files(self):
        from web import server
        self.assertIs(server._pick_folder_dialog, df.pick_folder_dialog)
        self.assertIs(server._pick_files_dialog, df.pick_files_dialog)
        self.assertIs(server._recycle_files, df.recycle_files)


if __name__ == "__main__":
    unittest.main()
