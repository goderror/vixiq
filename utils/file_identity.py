"""文件对象身份: 按实际打开的对象核验/删除, 以及不覆盖提交。

用途 (重下修复回滚 / 跨格式撤销):
  - 路径随时可能被另一操作换成同名新文件; 只在路径上做「检查后再删/替换」会误伤。
  - Windows 下用 CreateFileW 拿句柄, GetFileInformationByHandle 比对
    (卷序列号 + 文件索引 + 大小 + mtime), 再用 SetFileInformationByHandle 删除
    **句柄指向的对象**; 即使路径在打开后被 os.replace 换掉, 也不会误删新文件。
  - 恢复提交用 rename_no_overwrite: 目标已存在时直接失败, 绝不覆盖。
"""
from __future__ import annotations

import os
from pathlib import Path

_WIN_API = None


def win_api() -> dict:
    """惰性准备 CreateFileW / GetFileInformationByHandle / SetFileInformationByHandle。"""
    global _WIN_API
    if _WIN_API is not None:
        return _WIN_API
    import ctypes
    from ctypes import wintypes

    class _BY_HANDLE_FILE_INFORMATION(ctypes.Structure):
        _fields_ = [
            ("dwFileAttributes", wintypes.DWORD),
            ("ftCreationTime", wintypes.FILETIME),
            ("ftLastAccessTime", wintypes.FILETIME),
            ("ftLastWriteTime", wintypes.FILETIME),
            ("dwVolumeSerialNumber", wintypes.DWORD),
            ("nFileSizeHigh", wintypes.DWORD),
            ("nFileSizeLow", wintypes.DWORD),
            ("nNumberOfLinks", wintypes.DWORD),
            ("nFileIndexHigh", wintypes.DWORD),
            ("nFileIndexLow", wintypes.DWORD),
        ]

    class _FILE_DISPOSITION_INFO(ctypes.Structure):
        _fields_ = [("DeleteFile", wintypes.BOOL)]

    class _FILE_BASIC_INFO(ctypes.Structure):
        _fields_ = [
            ("CreationTime", ctypes.c_longlong),
            ("LastAccessTime", ctypes.c_longlong),
            ("LastWriteTime", ctypes.c_longlong),
            ("ChangeTime", ctypes.c_longlong),
            ("FileAttributes", wintypes.DWORD),
        ]

    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    create = k32.CreateFileW
    create.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
                       wintypes.LPVOID, wintypes.DWORD, wintypes.DWORD,
                       wintypes.HANDLE]
    create.restype = wintypes.HANDLE
    info = k32.GetFileInformationByHandle
    info.argtypes = [wintypes.HANDLE, ctypes.POINTER(_BY_HANDLE_FILE_INFORMATION)]
    info.restype = wintypes.BOOL
    dispose = k32.SetFileInformationByHandle
    dispose.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p,
                        wintypes.DWORD]
    dispose.restype = wintypes.BOOL
    readfile = k32.ReadFile
    readfile.argtypes = [wintypes.HANDLE, wintypes.LPVOID, wintypes.DWORD,
                         ctypes.POINTER(wintypes.DWORD), wintypes.LPVOID]
    readfile.restype = wintypes.BOOL
    ioctl = k32.DeviceIoControl
    ioctl.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPVOID,
                      wintypes.DWORD, wintypes.LPVOID, wintypes.DWORD,
                      ctypes.POINTER(wintypes.DWORD), wintypes.LPVOID]
    ioctl.restype = wintypes.BOOL
    getinfo = k32.GetFileInformationByHandleEx
    getinfo.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p,
                        wintypes.DWORD]
    getinfo.restype = wintypes.BOOL
    close = k32.CloseHandle
    close.argtypes = [wintypes.HANDLE]
    close.restype = wintypes.BOOL
    _WIN_API = {
        "ctypes": ctypes, "wintypes": wintypes,
        "BY_HANDLE_FILE_INFORMATION": _BY_HANDLE_FILE_INFORMATION,
        "FILE_DISPOSITION_INFO_STRUCT": _FILE_DISPOSITION_INFO,
        "FILE_BASIC_INFO_STRUCT": _FILE_BASIC_INFO,
        "CreateFileW": create, "GetFileInformationByHandle": info,
        "GetFileInformationByHandleEx": getinfo, "ReadFile": readfile,
        "DeviceIoControl": ioctl,
        "SetFileInformationByHandle": dispose, "CloseHandle": close,
        "GENERIC_READ": 0x80000000, "GENERIC_WRITE": 0x40000000,
        "DELETE": 0x00010000,
        "FILE_SHARE_READ": 0x1, "FILE_SHARE_WRITE": 0x2,
        "FILE_SHARE_DELETE": 0x4, "OPEN_EXISTING": 3,
        "FILE_ATTRIBUTE_NORMAL": 0x80, "FileDispositionInfo": 4,
        "FileBasicInfo": 0,
        "FSCTL_READ_FILE_USN_DATA": 0x000900EB,
        "INVALID_HANDLE_VALUE": ctypes.c_void_p(-1).value,
    }
    return _WIN_API


def _md5_handle(handle, api) -> str:
    """从已打开的句柄读实际内容算 MD5 (不经过路径, 不受其后替换影响)。"""
    import hashlib
    ct = api["ctypes"]
    wt = api["wintypes"]
    h = hashlib.md5()
    buf = ct.create_string_buffer(1024 * 1024)
    while True:
        got = wt.DWORD(0)
        if not api["ReadFile"](handle, buf, len(buf), ct.byref(got), None):
            return ""
        if got.value == 0:
            break
        h.update(buf.raw[:got.value])
    return h.hexdigest()


def _handle_token(handle, api) -> str:
    """从已打开句柄读 ``ChangeTime:USN`` (拿不到返回空串)。"""
    import struct
    ct = api["ctypes"]
    wt = api["wintypes"]
    basic = api["FILE_BASIC_INFO_STRUCT"]()
    if not api["GetFileInformationByHandleEx"](
            handle, api["FileBasicInfo"], ct.byref(basic), ct.sizeof(basic)):
        return ""
    buf = ct.create_string_buffer(256)
    got = wt.DWORD(0)
    ok = api["DeviceIoControl"](
        handle, api["FSCTL_READ_FILE_USN_DATA"], None, 0, buf, 256,
        ct.byref(got), None)
    if not ok or got.value < 32:
        return ""
    usn = struct.unpack_from("<q", buf.raw, 24)[0]
    return f"{int(basic.ChangeTime)}:{int(usn)}"


class content_guard:
    """用拒绝写共享的句柄复核令牌, 并保持句柄到 ``with`` 结束。

    供「核验结果提交」使用: 复核后到数据库事务结束前一直持有句柄,
    其它进程无法原地改写文件, 关闭「检查后、提交前」的时序窗口。
    ``__enter__`` 返回与 :func:`content_check` 相同的状态字段 (不含 data)。
    """

    def __init__(self, path: "str | Path", *, token: str = ""):
        self.path = Path(str(path))
        self.token = str(token or "")
        self._handle = None
        self._api = None
        self.info = {"status": "unknown", "token": "", "md5": "",
                     "data": None, "reason": ""}

    def __enter__(self) -> dict:
        out = self.info
        if os.name != "nt":
            out.update(status="unknown", reason="平台无法持有稳定句柄")
            return out
        api = win_api()
        handle = api["CreateFileW"](
            str(self.path), api["GENERIC_READ"],
            # 提交期间不允许其它进程写、删除或改名: 冻结路径与内容身份。
            api["FILE_SHARE_READ"],
            None, api["OPEN_EXISTING"], api["FILE_ATTRIBUTE_NORMAL"], None)
        if not handle or handle == api["INVALID_HANDLE_VALUE"]:
            err = api["ctypes"].get_last_error()
            if err in (2, 3):
                out.update(status="missing", reason="文件不存在")
            elif err == 32:
                out.update(status="blocked", reason="文件正在写入/被占用")
            else:
                out.update(status="blocked", reason=f"无法打开文件（WinError {err}）")
            return out
        self._handle = handle
        self._api = api
        tok = _handle_token(handle, api)
        out["token"] = tok
        if not tok:
            out.update(status="unknown", reason="拿不到变更令牌")
        elif self.token and tok != self.token:
            out.update(status="changed", reason="文件令牌已变化")
        else:
            out.update(status="ok")
        return out

    def __exit__(self, exc_type, exc, tb) -> bool:
        if self._handle is not None:
            try:
                self._api["CloseHandle"](self._handle)
            finally:
                self._handle = None
        return False

    def current_token(self) -> str:
        """在仍持有的同一句柄上重读令牌 (句柄已关闭则返回空串)。"""
        if self._handle is None:
            return ""
        return _handle_token(self._handle, self._api)


def content_check(path: "str | Path", *, token: str = "", md5: str = "",
                  need_data: bool = False) -> "dict":
    """在**拒绝写共享**的句柄上核验实际内容, 供安全模式放行/发图前使用。

    返回 ``{"status", "token", "md5", "data", "reason"}``:
      - ok: 句柄可稳定打开, 且（给了期望值时）令牌/内容与期望一致;
      - blocked: 有写入句柄占用/无法打开, 拿不到稳定文件对象;
      - changed: 当前句柄对象的令牌或内容已与期望不同;
      - missing: 文件不存在;
      - unknown: 平台无法给出可靠令牌。
    ``data`` 仅在 ``need_data=True`` 时返回, 且就是本次核验过的字节 (发图应与它绑定)。
    """
    import hashlib
    from pathlib import Path as _P

    exp_token = str(token or "")
    exp_md5 = str(md5 or "").strip().lower()
    out = {"status": "unknown", "token": "", "md5": "", "data": None,
           "reason": ""}
    path = _P(str(path))
    if os.name != "nt":
        # 非 Windows 退路: 无共享模式保护, 只能读后比对内容
        try:
            data = path.read_bytes()
        except FileNotFoundError:
            out.update(status="missing", reason="文件不存在")
            return out
        except OSError as e:
            out.update(status="blocked", reason=f"无法读取：{e}")
            return out
        digest = hashlib.md5(data).hexdigest()
        out.update(token="", md5=digest, data=data if need_data else None)
        if exp_md5 and digest != exp_md5:
            out.update(status="changed", reason="内容已变化")
            return out
        if exp_token:
            out.update(status="unknown", reason="平台无法提供变更令牌")
            return out
        out.update(status="ok")
        return out
    api = win_api()
    ct = api["ctypes"]
    handle = api["CreateFileW"](
        str(path), api["GENERIC_READ"],
        # 只允许别人读/删除, 不允许写: 核验与发图期间内容不会被改写。
        api["FILE_SHARE_READ"] | api["FILE_SHARE_DELETE"],
        None, api["OPEN_EXISTING"], api["FILE_ATTRIBUTE_NORMAL"], None)
    if not handle or handle == api["INVALID_HANDLE_VALUE"]:
        err = ct.get_last_error()
        if err in (2, 3):
            out.update(status="missing", reason="文件不存在")
        elif err == 32:
            out.update(status="blocked", reason="文件正在写入/被占用")
        else:
            out.update(status="blocked", reason=f"无法打开文件（WinError {err}）")
        return out
    try:
        tok = _handle_token(handle, api)
        out["token"] = tok
        if exp_token and not tok:
            out.update(status="unknown", reason="拿不到变更令牌")
            return out
        if exp_token and tok != exp_token:
            out.update(status="changed", reason="文件令牌已变化")
            return out
        if not exp_md5 and not need_data:
            out.update(status="ok" if (tok or not exp_token) else "unknown")
            return out
        h = hashlib.md5()
        chunks = []
        buf = ct.create_string_buffer(1024 * 1024)
        while True:
            got = api["wintypes"].DWORD(0)
            if not api["ReadFile"](handle, buf, len(buf), ct.byref(got), None):
                out.update(status="blocked", reason="读取失败")
                return out
            if got.value == 0:
                break
            chunk = buf.raw[:got.value]
            h.update(chunk)
            if need_data:
                chunks.append(chunk)
        digest = h.hexdigest()
        out["md5"] = digest
        if need_data:
            out["data"] = b"".join(chunks)
        if exp_md5 and digest != exp_md5:
            out.update(status="changed", reason="内容已变化")
            return out
        out.update(status="ok")
        return out
    finally:
        api["CloseHandle"](handle)


def file_identity(path: "str | Path") -> "dict | None":
    """当前路径指向的文件对象身份; 读不到返回 None。"""
    try:
        st = os.stat(str(path))
    except OSError:
        return None
    return {"size": int(st.st_size),
            "mtime_ns": int(getattr(st, "st_mtime_ns", 0) or 0),
            "ino": int(getattr(st, "st_ino", 0) or 0),
            "dev": int(getattr(st, "st_dev", 0) or 0)}


def same_identity(a: "dict | None", b: "dict | None") -> bool:
    if not a or not b:
        return False
    return (int(a.get("size", -1)) == int(b.get("size", -1))
            and int(a.get("mtime_ns", -1)) == int(b.get("mtime_ns", -1))
            and int(a.get("ino", -1)) == int(b.get("ino", -1))
            and (int(a.get("dev", -1)) & 0xFFFFFFFF)
            == (int(b.get("dev", -1)) & 0xFFFFFFFF))


def unlink_if_identity(path: "str | Path", expected: "dict | None") -> "tuple[str, str]":
    """按文件对象身份移除文件。

    返回 (removed|kept|replaced, reason):
      - removed: 已删除该对象, 或路径已不存在;
      - kept: 被占用/权限不足/无法核验/删除挂起, 已保留;
      - replaced: 同路径已换成别的文件, 新文件保留。
    """
    if not expected:
        return ("kept", "无法核验文件身份，已保留")
    exp_size = int(expected.get("size", -1))
    exp_mtime = int(expected.get("mtime_ns", -1))
    exp_ino = int(expected.get("ino", -1))
    exp_dev = int(expected.get("dev", -1)) & 0xFFFFFFFF
    # 内容哈希是权威依据: 与「删除」绑定在同一打开句柄上核验, 同大小/同时间/
    # 同文件号的原地改写也能识别; 令牌只作辅助 (ChangeTime 可撞同刻)。
    exp_md5 = str(expected.get("md5") or "").strip().lower()
    if os.name == "nt":
        api = win_api()
        ct = api["ctypes"]
        handle = api["CreateFileW"](
            str(path), api["GENERIC_READ"] | api["DELETE"],
            # 核验与删除期间拒绝写共享: 已有写入句柄 → CreateFileW 直接失败,
            # 进入保留分支; 我们持有句柄期间外部也无法再打开写句柄。
            api["FILE_SHARE_READ"] | api["FILE_SHARE_DELETE"],
            None, api["OPEN_EXISTING"], api["FILE_ATTRIBUTE_NORMAL"], None)
        if not handle or handle == api["INVALID_HANDLE_VALUE"]:
            err = ct.get_last_error()
            if err in (2, 3):
                return ("removed", "")
            if err == 32:
                return ("kept", "文件被占用，已保留")
            return ("kept", f"无法打开文件（WinError {err}），已保留")
        deleted = False
        try:
            exp_change = str(expected.get("change_token") or "")
            if not exp_md5 and exp_change:
                # 没有内容哈希时用 ChangeTime (复合令牌取冒号前部分) 辅助判断。
                basic = api["FILE_BASIC_INFO_STRUCT"]()
                if not api["GetFileInformationByHandleEx"](
                        handle, api["FileBasicInfo"], ct.byref(basic),
                        ct.sizeof(basic)):
                    err = ct.get_last_error()
                    return ("kept", f"无法核验文件内容（WinError {err}），已保留")
                if str(int(basic.ChangeTime)) != exp_change.split(":", 1)[0]:
                    return ("replaced", "同路径文件内容已变化，已保留（未删除）")
            info = api["BY_HANDLE_FILE_INFORMATION"]()
            if not api["GetFileInformationByHandle"](handle, ct.byref(info)):
                err = ct.get_last_error()
                return ("kept", f"无法核验文件身份（WinError {err}），已保留")
            fsize = (int(info.nFileSizeHigh) << 32) | int(info.nFileSizeLow)
            findex = (int(info.nFileIndexHigh) << 32) | int(info.nFileIndexLow)
            ft = (int(info.ftLastWriteTime.dwHighDateTime) << 32) \
                | int(info.ftLastWriteTime.dwLowDateTime)
            fmtime = (ft - 116444736000000000) * 100
            same = (int(info.dwVolumeSerialNumber) == exp_dev
                    and findex == exp_ino and fsize == exp_size
                    and fmtime == exp_mtime)
            if not same:
                return ("replaced", "同路径文件已被替换，已保留（未删除）")
            if exp_md5:
                got_md5 = _md5_handle(handle, api)
                if not got_md5:
                    return ("kept", "无法核验文件内容，已保留")
                if got_md5 != exp_md5:
                    return ("replaced", "同路径文件内容已变化，已保留（未删除）")
            disp = api["FILE_DISPOSITION_INFO_STRUCT"]()
            disp.DeleteFile = True
            if not api["SetFileInformationByHandle"](
                    handle, api["FileDispositionInfo"], ct.byref(disp),
                    ct.sizeof(disp)):
                err = ct.get_last_error()
                return ("kept", f"文件无法删除（WinError {err}），已保留")
            deleted = True
        finally:
            api["CloseHandle"](handle)
        if not os.path.exists(str(path)):
            return ("removed", "")
        now = file_identity(path)
        if now is not None and not same_identity(now, expected):
            return ("replaced", "删除期间同路径已换成别的文件，新文件已保留")
        return ("kept", "删除挂起（仍有句柄占用），已保留")
    # 非 Windows 退路: 打开后 fstat 比对再 unlink
    try:
        fd = os.open(str(path), os.O_RDONLY)
    except FileNotFoundError:
        return ("removed", "")
    except OSError as e:
        return ("kept", f"无法打开文件：{e}")
    try:
        st = os.fstat(fd)
        same = (int(st.st_size) == exp_size
                and int(getattr(st, "st_mtime_ns", 0)) == exp_mtime
                and int(getattr(st, "st_ino", 0)) == exp_ino
                and (int(getattr(st, "st_dev", 0)) & 0xFFFFFFFF) == exp_dev)
        if not same:
            return ("replaced", "同路径文件已被替换，已保留（未删除）")
        if exp_md5:
            import hashlib
            h = hashlib.md5()
            try:
                while True:
                    chunk = os.read(fd, 1024 * 1024)
                    if not chunk:
                        break
                    h.update(chunk)
            except OSError:
                return ("kept", "无法核验文件内容，已保留")
            if h.hexdigest() != exp_md5:
                return ("replaced", "同路径文件内容已变化，已保留（未删除）")
        try:
            os.unlink(str(path))
            return ("removed", "")
        except FileNotFoundError:
            return ("removed", "")
        except OSError as e:
            return ("kept", f"文件无法删除：{e}")
    finally:
        try:
            os.close(fd)
        except OSError:
            pass


def copy_if_content(path: "str | Path", dest: "str | Path",
                    expected: "dict | None") -> "tuple[str, str]":
    """把源文件内容复制到 dest，并在同一受保护句柄上核验内容未变。

    - 以「拒绝写共享」打开源文件：复制期间外部无法改写它；
    - 边复制边算 MD5，结束时与 ``expected['md5']`` 比对；
    - 与期望不符 → 撤销 dest 副本，返回 ("changed", 原因)，源文件原样保留。

    返回 (ok|changed|kept, reason)。
    """
    exp_md5 = str((expected or {}).get("md5") or "").strip().lower()
    if not exp_md5:
        return ("kept", "缺少内容核验依据，已保留")
    dest = Path(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    if os.name == "nt":
        import hashlib
        api = win_api()
        ct = api["ctypes"]
        wt = api["wintypes"]
        handle = api["CreateFileW"](
            str(path), api["GENERIC_READ"],
            # 拒绝写共享: 复制期间任何写入句柄都无法打开, 内容不会边读边变。
            api["FILE_SHARE_READ"] | api["FILE_SHARE_DELETE"],
            None, api["OPEN_EXISTING"], api["FILE_ATTRIBUTE_NORMAL"], None)
        if not handle or handle == api["INVALID_HANDLE_VALUE"]:
            err = ct.get_last_error()
            if err in (2, 3):
                return ("kept", "源文件已不存在，已保留")
            if err == 32:
                return ("kept", "源文件被占用，无法稳定读取，已保留")
            return ("kept", f"无法打开源文件（WinError {err}），已保留")
        h = hashlib.md5()
        try:
            buf = ct.create_string_buffer(1024 * 1024)
            try:
                with open(dest, "wb") as out:
                    while True:
                        got = wt.DWORD(0)
                        if not api["ReadFile"](handle, buf, len(buf),
                                               ct.byref(got), None):
                            err = ct.get_last_error()
                            raise OSError(f"ReadFile 失败（WinError {err}）")
                        if got.value == 0:
                            break
                        chunk = buf.raw[:got.value]
                        h.update(chunk)
                        out.write(chunk)
            except Exception as e:
                dest.unlink(missing_ok=True)
                return ("kept", f"复制失败：{e}")
        finally:
            api["CloseHandle"](handle)
        if h.hexdigest() != exp_md5:
            dest.unlink(missing_ok=True)
            return ("changed", "源文件内容已变化，已保留（未入库）")
        return ("ok", "")
    import hashlib
    try:
        fd = os.open(str(path), os.O_RDONLY)
    except FileNotFoundError:
        return ("kept", "源文件已不存在，已保留")
    except OSError as e:
        return ("kept", f"无法打开源文件：{e}")
    h = hashlib.md5()
    try:
        with open(dest, "wb") as out:
            while True:
                chunk = os.read(fd, 1024 * 1024)
                if not chunk:
                    break
                h.update(chunk)
                out.write(chunk)
    except OSError as e:
        dest.unlink(missing_ok=True)
        return ("kept", f"复制失败：{e}")
    finally:
        try:
            os.close(fd)
        except OSError:
            pass
    if h.hexdigest() != exp_md5:
        dest.unlink(missing_ok=True)
        return ("changed", "源文件内容已变化，已保留（未入库）")
    return ("ok", "")


def rename_no_overwrite(src: "str | Path", dst: "str | Path") -> None:
    """把 src 提交到 dst; dst 已存在时抛 FileExistsError, 绝不覆盖。

    Windows 的 os.rename 本身拒绝覆盖; POSIX 用硬链接原子占位后再删 src。
    """
    if os.name == "nt":
        os.rename(str(src), str(dst))
        return
    os.link(str(src), str(dst))
    os.unlink(str(src))
