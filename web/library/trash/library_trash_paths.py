"""图库应用内回收站的路径转换和相对路径移动。"""

from __future__ import annotations

import os
from pathlib import Path

from utils import paths
from web.library.maintenance.library_moves import reparse_between


def trash_root() -> Path:
    """应用内回收站的物理根: data_root/trash。

    **必须在 img/ 之外** (见 db/migrations/016 的说明): 对账/自检/散落图整理都用
    `img_root.rglob` 全盘扫, 回收站放进去就会被当成散落图搬走或被当孤儿清掉。
    放外面则所有这些扫描天生看不见它, 一条过滤都不用加。
    """
    return Path(paths.user_data("trash"))


def _move_path(root: Path, rel: str) -> Path:
    """只接受根目录内的相对文件名，逐级检查已有目录和文件。"""
    text = str(rel or "").replace("\\", "/")
    path = Path(text)
    if (not path.parts or path.anchor or ":" in text or ".." in path.parts
            or text.rstrip().endswith("/") or not text.strip()):
        raise ValueError(f"不是有效的相对文件路径: {rel}")
    base = Path(root).resolve()
    file = base / path
    if reparse_between(base, file):
        raise ValueError(f"路径越界或包含链接: {rel}")
    return file


def _move_no_overwrite(src: Path, dst: Path) -> None:
    """仅在目标仍空闲时移动。跨卷或文件系统不支持时保留源文件并报错。"""
    if os.name == "nt":
        os.rename(src, dst)
    else:
        # POSIX 的 rename 可能覆盖已有目标。创建硬链接时由系统保证目标不存在。
        os.link(src, dst)
        # 若移除源文件失败，保留两份并报告失败，避免误删已被替换的目标。
        src.unlink()


def apply_rel_moves(moves, src_root: Path, dst_root: Path) -> "tuple[int, list[str]]":
    """按相对路径批量移动文件，单项失败记入错误列表并继续其余项。"""
    ok, bad = 0, []
    for src_rel, dst_rel in moves or []:
        try:
            src = _move_path(src_root, src_rel)
            dst = _move_path(dst_root, dst_rel)
            if not src.is_file():
                bad.append(f"源文件不存在: {src_rel}")
                continue
            if dst.exists():
                bad.append(f"目标已存在, 未覆盖: {dst_rel}")
                continue
            dst.parent.mkdir(parents=True, exist_ok=True)
            if reparse_between(src_root, src) or reparse_between(dst_root, dst):
                bad.append(f"移动前路径发生变化: {src_rel}")
                continue
            _move_no_overwrite(src, dst)
            ok += 1
        except FileExistsError:
            bad.append(f"目标已存在, 未覆盖: {dst_rel}")
        except Exception as e:
            bad.append(f"{src_rel}: {e}")
    return ok, bad


def trash_abs(rel: str) -> Path:
    """回收站相对路径 → 绝对路径 (供 _recycle_files 送 Windows 电脑回收站)。"""
    return trash_root() / str(rel or "").replace("\\", "/")
