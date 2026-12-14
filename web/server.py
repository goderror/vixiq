# web/server.py
"""
Flask 后端: 复用 core/db 全部能力, 通过 SSE 把进度实时推到浏览器。

取代 Tkinter gui/ 的职责:
  - 搜索 (SearchClient.execute)           → GET /api/search
  - 购物车 加入/列表/删除/下载            → /api/cart*
  - 下载进度 (run_cart + item_progress)   → SSE /api/events
  - 反搜来源 (ReverseSource/ReverseSearch) → /api/reverse*
  - 图库管理 (stats/search/backup)        → /api/library*
  - 登录管理 (开可见浏览器手动登录+保存)   → /api/auth*

启动入口见 main.py (启动器)。浏览器打开 http://127.0.0.1:<port>/ 即可用。
"""
from __future__ import annotations

import atexit
import hashlib
import shutil
import threading
import zipfile
from pathlib import Path

from web.media.media_safety import MediaSafety
from web.system import dirty, event_bus, lifecycle
from web.system import activity, diagnostics, operations
from web.system import access, pages
from web.media import image_routes, thumb_cache, thumbs
from web.settings import ai_settings, path_settings, settings, temp_cleanup
from web.account import auth, pixiv_account
from web.library.authors import library_author_folders
from web.library import tag_apply, tags
from web.library.authors.library_author_moves import batch_author_place as _batch_author_place
from web.library.maintenance import library_tidy_apply
from web.library.maintenance.library_tidy_plans import (
    _TIDY_IMG_EXT,
    _is_meaningless_filename,
    _normalize_waifu_tail,
    _tidy_dir_is_disposable,
    build_plans as _tidy_build_plans,
)
from web.library.maintenance.library_moves import expected_folder as _tidy_expected_folder
from web.search import reverse_adopt, reverse_search
from web.search.reverse_search import _REVERSE_PROGRESS
from web.library import library_similar
from web.library.sources import library_claims, library_source_search, library_sources
from web.library.backup import library_backup_versions, library_backups
from web.library.backup.library_backup_jobs import _backup_job_expired  # 重导出，兼容既有引用
from web.library.authors import library_authors, library_author_refresh, library_author_actions
from web.library.maintenance import library_check
from web.library.maintenance.library_check_state import (
    _CHECK_STEP_NAMES,
    _CHECK_TITLE_OF,
    _check_state,
    _ck_status,
    _journal_mark_interrupted,
    _journal_pending,
    _journal_read,
    _journal_start,
    _journal_step_done,
    _journal_write,
    _self_check_state,
)  # 重导出，兼容既有测试/诊断对 server.<name> 的引用
from web.download import cart, download_tasks
from web.download.download_tasks import _cart_busy
from web.library import library_catalog
from web.library.imports import library_conversion
from web.library import library_edit
from web.library.imports import library_imports, library_normalize
from web.library.maintenance import library_tidy
from web.library.trash import library_trash
from web.library.library_services import LibraryServices
from web.library.imports import ingest_temp, library_import_plans
from web.library.imports import library_auto_png, library_ingest
from web.library.trash import library_recycle

from web.wallpaper import wallpaper_identity, wallpaper_matches, wallpaper_targets
from web.wallpaper.wallpaper_identity import (
    scan_active as _wall_scan_active,
    _wall_identity_key,
    identity_stamp as _wall_identity_stamp,
    lib_backfill_running as _wall_lib_backfill_running,
)
from web.wallpaper.wallpaper_matches import artwork_meta as _wall_artwork_meta
from web.wallpaper.wallpaper_targets import (
    shuffle_arg as _shuffle_arg,
    file_id as _wall_file_id,
)
from web.library.maintenance import library_metadata
from web.library.maintenance.library_metadata import readable_author_name as _readable_author_name
from web.library import library_views
from web.library.library_views import (
    _abs_path,
    with_dl_state as _with_dl_state,
    artwork_label as _artwork_label,
)
from web.library.library_edit_fields import (
    edit_text as _edit_text,
    edit_norm_tags as _edit_norm_tags,
    edit_dedupe_tags as _edit_dedupe_tags,
    edit_int as _edit_int,
)
from web.system.desktop_files import _ps_dialog_preamble
from web.system.desktop_files import _run_ps_dialog
from web.system.desktop_files import pick_folder_dialog as _pick_folder_dialog
from web.system.desktop_files import pick_files_dialog as _pick_files_dialog
from web.system.desktop_files import recycle_files as _recycle_files
from web.library.trash.library_trash_paths import trash_root as _trash_root
from web.library.trash.library_trash_paths import apply_rel_moves as _apply_rel_moves
from web.library.trash.library_trash_paths import trash_abs as _trash_abs
from web.library.maintenance.library_metadata import _meta_fill_state, _page_count_fill_state
from web.library.library_edit_fields import (
    _EDIT_CONTROL_FIELDS, _EDIT_TEXT_FIELDS, _EDIT_INT_FIELDS, _EDIT_FIELD_LABELS,
)
from web.library.maintenance import library_organize, library_reconcile
from web.library.maintenance.library_reconcile import (_reconcile_state, _reconcile_ro_state, reconcile_to_json as _reconcile_to_json)
from web.library.maintenance.library_organize import adopt_authors_from_folders as _adopt_authors_from_folders
from web.library.imports import library_conversion_files
from web.library.imports.library_conversion_files import (
    image_actual_info as _image_actual_info,
    encode_jpg as _encode_jpg,
    jpg_source_identity as _jpg_source_identity,
    remove_if_identity as _remove_if_identity,
)
from web.library.imports.library_conversion_previews import (
    jpg_preview_issue as _jpg_preview_issue,
    jpg_preview_take as _jpg_preview_take,
    normalize_preview_issue as _normalize_preview_issue,
    normalize_preview_take as _normalize_preview_take,
)
from web.library.imports.library_import_plans import (
    check_snapshot as _import_check_snapshot,
    snapshot as _import_snapshot,
    source_key as _import_source_key,
)

from flask import Flask, Response, jsonify, request

from core.models import DownloadStrategy
from core.search_client import (
    ArtworkNotFoundError,
    SearchClient,
    web_follow,
    web_follow_state,
    web_unfollow,
)
# 桌面壁纸溯源唯一规则  与 utils/tray.py 的托盘共用同一份, 不各写一份
from core.wallpaper_trace import (
    wallpaper_file,
    wall_relation,
    img_v,
    local_img_url,
    next_wallpaper,
    prev_wallpaper,
    candidates_dir,
    wallpaper_dir,
    wallpaper_recycle_dir,
    apply_wallpaper,
    find_wall_dupes,
    WALL_DEEP_CACHE,
    trace_current_wallpaper,
    combine_ratings,
    file_change_token,
    file_md5,
    md5_cached,
    md5_rating_map,
)
# 壁纸夹归属索引: 壁纸管理页的扫描 / 列表 / 查重都走这张表 (core/wallpaper_index.py)
# 扫描 / 查重 / 归属标签等已随路由拆分搬到 wallpaper_files / wallpaper_desktop, 这里只留本地还在用的两个
from core.wallpaper_index import (
    matching_wall_files as _wall_matching_files,
    list_wall_files as _wall_list_files,
)
# 壁纸运行期共享状态与锁由 wallpaper_state 持有, 在此再导入是为继续对外提供
# server._WALL_DUPES / _WALL_OP_LOCK 等名字 (外部测试与诊断脚本直接按 server.<名> 取用)
from web.wallpaper.wallpaper_state import (
    _WALL_DUPES,
    _WALL_DUPES_LOCK,
    _WALL_OP_LOCK,
    _WALL_FILES,
    _WALL_FILES_LOCK,
    _WALL_IDENTITY_ATTEMPTED,
    _WALL_IDENTITY_LOCK,
    _WALL_LIB_BACKFILL_DONE,
    _WALL_LIB_BACKFILL_RUNNING,
    _WALL_LIB_BACKFILL_LOCK,
    _WALL_LIB,
    _WALL_LIB_LOCK,
)
from web.wallpaper.wallpaper_services import WallpaperServices, _notify_widget
from db.store import PixivDatabase, WSt
from utils import paths
from utils import proc
from utils import audit_log
# 作者夹命名唯一规则 (2026-09-21 治本): 一键整理/下载器/反搜/自检共用同一套,
# 不再各写一份非法字符处理规则 —— 否则同一位作者会被摆成两个夹
from utils.author_naming import (
    POLLUTE_PAREN as _POLLUTE_PAREN,
    author_folder_name as _author_folder_name,
    folder_base as _folder_base,
    is_unreadable_name as _is_unreadable_name,
    search_promo as _search_promo,
    strip_promo as _strip_promo,
)
from utils.config import load_config
from utils.file_identity import content_check as _content_check
from utils.logger import build_reporter


# 根证书优先用随包 certifi 证书包: 系统证书库在 Windows 10 停止安全更新后不再刷新
# (详见 utils/paths.prefer_bundled_ca), 必须在任何 urlopen 之前生效
paths.prefer_bundled_ca()

# =============================================================
# 全局单例 (Flask dev server threaded=True, 多线程并发安全)
# =============================================================
_hub = event_bus.EventHub()
_cancel_event = threading.Event()

# 启动器开关的热应用钩子  main.py 启动时用 set_launcher_apply() 把
# 「起/停托盘、起/停小控件、开关心跳守护」这套进程级动作交进来 —— web 层只负责存盘与回调,
# 不掺和进程生命周期 (serve 里没有 tray/widget 对象)。没接钩子时 (如冒烟测试直接 create_app)
# 只是不热应用, 开关照常存盘。
_launcher_apply = None


def set_launcher_apply(fn) -> None:
    """注册「启动与托盘」开关的热应用回调: 收 {键: 布尔} → 返回 {键: 结果}。"""
    global _launcher_apply
    _launcher_apply = fn


# 手机访问 (Cloudflare 快速隧道) 的读写钩子: main.py 用 set_tunnel_ctl() 交进来。
# web 层不直接持有 Tunnel —— 进程生命周期归 main.py 管。没接钩子 (冒烟) 时接口
# 如实回 connected=False, 前端据此提示「当前版本未接入」。
_tunnel_status = None
_tunnel_set = None


def set_tunnel_ctl(status_fn, set_fn) -> None:
    """注册手机访问: ``status_fn()`` 读快照, ``set_fn(bool)`` 起停并落盘偏好。"""
    global _tunnel_status, _tunnel_set
    _tunnel_status = status_fn
    _tunnel_set = set_fn


# 网页版「退出程序」的收尾钩子: /api/app/quit 是 os._exit 硬退出, 不触发 atexit,
# main._cleanup 也不会跑 —— 托盘图标与手机访问隧道会留成孤儿。main.py 启动时把
# 「摘托盘 + 关隧道」交进来, 硬退出前先执行。
_quit_hook = None


def set_quit_hook(fn) -> None:
    global _quit_hook
    _quit_hook = fn


def mark_dirty(*scopes, ids=None) -> None:
    """后台任务和写后钩子共用刷新记录，通过当前事件中心推送。"""
    dirty.mark_dirty(*scopes, ids=ids, publish=_hub.publish)


# 测试钩子: 另存副本校验完成、正式发布前调用 (src, target, dest); 生产为 None
_BACKUP_COPY_HOOK = None


# 临时目录手动清理与下载启动的同步边界: 下载一旦被选中(忙标记置上), 清理就不再删
# downloads; 反过来清理正删 downloads 时, 下载启动会等它删完再重建。
# 用 RLock: 预检通过后同一线程须在锁内启动下载 (start_lock), 防止普通下载抢先领取修复项。
_TEMP_USE_LOCK = threading.RLock()
# 浏览器页面心跳: 页面开着时前端每 10s ping 一次 /api/heartbeat,
# 页面关闭瞬间 sendBeacon POST /api/bye。
# main.py 的守护线程据此退出:
#   - bye 后 12s 内无任何心跳 (无其他标签/无刷新) → 快速退出 (正常关页面路径);
#   - 或收到过心跳后连续 90s 无心跳 → 兜底退出 (浏览器崩溃/休眠, bye 没发出);
#   - ever=False (从未收到心跳, 纯 API/命令行场景) 不自动退出。
_heartbeat = {"last": 0.0, "ever": False, "bye_at": 0.0}
_config = load_config()
_client_lock = threading.Lock()
_search_client: "SearchClient | None" = None
_search_client_headless: bool = True   # 当前共享浏览器是否无头 (False=用户点了「显示浏览器」)
# 图库内「反搜来源」(单作品逐页 SauceNAO) 的进度, 前端弹窗里显示进度条
_SRC_SEARCH = {
    "running": False, "artwork_id": None, "total": 0, "done": 0, "current": "",
    "phase": "idle", "error": "", "result": None,
    "started_at": None, "finished_at": None,
    # 批量模式 (「🔎 批量搜索来源」): None=单作品; 否则 {total, done, auto_classified,
    # items:[{artwork_id,status,site,label,url,error,...}]} 供前端出一张汇总表
    "batch": None,
}


def _load_account():
    """作者关注、图库体检和会话构建都在调用时读取当前账号。"""
    return pixiv_account.load_account()


def _reporter() -> event_bus.WebReporter:
    """组合: 落 data/logs/ 日志文件 + WebReporter 广播到 SSE。"""
    return build_reporter(inner=event_bus.WebReporter(_hub, _cancel_event), config=_config)


def _cookies_path() -> Path:
    return pixiv_account.cookies_path(_config)


def _db() -> PixivDatabase:
    return PixivDatabase(reporter=_reporter())


def _pixiv_http_session():
    """搜索和下载缺少凭据或会话不可用时，沿用未登录的返回值。"""
    try:
        return pixiv_account.http_session(_cookies_path(), _load_account, require_cookies=True)
    except Exception:
        return None


def _library_http_session():
    """图库及账号操作由底层会话构建器判断登录态，保留原有异常处理。"""
    return pixiv_account.http_session(_cookies_path(), _load_account)


# 作品详情和推荐各自保留原有的会话注入入口。
_pixiv_http_session_module = _pixiv_http_session


def _fill_author_name_by_id(db, author_id: str) -> str:
    return library_metadata.fill_author_name_by_id(
        db,
        author_id,
        pixiv_http_session=_pixiv_http_session,
        readable_author_name=_readable_author_name,
    )


def _labels(ids) -> "dict[str, str]":
    return library_views.labels(ids, open_db=_db, artwork_label=_artwork_label)


def _labels_inline(ids, maxn: int = 3) -> str:
    return library_views.labels_inline(ids, maxn, labels=_labels)


def _auto_bookmark_after_download(queued_ids: "set[int]") -> None:
    """下载完成后处理自动收藏; 实现已移到 download_tasks, 这里只做接线。"""
    return download_tasks.auto_bookmark_after_download(
        queued_ids,
        get_db=lambda: _db(),
        reporter=lambda: _reporter(),
        get_session=lambda: _pixiv_http_session(),
        load_config=lambda: load_config(),
    )


def _launch_run_cart(only_ids: "list[int] | None" = None,
                     strategy: "DownloadStrategy | None" = None) -> None:
    """后台线程跑下载任务; 实现已移到 download_tasks, 这里只做接线。"""
    return download_tasks.launch_run_cart(
        only_ids,
        strategy,
        get_db=lambda: _db(),
        get_config=lambda: _config,
        reporter=lambda: _reporter(),
        mark_dirty=lambda *a, **kw: mark_dirty(*a, **kw),
        auto_bookmark=lambda ids: _auto_bookmark_after_download(ids),
        cancel_event=_cancel_event,
        temp_use_lock=_TEMP_USE_LOCK,
    )


# ---------- 共享 SearchClient (连查不重开浏览器; 默认无头, 可切有头供用户围观) ----------
def _get_search_client(headless: "bool | None" = None) -> SearchClient:
    """获取共享查询浏览器。
    headless=None → 沿用当前模式 (默认无头);
    headless=False → 重建为可见窗口 (用户想围观浏览器在干嘛);
    headless=True  → 重建为无头。"""
    global _search_client, _search_client_headless
    with _client_lock:
        want_headless = _search_client_headless if headless is None else headless
        if _search_client is None or want_headless != _search_client_headless:
            if _search_client is not None:
                try:
                    _search_client.close()
                except Exception:
                    pass
            _search_client = SearchClient(reporter=_reporter(), config=_config,
                                          headless=want_headless)
            _search_client_headless = want_headless
        else:
            _search_client.reporter = _reporter()
        return _search_client


def _reset_search_client() -> None:
    global _search_client, _search_client_headless
    with _client_lock:
        if _search_client is not None:
            try:
                _search_client.close()
            except Exception:
                pass
            _search_client = None
        _search_client_headless = True   # 重置后回默认无头


def _cached_reconcile(force: bool = False, write: bool = True,
                      skip_rels: "list[str] | None" = None):
    return library_reconcile.cached_reconcile(
        force=force,
        write=write,
        skip_rels=skip_rels,
        config=_config,
        open_db=_db,
        write_state=_reconcile_state,
        read_state=_reconcile_ro_state,
    )


def _recycle_verified_file(src: Path, expected_md5: str, expected_size, *,
                           owned=None):
    return library_recycle.recycle_verified_file(
        src, expected_md5, expected_size, owned=owned, recycle_files=_recycle_files,
    )


def _auto_png_cleanup_pending(img_root: Path):
    return library_auto_png.cleanup_pending(
        img_root, open_db=_db, recycle_verified_file=_recycle_verified_file,
    )


def _auto_png_convert_new_disk_files(img_root: Path):
    return library_auto_png.convert_new_disk_files(
        img_root, open_db=_db, cleanup_pending=_auto_png_cleanup_pending,
        remove_if_identity=_remove_if_identity,
    )


def _ingest_image_file(src_copy: Path, dest_root: Path, img_root: Path) -> dict:
    return library_ingest.ingest_image_file(src_copy, dest_root, img_root, open_db=_db)


def _new_ingest_tmpdir() -> Path:
    return ingest_temp.new_ingest_tmpdir(use_lock=_TEMP_USE_LOCK)


def _cleanup_ingest_tmpdir(tmpdir: Path) -> None:
    return ingest_temp.cleanup_ingest_tmpdir(tmpdir, use_lock=_TEMP_USE_LOCK)


def _import_replan(plan, make_custom: bool, img_root: Path, input_root: Path):
    return library_import_plans.replan(
        plan, make_custom, img_root, input_root, custom_src_dir=_CUSTOM_SRC_DIR,
    )


def _import_build_plan(data: dict):
    return library_import_plans.build_plan(data, config=_config, custom_src_dir=_CUSTOM_SRC_DIR)


def _import_execute_plan(plan, img_root: Path, src_label: str,
                         progress_cb=None, expected=None) -> dict:
    return library_import_plans.execute_plan(
        plan, img_root, src_label, progress_cb, expected,
        services=_library_services(),
        ingest_image_file=_ingest_image_file,
        record_ingested_conversions=_record_ingested_conversions,
        organize_loose_images=_organize_loose_images,
    )


def _jpg_convert_targets(aid: str, page: int):
    return library_conversion_files.jpg_convert_targets(
        aid, page, config=_config, open_db=_db, image_actual_info=_image_actual_info
    )


def _record_ingested_conversions(img_root: Path, results: "list[dict]") -> int:
    return library_ingest.record_ingested_conversions(
        img_root, results, open_db=_db, reconcile_state=_reconcile_state,
    )


def _organize_loose_images(img_root: Path) -> int:
    return library_organize.organize_loose_images(img_root, open_db=_db, author_folder_name=_author_folder_name)


# ── 🖼 桌面壁纸 (Windows 幻灯片) 溯源 —— 2026-09-24 ────────────────────────────
# 溯源规则已搬到 core/wallpaper_trace.py: 网页面板与系统托盘要用**同一份**(不搬的话
# 第二份迟早漂)。这里只留别名, 让 /api/local-img 的 root=wall 分支与旧调用点一行都不用改。
# 本文件只保留薄封装: wallpaper_identity(身份/升级)、wallpaper_matches(重复匹配)、
# wallpaper_targets(目标参数) 均直接调用 core; _wall_orb_candidates 仅适配
# library_similar(复用其 _ls_searcher 单例, 避免加载两份特征库)。
_wallpaper_file = wallpaper_file
_wall_relation = wall_relation
_img_v = img_v
_local_img_url = local_img_url
_WALL_DEEP_CACHE = WALL_DEEP_CACHE      # 同一个 dict 对象: 测试清缓存即清 core 的缓存


def _wall_identity_upgrade_task(wall_dir: Path, names: "list[str]") -> None:
    return wallpaper_identity.identity_upgrade_task(
        wall_dir,
        names,
        open_db=_db,
        list_files=_wall_list_files,
        candidates_dir=candidates_dir,
        file_change_token=file_change_token,
        content_check=_content_check,
    )


def _wall_start_identity_upgrade(wall_dir: Path, candidates: "list[dict]") -> bool:
    return wallpaper_identity.start_identity_upgrade(
        wall_dir,
        candidates,
        upgrade_task=_wall_identity_upgrade_task,
    )


def _wall_orb_candidates(f: Path, img_root: Path):
    # 复用图库索引的以图搜图候选（实现见 library_similar）
    return library_similar.wall_orb_candidates(
        f, img_root,
        get_db=_db,
        get_config=lambda: _config,
    )


def _wall_dupes_for(aid: str, page_md5: str = "",
                    target_wh: "tuple[int, int] | None" = None,
                    deep: bool = True, page_num: "int | None" = None) -> "list[dict]":
    return wallpaper_matches.dupes_for(
        aid,
        page_md5,
        target_wh,
        deep,
        page_num,
        open_db=_db,
        get_config=lambda: _config,
        candidates_dir=candidates_dir,
        orb_candidates=_wall_orb_candidates,
        existing_payload=_wall_existing_payload,
    )


def _wall_existing_payload(items: "list[dict]") -> "list[dict]":
    return wallpaper_matches.existing_payload(
        items,
        open_db=_db,
        wallpaper_file=_wallpaper_file,
        img_v=_img_v,
    )


def _wall_stable_targets(data: dict) -> "tuple[Path | None, list[tuple[str, Path]], list[str]]":
    return wallpaper_targets.stable_targets(
        data,
        get_config=lambda: _config,
        wallpaper_file=_wallpaper_file,
        candidates_dir=candidates_dir,
        file_id=_wall_file_id,
    )


def _wall_targets(names: "list[str]",
                  wall_dir: "Path | None" = None) -> "tuple[list[tuple[str, Path]], list[str]]":
    return wallpaper_targets.targets(
        names,
        wall_dir,
        get_config=lambda: _config,
        wallpaper_file=_wallpaper_file,
        candidates_dir=candidates_dir,
    )


def _wall_cleanup_recycled_index(file_names: "list[str]") -> "str | None":
    return wallpaper_targets.cleanup_recycled_index(file_names, open_db=_db)


def _kick_metadata_fill(limit: int = 100):
    return library_metadata.kick_metadata_fill(
        limit,
        open_db=_db,
        get_config=lambda: _config,
        reporter=_reporter,
        pixiv_http_session=_pixiv_http_session,
        get_search_client=_get_search_client,
        cancel_event=_cancel_event,
        cached_reconcile=_cached_reconcile,
        organize_loose_images=_organize_loose_images,
        mark_dirty=mark_dirty,
    )


def _normalize_timestamps_at_startup():
    return library_metadata.normalize_timestamps_at_startup(open_db=_db, reporter=_reporter)


def _backfill_page_counts():
    return library_metadata.backfill_page_counts(
        open_db=_db,
        reporter=_reporter,
        cookies_path=_cookies_path,
        mark_dirty=mark_dirty,
    )


def _sync_author_folder(db, aid: str, new_name: str, old_id: "str | None" = None) -> int:
    return library_author_folders.sync_author_folder(
        db,
        aid,
        new_name,
        old_id=old_id,
        config=_config,
    )


def _gather_works_into_author_folder(db, artwork_ids: "list[str]") -> dict:
    return library_author_folders.gather_works_into_author_folder(
        db,
        artwork_ids,
        config=_config,
        build_plans=_tidy_build_plans,
        apply_plans=_tidy_apply_plans,
    )


def _tidy_apply_plans(db, img_root: Path,
                      plan_ids: "list[int] | None" = None,
                      expected: "list[dict] | None" = None,
                      progress_cb=None) -> dict:
    return library_tidy_apply.apply_plans(
        db,
        img_root,
        plan_ids=plan_ids,
        expected=expected,
        progress_cb=progress_cb,
        build_plans=_tidy_build_plans,
    )


def _refresh_author_names(db, session, rep, progress_cb=None) -> int:
    return library_metadata.refresh_author_names(
        db,
        session,
        rep,
        progress_cb,
        readable_author_name=_readable_author_name,
        sync_author_folder=_sync_author_folder,
    )


def _temp_services() -> temp_cleanup.TempCleanupServices:
    return temp_cleanup.TempCleanupServices(
        use_lock=_TEMP_USE_LOCK,
        client_lock=_client_lock,
        manual_lock=auth._manual_lock,
        downloads_busy=lambda: _cart_busy.is_set(),
        browser_busy=lambda: (auth.manual_browser_busy() or _search_client is not None
                              or bool(_REVERSE_PROGRESS.get("running"))
                              or bool(_SRC_SEARCH.get("running"))),
        get_paths=lambda: _paths_snapshot(),
        reporter=lambda: _reporter(),
        mark_dirty=lambda *args, **kwargs: mark_dirty(*args, **kwargs),
    )


def _temp_active_reasons(root: Path) -> dict[str, str]:
    """登录和反搜的占用检查与清理任务使用同一套规则。"""
    return temp_cleanup._temp_active_reasons(root, _temp_services())


def _thumb_services() -> thumb_cache.ThumbServices:
    return thumb_cache.ThumbServices(
        get_config=lambda: _config,
        db=lambda: _db(),
        trash_root=lambda: _trash_root(),
        wallpaper_dir=lambda: candidates_dir(_wallpaper_file()),
        reporter=lambda: _reporter(),
        mark_dirty=lambda *args, **kwargs: mark_dirty(*args, **kwargs),
    )


def warm_thumbs_background(force: bool = False, task_id: "str | None" = None):
    """保留 main.py 的启动入口，与设置页共用一份预热任务。"""
    return thumbs.warm_thumbs_background(_thumb_services(), force=force, task_id=task_id)


def _lib_items(rows: list[dict], local_map: "dict[str, str] | None" = None,
               missing_set: "set[str] | None" = None,
               name_fallback: "dict[str, str] | None" = None,
               page_info: "dict[str, dict] | None" = None,
               db=None,
               page_list: "dict[str, list[dict]] | None" = None) -> list[dict]:
    return library_views.lib_items(
        rows,
        local_map,
        missing_set,
        name_fallback,
        page_info,
        db,
        page_list,
        get_config=lambda: _config,
        local_img_url=_local_img_url,
    )


def _lib_pages(rows: list[dict], name_fallback: "dict[str, str] | None" = None) -> list[dict]:
    return library_views.lib_pages(
        rows,
        name_fallback,
        get_config=lambda: _config,
        local_img_url=_local_img_url,
    )


# 「其他来源 / 自定义作品」在图库里的落地目录 (与 guess_foreign_source / 反搜归档同一约定)。
# 单点定义: 导入时的"建自定义作品" 与 反搜收件箱里的"手动入库" 都用它, 免得两处各写一份漂移。
_CUSTOM_SRC_DIR = "#其他来源#"


def _paths_snapshot() -> dict:
    """图库、路径设置和临时清理共用保存后的路径视图。"""
    return path_settings.snapshot(load_config)


def _library_services() -> LibraryServices:
    return LibraryServices(
        adopt_authors_from_folders=_adopt_authors_from_folders,
        cached_reconcile=lambda *a, **kw: _cached_reconcile(*a, **kw),
        cleanup_ingest_tmpdir=_cleanup_ingest_tmpdir,
        config=lambda: _config,
        db=_db,
        jpg_source_identity=_jpg_source_identity,
        kick_metadata_fill=lambda *a, **kw: _kick_metadata_fill(*a, **kw),
        labels_inline=lambda *a, **kw: _labels_inline(*a, **kw),
        new_ingest_tmpdir=_new_ingest_tmpdir,
        recycle_files=lambda *a, **kw: _recycle_files(*a, **kw),
        remove_if_identity=_remove_if_identity,
    )


def _wallpaper_services() -> WallpaperServices:
    """按调用时刻动态读取运行期配置和壁纸操作, 组装成壁纸路由用的服务表。

    所有回调都是 lambda/函数引用而非取值后的快照 —— 配置热更新、_db 重绑定之后,
    调用方每次经 services 拿到的都是当前实现, 不会拿到启动时的旧对象。
    """
    return WallpaperServices(
        get_config=lambda: _config,
        timer=lambda *args, **kwargs: threading.Timer(*args, **kwargs),
        db=lambda *a, **kw: _db(*a, **kw),
        wallpaper_file=lambda *a, **kw: _wallpaper_file(*a, **kw),
        orb_candidates=lambda *a, **kw: _wall_orb_candidates(*a, **kw),
        artwork_meta=lambda *a, **kw: _wall_artwork_meta(*a, **kw),
        duplicates_for=_wall_dupes_for,
        targets=_wall_targets,
        stable_targets=_wall_stable_targets,
        file_id=_wall_file_id,
        scan_active=_wall_scan_active,
        start_identity_upgrade=_wall_start_identity_upgrade,
        backfill_running=_wall_lib_backfill_running,
        cleanup_recycled_index=_wall_cleanup_recycled_index,
        local_img_url=_local_img_url,
        trash_root=_trash_root,
        recycle_files=lambda *a, **kw: _recycle_files(*a, **kw),
        shuffle_arg=_shuffle_arg,
        list_files=lambda *a, **kw: _wall_list_files(*a, **kw),
        candidates_dir=lambda *a, **kw: candidates_dir(*a, **kw),
        wallpaper_dir=lambda *a, **kw: wallpaper_dir(*a, **kw),
        wallpaper_recycle_dir=lambda *a, **kw: wallpaper_recycle_dir(*a, **kw),
        apply_wallpaper=lambda *a, **kw: apply_wallpaper(*a, **kw),
        file_change_token=lambda *a, **kw: file_change_token(*a, **kw),
        find_dupes=lambda *a, **kw: find_wall_dupes(*a, **kw),
        next_wallpaper=lambda *a, **kw: next_wallpaper(*a, **kw),
        prev_wallpaper=lambda *a, **kw: prev_wallpaper(*a, **kw),
        trace_current_wallpaper=lambda *a, **kw: trace_current_wallpaper(*a, **kw),
    )


def _register_online_search(app: Flask):
    from web.search import online_search

    online_search.register(
        app,
        get_db=lambda: _db(),
        get_search_client=lambda: _get_search_client(),
        reset_search_client=lambda: _reset_search_client(),
        get_pages_session=lambda: _pixiv_http_session_module(),
        get_feed_session=lambda: _pixiv_http_session(),
    )


def create_app() -> Flask:
    app = Flask(__name__)
    from web.wallpaper import wallpaper_admin, wallpaper_desktop, wallpaper_duplicates, wallpaper_files
    services = _wallpaper_services()
    wallpaper_admin.register(app, services, _notify_widget)

    # 全新环境第一次打开图库时，图片目录还不存在 —— 对账/扫描接口会直接
    # FileNotFoundError: ...\data\img。先建一个空目录（无副作用），
    # 让「刚装好、还没下载任何图」的图库是空列表而不是 500。
    try:
        Path(paths.user_data(_config["paths"].get("img_subdir") or "img")).mkdir(
            parents=True, exist_ok=True)
    except Exception:
        pass

    # 访问守卫在活动计时前执行。响应钩子逆序执行，先发写后通知，再记请求摘要。
    access.register(app, get_config=lambda: _config)
    activity.register(app, get_config=lambda: _config)
    dirty.register_after_write(app, mark_dirty=lambda *a, **kw: mark_dirty(*a, **kw))

    diagnostics.register_errors(app, reporter=lambda: _reporter())

    render_index_html = pages.register(app)

    event_bus.register(app, get_hub=lambda: _hub)
    diagnostics.register_health(app, cookies_path=lambda: _cookies_path())
    settings.register_onboarding(app)
    diagnostics.register_liveness(
        app, get_heartbeat=lambda: _heartbeat, client_count=lambda: _hub.client_count(),
    )

    dirty.register(app)
    lifecycle.register(app, get_heartbeat=lambda: _heartbeat)

    _register_online_search(app)

    auth.register(
        app,
        get_config=lambda: _config,
        cookies_path=lambda: _cookies_path(),
        load_account=lambda: _load_account(),
        get_search_client=lambda **kw: _get_search_client(**kw),
        reset_search_client=lambda: _reset_search_client(),
        reporter=lambda: _reporter(),
    )

    thumb_services = _thumb_services()
    thumbs.register(app, thumb_services)

    lifecycle.register_quit(
        app,
        get_quit_hook=lambda: _quit_hook,
        reporter=lambda: _reporter(),
        publish=lambda event: _hub.publish(event),
        cancel=lambda: _cancel_event.set(),
        abort_warm=lambda: thumbs.abort_warm(),
        kill_browsers=lambda: _kill_browsers_fast(),
    )

    # ---------------- 购物车 ----------------
    # 两次注册: 先登记下载状态路由, 再登记购物车条目路由, 保持原有路由顺序。
    def launch_cart(*args, **kwargs):
        return _launch_run_cart(*args, **kwargs)

    cart.register_items(app, get_db=lambda: _db(), launch=launch_cart)

    # 配置和可在运行中替换的回调按调用时的值解析。
    library_services = _library_services()

    library_catalog.register_download_status(app, library_services)

    cart.register_actions(
        app,
        get_db=lambda: _db(),
        get_config=lambda: _config,
        launch=launch_cart,
        is_busy=lambda: _cart_busy.is_set(),
        stop_tasks=lambda: _cancel_event.set(),
        start_lock=_TEMP_USE_LOCK,
    )

    # ---------------- 图库管理 ----------------

    _classify_url = library_sources.register(app, library_services)

    library_claims.register(
        app, library_services,
        _pixiv_http_session=_library_http_session,
        _labels=lambda *a, **kw: _labels(*a, **kw),
        mark_dirty=mark_dirty,
    )
    library_source_search.register(
        app, library_services,
        _classify_url=_classify_url,
        search_state=_SRC_SEARCH,
        mark_dirty=mark_dirty,
    )

    media = MediaSafety(
        load_config=lambda: load_config(),
        get_config=lambda: _config,
        db=lambda: _db(),
        content_check=lambda *args, **kw: _content_check(*args, **kw),
        wall_artwork_meta=lambda conn, ids: _wall_artwork_meta(conn, ids),
        trash_root=lambda: _trash_root(),
    )

    restore_old_version = library_backup_versions.register(
        app, library_services, safemode_on=media.safemode_on,
    )
    library_backups.register(
        app, library_services,
        restore_old_version=restore_old_version,
        mark_dirty=mark_dirty,
        get_copy_hook=lambda: _BACKUP_COPY_HOOK,
    )

    library_catalog.register_stats(app, library_services)

    library_authors.register(app, library_services,
        _classify_url=_classify_url,
        _fill_author_name_by_id=lambda *a, **kw: _fill_author_name_by_id(*a, **kw),
        _gather_works_into_author_folder=lambda *a, **kw: _gather_works_into_author_folder(*a, **kw),
        _sync_author_folder=lambda *a, **kw: _sync_author_folder(*a, **kw),
    )

    library_author_refresh.register(app, library_services,
        _classify_url=_classify_url,
        _pixiv_http_session=_library_http_session,
        _readable_author_name=_readable_author_name,
        _sync_author_folder=lambda *a, **kw: _sync_author_folder(*a, **kw),
    )

    library_similar.register(app, library_services)

    library_catalog.register_search(app, library_services,
        _lib_items=_lib_items,
    )

    tags.register(app,
        get_db=lambda: _db(),
        get_paths=lambda: _paths_snapshot(),
        is_local_request=access.is_local_request,
        mark_dirty=lambda *a, **kw: mark_dirty(*a, **kw),
    )

    library_catalog.register_listing(app, library_services,
        _auto_png_convert_new_disk_files=_auto_png_convert_new_disk_files,
        _lib_items=_lib_items,
        _lib_pages=_lib_pages,
        _reconcile_to_json=_reconcile_to_json,
        _with_dl_state=_with_dl_state,
    )

    image_routes.register_local(
        app, thumb_services,
        safemode_on=media.safemode_on,
        safe_media_response=media.safe_media_response,
    )

    wallpaper_desktop.register(
        app, services,
        _safemode_on=media.safemode_on,
        _media_release_ok=media.media_release_ok,
    )
    wallpaper_duplicates.register(app, services)
    wallpaper_files.register(
        app, services,
        _safemode_on=media.safemode_on,
        _media_release_ok=media.media_release_ok,
    )

    library_conversion.register(app, library_services,
        _encode_jpg=lambda *a, **kw: _encode_jpg(*a, **kw),
        _image_actual_info=_image_actual_info,
        _jpg_convert_targets=_jpg_convert_targets,
        _jpg_preview_issue=_jpg_preview_issue,
        _jpg_preview_take=_jpg_preview_take,
        _recycle_verified_file=_recycle_verified_file,
    )

    library_normalize.register(app, library_services,
        _normalize_preview_issue=_normalize_preview_issue,
        _normalize_preview_take=_normalize_preview_take,
        _reconcile_state=_reconcile_state,
    )

    library_trash.register_missing(app, library_services, mark_dirty=mark_dirty)

    library_catalog.register_facets(app, library_services)

    library_trash.register_trash(app, library_services,
        _apply_rel_moves=_apply_rel_moves,
        _trash_abs=_trash_abs,
        reporter=_reporter,
        mark_dirty=mark_dirty,
        _trash_root=_trash_root,
    )

    library_edit.register(app, library_services,
        _EDIT_FIELD_LABELS=_EDIT_FIELD_LABELS,
        _EDIT_INT_FIELDS=_EDIT_INT_FIELDS,
        _EDIT_TEXT_FIELDS=_EDIT_TEXT_FIELDS,
        _batch_author_place=_batch_author_place,
        _edit_dedupe_tags=_edit_dedupe_tags,
        _edit_int=_edit_int,
        _edit_norm_tags=_edit_norm_tags,
        _edit_text=_edit_text,
        _fill_author_name_by_id=lambda *a, **kw: _fill_author_name_by_id(*a, **kw),
        _gather_works_into_author_folder=lambda *a, **kw: _gather_works_into_author_folder(*a, **kw),
        _get_search_client=lambda *a, **kw: _get_search_client(*a, **kw),
        _labels=_labels,
        _meta_fill_state=_meta_fill_state,
        _pixiv_http_session=_library_http_session,
        _sync_author_folder=lambda *a, **kw: _sync_author_folder(*a, **kw),
        mark_dirty=mark_dirty,
    )

    _ck_load_report_from_disk = library_check.register(app, library_services,
        _TIDY_IMG_EXT=_TIDY_IMG_EXT,
        _artwork_label=_artwork_label,
        _cancel_event=_cancel_event,
        _cookies_path=_cookies_path,
        _get_search_client=lambda *a, **kw: _get_search_client(*a, **kw),
        _is_quitting=lifecycle.is_quitting,
        _load_account=_load_account,
        _meta_fill_state=_meta_fill_state,
        _organize_loose_images=_organize_loose_images,
        _readable_author_name=_readable_author_name,
        _refresh_author_names=_refresh_author_names,
        _reporter=_reporter,
        _tidy_build_plans=lambda *a, **kw: _tidy_build_plans(*a, **kw),
        _tidy_dir_is_disposable=_tidy_dir_is_disposable,
        mark_dirty=mark_dirty,
    )

    operations.register(app)

    # 标签分区和图库整理共用同一组任务和互斥锁。
    _tidy_jobs = {}
    _tidy_jobs_lock = threading.Lock()
    _tidy_run_guard = threading.Lock()   # 同一图库同一时间只允许一个整理执行器
    library_tidy.register_dedup(app, library_services)
    library_backups.register_manual(app, library_services)
    library_tidy.register(app, library_services,
        _tidy_apply_plans=lambda *a, **kw: _tidy_apply_plans(*a, **kw),
        _tidy_build_plans=lambda *a, **kw: _tidy_build_plans(*a, **kw),
        _tidy_jobs=_tidy_jobs,
        _tidy_jobs_lock=_tidy_jobs_lock,
        _tidy_run_guard=_tidy_run_guard,
    )

    # 与 library_tidy 共用同一套整理任务状态（_tidy_jobs / 锁 / 运行守卫）
    tag_apply.register(app,
        get_db=lambda: _db(),
        get_config=lambda: _config,
        wallpaper_file=lambda: wallpaper_file(),
        cached_reconcile=lambda *a, **kw: _cached_reconcile(*a, **kw),
        mark_dirty=lambda *a, **kw: mark_dirty(*a, **kw),
        tidy_jobs=_tidy_jobs,
        tidy_jobs_lock=_tidy_jobs_lock,
        tidy_run_guard=_tidy_run_guard,
    )

    library_tidy.register_claim(app, library_services)

    # 沿用原路由顺序。反搜和采纳只使用同一个收件箱路径校验函数。
    reverse_search.register_status(
        app, get_config=lambda: _config, source_search_state=_SRC_SEARCH,
    )
    reverse_adopt.register(
        app,
        get_config=lambda: _config,
        get_db=lambda: _db(),
        reporter=lambda: _reporter(),
        record_ingested_conversions=lambda *a, **kw: _record_ingested_conversions(*a, **kw),
        mark_dirty=lambda *a, **kw: mark_dirty(*a, **kw),
        resolve_input=reverse_search.resolve_input,
        get_custom_src_dir=lambda: _CUSTOM_SRC_DIR,
        file_change_token=lambda *a, **kw: file_change_token(*a, **kw),
    )
    reverse_search.register_actions(
        app,
        get_config=lambda: _config,
        get_db=lambda: _db(),
        reporter=lambda: _reporter(),
        recycle_files=lambda *a, **kw: _recycle_files(*a, **kw),
        cached_reconcile=lambda *a, **kw: _cached_reconcile(*a, **kw),
        mark_dirty=lambda *a, **kw: mark_dirty(*a, **kw),
        start_lock=_TEMP_USE_LOCK,
    )

    library_imports.register_upload(app, library_services,
        _ingest_image_file=_ingest_image_file,
        _organize_loose_images=_organize_loose_images,
        _record_ingested_conversions=_record_ingested_conversions,
    )

    diagnostics.register_version(app, render_index_html=render_index_html)

    # ---------------- 📁 从本地文件夹导入 (外部源文件保持原位) ----------------
    library_imports.register_paths(app, library_services,
        _import_build_plan=_import_build_plan,
        _import_check_snapshot=_import_check_snapshot,
        _import_execute_plan=lambda *a, **kw: _import_execute_plan(*a, **kw),
        _import_replan=_import_replan,
        _import_snapshot=_import_snapshot,
        _import_source_key=_import_source_key,
        _pick_files_dialog=_pick_files_dialog,
        _pick_folder_dialog=_pick_folder_dialog,
    )

    image_routes.register_proxy(app)

    pixiv_account.register(
        app,
        get_session=_library_http_session,
        reporter=lambda: _reporter(),
    )

    # ---- 作者关注状态: 按「Pixiv 账号 + 作者 ID」缓存最后一次确认值 ----
    library_author_actions.register(app, library_services,
        _load_account=lambda *a, **kw: _load_account(*a, **kw),
        _pixiv_http_session=_library_http_session,
        _reporter=_reporter,
        mark_dirty=mark_dirty,
        web_follow=lambda *a, **kw: web_follow(*a, **kw),
        web_follow_state=lambda *a, **kw: web_follow_state(*a, **kw),
        web_unfollow=lambda *a, **kw: web_unfollow(*a, **kw),
    )

    settings.register(
        app,
        get_config=lambda: _config,
        get_launcher_apply=lambda: _launcher_apply,
        get_tunnel_status=lambda: _tunnel_status,
        get_tunnel_set=lambda: _tunnel_set,
        mark_dirty=lambda *args, **kw: mark_dirty(*args, **kw),
    )
    path_settings.register(
        app,
        get_paths=lambda: _paths_snapshot(),
        mark_dirty=lambda *args, **kw: mark_dirty(*args, **kw),
    )
    temp_cleanup.register(app, _temp_services())
    ai_settings.register(
        app, services,
        mark_dirty=lambda *args, **kw: mark_dirty(*args, **kw),
        reporter=lambda: _reporter(),
        notify_widget=lambda: _notify_widget(),
    )

    # 启动收尾: ① 把上次停在 running 的任务记录标成"异常中断"(关页面后进程被守护线程
    # 直接退出的痕迹), 前端启动时会提示是否继续; ② 把上次的体检报告读回内存。
    try:
        _journal_mark_interrupted()
    except Exception:
        pass
    _ck_load_report_from_disk()

    return app


def _clear_search_client_on_exit() -> None:
    global _search_client, _search_client_headless
    with _client_lock:
        _search_client = None
        _search_client_headless = True


def _kill_browsers_fast() -> None:
    """主程序和网页退出共用快速清理入口。"""
    lifecycle.kill_browsers_fast(
        search_driver=getattr(_search_client, "_driver", None),
        detach_manual_driver=auth.detach_manual_driver,
        clear_search_client=_clear_search_client_on_exit,
    )


def _close_all_browsers() -> None:
    lifecycle.close_all_browsers(
        reset_search_client=_reset_search_client,
        detach_manual_driver=auth.detach_manual_driver,
    )


# 正常退出的清理钩子只在模块加载时注册一次。
atexit.register(_close_all_browsers)
