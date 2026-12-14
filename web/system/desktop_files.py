"""本机文件选择对话框与系统回收站。"""

from __future__ import annotations

import os

from utils import proc


def _ps_dialog_preamble() -> str:
    """弹系统对话框的 PowerShell 公共前缀:
    ① 输出统一 UTF-8 —— 中文路径经 GBK 控制台回传会乱码;
    ② 造一个「父窗口 = 当前前台窗口(也就是浏览器)」的 IWin32Window。系统对话框若没有
       父窗口, Windows 的前台锁定会让它出现在当前前台窗口**后面** —— 用户看到的就是
       「点了导入, 弹窗跑到浏览器后面去了」。给了 owner, 对话框
       必定画在 owner 之上; Add-Type 失败(极端环境)时 $owner 为 $null, 退回无主对话框。"""
    return (
        "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false;"
        "Add-Type -AssemblyName System.Windows.Forms;"
        "$owner = $null;"
        "try {"
        " Add-Type -TypeDefinition 'using System;"
        "using System.Runtime.InteropServices;"
        "using System.Windows.Forms;"
        "public class FgOwner : IWin32Window {"
        "  [DllImport(\"user32.dll\")] static extern IntPtr GetForegroundWindow();"
        "  public IntPtr Handle { get { return GetForegroundWindow(); } }"
        "}' -ReferencedAssemblies 'System.Windows.Forms','System.Drawing','System'"
        " -ErrorAction Stop;"
        " $owner = New-Object FgOwner"
        "} catch { $owner = $null }"
    )


def _run_ps_dialog(ps: str) -> "list[str]":
    """跑一段弹对话框的 PowerShell, 返回它打印的行 (每行一项, 已去空白)。"""
    if os.name != "nt":
        return []
    try:
        p = proc.run(
            ["powershell", "-NoProfile", "-STA", "-Command", ps],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=300)
    except Exception:
        return []
    return [ln.strip() for ln in (p.stdout or "").splitlines() if ln.strip()]


def pick_folder_dialog() -> "str | None":
    """弹出系统原生文件夹选择框, 返回所选路径 (取消/失败返回 None)。

    用 PowerShell + .NET 的 FolderBrowserDialog, **不用 Python tkinter** ——
    Tk 在非主线程创建/销毁会触发 tcl86t.dll abort 让进程无声消失
    (build.spec 注释与 T52 用例已明确禁用 tkinter)。
    该调用发生在 Flask 请求线程, 会阻塞到用户选完或超时(300s)。"""
    lines = _run_ps_dialog(
        _ps_dialog_preamble()
        + "$d = New-Object System.Windows.Forms.FolderBrowserDialog;"
        "$d.Description = '\u9009\u62e9\u8981\u5bfc\u5165\u56fe\u5e93\u7684\u6587\u4ef6\u5939"
        "\uff08\u5176\u4e2d\u7684\u56fe\u7247\u4f1a\u8fdb\u56fe\u5e93\uff0c\u539f\u6587\u4ef6"
        "\u9001\u56de\u6536\u7ad9\uff09';"
        "$d.ShowNewFolderButton = $false;"
        "$r = if ($owner) { $d.ShowDialog($owner) } else { $d.ShowDialog() };"
        "if ($r -eq [System.Windows.Forms.DialogResult]::OK)"
        " { [Console]::Out.Write($d.SelectedPath) }"
    )
    return lines[0] if lines else None


def pick_files_dialog() -> "list[str]":
    """弹系统原生「打开文件」框 (可多选图片), 返回所选文件的绝对路径列表。

    为什么要两个入口: Windows 的通用对话框一次只能「选多张文件」或「选一个文件夹」,
    没有二者合一的形态 —— 所以前端给两个按钮, 各自走各自的对话框。"""
    return _run_ps_dialog(
        _ps_dialog_preamble()
        + "$d = New-Object System.Windows.Forms.OpenFileDialog;"
        "$d.Title = '\u9009\u62e9\u8981\u5bfc\u5165\u56fe\u5e93\u7684\u56fe\u7247"
        "\uff08\u53ef\u591a\u9009\uff09';"
        "$d.Multiselect = $true;"
        "$d.Filter = '\u56fe\u7247\u6587\u4ef6|*.jpg;*.jpeg;*.png;*.webp;*.gif|"
        "\u6240\u6709\u6587\u4ef6|*.*';"
        "$r = if ($owner) { $d.ShowDialog($owner) } else { $d.ShowDialog() };"
        "if ($r -eq [System.Windows.Forms.DialogResult]::OK)"
        " { foreach ($f in $d.FileNames) { [Console]::Out.Write($f + \"`n\") } }"
    )


def recycle_files(paths: "list[str]") -> "tuple[int, list[str]]":
    """把文件送进 Windows **回收站** (可恢复), 返回 (成功数, 失败的路径列表)。

    为什么不用 shutil.move / os.remove :
    导入是「把图片搬进图库」, 但硬移动/删除是不可逆的 —— 用户误选一个文件夹就再也找不回。
    改成「先复制入库 → 成功后才把源文件送回收站」, 效果仍是搬动, 但随时能从回收站还原。
    整批一次调用(用临时清单文件传路径), 几百张也只有一个 PowerShell 进程的启动开销。
    非 Windows 或调用整体失败 → 返回全部失败, 调用方只报告, 绝不因此回滚已入库的文件。"""
    paths = [str(p) for p in (paths or []) if str(p or "").strip()]
    if os.name != "nt" or not paths:
        return 0, paths
    import tempfile as _tf
    lst = None
    try:
        fd, lst = _tf.mkstemp(prefix="pixiv_recycle_", suffix=".txt")
        os.close(fd)
        with open(lst, "w", encoding="utf-8") as f:
            f.write("\n".join(paths))
        ps = (
            "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false;"
            "Add-Type -AssemblyName Microsoft.VisualBasic;"
            "$ok = 0; $bad = @();"
            "foreach ($p in [System.IO.File]::ReadAllLines($env:PIXIV_RECYCLE_LIST,"
            " [System.Text.Encoding]::UTF8)) {"
            " if (-not $p) { continue }"
            " try {"
            "  if (Test-Path -LiteralPath $p) {"
            "   [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p,"
            " 'OnlyErrorDialogs', 'SendToRecycleBin')"
            "  }"
            "  $ok++"
            " } catch { $bad += $p }"
            "};"
            "[Console]::Out.Write(\"$ok`n\");"
            "foreach ($b in $bad) { [Console]::Out.Write($b + \"`n\") }"
        )
        env = dict(os.environ, PIXIV_RECYCLE_LIST=str(lst))
        p = proc.run(
            ["powershell", "-NoProfile", "-STA", "-Command", ps],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=600, env=env)
        out = [ln.strip() for ln in (p.stdout or "").splitlines()]
        n = int(out[0]) if out and out[0].isdigit() else 0
        bad = [x for x in out[1:] if x]
        # 非零退出/无输出/成功数不足都算失败: 调用方据此保留「待回收」状态
        if p.returncode not in (0, None):
            if not bad:
                bad = list(paths) or [f"回收站处理失败（退出码 {p.returncode}）"]
            n = 0
        elif n < len(paths):
            missing = [x for x in paths if x not in bad]
            if missing and not bad:
                bad = missing
        return n, bad
    except Exception:
        return 0, paths
    finally:
        if lst:
            try:
                os.unlink(lst)
            except OSError:
                pass
