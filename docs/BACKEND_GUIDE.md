# Vixiq AI 中文后端开发规范

文中路径一律相对项目根目录；接手入口见 [接手指南](../AGENTS.md)，模块目录变化须同步更新该入口与本指南。

## 工作方式
- 从页面请求反查路由，再定位模块，不凭猜测改动。
- 已有模块就近修改；新业务独立成 `web` 模块并归入对应业务子包，不在 `web/` 根目录平铺文件。
- 全部 Flask 路由由业务模块注册。`server.create_app` 负责组装并调用各模块的注册函数。禁止在 `web/server.py` 直接注册任何路由，也禁止业务模块反向 import `server`。
- 服务依赖显式传入，不隐式依赖全局；取数据库用 `services.db()`。配置按容器分别取，图库 `LibraryServices` 用 `services.config()`，壁纸 `WallpaperServices` 用 `services.get_config()`，均请求时取当前值。
- 保持既有接口路径、endpoint 名、HTTP 方法、注册顺序、权限与安全模式不变；原接口已存在时勿重复注册。

## web/ 目录
| 模块 | 职责 |
| --- | --- |
| `web/system/event_bus.py` | `EventHub` 和 `WebReporter`。注册 `GET /api/events` 事件流和 `POST /api/focus` 窗口激活通知，使用 `server._hub` |
| `web/system/dirty.py` | 写后通知、刷新范围、版本及断线补偿 `GET /api/dirty`。独占 `_dirty_state` 和 `_dirty_lock`，HTTP 与后台任务共用 `server.mark_dirty` 适配入口 |
| `web/system/lifecycle.py` | `GET /api/heartbeat`、`POST /api/bye`、`POST /api/app/quit` 与浏览器清理。独占 `_quitting`、`_quit_lock`，共用主程序的心跳记录与退出回调 |
| `web/system/pages.py` | 首页、静态文件、站点图标、应用清单和 Service Worker 共 5 条显式路由。`register(app)` 返回首页渲染回调，供版本接口复用 |
| `web/system/access.py` | 访问密码校验、解锁表单和本机请求判断。由 `register(app, get_config=...)` 挂接首个请求钩子。`/unlock` 沿用钩子处理，不单独注册路由 |
| `web/system/activity.py` | `POST /api/activity`、`GET /api/activity/tail` 和 HTTP 计时与脱敏。启动记录由本模块的 `_ACT_STATE`、`_ACT_START_LOCK` 保护，文件缓冲、轮转、保留和回读归 `utils/activity_log.py` |
| `web/system/operations.py` | `GET /api/logs/operations` 读取和筛选操作记录，`POST /api/logs/operations/clear` 仅清空审计文本。文件访问统一走 `utils/audit_log.py` |
| `web/system/diagnostics.py` | 健康检查 `/api/health`、浏览器在线诊断 `/api/diag/liveness`、构建信息 `/api/version` 和统一异常处理。回调读取 `server` 共用的心跳、事件中心和首页版本 |
| `web/settings/settings.py` | 11 条接口。首次引导和环境检查由 `register_onboarding` 注册。安全模式、入库格式、启动器和手机访问由 `register` 注册。读取主程序回调时使用调用时的值 |
| `web/settings/path_settings.py` | 3 条路径接口。负责目录校验、选择、保存和空间统计。图库和清理任务经 `server._paths_snapshot()` 复用同一份路径计算逻辑 |
| `web/settings/temp_cleanup.py` | 3 条手动临时清理接口。同步与异步入口共用任务、完成事件和执行锁。同步等待和按 ID 查询均须校验当前任务 |
| `web/settings/ai_settings.py` | 3 条壁纸文案接口。读取脱敏配置、测试连接、手动生成。复用 `WallpaperServices`，生成逻辑归 `core/ai_text.py` |
| `web/media/thumbs.py` | 注册 6 条 `/api/thumbs/` 接口，管理预热、清空、失效清理与任务进度。启动预热和设置页共用 `_thumb_task_lock`、`_thumb_task`、`_thumb_warm_state` 和 `_thumb_warm_thread` |
| `web/media/thumb_cache.py` | `ThumbServices` 回调、图片宽高、缩略图编码和缓存键、有效文件核对与清理。生成和删除复用 `_thumb_lock`。目录跟随当前数据根，禁止恢复全局 `_thumb_dir_cache` |
| `web/media/media_safety.py` | `MediaSafety`，每个应用一份，动态读取配置，负责分级、内容核验、遮挡与发图 |
| `web/media/image_routes.py` | `register_local` 注册 `GET /api/local-img`，复用 `media.safe_media_response`。`register_proxy` 注册 `GET /api/img`，保留流式传输、缓存头和上游连接关闭逻辑 |
| `web/account/auth.py` | 登录与会话 9 条 `/api/auth/*` 接口。入口 `register(app, *, get_config, cookies_path, load_account, get_search_client, reset_search_client, reporter)`。`_manual_driver`、`_login_attempt`、`_login_state` 共用 `_manual_lock`，取消与退出使旧尝试失效。临时目录清理与程序退出复用同一手动登录浏览器与锁，不建第二份状态 |
| `web/account/pixiv_account.py` | 管理账号资料和 HTTP 会话。通过 `register(app, *, get_session, reporter)` 注册 `GET /api/pixiv-actions` 和 `POST /api/pixiv-actions`，读取登录状态和自动收藏设置。保存时只更新请求中指定的设置。仅当本地凭据存在且账号资料文件缺失时才在后台探测。`_account_probe_lock` 保护 `_account_probing` 与 `_account_revision`，旧探测不得回写覆盖新账号或退出后的状态 |
| `web/search/online_search.py` | 网络搜索（3 条 GET）。`/api/search` 支持关键词、作品和作者的统一或按范围搜索，`/api/artwork/<artwork_id>/pages` 返回作品分页详情，`/api/search/feed` 提供榜单与发现推荐。结果序列化、本地下载状态和 AI 类型补全也在这里。 |
| `web/download/cart.py` | 购物车 9 条接口（`/api/cart` 及其子路径），另有 `POST /api/tasks/stop`。单条与批量共用入队逻辑；从预检到按已通过 ID 启动全程持有 `server` 的 `_TEMP_USE_LOCK`，防普通下载抢先。入队区分缺图与读库/核验失败 |
| `web/download/download_tasks.py` | 启动后台下载，同一时间只跑一批，按需补跑，成功后按设置自动收藏。唯一维护 `_cart_busy`、`_cart_rerun` 与排队记录 `_cart_requests`；排队按请求快照保存各自的 `only_ids` 与 `strategy`，停止清未启动补跑，队列空闲才重新启动。下载引擎仍在 `core/download_engine.py` |
| `web/search/reverse_search.py` | `/api/reverse/` 下 status、discard、clear、clear-result、run、upload 6 条接口，并负责反搜收件箱输入校验与结果整理 |
| `web/search/reverse_adopt.py` | `POST /api/reverse/adopt` 与 `GET`、`POST /api/reverse/adopt/task` 共 3 条接口，复用反搜输入校验 |
| `web/library/library_catalog.py` | 列表同步与统计；`register_download_status`（`GET /api/library/download-status`）仅读取作品下载与作者队列状态 |
| `web/library/library_similar.py` | 图库相似检索与壁纸 ORB 候选共用 `_ls_lock` 与 `_ls_searcher`；同步兼容 `similar`，异步启动 `POST` 与轮询 `GET /api/library/similar/task`，任务对象 `_SIM_TASK` 与 `_SIM_TASK_LOCK` 归本模块 |
| `web/library/imports/library_conversion.py` | 图库打开目录、分页格式信息、JPG 转换与回收重试接口 |
| `web/library/imports/library_normalize.py` | 手动转 PNG 路由与实现 |
| `web/library/imports/library_conversion_files.py` | JPG 转换文件处理：静态图判别、JPG 编码、目标选择、源身份、回滚按身份删除、当前页与产物归属复核 |
| `web/library/imports/library_conversion_previews.py` | JPG 与手动 PNG 两套独立预览记录与锁，600 秒、只能领取一次，不得混用 |
| `web/library/trash/library_trash.py` | 缺失检测与回收站接口（HTTP 入口），保留同步恢复，异步恢复委托给 `library_trash_restore` |
| `web/library/trash/library_missing.py` | 缺失清理后台任务：`start`、`snapshot` 与 `_miss_run`；`_MISS_TASK`、`_MISS_TASK_LOCK`、`_MISS_EXEC_LOCK` 只归本模块，旧同步清理复用执行锁 |
| `web/library/trash/library_trash_restore.py` | 全部恢复后台任务，管理批次、进度、恢复前核对、文件搬回、登记与失败回退 |
| `web/library/library_edit.py` | 编辑与页序 |
| `web/library/maintenance/library_tidy.py` | 查重整理路由、归属认领 `tidy/adopt-claim`；规划与执行算法见下两行 |
| `web/library/maintenance/library_tidy_plans.py` | 整理计划构建 `build_plans(db,img_root)`，含 `_tidy_dir_is_disposable`、`_TIDY_IMG_EXT`、`_normalize_waifu_tail`、`_is_meaningless_filename` 等文件名辅助；只读预览 |
| `web/library/maintenance/library_tidy_apply.py` | 整理计划执行 `apply_plans(db,img_root,plan_ids=None,expected=None,progress_cb=None,*,build_plans=...)`；执行前重算，快照不符或非自动项不执行 |
| `web/library/tags.py` | 标签与分类管理 10 条接口，负责绑定目录规范化、分区历史及 `_TAG_PARTITION_STATE_LOCK` |
| `web/library/tag_apply.py` | 分类目录应用 3 条接口（预览、启动、进度），负责规则复核与移动回滚，`_TAG_APPLY_STATE_LOCK` 只保护回滚未完成记录 |
| `web/library/maintenance/library_moves.py` | 图库整理、标签分区和批量改作者共用 `expected_folder` 计算目标目录名。`server._tidy_expected_folder` 是它的导入别名。标签分区和批量改作者还共用路径校验、文件核验与回滚工具。另提供 `_is_author_folder` 与 `_tidy_parent_prefix` 供整理计划与执行共用。 |
| `web/library/authors/library_author_folders.py` | 作者目录同步改名（同步目录名与 `pages.local_path`，目标已存在则跳过）与作品归集（按指定作品在库页路径筛选匹配的自动 `move` 计划执行） |
| `web/library/authors/library_author_moves.py` | 批量改作者：`batch_author_place`、回退与待核对记录；`_BATCH_AUTHOR_STATE_LOCK` 只保护 `library_batch_author_unrecovered.json` |
| `web/library/imports/library_imports.py` | 导入路由、每应用预览与任务状态及锁 |
| `web/library/imports/library_import_plans.py` | `snapshot`/`check_snapshot`/`source_key`，`replan`/`build_plan` 与 `execute_plan`；执行前快照、复制前后核对，禁止改源文件 |
| `web/library/imports/ingest_temp.py` | 上传、路径导入、手动转 PNG 与 JPG 转换共用的 `vixiq-ingest-*`；登记 `_ACTIVE_INGEST_DIRS`，手动清理复用 `server._TEMP_USE_LOCK`，活跃或核对异常跳过，闲置残留可回收 |
| `web/library/imports/library_ingest.py` | `ingest_image_file`、`record_ingested_conversions`。对账后补转换记录，复用 `_reconcile_state`。收件箱与图库临时副本落盘均拒绝覆盖并发同名文件，跨卷先在目标目录暂存 |
| `web/library/imports/library_auto_png.py` | `convert_new_disk_files`、`cleanup_pending`：磁盘同步自动转 PNG 与待回收续办，关开关也先续办。删原图调用 `utils.file_identity.unlink_if_identity`，已替换保留；不能删除则记 pending |
| `web/library/trash/library_recycle.py` | `recycle_verified_file`，自动续办与手动转换共用；取件后复核指纹与页归属，失败不覆盖新文件 |
| `web/library/maintenance/library_reconcile.py` | 对账读写两套独立缓存（300 秒，按根目录与跳过集合隔离），共用 `_reconcile_lock`；负责报告序列化与 `finish_import`。`server` 保留 `_cached_reconcile` 转发，注入当前配置、数据库与原状态别名 |
| `web/library/maintenance/library_organize.py` | 按目录名补缺失作者并归位根目录散图；与 `web/library/authors/library_author_folders.py` 的目录改名及指定作品归集不同。识别作者目录只看通过链接检查及越界检查的子目录，图库根本身即使以 `_数字` 结尾也跳过 |
| `web/library/library_services.py` | 图库服务装配 |
| `web/library/maintenance/library_check.py` | 注册调度、续跑 |
| `web/library/maintenance/library_check_steps.py` | 只读检查与修复分开 |
| `web/library/maintenance/library_check_report.py` | 复核旧报告 |
| `web/library/maintenance/library_check_state.py` | 唯一状态与任务日志锁 |
| `web/library/backup/library_backup_versions.py` | 旧图备份列表、安全预览、切换恢复与删除（4 条备份接口） |
| `web/library/backup/library_backups.py` | 数据库备份：后台任务与进度查询、列表、对比、恢复、另存、删除及手动备份 `POST /api/library/backup`（8 条备份接口） |
| `web/library/backup/library_backup_jobs.py` | 备份任务记录与锁、进度、失败阶段、过期清理（每应用实例一份，不注册路由） |
| `web/library/authors/library_authors.py` | 作者列表、编辑、绑定 Pixiv、查重合并（5 条 `/api/library/`） |
| `web/library/authors/library_author_refresh.py` | 状态刷新、定向刷新、对账与单图认领 `claim-image`（6 条 `/api/library/`） |
| `web/library/sources/library_sources.py` | 作品来源的网址识别与来源设置（2 条），解析函数供作者管理与批量来源搜索共用 |
| `web/library/sources/library_claims.py` | Pixiv 整作品认领 `claim-pixiv`、批量扫描、执行与状态（4 条）；`_CLAIM_BATCH` 每应用实例一份 |
| `web/library/sources/library_source_search.py` | 单个与批量来源搜索（2 条）；`_SRC_SEARCH` 由 `server` 持有并传入，与反搜进度和临时清理共享 |
| `web/library/authors/library_author_actions.py` | 增删、关注状态、关注与取关（3 条 `/api/library/`，3 条关注接口） |
| `web/wallpaper/wallpaper_desktop.py` | 桌面壁纸 |
| `web/wallpaper/wallpaper_files.py` | 壁纸文件 |
| `web/wallpaper/wallpaper_admin.py` | 管理接口 |
| `web/wallpaper/wallpaper_duplicates.py` | 重复检测 |
| `web/wallpaper/wallpaper_services.py` | 壁纸服务装配 |
| `web/wallpaper/wallpaper_state.py` | 壁纸状态 |
| `web/wallpaper/wallpaper_identity.py` | 索引身份核验与升级；复用 `wallpaper_state` 已有锁与状态，Timer 失败不得卡 `scanning` |
| `web/wallpaper/wallpaper_matches.py` | 归属元数据、快速/深度查重及已有副本分级 |
| `web/wallpaper/wallpaper_targets.py` | 操作目标核验与回收后索引清理 |
| `web/library/maintenance/library_metadata.py` | 启动时间修整、页数回填、元数据补全、作者名称刷新；`_meta_fill_state`/`_page_count_fill_state` 同由 `_FILL_STATE_LOCK` 保护占位与释放，失败可重试 |
| `web/library/library_views.py` | 列表、分页、下载标记和作品标签；`_ABS_PATH_CACHE` 按图库根与相对路径隔离 |
| `web/library/library_edit_fields.py` | 编辑字段与规范化 |
| `web/system/desktop_files.py` | 系统对话框和系统回收 |
| `web/library/trash/library_trash_paths.py` | 应用内回收站路径及相对移动，不得覆盖已有文件；移动仅接受根目录内的相对路径，拒绝越界和链接，目标出现时不得覆盖。 |

## 路由反查示例
`/api/library/items` → `web/library/library_catalog.py`；统计沿用现有实现，可简化参考（注意原接口存在勿重复注册）。

`register_*` 的签名随组不同，除 `services` 外可用仅关键字参数传入组专用回调，例如 `register_search(app, services, *, _lib_items)`，保持既有调用方一致。

```python
def register_stats(app, services):
    @app.route("/api/library/stats")
    def api_library_stats():
        with services.db() as db:
            stats = db.stats_overview()
            stats["missing_metadata"] = db.count_missing_metadata()
            return jsonify(stats)
```

## 事件推送、刷新和退出

- `server._hub` 是唯一的运行中事件中心。后台进度、页面激活、刷新通知、退出广播及连接数诊断都使用它。每条 SSE 连接独立订阅，在生成器的 `finally` 中从原事件中心取消订阅。慢订阅者队列满时丢弃最旧一条，不能阻塞其它页面。
- 成功写入后的自动刷新范围由 `dirty._scopes_for_request` 决定。只读请求、失败响应、定期轮询和无变化的图库同步不登记。只负责启动任务或由业务自行判断实际变化的接口，要在对应分支排除自动刷新，完成后通过注入的 `mark_dirty` 登记一次。
- `web/system/dirty.py` 在同一把锁下更新版本、数据域和 ID 集合。先去重，首次或累计超过 200 个不同 ID 时记为 `["*"]`。推送失败仍保留快照，客户端用 `GET /api/dirty?since=<rev>` 补取变化。
- 心跳和页面告别只更新 `server._heartbeat`，刷新或其它标签页的心跳会清除告别时间。自动退出判断仍由 `main.py` 的守护线程执行。诊断模块仅读取这些信号。
- 网页退出由 `lifecycle.register_quit` 注册，使用进程级 `_quit_lock` 和 `_quitting` 防止重复启动。只有线程启动成功后才能广播 `app_quit`。延迟清理时读取主程序通过 `set_quit_hook` 挂接的回调，再通知任务停止、中止缩略图预热、清理浏览器，最后退出进程。正常退出仍复用 `server` 注册的 `atexit` 入口。
- 联调退出时，只能在隔离应用中模拟线程、主程序回调、终止进程和浏览器清理。前端收到退出确认或退出广播才关闭标签页。启动失败或请求未确认时保留重试入口。

## 页面和访问密码

- `access.register(app, get_config=...)` 是第一个请求钩子的注册入口。手机访问密码由 `web/settings/settings.py` 保存，守卫按请求读取运行中的配置。不要在创建应用时复制密码，也不要把手机解锁逻辑合并到 Pixiv 登录模块。
- 已设密码时，外部请求未解锁就返回密码表单，API 返回带 `need_pin` 的 401。表单用密码框，通过 `POST /unlock` 提交，成功后保留原有 Cookie 约定，只允许跳转到站内路径。禁止记录密码和 Cookie 的值。
- 本机判断统一用 `access.is_local_request`。转发请求按外部访问处理。标签目录选择经回调使用同一判断，即使已解锁也只能在本机操作。
- `pages.register(app)` 使用当前应用的静态目录，按原顺序注册 `/`、`/static/<path:filename>`、`/favicon.ico`、`/manifest.webmanifest`、`/sw.js`。保留 Flask 内置 `static` 和兼容端点 `static_files`，使用同一文件发送逻辑。
- 首页和 `/sw.js` 保留 `no-cache`，Service Worker 的作用域是根路径。首页和 `/api/version` 共用 `pages.register` 返回的渲染回调。每次渲染重新读取 `index.html` 和三个资源（`app.js`、`style.css`、`wallpaper/wallpaper-admin.js`）的修改时间，由该回调按上述顺序拼接修改时间作为指纹，缺失项记为 0。调用方不得另行缓存或重复拼接。

## 日志、操作记录与运行诊断

- 在 `server.create_app` 中先注册访问守卫，再调用 `activity.register`，然后注册写后通知。Flask 逆序执行响应钩子，先通知变更，再记录 HTTP 摘要。图片、心跳、事件流和上报接口本身跳过流水。摘要不能读取文件流或消耗流式响应。
- 新增密码或密钥控件时，先在 `web/static/system/activity-log.js` 的 `_actSensitiveControl` 过滤，再检查 `web/system/activity.py` 的 `_SECRET_CONTROL` 和 `_secret_key`。旧页面会把控件值放进 `text` 或 `value`。HTTP 摘要和前端上报都要验证，直接核对合成数据落盘的文件，不能只看已经脱敏的回读结果。
- `utils/activity_log.py` 只在后台线程启动成功后标记已启动。按日期精确筛选，主文件和分卷按数字排序，从最后一个分卷往前读。历史敏感行由回读接口遮挡，保持原文件不变。
- `utils/audit_log.py` 的操作记录与活动日志分开存储。读取、追加、裁剪、清空共用一把锁。清空前关闭文件句柄。文件不存在时返回 0，读写失败须返回错误，页面保留原列表。成功清空由写后通知统一刷新 `ops`，禁止重复通知。
- 诊断模块按原位分段注册。健康检查即使数据盘未挂载也须返回 200。在线诊断读取主程序和页面心跳共用的 `server._heartbeat` 与 `server._hub`。版本号直接提取自页面模块渲染的资源地址。异常处理保留原 HTTP 状态，数据库占用返回 409，其他未捕获异常保留堆栈、返回首行摘要。

## 设置的保存与生效时机

- `utils/config.py` 统一读取默认配置并合并用户覆盖项。更新时只将改动传给 `save_user_config`，保留未提交的字段。进程内的读、合并、写入共用 `_CONFIG_LOCK`。写完同目录临时文件再替换。用户配置损坏时读取可退回默认值，保存必须报错并保留原件。
- 安全模式即时生效。自动转 PNG 在下一次入库时生效。启动器先保存再调用 `main.py` 挂接的回调，自动打开浏览器要等下次启动。主程序会在创建应用之后注册托盘和隧道回调，不能在注册路由时固定回调。
- 手机访问密码保存成功后就地更新访问守卫共用的 `_config["web"]`。活动日志遮挡 `pin`、`access_pin` 和 API 密钥。文案配置留空密钥时保留原值，测试连接不能读取或上传当前壁纸。
- 图片目录、数据根和临时目录保存后立即显示新路径，实际运行目录在重启后切换。清理任务使用运行中的临时根，不能按设置页的待生效路径删除。
- `web/settings/temp_cleanup.py` 统一维护 `_TEMP_TASK`、`_TEMP_TASK_LOCK`、`_TEMP_EXEC_LOCK` 和完成事件。执行锁在线程启动前由请求方负责，成功启动后由后台线程收尾。删除下载临时项时持有 `server._TEMP_USE_LOCK`，浏览器项按 `_TEMP_USE_LOCK` → `_client_lock` → `auth._manual_lock` 顺序加锁。删除前复查占用，无法确认时跳过对应目录。链接处理仍由 `utils.paths.remove_temp_entry` 负责。

## 数据与并发
- `db/store.py`、`db/wallpaper_store.py` 明确事务边界，失败必须回滚。
- `server.py` 已完成主拆分（2427→1179 行），只负责组装、共享客户端、回调与兼容，不再加业务：迁出 39 个函数，其中 16 个保留单 `return` 动态注入薄转发、23 个以原名导入兼容。图库整理与标签共用 `server.create_app` 里的 `_tidy_jobs`、`_tidy_jobs_lock` 与 `_tidy_run_guard` 三项共享，不得另建同用途对象或重复加锁。`server._tidy_apply_plans` 仅转发，调用时把当前 `_tidy_build_plans` 传给 `library_tidy_apply.apply_plans`，执行前重算并核对预览快照。文件已移动但写库失败时返回 `db_failed`，需要核对磁盘与索引，不能假设自动搬回。壁纸操作复用 `wallpaper_state._WALL_OP_LOCK`，不另建同用途锁。分类应用与整理共用该状态，两者都由 `library_tidy.start_move_job` 启动，线程启动失败也须结束任务并释放共用的忙状态，避免另一个入口无法使用。
- 备份业务已拆分为三个模块，合计 12 条备份接口：11 条由 `server` 迁出，1 条手动备份由 `web/library/maintenance/library_tidy.py` 迁出（现归 `web/library/backup/library_backups.py`，`library_tidy` 仅为历史迁出说明）；分工见 `web/` 目录表。
- `/api/library/` 路由已全部迁出 `server.py`，后者负责组装和提供共享依赖。其中 `download-status` 由 `web/library/library_catalog.py` 的 `register_download_status` 负责，只读取作品下载与作者队列状态。`similar` 与 `similar/task` 归 `web/library/library_similar.py`，`similar` 保留同步兼容，`similar/task` 用 POST 异步启动、GET 轮询。图库相似检索与壁纸 ORB 候选共用该模块的 `_ls_lock` 与 `_ls_searcher`，任务对象 `_SIM_TASK` 与 `_SIM_TASK_LOCK` 也归该模块，`server._wall_orb_candidates` 保留为转发到 `library_similar` 的适配函数。
- 缺失清理分工：`web/library/trash/library_trash.py` 仍注册 4 条缺失清理路由，后台任务委托 `web/library/trash/library_missing.py` 的 `start(services, ids, recycle_files, *, mark_dirty) -> dict`、`snapshot(task_id=None)`，依赖经 `LibraryServices` 与 `mark_dirty` 传入，`server` 只组装；`_MISS_TASK`、`_MISS_TASK_LOCK`、`_MISS_EXEC_LOCK` 只归该模块。同批请求复用、异批返回忙属后台任务规则，同步恢复独立；同步与异步执行互斥，按任务 ID 防旧结果污染；删除前复核，确认写库后核对残留文件再回收。T201 覆盖，不改原有事务、对账与回收策略。
- 导入分工：`web/library/imports/library_imports.py` 只保留导入路由与每应用预览/任务状态和锁；`web/library/imports/library_import_plans.py` 负责 `snapshot`/`check_snapshot`/`source_key`、`replan`/`build_plan` 与 `execute_plan`；`server._import_*` 仅作导入别名或单 `return` 转发，`_library_services()` 组装共享回调。导入前先取快照，复制前后核对，禁止修改源文件。临时目录统一由 `web/library/imports/ingest_temp.py` 管理并按上表回收。落盘与转换分工：`web/library/imports/library_ingest.py` 负责入库与对账后补转换记录（复用 `_reconcile_state`），临时副本落盘拒绝覆盖并发同名文件，跨卷先在目标目录暂存；`web/library/imports/library_auto_png.py` 负责磁盘同步自动转 PNG 与待回收续办，关开关也先续办，删原图用 `utils.file_identity.unlink_if_identity`，已替换保留，删不掉记 pending；`web/library/trash/library_recycle.py` 的 `recycle_verified_file` 供自动续办与手动转换共用，取件后复核指纹与页归属，失败不覆盖新文件。`server` 保留 5 个单 `return` 薄转发及导入别名；JPG 转换的 `_jpg_convert_targets` 仅保留单 `return` 转发，按当前配置与 `_db` 组装。旧图回收复用 `web/library/trash/library_recycle.py` 的 `recycle_verified_file`，取件后核验，遇换图不覆盖。T87 防回流，T172-175 为转换专项。
- 转换分工：`web/library/imports/library_conversion.py` 与 `web/library/imports/library_normalize.py` 仍负责 JPG 与手动转 PNG 路由；文件判别、编码、目标选择、源身份、回滚按身份删除、当前页与产物归属复核归 `web/library/imports/library_conversion_files.py`；预览记录与锁归 `web/library/imports/library_conversion_previews.py`，两套独立、600 秒、只能领取一次。T87 防回流专项；T188 为导入计划、快照与任务进度专项；T169/T194 为入库和自动转 PNG 专项。
- 回收站恢复分工：`web/library/trash/library_trash.py` 负责缺失检测与回收站接口并保留同步恢复，后台“全部恢复”委托 `web/library/trash/library_trash_restore.py`，其 `_trash_restore_task` 与 `_trash_restore_lock` 是唯一状态；`run(task_id,kind,ids,items,*,services,get_trash_root,reporter,mark_dirty)` 经 `services.config()`、`services.db()` 取依赖。后台全部恢复任务同批复用正在跑的任务，不同批返回忙（仅此类任务有此规则，同步恢复独立）；旧任务不得改写新状态。目录配置异常须结束任务以便重试；文件先恢复再登记，登记失败尝试回退；重复副本登记成功后再核对再清理；通知复用 `mark_dirty`。T198 核对接口归属与通知时机。
- 作者目录与批量改作者分工：`library_author_folders` 的同步改名同时改作者目录名与 `pages.local_path`（目标已存在则跳过），归集只对指定作品按库页路径筛选匹配出的自动 `move` 计划执行；二者接收调用时 `config`，归集另接 `build_plans`、`apply_plans`。批量改作者的写库与回退在 `library_author_moves`：写库失败先尝试回退文件，无法回退记入 `library_batch_author_unrecovered.json`（仅 `_BATCH_AUTHOR_STATE_LOCK` 保护），路径与回退工具复用 `library_moves`，壁纸相关复用 `wallpaper_state._WALL_OP_LOCK`，不另建锁。`web/library/library_edit.py` 保留批量编辑路由与 `retry_placement`。`library_organize` 只按目录名补作者并归位根目录散图，`db.store.adopt_author_for_folder` 按字面前缀匹配目录。上传与路径导入须先对账并记录本批转换，再按目录补作者、清孤儿并移散图，移动后再对账一次；扫描不全或根不可用则跳过全库收尾。移动不覆盖，同名仅在双方内容一致且身份可核验时清理，无法确认一律保留。
- 修改认领功能时，先确认处理对象。整部作品与 Pixiv 配对走 `web/library/sources/library_claims.py` 的 `claim-pixiv`，作者对账的单图认领走 `web/library/authors/library_author_refresh.py` 的 `claim-image`，文件夹整理中的归属认领走 `web/library/maintenance/library_tidy.py` 的 `tidy/adopt-claim`。
- `server._thumb_services()` 为启动预热和设置页提供相同的动态依赖。`main.py` 仍通过 `server.warm_thumbs_background()` 启动，退出时调用 `thumbs.abort_warm()`。同步清理和后台清理共用任务登记。仅清空可以中止预热，等待 5 秒未停时保留缓存和停止信号，提示稍后重试。线程启动或初始化失败必须释放忙状态。旧任务按 ID 复核进度，不能覆盖新任务。
- 缩略图普通键包含来源根、相对路径、修改时间、大小和文件变更令牌。稳定副本按根和路径命名。失效清理重新扫描 `img`、`input`、`trash` 和已启用的 `wall`，保留数据库登记的历史预览。任一根或数据库核对不完整时整批跳过。10 秒的有效名称缓存仅供统计，目录改变后不能沿用。
- 原图和缩略图共用本地图片入口。安全模式下先交给 `media.safe_media_response`，缺图返回 404，不能从历史副本取图。`server.create_app` 装配 `MediaSafety`，`media.safemode_on` 共享给旧备份预览、壁纸和本地图，`media.media_release_ok` 用于壁纸。受保护的缺图不得从历史缩略图回退，不能确认安全则遮挡，显式 reveal 只显示单张，编码只用已核验的字节，避免路径上的原图被替换。
- 媒体安全前后端边界：前端 `web/static/common/media-safety.js` 统一持有安全模式与待核验状态，`system-settings.js` 读取并更新设置，切换时重取启用状态的壁纸分级；服务端仍须独立核验，不能依赖前端状态。
- 壁纸管理联调：浏览器入口为 `web/static/wallpaper/wallpaper-admin.js`，`wallpaper-targets.js` 对 `/api/wallpaper/entries/prepare` 成功回包按提交的 `entry_ids` 逐项核对 `entry_id`、`kind` 及文件的 `content_md5` 或原图引用的 `revision`；服务端仍须在真正写入前重新核验。
- 网络搜索模块 `web/search/online_search.py` 持有 `_feed_lock`、`_feed_cache` 和 `_ai_fill_cache`。登录路由与手动登录浏览器状态已迁至 `web/account/auth.py`，账号资料、HTTP 会话构建与自动收藏设置归 `web/account/pixiv_account.py`。`server.py` 负责组装并持有共享搜索客户端和 `_client_lock`。会话回调在调用时获取当前配置与账号。
- 注册顺序保持 `cart.register_items` → `library_catalog.register_download_status` → `cart.register_actions`。图库下载状态接口只读。下载任务与其他业务共用 `server` 的 `_cancel_event`；`_TEMP_USE_LOCK` 由 `server.py` 唯一定义为 RLock，`web/download/cart.py` 与 `web/download/download_tasks.py` 不另建锁。
- 落盘区分缺图与读库/核验失败；不确定时保留原图及已有备份，失败返回 `skipped` 且 `code=backup_failed`。
- `_SRC_SEARCH` 由 `server` 持有，传给图库来源搜索与反搜状态查询，临时清理共用。批量搜索结果的 `artwork_id` 必须保留本地作品 ID，反搜命中的站外作品 ID 单独存 `matched_artwork_id`，应用来源只使用本地 ID；单作品反搜命中字段不变。批量认领进度 `_CLAIM_BATCH` 按应用实例隔离。两种进度都应复用原有对象。
- `web/search/reverse_search.py` 独占 `_REVERSE_PROGRESS` 与 `_REVERSE_UPLOAD_LOCK`，`server` 复用同一进度检查临时清理。`web/search/reverse_adopt.py` 独占采纳状态、锁和钩子，核实文件身份且登记成功后才能移除来源。
- 反搜启动前须由 `server` 注入 `start_lock`，在 `_TEMP_USE_LOCK` 内同步检查并置忙，禁止另建锁。线程启动或初始化失败一律释放，成功后才交由后台线程收尾。
- 采纳的 `_ADOPT_EXEC_LOCK` 在启动成功前由请求方释放，启动成功后由后台线程释放，两条路径互不重叠。
- 编辑作者时，`POST /api/library/author-edit` 省略 `urls` 会保留原值，传 `[]` 明确清空，非数组返回 400 并取消本次编辑。
- 作者关注状态缓存按账号隔离，保留请求前后核对，不得固定为启动时的账号。
- 备份相关改动须保持：恢复前校验，失败回滚。另存不能覆盖已有文件。旧图预览沿用安全模式。运行中的任务不能按过期时间清理。

## 测试与验收
- 测试落在 `autotest/` 对应业务子包；前端脚本测试放 `autotest/ui/`，跨模块检查脚本放 `autotest/checks/`。一次性测试用 `_SmokeTempDir` 或等效自动清理，等待后台任务退出后再回收目录。
- 图库与壁纸新增路由须同步 `autotest/library/test_library_routes.py` 或 `autotest/wallpaper/test_wallpaper_admin.py`，用临时数据隔离，不碰真实图库。网络搜索新增或改动须同步 `autotest/search/test_search_routes.py`，购物车与停止接口须同步 `autotest/download/test_cart_routes.py`。反搜与采纳须同步 `autotest/search/test_reverse_routes.py`（T204 上传、T205 采纳）。标签与分类路由须同步 `autotest/library/test_tag_routes.py`。
- 事件与退出改动运行 `test_event_routes`、`test_lifecycle_routes`，同时核对 T21、T24、T96、T97、T131。T131 执行 `node --test autotest/ui/test_lifecycle_ui.cjs`。T179、T198 和 T203 分别核对备份任务、回收站恢复和作品编辑的通知时机。
- 验证接口归属时，像 T198 一样用 `app.url_map` 和 `app.view_functions` 核对地址、方法、端点名和所属模块。刷新规则也会引用路径，在源码中找到同名字符串不能证明路由已注册。
- 页面与访问校验变更需运行 `test_page_routes`、`test_access_routes`、`test_settings_routes`、`test_tag_routes`。T21 核对端点和首个请求钩子，T77 核对首页与版本接口，T87 防止页面与访问校验回到 `server.py`，T144 覆盖手机访问。测试使用临时配置、合成资源和 Flask 测试客户端，不启用真实隧道。
- T87 禁止在 `server.py` 注册 `/api/activity`、`/api/logs/operations`、`/api/diag` 及其子路径，以及 `/api/health`、`/api/version`。改动日志和诊断须运行 `test_activity_routes`、`test_diagnostics_routes` 与 T53/T77/T102/T160。T102 也执行 `node --test autotest/ui/test_activity_ui.cjs`。
- T87 禁止在 `server.py` 注册 `/api/onboarding`、`/api/env`、`/api/safemode`、`/api/ingest`、`/api/launcher`、`/api/tunnel`、`/api/paths`、`/api/ai` 及其子路径。设置专项覆盖并发合并、保存失败、回调、密码脱敏与清理失败重试。测试使用临时配置，模拟目录选择、隧道和文案服务。冒烟重点为 T97、T131、T132、T134、T144、T194、T202。
- T87 禁止在 `server.py` 注册 `/api/thumbs` 及其子路径、`/api/local-img`、`/api/img`。使用临时数据运行 `autotest.media.test_thumb_routes`。T32 覆盖本地缓存与缺图回退，T136 检查图片代理，T197 验证失效清理、任务进度和前端，T212 验证安全模式。
- T87 禁止 `server.py` 直接注册网络搜索、购物车及停止任务路由，也不得直接注册 `/api/auth`、其子路由或 `/api/pixiv-actions`。`web/search/online_search.py`、`web/download/cart.py`、`web/download/download_tasks.py`、`web/account/auth.py`、`web/account/pixiv_account.py` 不得反向 import `server`，登记的状态与锁归属须一致。
- T87 同时调两项独立检查。`autotest/write_guard.py` 扫描 `web/**/*.py` 与 `core/wallpaper_index.py` 中可静态识别的直接写库。`autotest/architecture_guard.py` 仅对 `web/**/*.py` 查反向 import `server`、已登记的同名锁与状态归属，以及 `server.py` 中所有直接调用 `app.route`、`app.get`、`app.add_url_rule` 等注册路由的代码，包括动态路径。T21 检查运行中的应用，不允许端点由 `web.server` 处理。
- T87 的统一禁令也覆盖网络搜索路由组、反搜路由组 `/api/reverse/`、购物车路由组、停止任务接口 `/api/tasks/stop`、`/api/tags` 及其子路径、`/api/auth` 及其子路径、`/api/pixiv-actions`。清单也含作者关注接口 `/api/authors/follow-state`、`/api/pixiv/follow-status`、`/api/pixiv/follow`，作者专项验证运行 `.\.venv\Scripts\python.exe autotest/checks/check_author_follow_and_ops.py`。T87 与 `autotest/library/test_library_routes.py` 直接禁止 `server.py` 注册任何 `/api/library/` 路由。旧例外清单已取消，不得再添加例外。测试仍核对现存接口，不能为通过测试删除断言。
- 临时与诊断文件只用 `_dev_runtime/`：在用诊断放 `_dev_runtime/diagnostics/`，历史记录留 `_dev_runtime/archive/`，不生成成批 Markdown。
- 体检续跑如有自动修复相关改动，须同步 T88、T89、T90 与 T176、T177。
- 备份接口的验收用例使用隔离临时库运行 T178、T179、T182，不操作正式图库。
- T200 验证相似检索冷启动、共用特征索引、任务 ID 校验和临时图片清理。检索进度只保留最新任务，旧任务不得覆盖当前结果。下载状态专项须确认只读取作品下载状态与作者队列状态。
- `autotest.smoke_all` 中，T156 检查标签维度和分区优先级，T157 检查分类接口，T210 检查目录预览、冲突、回退和壁纸引用。可单独运行 `.\.venv\Scripts\python.exe autotest/checks/check_tag_category_apply_folders.py` 复验 T210 调用的脚本。
- `test_backup_jobs` 验证任务隔离及删除保护。`test_source_tasks` 使用模拟请求验证批量认领中止后重试、重复提交和来源搜索进度共享。
- 登录与账号专项须用临时数据与模拟登录验证，禁用真实账号与真实库。验证浏览器启动或查询中途取消、退出后旧结果丢弃、凭据保存失败重试和自动收藏设置读写。搜索、下载及图库按原有规则处理缺失凭据，图库会话仍由底层构建器判断是否已登录。
- `server.py` 拆分后，T87 保护新归属与薄转发，T55/T203/T211 检查新模块。开发与部署版本见 [AGENTS.md](../AGENTS.md)。
- 在项目根目录依次运行专项和全量测试。冒烟报告写入 `autotest/SMOKE_REPORT.md`。

```powershell
.\.venv\Scripts\python.exe -m unittest discover -s autotest -t . -p "test_*.py"
.\.venv\Scripts\python.exe -m autotest.smoke_all
```

结构变化时同步更新 `AGENTS.md` 入口与本指南。
