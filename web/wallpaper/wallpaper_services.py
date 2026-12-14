"""壁纸服务依赖容器。"""
from __future__ import annotations

from dataclasses import dataclass
from collections.abc import Callable
from pathlib import Path

from utils import paths


@dataclass(frozen=True, slots=True)
class WallpaperServices:
    # 配置与计时
    get_config: Callable[[], dict]
    timer: Callable

    # 数据库与文件访问
    db: Callable
    wallpaper_file: Callable
    orb_candidates: Callable
    artwork_meta: Callable
    duplicates_for: Callable
    targets: Callable
    stable_targets: Callable
    file_id: Callable
    scan_active: Callable
    start_identity_upgrade: Callable
    backfill_running: Callable
    cleanup_recycled_index: Callable
    local_img_url: Callable
    trash_root: Callable
    recycle_files: Callable
    shuffle_arg: Callable
    list_files: Callable
    candidates_dir: Callable
    wallpaper_dir: Callable
    wallpaper_recycle_dir: Callable

    # 壁纸操作与辅助
    apply_wallpaper: Callable
    file_change_token: Callable
    find_dupes: Callable
    next_wallpaper: Callable
    prev_wallpaper: Callable
    trace_current_wallpaper: Callable

def _notify_widget() -> None:
    """桌面小控件的主动通知: 别等它 8 秒轮询, 现在就去拉一轮。

    换壁纸 / 文案生成完之后调用。``refresh`` 只是起个后台线程取数再投消息,
    不碰窗口线程, 在 Flask 请求线程里调是安全的; 小控件没开 (或旧版进程) 时
    模块里 ``_ACTIVE_WIDGET`` 是 None, 什么都不发生。
    """
    try:
        import utils.widget_window as _ww
        w = getattr(_ww, "_ACTIVE_WIDGET", None)
        if w is not None:
            w.refresh()
    except Exception:
        pass

def register_library_entry_for(services: WallpaperServices, db, artwork_id, page_num, path) -> None:
    """直接使用图库原图时登记/复用虚拟条目; 壁纸夹内文件不登记。"""
    try:
        img_root = Path(paths.user_data(services.get_config()["paths"]["img_subdir"])).resolve()
        db.ensure_library_wallpaper_entry(
            artwork_id, page_num, str(path),
            img_root=img_root, wall_dir=services.candidates_dir())
    except Exception:
        pass

