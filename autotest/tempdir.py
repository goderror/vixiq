"""清理阶段抗 WinError 145 的临时目录 (smoke_all 与壁纸用例共用)。

从 autotest/smoke_all.py 原样提取的 _SmokeTempDir: 独立小模块, 供 smoke_all 与
test_wallpaper_duplicates.WallpaperFixture 直接使用, 不反向 import smoke_all。
"""
import os
from pathlib import Path
import sys
import tempfile
import time


class _SmokeTempDir(tempfile.TemporaryDirectory):
    """清理阶段抗 WinError 145 的临时目录 (仅限本模块用例)。

    背景: Windows 上 rmtree 在「删除某个已然清空的子目录」时偶发 WinError 145
    (目录非空) —— 目录实际已空，只是句柄延迟释放。TemporaryDirectory.cleanUp()
    通过 self._rmtree(name, ignore_errors=...) 调用这里覆盖的实现: 只跑一次 rmtree,
    在 onexc 回调里精确拦截 (os.rmdir + winerror 145 + 路径确在本次根内) 的失败,
    对该空目录做最多 3 次短延时 os.rmdir 重试; 其它错误立即抛出, 不做递归重跑。
    """

    @classmethod
    def _rmtree(cls, name, ignore_errors=False, **kwargs):
        import shutil

        root = Path(name).resolve()

        def retry(func, path, exc):
            # 只认: os.rmdir 报 WinError 145 且路径确在本次 rmtree 根内
            if func is not os.rmdir or getattr(exc, "winerror", None) != 145 or not Path(path).resolve().is_relative_to(root):
                raise exc
            last = exc
            for _ in range(3):
                time.sleep(0.05)
                try:
                    os.rmdir(path)
                except FileNotFoundError:
                    return          # 目录已消失 = 成功
                except OSError as retry_exc:
                    if getattr(retry_exc, "winerror", None) != 145:
                        raise
                    last = retry_exc
                else:
                    return          # 重试成功
            raise last              # 3 次后仍失败(例如仍非空) → 照旧抛出

        if sys.version_info >= (3, 12):
            shutil.rmtree(name, onexc=retry)
        else:
            shutil.rmtree(name, onerror=lambda f, p, info: retry(f, p, info[1]))


__all__ = ["_SmokeTempDir"]
