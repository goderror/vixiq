"""图库多组路由共用的依赖集合。

配置需在请求时调用 ``config()`` 取最新值，本模块不做其他事。
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True, slots=True)
class LibraryServices:
    """图库各路由共用的依赖容器，仅存放可调用对象。"""

    adopt_authors_from_folders: Callable[..., Any]
    cached_reconcile: Callable[..., Any]
    cleanup_ingest_tmpdir: Callable[..., Any]
    config: Callable[[], dict]
    db: Callable[..., Any]
    jpg_source_identity: Callable[..., Any]
    kick_metadata_fill: Callable[..., Any]
    labels_inline: Callable[..., Any]
    new_ingest_tmpdir: Callable[..., Any]
    recycle_files: Callable[..., Any]
    remove_if_identity: Callable[..., Any]
