"""本次导入专用的应用临时目录 (位于项目 temp_root 内, 用完整体清理)。

锁由调用方 (server) 注入, 本模块不新建锁: 创建+登记、核对+删除都在同一把
锁内完成, 手动清理一侧据此复核活跃目录, 避免删掉正在导入的目录。
"""
from __future__ import annotations

import shutil
import tempfile
from pathlib import Path
from utils import paths

# 目录名前缀与登记表; 登记键为 basename.casefold() -> 创建时返回的原始 Path。
INGEST_PREFIX = "vixiq-ingest-"
_ACTIVE_INGEST_DIRS: "dict[str, Path]" = {}


def _basename_key(name: str) -> str:
    return str(name or "").casefold()


def new_ingest_tmpdir(*, use_lock) -> Path:
    """在项目 temp_root 内原子创建并登记本次导入目录。"""
    with use_lock:
        root = paths.temp_root()
        root.mkdir(parents=True, exist_ok=True)
        tmpdir = Path(tempfile.mkdtemp(prefix=INGEST_PREFIX, dir=str(root)))
        _ACTIVE_INGEST_DIRS[_basename_key(tmpdir.name)] = tmpdir
        return tmpdir


def cleanup_ingest_tmpdir(tmpdir: Path, *, use_lock) -> None:
    """只清理 temp_root 的直接子目录 (本次前缀); 不跟踪符号链接/联接, 绝不越界删除。"""
    t = Path(tmpdir)
    key = _basename_key(t.name)
    matched = False
    try:
        with use_lock:
            # 只有本次创建登记的同一个原始 Path 才可清理; 嵌套同名/非本次创建一律放过。
            matched = _ACTIVE_INGEST_DIRS.get(key) == t
        if matched and t.name.startswith(INGEST_PREFIX):
            root = paths.temp_root().resolve()
            try:
                target = t.resolve()
            except Exception:
                target = None
            # 只允许 temp_root 的直接子目录, 拒绝嵌套路径与越界。
            if (
                target is not None
                and t.parent.resolve() == root
                and target.parent == root
                and target != root
                and _basename_key(target.name) == key
                and not t.is_symlink()
                and not getattr(t, "is_junction", lambda: False)()
            ):
                # 传原路径 t: rmtree 删除的是链接本身而非其指向的目标。
                shutil.rmtree(str(t), ignore_errors=True)
    except Exception:
        pass
    finally:
        if matched:
            # 不依赖 temp_root 再次可读: 临时根读取失败时也注销, 文件留给手动清理。
            with use_lock:
                if _ACTIVE_INGEST_DIRS.get(key) == t:
                    _ACTIVE_INGEST_DIRS.pop(key, None)


def is_active(name: str) -> bool:
    """供持锁调用: 该顶层项是否为仍在使用的导入目录。"""
    return _basename_key(name) in _ACTIVE_INGEST_DIRS
