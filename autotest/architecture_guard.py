"""T87 在冒烟测试中检查路由归属、依赖方向和共享状态。"""

import ast

_PAGE_HELPERS = {"_asset_ver", "_render_index_html", "render_index_html"}
_ACCESS_HELPERS = {"_guard_access", "_pin_token", "_is_local_request", "is_local_request"}
_DIRTY_HELPERS = {"_mark_dirty_after_write", "_dirty_snapshot", "_scopes_for_request",
                  "_sync_changed"}
# 安全模式与媒体响应的实现在 web/media/media_safety.py 的 MediaSafety 里，每应用实例一份。
_MEDIA_HELPERS = {"_safemode_on", "_media_mask_response", "_media_release_ok",
                  "_wall_index_row", "_wall_media_rating", "_trash_media_rating",
                  "_library_media_rating", "_media_bytes_response",
                  "_safe_media_response"}
_MEDIA_PUBLIC = {"safemode_on", "media_release_ok", "safe_media_response"}
_OWNERS = {
    "web/media/media_safety.py": _MEDIA_HELPERS | _MEDIA_PUBLIC,
    "web/wallpaper/wallpaper_state.py": {"_WALL_OP_LOCK", "_WALL_FILES", "_WALL_DUPES"},
    "web/library/maintenance/library_check_state.py": {"_TASK_JOURNAL_LOCK", "_check_state",
                                   "_self_check_state"},
    "web/server.py": {"_tidy_jobs", "_tidy_jobs_lock", "_tidy_run_guard",
                      "_SRC_SEARCH", "_client_lock", "_search_client",
                      "_search_client_headless", "_cancel_event",
                      "_TEMP_USE_LOCK", "_launcher_apply", "_tunnel_status", "_tunnel_set",
                      "_heartbeat", "_hub", "_quit_hook"},
    "web/system/dirty.py": {"_dirty_state", "_dirty_lock", "_DIRTY_SCOPES",
                     "_DIRTY_ID_CAP", "_SYNC_CHANGE_KEYS"},
    "web/system/lifecycle.py": {"_quitting", "_quit_lock"},
    "web/system/access.py": {"_ACCESS_COOKIE", "_UNLOCK_PAGE"},
    "web/system/activity.py": {"_ACT_STATE", "_ACT_START_LOCK"},
    "web/search/online_search.py": {"_feed_lock", "_feed_cache", "_ai_fill_cache"},
    "web/library/backup/library_backup_jobs.py": {"_BACKUP_JOBS", "_BACKUP_JOB_LOCK"},
    "web/library/sources/library_claims.py": {"_CLAIM_BATCH"},
    "web/library/library_similar.py": {"_ls_lock", "_ls_searcher", "_SIM_TASK",
                               "_SIM_TASK_LOCK"},
    "web/download/download_tasks.py": {"_cart_busy", "_cart_rerun", "_cart_requests"},
    "web/search/reverse_search.py": {"_REVERSE_PROGRESS", "_REVERSE_UPLOAD_LOCK"},
    "web/search/reverse_adopt.py": {"_ADOPT_TASK_LOCK", "_ADOPT_EXEC_LOCK",
                            "_ADOPT_TASK", "_ADOPT_TASK_EVENTS",
                            "_ADOPT_TASK_HOOK"},
    "web/library/tags.py": {"_TAG_PARTITION_STATE_LOCK"},
    "web/library/tag_apply.py": {"_TAG_APPLY_STATE_LOCK"},
    "web/library/authors/library_author_moves.py": {"_BATCH_AUTHOR_STATE_LOCK"},
    "web/account/auth.py": {"_manual_lock", "_manual_driver", "_login_state",
                    "_login_attempt"},
    "web/account/pixiv_account.py": {"_account_probing", "_account_probe_lock",
                            "_account_revision"},
    "web/media/thumbs.py": {"_thumb_task_lock", "_thumb_task",
                      "_thumb_warm_state", "_thumb_warm_thread"},
    "web/media/thumb_cache.py": {"_thumb_lock", "_valid_names_cache", "_img_size_cache"},
    "web/settings/temp_cleanup.py": {"_TEMP_TASK", "_TEMP_TASK_LOCK", "_TEMP_EXEC_LOCK",
                            "_TEMP_TASK_EVENTS", "_TEMP_TASK_ROOT", "_TEMP_TASK_HOOK"},
    # 全部恢复后台任务的锁与状态只在 library_trash_restore 里。
    "web/library/trash/library_trash_restore.py": {"_trash_restore_lock", "_trash_restore_task"},
    # 缺集后台任务的状态与锁只在 library_missing 里。
    "web/library/trash/library_missing.py": {"_MISS_TASK", "_MISS_TASK_LOCK", "_MISS_EXEC_LOCK"},
    # 入库临时目录登记、导入任务状态和锁各有唯一归属。
    "web/library/imports/ingest_temp.py": {"_ACTIVE_INGEST_DIRS"},
    "web/library/imports/library_imports.py": {"_import_jobs", "_import_previews",
                               "_import_jobs_lock", "_import_previews_lock",
                               "_import_run_guard"},
    # 转 JPG 与手动 PNG 的预览缓存、锁与 TTL 只在 library_conversion_previews 里。
    "web/library/imports/library_conversion_previews.py": {
        "_JPG_PREVIEWS", "_JPG_PREVIEWS_LOCK", "_JPG_PREVIEW_TTL",
        "_NORMALIZE_PREVIEWS", "_NORMALIZE_PREVIEWS_LOCK",
        "_NORMALIZE_PREVIEW_TTL"},
    # 对账状态、锁与 TTL 只在 library_reconcile 里，server 只保留导入别名。
    "web/library/maintenance/library_reconcile.py": {"_reconcile_state", "_reconcile_ro_state",
                                 "_reconcile_lock", "_RECONCILE_TTL"},
    # 壁纸、元数据、视图、编辑字段与回收站索引迁移后，状态只在目标模块定义。
    "web/library/maintenance/library_metadata.py": {"_meta_fill_state", "_page_count_fill_state",
                                "_FILL_STATE_LOCK"},
    "web/library/library_views.py": {"_ABS_PATH_CACHE", "_ABS_PATH_CACHE_MAX"},
    "web/library/library_edit_fields.py": {"_EDIT_CONTROL_FIELDS", "_EDIT_TEXT_FIELDS",
                                   "_EDIT_INT_FIELDS", "_EDIT_FIELD_LABELS"},
    "web/wallpaper/wallpaper_targets.py": {"_WALL_INDEX_WARNING"},
}
_FORBIDDEN_ASSIGN = {
    "_login_lock": "登录与手动浏览器必须共用 web/account/auth.py 的 _manual_lock，"
                   "禁止重复定义 _login_lock",
    "_thumb_dir_cache": "切换数据目录后须使用当前目录，禁止缓存旧的缩略图根路径",
}
_ROUTE_METHODS = {"route", "get", "post", "put", "patch", "delete", "add_url_rule", "endpoint"}
# 整理规划/执行算法归 web/library/maintenance/library_tidy_plans.py 与 web/library/maintenance/library_tidy_apply.py，
# server 只保留导入别名与兼容转发，禁止算法回流。
_TIDY_ALGO_OWNERS = {
    "_tidy_build_plans": "web/library/maintenance/library_tidy_plans.py 的 build_plans",
    "build_plans": "web/library/maintenance/library_tidy_plans.py",
    "apply_plans": "web/library/maintenance/library_tidy_apply.py",
    "_tidy_dir_is_disposable": "web/library/maintenance/library_tidy_plans.py",
    "_tidy_parent_prefix": "web/library/maintenance/library_moves.py",
    "_is_author_folder": "web/library/maintenance/library_moves.py",
    "_normalize_waifu_tail": "web/library/maintenance/library_tidy_plans.py",
    "_is_meaningless_filename": "web/library/maintenance/library_tidy_plans.py",
}
# 作者目录管理与批量归集算法归 library_author_folders / library_author_moves，
# server 只保留同名转发，禁止算法回流。
_AUTHOR_FOLDER_OWNERS = {
    "sync_author_folder": "web/library/authors/library_author_folders.py",
    "gather_works_into_author_folder": "web/library/authors/library_author_folders.py",
    "batch_author_place": "web/library/authors/library_author_moves.py",
    "_batch_author_record_unrecovered": "web/library/authors/library_author_moves.py",
    "_batch_author_registrations": "web/library/authors/library_author_moves.py",
    "_batch_author_target_rel": "web/library/authors/library_author_moves.py",
    "_batch_author_target_ok": "web/library/authors/library_author_moves.py",
    "_batch_author_plan": "web/library/authors/library_author_moves.py",
    "_batch_author_apply_one": "web/library/authors/library_author_moves.py",
}
# server 中仅允许存在的同名薄转发：转发目标必须是对应模块的同名函数。
_AUTHOR_FOLDER_FORWARDS = {
    "_sync_author_folder": ("library_author_folders", "sync_author_folder"),
    "_gather_works_into_author_folder": ("library_author_folders",
                                        "gather_works_into_author_folder"),
    "_batch_author_place": ("library_author_moves", "batch_author_place"),
}
# server 只允许用单条 return 转发到对应业务函数。
_THIN_FORWARDS = {
    **_AUTHOR_FOLDER_FORWARDS,
    "_import_replan": ("library_import_plans", "replan"),
    "_import_build_plan": ("library_import_plans", "build_plan"),
    "_import_execute_plan": ("library_import_plans", "execute_plan"),
    "_new_ingest_tmpdir": ("ingest_temp", "new_ingest_tmpdir"),
    "_cleanup_ingest_tmpdir": ("ingest_temp", "cleanup_ingest_tmpdir"),
    "_recycle_verified_file": ("library_recycle", "recycle_verified_file"),
    "_auto_png_cleanup_pending": ("library_auto_png", "cleanup_pending"),
    "_auto_png_convert_new_disk_files": ("library_auto_png", "convert_new_disk_files"),
    "_ingest_image_file": ("library_ingest", "ingest_image_file"),
    "_record_ingested_conversions": ("library_ingest", "record_ingested_conversions"),
    "_jpg_convert_targets": ("library_conversion_files", "jpg_convert_targets"),
    "_cached_reconcile": ("library_reconcile", "cached_reconcile"),
    "_organize_loose_images": ("library_organize", "organize_loose_images"),
    "_wall_identity_upgrade_task": ("wallpaper_identity", "identity_upgrade_task"),
    "_wall_start_identity_upgrade": ("wallpaper_identity", "start_identity_upgrade"),
    "_wall_dupes_for": ("wallpaper_matches", "dupes_for"),
    "_wall_existing_payload": ("wallpaper_matches", "existing_payload"),
    "_wall_stable_targets": ("wallpaper_targets", "stable_targets"),
    "_wall_targets": ("wallpaper_targets", "targets"),
    "_wall_cleanup_recycled_index": ("wallpaper_targets", "cleanup_recycled_index"),
    "_kick_metadata_fill": ("library_metadata", "kick_metadata_fill"),
    "_normalize_timestamps_at_startup": ("library_metadata",
                                         "normalize_timestamps_at_startup"),
    "_backfill_page_counts": ("library_metadata", "backfill_page_counts"),
    "_fill_author_name_by_id": ("library_metadata", "fill_author_name_by_id"),
    "_refresh_author_names": ("library_metadata", "refresh_author_names"),
    "_lib_items": ("library_views", "lib_items"),
    "_lib_pages": ("library_views", "lib_pages"),
    "_labels": ("library_views", "labels"),
    "_labels_inline": ("library_views", "labels_inline"),
}
# 转 JPG 与手动 PNG 的实现归 library_conversion_files / library_conversion_previews，
# server 只保留 _jpg_convert_targets 薄转发，其余名称一律禁止重定义。
_CONVERSION_OWNERS = {
    "encode_jpg": "web/library/imports/library_conversion_files.py",
    "_encode_jpg": "web/library/imports/library_conversion_files.py",
    "image_actual_info": "web/library/imports/library_conversion_files.py",
    "_image_actual_info": "web/library/imports/library_conversion_files.py",
    "jpg_source_identity": "web/library/imports/library_conversion_files.py",
    "_jpg_source_identity": "web/library/imports/library_conversion_files.py",
    "remove_if_identity": "web/library/imports/library_conversion_files.py",
    "_remove_if_identity": "web/library/imports/library_conversion_files.py",
    "jpg_convert_targets": "web/library/imports/library_conversion_files.py",
    "jpg_preview_issue": "web/library/imports/library_conversion_previews.py",
    "_jpg_preview_issue": "web/library/imports/library_conversion_previews.py",
    "jpg_preview_take": "web/library/imports/library_conversion_previews.py",
    "_jpg_preview_take": "web/library/imports/library_conversion_previews.py",
    "normalize_preview_issue": "web/library/imports/library_conversion_previews.py",
    "_normalize_preview_issue": "web/library/imports/library_conversion_previews.py",
    "normalize_preview_take": "web/library/imports/library_conversion_previews.py",
    "_normalize_preview_take": "web/library/imports/library_conversion_previews.py",
}
# server 中不得出现这些无前导下划线的实现名，防止业务实现回流。
_NO_UNDERSCORE_FORWARDS = {
    "recycle_verified_file", "cleanup_pending", "convert_new_disk_files",
    "ingest_image_file", "record_ingested_conversions",
    "adopt_authors_from_folders", "reconcile_to_json", "cached_reconcile",
    "organize_loose_images",
}

# 旧入口直接复用业务模块的函数，避免在 server 中维护第二份实现。
_MIGRATED_ALIASES = {
    "_wall_scan_active": ("wallpaper_identity", "scan_active"),
    "_wall_identity_key": ("wallpaper_identity", "_wall_identity_key"),
    "_wall_identity_stamp": ("wallpaper_identity", "identity_stamp"),
    "_wall_lib_backfill_running": ("wallpaper_identity", "lib_backfill_running"),
    "_wall_artwork_meta": ("wallpaper_matches", "artwork_meta"),
    "_shuffle_arg": ("wallpaper_targets", "shuffle_arg"),
    "_wall_file_id": ("wallpaper_targets", "file_id"),
    "_readable_author_name": ("library_metadata", "readable_author_name"),
    "_abs_path": ("library_views", "_abs_path"),
    "_with_dl_state": ("library_views", "with_dl_state"),
    "_artwork_label": ("library_views", "artwork_label"),
    "_edit_text": ("library_edit_fields", "edit_text"),
    "_edit_norm_tags": ("library_edit_fields", "edit_norm_tags"),
    "_edit_dedupe_tags": ("library_edit_fields", "edit_dedupe_tags"),
    "_edit_int": ("library_edit_fields", "edit_int"),
    "_ps_dialog_preamble": ("desktop_files", "_ps_dialog_preamble"),
    "_run_ps_dialog": ("desktop_files", "_run_ps_dialog"),
    "_pick_folder_dialog": ("desktop_files", "pick_folder_dialog"),
    "_pick_files_dialog": ("desktop_files", "pick_files_dialog"),
    "_recycle_files": ("desktop_files", "recycle_files"),
    "_trash_root": ("library_trash_paths", "trash_root"),
    "_apply_rel_moves": ("library_trash_paths", "apply_rel_moves"),
    "_trash_abs": ("library_trash_paths", "trash_abs"),
}
_MIGRATED_IMPLEMENTATIONS = {
    name for _, name in (*_MIGRATED_ALIASES.values(), *_THIN_FORWARDS.values())
}
_IMPORT_PLAN_ALIASES = {"_import_snapshot", "_import_check_snapshot", "_import_source_key"}
_IMPORT_PLAN_FUNCTIONS = {"replan", "build_plan", "execute_plan"}
_SERVER_MODULES = ("server", "web.server")


def _registers_route(node) -> bool:
    """检查 app 的注册调用，无需解析路径。client.get 和 cache.get 不属于注册。"""
    return (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
            and isinstance(node.func.value, ast.Name) and node.func.value.id == "app"
            and node.func.attr in _ROUTE_METHODS)


def _is_server_import(node):
    if isinstance(node, ast.Import):
        return any(a.name in _SERVER_MODULES
                   or a.name.split(".")[0] == "server" for a in node.names)
    if not isinstance(node, ast.ImportFrom):
        return False
    if node.module in _SERVER_MODULES:
        return True
    if node.module in (None, "web"):
        return any(a.name == "server" for a in node.names)
    return False


def _check_tidy_apply_forward(node) -> str | None:
    """_tidy_apply_plans 只能是 library_tidy_apply.apply_plans 的单 return 转发。"""
    body = list(node.body)
    if body and isinstance(body[0], ast.Expr) and isinstance(body[0].value, ast.Constant) \
            and isinstance(body[0].value.value, str):
        body = body[1:]          # 允许 docstring
    if len(body) != 1 or not isinstance(body[0], ast.Return):
        return ("_tidy_apply_plans 只能单个 return 转发 "
                "library_tidy_apply.apply_plans(...)，算法归 web/library/maintenance/library_tidy_apply.py")
    call = body[0].value
    if not (isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)
            and call.func.attr == "apply_plans"
            and isinstance(call.func.value, ast.Name)
            and call.func.value.id == "library_tidy_apply"):
        return ("_tidy_apply_plans 只能单个 return 转发 "
                "library_tidy_apply.apply_plans(...)，算法归 web/library/maintenance/library_tidy_apply.py")
    return None


def _check_thin_forward(name: str, node) -> str | None:
    """server 的 _sync_author_folder、_import_replan 等只能是目标函数单 return 转发。"""
    mod, attr = _THIN_FORWARDS[name]
    msg = f"{name} 只能单个 return 转发 {mod}.{attr}(...)，实现归 {mod} 模块"
    body = list(node.body)
    if body and isinstance(body[0], ast.Expr) and isinstance(body[0].value, ast.Constant) \
            and isinstance(body[0].value.value, str):
        body = body[1:]          # 允许 docstring
    if len(body) != 1 or not isinstance(body[0], ast.Return):
        return msg
    call = body[0].value
    if not (isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)
            and call.func.attr == attr
            and isinstance(call.func.value, ast.Name)
            and call.func.value.id == mod):
        return msg
    return None


def find_violations(rel: str, source: str) -> list[str]:
    rel = rel.replace("\\", "/").removeprefix("./")
    if not rel.startswith("web/") or not rel.endswith(".py"):
        return []
    errors = []
    for node in ast.walk(ast.parse(source, filename=rel)):
        msg = None
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
            for owner, names in _OWNERS.items():
                if node.id in names and owner != rel:
                    msg = f"{node.id} 由 {owner} 定义，请复用已有对象"
            if rel == "web/server.py" and node.id in _MIGRATED_ALIASES:
                msg = f"{node.id} 应直接导入，不能重新赋值"
            if node.id in _FORBIDDEN_ASSIGN:
                msg = _FORBIDDEN_ASSIGN[node.id]
        elif rel == "web/server.py":
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                if node.name in _PAGE_HELPERS:
                    msg = f"{node.name} 应由 web/system/pages.py 定义"
                elif node.name in _ACCESS_HELPERS:
                    msg = f"{node.name} 应由 web/system/access.py 定义"
                elif node.name in _DIRTY_HELPERS:
                    msg = f"{node.name} 应由 web/system/dirty.py 定义"
                elif node.name in _MEDIA_HELPERS or node.name in _MEDIA_PUBLIC:
                    msg = (f"{node.name} 应作为 MediaSafety 方法定义在 "
                           "web/media/media_safety.py，由 create_app 注入")
                elif node.name == "_tidy_apply_plans":
                    msg = _check_tidy_apply_forward(node)
                elif node.name in _TIDY_ALGO_OWNERS:
                    msg = f"{node.name} 应由 {_TIDY_ALGO_OWNERS[node.name]} 定义"
                elif node.name in _THIN_FORWARDS:
                    msg = _check_thin_forward(node.name, node)
                elif node.name in _MIGRATED_ALIASES:
                    owner = _MIGRATED_ALIASES[node.name][0]
                    msg = f"{node.name} 的实现归 {owner} 模块，server 只保留导入别名"
                elif node.name in _MIGRATED_IMPLEMENTATIONS:
                    msg = f"{node.name} 的实现应放在业务模块中"
                elif node.name in _CONVERSION_OWNERS:
                    msg = (f"{node.name} 应由 {_CONVERSION_OWNERS[node.name]} 定义"
                           "，server 不得重定义")
                elif node.name in _NO_UNDERSCORE_FORWARDS:
                    msg = (f"{node.name} 的实现归业务模块，server 只保留带下划线的"
                           "同名薄转发")
                elif node.name in _AUTHOR_FOLDER_OWNERS:
                    msg = (f"{node.name} 应由 {_AUTHOR_FOLDER_OWNERS[node.name]} 定义"
                           "，server 只保留同名转发")
                elif node.name in _IMPORT_PLAN_ALIASES or node.name in _IMPORT_PLAN_FUNCTIONS:
                    msg = f"{node.name} 的实现归 web/library/imports/library_import_plans.py，server 不得重定义"
                elif node.name in ("_adopt_authors_from_folders",
                                   "_reconcile_to_json"):
                    msg = (f"{node.name} 的实现归业务模块，server 只保留导入别名或薄转发")
                elif node.name.startswith("_trash_restore_"):
                    msg = (f"{node.name} 应由 web/library/trash/library_trash_restore.py 定义并运行"
                           "，server 只组装")
                elif node.name in ("_miss_run", "_miss_snapshot_locked"):
                    msg = (f"{node.name} 应由 web/library/trash/library_missing.py 定义并运行"
                           "，server 只组装")
            if _registers_route(node):
                msg = f"请在独立业务模块注册 {ast.unparse(node)}，由 server.py 组装"
        elif rel in ("web/library/imports/library_conversion_files.py",
                     "web/library/imports/library_conversion_previews.py") and \
                isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and \
                node.name in _CONVERSION_OWNERS:
            owner = _CONVERSION_OWNERS[node.name]
            if owner != rel:
                msg = f"{node.name} 应由 {owner} 定义，转换实现不得串模块"
        elif rel in ("web/library/imports/library_import_plans.py", "web/library/imports/ingest_temp.py") and \
                isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and \
                node.name in _IMPORT_PLAN_ALIASES:
            msg = f"{node.name} 仅作 server 导入别名，原函数归 web/library/imports/library_import_plans.py"
        elif _is_server_import(node):
            msg = "业务模块禁止反向导入 server，请显式传入依赖或从状态模块导入"
        if msg:
            errors.append(f"{rel}:{node.lineno}: {msg}")
    return errors


_SELF_CASES = (
    # 新增路由也不得直接注册在 server.py，包括变量和动态路径。
    ("web/server.py", "app.get('/api/brand-new')(f)", True),
    ("web/server.py", "app.get('/custom')(f)", True),
    ("web/server.py", "@app.route(route_name)\ndef f(): pass", True),
    ("web/server.py", "app.add_url_rule(rule=f'/api/{name}', view_func=f)", True),
    ("web/server.py", "@app.endpoint('index')\ndef index(): pass", True),
    ("web/server.py", "client.post('/api/focus')", False),
    ("web/server.py", "app.config.get('TESTING')", False),
    ("web/other.py", "app.get('/api/brand-new')(f)", False),
    ("web/server.py", "app.get('/api/events')(f)", True),
    ("web/server.py", "app.post('/api/focus')(f)", True),
    ("web/server.py", "app.get('/api/dirty')(f)", True),
    ("web/server.py", "app.get('/api/heartbeat')(f)", True),
    ("web/server.py", "app.post('/api/bye')(f)", True),
    ("web/server.py", "app.post('/api/app/quit')(f)", True),
    ("web/system/event_bus.py", "app.get('/api/events')(f)", False),
    ("web/system/dirty.py", "app.get('/api/dirty')(f)", False),
    ("web/system/lifecycle.py", "app.post('/api/app/quit')(f)", False),
    ("web/system/event_bus.py", "_hub = EventHub()", True),
    ("web/system/lifecycle.py", "_heartbeat = {}", True),
    ("web/system/lifecycle.py", "_quit_hook = None", True),
    ("web/server.py", "_quit_hook = None", False),
    ("web/server.py", "_quitting = False", True),
    ("web/server.py", "_quit_lock = threading.Lock()", True),
    ("web/system/lifecycle.py", "_quitting = False\n_quit_lock = threading.Lock()", False),
    ("web/server.py", "_dirty_state = {}", True),
    ("web/server.py", "_dirty_lock = threading.Lock()", True),
    ("web/system/dirty.py", "_dirty_state = {}\n_dirty_lock = threading.Lock()", False),
    ("web/server.py", "@app.after_request\ndef _mark_dirty_after_write(resp): pass", True),
    ("web/server.py", "def _dirty_snapshot(): pass", True),
    ("web/server.py", "def _scopes_for_request(): pass", True),
    ("web/server.py", "def _sync_changed(resp): pass", True),
    ("web/server.py", "def mark_dirty(*scopes): pass", False),
    ("web/server.py", "cache.get('/api/library/items')", False),
    ("web/server.py", "requests.get('/api/wallpaper/list')", False),
    ("web/other.py", "from web import server", True),
    ("web/other.py", "from .server import create_app", True),
    ("web/other.py", "_TASK_JOURNAL_LOCK = threading.Lock()", True),
    ("web/server.py", "@app.route('/api/library/similar')\ndef f(): pass\n",
     True),
    ("web/server.py",
     "@app.route('/api/library/download-status')\ndef f(): pass\n", True),
    ("web/server.py",
     "app.get('/api/library/download-status')(f)\n", True),
    ("web/server.py",
     "@app.route('/api/library/similar/task')\ndef f(): pass\n", True),
    ("web/server.py",
     "app.add_url_rule('/api/library/similar/task', view_func=g)\n", True),
    ("web/server.py",
     "app.post('/api/library/similar')(f)\n", True),
    ("web/server.py",
     "@app.route('/api/library/<path:suffix>')\ndef f(): pass\n",
     True),
    ("web/server.py", "@app.route('/api/library/mine')\ndef f(): pass\n", True),
    ("web/server.py", "app.add_url_rule('/api/wallpaper/new', view_func=g)\n", True),
    ("web/other.py", "import server\n", True),
    ("web/other.py", "import web.server\n", True),
    ("web/other.py", "import web.server as s\n", True),
    ("web/other.py", "from web.server import x\n", True),
    ("web/other.py", "from . import server\n", True),
    ("web/other.py", "from .. import server\n", True),
    ("web/other.py", "from ...server import f\n", True),
    ("web/other.py", "from ... import server\n", True),
    ("web/other.py", "from ..server import f\n", True),
    ("web/library/tidy.py", "from .. import server\n", True),
    ("web/library/tidy.py", "from . import server\n", True),
    ("web/other.py", "from .. import library_views\n", False),
    ("web/other.py", "from ..library_views import f\n", False),
    ("web/other.py", "from .. import x as server\n", False),
    ("web/other.py", "from . import library_check\n", False),
    ("web/other.py", "from .state import x\n", False),
    ("web/other.py", "from .services import helper\n", False),
    ("web/server.py", "app.route('/api/library/mine')(f)\n", True),
    ("web/server.py", "app.get('/api/tasks/resume')(f)\n", True),
    ("web/server.py", "app.get('/api/authors/follow-state')(f)\n", True),
    ("web/server.py", "app.get('/api/pixiv/follow-status')(f)\n", True),
    ("web/server.py", "app.post('/api/pixiv/follow')(f)\n", True),
    ("web/server.py", "app.get('/api/pixiv/other')(f)\n", True),
    ("web/server.py",
     "app.add_url_rule(rule='/api/wallpaper/new', view_func=g)\n", True),
    ("web/wallpaper/wallpaper_state.py", "_WALL_FILES = {}\n", False),
    ("web/other.py", "_WALL_FILES = {}\n", True),
    ("web/other.py", "if True:\n    _tidy_jobs = 1\n", True),
    ("web/library/backup/library_backup_jobs.py",
     "_BACKUP_JOBS = {}\n_BACKUP_JOB_LOCK = threading.Lock()\n", False),
    ("web/server.py", "_BACKUP_JOBS = {}\n", True),
    ("web/server.py", "_BACKUP_JOB_LOCK = threading.Lock()\n", True),
    ("web/library/backup/library_backups.py", "_BACKUP_JOBS = {}\n", True),
    ("web/library/backup/library_backups.py", "_BACKUP_JOB_LOCK = threading.Lock()\n", True),
    ("web/server.py",
     "app.route('/api/library/db-backup/job/<jid>')(f)\n", True),
    ("web/server.py", "_SRC_SEARCH = {}\n", False),
    ("web/library/sources/library_source_search.py", "_SRC_SEARCH = {}\n", True),
    ("web/library/sources/library_sources.py", "_SRC_SEARCH = {}\n", True),
    ("web/library/sources/library_claims.py", "_SRC_SEARCH = {}\n", True),
    ("web/server.py", "_CLAIM_BATCH = {}\n", True),
    ("web/library/sources/library_claims.py", "_CLAIM_BATCH = {}\n", False),
    ("web/library/sources/library_source_search.py", "_CLAIM_BATCH = {}\n", True),
    ("web/server.py", "_CLAIM_BATCH = None\nif True:\n    _CLAIM_BATCH = {}\n", True),
    ("web/server.py",
     "@app.route('/api/library/source-detect')\ndef f(): pass\n", True),
    ("web/server.py",
     "app.post('/api/library/source-set')(f)\n", True),
    ("web/server.py",
     "@app.route('/api/library/claim-pixiv')\ndef f(): pass\n", True),
    ("web/server.py",
     "app.get('/api/library/claim-batch/status')(f)\n", True),
    ("web/server.py",
     "@app.route('/api/library/claim-batch')\ndef f(): pass\n", True),
    ("web/server.py",
     "app.route('/api/library/source-search')(f)\n", True),
    ("web/server.py",
     "app.add_url_rule('/api/library/batch-source-search', view_func=g)\n",
     True),
    ("web/library/sources/library_sources.py",
     "@app.route('/api/library/source-detect')\ndef f(): pass\n", False),
    ("web/library/sources/library_claims.py",
     "app.route('/api/library/claim-batch')(f)\n", False),
    ("web/library/library_similar.py",
     "_ls_lock = threading.Lock()\n_ls_searcher = None\n_SIM_TASK = {}\n"
     "_SIM_TASK_LOCK = threading.Lock()\n", False),
    ("web/server.py", "_ls_lock = threading.Lock()\n", True),
    ("web/server.py", "_ls_searcher = None\n", True),
    ("web/server.py", "_SIM_TASK = {}\n", True),
    ("web/server.py", "_SIM_TASK_LOCK = threading.Lock()\n", True),
    ("web/library/sources/library_sources.py", "_ls_lock = threading.Lock()\n", True),
    ("web/library/sources/library_sources.py", "_ls_searcher = None\n", True),
    ("web/library/sources/library_claims.py", "_SIM_TASK = {}\n", True),
    ("web/library/sources/library_claims.py",
     "if True:\n    _SIM_TASK_LOCK = threading.Lock()\n", True),
    ("web/library/library_similar.py",
     "_SIM_TASK_LOCK = None\nif True:\n    _SIM_TASK_LOCK = threading.Lock()\n",
     False),
    ("web/server.py",
     "app.route('/api/library/download-status')(f)\n", True),
    ("web/server.py",
     "app.add_url_rule(rule='/api/library/similar', view_func=g)\n", True),
    ("web/server.py", "app.post('/api/search')(f)\n", True),
    ("web/server.py", "@app.route('/api/search/')\ndef f(): pass\n", True),
    ("web/server.py", "app.get('/api/search/suggest')(f)\n", True),
    ("web/server.py",
     "app.add_url_rule('/api/artwork/<artwork_id>/pages', view_func=g)\n", True),
    ("web/server.py",
     "@app.route('/api/artwork/<id>/pages')\ndef f(): pass\n", True),
    ("web/server.py",
     "@app.route('/api/artwork/<int:artwork_id>/pages')\ndef f(): pass\n", True),
    ("web/server.py", "app.get('/api/search-other')(f)\n", True),
    ("web/server.py", "app.get('/api/searches')(f)\n", True),
    ("web/server.py", "app.get('/api/artwork/<artwork_id>')(f)\n", True),
    ("web/search/online_search.py", "app.post('/api/search')(f)\n", False),
    ("web/search/online_search.py",
     "_feed_lock = threading.Lock()\n_feed_cache = {}\n_ai_fill_cache = {}\n",
     False),
    ("web/search/online_search.py", "_client_lock = threading.Lock()\n", True),
    ("web/server.py", "_feed_lock = threading.Lock()\n", True),
    ("web/server.py", "_ai_fill_cache = {}\n", True),
    ("web/server.py",
     "_client_lock = threading.Lock()\n_search_client = None\n"
     "_search_client_headless = None\n", False),
    ("web/library/sources/library_sources.py", "_feed_cache = {}\n", True),
    ("web/library/sources/library_sources.py", "_search_client = None\n", True),
    ("web/library/sources/library_claims.py", "_search_client_headless = None\n", True),
    ("web/search/online_search.py", "from web import server\n", True),
    ("web/search/online_search.py", "from .search_client import build\n", False),
    # 购物车与停止任务的路由归 web/download/cart.py。
    ("web/server.py", "app.post('/api/cart')(f)\n", True),
    ("web/server.py", "@app.route('/api/cart/')\ndef f(): pass\n", True),
    ("web/server.py", "app.post('/api/cart/download')(f)\n", True),
    ("web/server.py", "app.add_url_rule('/api/cart/<int:item_id>/retry', view_func=g)\n", True),
    ("web/download/cart.py", "app.post('/api/cart')(f)\n", False),
    ("web/server.py", "app.get('/api/cartoon')(f)\n", True),
    ("web/server.py", "app.post('/api/tasks/stop')(f)\n", True),
    ("web/server.py", "app.post('/api/tasks/stop/')(f)\n", True),
    ("web/download/cart.py", "app.post('/api/tasks/stop')(f)\n", False),
    ("web/server.py", "app.get('/api/tasks/stopwatch')(f)\n", True),
    # 下载事件归 download_tasks，跨业务的停止事件及临时目录锁由 server 传入。
    ("web/download/download_tasks.py", "_cart_busy = threading.Event()\n_cart_rerun = threading.Event()\n", False),
    ("web/download/download_tasks.py", "_cart_requests = {}\n", False),
    ("web/server.py", "_cart_requests = {}\n", True),
    ("web/download/cart.py", "_cart_requests = []\n", True),
    ("web/server.py", "_cart_busy = threading.Event()\n", True),
    ("web/download/cart.py", "_cart_rerun = threading.Event()\n", True),
    ("web/server.py", "from .download_tasks import _cart_busy\n", False),
    ("web/server.py", "_cancel_event = threading.Event()\n_TEMP_USE_LOCK = threading.Lock()\n", False),
    ("web/server.py", "_TEMP_USE_LOCK = threading.RLock()\n", False),
    ("web/download/download_tasks.py", "_TEMP_USE_LOCK = threading.RLock()\n", True),
    ("web/download/download_tasks.py", "_cancel_event = threading.Event()\n", True),
    ("web/download/cart.py", "_TEMP_USE_LOCK = threading.Lock()\n", True),
    ("web/library/maintenance/library_check.py", "def check(*, _cancel_event): return _cancel_event.is_set()\n", False),
    # 反向搜索与采纳任务的状态分属两个新模块，路由仍由 server 组装。
    ("web/server.py", "app.post('/api/reverse')(f)\n", True),
    ("web/server.py", "@app.route('/api/reverse/')\ndef f(): pass\n", True),
    ("web/server.py", "app.get('/api/reverse/progress')(f)\n", True),
    ("web/server.py", "@app.route('/api/reverse/adopt/task')\ndef f(): pass\n", True),
    ("web/server.py",
     "app.add_url_rule('/api/reverse/adopt/task/<tid>/events', view_func=g)\n",
     True),
    ("web/server.py",
     "app.add_url_rule(rule='/api/reverse/adopt', view_func=g)\n", True),
    ("web/server.py",
     "@app.route('/api/reverse/<path:suffix>')\ndef f(): pass\n", True),
    ("web/server.py", "app.get('/api/reverse-other')(f)\n", True),
    ("web/server.py", "app.get('/api/reverses')(f)\n", True),
    ("web/server.py", "app.get('/api/reverse_other/x')(f)\n", True),
    ("web/search/reverse_search.py", "app.post('/api/reverse')(f)\n", False),
    ("web/search/reverse_search.py",
     "@app.route('/api/reverse/progress')\ndef f(): pass\n", False),
    ("web/search/reverse_adopt.py",
     "app.add_url_rule('/api/reverse/adopt/task', view_func=g)\n", False),
    ("web/search/reverse_search.py",
     "_REVERSE_PROGRESS = {}\n_REVERSE_UPLOAD_LOCK = threading.Lock()\n", False),
    ("web/server.py", "_REVERSE_PROGRESS = {}\n", True),
    ("web/server.py", "_REVERSE_UPLOAD_LOCK = threading.Lock()\n", True),
    ("web/search/reverse_adopt.py", "_REVERSE_PROGRESS = {}\n", True),
    ("web/search/reverse_adopt.py",
     "_ADOPT_TASK_LOCK = threading.Lock()\n_ADOPT_EXEC_LOCK = threading.Lock()\n"
     "_ADOPT_TASK = {}\n_ADOPT_TASK_EVENTS = {}\n_ADOPT_TASK_HOOK = {}\n", False),
    ("web/server.py", "_ADOPT_TASK_HOOK = {}\n", True),
    ("web/search/reverse_search.py", "_ADOPT_TASK = {}\n", True),
    ("web/server.py", "from .reverse_search import _REVERSE_PROGRESS\n", False),
    ("web/server.py", "from .reverse_adopt import _ADOPT_TASK\n", False),
    ("web/server.py", "_SRC_SEARCH = {}\n", False),
    ("web/search/reverse_search.py", "_SRC_SEARCH = {}\n", True),
    ("web/search/reverse_adopt.py", "from web import server\n", True),
    # 标签路由归 web/library/tags.py 与 web/library/tag_apply.py，两把状态锁各自持有。
    ("web/server.py", "app.get('/api/tags')(f)\n", True),
    ("web/server.py", "app.post('/api/tags/apply')(f)\n", True),
    ("web/server.py", "@app.route('/api/tags/p/<int:pid>')\ndef f(): pass\n", True),
    ("web/server.py",
     "app.add_url_rule('/api/tags/apply/job/<jid>', view_func=g)\n", True),
    ("web/server.py",
     "app.add_url_rule(rule='/api/tags', view_func=g)\n", True),
    ("web/server.py",
     "@app.route('/api/tags/<path:suffix>')\ndef f(): pass\n", True),
    ("web/server.py", "app.get('/api/tags-other')(f)\n", True),
    ("web/server.py", "app.get('/api/tags2')(f)\n", True),
    ("web/server.py", "app.get('/api/tag')(f)\n", True),
    ("web/library/tags.py", "app.get('/api/tags')(f)\n", False),
    ("web/library/tag_apply.py", "app.post('/api/tags/apply')(f)\n", False),
    ("web/library/tags.py", "_TAG_PARTITION_STATE_LOCK = threading.Lock()\n", False),
    ("web/library/tag_apply.py", "_TAG_APPLY_STATE_LOCK = threading.Lock()\n", False),
    ("web/server.py", "_TAG_PARTITION_STATE_LOCK = threading.Lock()\n", True),
    ("web/server.py", "_TAG_APPLY_STATE_LOCK = threading.Lock()\n", True),
    ("web/library/tag_apply.py", "_TAG_PARTITION_STATE_LOCK = threading.Lock()\n", True),
    ("web/library/tags.py", "_TAG_APPLY_STATE_LOCK = threading.Lock()\n", True),
    ("web/library/maintenance/library_moves.py", "_TAG_PARTITION_STATE_LOCK = threading.Lock()\n", True),
    ("web/library/tag_apply.py",
     "_tidy_jobs = {}\n_tidy_jobs_lock = threading.Lock()\n"
     "_tidy_run_guard = threading.Lock()\n", True),
    ("web/library/tag_apply.py", "_WALL_OP_LOCK = threading.Lock()\n", True),
    ("web/library/tag_apply.py", "from .wallpaper_state import _WALL_OP_LOCK\n", False),
    ("web/library/tag_apply.py",
     "def apply(*, _WALL_OP_LOCK): return _WALL_OP_LOCK\n", False),
    # 认证路由归 web/account/auth.py，账号探测与版本号状态归 web/account/pixiv_account.py。
    ("web/server.py", "app.post('/api/auth/login')(f)\n", True),
    ("web/server.py", "app.get('/api/auth')(f)\n", True),
    ("web/server.py", "@app.route('/api/auth/logout')\ndef f(): pass\n", True),
    ("web/server.py",
     "app.add_url_rule('/api/auth/manual/start', view_func=g)\n", True),
    ("web/server.py", "app.add_url_rule(rule='/api/auth', view_func=g)\n", True),
    ("web/server.py",
     "@app.route('/api/auth/<path:suffix>')\ndef f(): pass\n", True),
    ("web/server.py", "app.get('/api/auth-other')(f)\n", True),
    ("web/server.py", "app.get('/api/auth2')(f)\n", True),
    ("web/server.py", "app.get('/api/authors')(f)\n", True),
    ("web/server.py", "app.get('/api/authors/follow')(f)\n", True),
    ("web/server.py", "app.get('/api/pixiv-actions')(f)\n", True),
    ("web/server.py", "app.post('/api/pixiv-actions')(f)\n", True),
    ("web/account/pixiv_account.py", "app.get('/api/pixiv-actions')(f)\n", False),
    ("web/account/auth.py", "app.post('/api/auth/login')(f)\n", False),
    ("web/account/auth.py",
     "_manual_lock = threading.Lock()\n_manual_driver = None\n"
     "_login_state = {}\n_login_attempt = {}\n", False),
    ("web/account/pixiv_account.py",
     "_account_probing = threading.Event()\n_account_probe_lock = threading.Lock()\n"
     "_account_revision = 0\n",
     False),
    ("web/server.py", "_manual_lock = threading.Lock()\n", True),
    ("web/server.py", "_login_state = {}\n", True),
    ("web/server.py",
     "if True:\n    _manual_driver = None\n    _login_attempt = {}\n", True),
    ("web/account/auth.py", "_account_probing = threading.Event()\n", True),
    ("web/account/pixiv_account.py", "_login_state = {}\n", True),
    ("web/library/tags.py", "_login_attempt = {}\n", True),
    ("web/server.py", "_account_probe_lock = threading.Lock()\n", True),
    ("web/account/auth.py", "from web import server\n", True),
    # 账号版本号归 web/account/pixiv_account.py，其他模块只能引用。
    ("web/server.py", "_account_revision = 0\n", True),
    ("web/account/auth.py", "_account_revision = 0\n", True),
    ("web/account/pixiv_account.py", "if True:\n    _account_revision = 1\n", False),
    # 登录与手动浏览器共用 _manual_lock，全 web 禁止重复定义 _login_lock。
    ("web/account/auth.py", "_login_lock = threading.Lock()\n", True),
    ("web/server.py", "_login_lock = threading.Lock()\n", True),
    ("web/other.py", "_login_lock = None\n", True),
    ("web/account/pixiv_account.py",
     "if True:\n    _login_lock = threading.Lock()\n", True),
    ("web/account/auth.py",
     "_manual_lock = threading.Lock()\n_login_lock = threading.Lock()\n", True),
    ("web/account/auth.py", "def login(*, _manual_lock): return _manual_lock\n", False),
    # 整理规划/执行算法归 library_tidy_plans / library_tidy_apply，server 只转发。
    ("web/server.py", "def _tidy_build_plans(db, img_root): pass\n", True),
    ("web/server.py", "def build_plans(db, img_root): pass\n", True),
    ("web/server.py", "def apply_plans(db, img_root): pass\n", True),
    ("web/server.py", "def _tidy_dir_is_disposable(p): pass\n", True),
    ("web/server.py", "def _tidy_parent_prefix(name): pass\n", True),
    ("web/server.py", "def _is_author_folder(name): pass\n", True),
    ("web/server.py", "def _normalize_waifu_tail(tail): pass\n", True),
    ("web/server.py", "def _is_meaningless_filename(name): pass\n", True),
    ("web/library/maintenance/library_tidy_plans.py", "def _tidy_build_plans(db, img_root): pass\n", False),
    ("web/library/maintenance/library_tidy_apply.py", "def build_plans(db, img_root): pass\n", False),
    ("web/server.py",
     "def _tidy_apply_plans(db, img_root, plan_ids=None):\n"
     "    return _tidy_apply(db, img_root, plan_ids)\n", True),
    ("web/server.py",
     "def _tidy_apply_plans(db, img_root, plan_ids=None):\n"
     "    return library_tidy_apply.apply_plans(db, img_root, plan_ids)\n"
     "    return None\n", True),
    ("web/server.py",
     "def _tidy_apply_plans(db, img_root, plan_ids=None, expected=None,\n"
     "                     progress_cb=None):\n"
     "    \"\"\"兼容转发。\"\"\"\n"
     "    return library_tidy_apply.apply_plans(\n"
     "        db, img_root, plan_ids, expected, progress_cb)\n", False),
    ("web/library/maintenance/library_tidy_apply.py",
     "def _tidy_apply_plans(db, img_root):\n"
     "    return library_tidy_apply.apply_plans(db, img_root)\n", False),
    # 作者目录管理与批量归集归 library_author_folders / library_author_moves，
    # server 只保留同名薄转发，动态取当前 _config 与 _tidy_* 依赖。
    ("web/library/authors/library_author_folders.py",
     "def sync_author_folder(config, key, name=None): pass\n"
     "def gather_works_into_author_folder(config, key, works, build_plans, apply_plans):"
     " pass\n", False),
    ("web/library/authors/library_author_moves.py",
     "def batch_author_place(config, db, items): pass\n"
     "def _batch_author_record_unrecovered(db, rows): pass\n"
     "def _batch_author_registrations(items): pass\n"
     "def _batch_author_target_rel(root, name): pass\n"
     "def _batch_author_target_ok(path): pass\n"
     "def _batch_author_plan(db, items): pass\n"
     "def _batch_author_apply_one(db, plan): pass\n", False),
    ("web/library/authors/library_author_moves.py",
     "_BATCH_AUTHOR_STATE_LOCK = threading.Lock()\n", False),
    ("web/server.py", "_BATCH_AUTHOR_STATE_LOCK = threading.Lock()\n", True),
    ("web/library/authors/library_author_folders.py",
     "_BATCH_AUTHOR_STATE_LOCK = threading.Lock()\n", True),
    ("web/library/tag_apply.py", "_BATCH_AUTHOR_STATE_LOCK = threading.Lock()\n", True),
    ("web/server.py", "def batch_author_place(config, db, items): pass\n", True),
    ("web/server.py", "def sync_author_folder(config, key, name=None): pass\n", True),
    ("web/server.py",
     "def gather_works_into_author_folder(config, key, works):\n    pass\n", True),
    ("web/server.py", "def _batch_author_plan(db, items): pass\n", True),
    ("web/server.py", "def _batch_author_apply_one(db, plan): pass\n", True),
    ("web/server.py", "def _batch_author_target_rel(root, name): pass\n", True),
    ("web/server.py",
     "def _batch_author_record_unrecovered(db, rows):\n    pass\n", True),
    ("web/server.py",
     "async def _batch_author_registrations(items):\n    return items\n", True),
    ("web/server.py",
     "def _sync_author_folder(key, name=None):\n"
     "    return _sync_author_folder_full(_config, key, name)\n", True),
    ("web/server.py",
     "def _sync_author_folder(key, name=None):\n"
     "    \"\"\"兼容转发。\"\"\"\n"
     "    return library_author_folders.sync_author_folder(_config, key, name)\n"
     "    return None\n", True),
    ("web/server.py",
     "def _sync_author_folder(key, name=None):\n"
     "    \"\"\"兼容转发。\"\"\"\n"
     "    return library_author_folders.sync_author_folder(_config, key, name)\n", False),
    ("web/server.py",
     "def _gather_works_into_author_folder(key, works):\n"
     "    return _gather(key, works, _config)\n", True),
    ("web/server.py",
     "def _gather_works_into_author_folder(key, works):\n"
     "    \"\"\"兼容转发。\"\"\"\n"
     "    return library_author_folders.gather_works_into_author_folder(\n"
     "        _config, key, works, _tidy_build_plans, _tidy_apply_plans)\n"
     "    return None\n", True),
    ("web/server.py",
     "def _gather_works_into_author_folder(key, works):\n"
     "    \"\"\"兼容转发。\"\"\"\n"
     "    return library_author_folders.gather_works_into_author_folder(\n"
     "        _config, key, works, _tidy_build_plans, _tidy_apply_plans)\n", False),
    ("web/server.py",
     "def _batch_author_place(items):\n"
     "    \"\"\"兼容转发。\"\"\"\n"
     "    return library_author_moves.batch_author_place(_config, _db, items)\n", False),
    ("web/server.py",
     "def _batch_author_place(items):\n"
     "    return library_author_moves.batch_author_place(_config, _db, items)\n"
     "    return None\n", True),
    ("web/server.py",
     "def batch_author_place(items):\n"
     "    return library_author_moves.batch_author_place(_config, _db, items)\n", True),
    ("web/library/authors/library_author_folders.py",
     "def _sync_author_folder(key, name=None):\n"
     "    return library_author_folders.sync_author_folder(_config, key, name)\n", False),
    # 导入规划、执行与入库临时目录只在 server 做转发。
    ("web/server.py",
     "def _import_replan(config, db, plan):\n"
     "    return library_import_plans.replan(config, db, plan)\n", False),
    ("web/server.py",
     "def _import_build_plan(config, db, items):\n"
     "    return library_import_plans.build_plan(config, db, items)\n", False),
    ("web/server.py",
     "def _import_execute_plan(config, db, plan):\n"
     "    return library_import_plans.execute_plan(config, db, plan)\n", False),
    ("web/server.py",
     "def _new_ingest_tmpdir(root):\n"
     "    return ingest_temp.new_ingest_tmpdir(root)\n", False),
    ("web/server.py",
     "def _cleanup_ingest_tmpdir(path):\n"
     "    return ingest_temp.cleanup_ingest_tmpdir(path)\n", False),
    ("web/server.py",
     "def _import_replan(config, db, plan):\n"
     "    return _replan(config, db, plan)\n", True),
    # 通用名 replan/build_plan/execute_plan 只约束 server 回流，不限制其他模块。
    ("web/library/imports/library_import_plans.py",
     "def replan(plan): pass\n", False),
    ("web/library/imports/library_import_plans.py",
     "def build_plan(config, db, items): pass\n", False),
    ("web/library/imports/library_import_plans.py",
     "def execute_plan(config, db, plan): pass\n", False),
    ("web/other_module.py",
     "def replan(config, db, plan): pass\n", False),
    ("web/server.py",
     "def replan(config, db, plan): pass\n", True),
    ("web/server.py",
     "def build_plan(config, db, items): pass\n", True),
    ("web/server.py", "def execute_plan(plan): pass\n", True),
    ("web/server.py",
     "def _import_build_plan(config, db, items): pass\n", True),
    ("web/server.py",
     "def _import_execute_plan(config, db, plan):\n"
     "    return library_import_plans.execute_plan(config, db, plan)\n"
     "    return None\n", True),
    ("web/server.py",
     "def _new_ingest_tmpdir(root):\n"
     "    return library_import_plans.new_ingest_tmpdir(root)\n", True),
    ("web/server.py",
     "def _cleanup_ingest_tmpdir(path): pass\n", True),
    # 回收、自动 PNG、入库图片转换只在 server 做单 return 转发。
    ("web/server.py",
     "def _recycle_verified_file(db, path):\n"
     "    return library_recycle.recycle_verified_file(db, path)\n", False),
    ("web/server.py",
     "def _auto_png_cleanup_pending():\n"
     "    return library_auto_png.cleanup_pending()\n", False),
    ("web/server.py",
     "def _auto_png_convert_new_disk_files(root):\n"
     "    return library_auto_png.convert_new_disk_files(root)\n", False),
    ("web/server.py",
     "def _ingest_image_file(src, dst):\n"
     "    return library_ingest.ingest_image_file(src, dst)\n", False),
    ("web/server.py",
     "def _record_ingested_conversions(rows):\n"
     "    return library_ingest.record_ingested_conversions(rows)\n", False),
    ("web/library/trash/library_recycle.py",
     "def _recycle_verified_file(db, path):\n"
     "    return library_recycle.recycle_verified_file(db, path)\n", False),
    ("web/server.py",
     "def _recycle_verified_file(db, path):\n"
     "    return library_ingest.recycle_verified_file(db, path)\n", True),
    ("web/server.py",
     "def _auto_png_cleanup_pending():\n"
     "    return library_recycle.cleanup_pending()\n", True),
    ("web/server.py",
     "def _auto_png_convert_new_disk_files(root):\n"
     "    return library_auto_png.cleanup_pending(root)\n", True),
    ("web/server.py",
     "def _auto_png_convert_new_disk_files(root):\n"
     "    paths = library_auto_png.convert_new_disk_files(root)\n"
     "    return paths\n", True),
    ("web/server.py",
     "def _ingest_image_file(src, dst): pass\n", True),
    ("web/server.py",
     "def _record_ingested_conversions(rows):\n"
     "    library_ingest.record_ingested_conversions(rows)\n"
     "    return None\n", True),
    ("web/server.py",
     "def recycle_verified_file(db, path):\n"
     "    return library_recycle.recycle_verified_file(db, path)\n", True),
    ("web/server.py", "def cleanup_pending(): pass\n", True),
    ("web/server.py", "def convert_new_disk_files(root): pass\n", True),
    ("web/server.py", "def ingest_image_file(src, dst): pass\n", True),
    ("web/server.py", "def record_ingested_conversions(rows): pass\n", True),
    ("web/library/imports/library_ingest.py", "def ingest_image_file(src, dst): pass\n", False),
    ("web/library/imports/library_auto_png.py", "def convert_new_disk_files(root): pass\n", False),
    ("web/library/imports/library_import_plans.py",
     "def _new_ingest_tmpdir(root):\n"
     "    return ingest_temp.new_ingest_tmpdir(root)\n", False),
    ("web/server.py", "def _import_snapshot(db, job_id): pass\n", True),
    ("web/server.py", "def _import_check_snapshot(snap, cur): pass\n", True),
    ("web/server.py", "def _import_source_key(item): pass\n", True),
    ("web/library/imports/library_import_plans.py",
     "def _import_snapshot(db, job_id): pass\n", True),
    ("web/library/imports/ingest_temp.py", "def _import_source_key(item): pass\n", True),
    # 入库临时目录登记与导入任务共享状态各有唯一归属。
    ("web/library/imports/ingest_temp.py", "_ACTIVE_INGEST_DIRS = {}\n", False),
    ("web/library/imports/library_imports.py",
     "_import_jobs = {}\n_import_previews = {}\n"
     "_import_jobs_lock = threading.Lock()\n"
     "_import_previews_lock = threading.Lock()\n"
     "_import_run_guard = threading.Lock()\n", False),
    ("web/server.py", "_ACTIVE_INGEST_DIRS = {}\n", True),
    ("web/server.py", "_import_jobs = {}\n", True),
    ("web/library/imports/library_import_plans.py",
     "_import_jobs_lock = threading.Lock()\n", True),
    ("web/library/imports/ingest_temp.py", "_import_run_guard = threading.Lock()\n", True),
    # 缩略图任务与磁盘缓存分别有唯一的锁及状态。
    ("web/server.py", "app.get('/api/thumbs')(f)\n", True),
    ("web/server.py", "@app.route('/api/thumbs/task')\ndef f(): pass\n", True),
    ("web/server.py", "app.post('/api/thumbs/clear-orphans')(f)\n", True),
    ("web/server.py", "app.add_url_rule(rule='/api/thumbs/<name>', view_func=f)\n", True),
    ("web/server.py", "app.get('/api/thumbs-extra')(f)\n", True),
    ("web/server.py", "app.get('/api/local-img')(f)\n", True),
    ("web/server.py", "@app.route('/api/img')\ndef f(): pass\n", True),
    ("web/server.py", "app.get('/api/img-other')(f)\n", True),
    ("web/media/image_routes.py", "app.get('/api/local-img')(f)\n", False),
    ("web/media/image_routes.py", "app.get('/api/img')(f)\n", False),
    ("web/media/image_routes.py", "from . import server\n", True),
    ("web/server.py", "client.get('/api/thumbs/stats')\n", False),
    ("web/media/thumbs.py", "app.get('/api/thumbs/stats')(f)\n", False),
    ("web/media/thumbs.py", "_thumb_task_lock = threading.Lock()\n_thumb_task = {}\n"
                      "_thumb_warm_state = {}\n_thumb_warm_thread = None\n", False),
    ("web/media/thumb_cache.py", "_thumb_lock = threading.Lock()\n_valid_names_cache = {}\n", False),
    ("web/server.py", "_thumb_task_lock = threading.Lock()\n", True),
    ("web/media/thumb_cache.py", "_thumb_task = {}\n", True),
    ("web/server.py", "_thumb_warm_state = {}\n", True),
    ("web/server.py", "_thumb_warm_thread = None\n", True),
    ("web/media/thumbs.py", "_thumb_lock = threading.Lock()\n", True),
    ("web/server.py", "_valid_names_cache = {}\n", True),
    ("web/server.py", "_img_size_cache = {}\n", True),
    ("web/media/thumb_cache.py", "_thumb_dir_cache: Path | None = None\n", True),
    ("web/media/thumbs.py", "from . import server\n", True),
    ("web/media/thumb_cache.py", "from web.server import _db\n", True),
    # 系统设置、路径、临时清理和壁纸文案配置全部在独立模块注册。
    ("web/server.py", "app.get('/api/onboarding')(f)", True),
    ("web/server.py", "app.post('/api/onboarding/complete')(f)", True),
    ("web/server.py", "app.get('/api/env')(f)", True),
    ("web/server.py", "app.route('/api/safemode')(f)", True),
    ("web/server.py", "app.post('/api/ingest')(f)", True),
    ("web/server.py", "app.get('/api/launcher')(f)", True),
    ("web/server.py", "app.post('/api/tunnel')(f)", True),
    ("web/server.py", "app.get('/api/paths')(f)", True),
    ("web/server.py", "app.add_url_rule('/api/paths/pick', view_func=f)", True),
    ("web/server.py", "app.post('/api/paths/temp/clean')(f)", True),
    ("web/server.py", "app.add_url_rule(rule='/api/paths/temp/clean/task', view_func=f)", True),
    ("web/server.py", "app.get('/api/ai')(f)", True),
    ("web/server.py", "@app.route('/api/ai/test')\ndef f(): pass", True),
    ("web/server.py", "app.post('/api/ai/run')(f)", True),
    ("web/server.py", "app.get('/api/paths-archive')(f)", True),
    ("web/server.py", "app.get('/api/ai-search')(f)", True),
    ("web/server.py", "app.get('/api/environment')(f)", True),
    ("web/server.py", "client.get('/api/launcher')", False),
    ("web/settings/settings.py", "app.get('/api/safemode')(f)", False),
    ("web/settings/path_settings.py", "app.post('/api/paths/pick')(f)", False),
    ("web/settings/temp_cleanup.py", "app.get('/api/paths/temp/clean/task')(f)", False),
    ("web/settings/ai_settings.py", "app.post('/api/ai/run')(f)", False),
    ("web/settings/settings.py", "from . import server", True),
    ("web/settings/path_settings.py", "from web.server import mark_dirty", True),
    ("web/settings/temp_cleanup.py", "import web.server as ws", True),
    ("web/settings/ai_settings.py", "from web import server", True),
    ("web/settings/temp_cleanup.py", "_TEMP_TASK = {}\n_TEMP_TASK_LOCK = threading.Lock()\n"
                            "_TEMP_EXEC_LOCK = threading.Lock()\n_TEMP_TASK_EVENTS = {}\n"
                            "_TEMP_TASK_ROOT = None\n_TEMP_TASK_HOOK = None", False),
    ("web/server.py", "_TEMP_TASK = {}", True),
    ("web/settings/path_settings.py", "_TEMP_TASK_LOCK = threading.Lock()", True),
    ("web/server.py", "_TEMP_EXEC_LOCK = threading.Lock()", True),
    ("web/server.py", "_TEMP_TASK_EVENTS = {}", True),
    ("web/server.py", "_TEMP_TASK_ROOT = None", True),
    ("web/server.py", "_TEMP_TASK_HOOK = None", True),
    ("web/settings/temp_cleanup.py", "_TEMP_USE_LOCK = threading.RLock()", True),
    ("web/settings/settings.py", "_launcher_apply = None", True),
    ("web/settings/settings.py", "_tunnel_status = None", True),
    ("web/settings/settings.py", "_tunnel_set = None", True),
    ("web/server.py", "_launcher_apply = None\n_tunnel_status = None\n_tunnel_set = None", False),
    # 活动日志、操作记录与运行诊断的路由归独立模块，诊断只读已有的心跳与事件中心。
    ("web/server.py", "app.post('/api/activity')(f)", True),
    ("web/server.py", "@app.route('/api/activity/tail')\ndef f(): pass", True),
    ("web/server.py", "app.get('/api/logs/operations')(f)", True),
    ("web/server.py", "app.add_url_rule('/api/logs/operations/clear', view_func=f)", True),
    ("web/server.py", "app.get('/api/health')(f)", True),
    ("web/server.py", "app.get('/api/diag')(f)", True),
    ("web/server.py", "app.add_url_rule(rule='/api/diag/liveness', view_func=f)", True),
    ("web/server.py", "app.get('/api/version')(f)", True),
    ("web/server.py", "app.get('/api/activity-stats')(f)", True),
    ("web/server.py", "app.get('/api/logs/operations-old')(f)", True),
    ("web/server.py", "app.get('/api/diagnose')(f)", True),
    ("web/server.py", "client.get('/api/health')", False),
    ("web/system/activity.py", "app.post('/api/activity')(f)", False),
    ("web/system/operations.py", "app.get('/api/logs/operations')(f)", False),
    ("web/system/diagnostics.py", "app.get('/api/diag/liveness')(f)", False),
    ("web/system/activity.py", "_ACT_STATE = {}\n_ACT_START_LOCK = threading.Lock()", False),
    ("web/server.py", "_ACT_STATE = {}", True),
    ("web/server.py", "_ACT_START_LOCK = threading.Lock()", True),
    ("web/server.py", "_heartbeat = {}\n_hub = EventHub()", False),
    ("web/system/diagnostics.py", "_heartbeat = {}", True),
    ("web/system/diagnostics.py", "_hub = EventHub()", True),
    ("web/system/diagnostics.py", "from web.server import _hub", True),
    # 安全模式与媒体响应的实现在 web/media/media_safety.py 的 MediaSafety 实例上。
    ("web/server.py", "def _safemode_on(): pass", True),
    ("web/server.py", "def _media_mask_response(): pass", True),
    ("web/server.py", "def _media_release_ok(fp, token): pass", True),
    ("web/server.py", "def _wall_index_row(): pass", True),
    ("web/server.py", "def _wall_media_rating(): pass", True),
    ("web/server.py", "def _trash_media_rating(): pass", True),
    ("web/server.py", "def _library_media_rating(): pass", True),
    ("web/server.py", "def _media_bytes_response(): pass", True),
    ("web/server.py", "def _safe_media_response(): pass", True),
    ("web/server.py", "def safemode_on(): pass", True),
    ("web/server.py", "def media_release_ok(fp, token): pass", True),
    ("web/server.py", "def safe_media_response(f, root_key, p, thumb_req, reveal=False): pass",
     True),
    ("web/server.py", "def _rebuild_media_safety(): pass", False),
    ("web/server.py",
     "class MediaSafety:\n    def safemode_on(self): pass\n    def media_release_ok(self, fp, token): pass\n"
     "    def safe_media_response(self, f, root_key, p, thumb_req, reveal=False): pass\n",
     True),
    ("web/media/media_safety.py",
     "class MediaSafety:\n    def safemode_on(self): pass\n    def media_release_ok(self, fp, token): pass\n"
     "    def safe_media_response(self, f, root_key, p, thumb_req, reveal=False): pass\n"
     "    def _wall_media_rating(self, f): pass\n    def _media_bytes_response(self, *a): pass\n",
     False),
    ("web/media/media_safety.py", "from web import server\n", True),
    ("web/media/media_safety.py", "from .server import MediaSafety\n", True),
    ("web/media/image_routes.py",
     "def register_local(app, services, *, safemode_on, safe_media_response): pass\n", False),
    ("web/server.py", "image_routes.register_local(app, services, safemode_on=media.safemode_on, "
                      "safe_media_response=media.safe_media_response)", False),
    ("web/media/image_routes.py", "safemode_on = None\n", True),
    ("web/wallpaper/wallpaper_desktop.py",
     "_wall_media_rating = None\n", True),
    ("web/wallpaper/wallpaper_files.py",
     "_trash_media_rating = None\n", True),
    ("web/library/backup/library_backup_versions.py",
     "media_release_ok = None\n", True),
    ("web/settings/settings.py", "app.route('/api/safemode')(f)", False),
    # 页面和静态资源只检查显式路由。/unlock 由访问守卫处理，不在 server.py 补注册。
    ("web/server.py", "@app.route('/')\ndef index(): pass", True),
    ("web/server.py", "app.get('/static/<path:filename>')(f)", True),
    ("web/server.py", "app.add_url_rule(rule='/static/app.js', view_func=f)", True),
    ("web/server.py", "app.get('/favicon.ico')(f)", True),
    ("web/server.py", "app.route('/manifest.webmanifest')(f)", True),
    ("web/server.py", "app.add_url_rule('/sw.js', view_func=f)", True),
    ("web/server.py", "app.post('/unlock')(f)", True),
    ("web/server.py", "app.get('/static-info')(f)", True),
    ("web/server.py", "app.get('/unlock-status')(f)", True),
    ("web/server.py", "client.get('/')", False),
    ("web/server.py", "@app.before_request\ndef _guard_access(): pass", True),
    ("web/server.py", "def _is_local_request(): pass", True),
    ("web/server.py", "def is_local_request(): pass", True),
    ("web/server.py", "def _pin_token(pin): pass", True),
    ("web/server.py", "def _asset_ver(): pass", True),
    ("web/server.py", "def _render_index_html(): pass", True),
    ("web/server.py", "def render_index_html(): pass", True),
    ("web/server.py", "_ACCESS_COOKIE = 'vixiq_access'", True),
    ("web/server.py", "_UNLOCK_PAGE = ''", True),
    ("web/server.py", "tags.register(app, is_local_request=access.is_local_request)", False),
    ("web/server.py", "diagnostics.register_version(app, render_index_html=pages.render_index_html)", False),
    ("web/system/pages.py", "app.get('/static/<path:filename>')(f)", False),
    ("web/system/access.py", "@app.before_request\ndef _guard_access(): pass", False),
    ("web/system/activity.py", "@app.before_request\ndef _act_timer_start(): pass", False),
    # 全部恢复后台任务只归 library_trash_restore，server 只组装。
    ("web/library/trash/library_trash_restore.py",
     "_trash_restore_lock = threading.Lock()\n_trash_restore_task = {}\n", False),
    ("web/library/trash/library_trash.py", "_trash_restore_lock = threading.Lock()\n", True),
    ("web/library/trash/library_trash.py", "_trash_restore_task = {}\n", True),
    ("web/server.py", "_trash_restore_lock = threading.Lock()\n", True),
    ("web/server.py", "def _trash_restore_run(task_id, kind, ids): pass\n", True),
    ("web/server.py", "async def _trash_restore_move_file(db, a, b): pass\n", True),
    ("web/server.py", "def _trash_restore_plan_one(db, row): pass\n", True),
    ("web/library/trash/library_trash.py", "def _trash_restore_run(task_id, kind, ids): pass\n", False),
    # 缺集后台任务归 library_missing，server 不得重定义。
    ("web/library/trash/library_missing.py",
     "_MISS_TASK = {}\n_MISS_TASK_LOCK = threading.Lock()\n"
     "_MISS_EXEC_LOCK = threading.Lock()\n", False),
    ("web/library/trash/library_missing.py", "def _miss_run(): pass\ndef _miss_snapshot_locked(): pass\n", False),
    ("web/library/trash/library_missing.py", "def run_missing(): pass\ndef _miss_rows(): pass\n", False),
    ("web/library_missing_tasks.py", "_MISS_TASK = {}\n", True),
    ("web/library_missing_tasks.py", "_MISS_TASK_LOCK = threading.Lock()\n", True),
    ("web/library_missing_tasks.py", "_MISS_EXEC_LOCK = threading.Lock()\n", True),
    ("web/server.py", "_MISS_TASK = {}\n_MISS_TASK_LOCK = threading.Lock()\n", True),
    ("web/server.py", "def _miss_run(): pass\n", True),
    ("web/server.py", "def _miss_snapshot_locked(): pass\n", True),
    ("web/server.py", "def run(): pass\n", False),
    ("web/library/imports/library_ingest.py", "def record_ingested_conversions(rows): pass\n", False),
    ("web/library/imports/library_auto_png.py", "def cleanup_pending(): pass\n", False),
    ("web/library/trash/library_recycle.py", "def recycle_verified_file(db, path): pass\n", False),
    # 转 JPG 与手动 PNG：预览状态归 library_conversion_previews，其余实现归
    # library_conversion_files，server 只保留 _jpg_convert_targets 单 return 转发。
    ("web/library/imports/library_conversion_previews.py",
     "_JPG_PREVIEWS = {}\n_JPG_PREVIEWS_LOCK = threading.Lock()\n"
     "_JPG_PREVIEW_TTL = 60\n_NORMALIZE_PREVIEWS = {}\n"
     "_NORMALIZE_PREVIEWS_LOCK = threading.Lock()\n"
     "_NORMALIZE_PREVIEW_TTL = 60\n", False),
    ("web/server.py", "_JPG_PREVIEWS = {}\n", True),
    ("web/server.py", "_JPG_PREVIEWS_LOCK = threading.Lock()\n", True),
    ("web/server.py", "_JPG_PREVIEW_TTL = 60\n", True),
    ("web/server.py", "_NORMALIZE_PREVIEWS = {}\n", True),
    ("web/server.py", "if True:\n    _NORMALIZE_PREVIEWS_LOCK = threading.Lock()\n", True),
    ("web/server.py", "_NORMALIZE_PREVIEW_TTL = 60\n", True),
    ("web/library/imports/library_conversion_files.py", "_JPG_PREVIEWS = {}\n", True),
    ("web/library/imports/library_conversion_previews.py", "_NORMALIZE_PREVIEW_TTL = 60\n", False),
    ("web/library/imports/library_conversion_files.py", "_NORMALIZE_PREVIEWS = {}\n", True),
    ("web/server.py", "def encode_jpg(img, quality=92): pass\n", True),
    ("web/server.py", "def _encode_jpg(img, quality=92): pass\n", True),
    ("web/server.py", "def image_actual_info(p): pass\n", True),
    ("web/server.py", "def _image_actual_info(p): pass\n", True),
    ("web/server.py", "def jpg_source_identity(p): pass\n", True),
    ("web/server.py", "def _jpg_source_identity(p): pass\n", True),
    ("web/server.py", "def remove_if_identity(p, ident): pass\n", True),
    ("web/server.py", "async def _remove_if_identity(p, ident): pass\n", True),
    ("web/server.py", "def jpg_convert_targets(db, rows): pass\n", True),
    ("web/server.py", "def jpg_preview_issue(db, item): pass\n", True),
    ("web/server.py", "def _jpg_preview_issue(db, item): pass\n", True),
    ("web/server.py", "def jpg_preview_take(token): pass\n", True),
    ("web/server.py", "def _jpg_preview_take(token): pass\n", True),
    ("web/server.py", "def normalize_preview_issue(db, item): pass\n", True),
    ("web/server.py", "def _normalize_preview_issue(db, item): pass\n", True),
    ("web/server.py", "def normalize_preview_take(token): pass\n", True),
    ("web/server.py", "def _normalize_preview_take(token): pass\n", True),
    ("web/server.py",
     "def _jpg_convert_targets(db, rows):\n"
     "    return library_conversion_files.jpg_convert_targets(db, rows)\n", False),
    ("web/server.py",
     "def _jpg_convert_targets(db, rows):\n"
     "    \"\"\"兼容转发。\"\"\"\n"
     "    return library_conversion_files.jpg_convert_targets(db, rows)\n", False),
    ("web/server.py",
     "def _jpg_convert_targets(db, rows): pass\n", True),
    ("web/server.py",
     "def _jpg_convert_targets(db, rows):\n"
     "    return library_conversion_files.jpg_convert_targets(db, rows)\n"
     "    return None\n", True),
    ("web/server.py",
     "def _jpg_convert_targets(db, rows):\n"
     "    return library_conversion_previews.jpg_convert_targets(db, rows)\n", True),
    ("web/server.py",
     "def _jpg_convert_targets(db, rows):\n"
     "    return library_conversion_files.encode_jpg(db, rows)\n", True),
    ("web/library/imports/library_conversion_files.py",
     "def encode_jpg(img, quality=92): pass\n"
     "def image_actual_info(p): pass\ndef jpg_source_identity(p): pass\n"
     "def remove_if_identity(p, ident): pass\n"
     "def jpg_convert_targets(db, rows): pass\n", False),
    ("web/library/imports/library_conversion_previews.py",
     "def jpg_preview_issue(db, item): pass\n"
     "def jpg_preview_take(token): pass\n"
     "def normalize_preview_issue(db, item): pass\n"
     "def normalize_preview_take(token): pass\n", False),
    ("web/library/imports/library_conversion_files.py",
     "def jpg_preview_issue(db, item): pass\n", True),
    ("web/library/imports/library_conversion_previews.py",
     "def jpg_convert_targets(db, rows): pass\n", True),
    ("web/library/imports/library_conversion_previews.py", "from . import server\n", True),
    # 对账状态归 library_reconcile，server 只允许导入别名与单 return 转发。
    ("web/library/maintenance/library_reconcile.py",
     "_reconcile_state = {}\n_reconcile_ro_state = {}\n"
     "_reconcile_lock = threading.Lock()\n_RECONCILE_TTL = 60\n", False),
    ("web/server.py", "_reconcile_state = {}\n", True),
    ("web/server.py", "_RECONCILE_TTL = 60\n", True),
    ("web/library/maintenance/library_organize.py", "_reconcile_lock = threading.Lock()\n", True),
    ("web/server.py", "from .library_reconcile import _reconcile_state\n", False),
    ("web/server.py",
     "def _cached_reconcile(db):\n    return library_reconcile.cached_reconcile(db)\n", False),
    ("web/server.py",
     "def _organize_loose_images(db):\n"
     "    return library_organize.organize_loose_images(db)\n", False),
    ("web/server.py", "def _cached_reconcile(db): pass\n", True),
    ("web/server.py",
     "def _organize_loose_images(db):\n"
     "    return library_reconcile.organize_loose_images(db)\n", True),
    ("web/server.py", "def _adopt_authors_from_folders(db): pass\n", True),
    ("web/server.py", "def _reconcile_to_json(state): pass\n", True),
    ("web/server.py", "def adopt_authors_from_folders(db): pass\n", True),
    ("web/server.py", "def reconcile_to_json(state): pass\n", True),
    ("web/server.py", "def cached_reconcile(db): pass\n", True),
    ("web/server.py", "def organize_loose_images(db): pass\n", True),
    ("web/library/maintenance/library_organize.py", "def organize_loose_images(db): pass\n", False),
    ("web/server.py", "from .library_organize import organize_loose_images\n", False),
    # 导入别名不能用函数或赋值覆盖，转发必须直接调用所属模块。
    *[("web/server.py", f"{name} = None\n", True)
      for name in _MIGRATED_ALIASES],
    *[("web/server.py", f"def {name}(): pass\n", True)
      for name in _MIGRATED_ALIASES],
    *[("web/server.py", f"from .{mod} import {attr} as {name}\n", False)
      for name, (mod, attr) in _MIGRATED_ALIASES.items()],
    *[("web/server.py", f"def {name}(): pass\n", True)
      for name in sorted(_MIGRATED_IMPLEMENTATIONS)],
    *[("web/server.py", f"{name} = None\n", True)
      for mod in ("web/library/maintenance/library_metadata.py", "web/library/library_views.py",
                  "web/library/library_edit_fields.py", "web/wallpaper/wallpaper_targets.py")
      for name in sorted(_OWNERS[mod])],
    *[("web/server.py",
       f"def {name}(a, b):\n    return {mod}.{attr}(a, b)\n", False)
      for name, (mod, attr) in _THIN_FORWARDS.items()],
    *[("web/server.py",
       f"def {name}(a, b):\n    \"\"\"兼容转发。\"\"\"\n    return {mod}.{attr}(a, b)\n", False)
      for name, (mod, attr) in _THIN_FORWARDS.items()],
    *[("web/server.py",
       f"def {name}(a, b):\n    return {mod}.{attr}(a, b)\n    return None\n", True)
      for name, (mod, attr) in _THIN_FORWARDS.items()],
    *[("web/server.py",
       f"def {name}(a, b):\n    return {mod}.{attr}_other(a, b)\n", True)
      for name, (mod, attr) in _THIN_FORWARDS.items()],
    *[("web/server.py",
       f"def {name}(a, b):\n    return other.{attr}(a, b)\n", True)
      for name, (_mod, attr) in _THIN_FORWARDS.items()],
    *[("web/server.py", f"def {name}(a, b): pass\n", True)
      for name in _THIN_FORWARDS],
)


def self_test():
    errors = []
    for rel, src, expect in _SELF_CASES:
        got = bool(find_violations(rel, src))
        if got != expect:
            errors.append(f"{rel} {src!r} 期望{expect}，实际{got}")
    if errors:
        raise AssertionError("；".join(errors))


if __name__ == "__main__":
    self_test()
