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
import copy
import hashlib
import hmac
import json
import os
import queue
import re
import shutil
import sqlite3
import stat as _statmod
import threading
import time
import uuid
import zipfile
from contextlib import ExitStack
from pathlib import Path
from urllib.parse import quote
from urllib.request import Request

from flask import Flask, Response, jsonify, redirect, request, send_file, send_from_directory

from core.models import DownloadStrategy
from core.search_client import (
    AuthorNotFoundError,
    ArtworkNotFoundError,
    PixivWebActionError,
    SearchClient,
    parse_input,
    web_bookmark_add,
    web_bookmark_state,
    web_follow,
    web_follow_state,
    web_unfollow,
)
from core.download_engine import run_cart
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
    page_rows_by_rel,
    flush_md5_cache,
)
# 壁纸夹归属索引: 壁纸管理页的扫描 / 列表 / 查重都走这张表 (core/wallpaper_index.py)
from core.wallpaper_index import (
    MATCH_LABELS as _WALL_MATCH_LABELS,
    group_dupes as _wall_group_dupes,
    matching_wall_files as _wall_matching_files,
    list_wall_files as _wall_list_files,
    scan_wall_dir as _wall_scan_dir,
    upsert_wall_file as _wall_upsert_file,
)
from db.store import PixivDatabase, WSt, PSt, pixiv_natural_key, parse_foreign_account, \
    folder_author_name_usable, ReconcileReport, BackupRestoreError
from utils import paths
from utils import proc
from utils import audit_log
# 外网请求统一走 utils.net: 自动跟随 Windows 系统代理 (直连 pixiv 会被墙)
from utils.net import urlopen
# 作者夹命名唯一规则 (2026-09-21 治本): 一键整理/下载器/反搜/自检共用同一套,
# 不再各写一份非法字符处理规则 —— 否则同一位作者会被摆成两个夹
from utils.author_naming import (
    POLLUTE_PAREN as _POLLUTE_PAREN,
    author_folder_name as _author_folder_name,
    collect_author_dir_parents as _collect_author_dir_parents,
    collect_section_dirs as _collect_section_dirs,
    folder_base as _folder_base,
    is_unreadable_name as _is_unreadable_name,
    pick_default_section as _pick_default_section,
    pick_section_parent as _pick_section_parent,
    sanitize_dir as _sanitize_dir,
    search_promo as _search_promo,
    strip_promo as _strip_promo,
)
from utils.config import load_config
from utils.file_backup import ensure_overwrite_backup
from utils.file_identity import win_api as _adopt_win_api
from utils.file_identity import unlink_if_identity as _unlink_by_identity
from utils.file_identity import copy_if_content as _copy_if_content
from utils.file_identity import content_check as _content_check
from utils.file_identity import content_guard as _content_guard
from utils.logger import build_reporter

from web.event_bus import EventHub, WebReporter

# 根证书优先用随包 certifi 证书包: 系统证书库在 Windows 10 停止安全更新后不再刷新
# (详见 utils/paths.prefer_bundled_ca), 必须在任何 urlopen 之前生效
paths.prefer_bundled_ca()

# =============================================================
# 全局单例 (Flask dev server threaded=True, 多线程并发安全)
# =============================================================
_hub = EventHub()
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

# ---------------------------------------------------------------------------
# 🔔 数据域「脏」登记 + 事件驱动刷新 (一套覆盖全库的机制)
#   问题: 以前每个写接口各自"记得"通知前端刷新, 漏一个就出现"改了但界面没变",
#         用户只能跑全量体检或手动 F5; 也不该让每个页面各写一套刷新逻辑。
#   做法 = 事件驱动的标准三件套 (写入侧登记 → 版本号 → 订阅侧定向重算):
#     ① 任何一次 /api 写请求都在 after_request 里按语义登记它影响的「数据域」(scope)
#        并从请求体里抽出受影响的实体 id —— 零侵入, 新接口自动被覆盖;
#     ② 每个 scope 维护 rev 与最近受影响的 ids, 登记时经 SSE 广播 {"type":"dirty"…};
#     ③ 前端按 scope 只刷新对应视图(图库/作者/统计/任务/体检/反搜/来源/设置), 并用
#        GET /api/dirty?since=<rev> 做断线补偿 —— 推送 + 轮询补偿 = 事件不丢。
#     scope 枚举与前端 SCOPE_REFRESH 一一对应, 前端只在「该视图正打开」时才去拉数据。
#   体检步骤、下载线程等**非 HTTP 触发**的改动在各自代码里显式调 mark_dirty()。
#   注意: 只登记"真的改了数据"的写请求 —— 只读的定时轮询(periodic=1)不登记,
#         否则空闲期也会不断自增版本, 前端就会莫名其妙地反复重拉 (实测噪声)。
# ---------------------------------------------------------------------------
_DIRTY_SCOPES = ("artworks", "pages", "authors", "facets", "stats", "queue",
                 "check", "reverse", "sources", "search",
                 # 非图库数据的域: 设置页(安全模式/缩略图缓存)、登录态、备份、操作记录
                 "settings", "auth", "thumbs", "backups", "ops")
_dirty_state = {"rev": 0, "scopes": {}}   # {scope: {"rev": n, "ids": [...], "at": ts}}
_dirty_lock = threading.Lock()
_DIRTY_ID_CAP = 200                        # 单个 scope 记住的 id 数上限, 超了记 "*"=整体失效


def mark_dirty(*scopes, ids=None) -> None:
    """登记「这些数据域变了」→ 自增版本 + SSE 广播, 让前端只重算那一块。

    ids 给的是"这次具体动了哪些实体"; 合并进该 scope 的待刷新集合 (前端可据此高亮/定位)。
    超过上限就退化成 "*"(整域失效, 全量重拉该视图) —— 避免集合无限膨胀。"""
    names = [s for s in dict.fromkeys(scopes or []) if s in _DIRTY_SCOPES]
    if not names:
        return
    id_list = [str(x) for x in (ids or []) if str(x).strip()][:_DIRTY_ID_CAP]
    with _dirty_lock:
        _dirty_state["rev"] += 1
        rev = _dirty_state["rev"]
        now = time.time()
        out = {}
        for n in names:
            cur = _dirty_state["scopes"].setdefault(n, {"rev": 0, "ids": [], "at": 0.0})
            cur["rev"] = rev
            cur["at"] = now
            if cur["ids"] != ["*"]:
                merged = list(dict.fromkeys(list(cur["ids"]) + id_list))
                cur["ids"] = merged if len(merged) <= _DIRTY_ID_CAP else ["*"]
            out[n] = {"rev": cur["rev"], "ids": list(cur["ids"])}
        payload = {"type": "dirty", "rev": rev, "scopes": out}
    try:
        _hub.publish(payload)
    except Exception:
        pass


def _dirty_snapshot(since: int = 0) -> dict:
    """取 since 之后变脏的数据域 (since=0 = 全部当前状态)。前端断线补偿用。"""
    with _dirty_lock:
        rev = _dirty_state["rev"]
        scopes = {k: {"rev": v["rev"], "ids": list(v["ids"]), "at": v["at"]}
                  for k, v in _dirty_state["scopes"].items() if int(v["rev"]) > int(since)}
    return {"rev": rev, "scopes": scopes}


def _backup_job_expired(job: dict, now: float, ttl: float) -> bool:
    """任务过期回收: 只回收已结束任务, 从 finished_at 起算。

    正在运行的任务无论多久都不能被清掉; 旧实现按 updated_at 回收会让
    仍在压缩/恢复的任务在 15 分钟后查询 404, 前端误以为任务消失。
    """
    if not isinstance(job, dict) or job.get("state") == "running":
        return False
    finished = job.get("finished_at")
    if finished is None:
        return False
    try:
        return (float(now) - float(finished)) > float(ttl)
    except (TypeError, ValueError):
        return False


# 测试钩子: 另存副本校验完成、正式发布前调用 (src, target, dest); 生产为 None
_BACKUP_COPY_HOOK = None



def _scopes_for_request(path: str, method: str, body: "dict | None",
                        query: "dict | None" = None) -> "tuple[tuple, list]":
    """一次写请求影响哪些数据域 (按 HTTP 语义映射, 不依赖各接口自觉申报)。

    只对写方法生效; 4xx/5xx 由调用方过滤 (失败请求不该让前端白刷一遍)。
    query 用来识别「只读轮询」这类写方法: 例如 /api/library/sync?periodic=1
    是前端 15s 定时调用的对账轮询, 它可能什么都不改 → 不登记, 免得空闲期版本空转。"""
    if str(method).upper() not in ("POST", "PUT", "PATCH", "DELETE"):
        return (), []
    if str((query or {}).get("periodic", "")) == "1":
        return (), []
    p = str(path or "")
    ids: "list[str]" = []
    if isinstance(body, dict):
        for k in ("artwork_id", "local_artwork_id", "target_artwork_id", "author_id",
                  "item_id", "rel", "name"):
            v = body.get(k)
            if isinstance(v, (str, int)) and str(v).strip():
                ids.append(str(v))
        for k in ("ids", "artwork_ids", "items"):
            v = body.get(k)
            if isinstance(v, list):
                for x in v:
                    if isinstance(x, dict):
                        if x.get("artwork_id"):
                            ids.append(str(x["artwork_id"]))
                    elif str(x).strip():
                        ids.append(str(x))
    if p.startswith("/api/heartbeat") or p.startswith("/api/bye") or p.startswith("/api/focus"):
        return (), ids
    if p.startswith("/api/safemode"):
        # R18 打码开关: 改的是渲染方式, 图库/搜索的图都要按新状态重画
        return ("settings", "artworks"), ids
    if p.startswith("/api/launcher"):
        # 启动器形态开关 (托盘/自动开浏览器/壁纸小控件): 只影响设置页那张卡
        return ("settings",), ids
    if p.startswith("/api/auth/"):
        return ("auth",), ids
    if p.startswith("/api/thumbs/"):
        return ("thumbs",), ids
    if p.startswith("/api/logs/operations/clear"):
        return ("ops",), ids
    if p.startswith("/api/cart") or p.startswith("/api/tasks"):
        # search: 查询页每张卡上的「已入库/已在下载列表/补缺失页」状态也是库数据, 顺带重算
        return ("queue", "artworks", "stats", "search", "ops"), ids
    if p.startswith("/api/reverse"):
        return ("reverse", "artworks", "facets", "stats"), ids
    if p.startswith("/api/library/check") or p.startswith("/api/library/self-check") \
            or p.startswith("/api/tasks/") or p.startswith("/api/library/complement") \
            or p.startswith("/api/library/metadata-fill"):
        return ("check", "artworks", "authors", "facets", "stats", "search", "ops"), ids
    if p.startswith("/api/library/db-backup/job"):
        # 任务启动/轮询本身不改数据; 完成时由任务线程按真实结果登记数据域
        return (), ids
    if p.startswith("/api/library/trash/restore/task"):
        # 全部恢复任务启动/轮询本身不改数据; 完成时由任务线程登记
        return (), ids
    if p.startswith("/api/library/similar"):
        # 以图搜图/建特征库是只读检索, 不改图库数据, 不触发全库刷新
        return (), ids
    if p.startswith("/api/library/clean-missing/task"):
        # 清理任务启动/轮询本身不改数据; 线程真正清理后由 _miss_run 登记数据域
        return (), ids
    if p.startswith("/api/library/backup") or p.startswith("/api/library/db-backup"):
        # 备份/恢复/删除只影响备份清单; 恢复是"用旧文件覆盖当前图" → 图库那几张也要重画
        if "/restore" in p:
            return ("backups", "artworks", "pages", "stats", "ops"), ids
        return ("backups", "ops"), ids
    if p.startswith("/api/logs"):
        return (), ids
    if p == "/api/library/update":
        # 单件编辑按实际改动显式登记; 未修改的完整表单不得触发数据刷新
        return (), ids
    if p.startswith("/api/library"):
        # 图库写操作: 作品/页/筛选项/统计一律可能变; 来源类再带上 sources
        scopes = ["artworks", "pages", "facets", "stats", "search"]
        if "/source" in p or "/claim" in p or "/import" in p:
            scopes.append("sources")
        if "/author" in p or "/set-author" in p:
            scopes.append("authors")
        # 改动都会落一条操作记录 (设置页那张表), 打开着就顺手刷新
        scopes.append("ops")
        return tuple(scopes), ids
    return (), ids

# 下载任务单飞: 同一时刻只允许一个 run_cart 后台线程 (2026-09-15 并发下载事故)
_cart_busy = threading.Event()
# 反搜收件箱发布互斥: 同一进程内并发上传在这里重新选名并原子发布, 避免同名覆盖。
_REVERSE_UPLOAD_LOCK = threading.Lock()
# 📥 反搜收件箱「选中入库」后台任务: 同一时间只允许一个执行窗口, 每张结算一次。
_ADOPT_TASK_LOCK = threading.Lock()
_ADOPT_EXEC_LOCK = threading.Lock()
_ADOPT_TASK = {
    "id": "", "status": "idle", "stage": "", "done": 0, "total": 0,
    "current": "", "imported": 0, "skipped": 0, "failed": 0,
    "convert_failed": 0, "source_kept": 0, "over_limit": 0,
    "removed_rels": [], "kept_rels": [],
    "skipped_items": [], "failed_items": [], "kept_items": [],
    "convert_failed_items": [], "errors": [],
    "files": [], "batch_key": "", "error": "",
    "created_at": 0.0, "finished_at": 0.0, "result": None,
}
# 完成事件不能放进 _ADOPT_TASK (deepcopy 对 Lock/Event 会失败); 只保留当前任务的。
_ADOPT_TASK_EVENTS: "dict[str, threading.Event]" = {}
# 测试钩子 (生产为 None): 在扫描锁定后、逐项处理前插入动作。
_ADOPT_TASK_HOOK = None

# Windows 句柄身份删除: 只删扫描时锁定的那个文件对象, 同路径被换成新文件时保留新文件。
# 实现统一放在 utils.file_identity (下载器回滚也复用同一套对象绑定操作)。


def _adopt_unlink_identity(path: str, expected: dict) -> "tuple[str, str]":
    """按文件对象身份移除源文件。

    返回 (removed|kept|replaced, reason)：
      - removed: 已删除, 或路径已不存在 (被移走/改名);
      - kept: 被占用/权限不足/无法核验, 可稍后重试;
      - replaced: 同路径已换成别的文件, 新文件保留, 不进入 removed_rels。
    Windows 用句柄身份 (卷序列号+文件索引+大小+mtime) 比对后
    SetFileInformationByHandle(DeleteFile) 删除**该句柄指向的对象**; 即使路径在
    打开后被 os.replace 换掉, 也不会误删新文件。
    """
    return _unlink_by_identity(path, expected)
# 临时目录手动清理与下载启动的同步边界: 下载一旦被选中(忙标记置上), 清理就不再删
# downloads; 反过来清理正删 downloads 时, 下载启动会等它删完再重建。
_TEMP_USE_LOCK = threading.Lock()
# 下载进行中又有新任务加入 → 跑完当前这轮后自动补跑一轮
_cart_rerun = threading.Event()
# 设置页「退出程序」防重入: 已在退出流程中则重复请求直接返回
_quitting = False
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
_manual_lock = threading.Lock()
_manual_driver = None  # 登录用的可见浏览器 driver
# 登录流程状态机: idle(无窗口) → waiting(浏览器已开,等用户登录) → success(已自动保存)
_login_state = {"state": "idle", "account": None, "msg": ""}
_login_lock = threading.Lock()
# 一键自检状态 (后台线程跑, 前端轮询) —— 兼容旧入口, 新实现见 _check_state
_self_check_state = {"running": False, "result": None}

# ---------------------------------------------------------------------------
# 🩺 体检 (原「一键自检」) —— 拆成 6 个可独立运行的步骤
#   旧实现把性质完全不同的 6 件事串进同一个后台线程: 深度磁盘对账(最重 I/O) →
#   离线清理 → 作者改名同步(每个作者一次 HTTP) → 联网补元数据(Selenium, 最慢) →
#   文件整理(动磁盘) → 汇总。于是: 耗时长、进度只有"第几步"、某步出错整体白跑、
#   中途关页面被守护线程退出就前功尽弃, 报告里还混着"需人工处理的待办"和
#   "拿非 pixiv 作品去问 pixiv"的必然失败噪声, 用户体感是"修了这么多 bug 清单也不见少"。
#   现在: 每步能单独跑/单独看结果/单独重跑; 报告分「可疑项」与「待办项」; 条目可忽略
#   不再提示; 每次运行的任务记录落盘, 下次启动能发现"上次异常中断"并提示是否继续。
# ---------------------------------------------------------------------------
_check_state = {
    "running": None,     # 正在跑的步骤名 (None = 空闲)
    "steps": {},         # {步骤名: {ok, at, summary, error}} —— 每步最近一次结果
    "progress": {},      # {step, done, total, current, started_at}
    "report": None,      # 最近一次报告 {time, suspicious[], todos[], ignored}
    "last_run": None,    # {steps, at, fixed, ok, errors} 最近一次运行 (失败也记)
    "last_success": None,  # {at, mode} 最近一次完整成功 (失败时保留它作"上次完成时间")
    "journal_key": None, # 当前任务在任务记录里的键 (check:all / check:<步骤>)
}
_CHECK_STEPS = [
    ("reconcile", "① 磁盘对账",
     "扫描磁盘↔数据库一致性，并校验图片能否正常打开（最重的磁盘 I/O，只读＋路径自愈）"),
    ("offline", "② 离线清理",
     "本地数据整理：补作者名、登记其他来源、清孤儿行、修无意义标题、纠正 merged 身份（毫秒级）"),
    ("authors", "③ 作者改名同步",
     "联网核对作者现用名与存续状态（每位作者一次请求，较慢）"),
    ("metadata", "④ 联网补元数据",
     "补标题/标签/封面/作者（需登录，最慢，被中断后可继续）"),
    ("organize", "⑤ 文件整理",
     "散落图归位、作者文件夹校正、历史文件名规范化（会移动磁盘文件）"),
    ("report", "⑥ 复检报告",
     "把上一版报告逐条重新核对：已解决的清掉、变了的更新、仍存在的保留；"
     "本次没跑到的来源如实标注「未复检」绝不误清（只读，秒级）"),
]
_CHECK_STEP_NAMES = [s[0] for s in _CHECK_STEPS]
_CHECK_TITLE_OF = {s[0]: s[1] for s in _CHECK_STEPS}
_CHECK_DESC_OF = {s[0]: s[2] for s in _CHECK_STEPS}


def _check_title(name: str) -> str:
    return _CHECK_TITLE_OF.get(name, name)


def _check_resumable(name: str) -> bool:
    """被中断后能否"接着跑": 体检的每一步都是幂等的 (重跑只会把已完成的部分跳过),
    所以都算可继续。留着这个判断, 是为了将来出现真正不可续跑的任务时能如实告诉用户
    "任务异常中断", 而不是给一个点了也没用的「继续」按钮。"""
    return name in _CHECK_TITLE_OF


# 第 5 项「体检」: 只读检查入口。它不写库、不联网、不动磁盘, 只负责扫描与汇总;
# 联网补资料 / 写库修复 / 移动文件仍由报告里的分组动作或各修复步骤单独启动。
_CHECK_INSPECT_NAME = "inspect"
_CHECK_TITLE_OF[_CHECK_INSPECT_NAME] = "🔍 检查全部（只读）"
_CHECK_DESC_OF[_CHECK_INSPECT_NAME] = (
    "扫描磁盘与数据库、校验损坏、统计待补资料与待整理目录；不改库、不联网、不动文件")


def _ck_status() -> dict:
    """体检状态 (图库健康条与设置页共用同一份口径)。

    state: never=尚未检查 / running=正在检查 / ok=未发现异常 /
           issues=有待处理项 / incomplete=检查未完成。
    失败或中断优先于「尚未检查」: 首次失败没有上次完成时间, 但必须显示未完成与原因;
    曾经成功过则保留最近一次成功完成时间, 当前失败另行显示。"""
    rep = _check_state.get("report") or {}
    running = _check_state.get("running")
    last = _check_state.get("last_run") or {}
    last_ok = last.get("ok")
    errors = [str(x) for x in (last.get("errors") or []) if str(x).strip()]
    interrupted = None
    if not running and last_ok is not False:
        try:
            interrupted = next(
                (x for x in _journal_pending()
                 if str(x.get("key") or "").startswith("check")), None)
        except Exception:
            interrupted = None
    if not interrupted and last_ok is False:
        pass
    sus = len(rep.get("suspicious") or [])
    todo = len(rep.get("todos") or [])
    if running:
        state, text = "running", f"正在检查：{_check_title(running)}"
    elif last_ok is False or interrupted:
        state, text = "incomplete", "检查未完成"
    elif not rep:
        state, text = "never", "尚未检查"
    elif sus + todo == 0:
        state, text = "ok", "未发现异常"
    else:
        state, text = "issues", f"有待处理项 {sus + todo}"
    failed_at = ""
    if last_ok is False:
        failed_at = str(last.get("at") or "")
    elif interrupted:
        failed_at = str(interrupted.get("updated_at") or "")
        if not errors:
            errors = [str(interrupted.get("note") or "上次检查被中断，可重新检查")]
    success = _check_state.get("last_success") or {}
    success_at = str(success.get("at") or "")
    if not success_at and rep and rep.get("run_ok", True) is not False:
        success_at = str(rep.get("time") or "")
    # 第 5 项复验 ①: 本次任务的模式/根目录可用性/扫描范围优先于报告默认值
    last_mode = str(last.get("mode") or "")
    mode = last_mode or str(rep.get("mode") or "")
    if "root_available" in last:
        root_available = bool(last.get("root_available"))
    else:
        root_available = bool(rep.get("root_available", True))
    if "scan_incomplete" in last:
        scan_incomplete = bool(last.get("scan_incomplete"))
    else:
        scan_incomplete = bool(rep.get("scan_incomplete", False))
    return {"state": state, "text": text,
            "suspicious": sus, "todos": todo,
            "last_checked_at": success_at,
            "failed_at": failed_at,
            "error": "；".join(errors)[:300],
            "interrupted": bool(interrupted),
            "running": running, "mode": mode,
            "root_available": root_available,
            "scan_incomplete": scan_incomplete}


# ---------- 任务运行记录 (落盘): 异常中断检测 + 下次启动提示是否继续 ----------
_TASK_JOURNAL_LOCK = threading.Lock()


def _now_str() -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S")


def _journal_path() -> Path:
    """长任务的运行记录。进程被守护线程拦腰砍断时, 记录会停在 running ——
    下次启动据此发现"上次异常中断"并提示是否继续。"""
    return Path(paths.data_root()) / "task_journal.json"


def _journal_read() -> dict:
    try:
        p = _journal_path()
        if p.is_file():
            d = json.loads(p.read_text(encoding="utf-8"))
            return d if isinstance(d, dict) else {}
    except Exception:
        pass
    return {}


def _journal_save(data: dict) -> None:
    try:
        p = _journal_path()
        tmp = p.with_name(p.name + ".tmp")   # 先写临时文件再替换, 断电不会留半截 JSON
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
        tmp.replace(p)
    except Exception:
        pass


def _journal_start(key: str, title: str, resumable: bool = True,
                   steps: "list[str] | None" = None) -> None:
    with _TASK_JOURNAL_LOCK:
        d = _journal_read()
        st = list(steps or [])
        d.setdefault("tasks", {})[key] = {
            "key": key, "title": title, "status": "running",
            "resumable": bool(resumable), "steps": st, "done_steps": [],
            "current": (st[0] if st else None),
            "started_at": _now_str(), "updated_at": _now_str(),
            "progress": {}, "note": "",
        }
        _journal_save(d)


def _journal_write(key: str, status: str, **fields) -> None:
    with _TASK_JOURNAL_LOCK:
        d = _journal_read()
        t = (d.get("tasks") or {}).get(key)
        if not isinstance(t, dict):
            return
        t.update(fields)
        t["status"] = status
        t["updated_at"] = _now_str()
        _journal_save(d)


def _journal_step_done(key: str, step: str, next_step: "str | None" = None) -> None:
    with _TASK_JOURNAL_LOCK:
        d = _journal_read()
        t = (d.get("tasks") or {}).get(key)
        if not isinstance(t, dict):
            return
        done = list(t.get("done_steps") or [])
        if step not in done:
            done.append(step)
        t.update(done_steps=done, current=next_step, updated_at=_now_str())
        _journal_save(d)


def _journal_finish(key: str, ok: bool, note: str = "") -> None:
    _journal_write(key, "done" if ok else "failed", note=str(note or ""),
                   finished_at=_now_str(), progress={})


def _journal_mark_interrupted() -> int:
    """服务启动时调用: 把上次残留的 running 记录标成 interrupted (进程被砍断的痕迹)。"""
    n = 0
    with _TASK_JOURNAL_LOCK:
        d = _journal_read()
        for t in (d.get("tasks") or {}).values():
            if isinstance(t, dict) and t.get("status") == "running":
                t.update(status="interrupted", updated_at=_now_str())
                n += 1
        if n:
            _journal_save(d)
    return n


def _journal_pending() -> "list[dict]":
    """需要用户处理的异常中断任务 (还没被"忽略"掉的), 最近中断的排在前面。"""
    d = _journal_read()
    out = []
    for t in (d.get("tasks") or {}).values():
        if not isinstance(t, dict) or t.get("status") != "interrupted":
            continue
        steps = list(t.get("steps") or [])
        done = list(t.get("done_steps") or [])
        remain = [s for s in steps if s not in done]
        if not remain:
            remain = steps[-1:]   # 中断在最后一步中途: 该步没跑完, 重跑它
        out.append({**t, "remain": remain})
    return sorted(out, key=lambda x: str(x.get("updated_at") or ""), reverse=True)


def _journal_ack(key: str) -> None:
    """用户选择"不继续" → 标记已确认, 不再提示。"""
    _journal_write(key, "acknowledged", note="用户已忽略本次中断")
# 反搜任务进度 (后台线程跑, 前端 1s 轮询 /api/reverse/status):
# phase ∈ idle/running/break/done/error; batch=当前批次号; rest_sec=批次休息剩余秒
_REVERSE_PROGRESS = {
    "running": False, "total": 0, "done": 0, "current": "",
    "phase": "idle", "rest_sec": 0, "batch": 0,
    "batch_size": 5, "batch_break_sec": 30,
    "started_at": None, "finished_at": None, "error": "",
}
# 图库内「反搜来源」(单作品逐页 SauceNAO) 的进度, 前端弹窗里显示进度条
_SRC_SEARCH = {
    "running": False, "artwork_id": None, "total": 0, "done": 0, "current": "",
    "phase": "idle", "error": "", "result": None,
    "started_at": None, "finished_at": None,
    # 批量模式 (「🔎 批量搜索来源」): None=单作品; 否则 {total, done, auto_classified,
    # items:[{artwork_id,status,site,label,url,error,...}]} 供前端出一张汇总表
    "batch": None,
}
# 老 cookies.bin 升级后无 account.json 时, 后台惰性探测账号信息 (只跑一次)
_account_probing = False
_account_probe_lock = threading.Lock()


def _maybe_probe_account_background() -> None:
    """有 cookies 但缺 account.json (老版本升级/手动拷入 cookies):
    后台用无头浏览器探测一次登录账号信息并落盘, 让头像/昵称正常显示。"""
    global _account_probing
    if not _cookies_path().exists() or _account_path().exists():
        return
    with _account_probe_lock:
        if _account_probing:
            return
        _account_probing = True

    def _probe():
        global _account_probing
        try:
            sc = _get_search_client(headless=True)
            if sc and sc.ensure_login():
                info = sc.fetch_logged_in_user()
                if info and info.get("user_id"):
                    _save_account(info)
        except Exception:
            pass
        finally:
            with _account_probe_lock:
                _account_probing = False

    threading.Thread(target=_probe, daemon=True).start()


def _account_path() -> Path:
    """登录账号信息 (昵称/头像/uid) 持久化文件, 与 cookies.bin 同目录。"""
    return Path(paths.data_root()) / "account.json"


def _load_account() -> "dict | None":
    try:
        d = json.loads(_account_path().read_text(encoding="utf-8"))
        return d if isinstance(d, dict) and d.get("user_id") else None
    except Exception:
        return None


def _save_account(info: dict) -> None:
    try:
        _account_path().write_text(json.dumps(info, ensure_ascii=False, indent=1),
                                   encoding="utf-8")
    except Exception:
        pass


def _clear_account() -> None:
    try:
        p = _account_path()
        if p.is_file():
            p.unlink()
    except Exception:
        pass


def _reporter() -> WebReporter:
    """组合: 落 data/logs/ 日志文件 + WebReporter 广播到 SSE。"""
    return build_reporter(inner=WebReporter(_hub, _cancel_event), config=_config)


def _cookies_path() -> Path:
    return paths.user_data(_config["paths"]["cookies_filename"])


def _db() -> PixivDatabase:
    return PixivDatabase(reporter=_reporter())


def _pixiv_http_session():
    """用本机 cookies 建一个 **HTTP 直连** pixiv 会话 (不起浏览器, 毫秒级)。
    没有 cookies / 建不起来就返回 None —— 调用方据此给出"先去登录"的明确提示。
    (与自检「作者改名同步」用的是同一套 HTTP 直连, 见 core.search_client)"""
    try:
        from utils.sec import load_cookies_smart
        from core.search_client import build_pixiv_http_session
        ck = load_cookies_smart(str(_cookies_path()), upgrade=False)
        if not ck:
            return None
        acc = _load_account()
        return build_pixiv_http_session(ck, str((acc or {}).get("user_id") or ""))
    except Exception:
        return None


# create_app 内部还定义了一个**同名局部函数** `_pixiv_http_session` (读同一套 cookies),
# 而 Python 编译期就把该名字在 create_app 里定成了闭包变量 —— 于是 create_app 内所有同名
# 引用都被它劫持, 改不了、也打不了桩。这个模块级别名供「需要在测试里替换」的接口显式引用。
_pixiv_http_session_module = _pixiv_http_session


def _fill_author_name_by_id(db, author_id: str) -> str:
    """按 pixiv 作者 ID 联网取现用名并入库 —— 用户只填了纯数字作者 ID 时用。

    以前填了 ID 保存后库里作者名是空的, 图库显示裸 ID, 用户会以为"没填上/变成自定义作者"。
    已有可读名 / 没登录 / 网络失败 → 原样返回, 绝不覆盖已有权威名 (体检「作者改名同步」也能补)。"""
    cur = ""
    try:
        row = db.conn.execute("SELECT name FROM authors WHERE author_id=?",
                              (author_id,)).fetchone()
        cur = str(row[0]).strip() if row and row[0] else ""
        if cur and not _is_unreadable_name(cur):
            return cur
        sess = _pixiv_http_session()
        if sess is None:
            return cur
        from core.search_client import http_fetch_user_name
        nm = str(http_fetch_user_name(sess, author_id) or "").strip()
        if nm:
            db.upsert_author(author_id, _readable_author_name(db, author_id, nm))
            return nm
    except Exception:
        pass
    return cur


# ---------- 人读标签: 面向用户的清单别只印 ext_xxx / merged_xxx 这种内部主键 ----------
def _artwork_label(brief: "dict | None", aid: str) -> str:
    """《标题》· 作者 X · 来源 Y —— 缺项自动省略。
    标题无意义时(空值 / 等于作品ID)显示「（无标题）」; 已确认失效的作品(deleted_at 非空)
    显示「（原作品已删除）」—— 这个事实来自数据库字段, 与标题怎么改无关。"""
    t = brief or {}
    title = str(t.get("title") or "").strip()
    if t.get("deleted_at"):
        label = "（原作品已删除）"
    elif title and title != str(aid):
        label = f"《{title}》"
    else:
        label = "（无标题）"
    who = str(t.get("author_name") or "").strip() or str(t.get("source_author") or "").strip()
    src = str(t.get("source") or "").strip() or "pixiv"   # source 空值 = pixiv (与图库来源筛选一致)
    parts = [label]
    if who:
        parts.append(f"作者 {who}")
    parts.append(f"来源 {src}")
    return " · ".join(parts)


def _labels(ids) -> "dict[str, str]":
    """批量 {作品ID: 人读标签}; 查库失败/无记录时退回「作品 <ID>」, 绝不因标签查不到而报错。"""
    want = [str(x) for x in (ids or []) if str(x)]
    if not want:
        return {}
    try:
        with _db() as db:
            briefs = db.artwork_briefs(want)
    except Exception:
        briefs = {}
    return {i: _artwork_label(briefs.get(i) or {}, i) for i in want}


def _labels_inline(ids, maxn: int = 3) -> str:
    """审计文案用简写: 「《A》· 来源 X；《B》· 来源 Y；…等 N 个」"""
    want = [str(x) for x in (ids or []) if str(x)]
    if not want:
        return ""
    m = _labels(want)
    head = "；".join(m[i] for i in want[:maxn])
    if len(want) > maxn:
        head += f"；…等 {len(want)} 个"
    return head


def _auto_bookmark_after_download(queued_ids: "set[int]") -> None:
    """下载成功后自动收藏到 pixiv (原网页点 ♡ 红心)。

    四条边界（都是有意的，别放宽）：
      · 只处理本批**跑成功**的「单个作品」任务 —— 画师批量下载不碰（一次收藏上千张不是想要的效果）；
      · 已收藏的作品**一律跳过**（只读状态判断，绝不覆盖/改动原本的公开-非公开设置）；
      · 没登录/没 cookies → 如实打一行日志后跳过，不报错、不影响下载结果。
      · **R18 作品强制非公开收藏**：公开收藏里挂着成人向作品
        是能被别人看到的，这类一律 private，与设置里的公开/非公开无关。
    """
    try:
        cfg = (load_config().get("pixiv_actions") or {})
    except Exception:
        return
    if not cfg.get("auto_bookmark"):
        return
    targets: "list[tuple[str, bool]]" = []      # (作品ID, 是否 R18)
    try:
        seen: "set[str]" = set()
        with _db() as db:
            for it in db.queue_list():
                if (int(it.get("id") or 0) not in queued_ids
                        or str(it.get("status") or "") != "done"
                        or str(it.get("item_type") or "") != "artwork"):
                    continue
                aid = str(it.get("artwork_id") or "")
                if not aid.isdigit() or aid in seen:
                    continue
                seen.add(aid)
                meta = db.get_artwork_metadata(aid) or {}
                targets.append((aid, bool(meta.get("is_r18"))))
    except Exception as e:
        _reporter().warn(f"自动收藏: 读下载队列失败 {str(e).splitlines()[0]}")
        return
    if not targets:
        return
    sess = _pixiv_http_session()
    if sess is None:
        _reporter().warn(f"自动收藏: 未登录 pixiv, 已跳过 {len(targets)} 个作品"
                         f"（到设置页登录后即可自动收藏）")
        return
    dflt_private = bool(cfg.get("bookmark_private"))
    ok, skipped, failed, r18_private = 0, 0, [], 0
    for aid, is_r18 in targets:
        private = dflt_private or is_r18
        try:
            if web_bookmark_state(sess, aid).get("bookmarked"):
                skipped += 1
                continue
            web_bookmark_add(sess, aid, private=private)
            ok += 1
            if private and is_r18:
                r18_private += 1
        except PixivWebActionError as e:
            failed.append(f"{aid}: {e}")
        except Exception as e:
            failed.append(f"{aid}: {str(e).splitlines()[0]}")
        time.sleep(0.4)      # 连着打写接口容易被 pixiv 限流, 缓一下
    if ok or skipped:
        tail = f"，{skipped} 个早已收藏跳过" if skipped else ""
        r18_tail = f"，其中 {r18_private} 个 R18 作品按非公开收藏" if r18_private else ""
        _reporter().log(f"♡ 已自动收藏 {ok} 个作品到 pixiv"
                        f"（默认{'非公开' if dflt_private else '公开'}）{r18_tail}{tail}")
        if ok:
            audit_log.record("update", "自动收藏到 pixiv",
                             f"{ok} 个作品（默认{'非公开' if dflt_private else '公开'}）"
                             f"{r18_tail}{tail}", ok)
    if failed:
        _reporter().warn(f"自动收藏失败 {len(failed)} 个: " + "；".join(failed[:3]))


def _launch_run_cart(only_ids: "list[int] | None" = None,
                     strategy: "DownloadStrategy | None" = None) -> None:
    """后台线程跑下载任务。only_ids 给定则只跑这些 id(单条重试/重试失败)。

    单飞 (2026-09-15 事故修复): 「加入清单即自动下载」会让用户连续加入多个作品,
    旧代码每次都 new 一个线程 → 实测 3 个下载任务并发, 各自又对整个图库跑 Output 同步,
    互相踩出 29 个假作品。现规则: 已有任务在跑 → 不再开线程, 置「跑完再来一轮」标记,
    由正在跑的线程收尾后自动补跑 (那时队列里新增的 pending 项会被一并捞走)。"""
    if _cancel_event.is_set():
        _cancel_event.clear()
    with _TEMP_USE_LOCK:
        if _cart_busy.is_set():
            _cart_rerun.set()
            busy = True
        else:
            # 在同步边界内先置忙: 清理任务此时再查 downloads 会看到"正在使用"。
            _cart_busy.set()
            busy = False
    if busy:
        try:
            _reporter().warn("已有下载任务正在执行，已排队，完成后自动继续…")
        except Exception:
            pass
        return

    def _task():
        mark_dirty("queue")          # 队列状态立刻变"进行中", 各页面按域刷新
        try:
            while True:
                _cart_rerun.clear()
                try:
                    try:
                        with _db() as db:
                            _before = db.count_artworks_filtered()
                            # 本批「待下载」的队列项 id: 跑完据此判断谁真的下载成功了
                            # (自动收藏只对这批生效, 不会去翻历史的已完成任务)
                            _pending_ids = {int(it["id"])
                                            for it in db.queue_list(status="pending")}
                    except Exception:
                        _before = None
                        _pending_ids = set()
                    if strategy is None:
                        run_cart(_reporter(), config=_config, only_ids=only_ids)
                    else:
                        run_cart(_reporter(), config=_config, only_ids=only_ids,
                                 strategy=strategy)
                    # 下载完成的「新增」审计: 图库作品数净增即记一条 (增删同时发生时不虚报)
                    try:
                        with _db() as db:
                            _after = db.count_artworks_filtered()
                        if _before is not None and _after > _before:
                            audit_log.record("add", "下载入库",
                                             f"下载完成, 图库新增 {_after - _before} 个作品",
                                             _after - _before)
                    except Exception:
                        pass
                except Exception as e:
                    _reporter().error(f"下载任务异常: {str(e).splitlines()[0]}")
                # 本批下载成功的作品 → 按设置自动收藏到 pixiv 
                try:
                    _auto_bookmark_after_download(_pending_ids)
                except Exception as e:
                    _reporter().warn(f"自动收藏异常: {str(e).splitlines()[0]}")
                # 下载线程不是 HTTP 触发的改动 → 显式登记, 让所有页面按数据域自行刷新
                mark_dirty("queue", "artworks", "pages", "stats", "facets")
                if not _cart_rerun.is_set():
                    break
                _reporter().log("排队任务开始补跑…")
        finally:
            _cart_busy.clear()

    try:
        threading.Thread(target=_task, daemon=True).start()
    except Exception as e:
        _cart_busy.clear()
        try:
            _reporter().error(f"下载线程启动失败: {e}")
        except Exception:
            pass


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


# ---------- 图库 ↔ 磁盘对账 (带 TTL 缓存, 避免每次筛选都全扫磁盘) ----------
# 全盘 reconcile 一次约 300ms (扫描 1700+ 文件), 每次查询热路径都会触发;
# TTL 从 60s 提到 300s, 普通浏览/搜索/翻页不再频繁全扫, 只有「缺失文件」筛选
# (api_library_items force) 和手动同步/导入才强制重扫, 保证那些入口结果即时准确。
_RECONCILE_TTL = 300.0
_reconcile_state = {"ts": 0.0, "rep": None}
# 定时轮询专用只读对账缓存: 只报告差异, 绝不登记/改写; 与写缓存分开, 避免
# 冷缓存 periodic 抢先登记新图 (2026-11-26 返修)。
_reconcile_ro_state = {"ts": 0.0, "rep": None, "root": None}
# 对账锁: 全盘扫描期间并发调用 (15s 轮询/同步/导入/自检) 可能同时看到 rep=None 各自开扫,
# 造成重复扫描 + 日志重复。加锁后同一时刻只有一个扫描, 其余等待复用结果。
_reconcile_lock = threading.Lock()


def _cached_reconcile(force: bool = False, write: bool = True,
                      skip_rels: "list[str] | None" = None):
    """返回最近一次(≤ TTL)的磁盘对账结果; force=True 强制重扫(前端刷新/同步)。

    write=False: 只读扫描 (不登记/不改写), 供定时轮询; 使用独立的只读缓存,
    并以图库根目录为键, 避免换库/测试临时目录时复用旧报告。
    结果用于图库的 file_missing 标记与清理缺失。

    2026-11-21 第 4 项: 扫描前先确认图库根目录可访问。外接盘没接上时既不能 500,
    也不能拿一次空扫描把全部作品判成「缺失」 —— 返回 root_available=False 的空报告,
    缺失/清理入口全部暂缓; 盘接回后下一次调用立即重扫。"""
    now = time.time()
    img_root = paths.user_data(_config["paths"]["img_subdir"])
    img_path = Path(img_root)
    if write:
        state = _reconcile_state
    else:
        root_key = str(img_path.resolve())
        if _reconcile_ro_state.get("root") != root_key:
            _reconcile_ro_state.update(ts=0.0, rep=None, root=root_key)
        state = _reconcile_ro_state
    root_ok = img_path.is_dir()
    if not root_ok:
        # 用户手动删掉图片目录后也不该让图库接口 500: 父目录可写时照旧补建空目录
        try:
            img_path.mkdir(parents=True, exist_ok=True)
            root_ok = img_path.is_dir()
        except Exception:
            root_ok = False
    if not root_ok:
        state["rep"] = ReconcileReport(
            missing_ids=[], empty_dirs=[], corrupt_files=[],
            scanned_images=0, new_pages_linked=0, db_artwork_count=0,
            root_available=False)
        state["ts"] = now
        return state["rep"]

    def _need_scan(t: float) -> bool:
        rep0 = state["rep"]
        return (force or rep0 is None
                or not getattr(rep0, "root_available", True)
                or (t - state["ts"]) > _RECONCILE_TTL)

    if _need_scan(now):
        with _reconcile_lock:
            # 锁内二次检查: 等待期间可能已被别的调用方扫好
            now = time.time()
            if not _need_scan(now):
                return state["rep"]
            with _db() as db:
                state["rep"] = db.reconcile_output(
                    img_root, verify_corrupt=False, write=write,
                    skip_rels=skip_rels)
                if write:
                    # 外来作品标题随文件移动刷新 (懒收敛: 整理/同步/归档搬走的 ext_ 标题不再过期)
                    try:
                        db.refresh_ext_titles()
                    except Exception:
                        pass
            state["ts"] = time.time()
            if write:
                # 写扫描后让只读缓存失效, 下一次定时轮询重新看真实状态
                _reconcile_ro_state["ts"] = 0.0
    return state["rep"]


def _reconcile_to_json(rep) -> dict:
    return {
        "missing_ids": rep.missing_ids or [],
        "empty_dirs": rep.empty_dirs or [],
        "corrupt_files": rep.corrupt_files or [],
        "scanned_images": rep.scanned_images,
        "new_pages_linked": rep.new_pages_linked,
        "pages_relinked": int(getattr(rep, "pages_relinked", 0) or 0),
        "db_artwork_count": rep.db_artwork_count,
        "total_issues": rep.total_issues(),
        "duplicates": getattr(rep, "duplicates", []) or [],
        "conflicts": getattr(rep, "conflicts", []) or [],
        # 第 4 项: 同步结果要能区分「盘不可用/扫描不完整/多候选待确认」
        "root_available": bool(getattr(rep, "root_available", True)),
        "scan_incomplete": bool(getattr(rep, "scan_incomplete", False)),
        "unreadable_dirs": getattr(rep, "unreadable_dirs", []) or [],
        "pending": getattr(rep, "pending", []) or [],
        "normalize_pending": getattr(rep, "normalize_pending", []) or [],
    }


# 「同步/对账」接口的响应里, 这几个计数全为 0 = 这次一张图都没动 (幂等空转)
_SYNC_CHANGE_KEYS = ("new_pages_linked", "pages_relinked", "authors_adopted",
                     "orphans_removed", "foreign_registered", "sources_refined")


def _sync_changed(resp) -> bool:
    """写后校验: 图库同步到底改没改东西 (True=有改动, 需要通知前端刷新)。

    解析失败一律当作"有改动"——宁可多刷一次, 也不能因为读不懂响应而漏刷新。"""
    try:
        j = resp.get_json(silent=True)
        if not isinstance(j, dict):
            return True
        return any(int(j.get(k) or 0) for k in _SYNC_CHANGE_KEYS)
    except Exception:
        return True


def _recycle_verified_file(src: Path, expected_md5: str, expected_size, *,
                           owned=None):
    """把「校验通过的那一份原件」从图库取走, 不碰后来换入的同路径文件。

    原子取件: 先用 ``os.replace(src, claim)`` 把原件移出正式路径 (同盘独占
    暂存名), 再对实际取得的 claim 校验指纹/大小。只有 claim 确属待回收原件
    才继续; 回收前后都用 owned 回调复核页归属。失败时把 claim/safety 退回
    原路径, 原路径已被新文件占用则保全在暂存路径并报告位置。

    不依赖硬链接或 inode, 文件系统不支持硬链接时同样可用。
    返回 (ok, note, changed)。
    """
    from utils.hashutil import md5_of
    from core.image_format import _publish_new_file
    src = Path(src)
    tag = uuid.uuid4().hex
    claim = src.with_name(f".vixiq-recycle-{tag}.tmp")
    safety = src.with_name(f".vixiq-recycle-keep-{tag}.tmp")

    def _drop(p) -> None:
        try:
            Path(p).unlink(missing_ok=True)
        except OSError:
            pass

    def _matches(p: Path) -> bool:
        try:
            if md5_of(str(p)) != expected_md5:
                return False
            return expected_size is None or p.stat().st_size == int(expected_size)
        except Exception:
            return False

    def _back(p: Path) -> str:
        """把暂存文件原子退回原路径; 原路径被占则保留并返回其位置。

        不能用 os.replace: 判定空闲与真正落位之间若有另一操作写入同路径,
        replace 会把后来文件覆盖掉。_publish_new_file 在目标已存在时拒绝。
        """
        p = Path(p)
        try:
            if not p.is_file():
                return ""
            _publish_new_file(p, src)
            return ""
        except FileExistsError:
            return str(p)
        except Exception:
            try:
                return str(p) if p.is_file() else ""
            except Exception:
                return ""

    def _recover(main: Path, spare: Path, why: str) -> "tuple[bool, str]":
        """失败收尾: 优先退回仍在且校验通过的一份, 另一份确认后才删。"""
        main_ok = main.is_file() and _matches(main)
        spare_ok = spare.is_file() and _matches(spare)
        pick = main if main_ok else (spare if spare_ok else None)
        if pick is None:
            return False, f"{why}；没有可恢复的副本，请检查回收站"
        keep = spare if pick == main else main
        where = _back(pick)
        if where:
            _drop(keep)
            return False, f"{why}；原路径已被占用，原件暂存于 {where}"
        _drop(keep)
        return False, f"{why}，原件已退回原路径"

    def _owned_check() -> "tuple[bool, str]":
        if owned is None:
            return True, ""
        try:
            r = owned()
        except Exception as e:
            return False, f"页归属复核失败：{str(e).splitlines()[0]}"
        if isinstance(r, (tuple, list)):
            return bool(r[0]), str((r[1] if len(r) > 1 else "") or "")
        return bool(r), ""

    try:
        if not src.is_file():
            # 原路径已经空了: 原件已不在图库, 不再重复回收
            return True, "原件已不在原路径，视为已处理", False
        # ① 原子取件: 从正式路径移出后再校验「实际取得的对象」
        try:
            os.replace(str(src), str(claim))
        except Exception as e:
            return False, (f"原件被占用，本次未回收，文件已保留"
                           f"（{str(e).splitlines()[0]}）"), False
        if not _matches(claim):
            where = _back(claim)
            note = "原件已被替换，本次未回收，新文件已保留"
            if where:
                note += f"；原路径已被占用，文件暂存于 {where}"
            return False, note, True
        # ② 取件后复核页归属 (另一连接可能刚把当前页切回原件)
        ok, why = _owned_check()
        if not ok:
            where = _back(claim)
            note = (why or "页归属已变化，本次未回收") + "，文件已保留"
            if where:
                note += f"；原路径已被占用，原件暂存于 {where}"
            return False, note, True
        # ③ 回收不可逆: 先留一份校验过的安全副本, 供归属/命令异常时退回
        try:
            shutil.copy2(str(claim), str(safety))
        except Exception as e:
            _drop(safety)
            where = _back(claim)
            note = f"原件安全副本创建失败，本次未回收（{str(e).splitlines()[0]}）"
            if where:
                note += f"；文件暂存于 {where}"
            return False, note, False
        if not _matches(safety):
            _drop(safety)
            where = _back(claim)
            note = "原件安全副本校验失败，本次未回收"
            if where:
                note += f"；文件暂存于 {where}"
            return False, note, False
        recycled, bad = _recycle_files([str(claim)])
        if not bad and recycled > 0 and claim.is_file():
            # 助手报成功但暂存文件仍在: 不能当已取走, 保留状态并退回
            bad = [str(claim)]
        if bad or recycled <= 0:
            # 助手可能已取走 claim 又报错: 以手里实际还在、且校验通过的一份为准
            return (*_recover(claim, safety, "原件回收失败"), False)
        # ④ 回收后再次复核页归属: 期间被切回原件时把安全副本退回
        ok, why = _owned_check()
        if not ok:
            return (*_recover(safety, claim,
                              (why or "页归属已变化") + "，已取消回收"), True)
        _drop(safety)
        changed = src.exists()   # 回收后原路径出现的新文件, 留给后续流程
        return True, ("原件已回收，路径出现新文件，已保留" if changed else ""), changed
    except Exception as e:
        if src.is_file() and not claim.exists() and not safety.exists():
            return False, f"原件回收失败：{str(e).splitlines()[0]}；原件未动", False
        return (*_recover(claim, safety,
                          f"原件回收失败：{str(e).splitlines()[0]}"), False)


def _auto_png_cleanup_pending(img_root: Path):
    """续办「PNG 已登记，原件待处理」的遗留原件清理。

    状态保存在 pages.pending_recycle* (与转 JPG 共用), 跨扫描/重启/开关切换有效。
    只处理身份仍一致的原件; 被换成其他图片的原件拒绝清理并保留待处理状态。
    返回 (成功清理数, 失败明细, 本轮需排除出对账的相对路径)。
    """
    from core.image_format import actual_format_info
    from utils.hashutil import md5_of
    errors: "list[dict]" = []
    blocked: "set[str]" = set()
    cleaned = 0
    try:
        with _db() as db:
            rows = db.conn.execute(
                "SELECT artwork_id, page_num, local_path, md5, file_size_bytes, "
                "pending_recycle, pending_recycle_md5, pending_recycle_size, "
                "format_choice FROM pages "
                "WHERE pending_recycle IS NOT NULL AND pending_recycle != ''"
            ).fetchall()
    except Exception:
        return 0, [], []
    for r in rows:
        pending = str(r["pending_recycle"] or "").replace("\\", "/")
        if not pending:
            continue
        # 转 JPG 的旧 PNG 由专用重试入口处理, 这里不抢; 它仍应出现在对账冲突里
        if str(r["format_choice"] or "").lower() == "jpg":
            continue
        blocked.add(pending)
        cur = str(r["local_path"] or "").replace("\\", "/")
        src = img_root / pending
        cur_p = img_root / cur if cur else None

        def _clear_if_ours() -> None:
            """只清仍属于这条待处理记录的状态, 不误清后来任务。"""
            try:
                with _db() as db:
                    db.clear_pending_recycle_if(
                        r["artwork_id"], r["page_num"], pending,
                        str(r["pending_recycle_md5"] or ""),
                        expected_local=cur or None)
            except Exception:
                pass

        if not cur or pending == cur:
            _clear_if_ours()
            continue
        if not src.is_file():
            _clear_if_ours()
            continue
        if cur_p is None or not cur_p.is_file():
            errors.append({"name": pending,
                           "reason": "当前 PNG 缺失，原件待处理状态保留，先恢复当前文件"})
            continue
        info = actual_format_info(cur_p)
        if str(info.get("actual_format") or "").lower() != "png":
            errors.append({"name": pending,
                           "reason": "当前文件已不是 PNG，拒绝清理原件"})
            continue
        try:
            cur_md5 = md5_of(str(cur_p))
        except Exception:
            cur_md5 = None
        exp_cur = str(r["md5"] or "")
        if exp_cur and cur_md5 != exp_cur:
            errors.append({"name": pending,
                           "reason": "当前 PNG 已被替换，拒绝清理原件"})
            continue
        exp_md5 = str(r["pending_recycle_md5"] or "")
        exp_size = r["pending_recycle_size"]
        if not exp_md5:
            _clear_if_ours()
            errors.append({"name": pending,
                           "reason": "原件缺少指纹，已取消自动清理"})
            continue
        # 页归属与这笔待处理状态绑定: 取件前、回收前、回收后都按最新读数复核
        def _owned_now() -> "tuple[bool, str]":
            try:
                with _db() as db:
                    now = db.get_page_conversion(r["artwork_id"], r["page_num"])
            except Exception as e:
                return False, f"页归属复核失败：{str(e).splitlines()[0]}"
            if (not now
                    or str(now.get("local_path") or "").replace("\\", "/") != cur
                    or str(now.get("pending_recycle") or "").replace("\\", "/") != pending
                    or str(now.get("pending_recycle_md5") or "") != exp_md5):
                return False, "页归属已变化，本次未清理原件"
            return True, ""

        ok, why = _owned_now()
        if not ok:
            # 页归属已变化 (另一连接把当前页切走): 页原指向的文件本轮也不参与补登记,
            # 否则其他来源批量补登记会按旧路径把页改回旧图
            blocked.add(cur)
            errors.append({"name": pending, "reason": why})
            continue
        ok, note, changed = _recycle_verified_file(
            src, exp_md5, exp_size, owned=_owned_now)
        if not ok:
            # 回收未完成 (含回收后归属变化): 当前文件本轮保持原样, 同样排除补登记
            blocked.add(cur)
            errors.append({"name": pending,
                           "reason": f"{note}，可在页详情重试回收"})
            continue
        try:
            with _db() as db:
                cleared = db.clear_pending_recycle_if(
                    r["artwork_id"], r["page_num"], pending, exp_md5,
                    expected_local=cur)
        except Exception:
            cleared = 0
        if not cleared:
            errors.append({"name": pending,
                           "reason": "待处理状态已被其他任务更新，未清除"})
            continue
        cleaned += 1
        if note:
            errors.append({"name": pending, "reason": note})
    return cleaned, errors, sorted(blocked)


def _auto_png_convert_new_disk_files(img_root: Path):
    """手动同步前, 按「入库时自动转为 PNG」转换本轮对账新增的静态图。

    安全顺序 (2026-11-26 复验返修):
      ① 源图保持原位, 只生成并校验属于本次任务的临时 PNG;
      ② 发布前复核源身份、目标占用与页归属; 目标被别的操作占用时绝不覆盖/删除;
      ③ PNG 当前路径与转换来源记录提交成功, 且清理前源身份仍一致, 才删原图;
      ④ 任一步失败只撤「能证明是本次产生且未登记」的文件, 原图与旧登记保全。

    返回 (转换成功数, 失败数, 失败明细, 本轮禁止登记/转换的源文件相对路径)。
    """
    from collections import Counter
    from utils.config import ingest_auto_png
    errors: "list[dict]" = []
    blocked: "set[str]" = set()
    # 先续办上一轮「PNG 已登记、原件待处理」; 开关关闭也要清理
    _cleaned, _cleanup_errors, _cleanup_blocked = _auto_png_cleanup_pending(img_root)
    errors.extend(_cleanup_errors)
    blocked.update(_cleanup_blocked)
    if not ingest_auto_png():
        return 0, 0, errors, sorted(blocked)
    from core.image_format import (
        PublishRejected, _publish_new_file, apply_ingest_format,
    )
    from utils.hashutil import md5_of

    def _identity(p: Path):
        try:
            st = p.stat()
            return (int(st.st_size), int(st.st_mtime_ns), md5_of(str(p)))
        except Exception:
            return None

    def _drop(p: Path) -> None:
        try:
            p.unlink(missing_ok=True)
        except OSError:
            pass

    try:
        with _db() as db:
            rep = db.reconcile_output(img_root, verify_corrupt=False, write=False)
    except Exception as e:
        return 0, 0, [{"name": "", "reason": f"对账扫描失败: {e}"}], []
    if (not getattr(rep, "root_available", True)
            or getattr(rep, "scan_incomplete", False)):
        return 0, 0, [], []
    items = [
        x for x in (getattr(rep, "normalize_pending", None) or [])
        if x.get("kind") == "normalize_png"
        and not x.get("conflict") and not x.get("current")
        and not x.get("registered")
        and x.get("readable", True)
        and str(x.get("format") or "").lower() in ("jpeg", "webp", "bmp", "tiff")
    ]
    # 冲突判断必须覆盖完整对账结果 (含原生 PNG 等不参与转换的候选):
    # 同页多份未登记文件在确认前一律保留原格式。
    conflict_keys = set()
    for x in (getattr(rep, "conflicts", None) or []):
        if x.get("artwork_id") is not None and x.get("page") is not None:
            conflict_keys.add((str(x["artwork_id"]), int(x["page"])))
    try:
        with _db() as db:
            registered = {str(r[0]).replace("\\", "/") for r in db.conn.execute(
                "SELECT local_path FROM pages WHERE local_path IS NOT NULL "
                "AND local_path != ''")}
            existing_keys = {(str(r[0]), int(r[1])) for r in db.conn.execute(
                "SELECT artwork_id, page_num FROM pages WHERE trashed_at IS NULL")}
    except Exception:
        registered, existing_keys = set(), set()
    disk_key_counts: Counter = Counter()
    key_to_rels: "dict[tuple, list[str]]" = {}
    img_exts = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".tif", ".tiff"}
    try:
        for fp in img_root.rglob("*"):
            if not fp.is_file() or fp.suffix.lower() not in img_exts:
                continue
            rel0 = fp.relative_to(img_root).as_posix()
            if rel0 in registered:
                continue
            nk = pixiv_natural_key(fp.name)
            if not nk or (str(nk[0]), int(nk[1])) in existing_keys:
                continue
            _k = (str(nk[0]), int(nk[1]))
            disk_key_counts[_k] += 1
            key_to_rels.setdefault(_k, []).append(rel0)
    except OSError:
        pass

    converted = failed = 0
    for item in items:
        rel = str(item.get("path") or "").replace("\\", "/")
        p = img_root / rel
        if not rel or not p.is_file():
            continue
        key = ((str(item["artwork_id"]), int(item["page"]))
               if item.get("artwork_id") and item.get("page") is not None else None)
        if key and (key in conflict_keys or disk_key_counts.get(key, 0) > 1):
            # 同页双方 (JPG/原生 PNG 等) 整轮都不能进入登记, 避免只挡一半
            _rels = key_to_rels.get(key) or [rel]
            blocked.update(_rels)
            errors.append({"name": p.name, "key": key,
                           "reason": "同页存在多个未登记文件，保留原格式待确认"})
            continue
        try:
            st = p.stat()
            if (int(st.st_size) != int(item.get("size") or -1)
                    or str(st.st_mtime_ns) != str(item.get("mtime_ns") or "")):
                blocked.add(rel)
                errors.append({"name": p.name, "reason": "扫描后文件已变化，本次跳过"})
                continue
        except OSError:
            continue
        target = p.with_suffix(".png")
        if target.exists():
            blocked.add(rel)
            errors.append({"name": p.name,
                           "reason": "目标 PNG 已存在，保留原文件待处理"})
            continue
        src_md5 = item.get("md5") or md5_of(str(p))
        identity = _identity(p)
        if identity is None or identity[2] != src_md5:
            blocked.add(rel)
            errors.append({"name": p.name, "reason": "源文件身份无法确认，本次跳过"})
            continue
        # 候选归属复核: 期间已被登记/已有页/指纹命中旧记录 → 走原安全规则
        try:
            with _db() as db:
                if db.find_page_by_local_path(rel):
                    continue
                if key and db.get_page_conversion(key[0], key[1]):
                    continue
                if src_md5 and db.find_page_by_md5(src_md5):
                    # 已登记文件被移动/改名: 让对账按指纹重指, 不重编码
                    continue
        except Exception as e:
            blocked.add(rel)
            failed += 1
            errors.append({"name": p.name, "reason": f"复核登记失败: {e}"})
            continue

        candidate = target.parent / f".vixiq-auto-{uuid.uuid4().hex}.tmp"
        def _verify_source():
            if _identity(p) != identity:
                raise PublishRejected(
                    "source_changed", "源文件在转换期间已变化，本次未发布")
        conv = apply_ingest_format(
            str(p), out_path=str(candidate), enabled=True, delete_source=False,
            overwrite=True, before_publish=_verify_source)
        if not conv.get("ok") or not conv.get("converted"):
            _drop(candidate)
            failed += 1
            reason = (conv.get("note") or "").strip()
            errors.append({"name": p.name, "reason": reason or "PNG 转换失败"})
            if conv.get("reason") in ("unreadable", "source_changed", "exists",
                                      "copy_failed", "registration_changed"):
                blocked.add(rel)
            continue
        # 编码完成后再核对一次源身份; 期间被替换则不发布、不登记
        if _identity(p) != identity:
            _drop(candidate)
            blocked.add(rel)
            failed += 1
            errors.append({"name": p.name,
                           "reason": "源文件在转换期间已变化，本次未发布"})
            continue
        # 产物指纹/大小必须在发布前从临时候选取; 发布后再核对同一产物
        try:
            cand_md5 = md5_of(str(candidate))
            cand_size = candidate.stat().st_size
        except Exception as e:
            _drop(candidate)
            blocked.add(rel)
            failed += 1
            errors.append({"name": p.name, "reason": f"临时 PNG 校验失败: {e}"})
            continue
        if target.exists():
            _drop(candidate)
            blocked.add(rel)
            failed += 1
            errors.append({"name": p.name,
                           "reason": "目标 PNG 已存在，保留原文件待处理"})
            continue
        try:
            _publish_new_file(candidate, target)
        except FileExistsError:
            _drop(candidate)
            blocked.add(rel)
            failed += 1
            errors.append({"name": p.name,
                           "reason": "目标 PNG 已存在，保留原文件待处理"})
            continue
        except Exception as e:
            _drop(candidate)
            blocked.add(rel)
            failed += 1
            errors.append({"name": p.name, "reason": f"发布 PNG 失败: {e}"})
            continue
        try:
            now_md5 = md5_of(str(target))
            now_size = target.stat().st_size
        except Exception as e:
            blocked.add(rel)
            failed += 1
            errors.append({"name": p.name, "reason": f"发布后 PNG 校验失败: {e}"})
            continue
        if now_md5 != cand_md5 or now_size != cand_size:
            # 发布后目标被另一操作替换: 本轮连后来目标一起排除登记, 保留现场
            blocked.add(rel)
            blocked.add(target.relative_to(img_root).as_posix())
            failed += 1
            errors.append({"name": p.name,
                           "reason": "目标 PNG 在发布后被替换，本次未登记，原文件保留"})
            continue
        rel_png = target.relative_to(img_root).as_posix()
        reg_id = reg_page = None
        try:
            with _db() as db:
                if key:
                    # 事务内条件写入: 该页若已被另一连接登记, 本页保留先到者
                    db.store_page_result(
                        key[0], key[1], rel_png, cand_md5, cand_size,
                        conversion=conv, replace_conversion=True,
                        expect_unregistered=True)
                    reg_id, reg_page = str(key[0]), int(key[1])
                    try:
                        db._adopt_author_from_rel(key[0], rel_png)
                    except Exception:
                        pass
                else:
                    ext_id = db.register_foreign_file(
                        rel_png, conversion=conv, md5=cand_md5,
                        file_size=cand_size, expect_new=True)
                    if not ext_id:
                        raise RuntimeError("同页已被其他登记占用")
                    reg_id, reg_page = ext_id, 0
        except Exception as e:
            # 写库失败/被抢先登记: 只撤能确认属于本次的 PNG; 源图从未移动
            _remove_if_identity(target, cand_md5, cand_size)
            blocked.add(rel)
            failed += 1
            errors.append({"name": p.name, "reason": f"登记失败，已保留原文件: {e}"})
            continue
        # 登记已提交; 清理前复核页归属、在位产物与源身份
        try:
            with _db() as db:
                rec = db.get_page_conversion(reg_id, reg_page)
        except Exception:
            rec = None
        cur_rel = str((rec or {}).get("local_path") or "").replace("\\", "/")
        if cur_rel != rel_png:
            _remove_if_identity(target, cand_md5, cand_size)
            blocked.add(rel)
            failed += 1
            errors.append({"name": p.name,
                           "reason": "登记路径已被其他操作改变，本次未清理原文件"})
            continue
        try:
            still_md5 = md5_of(str(target))
            still_size = target.stat().st_size
        except Exception:
            still_md5, still_size = None, None
        if still_md5 != cand_md5 or still_size != cand_size:
            blocked.add(rel)
            failed += 1
            errors.append({"name": p.name,
                           "reason": "PNG 已登记但产物已被替换，原文件保留待确认"})
            continue
        if _identity(p) != identity:
            blocked.add(rel)
            errors.append({"name": p.name,
                           "reason": "PNG 已登记，但原文件已变化，未删除"})
            converted += 1
            continue
        try:
            p.unlink()
        except Exception as e:
            # 记录「已登记 PNG，原件待处理」, 跨扫描/重启/开关切换续办
            try:
                with _db() as db:
                    db.set_pending_recycle(
                        reg_id, reg_page, rel, src_md5, identity[0])
            except Exception:
                pass
            blocked.add(rel)
            errors.append({"name": p.name,
                           "reason": f"PNG 已登记，原件待回收（可在页详情重试）: {e}"})
            converted += 1
            continue
        converted += 1
    return converted, failed, errors, sorted(blocked)


def _ingest_image_file(src_copy: Path, dest_root: Path, img_root: Path) -> dict:
    """把应用临时副本按入库设置落盘, 并处理重复导入/同页已有文件。

    2026-11-21 4B-1: 上传与路径导入共用; 2026-11-26 起按「入库时自动转为 PNG」
    设置决定是否转换 (关闭时保留原扩展名与原始字节)。src_copy 必须是**应用临时目录里的副本**
    (外部源文件保持原位); 调用方负责事后清理整个临时目录。
    返回 {kind: imported|reused|pending|failed, name, target, restored, converted,
          note, source_md5, source_format, source_file_size, current_format, converted_at}
    - reused: 原始指纹/像素确认一致, 且库内当前文件可用, 不落第二份;
    - pending: 同页/同名已有文件但无法确认一致或现图不可用, 保留现有登记与文件;
    - imported: 落盘成功; restored=True 表示库内登记缺失但磁盘已有相同文件, 只补登记;
    - failed: 入库移动失败 (临时文件仍可用于排查)。
    """
    import shutil as _sh
    from core.image_format import (
        actual_format_info, apply_ingest_format, extension_for_format,
        is_readable, same_pixels,
    )
    from utils.config import ingest_auto_png
    from utils.hashutil import md5_of

    src_copy = Path(src_copy)
    dest_root = Path(dest_root)
    try:
        src_md5 = md5_of(str(src_copy))
    except Exception:
        src_md5 = None

    # 反搜收件箱不是正式入库: 只搬运原文件, 不要求可解码、不转 PNG;
    # 后续反搜/手动入库时再按入库规则校验。
    try:
        _root = Path(img_root).resolve()
        _dest = dest_root.resolve()
        _in_library = (_dest == _root or _root in _dest.parents)
    except Exception:
        _in_library = True
    if not _in_library:
        target = dest_root / src_copy.name
        if target.exists():
            stem, suf = target.stem, target.suffix
            i = 2
            while (dest_root / f"{stem} ({i}){suf}").exists():
                i += 1
            target = dest_root / f"{stem} ({i}){suf}"
        try:
            dest_root.mkdir(parents=True, exist_ok=True)
            _sh.move(str(src_copy), str(target))
        except Exception as e:
            return {"kind": "failed", "name": src_copy.name, "target": None,
                    "restored": False, "ok": False, "converted": False,
                    "record_conversion": False,
                    "note": f"收件箱移动失败：{str(e).splitlines()[0]}",
                    "source_md5": src_md5, "source_format": None,
                    "source_file_size": None,
                    "current_format": src_copy.suffix.lstrip(".").lower(),
                    "converted_at": None}
        return {"kind": "imported", "name": target.name, "target": str(target),
                "restored": False, "ok": True, "converted": False,
                "record_conversion": False,
                "note": "反搜收件箱只搬运，不转换", "source_md5": src_md5,
                "source_format": None, "source_file_size": None,
                "current_format": src_copy.suffix.lstrip(".").lower(),
                "converted_at": None}

    # 入库格式: 全局设置决定是否转 PNG; 该页此前明确选过 JPG 时尊重用户选择。
    enabled = ingest_auto_png()
    nkey_src = pixiv_natural_key(src_copy.name)
    if enabled and nkey_src:
        try:
            with _db() as db:
                rec = db.get_page_conversion(nkey_src[0], nkey_src[1])
        except Exception:
            rec = None
        if rec and str(rec.get("format_choice") or "").lower() == "jpg":
            enabled = False

    # 以实际解码格式决定落点扩展名 (扩展名可能是错的, 如 JPEG 字节命名成 .png)
    _info = actual_format_info(src_copy)
    _fmt = str(_info.get("actual_format") or "").lower()
    _actual_ext = extension_for_format(_fmt, src_copy.suffix.lower())
    _convertible = (_fmt in ("jpeg", "webp", "bmp", "tiff")
                    and not _info.get("animated"))
    out_ext = ".png" if (enabled and (_convertible or _fmt == "png")) else _actual_ext
    out_path = src_copy.with_name(src_copy.stem + out_ext)
    conv = apply_ingest_format(src_copy, out_path=out_path, enabled=enabled,
                               delete_source=True)
    ok = bool(conv.get("ok"))
    final_tmp = Path(conv.get("current_path") or src_copy)
    target_name = final_tmp.name if ok else src_copy.name
    result = {
        "kind": "imported", "name": target_name, "target": None, "restored": False,
        "ok": ok, "converted": bool(conv.get("converted")),
        "record_conversion": bool(conv.get("record")),
        "note": conv.get("note") or "", "source_md5": src_md5,
        "source_format": conv.get("source_format"),
        "source_file_size": conv.get("source_file_size"),
        "current_format": conv.get("current_format"),
        "converted_at": conv.get("converted_at"),
    }
    # 单帧图片才做像素核对; 动图/多帧只认指纹, 其余列待确认
    single_frame = (not conv.get("animated")
                    and conv.get("current_format") != "gif"
                    and "动图" not in (conv.get("note") or "")
                    and "多帧" not in (conv.get("note") or ""))

    if not ok:
        if conv.get("reason") == "unreadable":
            # 源图无法解码: 任何模式都不入库, 源文件留在原处
            result.update(kind="failed", record_conversion=False,
                          note=conv.get("note") or "源图片无法打开")
            return result
        # 可解码但 PNG 编码失败: 按实际格式回退入库 (扩展名跟随真实格式)
        fallback = src_copy.with_name(src_copy.stem + _actual_ext)
        try:
            if fallback.resolve() != src_copy.resolve():
                _sh.copy2(str(src_copy), str(fallback))
            final_tmp = fallback
            target_name = fallback.name
            result["name"] = target_name
        except Exception as e:
            result.update(kind="failed", record_conversion=False,
                          note=f"原格式保留失败：{str(e).splitlines()[0]}")
            return result

    def _drop_tmp():
        try:
            final_tmp.unlink(missing_ok=True)
        except Exception:
            pass

    nkey = pixiv_natural_key(target_name) or pixiv_natural_key(src_copy.name)

    # ① 原始指纹命中同一页: 还要核对库内当前文件确实可用
    if src_md5:
        with _db() as db:
            hit = db.find_page_by_source_md5(src_md5)
        if hit and (not nkey
                    or (str(hit["artwork_id"]), int(hit["page_num"])) == nkey):
            cur = None
            if hit.get("local_path"):
                cand = img_root / str(hit["local_path"])
                if cand.is_file() and is_readable(cand):
                    cur = cand
            if cur is not None:
                if single_frame and same_pixels(final_tmp, cur):
                    _drop_tmp()
                    result.update(kind="reused",
                                  note="已有同一来源的入库记录，复用已有登记")
                else:
                    _drop_tmp()
                    result.update(kind="pending",
                                  note="同页已有文件，但内容无法确认一致；保留现有登记")
                return result
            # 现图缺失/打不开 → 继续走同页校验与补回流程, 不能直接 reused

    target = dest_root / target_name
    if nkey:
        # ② 同一作品页已有登记: 现图可用才复用; 缺失则补回, 不可用则列待确认
        with _db() as db:
            page = db.get_page_info(nkey[0], nkey[1])
        existing_rel = getattr(page, "local_path", None) if page else None
        existing = (img_root / str(existing_rel)) if existing_rel else None
        if existing is not None and existing.is_file():
            if not is_readable(existing):
                _drop_tmp()
                result.update(kind="pending",
                              note="同页现有文件无法打开；保留现有登记")
                return result
            if single_frame and same_pixels(final_tmp, existing):
                _drop_tmp()
                result.update(kind="reused", note="同页已有相同图片，复用已有登记")
            else:
                _drop_tmp()
                result.update(kind="pending",
                              note="同页已有文件，但内容无法确认一致；保留现有登记")
            return result
        # ③ 登记缺失或现图不存在: 目标已有相同文件时只补登记 (不落第二份)
        if target.exists():
            if is_readable(target) and single_frame and same_pixels(final_tmp, target):
                _drop_tmp()
                result.update(kind="imported", name=target.name,
                              target=str(target), restored=True,
                              note="目标已有相同文件，已补回登记")
            else:
                _drop_tmp()
                result.update(kind="pending",
                              note="目标已有同名文件，内容无法确认一致；保留现有文件")
            return result
    elif target.exists():
        # 无作品页身份的图片: 同名自动换序 (与原有导入语义一致)
        stem, suf = target.stem, target.suffix
        i = 2
        while (dest_root / f"{stem} ({i}){suf}").exists():
            i += 1
        target = dest_root / f"{stem} ({i}){suf}"

    # ④ 真正入库: 移动临时结果 (临时目录由调用方统一清理)
    try:
        dest_root.mkdir(parents=True, exist_ok=True)
        _sh.move(str(final_tmp), str(target))
    except Exception as e:
        result.update(kind="failed",
                      note=f"入库失败：{str(e).splitlines()[0]}")
        return result
    result.update(kind="imported", name=target.name, target=str(target))
    return result


def _new_ingest_tmpdir() -> Path:
    """本次导入专用的应用临时目录 (位于项目 temp_root 内, 用完整体清理)。"""
    import tempfile as _tf
    root = paths.temp_root()
    root.mkdir(parents=True, exist_ok=True)
    return Path(_tf.mkdtemp(prefix="vixiq-ingest-", dir=str(root)))


def _cleanup_ingest_tmpdir(tmpdir: Path) -> None:
    """只清理本次导入自己创建的临时目录 (确认在 temp_root 下)。"""
    import shutil as _sh
    try:
        t = Path(tmpdir).resolve()
        root = paths.temp_root().resolve()
        if t == root or root not in t.parents:
            return
        _sh.rmtree(str(t), ignore_errors=True)
    except Exception:
        pass


# ---------------- 📁 从本地文件夹/选中图片导入 (外部源文件保持原位) ----------------
_IMPORT_IMG_EXT = {".jpg", ".jpeg", ".png", ".webp", ".gif"}


def _import_snapshot(plan) -> "list[tuple[str, int, int]]":
    """预览清单的文件身份快照: 路径 + 大小 + mtime(ns), 执行前据此核对没有变化。"""
    out = []
    for fp, _dest, _kind in plan:
        try:
            st = os.stat(str(fp))
            out.append((str(fp), int(st.st_size), int(st.st_mtime_ns)))
        except OSError:
            out.append((str(fp), -1, -1))
    return out


def _import_check_snapshot(snapshot) -> "list[dict]":
    """核对预览清单: 返回已消失/已变化的文件 (空 = 清单仍与确认页一致)。"""
    changed = []
    for p, size, mtime in snapshot or []:
        try:
            st = os.stat(p)
        except OSError:
            changed.append({"name": Path(p).name, "reason": "文件已消失"})
            continue
        if int(st.st_size) != int(size) or int(st.st_mtime_ns) != int(mtime):
            changed.append({"name": Path(p).name, "reason": "文件已变化"})
    return changed


def _import_replan(plan, make_custom: bool, img_root: Path, input_root: Path):
    """按用户确认的「无 ID 图片处理方式」重新落目标 (预览默认按转反搜估算)。"""
    out = []
    for fp, _dest, kind in plan:
        if kind == "pixiv":
            out.append((fp, img_root, "pixiv"))
        elif make_custom:
            out.append((fp, img_root / _CUSTOM_SRC_DIR, "custom"))
        else:
            out.append((fp, input_root, "reverse"))
    return out


def _import_source_key(data: dict) -> str:
    """同一批导入的身份 (无预览令牌时): 来源路径集合的哈希, 用于识别同批重试。"""
    raw = str(data.get("path") or "").strip().strip('"')
    raw_list = data.get("paths")
    if isinstance(raw_list, list) and raw_list:
        items = []
        for x in raw_list:
            s = str(x or "").strip().strip('"')
            try:
                items.append(str(Path(s).resolve()))
            except Exception:
                items.append(s)
        return "files:" + hashlib.sha1(
            "\n".join(sorted(items)).encode("utf-8")).hexdigest()
    try:
        p = str(Path(raw).resolve()) if raw else ""
    except Exception:
        p = raw
    return "dir:" + hashlib.sha1(p.encode("utf-8")).hexdigest()


def _import_build_plan(data: dict):
    """校验导入来源并生成导入计划 (dry-run 与正式执行共用)。

    plan = [(源文件绝对路径, 目标根目录, "pixiv"|"custom"|"reverse")]
    返回 (plan, src_label, err)；err = (说明, HTTP 状态) 或 None。
    """
    raw = str(data.get("path") or "").strip().strip('"')
    raw_list = data.get("paths")
    make_custom = bool(data.get("make_custom_artworks"))
    if not raw and not (isinstance(raw_list, list) and raw_list):
        return None, "", ("缺少 path（文件夹）或 paths（多张图片）", 400)

    img_root = Path(paths.user_data(_config["paths"]["img_subdir"])).resolve()
    input_root = Path(paths.user_data(
        _config["paths"].get("input_subdir", "input"))).resolve()
    guarded = ((img_root, "图库图片目录"), (input_root, "反搜收件箱"))

    files: "list[Path]" = []          # 待导入的源图片 (绝对路径)
    src_label = ""                    # 预览里回显的"来源"
    if isinstance(raw_list, list) and raw_list:
        # 多选图片: 每个都要单独校验 (文件必须存在, 且不在图库/收件箱内部)
        picked = []
        for x in raw_list[:2000]:
            fp = Path(str(x or "").strip().strip('"'))
            if not fp.is_file():
                return None, "", (f"文件不存在：{fp}", 400)
            res = fp.resolve()
            if res.suffix.lower() not in _IMPORT_IMG_EXT:
                continue          # 与文件夹模式一致: 非图片静默跳过
            for g, label in guarded:
                if res.is_relative_to(g):
                    return None, "", (f"不能从{label}内部导入", 400)
            picked.append(res)
        files = picked
        src_label = f"选中的 {len(files)} 张图片"
    else:
        src = Path(raw)
        if not src.is_dir():
            return None, "", (f"不是有效文件夹：{raw}", 400)
        src_res = src.resolve()
        # 安全闸: 既不能选图库自身/其内部(会自我搬运), 也不能选它的上级(会把整棵树搬走)
        for g, label in guarded:
            if (src_res == g or src_res.is_relative_to(g)
                    or g.is_relative_to(src_res)):
                return None, "", (f"不能选择{label}本身、其内部或其上级目录", 400)
        if src_res.parent == src_res:
            return None, "", ("不能直接选择整个磁盘根目录", 400)
        src_label = str(src_res)
        MAX_SCAN = 50000
        seen = 0
        for root_dir, _dirs, names in os.walk(src_res):
            for nm in names:
                seen += 1
                if seen > MAX_SCAN:
                    return None, "", (
                        "该目录文件过多（>5 万），请选择更具体的文件夹", 400)
                fp = Path(root_dir) / nm
                if fp.suffix.lower() in _IMPORT_IMG_EXT:
                    files.append(fp)

    # 三种去向 ("导入前先判定"):
    #   pixiv  → 标准 P 站作品, 直接入库 img/ (对账登记 + 后台补元数据);
    #   custom → 不是标准 P 站作品, 且用户选了「建自定义作品」→ 入 img/#其他来源#/ 建 ext_ 壳;
    #   reverse→ 不是标准 P 站作品, 用户选「转反搜」(默认) → 入 input/ 收件箱。
    plan = []
    for fp in files:
        if pixiv_natural_key(fp.name):
            plan.append((fp, img_root, "pixiv"))
        elif make_custom:
            plan.append((fp, img_root / _CUSTOM_SRC_DIR, "custom"))
        else:
            plan.append((fp, input_root, "reverse"))
    return plan, src_label, None


def _import_execute_plan(plan, img_root: Path, src_label: str,
                         progress_cb=None, expected=None) -> dict:
    """执行导入计划; 每张得出结果后回调 ``progress_cb(done, total)``。

    成功、复用、待确认、复制/入库失败、转换失败、源文件变化都算「已处理」——
    分母固定为本次确认的计划张数, 计数不会因结果类型变化。单张意外异常只记失败,
    不中断整批。``expected`` 是预览清单快照 [(路径, 大小, mtime_ns)]: 逐张复制前
    与复制后都会核对身份, 源文件被替换/消失时该项不导入、留在原处, 记入
    ``source_changed``, 其他图片继续。
    返回字段与 /api/library/import-from-path 原同步响应一致。
    """
    import shutil as _sh
    imported, redirected, skipped, failed = [], [], [], []
    reused, pending, convert_failed = [], [], []
    source_changed: "list[dict]" = []
    ingest_records: "list[dict]" = []
    custom_files: "list[Path]" = []      # 待登记的「自定义作品」文件 (入库成功才登记)
    total = len(plan)
    done = 0
    expect = {}
    for _p, _size, _mtime in (expected or []):
        expect[str(_p)] = (int(_size), int(_mtime))

    def _src_state(fp) -> "tuple[int, int] | None":
        try:
            st = os.stat(str(fp))
            return int(st.st_size), int(st.st_mtime_ns)
        except OSError:
            return None

    tmpdir = _new_ingest_tmpdir()
    try:
        for fp, dest_root, kind in plan:
            try:
                want = expect.get(str(fp))
                state = _src_state(fp)
                if want is not None and state != want:
                    # 等待处理期间被替换/删除: 不导入, 留在原处, 仍计入已处理
                    source_changed.append({
                        "name": fp.name,
                        "reason": "源文件已消失" if state is None else "源文件已变化",
                    })
                    continue
                # 外部源文件只读: 先复制到应用临时副本, 转换失败也不动原文件
                tmp_src = tmpdir / fp.name
                if tmp_src.exists():
                    stem, suf = tmp_src.stem, tmp_src.suffix
                    i = 2
                    while (tmpdir / f"{stem} ({i}){suf}").exists():
                        i += 1
                    tmp_src = tmpdir / f"{stem} ({i}){suf}"
                copied = False
                try:
                    _sh.copy2(str(fp), str(tmp_src))
                    copied = True
                except Exception:
                    failed.append(fp.name)
                if copied and want is not None and _src_state(fp) != want:
                    # 复制期间源文件被替换: 丢弃本次副本, 不登记变化后的内容
                    try:
                        tmp_src.unlink(missing_ok=True)
                    except Exception:
                        pass
                    copied = False
                    source_changed.append({"name": fp.name, "reason": "源文件已变化"})
                if copied:
                    r = _ingest_image_file(tmp_src, dest_root, img_root)
                    ingest_records.append(r)
                    if r["kind"] == "imported":
                        if kind == "pixiv":
                            imported.append(r["name"])
                        elif kind == "custom":
                            custom_files.append(Path(r["target"]))
                        else:
                            redirected.append(r["name"])
                    elif r["kind"] == "reused":
                        reused.append(fp.name)
                    elif r["kind"] == "pending":
                        pending.append({"name": fp.name, "reason": r["note"]})
                        skipped.append(fp.name)      # 保留现有登记, 源文件留在原处
                    else:
                        failed.append(fp.name)
                    if not r["ok"] and r.get("record_conversion"):
                        convert_failed.append({"name": fp.name, "reason": r["note"]})
            except Exception:
                failed.append(fp.name)
            finally:
                done += 1
                if progress_cb:
                    try:
                        progress_cb(done, total)
                    except Exception:
                        pass
    finally:
        _cleanup_ingest_tmpdir(tmpdir)

    # 「建自定义作品」: 把复制进 #其他来源#/ 的文件登记成 ext_ 壳作品 (标题=文件名)
    custom_created = []
    if custom_files:
        with _db() as db:
            for t in custom_files:
                rel = str(t.relative_to(img_root)).replace("\\", "/")
                try:
                    if db.register_foreign_file(rel):
                        custom_created.append(rel)
                except Exception:
                    pass

    # 落盘即对账 + 作者归位 + 后台补全 (与上传导入同一套收尾)
    rep = _cached_reconcile(force=True)
    _record_ingested_conversions(img_root, ingest_records)
    with _db() as db:
        _adopt_authors_from_folders(db, img_root)
        db.cleanup_orphans()
    if _organize_loose_images(img_root):
        rep = _cached_reconcile(force=True)
    if rep.new_pages_linked > 0:
        _kick_metadata_fill()
    n = len(imported) + len(redirected) + len(custom_created)
    if n or skipped or failed or custom_created or reused or convert_failed \
            or source_changed:
        audit_log.record("add", "导入图片(源文件原位)",
                         f"从 {src_label} 入库 {len(imported)} 张，"
                         f"转反搜收件箱 {len(redirected)} 张"
                         + (f"，建自定义作品 {len(custom_created)} 个" if custom_created else "")
                         + (f"，重复复用 {len(reused)} 张" if reused else "")
                         + (f"，待确认 {len(pending)} 张" if pending else "")
                         + (f"，转换失败保留原格式 {len(convert_failed)} 张" if convert_failed else "")
                         + (f"，源文件变化跳过 {len(source_changed)} 张" if source_changed else "")
                         + (f"，跳过 {len(skipped)} 张" if skipped else "")
                         + (f"，复制失败 {len(failed)} 张" if failed else "")
                         + "（外部源文件保持原位）",
                         n)
    return {"imported": imported, "redirected": redirected,
            "custom_created": custom_created, "skipped": skipped,
            "reused": reused, "pending": pending,
            "convert_failed": convert_failed, "failed": failed,
            "source_changed": source_changed,
            "new_pages": rep.new_pages_linked,
            "conflicts": getattr(rep, "conflicts", []) or []}


# 预览令牌: 确认时必须带回, 且绑定当前对话框提交的质量、源路径与文件身份。
_JPG_PREVIEWS: "dict[str, dict]" = {}
_JPG_PREVIEWS_LOCK = threading.Lock()
_JPG_PREVIEW_TTL = 600


def _image_actual_info(src: Path) -> dict:
    """只读实际解码格式与帧数, 不信任扩展名。"""
    from PIL import Image
    try:
        with Image.open(src) as im:
            fmt = str(im.format or "").upper()
            frames = int(getattr(im, "n_frames", 1) or 1)
            animated = bool(getattr(im, "is_animated", False)) or frames > 1
        return {"actual_format": fmt.lower() if fmt else None,
                "frames": frames, "animated": animated,
                "static_png": bool(fmt == "PNG" and not animated),
                "readable": True}
    except Exception as e:
        return {"actual_format": None, "frames": 0, "animated": False,
                "static_png": False, "readable": False,
                "image_error": str(e).splitlines()[0]}


def _encode_jpg(src: Path, quality: int, out: Path) -> dict:
    """把静态单帧 PNG 重新编码为 JPG (透明区域填白), 并校验输出可打开、尺寸一致。"""
    from PIL import Image
    with Image.open(src) as im:
        im.load()
        fmt = str(im.format or "").upper()
        frames = int(getattr(im, "n_frames", 1) or 1)
        animated = bool(getattr(im, "is_animated", False)) or frames > 1
        if fmt != "PNG" or animated:
            raise ValueError(
                f"仅支持静态单帧 PNG（实际格式 {fmt or '未知'}，{frames} 帧）")
        has_alpha = (im.mode in ("RGBA", "LA")
                     or (im.mode == "P" and "transparency" in im.info))
        if has_alpha:
            rgba = im.convert("RGBA")
            rgb = Image.new("RGB", rgba.size, (255, 255, 255))
            rgb.paste(rgba, mask=rgba.getchannel("A"))
        else:
            rgb = im.convert("RGB")
        w, h = rgb.size
        out.parent.mkdir(parents=True, exist_ok=True)
        rgb.save(str(out), "JPEG", quality=int(quality), optimize=True)
    with Image.open(out) as chk:
        chk.load()
        if chk.size != (w, h):
            raise ValueError("输出尺寸与原图不一致")
    return {"width": w, "height": h, "has_alpha": bool(has_alpha),
            "background": "white" if has_alpha else "",
            "actual_format": "png", "frames": 1, "animated": False}


def _jpg_source_identity(src: Path) -> dict:
    """源文件身份: 内容指纹 + 大小 + 纳秒时间戳 (确认时逐项比对)。"""
    from utils.hashutil import md5_of
    st = src.stat()
    return {"source_md5": md5_of(str(src)), "source_size": st.st_size,
            "source_mtime_ns": str(st.st_mtime_ns)}


def _jpg_preview_issue(rec: dict, src: Path, target_rel: str, quality: int,
                       info: dict, ident: dict) -> str:
    """登记一次性预览令牌; 确认成功后即失效。"""
    import uuid
    token = uuid.uuid4().hex
    data = {
        "aid": str(rec.get("artwork_id")),
        "page": int(rec.get("page_num") or 0),
        "quality": int(quality),
        "rel": str(rec.get("local_path") or "").replace("\\", "/"),
        "target_rel": str(target_rel or "").replace("\\", "/"),
        "registered_md5": rec.get("md5"),
        "registered_size": rec.get("file_size_bytes"),
        "format_choice": str(rec.get("format_choice") or "").lower(),
        "created_at": time.time(),
        "source_md5": ident["source_md5"],
        "source_size": ident["source_size"],
        "source_mtime_ns": ident["source_mtime_ns"],
        "actual_format": info.get("actual_format"),
        "frames": info.get("frames"),
    }
    with _JPG_PREVIEWS_LOCK:
        cutoff = time.time() - _JPG_PREVIEW_TTL
        for k in [k for k, v in _JPG_PREVIEWS.items()
                  if float(v.get("created_at") or 0) < cutoff]:
            _JPG_PREVIEWS.pop(k, None)
        _JPG_PREVIEWS[token] = data
    return token


def _jpg_preview_take(token: str) -> "dict | None":
    """取走一次性预览令牌; 不存在/过期返回 None。"""
    key = str(token or "")
    if not key:
        return None
    with _JPG_PREVIEWS_LOCK:
        data = _JPG_PREVIEWS.pop(key, None)
    if not data:
        return None
    if time.time() - float(data.get("created_at") or 0) > _JPG_PREVIEW_TTL:
        return None
    return data


_NORMALIZE_PREVIEWS: "dict[str, dict]" = {}
_NORMALIZE_PREVIEWS_LOCK = threading.Lock()
_NORMALIZE_PREVIEW_TTL = 600


def _normalize_preview_issue(item: dict, ident: dict, png_size: int,
                             page: "dict | None" = None) -> str:
    """4B-3: 登记一次性「待转 PNG」预览令牌, 绑定源文件身份与页归属/登记。

    确认时逐项比对: 源路径/内容指纹 + 页归属 + 页当前文件指纹 + 格式选择。
    4B-3 返修 ②: 预览后原路径改登记到别页或页换图/改格式选择, 旧令牌必须作废。"""
    import uuid
    token = uuid.uuid4().hex
    page = page or {}
    data = {
        "path": str(item.get("path") or "").replace("\\", "/"),
        "target_rel": str(item.get("target_rel") or "").replace("\\", "/"),
        "artwork_id": (None if item.get("artwork_id") in (None, "")
                       else str(item.get("artwork_id"))),
        "page": (None if item.get("page") is None else int(item.get("page") or 0)),
        "foreign": bool(item.get("foreign")),
        "registered": str(item.get("registered") or "").replace("\\", "/"),
        "registered_exists": bool(item.get("registered_exists")),
        "registered_md5": str(page.get("md5") or ""),
        "registered_size": str(page.get("file_size_bytes") or ""),
        "format_choice": str(page.get("format_choice") or "").lower(),
        "format": str(item.get("format") or ""),
        "created_at": time.time(),
        "png_size": int(png_size or 0),
        "source_md5": ident["source_md5"],
        "source_size": ident["source_size"],
        "source_mtime_ns": ident["source_mtime_ns"],
    }
    with _NORMALIZE_PREVIEWS_LOCK:
        cutoff = time.time() - _NORMALIZE_PREVIEW_TTL
        for k in [k for k, v in _NORMALIZE_PREVIEWS.items()
                  if float(v.get("created_at") or 0) < cutoff]:
            _NORMALIZE_PREVIEWS.pop(k, None)
        _NORMALIZE_PREVIEWS[token] = data
    return token


def _normalize_preview_take(token: str) -> "dict | None":
    key = str(token or "")
    if not key:
        return None
    with _NORMALIZE_PREVIEWS_LOCK:
        data = _NORMALIZE_PREVIEWS.pop(key, None)
    if not data:
        return None
    if time.time() - float(data.get("created_at") or 0) > _NORMALIZE_PREVIEW_TTL:
        return None
    return data


def _remove_if_identity(path: Path, md5: str, size: int) -> bool:
    """只删除仍能确认是本次任务写入的文件 (内容/大小都没被替换)。"""
    try:
        if not path.is_file() or path.stat().st_size != int(size):
            return False
        from utils.hashutil import md5_of
        if md5_of(str(path)) != str(md5):
            return False
        path.unlink()
        return True
    except Exception:
        return False


def _jpg_convert_targets(aid: str, page: int):
    """校验页与当前文件, 返回 (rec, src_path, target_rel, target_path, err)。

    err 第三项可选附加字段 (unsupported_format / actual_format / frames)。"""
    with _db() as db:
        rec = db.get_page_conversion(aid, page)
    if not rec:
        return None, None, None, None, ("页不存在", 404)
    rel = str(rec.get("local_path") or "").replace("\\", "/")
    if not rel:
        return rec, None, None, None, ("该页还没有本地文件", 409)
    img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
    src = img_root / rel
    if not src.is_file():
        return rec, None, None, None, ("当前文件不存在，请先同步磁盘", 409)
    cur_fmt = str(rec.get("current_format")
                  or src.suffix.lstrip(".")).lower()
    if cur_fmt in ("jpg", "jpeg"):
        return rec, src, None, None, ("当前已经是 JPG", 409)
    actual = _image_actual_info(src)
    if not actual.get("static_png"):
        if not actual.get("readable"):
            msg = ("当前文件无法识别，不能转为 JPG"
                   + (f"：{actual.get('image_error')}" if actual.get("image_error") else ""))
        else:
            fmt = str(actual.get("actual_format") or "未知").upper()
            frames = int(actual.get("frames") or 0)
            extra = f"，{frames} 帧" if frames > 1 else ""
            msg = f"仅支持静态单帧 PNG（当前实际为 {fmt}{extra}），已保留原文件"
        return rec, src, None, None, (msg, 409, {
            "unsupported_format": True,
            "actual_format": actual.get("actual_format"),
            "frames": actual.get("frames"),
            "readable": actual.get("readable"),
        })
    target_rel = str(Path(rel).with_suffix(".jpg")).replace("\\", "/")
    target = img_root / target_rel
    if target.exists():
        return rec, src, target_rel, target, ("目标 JPG 已存在，请先处理冲突", 409)
    return rec, src, target_rel, target, None


def _record_ingested_conversions(img_root: Path, results: "list[dict]") -> int:
    """入库文件对账补页后, 按 local_path 找到页补写格式转换记录。

    上传/路径导入是「先落文件 → 对账补页」, 转换记录要在页存在之后写;
    归位/整理只改 local_path, 这些列随页保留。
    restored=True 表示库内登记还在但现图缺失/目标已有同内容文件: 这里把页补回新路径,
    避免对账把它继续当成缺失。"""
    n = 0
    try:
        with _db() as db:
            for r in results:
                if r.get("kind") != "imported" or not r.get("target"):
                    continue
                # 关闭自动转 PNG 时不得留下转换来源记录 (只有真的转换过才写)
                if not r.get("record_conversion", True):
                    continue
                target = Path(r["target"])
                try:
                    rel = target.relative_to(img_root).as_posix()
                except Exception:
                    continue
                page = db.find_page_by_local_path(rel)
                if not page:
                    nkey = pixiv_natural_key(target.name)
                    if not nkey or not r.get("restored"):
                        continue
                    try:
                        from utils.hashutil import md5_of
                        md5 = md5_of(str(target))
                        size = target.stat().st_size
                    except Exception:
                        md5 = size = None
                    try:
                        db.mark_page_status(nkey[0], nkey[1], PSt.DONE, rel,
                                            md5=md5, file_size_bytes=size)
                    except Exception:
                        continue
                    page = {"artwork_id": nkey[0], "page_num": nkey[1]}
                    # 旧路径已不可用, 让下一次对账重新扫描
                    _reconcile_state["ts"] = 0.0
                db.set_page_conversion(
                    page["artwork_id"], page["page_num"],
                    source_format=r.get("source_format"),
                    source_file_size=r.get("source_file_size"),
                    source_md5=r.get("source_md5"),
                    converted_at=r.get("converted_at"),
                    current_format=r.get("current_format"),
                    convert_note=(None if r.get("ok") else (r.get("note") or None)),
                    replace=bool(r.get("ok")))
                n += 1
    except Exception:
        pass
    return n


def _adopt_authors_from_folders(db, img_root: Path) -> int:
    """离线补作者名: 图库文件夹规范为「作者名_作者ID」, 扫描后 upsert 到 authors 表。
    反搜归档/手动放图的作品 authors 表常缺行, 导致图库作者列显示裸 ID;
    文件夹名是本地已有信息, 不联网即可修复。返回新补/更新的作者数。
    顺带: 文件夹内的作品若 artworks.author_id 为空 (外置图片导入), 回填之。
    递归所有层级 —— 用户可能用「X图/作者名_ID/」这类分类子目录组织图库,
    只扫第一层会漏掉绝大多数作者文件夹。
    原则 (与 store._adopt_author_from_rel 一致): 文件夹名是下载/拖入时的旧昵称,
    可能已含「(twi@账号)」污染且已过时——只在作者【不存在或名字为空】时用它建档,
    绝不覆盖已有作者的权威名 (权威名以 pixiv 自检/下载元数据为准), 避免同步轮询
    反复把旧文件夹名写回数据库。"""
    import os as _os
    import re as _re
    pat = _re.compile(r'[（(]([^（）()]*@[^（）()]*)[）)]')
    n = 0
    try:
        for dirpath, dirnames, _files in _os.walk(img_root):
            dname = _os.path.basename(dirpath)
            name, _, aid = dname.rpartition("_")
            name = (name or "").strip()
            if not (aid.isdigit() and name):
                continue
            row = db.conn.execute(
                "SELECT name FROM authors WHERE author_id=?", (aid,)).fetchone()
            if row and (row[0] or "").strip():
                continue  # 已有权威名 → 文件夹旧昵称绝不覆盖
            # 新建时剥离「(来源@账号)」污染 (只在新建档时清理, 旧库名不动)
            if "@" in name:
                ms = list(pat.finditer(name))
                if ms:
                    clean = pat.sub('', name).replace('（', '').replace('）', '')\
                        .replace('(', '').replace(')', '').strip()
                    if clean:
                        name = clean
            # 单向闭环护栏 (2026-09-14 审计): 夹名那截不是可辨认的名字 (unknown/未署名/纯符号)
            # 就不建档、也不回填 —— 宁可留空由用户在「指定作者」里定, 别造垃圾作者行
            if not folder_author_name_usable(name):
                continue
            db.upsert_author(aid, name)
            n += 1
            # 该文件夹下 pages 对应的作品, author_id 缺失则回填 (不覆盖已知)
            rel_prefix = Path(dirpath).relative_to(img_root).as_posix()
            db.conn.execute(
                """UPDATE artworks SET author_id=?
                    WHERE (author_id IS NULL OR author_id='')
                      AND artwork_id IN (
                        SELECT DISTINCT artwork_id FROM pages
                         WHERE local_path LIKE ?)""",
                (aid, f"{rel_prefix}/%"))
        db.conn.commit()
    except Exception:
        pass
    return n


# 后台联网补元数据状态 (sync/导入发现新图时触发; 自检是全量保险, 这是增量即时补)
_meta_fill_state = {"running": False}

# 图库图片扩展名 (模块级, 供 _organize_loose_images 等模块级函数使用)
_IMG_EXT = {".jpg", ".jpeg", ".png", ".webp", ".gif"}

# =============================================================
# 缩略图磁盘缓存: 图库卡片绝不直出原图 (单张数 MB ~ 上百 MB, 上千张时
# 浏览器解码和磁盘 IO 都会被拖死)。首次请求用 PIL 等比缩到 ~480px 长边
# 转 JPEG, 缓存到 data/thumbs/, 之后零成本直读。缓存键含 根|相对路径|
# mtime_ns|大小 → 原图替换/移动后自动失效。thumbs/ 在 img/ 之外, 不会被
# 对账扫描当成图库图片。
# =============================================================
_THUMB_MAX_PX = 480
_THUMB_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".tif", ".tiff"}
_thumb_dir_cache: "Path | None" = None
_thumb_lock = threading.Lock()


def _thumb_dir() -> Path:
    global _thumb_dir_cache
    if _thumb_dir_cache is None:
        d = Path(paths.data_root()) / "thumbs"
        d.mkdir(parents=True, exist_ok=True)
        _thumb_dir_cache = d
    return _thumb_dir_cache


def _stable_thumb_path(root_key: str, rel: str) -> Path:
    """「稳定」缩略图路径: 键只含 根|相对路径 (不含 mtime/size), 源图删除后仍可显示。
    用于文件缺失时回溯"删掉的图长什么样"。"""
    key = f"stable|{root_key}|{rel.replace(chr(92), '/')}"
    return _thumb_dir() / f"stable_{hashlib.md5(key.encode('utf-8')).hexdigest()}.jpg"


def _ensure_stable(cache: Path, root_key: str, rel: str) -> None:
    """生成一个与路径绑定的稳定缩略图副本 (内容=当前缩略图, 源文件删了也能看)。"""
    try:
        st = _stable_thumb_path(root_key, rel)
        if not st.is_file() and cache.is_file():
            import shutil as _sh
            _sh.copy2(cache, st)
    except Exception:
        pass


def _thumb_cache_path(src: Path, root_key: str, rel: str,
                      token: "str | None" = None) -> "Path | None":
    """该源图对应的缩略图缓存路径 (只算路径, 不生成); 源文件读不到属性时返回 None。
    缓存键含 mtime+size+变更令牌 → 源图被替换后自动失效重算, 未变则长期命中。
    ``token`` 传入时使用调用方在受保护句柄上读到的令牌 (与发图核验绑定同一版本)。"""
    try:
        st = src.stat()
    except OSError:
        return None
    tok = file_change_token(src) if token is None else str(token)
    key_src = (f"{root_key}|{rel.replace(chr(92), '/')}|{st.st_mtime_ns}|"
               f"{st.st_size}|{tok}")
    return _thumb_dir() / f"{hashlib.md5(key_src.encode('utf-8')).hexdigest()}.jpg"


def _render_thumb_bytes(data: bytes) -> "bytes | None":
    """从已核验的内容字节生成缩略图 JPEG (不经过路径, 与发图版本绑定)。"""
    try:
        from io import BytesIO
        from PIL import Image
    except Exception:
        return None
    old_bomb = Image.MAX_IMAGE_PIXELS
    Image.MAX_IMAGE_PIXELS = None
    try:
        with Image.open(BytesIO(data)) as im:
            try:
                im.draft("RGB", (_THUMB_MAX_PX, _THUMB_MAX_PX))
            except Exception:
                pass
            im.thumbnail((_THUMB_MAX_PX, _THUMB_MAX_PX), Image.LANCZOS)
            if im.mode in ("RGBA", "LA", "P"):
                im = im.convert("RGBA")
                bg = Image.new("RGB", im.size, (255, 255, 255))
                bg.paste(im, mask=im.split()[-1])
                out = bg
            else:
                out = im.convert("RGB")
            buf = BytesIO()
            out.save(buf, "JPEG", quality=82)
            return buf.getvalue()
    except Exception:
        return None
    finally:
        Image.MAX_IMAGE_PIXELS = old_bomb


def _thumb_cached(src: Path, root_key: str, rel: str) -> bool:
    """缩略图缓存是否已就绪 (轻量: 只 stat + 查文件, 不做任何解码/生成)。
    启动预热用它快速跳过已缓存的图 —— 否则每次开服务都要全库空转一遍。"""
    p = _thumb_cache_path(src, root_key, rel)
    return bool(p and p.is_file())


def _get_thumb(src: Path, root_key: str, rel: str) -> "Path | None":
    """返回(必要时生成)缩略图 JPEG 路径; PIL 缺失/解码失败返回 None (调用方回退原图)。"""
    try:
        from PIL import Image
    except Exception:
        return None
    cache = _thumb_cache_path(src, root_key, rel)
    if cache is None:
        return None
    if cache.is_file():
        return cache
    with _thumb_lock:
        if cache.is_file():
            return cache
        old_bomb = Image.MAX_IMAGE_PIXELS
        Image.MAX_IMAGE_PIXELS = None  # 允许 1 亿+ 像素超大 PNG (DecompressionBomb)
        try:
            with Image.open(src) as im:
                try:
                    # JPEG: draft 让解码器直接按目标尺寸采样, 不解全图 (省内存)
                    im.draft("RGB", (_THUMB_MAX_PX, _THUMB_MAX_PX))
                except Exception:
                    pass
                im.thumbnail((_THUMB_MAX_PX, _THUMB_MAX_PX), Image.LANCZOS)
                if im.mode in ("RGBA", "LA", "P"):
                    im = im.convert("RGBA")
                    bg = Image.new("RGB", im.size, (255, 255, 255))
                    bg.paste(im, mask=im.split()[-1])  # 透明底铺白
                    out = bg
                else:
                    out = im.convert("RGB")
                out.save(cache, "JPEG", quality=82)
        except Exception:
            try:
                if cache.exists():
                    cache.unlink()
            except Exception:
                pass
            return None
        finally:
            Image.MAX_IMAGE_PIXELS = old_bomb
    _ensure_stable(cache, root_key, rel)  # 同步一份稳定副本 (删源文件后仍能找回缩略图)
    return cache


def _organize_loose_images(img_root: Path) -> int:
    """根目录散落图按 DB 已知作者归进「作者名_作者ID/」文件夹。
    同名同大小判重复删源, 异名保留不覆盖; 作者未知的不动。返回整理张数。

    夹名与落点 (2026-09-21 治本): 一律复用磁盘上**已有的**该作者夹 —— 作者夹可能被
    用户分类到 涩图/X图 等子目录, 也可能名字还是旧名/旧规则生成的; 复用它而不是按现用名
    另起一个, 否则同一位作者会被摆成两个夹。一个都没有时才按规范名建 (与下载器
    `_pick_author_dir` 同一策略)。此前这里用「删掉非法字符」拼夹名, 与一键整理的
    「非法字符→下划线」对不上, 是双夹的成因之一。"""
    import shutil as _shutil
    loose = [p for p in sorted(img_root.iterdir())
             if p.is_file() and p.suffix.lower() in _IMG_EXT]
    if not loose:
        return 0
    # 作者夹索引 {作者ID: [夹路径]} —— 一次扫描供本批散件复用 (没散件时不扫, 零开销)
    existing: "dict[str, list[Path]]" = {}
    try:
        for d in img_root.rglob("*"):
            if d.is_dir():
                m = re.search(r'_(\d{6,9})$', d.name)
                if m:
                    existing.setdefault(m.group(1), []).append(d)
    except OSError:
        pass
    organized = 0
    for p in loose:
        # 统一身份识别  旧宽松正则会把外来源顺序号当 pid 去查作者
        nkey = pixiv_natural_key(p.name)
        if not nkey:
            continue  # 连作品 ID 都没有, 留给反搜
        try:
            with _db() as _db4:
                row = _db4.conn.execute(
                    """SELECT a.author_id AS aid, au.name AS name
                         FROM artworks a
                    LEFT JOIN authors au ON a.author_id=au.author_id
                        WHERE a.artwork_id=? LIMIT 1""",
                    (nkey[0],)).fetchone()
                if not row or not row["aid"] or not row["name"]:
                    continue  # 作者未知, 不动
                aid = str(row["aid"])
                # 规范夹名要查 DB 别名, 必须在连接有效期内算出来 (with 外连接已关)
                fallback = img_root / _author_folder_name(_db4, aid, str(row["name"]))
            cands = existing.get(aid) or []
            # 优先挑已有同名文件的夹 (补缺页场景), 否则第一个; 一个都没有才用规范名新建
            target_dir = next((c for c in cands if (c / p.name).exists()),
                              cands[0] if cands else fallback)
            existing.setdefault(aid, [target_dir])
            target_dir.mkdir(parents=True, exist_ok=True)
            target = target_dir / p.name
            if target.exists():
                try:
                    if target.stat().st_size == p.stat().st_size:
                        p.unlink()
                        organized += 1
                except OSError:
                    pass
                continue
            _shutil.move(str(p), str(target))
            organized += 1
        except Exception:
            pass
    return organized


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


def _pick_folder_dialog() -> "str | None":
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


def _pick_files_dialog() -> "list[str]":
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


def _recycle_files(paths: "list[str]") -> "tuple[int, list[str]]":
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


# =====================================================================
# 应用内回收站 (软删除的物理层) —— 
# =====================================================================
def _trash_root() -> Path:
    """应用内回收站的物理根: data_root/trash。

    **必须在 img/ 之外** (见 db/migrations/016 的说明): 对账/自检/散落图整理都用
    `img_root.rglob` 全盘扫, 回收站放进去就会被当成散落图搬走或被当孤儿清掉。
    放外面则所有这些扫描天生看不见它, 一条过滤都不用加。
    """
    return Path(paths.user_data("trash"))


def _apply_rel_moves(moves, src_root: Path, dst_root: Path) -> "tuple[int, list[str]]":
    """按 [(src_rel, dst_rel)] 成批搬文件 (自动建父目录), 返回 (成功数, 失败描述)。

    默认**不覆盖**已存在的目标 —— 回收站与恢复都不该悄悄顶掉别人的文件
    (用户"女仆"比喻: 原位置住了新住户, 就不能硬把旧的塞回去)。
    单个失败不影响其他项: 报告出来, 由上层决定提示方式。
    """
    ok, bad = 0, []
    for src_rel, dst_rel in (moves or []):
        try:
            s = Path(src_root) / str(src_rel).replace("\\", "/")
            d = Path(dst_root) / str(dst_rel).replace("\\", "/")
            if not s.is_file():
                bad.append(f"源文件不存在: {src_rel}")
                continue
            d.parent.mkdir(parents=True, exist_ok=True)
            if d.exists():
                bad.append(f"目标已存在, 未覆盖: {dst_rel}")
                continue
            os.replace(str(s), str(d))
            ok += 1
        except Exception as e:
            bad.append(f"{src_rel}: {e}")
    return ok, bad


def _trash_abs(rel: str) -> Path:
    """回收站相对路径 → 绝对路径 (供 _recycle_files 送 Windows 电脑回收站)。"""
    return _trash_root() / str(rel or "").replace("\\", "/")


# ── 🖼 桌面壁纸 (Windows 幻灯片) 溯源 —— 2026-09-24 ────────────────────────────
# 溯源规则已搬到 core/wallpaper_trace.py: 网页面板与系统托盘要用**同一份**(不搬的话
# 第二份迟早漂)。这里只留别名, 让 /api/local-img 的 root=wall 分支与旧调用点一行都不用改。
# _wall_orb_candidates 留在本文件 —— 它要复用 _ls_searcher 单例, 搬进 core 会加载两份特征库。
_wallpaper_file = wallpaper_file
_wall_relation = wall_relation
_img_v = img_v
_local_img_url = local_img_url
_WALL_DEEP_CACHE = WALL_DEEP_CACHE      # 同一个 dict 对象: 测试清缓存即清 core 的缓存


def _shuffle_arg() -> bool:
    """``?shuffle=1`` → 「顺序 / 随机」走随机 (小控件那个切换键传过来的)。"""
    return str(request.args.get("shuffle") or "").strip().lower() in ("1", "true", "on", "yes")


# ── 🧹 壁纸副本清理 (「省空间」) —— 2026-09-24 只做省空间, 且必须逐条人工确认 ──
# 壁纸夹 7.4 GB / 1181 张, 全量算 MD5 要几十秒, 请求里等不起 → 后台线程扫 + 前端轮询进度。
# 结果**只报告, 绝不自动删**: 删哪几条一律由界面上的勾选决定, 且只进 Windows 回收站 (可还原)。
_WALL_DUPES = {"status": "idle", "stage": "", "done": 0, "total": 0,
               "current": "", "error": "", "at": 0.0, "scan_id": "", "result": None}
_WALL_DUPES_LOCK = threading.Lock()

# 换图与回收共用: 回收进入系统操作到完成前, 其它入口不能把目标设成当前壁纸;
# 换图请求拿到锁后要重新核对目标是否仍存在。RLock 允许同一请求内嵌套。
_WALL_OP_LOCK = threading.RLock()

# ── 🖼 壁纸夹归属扫描 (壁纸管理页) ──
# 快扫 (文件名/MD5) 秒级; 慢扫 (ORB 特征) 首次要加载整库特征, 上千张要跑几分钟 →
# 后台线程 + 前端轮询进度。只写 wallpaper_files 索引, 不删任何文件。
_WALL_FILES = {"status": "idle", "stage": "", "mode": "", "done": 0, "total": 0,
               "current": "", "error": "", "at": 0.0, "result": None}
_WALL_FILES_LOCK = threading.Lock()

# 旧索引身份升级 (2026-12-06): 列表请求不再同步全文哈希, 改为后台补齐变更令牌。
# attempted: key=目录+文件名 -> (size, mtime_ns, token); 同一身份失败/变更后不重复读整文件,
# 只有文件再次变化 (=stamp 变了) 才会重新核验。
_WALL_IDENTITY_ATTEMPTED: "dict[str, tuple]" = {}
_WALL_IDENTITY_LOCK = threading.Lock()


def _wall_scan_active() -> bool:
    """用户启动的全量归属扫描是否正在进行 (不含后台身份核验)。"""
    with _WALL_FILES_LOCK:
        return (_WALL_FILES.get("status") == "scanning"
                and str(_WALL_FILES.get("mode") or "scan") != "identity")


def _wall_identity_key(wall_dir: Path, name: str) -> str:
    return str(Path(wall_dir).resolve()) + "\0" + str(name)


def _wall_identity_stamp(p: Path):
    try:
        st = p.stat()
        tok = file_change_token(p)
    except OSError:
        return None
    return (int(st.st_size), int(st.st_mtime_ns), str(tok or ""))


def _wall_identity_upgrade_task(wall_dir: Path, names: "list[str]") -> None:
    """后台核验旧索引: 只补身份列 (md5/令牌/大小/时间), 不碰归属/分组/收藏/标签。

    可信令牌的写入条件: 当前文件哈希成功, 复核期间大小/时间/令牌未变, 且与旧 MD5 一致。
    文件已变、旧 MD5 缺失、令牌不可得或复核失败: 不写令牌, 保持未知/安全保护。
    写入前按任务开始时的行快照做条件更新: 目录/行身份/当前文件版本任一变化都丢弃旧结果,
    避免后台核验覆盖其它操作刚写入的新索引。
    """
    root = Path(wall_dir).resolve()
    upgraded = changed = failed = skipped = stale = late = 0
    hashed_count = 0
    hash_bytes = 0
    writes = []
    t0 = time.time()
    try:
        rows = {str(r.get("file_name") or ""): r for r in _wall_list_files(_db)}
        for i, name in enumerate(names, 1):
            with _WALL_FILES_LOCK:
                _WALL_FILES.update({"stage": "verify", "done": i,
                                    "total": len(names), "current": name})
            fp = root / name
            # 逐条取当前行快照 (不在开始时缓存太久): 准备写入前再按快照复核。
            try:
                with _db() as db:
                    raw = db.conn.execute(
                        "SELECT dir, mtime, size, md5, change_token FROM wallpaper_files "
                        "WHERE file_name=?", (name,)).fetchone()
                expected = dict(raw) if raw else None
            except Exception:
                expected = None
            try:
                if not expected:
                    raise OSError("row missing")
                if Path(str(expected.get("dir") or "")).resolve() != root:
                    raise OSError("row/dir mismatch")
                rp = fp.resolve()
                rp.relative_to(root)          # 链接越界不核验
                if not rp.is_file():
                    raise OSError("missing")
                st0 = rp.stat()
                tok0 = file_change_token(rp)
            except OSError:
                skipped += 1
                continue
            old_tok = str(expected.get("change_token") or "")
            # 列表在旧索引缺令牌时不读当前令牌, 这里的 attempted 也按空令牌记,
            # 否则同一文件会在每次进入时被重新排队核验。
            stamp = (int(st0.st_size), int(st0.st_mtime_ns),
                     str(tok0 or "") if old_tok else "")
            key = _wall_identity_key(root, name)
            if not tok0:
                failed += 1
                with _WALL_IDENTITY_LOCK:
                    _WALL_IDENTITY_ATTEMPTED[key] = stamp
                continue
            old_md5 = str(expected.get("md5") or "").strip().lower()
            try:
                md5 = file_md5(rp) or ""
                hash_bytes += int(st0.st_size)
                hashed_count += 1
            except Exception:
                md5 = ""
            st1 = None
            try:
                st1 = rp.stat()
                tok1 = file_change_token(rp)
            except OSError:
                tok1 = ""
            stable = bool(tok1 and tok1 == tok0 and st1 is not None
                          and int(st1.st_size) == int(st0.st_size)
                          and int(st1.st_mtime_ns) == int(st0.st_mtime_ns))
            if not (md5 and stable):
                failed += 1
                with _WALL_IDENTITY_LOCK:
                    _WALL_IDENTITY_ATTEMPTED[key] = stamp
                continue
            if not old_md5:
                failed += 1
                with _WALL_IDENTITY_LOCK:
                    _WALL_IDENTITY_ATTEMPTED[key] = stamp
                continue
            if md5 != old_md5:
                changed += 1            # 内容已变: 保留旧归属/历史, 等完整扫描重新判定
                with _WALL_IDENTITY_LOCK:
                    _WALL_IDENTITY_ATTEMPTED[key] = stamp
                continue
            # 准备写入前最后一次复核: 路径边界 + 拒绝写句柄上的令牌仍与判级时一致。
            # 只读令牌不读内容, 不在锁内做全文件哈希。
            try:
                rp2 = fp.resolve()
                rp2.relative_to(root)
                chk = _content_check(rp2, token=tok0)
                release_ok = chk.get("status") == "ok"
            except Exception:
                release_ok = False
            if not release_ok:
                skipped += 1            # 准备后再变/被占用: 丢弃旧结果, 后续任务可重试
                with _WALL_IDENTITY_LOCK:
                    _WALL_IDENTITY_ATTEMPTED[key] = stamp
                continue
            writes.append((
                str(root), st0.st_mtime, int(st0.st_size), md5, tok0, name,
                str(expected.get("dir") or ""), expected.get("mtime"),
                int(expected.get("size") or 0),
                str(expected.get("md5") or "").strip().lower(), old_tok))
            with _WALL_IDENTITY_LOCK:
                _WALL_IDENTITY_ATTEMPTED[key] = stamp
        if writes:
            # 提交阶段: 小批打开「拒绝写共享」句柄并保持到事务提交结束, 关闭
            # 「检查后、提交前」被原地改写的时序窗口。完整哈希仍在段外。
            try:
                cur_dir = candidates_dir()
                cfg_ok = cur_dir is not None and Path(cur_dir).resolve() == root
            except Exception:
                cfg_ok = False
            pending_writes = writes
            for start in range(0, len(pending_writes), 16):
                batch = pending_writes[start:start + 16]
                stable = []
                with ExitStack() as stack:
                    for w in batch:
                        name, tok = w[5], w[4]
                        ok = bool(cfg_ok)
                        if ok:
                            try:
                                rp = (root / name).resolve()
                                rp.relative_to(root)
                                guard = _content_guard(rp, token=tok)
                                info = stack.enter_context(guard)
                                ok = info.get("status") == "ok"
                            except Exception:
                                ok = False
                        if ok:
                            stable.append((w, guard))
                        else:
                            late += 1
                            with _WALL_IDENTITY_LOCK:
                                _WALL_IDENTITY_ATTEMPTED.pop(
                                    _wall_identity_key(root, name), None)
                    # 句柄已持有: 提交前用同一句柄再读一次令牌, 句柄保持到事务结束。
                    final = []
                    for w, guard in stable:
                        name, tok = w[5], w[4]
                        if guard.current_token() == tok:
                            final.append(w)
                        else:
                            late += 1
                            with _WALL_IDENTITY_LOCK:
                                _WALL_IDENTITY_ATTEMPTED.pop(
                                    _wall_identity_key(root, name), None)
                    if final:
                        try:
                            with _db() as db:
                                ok_rows = db.update_wallpaper_file_identities(final)
                            upgraded += ok_rows
                            stale += len(final) - ok_rows   # 行已被其它事务更新/删除
                        except Exception:
                            # 整批事务失败 = 没有任何令牌落库: 撤销尝试记录,
                            # 让后续正常列表访问按既有合并逻辑重新排队 (无需重启)。
                            failed += len(final)
                            with _WALL_IDENTITY_LOCK:
                                for w in final:
                                    _WALL_IDENTITY_ATTEMPTED.pop(
                                        _wall_identity_key(root, w[5]), None)
                # ExitStack 在这里关闭本批句柄: 提交已结束, 不长时间占用
        owned = sum(1 for r in rows.values() if str(r.get("artwork_id") or ""))
        result = {"mode": "identity", "total": len(rows), "owned": owned,
                  "orphan": len(rows) - owned, "dupes": 0,
                  "checked": len(names), "upgraded": upgraded,
                  "changed": changed, "failed": failed, "skipped": skipped,
                  "stale": stale, "late": late,
                  "hashed": hashed_count, "hash_bytes": hash_bytes,
                  "seconds": round(time.time() - t0, 3)}
        with _WALL_FILES_LOCK:
            _WALL_FILES.update({"status": "done", "at": time.time(),
                                "mode": "", "current": "", "result": result})
    except Exception as e:
        # 任务级失败同样撤销本批尝试记录, 后续正常进入可重新核验。
        with _WALL_IDENTITY_LOCK:
            for name in names:
                _WALL_IDENTITY_ATTEMPTED.pop(_wall_identity_key(root, name), None)
        with _WALL_FILES_LOCK:
            # 保留 mode=identity: 前端据此不自动重载, 避免故障时与核验任务快速循环。
            _WALL_FILES.update({"status": "error", "mode": "identity",
                                "error": f"{type(e).__name__}: {e}",
                                "current": ""})


def _wall_start_identity_upgrade(wall_dir: Path, candidates: "list[dict]") -> bool:
    """按「目录合并、切页不重复」启动旧索引身份升级; 返回是否已有/已启动任务。"""
    root = Path(wall_dir).resolve()
    todo = []
    with _WALL_IDENTITY_LOCK:
        for c in candidates:
            key = _wall_identity_key(root, str(c.get("name") or ""))
            stamp = (int(c.get("size") or 0), int(c.get("mtime_ns") or 0),
                     str(c.get("token") or ""))
            if _WALL_IDENTITY_ATTEMPTED.get(key) == stamp:
                continue
            todo.append(str(c.get("name") or ""))
    if not todo:
        return False
    with _WALL_FILES_LOCK:
        if _WALL_FILES.get("status") == "scanning":
            # 用户的全量归属扫描优先占用进度控件; 等它结束后下次进入再补身份。
            return str(_WALL_FILES.get("mode") or "") == "identity"
        _WALL_FILES.update({"status": "scanning", "stage": "verify", "mode": "identity",
                            "done": 0, "total": len(todo), "current": "",
                            "error": "", "result": None})
    _job = threading.Timer(2.5, _wall_identity_upgrade_task, args=(root, todo))
    _job.daemon = True
    _job.start()
    return True

# 壁纸库虚拟条目一次性补登记 (按 DB 路径记, 每个进程只自动跑一次; 方法本身可重跑)
_WALL_LIB_BACKFILL_DONE: set[str] = set()
_WALL_LIB_BACKFILL_RUNNING: set[str] = set()
_WALL_LIB_BACKFILL_LOCK = threading.Lock()


def _wall_lib_backfill_running() -> bool:
    """后台补登记是否仍在排队/执行; 前端据此在完成后自动合并当前列表。"""
    with _WALL_LIB_BACKFILL_LOCK:
        return bool(_WALL_LIB_BACKFILL_RUNNING)

# ── 🖼 壁纸库生成 ──
# 从图库挑够格的页复制进壁纸夹 (core/wallpaper_lib.py)。上千行判定 + 几百 MB 的复制,
# 同样不适合放在请求里等 → 后台线程 + 前端轮询, 与上面那份状态一模一样。
_WALL_LIB = {"status": "idle", "stage": "", "done": 0, "total": 0,
             "current": "", "error": "", "at": 0.0, "result": None}
_WALL_LIB_LOCK = threading.Lock()


def _ls_md5_map() -> "dict[str, str]":
    """图库登记的可信内容指纹 (rel → md5)。

    以图搜图/壁纸溯源共用: 同一路径被替换但大小、修改时间都没变时, 靠它识别
    内容已变化; 图库没有登记 md5 的文件才由检索器按需现场核验。
    """
    try:
        with _db() as db:
            rows = db.conn.execute(
                "SELECT local_path, md5 FROM pages "
                "WHERE local_path IS NOT NULL AND local_path<>'' "
                "AND md5 IS NOT NULL AND md5<>''").fetchall()
        return {str(r["local_path"]).replace("\\", "/"):
                str(r["md5"]).strip().lower() for r in rows}
    except Exception:
        return {}


def _wall_artwork_meta(conn, artwork_ids) -> "dict[str, dict]":
    """壁纸归属联表: 按去重作品批量取标题、作者与作品标签。

    大 IN 分块 (400) 避免 SQLite 变量上限和 N+1; 只有未进回收站的作品算有效
    当前归属, 已解除/回收时不回退标签。标签只读关联, 与图库搜索口径一致。
    """
    ids = sorted({str(a or "").strip() for a in (artwork_ids or [])
                  if str(a or "").strip()})
    out: "dict[str, dict]" = {}
    for i in range(0, len(ids), 400):
        chunk = ids[i:i + 400]
        ph = ",".join("?" * len(chunk))
        for r in conn.execute(
                f"SELECT a.artwork_id, a.title, a.author_id, a.is_r18, "
                f"       COALESCE(au.name, a.author_id, '') AS author_name, "
                f"       CASE WHEN a.trashed_at IS NULL THEN 1 ELSE 0 END AS valid, "
                f"       CASE WHEN a.deleted_at IS NULL THEN 1 ELSE 0 END AS not_deleted "
                f"  FROM artworks a LEFT JOIN authors au ON au.author_id=a.author_id "
                f" WHERE a.artwork_id IN ({ph})", chunk):
            out[str(r["artwork_id"])] = {
                "title": str(r["title"] or ""),
                "author_id": str(r["author_id"] or ""),
                "author_name": str(r["author_name"] or ""),
                "r18": (None if r["is_r18"] is None else int(r["is_r18"])),
                "valid": bool(r["valid"]),
                "not_deleted": bool(r["not_deleted"]),
                "tags": [],
            }
        for r in conn.execute(
                f"SELECT at.artwork_id, t.tag_name "
                f"  FROM artwork_tags at JOIN tags t ON t.tag_id=at.tag_id "
                f"  JOIN artworks a ON a.artwork_id=at.artwork_id "
                f" WHERE a.trashed_at IS NULL AND at.artwork_id IN ({ph}) "
                f" ORDER BY at.artwork_id, t.tag_name", chunk):
            m = out.get(str(r["artwork_id"]))
            name = str(r["tag_name"] or "").strip()
            if m is not None and name:
                m["tags"].append(name)
    return out


def _wall_orb_candidates(f: Path, img_root: Path) -> "list[dict]":
    """ORB+颜色融合兜底溯源 (慢路): 用整库检索器找出最像的几页。
    检索器与 /api/library/similar 共用同一个单例 (首次要加载整库特征, 之后秒回)。"""
    global _ls_searcher
    try:
        with _ls_lock:
            if _ls_searcher is None:
                from core.local_search import ImageSearcher
                from utils.reporter import PrintReporter
                _ls_searcher = ImageSearcher(library_path=str(img_root),
                                             reporter=PrintReporter(), config=_config,
                                             content_md5=_ls_md5_map())
            hits = _ls_searcher.search(str(f), top_k=5)
    except Exception as e:
        return [{"error": str(e).splitlines()[0]}]
    out = []
    for h in hits or []:
        name = h.get("name") or ""
        if not isinstance(name, str):
            name = name.decode("utf-8", "replace") if isinstance(name, bytes) else str(name)
        out.append({"rel": name.replace("\\", "/"),
                    "fusion": round(float(h.get("fusion_score") or 0), 3),
                    "orb": round(float(h.get("orb_score") or 0), 3)})
    return out


def _sim_items(results: "list[dict]") -> "list[dict]":
    """检索器结果 → 前端卡片字段 (同步接口与后台任务共用同一套映射)。"""
    with _db() as db:
        items = []
        for r in results or []:
            rel = r.get("name") or ""
            if not isinstance(rel, str):  # 防御: npz 加载路径可能带 numpy 类型
                rel = rel.decode('utf-8', 'replace') if isinstance(rel, bytes) else str(rel)
            rel = rel.replace("\\", "/")
            if not rel:
                continue
            row = db.conn.execute(
                "SELECT artwork_id FROM pages WHERE local_path=? LIMIT 1", (rel,)).fetchone()
            title = author = ""
            if row:
                art = db.conn.execute(
                    "SELECT a.title, COALESCE(au.name, a.author_id) AS author_name "
                    "FROM artworks a LEFT JOIN authors au ON au.author_id = a.author_id "
                    "WHERE a.artwork_id=?", (str(row["artwork_id"]),)).fetchone()
                if art:
                    title = art["title"] or ""
                    author = art["author_name"] or ""
            items.append({
                "rel": rel,
                "fusion_score": round(float(r.get("fusion_score") or 0), 4),
                "orb_score": round(float(r.get("orb_score") or 0), 4),
                "color_score": round(float(r.get("color_score") or 0), 4),
                "artwork_id": str(row["artwork_id"]) if row else None,
                "thumb": f"/api/local-img?p={quote(rel)}&thumb=1",
                "title": title,
                "author": author,
            })
    return items


def _sim_run(task_id: str, query_path: str) -> None:
    """后台跑「准备特征库 → 检索」; 所有状态更新都先核对仍是当前任务。"""
    from core.local_search import QueryImageError

    build_total = [0]

    def _upd(**kw):
        with _SIM_TASK_LOCK:
            if _SIM_TASK["id"] == task_id:
                _SIM_TASK.update(kw)

    def _cb(stage, done=0, total=0, outcome="", detail=""):
        with _SIM_TASK_LOCK:
            if _SIM_TASK["id"] != task_id:
                return
            if stage == "extract_plan":
                build_total[0] = int(total or 0)
                if total:
                    _SIM_TASK.update({"stage": "extracting", "done": 0,
                                      "total": int(total)})
            elif stage == "extract":
                if outcome == "ok":
                    _SIM_TASK["extracted"] += 1
                elif outcome == "skip":
                    _SIM_TASK["skipped"] += 1
                else:
                    _SIM_TASK["failed"] += 1
                    if len(_SIM_TASK["errors"]) < _SIM_ERROR_LIMIT:
                        _SIM_TASK["errors"].append(detail or "特征提取失败")
                _SIM_TASK.update({"stage": "extracting",
                                  "done": int(done or 0),
                                  "total": int(total or 0)})
            elif stage in ("load_start", "load_plan", "load"):
                _SIM_TASK.update({"stage": "loading", "done": 0, "total": 0})
            elif stage == "search_start" or stage == "search":
                _SIM_TASK.update({"stage": "searching", "done": 0, "total": 0})

    global _ls_searcher
    _upd(stage="checking", done=0, total=0, current="", error="",
         finished_at=0.0)
    # 壁纸深扫/别的检索可能正占着同一份特征库 → 这里只显示「正在检查图库特征」
    with _ls_lock:
        searcher = _ls_searcher
        md5_map = _ls_md5_map()
        if searcher is None:
            try:
                from core.local_search import ImageSearcher
                from utils.reporter import PrintReporter
                img_root = str(Path(paths.user_data(_config["paths"]["img_subdir"])))
                searcher = ImageSearcher(library_path=img_root,
                                         reporter=PrintReporter(),
                                         config=_config, content_md5=md5_map,
                                         progress_cb=_cb)
                _ls_searcher = searcher
            except Exception as e:
                _upd(status="error", stage="", finished_at=time.time(),
                     error=f"构建特征库失败：{type(e).__name__}: {e}")
                return
        else:
            # 已经加载的检索器也要先按图库增量更新: 新入库/同路径换图
            # 必须进入本次结果, 不能让旧内存索引继续冒充当前图库。
            try:
                searcher.refresh(progress_cb=_cb, content_md5=md5_map)
            except Exception as e:
                _upd(status="error", stage="", finished_at=time.time(),
                     error=f"构建特征库失败：{type(e).__name__}: {e}")
                return
        _upd(stage="searching", done=0, total=0)
        try:
            results = searcher.search(query_path, top_k=12,
                                      progress_cb=_cb, strict_query=True)
        except QueryImageError as e:
            _upd(status="error", stage="", finished_at=time.time(),
                 error=str(e))
            return
        except Exception as e:
            _upd(status="error", stage="", finished_at=time.time(),
                 error=f"检索失败：{type(e).__name__}: {e}")
            return

    with _SIM_TASK_LOCK:
        if _SIM_TASK["id"] != task_id:
            return                      # 已被新选择取代: 旧结果不许覆盖新任务
        build = {"total": build_total[0],
                 "extracted": _SIM_TASK["extracted"],
                 "skipped": _SIM_TASK["skipped"],
                 "failed": _SIM_TASK["failed"],
                 "errors": list(_SIM_TASK["errors"]),
                 "index_size": len(searcher.db_names)}
    items = _sim_items(results)
    with _SIM_TASK_LOCK:
        if _SIM_TASK["id"] != task_id:
            return
        _SIM_TASK.update({"status": "done", "stage": "", "done": 0, "total": 0,
                          "finished_at": time.time(),
                          "result": {"items": items, "build": build}})


def _miss_run(task_id: str, ids: "list[str]", recycle_files: bool) -> None:
    """后台执行一批缺失作品清理; 每件作品结算后才推进 N。"""
    def upd(**kw):
        with _MISS_TASK_LOCK:
            if _MISS_TASK["id"] == task_id:
                _MISS_TASK.update(kw)

    def is_current() -> bool:
        with _MISS_TASK_LOCK:
            return _MISS_TASK["id"] == task_id

    def note_error(msg: str) -> None:
        with _MISS_TASK_LOCK:
            if _MISS_TASK["id"] == task_id and len(_MISS_TASK["errors"]) < 50:
                _MISS_TASK["errors"].append(msg)

    def settle(aid: str, outcome: str, reason: str = "") -> bool:
        with _MISS_TASK_LOCK:
            if _MISS_TASK["id"] != task_id:
                return False
            _MISS_TASK["done"] = int(_MISS_TASK["done"]) + 1
            _MISS_TASK["current"] = aid
            if outcome == "cleaned":
                _MISS_TASK["cleaned"] = int(_MISS_TASK["cleaned"]) + 1
                _MISS_TASK["cleaned_ids"].append(aid)
            elif outcome == "skipped":
                _MISS_TASK["skipped"] = int(_MISS_TASK["skipped"]) + 1
                _MISS_TASK["skipped_items"].append(
                    {"artwork_id": aid, "reason": reason})
            else:
                _MISS_TASK["failed"] = int(_MISS_TASK["failed"]) + 1
                _MISS_TASK["failed_items"].append(
                    {"artwork_id": aid, "reason": reason})
                if len(_MISS_TASK["errors"]) < 50:
                    _MISS_TASK["errors"].append(f"#{aid}：{reason}")
            return True

    upd(stage="checking", done=0, total=len(ids), current="", error="",
        finished_at=0.0, result=None)
    try:
        rep = _cached_reconcile(force=True)
    except Exception as e:
        upd(status="error", stage="", finished_at=time.time(),
            error=f"复核所选作品失败：{type(e).__name__}: {e}")
        return
    if not getattr(rep, "root_available", True):
        upd(status="error", stage="", finished_at=time.time(),
            error="图库不可用：磁盘未连接或图库目录无法访问")
        return

    scan_incomplete = bool(getattr(rep, "scan_incomplete", False))
    verified = {str(x) for x in (rep.missing_ids or [])}
    upd(scan_incomplete=scan_incomplete)
    try:
        with _db() as db:
            exists = {aid: db.get_artwork_metadata(aid) is not None for aid in ids}
    except Exception as e:
        reason = f"读取作品记录失败：{type(e).__name__}: {e}"
        for aid in ids:
            if not is_current():
                return
            settle(aid, "failed", reason)
        upd(status="done", stage="", current="", finished_at=time.time(),
            result={"total": len(ids), "cleaned": 0, "skipped": 0,
                    "failed": len(ids), "cleaned_ids": [],
                    "skipped_items": [], "failed_items": [
                        {"artwork_id": a, "reason": reason} for a in ids],
                    "recycled": 0, "recycle_failed": [],
                    "recycle_skipped": [],
                    "recycle_files": recycle_files,
                    "scan_incomplete": scan_incomplete})
        return

    to_clean: "list[str]" = []
    for aid in ids:
        if not is_current():
            return
        if aid in verified:
            to_clean.append(aid)
            continue
        if not exists.get(aid):
            reason = "记录已不存在（可能已由其他操作处理）"
        elif scan_incomplete:
            reason = "扫描不完整，无法核实是否仍缺失"
        else:
            reason = "文件已恢复或已不缺失"
        settle(aid, "skipped", reason)

    img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
    rel_map: "dict[str, list[str]]" = {}
    active_map: "dict[str, list[str]]" = {}
    page_state: "dict[str, list]" = {}
    residual_paths: "dict[str, set]" = {}
    residual_map: "dict[str, dict]" = {}
    labels = ""
    cleaned_ids: "list[str]" = []
    recycle_skipped: "list[dict]" = []

    def file_md5(f: Path) -> str:
        h = hashlib.md5()
        with open(f, "rb") as fh:
            for chunk in iter(lambda: fh.read(1024 * 1024), b""):
                h.update(chunk)
        return h.hexdigest()

    if to_clean:
        if not is_current():
            return
        # 确认时的登记路径、活动页路径与残留文件身份 (供最终复核与回收)
        try:
            with _db() as db:
                rel_map = db.get_local_paths_by_artwork(to_clean)
                page_map = db.get_artwork_page_list(to_clean)
                for aid in to_clean:
                    rows = db.conn.execute(
                        "SELECT page_num, status, trashed_at, local_path "
                        "FROM pages WHERE artwork_id=? ORDER BY page_num",
                        (aid,)).fetchall()
                    page_state[aid] = [tuple(r) for r in rows]
        except Exception as e:
            reason = f"读取作品路径失败，已保留记录：{type(e).__name__}: {e}"
            for aid in to_clean:
                if not is_current():
                    return
                settle(aid, "skipped", reason)
            to_clean = []
            page_map = {}
        if to_clean:
            for aid in to_clean:
                active = sorted(str(p.get("local_path"))
                                for p in (page_map.get(aid) or [])
                                if p.get("local_path"))
                active_map[aid] = active
                residual_paths[aid] = (set(rel_map.get(aid, []) or [])
                                       - set(active))
                res = {}
                for rel in residual_paths[aid]:
                    try:
                        f = Path(img_root) / rel
                        if not f.is_file():
                            continue
                        st = f.stat()
                        res[rel] = ((int(st.st_size), int(st.st_mtime_ns)),
                                    file_md5(f))
                    except OSError:
                        continue
                residual_map[aid] = res

            # 最终复核: 真正写库前再对账一次, 文件补回/路径变化都保留记录
            upd(stage="verifying", current="")
            try:
                rep2 = _cached_reconcile(force=True)
            except Exception as e:
                reason = f"最终复核失败，已保留记录：{type(e).__name__}: {e}"
                for aid in to_clean:
                    if not is_current():
                        return
                    settle(aid, "skipped", reason)
                to_clean = []
            else:
                if not getattr(rep2, "root_available", True):
                    reason = "图库不可访问，已保留记录"
                    for aid in to_clean:
                        if not is_current():
                            return
                        settle(aid, "skipped", reason)
                    to_clean = []
                else:
                    scan_incomplete = scan_incomplete or bool(
                        getattr(rep2, "scan_incomplete", False))
                    final_missing = {str(x) for x in (rep2.missing_ids or [])}
                    try:
                        with _db() as db:
                            pages2 = db.get_artwork_page_list(to_clean)
                            rel_map2 = db.get_local_paths_by_artwork(to_clean)
                    except Exception as e:
                        reason = f"状态无法核实，已保留记录：{type(e).__name__}: {e}"
                        for aid in to_clean:
                            if not is_current():
                                return
                            settle(aid, "skipped", reason)
                        to_clean = []
                        pages2, rel_map2 = {}, {}
                    kept = []
                    for aid in to_clean:
                        if not is_current():
                            return
                        if aid not in final_missing:
                            if getattr(rep2, "scan_incomplete", False):
                                reason = "扫描不完整，无法核实是否仍缺失"
                            else:
                                reason = "文件已恢复或已不缺失"
                            settle(aid, "skipped", reason)
                            continue
                        active2 = sorted(str(p.get("local_path"))
                                         for p in (pages2.get(aid) or [])
                                         if p.get("local_path"))
                        if (active2 != active_map.get(aid, [])
                                or sorted(rel_map2.get(aid, []) or [])
                                != sorted(rel_map.get(aid, []) or [])):
                            settle(aid, "skipped", "登记路径已变化，请重新预览")
                            continue
                        kept.append(aid)
                    to_clean = kept

            # 先完成标题/作者等准备, 再在真正写库的同一连接内做最终核验并立即删除。
            # 这段检查之后不得再读说明、开新连接或等其它可提前完成的操作。
            if to_clean:
                upd(stage="cleaning", current="")
                try:
                    labels = _labels_inline(to_clean)   # 删库前取标题/作者
                except Exception as e:
                    reason = f"读取作品说明失败，已保留记录：{type(e).__name__}: {e}"
                    for aid in to_clean:
                        if not is_current():
                            return
                        settle(aid, "skipped", reason)
                    to_clean = []

            if to_clean:
                kept: "list[str]" = []
                try:
                    with _db() as db:
                        for aid in to_clean:
                            if not is_current():
                                return
                            try:
                                row = db.conn.execute(
                                    "SELECT trashed_at FROM artworks "
                                    "WHERE artwork_id=?", (aid,)).fetchone()
                                if row is None:
                                    settle(aid, "skipped",
                                           "记录已不存在（可能已由其他操作处理）")
                                    continue
                                if row["trashed_at"]:
                                    settle(aid, "skipped",
                                           "记录已被移到回收站")
                                    continue
                                rows = db.conn.execute(
                                    "SELECT page_num, status, trashed_at, local_path "
                                    "FROM pages WHERE artwork_id=? ORDER BY page_num",
                                    (aid,)).fetchall()
                                sig = [tuple(r) for r in rows]
                                if sig != page_state.get(aid, []):
                                    settle(aid, "skipped",
                                           "页状态或路径已变化，请重新预览")
                                    continue
                                active = sorted(
                                    str(r["local_path"]) for r in rows
                                    if not r["trashed_at"] and r["local_path"])
                                if active != active_map.get(aid, []):
                                    settle(aid, "skipped",
                                           "登记路径已变化，请重新预览")
                                    continue
                                appeared = ""
                                for rel in active:
                                    if (Path(img_root) / rel).is_file():
                                        appeared = rel
                                        break
                                if appeared:
                                    settle(aid, "skipped",
                                           "文件已恢复或路径上出现新文件："
                                           f"{appeared}")
                                    continue
                                kept.append(aid)
                            except Exception as e:
                                settle(aid, "skipped",
                                       "状态无法核实，已保留记录："
                                       f"{type(e).__name__}: {e}")
                        if kept:
                            # 同一连接、检查后立即写; 仍是单批次事务
                            db.delete_artworks(kept)
                except Exception as e:
                    reason = f"清理记录失败：{type(e).__name__}: {e}"
                    for aid in kept:
                        if not is_current():
                            return
                        settle(aid, "failed", reason)
                    kept = []
                to_clean = kept
                if to_clean:
                    with _db() as db:
                        for aid in to_clean:
                            if not is_current():
                                return
                            if db.get_artwork_metadata(aid) is None:
                                settle(aid, "cleaned")
                                cleaned_ids.append(aid)
                            else:
                                settle(aid, "failed",
                                       "记录未删除（可能被其他操作占用）")

    recycled, recycle_failed = 0, []
    if recycle_files and cleaned_ids:
        upd(stage="recycling", current="")
        to_recycle: "list[str]" = []
        for aid in cleaned_ids:
            base = residual_map.get(aid) or {}
            for rel in (residual_paths.get(aid) or set()):
                try:
                    f = Path(img_root) / rel
                    if rel not in base:
                        if f.is_file():
                            recycle_skipped.append(
                                {"path": str(f), "reason": "复核后出现，未回收"})
                        continue
                    if not f.is_file():
                        recycle_skipped.append(
                            {"path": str(f), "reason": "文件已不存在"})
                        continue
                    st = f.stat()
                    ident = (int(st.st_size), int(st.st_mtime_ns))
                    if ident != base[rel][0] or file_md5(f) != base[rel][1]:
                        recycle_skipped.append(
                            {"path": str(f), "reason": "文件已被替换或修改"})
                        continue
                    to_recycle.append(str(f))
                except OSError as e:
                    recycle_skipped.append(
                        {"path": str(Path(img_root) / rel),
                         "reason": f"无法核实：{e}"})
        if to_recycle:
            try:
                n, bad = _recycle_files(to_recycle)
                recycled = int(n or 0)
                recycle_failed = [str(x) for x in (bad or [])]
            except Exception as e:
                recycle_failed = list(to_recycle)
                note_error(f"回收残留文件失败：{type(e).__name__}: {e}")

    if cleaned_ids:
        extra = ""
        if recycle_files:
            extra = f"（残留文件回收 {recycled} 个"
            if recycle_failed:
                extra += f"，{len(recycle_failed)} 个失败"
            if recycle_skipped:
                extra += f"，{len(recycle_skipped)} 个跳过"
            extra += "）"
        try:
            audit_log.record("delete", "清理缺失记录",
                             f"清理 {len(cleaned_ids)} 个「磁盘文件已丢失」的作品记录："
                             f"{labels}{extra}", len(cleaned_ids), ids=cleaned_ids)
        except Exception:
            pass
        try:
            mark_dirty("artworks", "pages", "authors", "facets", "stats",
                       "search", "ops", ids=cleaned_ids)
        except Exception:
            pass

    with _MISS_TASK_LOCK:
        if _MISS_TASK["id"] != task_id:
            return
        skipped_items = list(_MISS_TASK["skipped_items"])
        failed_items = list(_MISS_TASK["failed_items"])
        result = {
            "total": len(ids),
            "cleaned": len(cleaned_ids),
            "skipped": len(skipped_items),
            "failed": len(failed_items),
            "cleaned_ids": list(cleaned_ids),
            "skipped_items": skipped_items,
            "failed_items": failed_items,
            "recycled": recycled,
            "recycle_failed": list(recycle_failed),
            "recycle_skipped": list(recycle_skipped),
            "recycle_files": bool(recycle_files),
            "scan_incomplete": scan_incomplete,
        }
        _MISS_TASK.update({
            "status": "done", "stage": "", "current": "",
            "done": len(cleaned_ids) + len(skipped_items) + len(failed_items),
            "cleaned": len(cleaned_ids), "skipped": len(skipped_items),
            "failed": len(failed_items), "recycled": recycled,
            "recycle_failed": list(recycle_failed),
            "recycle_skipped": list(recycle_skipped),
            "finished_at": time.time(), "result": result,
        })


def _wall_dupes_for(aid: str, page_md5: str = "",
                    target_wh: "tuple[int, int] | None" = None,
                    deep: bool = True, page_num: "int | None" = None) -> "list[dict]":
    """壁纸夹里同一张图片的已有版本；仅同作品或仅同来源不构成重复。

    用户手动从图库裁剪、另存出来的壁纸通常**不带作品 ID、md5 也不同**, 只按文件名查会漏。
    所以归属要先由「壁纸管理」页扫一次落库 (core/wallpaper_index):
      ① 索引中同作品同页或内容一致 → 列出该图的已有版本（含裁剪版）；
      ② 整表为空 (= 从没扫过) 才退回现场反推 —— 文件名 / md5 必查, ORB 只在 deep 时跑。
    返回 [{name, path, size, kind, artwork_id, page_num, confidence}]
    """
    aid = str(aid or "").strip()
    if not aid and not page_md5:
        return []
    try:
        page_num = int(page_num) if page_num is not None else None
    except (TypeError, ValueError):
        page_num = None
    wall_dir = candidates_dir()
    if not wall_dir or not wall_dir.is_dir():
        return []
    try:
        with _db() as db:
            all_rows = [dict(r) for r in db.conn.execute(
                "SELECT * FROM wallpaper_files ORDER BY size DESC").fetchall()]
            indexed = len(all_rows)
            valid_rows = []
            for row in all_rows:
                try:
                    f = wall_dir / str(row["file_name"])
                    st = f.stat()
                    if (Path(row["dir"]).resolve() == wall_dir.resolve()
                            and f.resolve().parent == wall_dir.resolve() and f.is_file()
                            and st.st_size == int(row["size"])
                            and abs(st.st_mtime - float(row["mtime"])) < 0.01):
                        valid_rows.append(row)
                except (OSError, TypeError, ValueError):
                    continue
            idx_rows = _wall_matching_files(valid_rows, aid, page_num, page_md5)
    except Exception:
        idx_rows, indexed = [], 0
    if indexed:
        hits = [{"name": str(r["file_name"]),
                 "path": str(wall_dir / str(r["file_name"])),
                 "size": int(r["size"] or 0),
                 "kind": str(r["match_kind"] or "name"),
                 "artwork_id": str(r["artwork_id"] or ""), "page_num": r["page_num"],
                 "confidence": float(r["confidence"] or 1.0)} for r in idx_rows]
        if hits:
            return _wall_existing_payload(hits)
        # 索引里没这个作品 → 再做一遍快扫 (文件名/MD5), 刚放进夹子的图不必等重扫;
        # 但不再跑 ORB —— 慢路交给壁纸管理页的扫描。
        deep = False
    try:
        from core.wallpaper_trace import (
            md5_cached, wallpaper_folder_images, wallpaper_size)
    except Exception:
        return []
    files = wallpaper_folder_images(wall_dir)
    hits: "list[dict]" = []
    pending: "list[tuple]" = []
    page_rx = re.compile(r"_p%d(?!\d)" % page_num, re.I) if page_num is not None else None
    for f in files:
        try:
            sz = f.stat().st_size
        except OSError:
            continue
        kind = ""
        if (aid and page_rx and page_rx.search(f.name)
                and re.search(r"(?<!\d)" + re.escape(aid) + r"(?!\d)", f.name)):
            kind = "name"
        elif page_md5:
            try:
                if md5_cached(f) == page_md5:
                    kind = "md5"
            except Exception:
                kind = ""
        if kind:
            hits.append({"name": f.name, "path": str(f), "size": sz,
                         "kind": kind, "artwork_id": aid, "page_num": page_num,
                         "confidence": 1.0})
        else:
            pending.append((f, sz))

    if deep and pending and page_num is not None:
        # 新文件优先: 用户刚裁剪/另存的图 mtime 最新, 最可能是要找的重复
        try:
            pending.sort(key=lambda it: it[0].stat().st_mtime, reverse=True)
        except Exception:
            pass
        img_root = Path(paths.user_data(
            _config["paths"].get("img_subdir") or "img")).resolve()
        budget = 15          # ORB 是慢路: 首次要加载整库特征, 只抽查有限几张
        for f, sz in pending:
            if budget <= 0:
                break
            # 裁剪可以大幅改变长宽比，不能用原图的画幅直接排除。
            budget -= 1
            try:
                cands = _wall_orb_candidates(f, img_root)
            except Exception:
                continue
            if not cands or cands[0].get("error"):
                continue
            top = cands[0]
            if float(top.get("orb") or 0) < 0.30:
                continue
            rel = str(top.get("rel") or "").replace("\\", "/")
            if not rel:
                continue
            try:
                with _db() as db:
                    row = db.conn.execute(
                        "SELECT artwork_id, page_num FROM pages "
                        "WHERE REPLACE(local_path, '\\', '/') = ? LIMIT 1",
                        (rel,)).fetchone()
            except Exception:
                row = None
            if (not row or str(row["artwork_id"]) != aid
                    or row["page_num"] is None or int(row["page_num"]) != page_num):
                continue
            hits.append({"name": f.name, "path": str(f), "size": sz,
                         "kind": "visual", "artwork_id": aid,
                         "page_num": row["page_num"],
                         "confidence": float(top.get("orb") or 0)})

    seen, out = set(), []
    for h in hits:
        if h["path"] in seen:
            continue
        seen.add(h["path"])
        out.append(h)
    out.sort(key=lambda x: ({"name": 0, "md5": 1, "visual": 2}.get(x["kind"], 3),
                            -int(x.get("size") or 0)))
    return _wall_existing_payload(out)


def _wall_existing_payload(items: "list[dict]") -> "list[dict]":
    """已有版本选择器数据：精确标记当前文件，不按同图关系误标所有版本。"""
    if not items:
        return []
    aids = sorted({str(x.get("artwork_id") or "") for x in items} - {""})
    ratings = {}
    md5_by_path = {}
    for item in items:
        try:
            md5_by_path[str(item.get("path") or "")] = md5_cached(Path(item["path"]))
        except Exception:
            md5_by_path[str(item.get("path") or "")] = ""
    with _db() as db:
        if aids:
            rows = db.conn.execute(
                "SELECT artwork_id, is_r18 FROM artworks WHERE artwork_id IN ("
                + ",".join("?" for _ in aids) + ")", aids).fetchall()
            ratings = {str(r["artwork_id"]): r["is_r18"] for r in rows}
        md5_map = md5_rating_map(db.conn, md5_by_path.values())
    current = _wallpaper_file()
    try:
        current = Path(current).resolve() if current else None
    except (OSError, ValueError):
        current = None
    out = []
    for item in items:
        f = Path(item["path"])
        url = "/api/local-img?p=" + quote(item["name"], safe="") + "&root=wall&v=" + _img_v(f)
        md5 = md5_by_path.get(str(item.get("path") or "")) or ""
        rating = ratings.get(str(item.get("artwork_id") or ""), None)
        # 候选同样按来源(字节命中的所有页) + 目标作品分级合成, 任一受限都遮挡。
        combined = list(md5_map.get(md5, [])) if md5 else []
        combined.append(None if rating is None else int(rating))
        out.append({**item, "current": bool(current and f.resolve() == current),
                    "is_r18": combine_ratings(combined),
                    "thumb": url + "&thumb=1", "url": url})
    return out


def _wall_file_id(st) -> str:
    """文件对象身份: 卷 + 文件索引。``os.replace`` 会换成新对象, 即使保留名字/大小/时间。"""
    return f"{int(getattr(st, 'st_dev', 0) or 0)}:{int(getattr(st, 'st_ino', 0) or 0)}"


def _wall_stable_targets(data: dict) -> "tuple[Path | None, list[tuple[str, Path]], list[str]]":
    """解析列表页确认时的稳定目标: 目录 + 文件名 + 路径 + 大小/时间/对象/内容。

    ``data`` 必须带 ``wall_dir`` 与 ``targets``; 任一目标失效就整体拒绝, 由前端保留
    选择并提示具体原因。这样确认清单、实际提交和回执使用的是同一批文件对象。
    """
    raw = data.get("targets")
    if not isinstance(raw, list) or not 1 <= len(raw) <= 5000:
        return None, [], ["请选择壁纸（每次最多 5000 张）"]
    raw_dir = str(data.get("wall_dir") or "").strip()
    if not raw_dir:
        return None, [], ["确认清单缺少壁纸夹，请刷新列表后重试"]
    try:
        wall_dir = Path(raw_dir).resolve()
    except OSError:
        return None, [], ["确认的壁纸夹路径无效"]
    cur = _wallpaper_file()
    cur_dir = candidates_dir(cur)
    if cur_dir is None:
        return None, [], ["读不到当前壁纸夹，请刷新列表后重试"]
    try:
        if cur_dir.resolve() != wall_dir:
            return None, [], ["壁纸夹在确认后发生变化，请刷新列表后重试"]
    except OSError:
        return None, [], ["壁纸夹路径无法解析，请刷新列表后重试"]
    img_root = Path(paths.user_data(_config["paths"].get("img_subdir") or "img")).resolve()
    names = [str(n) for n in (data.get("names") or []) if str(n or "").strip()]
    out, refused = [], []
    for item in raw:
        if not isinstance(item, dict):
            refused.append("目标清单格式无效")
            continue
        name = str(item.get("name") or "").strip()
        if not name:
            refused.append("目标缺少文件名")
            continue
        p = Path(name)
        if p.is_absolute() or p.drive or len(p.parts) != 1:
            refused.append(f"{name}：只接受壁纸夹里的文件名")
            continue
        try:
            abs_f = (wall_dir / p).resolve()
        except Exception:
            refused.append(f"{name}：路径解析失败")
            continue
        if abs_f.parent != wall_dir:
            refused.append(f"{name}：不在当前壁纸夹内")
            continue
        if abs_f == img_root or img_root in abs_f.parents:
            refused.append(f"{name}：这是图库里的文件，请在图库里删除")
            continue
        try:
            if not abs_f.is_file():
                refused.append(f"{name}：文件已不在")
                continue
            st = abs_f.stat()
        except OSError:
            refused.append(f"{name}：文件已读不到")
            continue
        try:
            want_path = Path(str(item.get("path") or "")).resolve()
        except OSError:
            want_path = None
        if want_path != abs_f:
            refused.append(f"{name}：文件路径已变化")
            continue
        try:
            if int(item.get("size")) != int(st.st_size):
                refused.append(f"{name}：文件大小已变化")
                continue
            if str(int(item.get("mtime_ns"))) != str(int(st.st_mtime_ns)):
                refused.append(f"{name}：修改时间已变化")
                continue
        except (TypeError, ValueError):
            refused.append(f"{name}：确认身份无效")
            continue
        if str(item.get("file_id") or "") != _wall_file_id(st):
            refused.append(f"{name}：文件对象已变化")
            continue
        want_content = str(item.get("content_md5") or "").strip()
        if want_content:
            from core.wallpaper_trace import file_md5 as _file_md5
            if _file_md5(abs_f) != want_content:
                refused.append(f"{name}：文件内容已变化")
                continue
        out.append((name, abs_f))
    if refused:
        return wall_dir, out, refused
    if names and set(names) != {n for n, _ in out}:
        return wall_dir, out, ["确认清单与实际目标不一致，请刷新列表后重试"]
    return wall_dir, out, []


def _wall_targets(names: "list[str]",
                  wall_dir: "Path | None" = None) -> "tuple[list[tuple[str, Path]], list[str]]":
    """把勾选的**相对文件名**解析成壁纸夹内的真实文件, 返回 (可删列表, 拒绝理由)。

    安全边界 (用户"绝不自动删"的要求):
      ① 只收相对文件名, 解析后必须仍在当前壁纸夹内 —— 挡 ``../`` 与绝对路径;
      ② 落在图库目录里的一律拒绝 (那属于"从图库删", 要走图库软删除);
      ③ 文件已不在 / 读不到壁纸夹 → 拒绝, 由调用方决定整体不执行。

    ``wall_dir``: 调用方已确定权限范围时显式传入 (当前壁纸回收只认配置且有效的壁纸夹);
    不传才沿用 ``candidates_dir`` 的旧回退口径。
    """
    if wall_dir is None:
        cur = _wallpaper_file()
        wall_dir = candidates_dir(cur)
    if wall_dir is None:
        return [], ["读不到壁纸夹"]
    wall_dir = wall_dir.resolve()
    img_root = Path(paths.user_data(_config["paths"].get("img_subdir") or "img")).resolve()
    targets, refused = [], []
    for raw in names:
        n = str(raw or "")
        if not n.strip():
            continue
        p = Path(n)
        if p.is_absolute() or p.drive or len(p.parts) != 1:
            refused.append(f"{n}: 只接受壁纸夹里的文件名")
            continue
        try:
            abs_f = (wall_dir / p).resolve()
        except Exception:
            refused.append(f"{n}: 路径解析失败")
            continue
        if abs_f.parent != wall_dir:
            refused.append(f"{n}: 不在当前壁纸夹内")
            continue
        if abs_f == img_root or img_root in abs_f.parents:
            refused.append(f"{n}: 这是图库里的文件，请在图库里删除")
            continue
        if not abs_f.is_file():
            refused.append(f"{n}: 文件已不在")
            continue
        targets.append((abs_f.name, abs_f))
    return targets, refused


def _kick_metadata_fill(limit: int = 100):
    """发现新入库图片后, 后台分批联网补全标题/标签/作者/封面, 直到队列清空。

    优先 HTTP 直连 ajax (requests + cookies.bin, 不启浏览器, 每秒数张);
    无 cookies 才回退 Selenium 共享浏览器 (慢但兜底)。连续失败熔断不拖垮
    主流程; 已删除作品不占连续失败; 每批零成功即停 (防已删作品空转)。
    自检是全量保险, 这是增量即时补。"""
    if _meta_fill_state["running"]:
        return
    _meta_fill_state["running"] = True

    def _upsert_meta(db, aid: str, art) -> None:
        db.upsert_artwork_metadata(
            aid, title=art.title,
            author_id=art.author_id or None,
            author_name=art.author_name,
            illust_type=art.illust_type.value,
            tags=list(art.tags),
            publish_date=art.publish_date,
            is_r18=art.is_r18,
            thumb_url=(art.image_urls or [None])[0],
            page_count=art.page_count,
            bookmark_count=int(getattr(art, "bookmark_count", 0) or 0),
            ai_type=getattr(art, "ai_type", 0))

    def _task():
        rep = _reporter()
        ok = 0                        # finally 里按"真补到了几个"决定是否登记脏域
        try:
            # ① 优先 HTTP: 用加密 cookies 直接打 ajax, 不启动浏览器
            http_sess = None
            try:
                from utils.sec import load_cookies_smart
                from core.search_client import build_pixiv_http_session, http_fetch_illust
                cookies = load_cookies_smart(str(_cookies_path()), upgrade=False)
                acc = _load_account()
                uid = str((acc or {}).get("user_id") or "")
                if cookies:
                    http_sess = build_pixiv_http_session(cookies, uid)
            except Exception:
                http_sess = None

            sc = None
            if http_sess is not None:
                mode, sleep_each, streak_limit = "HTTP 直连", 1.0, 8
            else:
                # ② 回退: Selenium 共享浏览器 (自检/登录路径同款)
                try:
                    sc = _get_search_client()
                    try:
                        sc.driver.set_page_load_timeout(20)
                    except Exception:
                        pass
                    online = False
                    try:
                        online = bool(sc.ensure_login() and sc.fetch_logged_in_user())
                    except Exception:
                        online = False
                    if not online:
                        rep.log("📥 检测到新入库图片，但当前未登录，标题/标签等元数据待登录后自检补全")
                        return
                except Exception:
                    rep.warn("📥 元数据补全跳过: 无登录态且浏览器不可用（自检可后续补）")
                    return
                mode, sleep_each, streak_limit = "浏览器", 0.0, 5

            rep.log(f"📥 开始后台补全新入库作品元数据（{mode}，分批进行）…")
            fail = done = streak = backoffs = 0
            stop = False
            while not stop and not _cancel_event.is_set():
                with _db() as db:
                    missing = db.works_missing_metadata(limit=limit)
                if not missing:
                    break
                ok_before_batch = ok
                for aid in missing:
                    aid = str(aid)
                    try:
                        if http_sess is not None:
                            art = http_fetch_illust(http_sess, aid)
                        else:
                            art = sc.fetch_artwork(aid, allow_dom_fallback=False)
                        with _db() as db:
                            _upsert_meta(db, aid, art)
                            # AI 判定必须**无条件落值**(含接口没给的 0), 否则
                            # ai_type IS NULL 的作品永远卡在补全队列头部每轮重问一遍
                            # 
                            db.set_artwork_ai_type(aid, getattr(art, "ai_type", 0))
                        ok += 1
                        streak = 0
                    except Exception as e:
                        fail += 1
                        msg = str(e).splitlines()[0]
                        gone = ("不存在" in msg or "找不到" in msg
                                or "已被删除" in msg or "已删除" in msg)
                        if gone:
                            # 确认失效的 pixiv 作品 → 记进 deleted_at 字段 (客观事实落库,
                            # 不再写「（作品已删除 xxx）」标题占位文案):
                            # ① 它自动退出「缺元数据」队列, 不必每轮 404 空转;
                            # ② 与标题解耦 —— 用户改标题再也不会改变「是否已删除」的判定。
                            # 非 pixiv 作品(ext_/merged_)没有 pixiv 作品页, 不标记。
                            try:
                                with _db() as db:
                                    db.mark_artwork_deleted(aid, True)
                            except Exception:
                                pass
                        else:
                            streak += 1
                            # HTTP 直连被 pixiv 限速 (连续 403) 时退避等待, 不急着放弃整批
                            if http_sess is not None and streak >= 4 and backoffs < 3:
                                wait = 30 * (backoffs + 1)
                                rep.warn(f"📥 连续失败 {streak} 次（疑似限速），等待 {wait}s 后继续…")
                                time.sleep(wait)
                                backoffs += 1
                                streak = 0
                            elif streak >= streak_limit:
                                rep.warn("📥 新图元数据补全连续失败，提前结束（自检可后续补）")
                                stop = True
                                break
                        # 作品已删/不可见不算连续失败
                    done += 1
                    if sleep_each:
                        time.sleep(sleep_each)
                    if done % 20 == 0:
                        rep.log(f"📥 元数据补全中: 已处理 {done}，成功 {ok}，失败 {fail}")
                if ok == ok_before_batch:
                    break  # 整批零成功 (多为已删作品/接口全挂已熔断), 不空转, 留给下次自检
            # 补完强制对账 + 散落图归位, 作者校正即时生效
            try:
                _cached_reconcile(force=True)
                img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
                moved = _organize_loose_images(img_root)
                if moved:
                    _cached_reconcile(force=True)
                    rep.log(f"📥 新图已自动归入作者文件夹 {moved} 张")
            except Exception:
                pass
            rep.log(f"📥 新图元数据补全结束: 成功 {ok}，失败 {fail}")
        except Exception as e:
            rep.warn(f"📥 元数据后台补全异常: {str(e).splitlines()[0]}")
        finally:
            _meta_fill_state["running"] = False
            # 非 HTTP 触发的写入 → 显式登记, 打开着的图库/作者页自发刷新 (事件驱动);
            # 一个都没补成功(未登录/全失败)就不登记, 免得白刷一遍
            if ok:
                mark_dirty("artworks", "authors", "facets", "stats")

    threading.Thread(target=_task, daemon=True).start()


_page_count_fill_state = {"running": False}


def _normalize_timestamps_at_startup():
    """启动时把历史上写歪的时间戳纠正成库内统一格式 (本地操作, 毫秒级)。

    不修的话「按修改时间」排序会一直错乱: 带 'T' 的行 (老代码几处用 isoformat() 写的)
    字符串比较永远排在所有正常时间戳前面 —— 那几条记录会一直顶在最前面。
    同一件事在体检「② 离线清理」里也做一遍 (幂等)。
    """
    try:
        with _db() as db:
            n = db.normalize_all_timestamps()
        if n:
            _reporter().log(f"🕒 已统一 {n} 处时间戳格式（修复「按修改时间」排序）")
        return n
    except Exception as e:
        try:
            _reporter().warn(f"时间戳格式统一失败: {str(e).splitlines()[0]}")
        except Exception:
            pass
        return 0


def _backfill_page_counts():
    """作品视图「原 N 页」历史数据补齐: 后台逐条 HTTP 抓作品总页数回填 total_pages。

    只处理 total_pages 为空的已有作品 (新下载/反搜归档的已由当场落库覆盖);
    0.6s/个 + 连续失败退避, daemon 线程不阻塞启动; 未登录自动跳过。
    顺带回填 bookmark_count (收藏排序用), COALESCE 语义绝不覆盖已有值。
    """
    if _page_count_fill_state["running"]:
        return
    _page_count_fill_state["running"] = True

    def _task():
        rep = _reporter()
        done = 0                      # finally 里要按"真补到了几个"决定是否登记脏域
        try:
            from utils.sec import load_cookies_smart
            from core.search_client import (build_pixiv_http_session,
                                            http_fetch_illust, ArtworkNotFoundError)
            cookies = load_cookies_smart(str(_cookies_path()), upgrade=False)
            session = build_pixiv_http_session(cookies)
            if not session:
                rep.warn("未登录, 跳过作品页数回填 (登录后重启或自检可补)")
                return
            with _db() as db:
                ids = [str(r["artwork_id"]) for r in db.conn.execute(
                    "SELECT artwork_id FROM artworks WHERE total_pages IS NULL").fetchall()]
            if not ids:
                return
            rep.log(f"🔄 页数回填: {len(ids)} 个作品缺总页数, 后台逐条补齐…")
            streak, backoffs, skip_deleted = 0, 0, 0
            for aid in ids:
                if _quitting:
                    return
                try:
                    art = http_fetch_illust(session, aid)
                    with _db() as db:
                        db.upsert_artwork_metadata(
                            aid, page_count=art.page_count,
                            bookmark_count=int(getattr(art, "bookmark_count", 0) or 0),
                            ai_type=getattr(art, "ai_type", 0))
                    streak = 0
                    done += 1
                    if done % 100 == 0:
                        rep.log(f"🔄 页数回填进度 {done}/{len(ids)}")
                except ArtworkNotFoundError:
                    skip_deleted += 1  # 已删作品页数无意义, 不占失败计数
                except PermissionError:
                    rep.warn("登录态失效, 停止页数回填")
                    return
                except Exception:
                    streak += 1
                    if streak >= 4 and backoffs < 3:
                        time.sleep(30 * (backoffs + 1))
                        backoffs += 1
                        streak = 0
                    if streak >= 12:
                        rep.warn("页数回填连续失败, 提前结束 (可稍后自检再补)")
                        return
                time.sleep(0.6)
            rep.log(f"✅ 页数回填完成: {done} 个已补, {skip_deleted} 个已删跳过")
        except Exception as e:
            rep.warn(f"🔄 页数回填异常: {str(e).splitlines()[0]}")
        finally:
            _page_count_fill_state["running"] = False
            if done:   # 真补到了才登记; 未登录/无待补/全失败的启动空转不该产生刷新噪声
                mark_dirty("artworks", "stats")   # 「原 N 页」/收藏数变了 → 图库与统计自发刷新

    threading.Thread(target=_task, daemon=True).start()


# 「无信息文件名」: 纯数字顺序号 (00000001) / 纯哈希串 (贴吧 32 位、Ehentai -7a93b54c836a829)。
# 一键整理只规范这一类 —— 名字本身可读的 (含中日文/英文单词/人名) 一律保留, 不把好名改差。
_MEANINGLESS_SEQ_RE = re.compile(r'^\d{6,}$')
# 允许以 - 开头 (Ehentai 的 -7a93b54c836a829 就是这种), 后面是 11+ 位十六进制/-/_ 
_MEANINGLESS_HEX_RE = re.compile(r'^[0-9a-fA-F\-][0-9a-fA-F\-_]{11,}$')


# 含中日韩文字 = 人读信息, 一律不当「无信息」
_CJK_RE = re.compile(r'[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]')


def _is_meaningless_filename(stem: str) -> bool:
    """文件名主体是否「无信息」(纯顺序号 / 纯哈希串 / 单双字符碎片): 只有这类才值得规范化。

    中文/日文/韩文名字哪怕只有两个字(如「视奸」「雨」)也是人读信息, 绝不能当垃圾改名。
    """
    s = (stem or "").strip()
    if not s:
        return True
    if _CJK_RE.search(s):
        return False
    if _MEANINGLESS_SEQ_RE.match(s) or s.isdigit():
        return True
    if _MEANINGLESS_HEX_RE.match(s) and re.fullmatch(r'[0-9a-fA-F\-_]+', s):
        return True
    if len(s) <= 2:
        return True
    return False


# ── waifu2x 放大版: 文件名里的放大标记是「这是放大版」的唯一线索, 绝不能当乱码抹掉 ──
#  作为文件名规范化的**特殊格式**处理: 保留标记, 只把写法拉齐成
# `_waifu2x[_noiseN][_scaleNx]` —— 固定顺序、去掉多余/尾随下划线、畸形参数归一
# (`scale2x1`→`scale2x`、danbooru 的缩写 `w2x2x`→`waifu2x_scale2x`)。
# 只认「标记 + 已知参数」结尾, 后面还有别的词(如 `_waifu2x_final`)一律不动, 避免误吞信息。
_WAIFU_TAIL_RE = re.compile(
    r'[_\-]*(?:w2x|waifu2?x)'
    r'(?:[_\-]*(?:noise\d+|scale\d+x?\d*|\d+x?))*'
    r'[_\-]*$', re.IGNORECASE)


def _normalize_waifu_tail(tail: str) -> str:
    """把放大标记统一成 `_waifu2x[_noiseN][_scaleNx]`。"""
    t = (tail or "").lower().strip("_-")
    m_noise = re.search(r'noise[_\-]?(\d+)', t)
    noise = m_noise.group(1) if m_noise else None
    rest = t
    if m_noise:
        rest = (t[:m_noise.start()] + t[m_noise.end():]).strip("_-")
    m_scale = re.search(r'scale[_\-]?(\d+)', rest)
    if m_scale:
        scale = m_scale.group(1)
    elif rest.startswith("w2x"):
        # `w2x2x` 这类缩写: 标记后直接跟倍率数字 (只在缩写形式下找, 否则会把
        # `waifu2x` 里的 2 误当成倍率)
        m_bare = re.search(r'(\d+)', rest[len("w2x"):])
        scale = m_bare.group(1) if m_bare else None
    else:
        scale = None
    out = "waifu2x"
    if noise:
        out += f"_noise{noise}"
    if scale:
        out += f"_scale{scale}x"
    return "_" + out


def _sync_author_folder(db, aid: str, new_name: str, old_id: "str | None" = None) -> int:
    """把磁盘作者文件夹与 DB 现用名对齐 (pixiv 作者: 「现用名（≤2精选别名）_ID」)。
    改名 (自检/网页编辑) 后调用, 并同步 pages.local_path, 保证网页路径显示与磁盘一致。
    返回 1=已改名 / 0=无需或失败 (文件夹缺失/已存在目标名/非数字ID 均安全跳过)。
    old_id: 身份刚换过时用 (本地作者 local_xxx 绑定成 pixiv ID → 磁盘夹名还带着旧 ID)。"""
    if not (str(aid).isdigit() and new_name and new_name.strip()):
        return 0
    probe = str(old_id or aid)          # 旧文件夹名里带的那个 ID (默认就是自己)
    new_dir = _author_folder_name(db, aid, new_name)
    img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
    rows = db.conn.execute(
        "SELECT DISTINCT local_path FROM pages WHERE local_path LIKE ?",
        (f"%_{probe}/%",)).fetchall()
    done = set()
    for (lp,) in rows:
        if not lp:
            continue
        segs = [s for s in str(lp).split("/") if s]
        idx = next((i for i, s in enumerate(segs) if s.endswith(f"_{probe}")), None)
        if idx is None:
            continue
        old_rel = "/".join(segs[:idx + 1])
        if old_rel in done:
            continue
        done.add(old_rel)
        old_path = img_root / old_rel
        new_path = old_path.parent / new_dir  # 保持与旧文件夹同级 (如 X图/ 下), 不放回 img_root
        if not old_path.exists() or old_path == new_path or new_path.exists():
            continue
        old_path.rename(new_path)
        new_rel = "/".join(segs[:idx] + [new_dir])  # 完整相对前缀 (含父级 X图/), 不能只换基名
        db.rewrite_page_path_prefix(old_rel, new_rel)
        return 1
    return 0


def _gather_works_into_author_folder(db, artwork_ids: "list[str]") -> dict:
    """把指定作品的**在库文件**按「一键整理」的同一套期望夹规则归位。

    触发场景: 「本地作者 (如 bilibili 账号) 绑定成真 pixiv 作者」后,
    文件还留在登记时的落脚点 (`#其他来源#/xxx.png`) —— 身份换了磁盘却没跟着走,
    用户还得自己再跑一次一键整理。
    做法: **复用** `_tidy_build_plans` + `_tidy_apply_plans` (不另写一套搬移逻辑, 保证与
    一键整理的摆放结果**永远一致**), 只用 plan_ids 把范围锁在本次合并的作品上。
    只执行 move 计划 —— 文件夹改名已由 `_sync_author_folder` 负责, 文件名规范化不在本次职责内。
    绝不覆盖同名文件 (撞名由 `_tidy_apply_plans` 记进 failed 并跳过)。
    返回 {"moved", "failed", "dests"}。"""
    ids = [str(x) for x in (artwork_ids or []) if str(x).strip()]
    if not ids:
        return {"moved": 0, "failed": [], "dests": []}
    img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
    ph = ",".join("?" * len(ids))
    rels = {str(r[0]).replace("\\", "/") for r in db.conn.execute(
        f"SELECT DISTINCT local_path FROM pages WHERE artwork_id IN ({ph}) "
        f"  AND trashed_at IS NULL AND local_path IS NOT NULL AND local_path != ''",
        ids).fetchall()}
    if not rels:
        return {"moved": 0, "failed": [], "dests": []}
    plans = _tidy_build_plans(db, img_root)
    want = [p["id"] for p in plans
            if p["type"] == "move" and p["auto"] and (set(p["files"]) & rels)]
    if not want:
        return {"moved": 0, "failed": [], "dests": []}
    rep = _tidy_apply_plans(db, img_root, want)
    _want = set(want)
    dests = sorted({p["to"] for p in plans if p["id"] in _want})
    # 对调用方来说「目标已存在/源已变化」同样是没归拢成功 → 一并当失败如实报告
    failed = list(rep.get("failed") or []) + list(rep.get("stale") or [])
    return {"moved": int(rep.get("moved") or 0),
            "failed": failed,
            "dests": dests}


# ==================================================================
# 一键整理: 全库规范化 (预览后执行)。职责 = 磁盘摆放规范 (移动/改名/归类),
# 与「同步」(账实一致) 正交: 同步管 DB 记录与磁盘一致, 整理管磁盘摆放规范。
#   计划类型:
#     rename    作者文件夹名不规范 (旧名/污染/未标站点) → 规范名
#     move      作品页放在错误/未归类文件夹 → 归位到期望作者文件夹
#     filrename 文件名是无信息乱码 → 规范化
#     rmdir     空夹 (整棵子树除系统杂物外没有任何文件) → 删除
#     categorize 根目录散件/未知作者文件夹/作者归属存疑 → 需人工确认 (auto=False)
# ==================================================================
_TIDY_IMG_EXT = {".jpg", ".jpeg", ".png", ".webp", ".gif"}


def _tidy_dir_is_disposable(d: Path) -> bool:
    """整棵子树里**没有任何文件** → 这个夹可以逐级 rmdir 收尾。

    只认真正为空: .psd / .txt / 隐藏文件 / Thumbs.db 等**任意文件**都算占位, 一律保留。
    执行阶段用 ``os.rmdir`` 由深到浅删除, 绝不 ``rmtree`` 递归强删。"""
    for f in d.rglob("*"):
        if f.is_file():
            return False
    return True


def _is_author_folder(db, seg: str) -> bool:
    """seg 是不是「作者夹」`名字_作者ID`（该 ID 在 authors 表里存在，避免把普通目录误判）。
    作者 ID 可能是 `local_xxx`（本身就含下划线），所以从右往左试每一处 `_` 的右半段，
    而不是只看最后一个 `_`。"""
    if not seg:
        return False
    idx = len(seg)
    while True:
        idx = seg.rfind("_", 0, idx)
        if idx <= 0:
            return False
        if db.get_author(seg[idx + 1:]):
            return True


def _tidy_parent_prefix(db, parent: str) -> str:
    """取「期望作者文件夹」的同级前缀（与 `_tidy_expected_folder` 配套）。

    parent 的最后一段若本身就是某位作者的作者夹 —— **不论它是作品自己的作者、还是别人的**
    —— 就把它剥掉，让期望夹与它同级；然后由 `_tidy_expected_folder` 把作品**自己的**作者夹
    重新拼回来。不剥会算出两种自我套娃（真实图库都实测撞到过）:
      · 单来源 local_ 作者的文件已在 `作者夹/站点@账号` → `X图/作者夹/作者夹`；
      · 作品被放错到**别人**的夹里（merged 作品属于「ying yi」却躺在「qing0ying0」夹里）
        → `X图/qing0ying0夹/ying yi夹`（跨作者套娃）。
    单来源 → 平铺回作者夹本身（不建站点子夹）。"""
    if not parent:
        return parent
    seg = parent.split("/")[-1]
    if _is_author_folder(db, seg):
        return parent[:-(len(seg) + 1)] if "/" in parent else ""
    return parent


_TAG_PARTITION_STATE_LOCK = threading.Lock()


def _tag_partition_dirs() -> set:
    """曾绑定过的标签类别目录（含后来取消绑定/停用的）。

    普通整理不得把它们当成自动分区目标；保存绑定只更新这条规则，不移动文件。
    """
    out = set()
    try:
        p = Path(paths.user_data("tag_category_dirs.json"))
        if p.is_file():
            data = json.loads(p.read_text(encoding="utf-8") or "[]")
            if isinstance(data, list):
                out = {str(x).replace("\\", "/").strip("/")
                       for x in data if str(x).strip()}
    except Exception:
        pass
    return out


def _tag_partition_remember(dir_name) -> None:
    dn = str(dir_name or "").replace("\\", "/").strip("/")
    if not dn:
        return
    try:
        with _TAG_PARTITION_STATE_LOCK:
            dirs = _tag_partition_dirs()
            if dn in dirs:
                return
            dirs.add(dn)
            p = Path(paths.user_data("tag_category_dirs.json"))
            p.write_text(json.dumps(sorted(dirs), ensure_ascii=False, indent=2),
                         encoding="utf-8")
    except Exception:
        pass


def _normalize_tag_category_dir(raw, img_root) -> str:
    """校验标签类别绑定目录：只接受图库根内真实存在的相对目录；空 = 不绑定。"""
    dn = str(raw or "").strip()
    if not dn:
        return ""
    root = Path(img_root).resolve()
    cand = (root / dn.replace("\\", "/").strip("/")).resolve()
    if cand == root or root not in cand.parents or not cand.is_dir():
        raise ValueError("只支持图库目录下已存在的子文件夹")
    return cand.relative_to(root).as_posix()


def _tidy_expected_folder(db, meta, parent_prefix: str) -> "str | None":
    """算作品的期望作者文件夹 rel (与 parent_prefix 同级)。
    新结构  按作者聚合、作者内按来源分。
    - pixiv 作品 → 顶层夹「现用名_ID」(直接放顶层);
    - 外来源作品且作者已建档(数字 pixiv ID 或外来作者 local_xxx) → 顶层「作者名_ID」下的
      「站点@账号」子夹 (同一作者的 pixiv/twitter/bilibili 图都收进一个顶层, 不再散落);
      **单来源也一样建这层子夹** —— 否则夹名里看不出作品来自哪个站 ;
    - 外来源作品且**没有**作者 (未建档/未记录名字) → 平铺「站点@账号」(不臆造层级);
    - 账号为空 → 子夹/平铺用纯站点名 (如 bilibili);
    - 未知来源(other) / 无账号(未知作者) → 夹名加 `#...#` 包裹 
      未知来源 → `#其他来源#`; 真实来源无账号 → `#站点#` (与普通「站点@账号」区分开);
      不用下划线前缀的原因: 部分作者名本身就以下划线开头/包含 (如 `_LM7_`), `_` 前缀区分度不够;
    - 定位不到作者返回 None (交人工确认)。"""
    if not meta:
        return None
    src = str(meta.get("source") or "").strip()
    if src and src != "pixiv":
        acc = str(meta.get("source_author") or "").strip()
        # 未知来源 (other/其他来源/未知来源) → 基底「其他来源」; 否则用站点名
        base = "其他来源" if src.lower() in ("other", "其他来源", "未知来源") \
            else _sanitize_dir(src)
        site_fname = _sanitize_dir(f"{base}@{acc}") if acc else f"#{_sanitize_dir(base)}#"
        aid = str(meta.get("author_id") or "")
        # 外来源作品: 作者是 pixiv 用户(数字 id, 6-9 位) → 聚合到其 pixiv 顶层下的「站点@账号」子夹
        if aid.isdigit():
            a = db.get_author(aid)
            if a and str(a.get("name") or "").strip():
                top = _author_folder_name(db, aid, str(a["name"]))
                return f"{parent_prefix}/{top}/{site_fname}" if parent_prefix \
                    else f"{top}/{site_fname}"
        # 外来作者 (local_xxx) 已记录可读名字 → 顶层按作者名命名, 内部按来源分子夹:
        # 「作者名_local_xxx/站点@账号」(单来源、多来源一视同仁 —— 保证来源始终可见)
        if aid.startswith("local_"):
            a = db.get_author(aid)
            nm = str(a.get("name") or "").strip() if a else ""
            if nm and not _is_unreadable_name(nm):
                top = _author_folder_name(db, aid, nm)
                # **单来源也保留「站点@账号」子夹**。
                # 原来单来源直接平铺「作者名_local_xxx」, 结果夹名里完全看不出作品来自哪个站
                # (实测: `bilibili@Colorful辉色` 被搬成 `Colorful辉色_local_629de578ab2d`,
                # 来源信息丢失, 用户"看文件夹名不知道是 bili 的作品")。
                # 现在统一「顶层作者 / 内部按来源分」, 与多来源、以及 pixiv 作者夹里放
                # 「twitter@账号」子夹的规则完全一致。
                return f"{parent_prefix}/{top}/{site_fname}" if parent_prefix \
                    else f"{top}/{site_fname}"
        # 未记录名字的外来作者 / 无作者 → 平铺「站点@账号」(无账号 → `#站点#`)
        return f"{parent_prefix}/{site_fname}" if parent_prefix else site_fname
    # pixiv 作品: 顶层夹「现用名_ID」
    aid = str(meta.get("author_id") or "")
    if not aid or not aid.isdigit():
        return None
    a = db.get_author(aid)
    if not a or not str(a.get("name") or "").strip():
        return None
    fname = _author_folder_name(db, aid, str(a["name"]))
    return f"{parent_prefix}/{fname}" if parent_prefix else fname


def _tidy_build_plans(db, img_root: Path) -> list:
    """扫描图库生成规范化计划 (纯计算, 不移动任何文件)。
    返回 [{id, type, from, to, reason, files: [相对路径], auto}]。"""
    img_root = Path(img_root).resolve()
    plans = []
    _seq = [0]
    frozen = set()   # 作者归属有争议的文件夹: 冻结, 只出「待确认」, 等用户定完再动

    # 作者夹分类索引 (2026-11-18): 用户会把作者夹手工分到 X图 / 涩图 等子目录。
    # 同一作者已有分类夹时, 根目录里的同名作者夹必须跟着搬过去, 否则同一个人
    # 会在根目录和分类下各留一个夹 (实测就是这么分裂的)。
    _author_ids = {str(r[0]) for r in db.conn.execute("SELECT author_id FROM authors")}
    _author_parents = _collect_author_dir_parents(img_root, _author_ids)
    _section_dirs = _collect_section_dirs(img_root, _author_ids)
    _sections = {str(s["section_id"]): s for s in db.list_sections()}
    # 标签类别绑定目录只能走专用「预览应用目录」+ 勾选确认；普通整理不得把它们当成
    # 自动目标。把它们从作者夹/旧分类推断中排除，避免保存绑定或改排序后普通整理偷跑。
    try:
        _tag_bound_dirs = {
            str(c.get("dir_name") or "").replace("\\", "/").strip("/")
            for c in db.list_tag_categories() if c.get("dir_name")}
    except Exception:
        _tag_bound_dirs = set()
    _tag_bound_dirs |= _tag_partition_dirs()

    def _is_tag_bound_dir(rel) -> bool:
        rel = str(rel or "").replace("\\", "/").strip("/")
        return any(rel == d or rel.startswith(d + "/")
                   for d in _tag_bound_dirs if d)

    def _section_prefix(meta, fallback: str = "") -> str:
        """作品已有分类 → 用分类目录；否则跟随作者已有分类夹；再否则按规则/默认分类。"""
        aid = str((meta or {}).get("author_id") or "")
        sid = str((meta or {}).get("section_id") or "")
        if sid:
            sec = _sections.get(sid)
            if (sec and sec.get("dir_name")
                    and not _is_tag_bound_dir(sec["dir_name"])):
                return str(sec["dir_name"])
        r18 = (meta or {}).get("is_r18")
        picked = _pick_section_parent(_author_parents.get(aid, ()), r18) if aid else None
        if picked and not _is_tag_bound_dir(picked):
            return picked
        default = ""
        try:
            _d = db.section_dir_for_r18(r18)
            # 分类目录已存在才按默认分类搬；临时/空图库没有 X图/涩图 时保持根目录旧行为
            if _d and not _is_tag_bound_dir(_d) and (img_root / _d).is_dir():
                default = _d
        except Exception:
            default = ""
        default = default or _pick_default_section(_section_dirs, r18)
        if _is_tag_bound_dir(default):
            default = ""
        return default or fallback

    def _add(ptype, frm, to, reason, files, auto, **extra):
        # 同 (type, from, to) 合并 files (一夹多作品/多文件)
        for pl in plans:
            if (pl["type"], pl["from"], pl["to"]) == (ptype, frm, to):
                for f in files:
                    if f not in pl["files"]:
                        pl["files"].append(f)
                pl["auto"] = pl["auto"] and auto
                return
        _seq[0] += 1
        item = {"id": _seq[0], "type": ptype, "from": frm, "to": to,
                "reason": reason, "files": list(files), "auto": auto}
        item.update(extra)   # 供前端做逐项处理用的附加信息 (如作者争议的两边证据)
        plans.append(item)

    # ---- ① DB 页驱动: 按 (所在文件夹) 检查归属 ----
    from collections import defaultdict
    rows = db.conn.execute(
        "SELECT artwork_id, local_path FROM pages "
        "WHERE local_path IS NOT NULL AND local_path != '' "
        "  AND trashed_at IS NULL").fetchall()
    fgrp = defaultdict(lambda: defaultdict(list))  # {folder: {artwork: [rel]}}
    covered_files = set()
    for r in rows:
        rel = str(r["local_path"]).replace("\\", "/").strip("/")
        if not rel:
            continue
        folder = "/".join(rel.split("/")[:-1])
        fgrp[folder][str(r["artwork_id"])].append(rel)
        covered_files.add(rel)
    covered_folders = set(fgrp.keys())

    for folder, arts in fgrp.items():
        segs = [s for s in folder.split("/") if s]
        parent = "/".join(segs[:-1])
        base = segs[-1] if segs else ""
        # ①a 作者归属争议 → 「待确认」(单向闭环 用户→数据库→磁盘)。
        # 文件夹名里解析出的作者与 DB 记录不一致时**绝不自动改写数据库** —— 那是让数据库听
        # 磁盘的, 方向反了。只把两边证据摆出来交给用户判断; 用户定完作者(写入 DB)后, 下一次
        # 整理才由 DB 驱动去改磁盘。争议未决期间**整夹冻结**(不产生改名/归位/命名规范计划),
        # 否则先按 DB 改了磁盘、又反过来"印证"DB, 证据就没了。
        # 注意: 剥的是「结尾最后一个 _6-9位数字」, kase_22_43460823 → 名 kase_22 / pid 43460823,
        # 作者名里的 _22(2位) 绝不会被当成 pid。
        fm = re.search(r'_(\d{6,9})$', base) if base else None
        if fm:
            f_aid = fm.group(1)
            f_name = _sanitize_dir(base[:fm.start()])
            disputed = set()
            for art_id in sorted(arts):
                meta = db.get_artwork_metadata(art_id)
                if not meta:
                    continue
                m_aid = str(meta.get("author_id") or "")
                if m_aid == f_aid:
                    continue
                oa = db.get_author(m_aid) if m_aid else None
                db_nm = str(oa.get("name") or "").strip() if oa else ""
                # to 带上作品 ID: 一夹多件争议时各自成行 (不合并), 前端才好逐条处理
                _add("categorize", folder, f"(待确认) 作品 {art_id}",
                     f"作者归属存疑: 文件夹名显示「{f_name}」({f_aid}), "
                     f"数据库记录「{db_nm or '无'}」({m_aid or '无'}) —— "
                     f"请确认以哪边为准, 定好后再整理一次",
                     list(arts[art_id]), False,
                     artwork_id=art_id, claim_aid=f_aid, claim_name=f_name,
                     db_aid=m_aid, db_name=db_nm)
                disputed.add(art_id)
            if disputed:
                frozen.add(folder)
                continue
        active = dict(arts)
        if not active:
            continue
        # 单作者旧名/裸ID夹, 或单账号别名夹 (bili@→bilibili@、twi@→twitter@、GGAC@→ggac@)
        # → 整体改名 (规范名)。别名夹即使含同账号多来源 (如 twi@X 里混了 danbooru 文件)
        # 也整体改名, 跨来源文件随后由 move 计划按改名映射重定位搬出。
        author_ids = set()
        acct_set = set()
        for art_id in active:
            meta = db.get_artwork_metadata(art_id)
            if meta:
                aid = str(meta.get("author_id") or "")
                if aid:
                    author_ids.add(aid)
                if str(meta.get("source_author") or "").strip():
                    acct_set.add(str(meta["source_author"]).strip())
        meta0 = db.get_artwork_metadata(next(iter(active)))
        exp = None
        renameable = False
        if len(author_ids) == 1:
            aid0 = str(meta0.get("author_id") or "")
            # 根目录作者夹: 该作者在其他分类下已有夹 → 期望夹跨到分类下,
            # 这样下面的「同级改名」条件不成立, 改由逐作品归位搬过去。
            _e = _tidy_expected_folder(db, meta0, parent or _section_prefix(meta0, parent))
            # 只允许同级改名 (exp 的父级 == 当前夹父级)。pixiv 顶层夹里混外来源作品时
            # exp 是「夹/子夹」, 绝不能把顶层夹整体改名成子夹, 交给逐作品归位处理。
            if (_e and _e != folder
                    and "/".join(_e.split("/")[:-1]) == parent
                    and (base == aid0 or base.endswith(f"_{aid0}"))):
                exp, renameable = _e, True
        if not renameable and len(acct_set) == 1:
            _fa = parse_foreign_account(base)
            if _fa and next(iter(acct_set)) == _fa[1]:
                _exp_f = f"{_sanitize_dir(_fa[0])}@{_sanitize_dir(_fa[1])}"
                _e = f"{parent}/{_exp_f}" if parent else _exp_f
                if _e != folder:
                    exp, renameable = _e, True
        if renameable and exp:
            files = [f for fs in active.values() for f in fs]
            _add("rename", folder, exp,
                 f"作者文件夹名不规范: {base} → {exp.split('/')[-1]}",
                 files, True)
            continue
        # 逐作品归位 (已更正作者的作品跳过: 文件夹即正确)
        for art_id, files in active.items():
            meta = db.get_artwork_metadata(art_id)
            exp = None
            if meta:
                # 期望夹 prefix: parent 自己若是作者夹 (不论是本作品的作者、还是别人),
                # 先剥掉再拼本作品的作者夹 —— 否则会算出 `作者夹/作者夹` 的自我套娃
                _base = _tidy_parent_prefix(db, parent)
                # 根目录(或从根目录作者夹剥出来)的作者夹: 跟随该作者已有的分类夹
                if not _base:
                    _base = _section_prefix(meta, _base)
                exp = _tidy_expected_folder(db, meta, _base)
            if exp and exp != folder:
                _add("move", folder, exp,
                     f"作品 {art_id} 未放在作者文件夹 {exp.split('/')[-1]} 中, 归位",
                     files, True)
            elif not exp and folder == "":
                _add("categorize", "", "(待确认)",
                     f"根目录散件 (作品 {art_id}): 无作者信息, 无法自动归类, 需人工确认",
                     files, False)

    # ---- ② 磁盘驱动: DB 未登记页的文件夹/散件 ----
    rename_folders = {p["from"] for p in plans if p["type"] == "rename"}
    # ②a 未知文件夹: 形如 作者_数字 且 DB 有该作者 → 规范改名 (文件夹内无登记页)
    for d in sorted(img_root.rglob("*")):
        if not d.is_dir():
            continue
        rel = str(d.relative_to(img_root)).replace("\\", "/")
        if rel in covered_folders or rel in rename_folders:
            continue
        segs = [s for s in rel.split("/") if s]
        base = segs[-1]
        m = re.search(r'_(\d{6,9})$', base)
        if not m:
            continue
        aid = m.group(1)
        a = db.get_author(aid)
        if not a or not str(a.get("name") or "").strip():
            continue
        parent = "/".join(segs[:-1])
        fname = _author_folder_name(db, aid, str(a["name"]))
        if base != fname:
            _add("rename", rel, f"{parent}/{fname}" if parent else fname,
                 f"作者文件夹名不规范 (库内无登记页, 仅改名): {base} → {fname}",
                 [], True)
    # ②b 散落文件: 没被 ① 覆盖、且不在待改名文件夹里的
    unknown = defaultdict(list)  # {folder: [rel]}
    for p in sorted(img_root.rglob("*")):
        if not p.is_file() or p.suffix.lower() not in _TIDY_IMG_EXT:
            continue
        rel = str(p.relative_to(img_root)).replace("\\", "/")
        if rel in covered_files:
            continue
        segs = [s for s in rel.split("/") if s]
        folder = "/".join(segs[:-1])
        base = segs[-1]
        if folder in rename_folders or folder in frozen:
            continue  # 随文件夹改名一起, 或作者争议冻结中, 不单独计划
        nat = pixiv_natural_key(base)
        if nat:
            meta = db.get_artwork_metadata(nat[0])
            # 期望夹 = 「文件所在文件夹的父级」+ 作者夹名; 已在作者夹内(exp==folder)则不动
            parent_prefix = "/".join(segs[:-2])
            # 根目录散件: 跟随该作者已有的分类夹, 别在根目录另建一个
            if not parent_prefix:
                parent_prefix = _section_prefix(meta, parent_prefix) if meta else parent_prefix
            exp = _tidy_expected_folder(db, meta, parent_prefix) if meta else None
            if exp:
                if exp != folder:
                    _add("move", folder, exp,
                         f"文件 {base} 属于作品 {nat[0]}, 归位到作者文件夹",
                         [rel], True)
                continue  # pixiv 散件处理完 (含已在正确夹), 不再进 unknown
        fa = parse_foreign_account(base)
        if fa:
            fname = _sanitize_dir(f"{fa[0]}@{fa[1]}")
            parent_prefix = "/".join(segs[:-2])
            exp = f"{parent_prefix}/{fname}" if parent_prefix else fname
            if exp != folder:
                _add("move", folder, exp,
                     f"外来源文件 {base} 归类到 {fname}",
                     [rel], True)
            continue
        unknown[folder].append(rel)
    for folder, files in unknown.items():
        if folder == "":
            _add("categorize", "", "(待确认)",
                 "根目录散件: 无法自动定位归属, 需人工确认", files, False)
        else:
            _add("categorize", folder, "(待确认)",
                 f"文件夹 {folder} 无匹配作者/作品记录, 需人工确认", files, False)

    # ---- ③ 文件名规范化: 「乱码名」→ 统一可读名 ----
    # 原则: 图片名归用户/来源, 系统只在名字**毫无信息**时才动手,
    # 且必须出现在预览表里 (旧名 → 新名 + 理由), 看过再执行, 绝不静悄悄改。
    #   · pixiv 作品 → `{pid}_p{页码}.ext`（与下载命名一致, 也是对账的第一身份）
    #   · 非 pixiv 且原名是无信息串 → `{站点@账号}_{序号:03d}.ext`（不写作者名/不写假页码）
    #   · 名字本身可读（含中日文/英文单词/人名）→ 一律保留, 不把好名字改成差名字
    # 只处理已在正确文件夹内的登记页: 要搬的交给 move、要改夹名的随夹一起, 避免路径交叉。
    move_files = {f for pl in plans if pl["type"] == "move" for f in pl["files"]}
    names_by_folder = defaultdict(set)
    for rr in db.conn.execute(
            "SELECT local_path FROM pages WHERE local_path IS NOT NULL "
            "  AND local_path != '' AND trashed_at IS NULL"):
        rel0 = str(rr[0]).replace("\\", "/")
        names_by_folder["/".join(rel0.split("/")[:-1])].add(rel0.split("/")[-1].lower())

    def _free(folder: str, name: str) -> str:
        """同夹内不撞名: 撞了就加 (2)(3)，与合并的命名策略一致, 绝不覆盖已有文件。"""
        if name.lower() not in names_by_folder[folder]:
            names_by_folder[folder].add(name.lower())
            return name
        _st, _su = Path(name).stem, Path(name).suffix
        k = 2
        while f"{_st} ({k}){_su}".lower() in names_by_folder[folder]:
            k += 1
        cand = f"{_st} ({k}){_su}"
        names_by_folder[folder].add(cand.lower())
        return cand

    _seq_of = defaultdict(int)
    for r in db.conn.execute(
            "SELECT p.artwork_id, p.page_num, p.local_path, a.source, a.source_author "
            "  FROM pages p JOIN artworks a ON a.artwork_id = p.artwork_id "
            " WHERE p.local_path IS NOT NULL AND p.local_path != '' "
            "   AND p.trashed_at IS NULL "
            " ORDER BY p.artwork_id, p.page_num"):
        rel = str(r["local_path"]).replace("\\", "/")
        if rel in move_files:
            continue
        folder = "/".join(rel.split("/")[:-1])
        if folder in rename_folders or folder in frozen:
            continue
        base = rel.split("/")[-1]
        aid = str(r["artwork_id"])
        try:
            page = int(r["page_num"])
        except (TypeError, ValueError):
            page = 0
        ext = Path(base).suffix.lower() or ".jpg"
        stem0 = Path(base).stem
        # ① 放大版特殊格式 (waifu2x / w2x): 放大标记必须保留, 只把写法拉齐;
        #    这一支优先于 pixiv 自然键判断 —— 否则带自然键的放大版会被当成"已有自然键"跳过。
        _wm = _WAIFU_TAIL_RE.search(stem0)
        if _wm and _wm.start() > 0:
            want = f"{stem0[:_wm.start()]}{_normalize_waifu_tail(stem0[_wm.start():])}{ext}"
        elif aid.isdigit():
            # 名字里已经带该作品的自然键 (含裸 ID / 带 `_waifu2x...` 之类后缀) → 不动:
            # 后缀本身是信息(放大工具/倍率), 名字也不算乱码, 没必要churn一堆文件。
            _nat = pixiv_natural_key(base)
            if _nat and _nat[0] == aid:
                continue
            want = f"{aid}_p{page}{ext}"
        elif _is_meaningless_filename(stem0):
            # 非 pixiv 乱码名 → `{站点@账号}_{序号}.ext` (2026-09-14 定案):
            # **不写作者名** —— 作者名归数据库管; 一旦写进文件名就会被"可读名一律不动"永久
            # 固化, 之后作者改名/更正都纠正不回来。也不写 `_p{页码}`: 非 pixiv 没有页序, 恒为假 p0。
            # 序号按作品 ID 排序生成(与遍历顺序一致), 可重现、不随扫描抖动。
            _seq_of[folder] += 1
            _src = str(r["source"] or "").strip()
            acc = str(r["source_author"] or "").strip()
            site = "其他来源" if _src.lower() in ("other", "其他来源", "未知来源") \
                else (_src or "未署名")
            who = _sanitize_dir(f"{site}@{acc}") if acc else _sanitize_dir(site)
            want = f"{who}_{_seq_of[folder]:03d}{ext}"
        else:
            continue
        if want == base:
            continue
        want = _free(folder, want)
        _add("filrename", rel, f"{folder}/{want}" if folder else want,
             f"文件名不规范: {base} → {want}", [rel], True)

    # ---- ④ 清理空夹: 真·空目录 + 本轮移动后预计搬空的源目录 ----
    # 两个来源都在同一次整理里收尾, 用户不用再点第二次:
    #   a) 当前就已经真正空的目录 (任何文件都不含);
    #   b) 本轮 move 把文件全部搬走后才会空的源目录 (预览标「预计搬空」)。
    # 只列**最上层**那一处; 执行阶段由深到浅逐个 os.rmdir (绝不 rmtree),
    # 目录里只要有任意文件 (含 PSD/TXT/隐藏文件/Thumbs.db/失败残留) 就保留。
    # ⚠ 安全: 本次整理会 move 进去的目标夹及其上级**绝不能**列成待清理目录 ——
    # 否则「先移入、后清空夹」会把刚移进去的文件删掉 (2026-11-18 事故)。
    _move_targets = {str(p.get("to") or "") for p in plans
                     if p["type"] == "move" and p.get("to")}

    def _will_receive_files(rel: str) -> bool:
        return any(rel == t or t.startswith(rel + "/") for t in _move_targets)

    def _candidate_ok(rel: str) -> bool:
        return bool(rel) and rel not in frozen and not _will_receive_files(rel)

    # a) 当前真·空目录 (只下探仍含文件的夹, 空的整棵交给执行阶段逐级 rmdir)
    _empty_top = []
    _todo = [img_root]
    while _todo:
        _d = _todo.pop()
        try:
            _subs = sorted([x for x in _d.iterdir() if x.is_dir()])
        except OSError:
            continue
        for _s in _subs:
            _rel = str(_s.relative_to(img_root)).replace("\\", "/")
            if not _candidate_ok(_rel):
                continue        # 冻结夹 / move 目标夹(含上级) 一个指头都不碰
            if _tidy_dir_is_disposable(_s):
                _empty_top.append(_rel)
            else:
                _todo.append(_s)

    # b) 本轮 move 之后会搬空的源目录 (含各级上级)
    _move_src_files = {f for p in plans if p["type"] == "move" for f in p["files"]}

    def _will_empty_after_move(rel: str) -> bool:
        """rel 目录(含子树)里的每个文件都在本轮 move 的源文件里 → 搬完就空。
        只按文件判断; 空子目录不影响 (执行阶段由深到浅 rmdir)。"""
        d = img_root / rel
        if not d.is_dir():
            return False
        for f in d.rglob("*"):
            if not f.is_file():
                continue
            fr = str(f.relative_to(img_root)).replace("\\", "/")
            if fr not in _move_src_files:
                return False
        return True

    _move_src_dirs = set()
    for p in plans:
        if p["type"] != "move":
            continue
        frm = str(p.get("from") or "")
        if not frm:
            continue
        segs = frm.split("/")
        for i in range(1, len(segs) + 1):
            rel = "/".join(segs[:i])
            if _candidate_ok(rel):
                _move_src_dirs.add(rel)
    _planned_empty = {rel for rel in _move_src_dirs if _will_empty_after_move(rel)}

    # 只留最上层: 上级会被清掉时, 子目录随它一起由深到浅收尾
    _tops = []
    for rel in sorted(set(_empty_top) | _planned_empty,
                      key=lambda x: (x.count("/"), x)):
        if any(rel == t or rel.startswith(t + "/") for t in _tops):
            continue
        _tops.append(rel)
    for rel in _tops:
        if rel in _planned_empty and rel not in _empty_top:
            _add("rmdir", rel, "(删除)",
                 f"本轮移动后预计搬空: {rel}（执行时确认真正为空才删）",
                 [], True, planned=True)
        else:
            _add("rmdir", rel, "(删除)",
                 f"空文件夹: {rel}（没有任何文件）", [], True)

    # ---- ⑤ 目标冲突: 预览时就标出来, 执行时跳过并要求重新预览 ----
    for p in plans:
        try:
            if p["type"] == "move":
                dsts = [img_root / p["to"] / Path(f).name for f in p["files"]]
            elif p["type"] == "filrename":
                dsts = [img_root / p["to"]]
            elif p["type"] == "rename":
                src = img_root / p["from"]
                dst = img_root / p["to"]
                if (dst.exists()
                        and os.path.normcase(str(dst)) != os.path.normcase(str(src))):
                    p["conflict"] = 1
                    p["reason"] += "（⚠ 目标已存在，执行时会跳过）"
                continue
            else:
                continue
            _hit = [d for d in dsts if d.exists()]
            if _hit:
                p["conflict"] = len(_hit)
                p["reason"] += f"（⚠ 目标已存在 {len(_hit)} 个，执行时会跳过）"
        except OSError:
            continue

    # ---- ⑥ 稳定标识 + 源文件状态快照 ----
    # id 只是本次列表序号: 新增一个无关计划会让后面所有 id 后移, 不能用它匹配用户确认项。
    # key 由内容决定 (type|from|to, 同键计划本就会被 _add 合并), 列表变化不影响。
    # sources 记录每个源文件的 size/mtime_ns: 预览后同路径替换 (即使同名同大小) 也能识别。
    # 两个值都以字符串跨 JSON: mtime_ns 是纳秒级大整数 (超过 JS 2^53), 数字会被浏览器
    # JSON.parse 变成双精度, 未变化的文件也会被误判成「已被修改」; size 一并字符串化,
    # 让快照字段类型稳定、比较只做字符串相等。
    for p in plans:
        p["key"] = f"{p['type']}|{p['from']}|{p['to']}"
        _stats = []
        for _f in p["files"]:
            try:
                _st = (img_root / _f).stat()
                _stats.append({"path": _f, "size": str(int(_st.st_size)),
                               "mtime_ns": str(int(_st.st_mtime_ns))})
            except OSError:
                _stats.append({"path": _f, "size": None, "mtime_ns": None})
        p["sources"] = _stats
    return plans


def _tidy_apply_plans(db, img_root: Path,
                      plan_ids: "list[int] | None" = None,
                      expected: "list[dict] | None" = None,
                      progress_cb=None) -> dict:
    """执行整理计划: 先文件夹改名, 再逐文件移动, 再文件名规范化, 最后清空夹;
    同步 pages.local_path。只执行 auto 计划 (categorize/待确认 永不自动执行)。

    expected: 前端预览时的计划快照 [{id,key,type,from,to,files,sources}]。
    传入时按稳定 key 匹配 (列表序号变化不影响), 并核对 files 与源文件 size/mtime_ns;
    计划已消失或内容/文件状态变化 → 记入 stale, 不执行该项, 提示用户重新预览。
    旧快照无 key/sources 时退回按 id/files 匹配 (兼容)。
    返回 {renamed, moved, filenamed, rmdirs, rmdir_kept, failed, stale, db_failed}。
    db_failed: 磁盘已移动/改名但写库失败 [{old,new,stage,error}], 供定向补写索引。"""
    plans = _tidy_build_plans(db, img_root)
    stale = []
    if expected:
        by_key = {p.get("key"): p for p in plans}
        by_id = {int(p["id"]): p for p in plans}

        def _sources_same(exp: list, cur: list) -> bool:
            """源文件状态是否一致。旧快照没有 sources → 不拦 (兼容)。"""
            if not exp:
                return True
            if len(exp) != len(cur or []):
                return False
            _e = sorted(exp, key=lambda x: str(x.get("path") or ""))
            _c = sorted(cur or [], key=lambda x: str(x.get("path") or ""))
            return all(
                str(a.get("path")) == str(b.get("path"))
                and str(a.get("size")) == str(b.get("size"))
                and str(a.get("mtime_ns")) == str(b.get("mtime_ns"))
                for a, b in zip(_e, _c))

        matched = []
        for e in expected:
            if e.get("id") is None and not e.get("key"):
                continue
            p = (by_key.get(e.get("key")) if e.get("key")
                 else by_id.get(int(e["id"])))
            if not p:
                stale.append(f"{e.get('from') or '（根目录）'} → {e.get('to') or ''}: "
                             "预览中的计划已不存在")
                continue
            if (str(p["type"]) != str(e.get("type"))
                    or str(p["from"]) != str(e.get("from"))
                    or str(p["to"]) != str(e.get("to"))
                    or set(p["files"]) != set(e.get("files") or [])):
                stale.append(f"{e.get('from') or '（根目录）'} → {e.get('to') or ''}: "
                             "预览后状态已变化")
                continue
            if not _sources_same(e.get("sources") or [], p.get("sources") or []):
                stale.append(f"{e.get('from') or '（根目录）'} → {e.get('to') or ''}: "
                             "源文件在预览后已被替换或修改")
                continue
            matched.append(p)
        # expected 本身就是用户确认的范围; 不再按本次重新生成后的 id 过滤 (id 会因新计划后移)
        plans = matched
    elif plan_ids is not None:
        want = {int(x) for x in plan_ids}
        plans = [p for p in plans if p["id"] in want]
    # 安全: 只执行 auto 计划 (改/移有据可依); categorize(待确认) 只展示, 永不自动执行
    plans = [p for p in plans if p["auto"]]
    img_root = Path(img_root).resolve()
    exec_plans = [p for p in plans if p["type"] != "rmdir"]
    rmdir_plans = [p for p in plans if p["type"] == "rmdir"]
    exec_total = len(exec_plans)
    _exec_done = [0]

    def _emit(stage: str, done: int, total: int, rmdir: bool = False) -> None:
        """执行进度: 分母是本次确认且匹配到的计划数; 空目录阶段单独计数。"""
        if progress_cb is None:
            return
        try:
            progress_cb({"stage": stage, "done": done, "total": total,
                         "rmdir": bool(rmdir)})
        except Exception:
            pass

    def _tick() -> None:
        _exec_done[0] += 1
        _emit("执行整理", _exec_done[0], exec_total)

    _emit("执行整理", 0, exec_total)
    renamed = moved = filenamed = 0
    failed = []
    db_failed = []

    def _db_fail(old: str, new: str, stage: str, err: str = "") -> None:
        db_failed.append({"old": old, "new": new, "stage": stage,
                          "error": str(err).splitlines()[0] if err else ""})

    # ① 文件夹改名 (先做, 让后续移动路径不再变) + 记录改名映射 (move 源被改名后按映射重定位)
    rename_map = {}
    for p in plans:
        if p["type"] != "rename":
            continue
        try:
            src = img_root / p["from"]
            dst = img_root / p["to"]
            if not src.is_dir():
                stale.append(f"{p['from']} → {p['to']}: 源文件夹已不存在")
                continue
            if dst.exists():
                # NTFS 大小写不敏感: dst 与 src 仅大小写不同 = 同一个夹, 允许改名 (规范化大小写,
                # 如 GGAC@毒瘤 → ggac@毒瘤); 否则是真冲突, 跳过
                if os.path.normcase(str(dst)) != os.path.normcase(str(src)):
                    stale.append(f"{p['from']} → {p['to']}: 目标已存在，跳过")
                    continue
            try:
                dst.parent.mkdir(parents=True, exist_ok=True)
                src.rename(dst)
                renamed += 1
                rename_map[p["from"]] = p["to"]
            except Exception as e:
                failed.append(f"{p['from']} → {p['to']}: {str(e).splitlines()[0]}")
                continue
            # 磁盘已改名; 写库单独兜底, 失败记录旧路径/新路径/阶段, 便于定向补写
            try:
                db.rewrite_page_path_prefix(p["from"], p["to"])
            except Exception as e:
                _db_fail(p["from"], p["to"], "rewrite_page_path_prefix", str(e))
            try:
                db.refresh_ext_titles()  # 文件夹整体改名 → 外来作品标题里的路径同步刷新
            except Exception as e:
                _db_fail(p["from"], p["to"], "refresh_ext_titles", str(e))
        finally:
            _tick()
    # ② 逐文件移动
    for p in plans:
        if p["type"] != "move":
            continue
        for rel in p["files"]:
            src = img_root / rel
            if not src.is_file():
                # 文件所在文件夹已被整体改名 (如 twi@X → twitter@X) → 按改名映射重定位源
                alt = rel
                for _old, _new in rename_map.items():
                    if rel.startswith(_old + "/"):
                        alt = _new + rel[len(_old):]
                        break
                if alt != rel:
                    rel = alt
                    src = img_root / alt
            if not src.is_file():
                stale.append(f"{rel}: 源文件已不存在")
                continue
            dst = img_root / p["to"] / src.name
            if dst.exists():
                stale.append(f"{rel} → {p['to']}/{src.name}: 目标已存在，跳过")
                continue
            try:
                (img_root / p["to"]).mkdir(parents=True, exist_ok=True)
                src.rename(dst)
                moved += 1
            except Exception as e:
                failed.append(f"{rel}: {str(e).splitlines()[0]}")
                continue
            new_rel = f"{p['to']}/{src.name}"
            if rel != new_rel:
                try:
                    if not db.relink_page_path(rel, new_rel):
                        _db_fail(rel, new_rel, "relink_page_path",
                                 "数据库里没有匹配的旧路径")
                except Exception as e:
                    _db_fail(rel, new_rel, "relink_page_path", str(e))
        _tick()
    # ③ 文件名规范化 (已在正确文件夹内 → 原地改名 + 同步 DB 路径; 目标已存在则跳过, 绝不覆盖)
    for p in plans:
        if p["type"] != "filrename":
            continue
        for rel in p["files"]:
            src = img_root / rel
            if not src.is_file():
                stale.append(f"{rel}: 源文件已不存在")
                continue
            dst = img_root / p["to"]
            if dst.exists():
                stale.append(f"{rel} → {p['to']}: 目标已存在，跳过")
                continue
            try:
                dst.parent.mkdir(parents=True, exist_ok=True)
                src.rename(dst)
                filenamed += 1
            except Exception as e:
                failed.append(f"{rel}: {str(e).splitlines()[0]}")
                continue
            try:
                if not db.relink_page_path(rel, p["to"]):   # 内含 ext_ 标题刷新
                    _db_fail(rel, p["to"], "relink_page_path",
                             "数据库里没有匹配的旧路径")
            except Exception as e:
                _db_fail(rel, p["to"], "relink_page_path", str(e))
        _tick()
    # ④ 清理空夹: 由深到浅逐级 os.rmdir (绝不 rmtree); 有任意文件就保留
    rmdirs = 0
    rmdir_kept = 0
    rmdir_total = len(rmdir_plans)
    rmdir_done = 0
    if rmdir_total:
        _emit("清理空目录", 0, rmdir_total, rmdir=True)
    for _p in sorted(rmdir_plans, key=lambda x: -x["from"].count("/")):
        try:
            _d = img_root / _p["from"]
            if not _d.is_dir():
                continue
            _dirs = [_d] + [x for x in _d.rglob("*") if x.is_dir()]
            _dirs.sort(key=lambda x: len(x.parts), reverse=True)
            for _sub in _dirs:
                try:
                    os.rmdir(str(_sub))
                except OSError:
                    continue    # 非真空/被占用/已不存在 → 保留, 绝不强删
            if not _d.exists():
                rmdirs += 1
            else:
                rmdir_kept += 1
                stale.append(f"{_p['from']}: 目录已不再为空（或无法删除），已保留")
        finally:
            rmdir_done += 1
            _emit("清理空目录", rmdir_done, rmdir_total, rmdir=True)
    # ⑤ (已移除) 旧「作者更正」执行段: 曾用文件夹名解析出的作者**无条件覆盖** DB。
    # 数据只能「用户 → 数据库 → 磁盘」单向流动, 检测到磁盘与 DB 不一致时
    # 由 ①a 生成「待确认」项交给用户判断, 绝不自动改写数据库。
    return {"renamed": renamed, "moved": moved, "filenamed": filenamed,
            "rmdirs": rmdirs, "rmdir_kept": rmdir_kept,
            "failed": failed, "stale": stale, "db_failed": db_failed}


# ===================== 标签类别应用绑定目录（2026-12-01） =====================
# 与「整理文件夹」共用作者/来源子目录规则，但目标分区由标签类别绑定目录决定：
#   目标 = 类别目录 / 作者夹 / 来源子夹（_tidy_expected_folder）。
# 预览与执行都重新计算，并用快照核对绑定、排序、标签命中和文件指纹。

_TAG_APPLY_STATE_LOCK = threading.Lock()


def _tag_apply_path_key(raw) -> str:
    text = str(raw or "").strip()
    if not text:
        return ""
    try:
        text = str(Path(text).resolve())
    except OSError:
        pass
    return text.replace("\\", "/").lower()


def _tag_apply_is_reparse(path) -> bool:
    """软链接、目录联接或 Windows 其他重解析点。"""
    try:
        if path.is_symlink() or (hasattr(path, "is_junction") and path.is_junction()):
            return True
    except OSError:
        return False
    try:
        st = os.lstat(path)
        return bool(getattr(st, "st_file_attributes", 0) & 0x400)
    except OSError:
        return False


def _tag_apply_reparse_between(root, path) -> bool:
    """root 到 path 的已有组件中是否有软链接/联接/重解析点。

    必须按**词法路径**逐级检查；Path.resolve() 会把联接替换成真实目标，
    从而漏掉联接本身。
    """
    root = Path(root).resolve()
    p = Path(path)
    if not p.is_absolute():
        p = root / p
    try:
        rel = p.relative_to(root)
    except ValueError:
        try:
            rel = Path(os.path.relpath(str(p), str(root)))
        except ValueError:
            return True
        if rel.parts and rel.parts[0] == "..":
            return True
    cur = root
    for part in rel.parts:
        if part in ("", "."):
            continue
        cur = cur / part
        if _tag_apply_is_reparse(cur):
            return True
        if not cur.exists():
            break
    try:
        rp = p.resolve()
    except OSError:
        return True
    return rp != root and root not in rp.parents


def _tag_apply_resolve(img_root, raw):
    """图库内相对/绝对路径 → (绝对 Path, 相对路径)；越界、链接/联接一律拒绝。"""
    text = str(raw or "").strip()
    if not text:
        return None
    p = Path(text)
    if not p.is_absolute():
        p = Path(img_root) / text
    try:
        if p.is_symlink() or (hasattr(p, "is_junction") and p.is_junction()):
            return None
        rp = p.resolve()
    except OSError:
        return None
    root = Path(img_root).resolve()
    if rp == root or root not in rp.parents:
        return None
    if _tag_apply_reparse_between(root, p):
        return None
    return rp, str(rp.relative_to(root)).replace("\\", "/")


def _tag_apply_file_md5(path) -> str:
    h = hashlib.md5()
    try:
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(1024 * 1024), b""):
                h.update(chunk)
        return h.hexdigest()
    except OSError:
        return ""


def _tag_apply_target_ok(img_root, category_dir: str, target: str) -> str:
    """目标必须仍在已确认绑定目录的真实路径内，且路径祖先无链接/联接。"""
    target = str(target or "").replace("\\", "/").strip("/")
    category_dir = str(category_dir or "").replace("\\", "/").strip("/")
    if not target or not category_dir:
        return ""
    if target != category_dir and not target.startswith(category_dir + "/"):
        return ""
    root = Path(img_root).resolve()
    cat_abs = root / category_dir
    if not cat_abs.is_dir():
        return ""
    target_abs = root / target
    # 页面/目标任一已有祖先含软链接、目录联接或其他重解析点 → 不搬
    if _tag_apply_reparse_between(root, target_abs):
        return ""
    try:
        cat_real = cat_abs.resolve()
    except OSError:
        return ""
    if cat_real == root or root not in cat_real.parents:
        return ""
    # 取目标路径最深已存在祖先，拼出未来真实路径，再核对仍在绑定真实路径内
    cur = target_abs
    while not cur.exists() and cur.parent != cur:
        cur = cur.parent
    try:
        cur_real = cur.resolve()
        future = cur_real / target_abs.relative_to(cur)
    except (OSError, ValueError):
        return ""
    if future != cat_real and cat_real not in future.parents:
        return ""
    return target


def _tag_apply_current_wallpaper_key() -> str:
    """真实当前桌面壁纸的路径 key；历史使用记录不在此列。"""
    try:
        cur = wallpaper_file()
        return _tag_apply_path_key(cur) if cur else ""
    except Exception:
        return ""


def _tag_apply_registrations(db, img_root) -> dict:
    """所有页登记的源文件 → [(作品, 页号, 原路径)]，用于识别共享/多重登记。

    路径按 resolve 后比较，覆盖大小写、斜杠、相对/绝对等等价写法。
    """
    reg = {}
    try:
        rows = db.conn.execute(
            "SELECT artwork_id, page_num, local_path FROM pages "
            "WHERE local_path IS NOT NULL AND local_path != ''").fetchall()
    except Exception:
        return reg
    for r in rows:
        raw = str(r["local_path"] or "").strip()
        if not raw:
            continue
        resolved = _tag_apply_resolve(img_root, raw)
        key = _tag_apply_path_key(resolved[0]) if resolved else _tag_apply_path_key(raw)
        if key:
            reg.setdefault(key, []).append(
                (str(r["artwork_id"]), r["page_num"], raw))
    return reg


def _tag_category_preview(db, img_root, category_id: str) -> dict:
    """预览某标签类别已有作品的应用目录结果（不移动任何文件）。"""
    root = Path(img_root).resolve()
    cid = str(category_id or "").strip()
    row = db.conn.execute(
        "SELECT category_id, name, dir_name, sort_order, status "
        "  FROM tag_categories WHERE category_id=?", (cid,)).fetchone()
    if not row:
        raise ValueError("标签类别不存在")
    cat = dict(row)
    if str(cat.get("status") or "") != "active":
        raise ValueError("该标签类别已停用，不参与目录应用")
    dir_rel = _normalize_tag_category_dir(cat.get("dir_name"), root)
    if not dir_rel:
        raise ValueError("该标签类别还没有绑定文件夹")

    matches = {}
    for r in db.conn.execute(
            "SELECT at.artwork_id, c.category_id, c.name AS category_name, "
            "       c.dir_name, c.sort_order, t.tag_id, t.tag_name "
            "  FROM artwork_tags at "
            "  JOIN category_tags ct ON ct.tag_id=at.tag_id "
            "  JOIN tag_categories c ON c.category_id=ct.category_id "
            "  JOIN tags t ON t.tag_id=at.tag_id "
            " WHERE at.artwork_id IN ("
            "       SELECT at2.artwork_id FROM artwork_tags at2 "
            "         JOIN category_tags ct2 ON ct2.tag_id=at2.tag_id "
            "         JOIN tags t2 ON t2.tag_id=at2.tag_id "
            "        WHERE ct2.category_id=? AND t2.status='active') "
            "   AND c.dir_name<>'' AND c.status='active' AND t.status='active' "
            " ORDER BY at.artwork_id, c.sort_order, c.category_id, t.tag_name",
            (cid,)).fetchall():
        aid = str(r["artwork_id"])
        m = matches.setdefault(aid, {"cats": {}, "selected_tags": [],
                                     "selected_tag_ids": []})
        cid2 = str(r["category_id"])
        c = m["cats"].get(cid2)
        if c is None:
            c = {"category_id": cid2, "name": str(r["category_name"] or ""),
                 "dir": str(r["dir_name"] or ""),
                 "sort_order": int(r["sort_order"] or 0), "tags": [],
                 "tag_ids": []}
            m["cats"][cid2] = c
        tag_name = str(r["tag_name"] or "")
        tag_id = int(r["tag_id"] or 0)
        if tag_name and tag_name not in c["tags"]:
            c["tags"].append(tag_name)
        if tag_id and tag_id not in c["tag_ids"]:
            c["tag_ids"].append(tag_id)
        if cid2 == cid and tag_name and tag_name not in m["selected_tags"]:
            m["selected_tags"].append(tag_name)
        if cid2 == cid and tag_id and tag_id not in m["selected_tag_ids"]:
            m["selected_tag_ids"].append(tag_id)

    cand_sql = ("SELECT DISTINCT at.artwork_id FROM artwork_tags at "
                "JOIN category_tags ct ON ct.tag_id=at.tag_id "
                "JOIN tags t ON t.tag_id=at.tag_id "
                "WHERE ct.category_id=? AND t.status='active'")
    meta_rows = db.conn.execute(
        "SELECT a.*, au.name AS author_name FROM artworks a "
        "LEFT JOIN authors au ON au.author_id=a.author_id "
        "WHERE a.artwork_id IN (" + cand_sql + ")", (cid,)).fetchall()
    metas = {str(r["artwork_id"]): dict(r) for r in meta_rows}
    page_rows = db.conn.execute(
        "SELECT p.artwork_id, p.page_num, p.local_path, p.trashed_at, p.pending_recycle "
        "  FROM pages p WHERE p.artwork_id IN (" + cand_sql + ") "
        " ORDER BY p.artwork_id, p.page_num", (cid,)).fetchall()
    pages = {}
    for r in page_rows:
        pages.setdefault(str(r["artwork_id"]), []).append(dict(r))
    current_key = _tag_apply_current_wallpaper_key()
    reg_map = _tag_apply_registrations(db, root)

    items = []
    for aid in sorted(matches):
        meta = metas.get(aid)
        m = matches[aid]
        cats = list(m["cats"].values())
        winner = cats[0]
        item = {
            "artwork_id": aid,
            "title": str((meta or {}).get("title") or f"作品 {aid}"),
            "author_id": str((meta or {}).get("author_id") or ""),
            "author_name": str((meta or {}).get("author_name") or ""),
            "source": str((meta or {}).get("source") or ""),
            "status": "pending",
            "reason": "",
            "selectable": False,
            "winner_category_id": winner["category_id"],
            "winner_name": winner["name"],
            "winner_dir": winner["dir"],
            "winner_tags": winner["tags"],
            "winner_tag_ids": winner["tag_ids"],
            "matched_tags": m["selected_tags"],
            "matched_tag_ids": m["selected_tag_ids"],
            "sort_order": winner["sort_order"],
            "category_dir": dir_rel,
            "target": "",
            "source_dirs": [],
            "image_count": 0,
            "bytes": 0,
            "files": [],
        }
        if not meta:
            item["reason"] = "作品记录缺失"
        elif str(meta.get("trashed_at") or ""):
            item["reason"] = "作品已在回收站，保留原址"
        elif str(meta.get("deleted_at") or ""):
            item["reason"] = "作品页已失效，保留原址"
        elif winner["category_id"] != cid:
            item["status"] = "other"
            item["reason"] = f"命中更高优先级类别「{winner['name']}」"
            if meta and winner["dir"]:
                wt = _tidy_expected_folder(db, meta, winner["dir"])
                if wt:
                    item["target"] = wt
        else:
            page_list = pages.get(aid, [])
            if any(str(p.get("trashed_at") or "") for p in page_list):
                item["reason"] = "含回收站页，整件作品保留原址"
            elif any(str(p.get("pending_recycle") or "") for p in page_list):
                item["reason"] = "有待回收旧版本，整件作品保留原址"
            else:
                files = []
                for p in page_list:
                    raw = str(p.get("local_path") or "").strip()
                    if not raw:
                        continue
                    resolved = _tag_apply_resolve(root, raw)
                    if not resolved:
                        item["reason"] = f"路径不在图库根内或为链接: {raw}"
                        break
                    abs_p, rel = resolved
                    if not abs_p.is_file():
                        item["reason"] = f"文件缺失: {rel}"
                        break
                    try:
                        st = abs_p.stat()
                    except OSError:
                        item["reason"] = f"文件不可读: {rel}"
                        break
                    file_key = _tag_apply_path_key(abs_p)
                    regs = reg_map.get(file_key) or []
                    others = [x for x in regs
                              if not (str(x[0]) == aid
                                      and str(x[1]) == str(p.get("page_num")))]
                    if len(regs) > 1 or others:
                        refs = "、".join(f"{x[0]}/p{x[1]}" for x in regs[:4])
                        item["status"] = "conflict"
                        item["reason"] = f"同一文件被多个作品/页登记：{refs}"
                        break
                    if current_key and file_key == current_key:
                        item["reason"] = "当前桌面正在使用该作品的文件"
                        break
                    files.append({
                        "page_num": int(p.get("page_num") or 0),
                        "from": rel, "abs": str(abs_p),
                        "size": str(int(st.st_size)),
                        "mtime_ns": str(int(st.st_mtime_ns)),
                        "md5": _tag_apply_file_md5(abs_p),
                    })
                if not item["reason"]:
                    if not files:
                        item["reason"] = "没有可用的已登记文件"
                    else:
                        dirs = sorted({"/".join(f["from"].split("/")[:-1])
                                       for f in files})
                        item["source_dirs"] = dirs
                        if len(dirs) != 1:
                            item["reason"] = "文件分布在多个目录，路径不明确"
                        else:
                            target = _tidy_expected_folder(db, meta, dir_rel)
                            target = _tag_apply_target_ok(root, dir_rel, target)
                            if not target:
                                item["reason"] = (
                                    "目标目录越界或含软链接/目录联接，保留原址")
                            else:
                                item["target"] = target
                                item["image_count"] = len(files)
                                item["bytes"] = sum(int(f["size"]) for f in files)
                                src_dir = dirs[0]
                                if src_dir == target:
                                    item["status"] = "already"
                                    item["reason"] = "已在目标目录"
                                    item["files"] = [
                                        {k: f[k] for k in
                                         ("page_num", "from", "size", "mtime_ns",
                                          "md5")}
                                        for f in files]
                                else:
                                    conflicts = []
                                    out_files = []
                                    for f in files:
                                        name = f["from"].split("/")[-1]
                                        to = f"{target}/{name}"
                                        dst = root / target / name
                                        try:
                                            if dst.exists():
                                                if dst.is_dir():
                                                    conflicts.append(f"{to} 已是目录")
                                                elif (dst.stat().st_size == int(f["size"])
                                                      and _tag_apply_file_md5(dst)
                                                      == f.get("md5")):
                                                    conflicts.append(
                                                        f"{to} 已有同字节副本")
                                                else:
                                                    conflicts.append(f"{to} 已存在")
                                        except OSError:
                                            conflicts.append(f"{to} 无法检查")
                                        out_files.append({
                                            "page_num": f["page_num"],
                                            "from": f["from"], "to": to,
                                            "size": f["size"],
                                            "mtime_ns": f["mtime_ns"],
                                            "md5": f["md5"],
                                        })
                                    item["files"] = out_files
                                    if conflicts:
                                        item["status"] = "conflict"
                                        item["reason"] = "；".join(conflicts[:3]) + (
                                            f"（共 {len(conflicts)} 处）"
                                            if len(conflicts) > 3 else "")
                                    else:
                                        item["status"] = "move"
                                        item["reason"] = "待移动到类别目录"
                                        item["selectable"] = True

        if item["status"] == "move":
            item["reason"] = (f"待移动 · 命中标签 {('、'.join(item['matched_tags']) or '—')}"
                              f" · 优先级 {item['sort_order']}")
        items.append(item)

    order = {"move": 0, "already": 1, "other": 2, "pending": 3, "conflict": 4}
    items.sort(key=lambda x: (order.get(x["status"], 9), x["artwork_id"]))
    counts = {k: sum(1 for x in items if x["status"] == k)
              for k in order}
    move_items = [x for x in items if x["status"] == "move"]
    return {
        "category": {"category_id": cid, "name": str(cat.get("name") or ""),
                     "dir_name": dir_rel,
                     "sort_order": int(cat.get("sort_order") or 0)},
        "counts": counts,
        "scope": {"works": len(move_items),
                  "images": sum(x["image_count"] for x in move_items),
                  "bytes": sum(x["bytes"] for x in move_items),
                  "candidates": len(items)},
        "items": items,
    }


def _tag_apply_snapshot_same(cur: dict, exp: dict) -> bool:
    for key in ("target", "winner_category_id", "category_dir"):
        if str(cur.get(key) or "") != str(exp.get(key) or ""):
            return False
    if int(cur.get("sort_order") or 0) != int(exp.get("sort_order") or 0):
        return False
    if sorted(int(x) for x in (cur.get("matched_tag_ids") or [])) != \
            sorted(int(x) for x in (exp.get("matched_tag_ids") or [])):
        return False
    cf = sorted(cur.get("files") or [], key=lambda x: int(x.get("page_num") or 0))
    ef = sorted(exp.get("files") or [], key=lambda x: int(x.get("page_num") or 0))
    if len(cf) != len(ef):
        return False
    for a, b in zip(cf, ef):
        for k in ("page_num", "from", "to", "size", "mtime_ns", "md5"):
            if str(a.get(k)) != str(b.get(k)):
                return False
    return True


def _tag_apply_revert_files(img_root, done: list) -> dict:
    root = Path(img_root)
    failed = []
    for f, _src, dst in reversed(done):
        try:
            src = root / f["from"]
            if dst.exists() and not src.exists():
                src.parent.mkdir(parents=True, exist_ok=True)
                dst.rename(src)
            elif dst.exists() and src.exists():
                failed.append(f"{f['from']}: 回退时源与目标同时存在")
        except Exception as e:
            failed.append(f"{f['from']}: {str(e).splitlines()[0]}")
    return {"ok": not failed, "failed": failed}


def _tag_apply_record_unrecovered(entry: dict) -> tuple:
    """持久记录不可回退项；返回 (ok, error)。记录失败必须由调用方报出。"""
    try:
        p = Path(paths.user_data("tag_category_apply_unrecovered.json"))
        with _TAG_APPLY_STATE_LOCK:
            data = []
            if p.is_file():
                try:
                    data = json.loads(p.read_text(encoding="utf-8") or "[]")
                except Exception:
                    data = []
            if not isinstance(data, list):
                data = []
            data.append(entry)
            p.write_text(json.dumps(data[-200:], ensure_ascii=False, indent=2),
                         encoding="utf-8")
        return True, ""
    except Exception as e:
        return False, str(e).splitlines()[0] if str(e) else e.__class__.__name__


_BATCH_AUTHOR_STATE_LOCK = threading.Lock()


def _batch_author_record_unrecovered(entry: dict) -> tuple:
    """记录批量改作者归位不可回退项；返回 (ok, error)。"""
    try:
        p = Path(paths.user_data("library_batch_author_unrecovered.json"))
        with _BATCH_AUTHOR_STATE_LOCK:
            data = []
            if p.is_file():
                try:
                    data = json.loads(p.read_text(encoding="utf-8") or "[]")
                except Exception:
                    data = []
            if not isinstance(data, list):
                data = []
            data.append(entry)
            p.write_text(json.dumps(data[-200:], ensure_ascii=False, indent=2),
                         encoding="utf-8")
        return True, ""
    except Exception as e:
        return False, str(e).splitlines()[0] if str(e) else e.__class__.__name__


def _batch_author_registrations(db, img_root) -> dict:
    """未回收页登记的源文件 → [(作品, 页号)]，用于识别共享/多重登记。"""
    reg = {}
    try:
        rows = db.conn.execute(
            "SELECT artwork_id, page_num, local_path FROM pages "
            "WHERE local_path IS NOT NULL AND local_path != '' "
            "  AND trashed_at IS NULL").fetchall()
    except Exception:
        return reg
    for r in rows:
        raw = str(r["local_path"] or "").strip()
        if not raw:
            continue
        resolved = _tag_apply_resolve(img_root, raw)
        key = _tag_apply_path_key(resolved[0]) if resolved else _tag_apply_path_key(raw)
        if key:
            reg.setdefault(key, []).append((str(r["artwork_id"]), r["page_num"]))
    return reg


def _batch_author_target_rel(db, meta, rel: str) -> str:
    """按作品当前物理分区 + 现有作者/来源规则算目标文件 rel。

    只替换作者夹这一段（`_tidy_parent_prefix` 会剥掉旧作者夹），保留当前分区、
    来源子夹和原文件名；标签类别目录因此不会被跨出。
    """
    rel = str(rel or "").replace("\\", "/").strip("/")
    segs = [s for s in rel.split("/") if s]
    if not segs:
        return ""
    parent = "/".join(segs[:-2])
    base = _tidy_parent_prefix(db, parent)
    exp = _tidy_expected_folder(db, meta, base)
    if not exp:
        return ""
    return f"{exp}/{segs[-1]}"


def _batch_author_target_ok(img_root, target: str) -> str:
    """目标相对路径必须在图库根内，且已有祖先无软链接/目录联接。"""
    target = str(target or "").replace("\\", "/").strip("/")
    if not target:
        return ""
    parts = [p for p in target.split("/") if p]
    if any(p in (".", "..") for p in parts):
        return ""
    root = Path(img_root).resolve()
    target_abs = root / target
    if _tag_apply_reparse_between(root, target_abs):
        return ""
    cur = target_abs
    while not cur.exists() and cur.parent != cur:
        cur = cur.parent
    try:
        cur_real = cur.resolve()
    except OSError:
        return ""
    if cur_real != root and root not in cur_real.parents:
        return ""
    return target


def _batch_author_plan(db, img_root, artwork_id: str, meta: dict) -> dict:
    """预检单个作品：作者变更后可归位的页、目标与阻断原因。不移动文件。

    同时返回逐页快照（旧路径/目标/指纹），供失败结果重试时绑定原始状态。
    """
    aid = str(artwork_id)
    root = Path(img_root).resolve()
    rows = db.conn.execute(
        "SELECT page_num, local_path FROM pages WHERE artwork_id=? "
        "  AND trashed_at IS NULL ORDER BY page_num", (aid,)).fetchall()
    local = [r for r in rows if str(r["local_path"] or "").strip()]
    if not local:
        return {"status": "not_downloaded", "moves": [], "targets": [], "pages": [],
                "files": 0, "registered": len(rows),
                "reason": "没有已下载的本地文件"}
    regs = _batch_author_registrations(db, root)
    current_key = _tag_apply_current_wallpaper_key()
    errors, moves, pages = [], [], []
    targets = set()
    for r in local:
        pn = r["page_num"]
        raw = str(r["local_path"] or "").strip()
        snap = {"page_num": pn, "from": "", "to": "", "size": None,
                "mtime_ns": None, "md5": "", "exists": False}
        pages.append(snap)
        resolved = _tag_apply_resolve(root, raw)
        if not resolved:
            errors.append(f"页 {pn}: 源路径越界或含软链接/目录联接")
            continue
        src, from_rel = resolved
        snap["from"] = from_rel
        if not src.is_file():
            errors.append(f"页 {pn}: 文件缺失 {from_rel}")
            continue
        try:
            st = src.stat()
            snap.update({"size": int(st.st_size),
                         "mtime_ns": int(st.st_mtime_ns),
                         "md5": _tag_apply_file_md5(src), "exists": True})
        except OSError:
            errors.append(f"页 {pn}: 文件缺失 {from_rel}")
            continue
        target = _batch_author_target_rel(db, meta, from_rel)
        if not target:
            errors.append(f"页 {pn}: 无法按作者/来源确定目标目录")
            continue
        snap["to"] = target
        targets.add("/".join(target.split("/")[:-1]))
        if target == from_rel:
            continue
        if not _batch_author_target_ok(root, target):
            errors.append(f"页 {pn}: 目标路径越界或含软链接/目录联接")
            continue
        dst = root / target
        if dst.exists():
            errors.append(f"页 {pn}: 目标已存在 {target}")
            continue
        key = _tag_apply_path_key(src)
        if current_key and key == current_key:
            errors.append(f"页 {pn}: 当前桌面正在使用该文件")
            continue
        rr = regs.get(key) or []
        if len(rr) != 1 or str(rr[0][0]) != aid or str(rr[0][1]) != str(pn):
            refs = "、".join(f"{x[0]}/p{x[1]}" for x in rr[:4])
            errors.append(f"页 {pn}: 源文件被其他作品/页共享 {refs}")
            continue
        moves.append({"page_num": pn, "from": from_rel, "to": target,
                      "size": snap["size"], "mtime_ns": snap["mtime_ns"],
                      "md5": snap["md5"]})
    target_list = sorted(targets)
    if errors:
        return {"status": "skipped", "moves": [], "targets": target_list,
                "pages": pages, "files": len(local), "registered": len(rows),
                "reason": "；".join(dict.fromkeys(errors))}
    if moves:
        return {"status": "move", "moves": moves, "targets": target_list,
                "pages": pages, "files": len(local), "registered": len(rows),
                "reason": ""}
    return {"status": "already", "moves": [], "targets": target_list,
            "pages": pages, "files": len(local), "registered": len(rows),
            "reason": "文件已在目标作者目录"}


def _batch_author_apply_one(db, img_root, artwork_id: str, old_author: str,
                            new_author: str, retry: bool = False,
                            expected: "dict | None" = None) -> dict:
    """归位一个作品：作者字段、页路径与壁纸引用同一事务结算。

    预检不能搬时作者/文件/页路径全部保持原状；只有已在目标或确实没有本地
    文件的作品才只写作者。重试必须带失败时的作者/页/目标快照，状态变化则
    报 stale，不覆盖后来保存的作者。真正移动失败时回退文件，事务整体回滚。
    """
    aid = str(artwork_id)
    root = Path(img_root).resolve()
    out = {"artwork_id": aid, "old_author_id": str(old_author or ""),
           "new_author_id": str(new_author or ""), "author_saved": False,
           "files": 0, "moved": 0, "targets": [], "retry": None, "reason": ""}

    def _finish(status: str, reason: str = "", **extra):
        out.update({"status": status, "reason": reason})
        out.update(extra)
        return out

    def _snapshot(plan: dict) -> dict:
        return {"expected_author_id": str(out.get("old_author_id") or ""),
                "targets": list(plan.get("targets") or []),
                "pages": list(plan.get("pages") or [])}

    def _expected_mismatch(plan: dict) -> str:
        if not expected:
            return ""
        exp_author = str(expected.get("expected_author_id") or "")
        if str(out.get("old_author_id") or "") != exp_author:
            return (f"作者已变为 {out.get('old_author_id') or '空'}"
                    f"（预期 {exp_author or '空'}）")
        exp_pages = sorted(expected.get("pages") or [],
                           key=lambda x: int(x.get("page_num") or 0))
        pages = sorted(plan.get("pages") or [],
                       key=lambda x: int(x.get("page_num") or 0))
        if len(exp_pages) != len(pages):
            return "页记录已变化"
        for a, b in zip(exp_pages, pages):
            for key in ("page_num", "from", "to"):
                if str(a.get(key) or "") != str(b.get(key) or ""):
                    return "页路径或目标已变化"
            if a.get("exists"):
                if (not b.get("exists")
                        or str(a.get("size")) != str(b.get("size"))
                        or str(a.get("mtime_ns")) != str(b.get("mtime_ns"))
                        or str(a.get("md5")) != str(b.get("md5"))):
                    return "源文件内容已变化"
        if sorted(expected.get("targets") or []) != sorted(plan.get("targets") or []):
            return "目标目录已变化"
        return ""

    def _save_author_only(author_changed: bool) -> tuple:
        if not author_changed:
            out["author_saved"] = True
            return True, ""
        try:
            db.relink_artwork_move(aid, root, [], author_id=new_author,
                                   old_author_id=out["old_author_id"])
        except Exception as e:
            return False, str(e).splitlines()[0]
        out["author_saved"] = True
        return True, ""

    with _WALL_OP_LOCK:
        row = db.conn.execute(
            "SELECT author_id, trashed_at FROM artworks WHERE artwork_id=?",
            (aid,)).fetchone()
        if not row:
            return _finish("failed", "作品不存在")
        if row["trashed_at"]:
            return _finish("reclaimed", "作品已在应用回收站，未修改作者/文件")
        out["old_author_id"] = str(row["author_id"] or "")
        author_changed = out["old_author_id"] != str(new_author or "")
        meta = db.get_artwork_metadata(aid) or {}
        meta["author_id"] = str(new_author or "")
        plan = _batch_author_plan(db, root, aid, meta)
        out["files"] = int(plan.get("files") or 0)
        out["targets"] = list(plan.get("targets") or [])
        mismatch = _expected_mismatch(plan)
        if mismatch:
            return _finish("stale",
                           f"作品状态在失败后已变化：{mismatch}，请重新选择")
        if plan["status"] == "skipped":
            out["retry"] = _snapshot(plan)
            return _finish("skipped",
                           f"{plan.get('reason') or '无法安全归位'}；"
                           "作者与文件均未变更")
        if plan["status"] in ("already", "not_downloaded"):
            saved, err = _save_author_only(author_changed)
            if not saved:
                return _finish("failed", f"作者写入失败: {err}")
            return _finish(plan["status"], plan.get("reason") or "")
        moves = list(plan.get("moves") or [])
        if not moves:
            return _finish("already", "文件已在目标作者目录")
        out["retry"] = _snapshot(plan)

        def _state_ok() -> tuple:
            db_ok, files_ok = True, True
            for m in moves:
                row = db.conn.execute(
                    "SELECT local_path FROM pages WHERE artwork_id=? AND page_num=?",
                    (aid, m.get("page_num"))).fetchone()
                if (not row
                        or db._rel_path_key(row["local_path"])
                        != db._rel_path_key(m["from"])):
                    db_ok = False
                if not (root / m["from"]).is_file():
                    files_ok = False
                if (root / m["to"]).exists():
                    files_ok = False
            if author_changed:
                row = db.conn.execute(
                    "SELECT author_id FROM artworks WHERE artwork_id=?", (aid,)).fetchone()
                if not row or str(row["author_id"] or "") != out["old_author_id"]:
                    db_ok = False
            return db_ok, files_ok

        def _record(status: str, error: str, db_ok: bool, files_ok: bool) -> tuple:
            entry = {"at": time.strftime("%Y-%m-%d %H:%M:%S"),
                     "artwork_id": aid, "old_author_id": out["old_author_id"],
                     "new_author_id": str(new_author or ""),
                     "status": status, "db_ok": db_ok, "files_ok": files_ok,
                     "files": moves, "error": error,
                     "retry": "重新批量修改作者或仅重试归位"}
            ok, rec_err = _batch_author_record_unrecovered(entry)
            return entry, ("" if ok else rec_err)

        # 移动前再核对内容、目标、当前桌面与共享登记
        current_key = _tag_apply_current_wallpaper_key()
        regs = _batch_author_registrations(db, root)
        for m in moves:
            src = root / m["from"]
            dst = root / m["to"]
            if not src.is_file():
                return _finish("failed", f"文件缺失: {m['from']}")
            try:
                st = src.stat()
            except OSError:
                return _finish("failed", f"文件缺失: {m['from']}")
            if (int(st.st_size) != int(m["size"])
                    or int(st.st_mtime_ns) != int(m["mtime_ns"])
                    or _tag_apply_file_md5(src) != str(m["md5"])):
                return _finish("failed", f"源文件在移动前已变化: {m['from']}")
            if dst.exists():
                return _finish("failed", f"目标已存在: {m['to']}")
            if not _batch_author_target_ok(root, m["to"]):
                return _finish("failed", f"目标路径含软链接/目录联接: {m['to']}")
            key = _tag_apply_path_key(src)
            if current_key and key == current_key:
                return _finish("failed", "当前桌面正在使用该作品的文件")
            rr = regs.get(key) or []
            if len(rr) != 1 or str(rr[0][0]) != aid \
                    or str(rr[0][1]) != str(m.get("page_num")):
                refs = "、".join(f"{x[0]}/p{x[1]}" for x in rr[:4])
                return _finish("failed", f"源文件被共享登记: {refs}")

        done = []
        try:
            for m in moves:
                src = root / m["from"]
                dst = root / m["to"]
                dst.parent.mkdir(parents=True, exist_ok=True)
                src.rename(dst)
                done.append((m, src, dst))
        except Exception as e:
            rev = _tag_apply_revert_files(root, done)
            db_ok, files_ok = _state_ok()
            if rev["ok"] and db_ok and files_ok:
                return _finish("failed", f"移动失败，已回退: {str(e).splitlines()[0]}")
            entry, rec_err = _record("move_failed_rollback_failed",
                                     str(e).splitlines()[0], db_ok, files_ok)
            return _finish("unrecovered", f"移动失败且回退不完整: {e}",
                           rolled_back=False, unrecovered=entry,
                           record_error=rec_err)

        try:
            db.relink_artwork_move(
                aid, root,
                [{"page_num": m.get("page_num"), "old_rel": m["from"],
                  "new_rel": m["to"]} for m in moves],
                author_id=new_author if author_changed else None,
                old_author_id=out["old_author_id"] if author_changed else None)
        except Exception as e:
            rev = _tag_apply_revert_files(root, done)
            db_ok, files_ok = _state_ok()
            if rev["ok"] and db_ok and files_ok:
                return _finish("failed", f"写库失败，已回退: {str(e).splitlines()[0]}")
            entry, rec_err = _record("db_failed_rollback_failed",
                                     str(e).splitlines()[0], db_ok, files_ok)
            return _finish("unrecovered", f"写库失败且回退不完整: {e}",
                           rolled_back=False, unrecovered=entry,
                           record_error=rec_err)

    out["author_saved"] = True
    out["moved"] = len(moves)
    out["retry"] = None
    return _finish("moved", "")


def _batch_author_place(db, img_root, artwork_ids: list, new_author: str,
                        retry: bool = False, expected_by_id: "dict | None" = None) -> dict:
    """按作品逐件归位选中的作者变更；返回逐件状态与汇总。"""
    counts = {k: 0 for k in ("moved", "already", "not_downloaded",
                             "skipped", "failed", "unrecovered", "unchanged",
                             "reclaimed", "stale")}
    items = []
    expected_by_id = expected_by_id or {}
    for raw in artwork_ids:
        aid = str(raw)
        row = db.conn.execute(
            "SELECT author_id, title, trashed_at FROM artworks WHERE artwork_id=?",
            (aid,)).fetchone()
        if not row:
            item = {"artwork_id": aid, "title": "", "old_author_id": "",
                    "new_author_id": str(new_author), "author_saved": False,
                    "status": "failed", "reason": "作品不存在",
                    "files": 0, "moved": 0, "targets": [], "retry": None}
        elif row["trashed_at"]:
            item = {"artwork_id": aid, "title": str(row["title"] or ""),
                    "old_author_id": str(row["author_id"] or ""),
                    "new_author_id": str(new_author),
                    "author_saved": False, "status": "reclaimed",
                    "reason": "作品已在应用回收站，未修改作者/文件",
                    "files": 0, "moved": 0, "targets": [], "retry": None}
        else:
            old_author = str(row["author_id"] or "")
            if not retry and old_author == str(new_author):
                item = {"artwork_id": aid, "title": str(row["title"] or ""),
                        "old_author_id": old_author,
                        "new_author_id": str(new_author),
                        "author_saved": True, "status": "unchanged",
                        "reason": "作者未变化，无需归位",
                        "files": 0, "moved": 0, "targets": [], "retry": None}
            elif retry and aid not in expected_by_id:
                item = {"artwork_id": aid, "title": str(row["title"] or ""),
                        "old_author_id": old_author,
                        "new_author_id": str(new_author),
                        "author_saved": False, "status": "stale",
                        "reason": "重试缺少失败项快照，请重新选择",
                        "files": 0, "moved": 0, "targets": [], "retry": None}
            else:
                item = _batch_author_apply_one(
                    db, img_root, aid, old_author, new_author, retry=retry,
                    expected=expected_by_id.get(aid))
                item["title"] = str(row["title"] or "")
        counts[item["status"]] = counts.get(item["status"], 0) + 1
        items.append(item)
    return {"author_id": str(new_author), "retry": bool(retry),
            "counts": counts,
            "attempted": sum(1 for x in items
                             if x["status"] not in ("unchanged", "reclaimed")),
            "author_updated": sum(1 for x in items
                                  if x.get("author_saved")
                                  and x["status"] != "unchanged"),
            "items": items}


def _tag_apply_rules_match(db, img_root, item: dict) -> tuple:
    """轻量按作品复核当前绑定/胜出类别/优先级/命中标签是否仍与快照一致。"""
    aid = str(item.get("artwork_id") or "")
    sel = str(item.get("winner_category_id") or "")
    try:
        rows = db.conn.execute(
            "SELECT c.category_id, c.dir_name, c.sort_order, t.tag_id "
            "  FROM artwork_tags at "
            "  JOIN category_tags ct ON ct.tag_id=at.tag_id "
            "  JOIN tag_categories c ON c.category_id=ct.category_id "
            "  JOIN tags t ON t.tag_id=at.tag_id "
            " WHERE at.artwork_id=? AND c.dir_name<>'' AND c.status='active' "
            "   AND t.status='active' "
            " ORDER BY c.sort_order, c.category_id, t.tag_id",
            (aid,)).fetchall()
    except Exception as e:
        return False, f"规则复核失败: {str(e).splitlines()[0]}"
    winners = {}
    for r in rows:
        cid = str(r["category_id"])
        w = winners.get(cid)
        if w is None:
            w = {"dir": str(r["dir_name"] or ""),
                 "sort_order": int(r["sort_order"] or 0), "tags": []}
            winners[cid] = w
        tag_id = int(r["tag_id"] or 0)
        if tag_id and tag_id not in w["tags"]:
            w["tags"].append(tag_id)
    if sel not in winners:
        return False, "当前类别已不是胜出类别，请重新预览"
    first = next(iter(winners))
    if first != sel:
        return False, f"胜出类别已变为 {first}，请重新预览"
    w = winners[sel]
    if w["sort_order"] != int(item.get("sort_order") or 0):
        return False, "类别优先级在预览后已变化，请重新预览"
    if sorted(w["tags"]) != sorted(
            int(x) for x in (item.get("matched_tag_ids") or [])):
        return False, "命中标签在预览后已变化，请重新预览"
    try:
        dir_now = _normalize_tag_category_dir(w["dir"], img_root)
    except Exception:
        return False, "绑定目录在预览后已失效，请重新预览"
    if dir_now != str(item.get("category_dir") or ""):
        return False, "绑定目录在预览后已变化，请重新预览"
    return True, ""


def _tag_category_apply_one(db, img_root, item: dict) -> dict:
    """移动一个作品的全部文件；同一事务结算页路径与壁纸索引。

    移动和写库都在 `_WALL_OP_LOCK` 内，与换图互斥；每件作品真正移动前重新读取
    当前桌面并逐文件核对。回退后实证数据库与磁盘两边状态，未恢复则持久记录。
    """
    root = Path(img_root)
    aid = str(item.get("artwork_id") or "")
    target = str(item.get("target") or "")
    files = item.get("files") or []
    if not target or not files:
        return {"ok": False, "artwork_id": aid, "reason": "目标或文件快照无效",
                "rolled_back": True}

    def _state_ok() -> tuple:
        """回退后核对：页路径必须回到旧值，旧文件必须存在，目标不得残留。"""
        db_ok = True
        files_ok = True
        for f in files:
            row = db.conn.execute(
                "SELECT local_path FROM pages WHERE artwork_id=? AND page_num=?",
                (aid, f.get("page_num"))).fetchone()
            if (not row
                    or db._rel_path_key(row["local_path"])
                    != db._rel_path_key(f["from"])):
                db_ok = False
            if not (root / f["from"]).is_file():
                files_ok = False
            if (root / f["to"]).exists():
                files_ok = False
        return db_ok, files_ok

    def _fail(reason: str, status: str = "failed", rolled_back: bool = True,
              unrecovered=None, record_error: str = "") -> dict:
        out = {"ok": False, "artwork_id": aid, "reason": reason,
               "status": status, "rolled_back": rolled_back}
        if unrecovered is not None:
            out["unrecovered"] = unrecovered
        if record_error:
            out["record_error"] = record_error
        return out

    def _persist_failure(status: str, error: str, db_ok: bool,
                         files_ok: bool) -> tuple:
        entry = {"at": time.strftime("%Y-%m-%d %H:%M:%S"),
                 "category_id": item.get("winner_category_id"),
                 "artwork_id": aid,
                 "old": item.get("source_dirs"), "new": target,
                 "status": status, "db_ok": db_ok, "files_ok": files_ok,
                 "files": files, "error": error,
                 "retry": "重新预览应用目录"}
        ok, rec_err = _tag_apply_record_unrecovered(entry)
        return entry, ("" if ok else rec_err)

    with _WALL_OP_LOCK:
        # 批次预检后仍可能改绑定/排序/标签；每件移动前按作品轻量复核
        ok_rule, rule_reason = _tag_apply_rules_match(db, root, item)
        if not ok_rule:
            return _fail(rule_reason, status="stale")
        real_target = _tag_apply_target_ok(
            root, item.get("category_dir") or "", target)
        if not real_target:
            return _fail("目标目录在预览后变化或含软链接/目录联接，保留原址",
                         status="stale")
        target = real_target
        current_key = _tag_apply_current_wallpaper_key()
        reg_map = _tag_apply_registrations(db, root)
        # 真正移动前逐文件复核：路径、内容指纹、共享登记、当前桌面、目标占用
        for f in files:
            resolved = _tag_apply_resolve(root, f["from"])
            if not resolved or resolved[1] != str(f["from"]).replace("\\", "/"):
                return _fail(f"源路径在预览后变化或含软链接/目录联接: {f['from']}",
                             status="stale")
            try:
                src = root / f["from"]
                st = src.stat()
            except OSError:
                return _fail(f"文件缺失: {f.get('from')}")
            if (str(int(st.st_size)) != str(f.get("size"))
                    or str(int(st.st_mtime_ns)) != str(f.get("mtime_ns"))):
                return _fail(f"源文件在预览后已变化: {f.get('from')}")
            md5 = _tag_apply_file_md5(src)
            if not f.get("md5") or md5 != str(f.get("md5")):
                return _fail(f"源文件内容在预览后已变化: {f.get('from')}")
            key = _tag_apply_path_key(src)
            if current_key and key == current_key:
                return _fail("当前桌面正在使用该作品的文件",
                             status="current_wallpaper")
            regs = reg_map.get(key) or []
            if (len(regs) != 1
                    or str(regs[0][0]) != aid
                    or str(regs[0][1]) != str(f.get("page_num"))):
                refs = "、".join(f"{x[0]}/p{x[1]}" for x in regs[:4])
                return _fail(f"源文件登记在预览后变化或被共享：{refs}")
            dst = root / f["to"]
            if dst.exists():
                return _fail(f"目标已存在: {f.get('to')}")

        done = []
        try:
            for f in files:
                src = root / f["from"]
                dst = root / f["to"]
                dst.parent.mkdir(parents=True, exist_ok=True)
                src.rename(dst)
                done.append((f, src, dst))
        except Exception as e:
            rev = _tag_apply_revert_files(root, done)
            db_ok, files_ok = _state_ok()
            if rev["ok"] and db_ok and files_ok:
                return _fail(f"移动失败，已回退: {str(e).splitlines()[0]}")
            entry, rec_err = _persist_failure(
                "move_failed_rollback_failed", str(e).splitlines()[0],
                db_ok, files_ok)
            return _fail(f"移动失败且回退不完整: {e}", rolled_back=False,
                         unrecovered=entry, record_error=rec_err)

        try:
            db.relink_artwork_move(
                aid, root,
                [{"page_num": f.get("page_num"), "old_rel": f["from"],
                  "new_rel": f["to"]} for f in files])
        except Exception as e:
            # 事务已整体回滚；再回退文件并实证两边状态
            rev = _tag_apply_revert_files(root, done)
            db_ok, files_ok = _state_ok()
            if rev["ok"] and db_ok and files_ok:
                return _fail(f"写库失败，已回退: {str(e).splitlines()[0]}")
            entry, rec_err = _persist_failure(
                "db_failed_rollback_failed", str(e).splitlines()[0],
                db_ok, files_ok)
            return _fail(f"写库失败且回退不完整: {e}", rolled_back=False,
                         unrecovered=entry, record_error=rec_err)

    return {"ok": True, "artwork_id": aid,
            "old": (item.get("source_dirs") or [""])[0],
            "new": target, "files": len(files)}


def _tag_category_apply(db, img_root, category_id: str, artwork_ids: list,
                        expected: list, progress_cb=None) -> dict:
    """执行标签类别应用目录：只处理预览中确认且快照仍一致的作品。"""
    root = Path(img_root).resolve()
    preview = _tag_category_preview(db, root, category_id)
    by_id = {str(x["artwork_id"]): x for x in preview["items"]}
    exp_by_id = {str(x.get("artwork_id")): x for x in (expected or [])
                 if x.get("artwork_id")}
    stale, valid = [], []
    seen = set()
    for raw in artwork_ids or []:
        aid = str(raw)
        if not aid or aid in seen:
            continue
        seen.add(aid)
        cur = by_id.get(aid)
        exp = exp_by_id.get(aid)
        if not cur or cur.get("status") != "move" or not exp:
            stale.append({"artwork_id": aid,
                          "reason": "预览中的作品已不可移动，请重新预览"})
            continue
        if not _tag_apply_snapshot_same(cur, exp):
            stale.append({"artwork_id": aid,
                          "reason": "绑定/排序/标签/文件在预览后变化，请重新预览"})
            continue
        valid.append(cur)

    total = len(valid)
    if progress_cb:
        try:
            progress_cb({"stage": "应用目录", "done": 0, "total": total})
        except Exception:
            pass
    completed, failed, unrecovered = [], [], []
    moved_files = 0
    for i, item in enumerate(valid, 1):
        rep = None
        try:
            rep = _tag_category_apply_one(db, root, item)
        except Exception as e:
            rep = {"ok": False, "artwork_id": item.get("artwork_id"),
                   "reason": f"执行异常: {str(e).splitlines()[0]}",
                   "rolled_back": True}
        if rep.get("ok"):
            completed.append(rep)
            moved_files += int(rep.get("files") or 0)
        elif rep.get("status") == "stale":
            stale.append({"artwork_id": item.get("artwork_id"),
                          "reason": rep.get("reason")
                          or "规则在预览后变化，请重新预览"})
        else:
            failed.append(rep)
            if rep.get("unrecovered"):
                unrecovered.append(rep["unrecovered"])
        if progress_cb:
            try:
                progress_cb({"stage": "应用目录", "done": i, "total": total,
                             "current": item.get("title") or item.get("artwork_id")})
            except Exception:
                pass
    return {"moved": len(completed), "moved_files": moved_files,
            "completed": completed, "failed": failed, "stale": stale,
            "unrecovered": unrecovered,
            "record_errors": [x.get("record_error") for x in failed
                              if x.get("record_error")],
            "selected": len(seen)}


def _readable_author_name(db, aid: str, weird: str) -> str:
    """现用名不可辨认 (空白符号/纯符号) 时回退到最近可辨认名, 让界面/文件夹可读可搜。
    优先当前 DB 主名 (它往往就是「上一次的可读名」, 首次改名时还没进曾用名),
    其次曾用名; 全部不可辨认才保留原值 (作者所有名字都奇形怪状)。"""
    try:
        a = db.get_author(aid)
        cur = str(a.get("name") or "").strip() if a else ""
        aliases = list(a.get("aliases") or []) if a else []
    except Exception:
        cur, aliases = "", []
    if cur and cur != weird and not _is_unreadable_name(cur):
        return cur
    for x in aliases:
        xx = _POLLUTE_PAREN.sub('', x or '').strip()
        xx = re.sub(r'_\d{6,9}$', '', xx).strip()
        if xx and not _is_unreadable_name(xx) and not _search_promo(xx) and len(xx) <= 30:
            return xx
    return weird


def _refresh_author_names(db, session, rep, progress_cb=None) -> int:
    """作者改名同步: pixiv 作者常改名, HTTP 直连逐个核对 authors 表昵称, 变了就更新。
    (upsert_author 覆盖旧名; 体检随后的文件夹校正步骤会按新名归位文件夹)
    现用名为空白符号 (作者故意改不改名) 时, 主名称回退到最近的曾用名, 避免界面显示空名。
    返回改名个数。网络失败跳过不熔断; 作者注销 (None) 保留旧名不动。
    progress_cb(i, total, 当前作者) 可选: 体检面板据此显示 x/y 详细进度。"""
    from core.search_client import http_fetch_user_name
    rows = db.conn.execute(
        "SELECT author_id, name FROM authors WHERE author_id GLOB '[0-9]*'"
    ).fetchall()
    renamed = checked = 0
    for _i, r in enumerate(rows, 1):
        if progress_cb:
            try:
                progress_cb(_i, len(rows), str(r["name"] or r["author_id"]))
            except Exception:
                pass
        aid, old = str(r["author_id"]), r["name"]
        try:
            new = http_fetch_user_name(session, aid)
        except Exception:
            continue  # 网络/限速: 跳过, 下次自检再试
        checked += 1
        if new:  # 作者存在: 顺手把存续状态入库 (图库「状态」筛选数据源)
            if _is_unreadable_name(new):
                # 空白/纯符号现用名 → 回退到最近可辨认名 (当前主名或曾用名),
                # 绝不把搜不出的名字当主名称写进数据库
                new = _readable_author_name(db, aid, new)
            if new != old:
                db.upsert_author(aid, new)
                rep.log(f"🩺 [改名] 作者 {old} → {new} ({aid})")
                renamed += 1
                _sync_author_folder(db, aid, new)  # 磁盘文件夹跟随现用名 (净名_ID)
            db.set_author_status(aid, "alive")
        else:  # 用户不存在/已注销: 状态记 gone, 名字保留
            db.set_author_status(aid, "gone")
        time.sleep(0.5)
    rep.log(f"🩺 [改名] 核对 {checked}/{len(rows)} 位作者, 更新 {renamed} 个改名")
    return renamed


# 缩略图预热: 缓存只覆盖浏览过的页面, 翻到没看过的一页时那批图要现场生成
# (大图单张 1s+, 串行排队), 体验像"每次打开都重新生成一遍"。启动后台线程把
# 全库缩略图一次生成进 data/thumbs/, 之后任意翻页全部命中缓存秒开。
_thumb_warm_state = {"running": False, "done": False, "abort": False}
_thumb_warm_thread = None

# 本地以图搜图 (ORB+颜色) 单例: 首次构建特征库较慢, 之后常驻秒回
_ls_lock = threading.Lock()
_ls_searcher = None

# 🔍 图库以图搜图: 建库/加载/检索全程后台任务; 同一时间只保留最新一条任务状态。
# 结果只能凭任务 id 读取 (不提供列表), 临时查询图只留在后端、任务结束即删。
_SIM_TASK_LOCK = threading.Lock()
_SIM_TASK = {
    "id": "", "status": "idle", "stage": "", "done": 0, "total": 0,
    "extracted": 0, "skipped": 0, "failed": 0, "errors": [],
    "current": "", "error": "", "query_name": "", "created_at": 0.0,
    "finished_at": 0.0, "result": None,
}
_SIM_ERROR_LIMIT = 20

# 🗑️ 清理缺失作品: 预览后确认的批次在后台执行 (复核 → 清理记录 → 回收残留文件)。
# 同一时间只保留最新一条任务; 结果凭任务 id 读取, 关弹窗后线程继续。
_MISS_TASK_LOCK = threading.Lock()
_MISS_EXEC_LOCK = threading.Lock()   # 清理记录/回收同一时间只允许一个执行窗口
_MISS_TASK = {
    "id": "", "status": "idle", "stage": "", "done": 0, "total": 0,
    "cleaned": 0, "skipped": 0, "failed": 0, "recycled": 0,
    "cleaned_ids": [], "skipped_items": [], "failed_items": [],
    "recycle_failed": [], "recycle_skipped": [], "errors": [],
    "current": "", "error": "", "recycle_files": False, "ids": [],
    "scan_incomplete": False, "batch_key": "", "created_at": 0.0,
    "finished_at": 0.0, "result": None,
}


def _miss_snapshot_locked() -> dict:
    return copy.deepcopy(_MISS_TASK)


# 🧹 手动清理临时目录: 设置页点击后后台逐顶层项清理; 同一时间只允许一个执行窗口。
# 与启动/atexit 的 paths._cleanup_temp 分开 —— 手动清理要逐项报告, 且链接/联接点
# 只删链接本身, 不碰根外数据。
_TEMP_TASK_LOCK = threading.Lock()
_TEMP_EXEC_LOCK = threading.Lock()
_TEMP_TASK = {
    "id": "", "status": "idle", "stage": "", "done": 0, "total": 0,
    "current": "", "cleaned": 0, "skipped": 0, "failed": 0,
    "freed_bytes": 0, "freed_mb": 0.0,
    "skipped_items": [], "failed_items": [], "errors": [],
    "empty": False, "error": "", "root": "", "created_at": 0.0,
    "finished_at": 0.0, "result": None,
}
# 完成事件不能放进 _TEMP_TASK (deepcopy 对 Lock/Event 会失败); 只保留当前任务的。
_TEMP_TASK_EVENTS: "dict[str, threading.Event]" = {}
# 测试钩子 (生产为 None): 覆盖临时根 / 在 scan、item 阶段插入动作。
_TEMP_TASK_ROOT = None
_TEMP_TASK_HOOK = None


def _temp_snapshot_locked() -> dict:
    return copy.deepcopy(_TEMP_TASK)


def _temp_event_set(task_id: str) -> None:
    with _TEMP_TASK_LOCK:
        ev = _TEMP_TASK_EVENTS.get(task_id)
    if ev is not None:
        ev.set()


def _temp_call_hook(phase: str, **info) -> None:
    hook = _TEMP_TASK_HOOK
    if not hook:
        return
    try:
        hook(phase, info)
    except Exception:
        pass


def _temp_active_reasons(root: Path) -> "dict[str, str]":
    """本次枚举到的顶层条目中, 当前应用任务正在使用的项 → 跳过原因。"""
    out: "dict[str, str]" = {}
    try:
        if _cart_busy.is_set():
            out["downloads"] = "下载任务正在使用"
    except Exception:
        pass
    try:
        br = paths.browser_temp_root()
        root_abs = Path(os.path.abspath(str(root)))
        br_abs = Path(os.path.abspath(str(br)))
        try:
            rel = br_abs.relative_to(root_abs)
        except ValueError:
            rel = None
        if rel is not None and len(rel.parts) == 1:
            busy = (_manual_driver is not None or _search_client is not None
                    or bool(_REVERSE_PROGRESS.get("running"))
                    or bool(_SRC_SEARCH.get("running")))
            if busy:
                out[rel.parts[0]] = "搜索或登录浏览器正在使用"
    except Exception:
        pass
    try:
        out[f"pixiv_mem_db_{os.getpid()}"] = "当前进程正在使用的数据库临时目录"
    except Exception:
        pass
    return out


def _temp_run(task_id: str, root: Path) -> None:
    """后台执行一次手动临时目录清理; 每个顶层项结算后才推进 N。"""
    def upd(**kw) -> None:
        with _TEMP_TASK_LOCK:
            if _TEMP_TASK["id"] == task_id:
                _TEMP_TASK.update(kw)

    def is_current() -> bool:
        with _TEMP_TASK_LOCK:
            return _TEMP_TASK["id"] == task_id

    def fail(msg: str) -> None:
        upd(status="error", stage="", current="", error=msg,
            finished_at=time.time())
        try:
            _reporter().warn(f"🧹 临时目录清理失败: {msg}")
        except Exception:
            pass

    def settle(outcome: str, name: str, reason: str = "",
               freed: int = 0) -> bool:
        with _TEMP_TASK_LOCK:
            if _TEMP_TASK["id"] != task_id:
                return False
            _TEMP_TASK["done"] = int(_TEMP_TASK["done"]) + 1
            _TEMP_TASK["current"] = ""
            _TEMP_TASK["freed_bytes"] = (int(_TEMP_TASK["freed_bytes"])
                                         + max(0, int(freed or 0)))
            if outcome == "cleaned":
                _TEMP_TASK["cleaned"] = int(_TEMP_TASK["cleaned"]) + 1
            elif outcome == "skipped":
                _TEMP_TASK["skipped"] = int(_TEMP_TASK["skipped"]) + 1
                if len(_TEMP_TASK["skipped_items"]) < 50:
                    _TEMP_TASK["skipped_items"].append(
                        {"name": name, "reason": reason})
            else:
                _TEMP_TASK["failed"] = int(_TEMP_TASK["failed"]) + 1
                if len(_TEMP_TASK["failed_items"]) < 50:
                    _TEMP_TASK["failed_items"].append(
                        {"name": name, "reason": reason})
                if len(_TEMP_TASK["errors"]) < 50:
                    _TEMP_TASK["errors"].append(f"{name}：{reason}")
            return True

    try:
        if not root.is_dir():
            fail(f"临时目录不可用：{root}")
            return
        try:
            entries = paths.list_temp_entries(root)
        except OSError as e:
            fail(f"无法读取临时目录：{e}")
            return
        _temp_call_hook("scan", root=str(root), entries=entries)
        total = len(entries)
        upd(stage="cleaning", total=total)
        if not total:
            with _TEMP_TASK_LOCK:
                if _TEMP_TASK["id"] != task_id:
                    return
                _TEMP_TASK.update({
                    "status": "done", "stage": "", "current": "",
                    "done": 0, "cleaned": 0, "skipped": 0, "failed": 0,
                    "freed_bytes": 0, "freed_mb": 0.0, "empty": True,
                    "finished_at": time.time(),
                    "result": {"total": 0, "cleaned": 0, "skipped": 0,
                               "failed": 0, "freed_bytes": 0, "freed_mb": 0.0,
                               "empty": True, "skipped_items": [],
                               "failed_items": [], "root": str(root)},
                })
            mark_dirty("settings")
            try:
                _reporter().log("🧹 临时目录为空，无需清理")
            except Exception:
                pass
            return

        def _active_reason(name: str) -> str:
            return _temp_active_reasons(root).get(name) or ""

        def _remove_one(entry: dict) -> dict:
            try:
                return paths.remove_temp_entry(entry, root)
            except Exception as e:
                return {"outcome": "failed",
                        "reason": f"{type(e).__name__}: {e}", "freed": 0}

        for idx, entry in enumerate(entries):
            if not is_current():
                return
            name = str(entry.get("name") or "")
            upd(current=name)
            _temp_call_hook("item", name=name, index=idx, total=total)
            # 扫描后任务可能刚开始用 downloads / browser: 每项删前重查当前使用状态。
            if name == "downloads":
                with _TEMP_USE_LOCK:
                    reason = _active_reason(name)
                    if reason:
                        settle("skipped", name, reason)
                        continue
                    res = _remove_one(entry)
            elif name == "browser":
                # 搜索客户端/登录浏览器有各自的锁: 等启动中的 profile 落定再判断
                with _client_lock:
                    with _manual_lock:
                        reason = _active_reason(name)
                        if reason:
                            settle("skipped", name, reason)
                            continue
                        res = _remove_one(entry)
            else:
                reason = _active_reason(name)
                if reason:
                    settle("skipped", name, reason)
                    continue
                res = _remove_one(entry)
            outcome = str((res or {}).get("outcome") or "failed")
            if outcome not in ("cleaned", "skipped", "failed"):
                outcome = "failed"
            settle(outcome, name, str((res or {}).get("reason") or ""),
                   int((res or {}).get("freed") or 0))

        with _TEMP_TASK_LOCK:
            if _TEMP_TASK["id"] != task_id:
                return
            cleaned = int(_TEMP_TASK["cleaned"])
            skipped = int(_TEMP_TASK["skipped"])
            failed = int(_TEMP_TASK["failed"])
            freed_bytes = int(_TEMP_TASK["freed_bytes"])
            freed_mb = round(freed_bytes / 1048576, 2)
            result = {
                "total": total, "cleaned": cleaned, "skipped": skipped,
                "failed": failed, "freed_bytes": freed_bytes,
                "freed_mb": freed_mb, "empty": False,
                "skipped_items": list(_TEMP_TASK["skipped_items"]),
                "failed_items": list(_TEMP_TASK["failed_items"]),
                "root": str(root),
            }
            _TEMP_TASK.update({
                "status": "done", "stage": "", "current": "",
                "done": cleaned + skipped + failed, "cleaned": cleaned,
                "skipped": skipped, "failed": failed,
                "freed_bytes": freed_bytes, "freed_mb": freed_mb,
                "empty": False, "finished_at": time.time(), "result": result,
            })
        mark_dirty("settings")
        try:
            _reporter().log(f"🧹 临时目录已清理: 清理 {cleaned} 项, "
                            f"跳过 {skipped}, 失败 {failed}, 释放 {freed_mb} MB")
        except Exception:
            pass
    except Exception as e:
        fail(f"清理任务异常：{type(e).__name__}: {e}")


def _temp_task_start() -> "tuple[str, dict]":
    """启动/接回一次手动临时目录清理。返回 (started|already|busy, 快照)。"""
    with _TEMP_TASK_LOCK:
        if _TEMP_TASK["status"] == "running":
            return "already", _temp_snapshot_locked()
    if not _TEMP_EXEC_LOCK.acquire(blocking=False):
        with _TEMP_TASK_LOCK:
            return "busy", _temp_snapshot_locked()
    with _TEMP_TASK_LOCK:
        if _TEMP_TASK["status"] == "running":
            _TEMP_EXEC_LOCK.release()
            return "already", _temp_snapshot_locked()
        tid = uuid.uuid4().hex
        ev = threading.Event()
        _TEMP_TASK_EVENTS.clear()
        _TEMP_TASK_EVENTS[tid] = ev
        try:
            root = (Path(_TEMP_TASK_ROOT) if _TEMP_TASK_ROOT is not None
                    else paths.temp_root())
        except Exception as e:
            _TEMP_TASK.update({
                "id": tid, "status": "error", "stage": "", "done": 0,
                "total": 0, "current": "", "cleaned": 0, "skipped": 0,
                "failed": 0, "freed_bytes": 0, "freed_mb": 0.0,
                "skipped_items": [], "failed_items": [], "errors": [],
                "empty": False, "error": f"临时目录不可用：{e}",
                "root": "", "created_at": time.time(),
                "finished_at": time.time(), "result": None,
            })
            ev.set()
            _TEMP_EXEC_LOCK.release()
            return "started", _temp_snapshot_locked()
        _TEMP_TASK.update({
            "id": tid, "status": "running", "stage": "scanning", "done": 0,
            "total": 0, "current": "", "cleaned": 0, "skipped": 0, "failed": 0,
            "freed_bytes": 0, "freed_mb": 0.0, "skipped_items": [],
            "failed_items": [], "errors": [], "empty": False, "error": "",
            "root": str(root), "created_at": time.time(),
            "finished_at": 0.0, "result": None,
        })
        started = _temp_snapshot_locked()

    def _task():
        try:
            _temp_run(tid, root)
        finally:
            _temp_event_set(tid)
            try:
                _TEMP_EXEC_LOCK.release()
            except Exception:
                pass

    try:
        threading.Thread(target=_task, daemon=True, name="temp-clean").start()
    except Exception as e:
        msg = f"无法启动清理线程：{type(e).__name__}: {e}"
        with _TEMP_TASK_LOCK:
            if _TEMP_TASK["id"] == tid:
                _TEMP_TASK.update({"status": "error", "stage": "",
                                   "finished_at": time.time(), "error": msg})
        _temp_event_set(tid)
        _TEMP_EXEC_LOCK.release()
    return "started", started


def _temp_task_wait(task_id: str, timeout: float = 600.0) -> "dict | None":
    with _TEMP_TASK_LOCK:
        ev = _TEMP_TASK_EVENTS.get(task_id)
    if ev is not None:
        ev.wait(timeout)
    with _TEMP_TASK_LOCK:
        if _TEMP_TASK["id"] == task_id:
            return _temp_snapshot_locked()
    return None


# 设置页三个缩略图缓存操作共用一条可重开的任务状态
_thumb_task_lock = threading.Lock()
_thumb_task = {
    "id": "", "kind": "", "state": "idle", "stage": "", "done": 0,
    "total": 0, "message": "", "result": None, "error": None,
    "created_at": None, "finished_at": None,
}


def _thumb_task_snapshot() -> dict:
    with _thumb_task_lock:
        return dict(_thumb_task)


def _thumb_task_begin(kind: str, stage: str, preempt_warm: bool = False):
    """登记缓存任务; 返回 (task, created)。清空缓存可抢占正在运行的预热。"""
    with _thumb_task_lock:
        if _thumb_task.get("state") == "running":
            if not (preempt_warm and _thumb_task.get("kind") == "warm"):
                return dict(_thumb_task), False
        now = time.time()
        task = {"id": uuid.uuid4().hex, "kind": kind, "state": "running",
                "stage": stage, "done": 0, "total": 0, "message": "",
                "result": None, "error": None, "created_at": now,
                "finished_at": None}
        _thumb_task.clear()
        _thumb_task.update(task)
        return dict(task), True


def _thumb_task_update(task_id: str, **fields) -> None:
    with _thumb_task_lock:
        if _thumb_task.get("id") != task_id:
            return
        _thumb_task.update(fields)


def _thumb_task_finish(task_id: str, result=None, error: str = "",
                       message: str = "") -> None:
    with _thumb_task_lock:
        if _thumb_task.get("id") != task_id:
            return
        _thumb_task["result"] = result
        _thumb_task["error"] = error or None
        _thumb_task["message"] = message or (error or "")
        _thumb_task["state"] = "error" if error else "done"
        _thumb_task["finished_at"] = time.time()


def _thumb_progress_cb(task_id: str):
    def _cb(ev: dict) -> None:
        _thumb_task_update(task_id, stage=str(ev.get("stage") or ""),
                           done=int(ev.get("done") or 0),
                           total=int(ev.get("total") or 0))
    return _cb


# 图库回收站「全部恢复」共用任务: 确认/结果按作品或图片, 执行进度按本次文件数
_trash_restore_lock = threading.Lock()
_trash_restore_task = {
    "id": "", "kind": "", "batch_key": "", "state": "idle", "stage": "",
    "done": 0, "total": 0, "candidate_total": 0, "message": "",
    "result": None, "error": None, "created_at": None, "finished_at": None,
}


def _trash_restore_snapshot() -> dict:
    with _trash_restore_lock:
        return dict(_trash_restore_task)


def _trash_restore_batch_key(kind: str, ids: "list[str]",
                             items: "list[dict]") -> str:
    """本次确认清单的稳定指纹: 同一批运行中重复提交只接回原任务。"""
    norm = {
        "kind": kind,
        "ids": sorted(str(x) for x in ids),
        "items": sorted([[str(x.get("artwork_id") or ""),
                          int(x.get("page_num"))] for x in items]),
    }
    return hashlib.md5(json.dumps(norm, ensure_ascii=False,
                                  sort_keys=True).encode()).hexdigest()


def _trash_restore_begin(kind: str, batch_key: str, candidate_total: int):
    with _trash_restore_lock:
        cur = _trash_restore_task
        if cur.get("state") == "running":
            if cur.get("kind") == kind and cur.get("batch_key") == batch_key:
                return dict(cur), "reused"
            return dict(cur), "busy"
        now = time.time()
        task = {"id": uuid.uuid4().hex, "kind": kind, "batch_key": batch_key,
                "state": "running", "stage": "核对恢复位置", "done": 0,
                "total": 0, "candidate_total": int(candidate_total),
                "message": "", "result": None, "error": None,
                "created_at": now, "finished_at": None}
        _trash_restore_task.clear()
        _trash_restore_task.update(task)
        return dict(task), "created"


def _trash_restore_update(task_id: str, **fields) -> None:
    with _trash_restore_lock:
        if _trash_restore_task.get("id") != task_id:
            return
        _trash_restore_task.update(fields)


def _trash_restore_finish(task_id: str, result=None, error: str = "",
                          message: str = "") -> None:
    with _trash_restore_lock:
        if _trash_restore_task.get("id") != task_id:
            return
        _trash_restore_task["result"] = result
        _trash_restore_task["error"] = error or None
        _trash_restore_task["message"] = message or (error or "")
        _trash_restore_task["state"] = "error" if error else "done"
        _trash_restore_task["finished_at"] = time.time()


def _trash_restore_move_file(f: dict, trash_root: Path, img_root: Path) -> str:
    """搬一张回收站文件到原位; 目标同内容视为已就位, 不同内容拒绝覆盖。

    两边都在时只认**两份当前文件实际内容**相同 —— 数据库里的 md5 可能已经过时,
    不能凭旧指纹把内容不同的两份当成同一份。"""
    from utils.hashutil import md5_of
    src = Path(trash_root) / str(f["src"]).replace("\\", "/")
    dst = Path(img_root) / str(f["dst"]).replace("\\", "/")
    if not src.is_file():
        raise FileNotFoundError(f"源文件不存在: {f['src']}")
    if dst.exists():
        if not dst.is_file():
            raise FileExistsError(f"目标位置已被目录占用, 未覆盖: {f['dst']}")
        h_src, h_dst = md5_of(src), md5_of(dst)
        if h_src and h_dst and h_src == h_dst:
            f["same_md5"] = h_src   # 清理回收副本前再按它复核一次
            return "already"
        raise FileExistsError(f"目标已存在不同内容, 未覆盖: {f['dst']}")
    dst.parent.mkdir(parents=True, exist_ok=True)
    os.rename(str(src), str(dst))
    return "moved"


def _trash_restore_drop_duplicate(f: dict, trash_root: Path,
                                  img_root: Path) -> str:
    """登记成功后清理回收站里的同内容副本; 内容在核验后变化则保留并回报。"""
    from utils.hashutil import md5_of
    src = Path(trash_root) / str(f["src"]).replace("\\", "/")
    dst = Path(img_root) / str(f["dst"]).replace("\\", "/")
    verified = str(f.get("same_md5") or "")
    try:
        if not (src.is_file() and dst.is_file()):
            return f"文件已变化, 未删除回收副本: {f['src']}"
        h_src, h_dst = md5_of(src), md5_of(dst)
        if not (h_src and h_dst and h_src == h_dst
                and (not verified or h_src == verified)):
            return f"内容已变化, 未删除回收副本: {f['src']}"
        src.unlink()
    except OSError as e:
        return f"删除回收副本失败: {f['src']}: {e}"
    return ""


def _trash_restore_rollback(moved: "list[dict]", trash_root: Path,
                            img_root: Path) -> "list[str]":
    """把本次已搬出的文件退回回收站; 绝不删除原位已有文件, 失败时报实际位置。"""
    from utils.hashutil import md5_of
    errors = []
    for f in reversed(moved or []):
        src = Path(trash_root) / str(f["src"]).replace("\\", "/")
        dst = Path(img_root) / str(f["dst"]).replace("\\", "/")
        try:
            if not dst.is_file():
                errors.append(f"回退时目标已不存在: {dst}")
                continue
            if f.get("md5") and md5_of(dst) != f["md5"]:
                errors.append(f"回退时目标内容已变化, 未回退: {dst}")
                continue
            if src.exists():
                errors.append(f"回退位置已有文件, 未回退: {src}（实际位置: {dst}）")
                continue
            src.parent.mkdir(parents=True, exist_ok=True)
            os.rename(str(dst), str(src))
        except Exception as e:
            errors.append(f"{f['src']} ↔ {f['dst']}: {e}（实际位置: {dst}）")
    return errors


def _trash_restore_plan_one(db, kind: str, cand: dict, img_root: Path,
                            trash_root: Path):
    """核对单个候选项的回收状态/冲突并列出本次要搬的文件; 返回 (plan, skip)。"""
    aid = str(cand.get("artwork_id") or "")
    if kind == "artwork":
        row = db.conn.execute(
            "SELECT trashed_at FROM artworks WHERE artwork_id=?", (aid,)).fetchone()
        if not row or not row[0]:
            return None, {"item": {"artwork_id": aid}, "type": "not_trashed",
                          "detail": "已不在作品回收站（可能已被恢复或彻底删除）"}
        conflicts = db._page_conflicts(aid, img_root, trash_root=trash_root)
        item = {"artwork_id": aid}
        rows = db.conn.execute(
            "SELECT page_num, local_path, trash_rel_path, md5 FROM pages "
            "WHERE artwork_id=? AND trashed_at IS NOT NULL", (aid,)).fetchall()
    else:
        pn = int(cand.get("page_num") or 0)
        row = db.conn.execute(
            "SELECT p.trashed_at, a.trashed_at FROM pages p "
            "JOIN artworks a ON a.artwork_id=p.artwork_id "
            "WHERE p.artwork_id=? AND p.page_num=?", (aid, pn)).fetchone()
        if not row or not row[0] or row[1]:
            return None, {"item": {"artwork_id": aid, "page_num": pn},
                          "type": "not_trashed",
                          "detail": "已不在图片回收站（可能已被恢复、随作品回收或彻底删除）"}
        conflicts = db._page_conflicts(aid, img_root, only_pns={pn},
                                       trash_root=trash_root)
        item = {"artwork_id": aid, "page_num": pn}
        rows = db.conn.execute(
            "SELECT page_num, local_path, trash_rel_path, md5 FROM pages "
            "WHERE artwork_id=? AND page_num=? AND trashed_at IS NOT NULL",
            (aid, pn)).fetchall()
    if conflicts:
        detail = "; ".join(c["detail"] for c in conflicts[:3])
        if len(conflicts) > 3:
            detail += f" 等 {len(conflicts)} 处"
        return None, {"item": item, "type": conflicts[0]["type"],
                      "detail": detail}
    files = []
    verify: "list[dict]" = []
    problems: "list[str]" = []
    problem_type = ""
    from utils.hashutil import md5_of
    for r in rows:
        src, dst = db._trash_move_pair(aid, r)
        if not (src and dst):
            continue   # 从未登记过本地文件的页: 只恢复记录
        src_path = Path(trash_root) / src.replace("\\", "/")
        dst_path = Path(img_root) / dst.replace("\\", "/")
        if src_path.is_file():
            if not dst_path.is_file():
                files.append({"src": src, "dst": dst, "md5": r["md5"] or ""})
                continue
            h_src, h_dst = md5_of(src_path), md5_of(dst_path)
            if h_src and h_dst and h_src == h_dst:
                files.append({"src": src, "dst": dst, "md5": r["md5"] or ""})
                continue
            problems.append(f"原路径已被另一份不同内容的文件占用：{dst}")
            problem_type = problem_type or "path_taken"
            continue
        # 回收站文件缺失: 原位文件只有与登记指纹核验一致才允许登记
        if not dst_path.is_file():
            problems.append(f"恢复文件缺失：{src}（回收站与图库原位均无文件）")
            problem_type = problem_type or "file_missing"
            continue
        registered = str(r["md5"] or "").strip().lower()
        actual = md5_of(dst_path)
        if registered and actual and actual == registered:
            # 原位文件可核实: 登记前再复核一次, 不占本次搬移文件数
            verify.append({"dst": dst, "md5": registered})
            continue
        problems.append(f"图库原位文件与登记内容不一致或无法核验：{dst}")
        problem_type = problem_type or "file_mismatch"
    if problems:
        detail = "; ".join(problems[:3])
        if len(problems) > 3:
            detail += f" 等 {len(problems)} 处"
        return None, {"item": item, "type": problem_type or "file_missing",
                      "detail": detail}
    return {"item": item, "files": files, "verify": verify}, None


def _trash_restore_run(task_id: str, kind: str,
                       ids: "list[str]", items: "list[dict]") -> None:
    """按确认批次逐个候选恢复: 先核对位置, 再按本次文件清单搬回并登记。

    每个候选只有文件全部安全落位且登记成功才计入「已恢复」; 搬回/登记失败
    会回退已搬文件并保留回收标记, 失败项仍可在回收站查看和重试。"""
    unit = "个作品" if kind == "artwork" else "张图片"
    candidates = ([{"artwork_id": str(x)} for x in ids] if kind == "artwork"
                  else [{"artwork_id": str(x.get("artwork_id")),
                         "page_num": int(x.get("page_num"))} for x in items])
    img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
    trash_root = _trash_root()
    _trash_restore_update(task_id, stage="核对恢复位置", done=0, total=0,
                           candidate_total=len(candidates))
    restored = 0
    skipped: "list[dict]" = []
    move_failed: "list[dict]" = []
    register_failed: "list[dict]" = []
    files_moved = 0
    restored_aids: "set[str]" = set()
    plans: "list[dict]" = []
    total_files = 0
    done = 0
    from utils.hashutil import md5_of
    try:
        with _db() as db:
            for cand in candidates:
                plan, skip = _trash_restore_plan_one(
                    db, kind, cand, img_root, trash_root)
                if skip:
                    skipped.append(skip)
                else:
                    plans.append(plan)
                    total_files += len(plan["files"])
            _trash_restore_update(task_id, stage="恢复中", done=0,
                                   total=total_files)
            for plan in plans:
                moved: "list[dict]" = []
                already: "list[dict]" = []
                errors: "list[str]" = []
                for f in plan["files"]:
                    try:
                        status = _trash_restore_move_file(f, trash_root, img_root)
                        if status == "moved":
                            moved.append(f)
                        else:
                            already.append(f)
                    except Exception as e:
                        errors.append(f"{f['src']}: {e}")
                    done += 1
                    _trash_restore_update(task_id, done=done)
                if errors:
                    rb = _trash_restore_rollback(moved, trash_root, img_root)
                    move_failed.append({"item": plan["item"],
                                        "errors": errors[:5],
                                        "rollback_errors": rb[:5]})
                    continue
                # 原位已有可核实文件的页: 登记前再核一次, 期间变化则整项跳过并回退
                verify_errors = []
                for v in plan.get("verify") or []:
                    vp = Path(img_root) / str(v["dst"]).replace("\\", "/")
                    actual = md5_of(vp) if vp.is_file() else None
                    if not (actual and v.get("md5") and actual == v["md5"]):
                        verify_errors.append(
                            f"登记前原位文件已变化或缺失：{v['dst']}")
                if verify_errors:
                    rb = _trash_restore_rollback(moved, trash_root, img_root)
                    skipped.append({"item": plan["item"], "type": "file_mismatch",
                                    "detail": "; ".join(verify_errors[:3]),
                                    "rollback_errors": rb[:5]})
                    continue
                try:
                    if kind == "artwork":
                        res = db.restore_trashed(
                            artwork_ids=[plan["item"]["artwork_id"]],
                            img_root=img_root, trash_root=trash_root)
                    else:
                        res = db.restore_trashed(
                            items=[plan["item"]],
                            img_root=img_root, trash_root=trash_root)
                except Exception as e:
                    rb = _trash_restore_rollback(moved, trash_root, img_root)
                    register_failed.append({
                        "item": plan["item"],
                        "error": str(e) or e.__class__.__name__,
                        "rollback_errors": rb[:5]})
                    continue
                if res["skipped"]:
                    rb = _trash_restore_rollback(moved, trash_root, img_root)
                    skip = dict(res["skipped"][0])
                    if rb:
                        skip["rollback_errors"] = rb[:5]
                    skipped.append(skip)
                    continue
                n = len(res["restored_artworks"]) + len(res["restored_pages"])
                if n <= 0:
                    rb = _trash_restore_rollback(moved, trash_root, img_root)
                    skipped.append({
                        "item": plan["item"], "type": "not_trashed",
                        "detail": "登记时已不在回收站（可能已被别处处理）",
                        "rollback_errors": rb[:5]})
                    continue
                # 原位同内容副本: 登记成功后再按实际内容复核并清理回收站副本
                for f in already:
                    why = _trash_restore_drop_duplicate(f, trash_root, img_root)
                    if why:
                        _reporter().log(f"♻️ 回收站恢复副本保留: {why}")
                restored += 1
                files_moved += len(moved) + len(already)
                for a in res["restored_artworks"]:
                    restored_aids.add(str(a))
                for p in res["restored_pages"]:
                    restored_aids.add(str(p["artwork_id"]))
        if not candidates:
            msg = "没有可恢复的条目"
        elif not skipped and not move_failed and not register_failed:
            msg = f"已恢复 {restored} {unit}"
        else:
            msg = (f"已恢复 {restored} {unit}：跳过 {len(skipped)}，"
                   f"文件搬回失败 {len(move_failed)}，"
                   f"登记失败 {len(register_failed)}")
        result = {"kind": kind, "total": len(candidates),
                  "files_total": total_files, "restored": restored,
                  "skipped": skipped, "move_failed": move_failed,
                  "register_failed": register_failed,
                  "files_moved": files_moved}
        _trash_restore_finish(task_id, result=result, message=msg)
        if restored or skipped or move_failed or register_failed:
            audit_log.record("update", "从回收站全部恢复", msg, restored,
                             ids=sorted(restored_aids) or None)
            mark_dirty("artworks", "pages", "facets", "stats", "search", "ops",
                       ids=sorted(restored_aids))
        for item in move_failed + register_failed:
            for e in item.get("rollback_errors") or []:
                _reporter().log(f"♻️ 回收站恢复回退失败: {e}")
    except Exception as e:
        _trash_restore_finish(task_id, error=str(e) or e.__class__.__name__)


def warm_thumbs_background(force: bool = False, task_id: "str | None" = None):
    """后台逐张预生成图库缩略图 (每张间隔让路用户请求)。

    默认只跑一次 (done 标志防重入); force=True 时重置 done, 用于设置页
    「立即预热全部缩略图」按钮: 新入库图片后再次批量补齐缓存。
    进度写入共用缩略图任务状态: 先核对图片数, 再报已检查/已生成/已存在/失败。"""
    global _thumb_warm_thread
    if _thumb_warm_state["running"]:
        return _thumb_task_snapshot()
    if _thumb_warm_state["done"] and not force:
        return None
    if not task_id:
        task, created = _thumb_task_begin("warm", "核对缩略图")
        if not created:
            return None
        task_id = task["id"]
    _thumb_warm_state["done"] = False
    _thumb_warm_state["abort"] = False
    _thumb_warm_state["running"] = True
    _thumb_task_update(task_id, state="running", stage="核对缩略图",
                       done=0, total=0, result=None, error=None,
                       message="", created_at=time.time(), finished_at=None)

    def _task():
        rep = _reporter()
        try:
            with _db() as db:
                rels = [r["local_path"] for r in db.conn.execute(
                    "SELECT DISTINCT local_path FROM pages "
                    "WHERE local_path IS NOT NULL AND local_path != ''").fetchall()]
            if not rels:
                _thumb_task_finish(
                    task_id,
                    result={"total": 0, "generated": 0,
                            "existing": 0, "failed": 0},
                    message="没有可预热的图片")
                _thumb_warm_state["done"] = True
                return
            img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
            files = []
            for rel in rels:
                f = img_root / rel
                try:
                    if f.is_file():
                        files.append((f, rel))
                except OSError:
                    continue
            existing = len(files)
            pending = [(f, rel) for f, rel in files
                       if not _thumb_cached(f, "img", rel)]
            cached = existing - len(pending)
            _thumb_task_update(task_id, stage="预热缩略图",
                               done=cached, total=existing)
            if not pending:
                _thumb_warm_state["done"] = True
                _thumb_task_finish(
                    task_id,
                    result={"total": existing, "generated": 0,
                            "existing": cached, "failed": 0},
                    message=(f"已检查 {existing} 张：已生成 0 张，"
                             f"已存在 {cached} 张，失败 0 张"))
                rep.log(f"🖼 缩略图缓存已就绪 (全库 {existing} 张), 无需预热")
                return
            rep.log(f"🖼 开始后台预热缩略图: 缺 {len(pending)}/{existing} 张…")
            ok = fail = 0
            for i, (f, rel) in enumerate(pending):
                if _thumb_warm_state["abort"]:
                    rep.log(f"🖼 缩略图预热已中止, 已处理 {i}/{len(pending)}")
                    return
                if _get_thumb(f, "img", rel) is not None:
                    ok += 1
                else:
                    fail += 1
                _thumb_task_update(task_id, stage="预热缩略图",
                                   done=cached + i + 1, total=existing)
                if (i + 1) % 300 == 0:
                    rep.log(f"🖼 缩略图预热中: {i + 1}/{len(pending)}")
                time.sleep(0.02)  # 让路用户请求
            _thumb_warm_state["done"] = True
            _thumb_task_finish(
                task_id,
                result={"total": existing, "generated": ok,
                        "existing": cached, "failed": fail},
                message=(f"已检查 {existing} 张：已生成 {ok} 张，"
                         f"已存在 {cached} 张，失败 {fail} 张"))
            rep.log(f"🖼 缩略图预热完成: {ok} 张就绪, {fail} 张失败(浏览时回退原图)")
        except Exception as e:
            _thumb_task_finish(task_id, error=str(e) or e.__class__.__name__)
        finally:
            _thumb_warm_state["running"] = False
            _thumb_warm_state["abort"] = False
            _thumb_warm_thread = None

    try:
        t = threading.Thread(target=_task, daemon=True)
        _thumb_warm_thread = t
        t.start()
    except Exception as e:
        # 线程没起来: 必须解除 running / 线程引用, 否则三个缓存按钮会一直忙
        _thumb_warm_thread = None
        _thumb_warm_state.update(running=False, abort=False, done=False)
        err = f"无法启动后台任务：{str(e).splitlines()[0]}"
        _thumb_task_finish(task_id, error=err)
        return _thumb_task_snapshot()
    return _thumb_task_snapshot()


def _thumbs_stats() -> dict:
    """返回缩略图缓存统计: 文件数 + 总字节数 + 失效缩略图数 + 当前任务。"""
    d = _thumb_dir()
    count = 0
    total = 0
    try:
        for p in d.iterdir():
            if p.is_file():
                count += 1
                try:
                    total += p.stat().st_size
                except OSError:
                    pass
    except Exception:
        pass
    try:
        _total_n, orphans_n, skipped = _thumbs_orphan_count()
    except Exception:
        orphans_n, skipped = 0, ["unknown"]
    return {
        "count": count,
        "size_bytes": total,
        "size_mb": round(total / 1024 / 1024, 1),
        "orphans": orphans_n,
        "invalid": orphans_n,
        "scan_complete": not skipped,
        "skipped_roots": skipped,
        "warming": _thumb_warm_state["running"],
        "done": _thumb_warm_state["done"],
        "task": _thumb_task_snapshot(),
    }


_valid_names_cache = {"ts": 0.0, "names": None, "skipped": []}


def _thumb_roots():
    """当前实际启用的缩略图根 + 配置读取失败时需要跳过的根。

    与 /api/local-img 的 root 参数保持一致: img / input / trash / wall。
    图库/反搜/回收站挂在数据根下, 数据根在而子目录不存在时按空目录处理;
    壁纸夹先读配置原值 —— 配置了但目录不可用必须标 wall 不完整, 不能走
    candidates_dir 的「读不到配置就回退当前壁纸目录」路径, 否则会误删壁纸缓存。"""
    skipped_extra = []
    try:
        droot_ok = Path(paths.data_root()).exists()
    except OSError:
        droot_ok = False
    roots = [
        ("img", Path(paths.user_data(_config["paths"]["img_subdir"])), droot_ok),
        ("input", Path(paths.user_data(
            _config["paths"].get("input_subdir", "input"))), droot_ok),
        ("trash", _trash_root(), droot_ok),
    ]
    configured = ""
    try:
        from utils.config import load_config
        configured = str(
            (load_config().get("paths") or {}).get("wallpaper_dir") or ""
        ).strip()
    except Exception:
        skipped_extra.append("wall")
    if configured:
        roots.append(("wall", Path(configured), False))
    elif not skipped_extra:
        try:
            wd = candidates_dir(_wallpaper_file())
        except Exception:
            wd = None
        if wd:
            roots.append(("wall", Path(wd), False))
    return roots, skipped_extra


def _scan_thumb_root(root: Path, missing_ok: bool):
    """扫描一个缩略图根, 返回 (可生成缩略图的图片列表, 是否完整)。

    os.walk 的 onerror 与文件 stat 失败都视为扫描不完整; 调用方收到不完整时
    必须放弃清理, 不能把扫不到的图片缓存当失效项删掉。"""
    try:
        if not root.exists():
            return [], bool(missing_ok)
        if not root.is_dir():
            return [], False
    except OSError:
        return [], False
    files = []
    complete = True

    def _onerror(_e):
        nonlocal complete
        complete = False

    for dirpath, _dirnames, filenames in os.walk(str(root), onerror=_onerror):
        for name in filenames:
            p = Path(dirpath) / name
            if p.suffix.lower() in _THUMB_EXTS:
                files.append(p)
    return files, complete


def _valid_thumb_names(fresh: bool = False):
    """当前有效缩略图文件名 + 跳过/不完整的根。

    覆盖缩略图接口实际使用的根 (img/input/trash/wall) 与全部可生成格式;
    图库还会为数据库登记过的路径保留 stable 键 (文件缺失/进回收站后仍能看历史预览)。
    任一已启用根无法完整扫描时返回 skipped, 调用方必须放弃清理, 避免误删。"""
    now = time.time()
    if (not fresh and _valid_names_cache["names"] is not None
            and now - _valid_names_cache["ts"] < 10):
        return _valid_names_cache["names"], list(_valid_names_cache["skipped"])
    valid: "set[str]" = set()
    root_list, skipped = _thumb_roots()
    skipped = list(skipped)
    for root_key, root, missing_ok in root_list:
        files, complete = _scan_thumb_root(root, missing_ok)
        if not complete:
            skipped.append(root_key)
            continue
        bad = False
        for p in files:
            try:
                st = p.stat()
                rel = p.relative_to(root).as_posix()
            except (OSError, ValueError):
                bad = True
                break
            valid.add(hashlib.md5(
                f"{root_key}|{rel}|{st.st_mtime_ns}|{st.st_size}|"
                f"{file_change_token(p)}".encode()).hexdigest() + ".jpg")
            valid.add(f"stable_{hashlib.md5(f'stable|{root_key}|{rel}'.encode()).hexdigest()}.jpg")
        if bad:
            skipped.append(root_key)
    # 数据库登记过的图库路径: 源文件缺失或已进回收站时, stable 缩略图仍用于历史预览
    try:
        with _db() as db:
            rows = db.conn.execute(
                "SELECT DISTINCT local_path FROM pages "
                "WHERE local_path IS NOT NULL AND local_path != ''").fetchall()
            trash_rows = db.conn.execute(
                "SELECT DISTINCT trash_rel_path FROM pages "
                "WHERE trash_rel_path IS NOT NULL AND trash_rel_path != ''").fetchall()
        for r in rows:
            rel = str(r["local_path"] or "").replace("\\", "/")
            if rel:
                valid.add(f"stable_{hashlib.md5(f'stable|img|{rel}'.encode()).hexdigest()}.jpg")
        for r in trash_rows:
            rel = str(r["trash_rel_path"] or "").replace("\\", "/")
            if rel:
                valid.add(f"stable_{hashlib.md5(f'stable|trash|{rel}'.encode()).hexdigest()}.jpg")
    except Exception:
        skipped.append("db")
    _valid_names_cache.update(ts=now, names=valid, skipped=skipped)
    return valid, list(skipped)


def _thumbs_orphan_count():
    """(缓存文件总数, 失效缩略图数, 扫描不完整的根)。失效 = 旧路径/旧版本残留。"""
    d = _thumb_dir()
    try:
        files = [f for f in d.iterdir() if f.is_file()]
    except Exception:
        return 0, 0, []
    if not files:
        return 0, 0, []
    try:
        valid, skipped = _valid_thumb_names()
    except Exception:
        return len(files), 0, ["unknown"]
    if skipped:
        return len(files), 0, skipped
    orphans = sum(1 for f in files if f.name not in valid)
    return len(files), orphans, []


def _clear_thumbs_orphans(progress=None) -> dict:
    """删除失效缩略图 (旧路径或旧版本残留); 扫描不完整时不删任何文件。"""
    d = _thumb_dir()
    if progress:
        progress({"stage": "核对缩略图", "done": 0, "total": 0})
    _valid_names_cache["names"] = None
    try:
        valid, skipped = _valid_thumb_names(fresh=True)
    except Exception as e:
        return {"deleted": 0, "total": 0, "failed": [],
                "skipped_roots": ["unknown"], "scan_complete": False,
                "error": str(e)}
    try:
        files = [f for f in d.iterdir() if f.is_file()]
    except Exception as e:
        return {"deleted": 0, "total": 0, "failed": [],
                "skipped_roots": [], "scan_complete": False,
                "error": str(e)}
    if skipped:
        return {"deleted": 0, "total": 0, "failed": [],
                "skipped_roots": skipped, "scan_complete": False}
    invalid = [f for f in files if f.name not in valid]
    total = len(invalid)
    if progress:
        progress({"stage": "清理失效缩略图", "done": 0, "total": total})
    deleted = 0
    failed = []
    for i, p in enumerate(invalid, 1):
        try:
            p.unlink()
            deleted += 1
        except OSError as e:
            failed.append({"name": p.name, "error": str(e)})
        if progress:
            progress({"stage": "清理失效缩略图", "done": i, "total": total})
    _valid_names_cache["names"] = None  # 删完使缓存失效, 下次重算
    return {"deleted": deleted, "total": total, "failed": failed,
            "skipped_roots": [], "scan_complete": True,
            "cache_files": len(files)}


def _clear_thumbs_cache(progress=None) -> dict:
    """删除 thumbs/ 目录下全部缓存文件 (stable_* + 普通哈希名)。

    若预热正在进行, 先发 abort 信号让 warm 循环退出并等待结束 (最多 5s),
    再删除缓存, 避免清完又被写回。"""
    was_warming = bool(_thumb_warm_state["running"])
    stopped_warm = True
    if was_warming:
        if progress:
            progress({"stage": "停止预热", "done": 0, "total": 0})
        _thumb_warm_state["abort"] = True
        for _ in range(50):
            if not _thumb_warm_state["running"]:
                break
            time.sleep(0.1)
        stopped_warm = not _thumb_warm_state["running"]
    d = _thumb_dir()
    try:
        files = [f for f in d.iterdir() if f.is_file()]
    except Exception:
        files = []
    total = len(files)
    if progress:
        progress({"stage": "清空缓存", "done": 0, "total": total})
    deleted = 0
    failed = []
    for i, p in enumerate(files, 1):
        try:
            p.unlink()
            deleted += 1
        except OSError as e:
            failed.append({"name": p.name, "error": str(e)})
        if progress:
            progress({"stage": "清空缓存", "done": i, "total": total})
    # 重置预热状态: 清空后允许下次预热重新跑
    _thumb_warm_state["done"] = False
    _thumb_warm_state["abort"] = False
    _valid_names_cache["names"] = None
    return {"deleted": deleted, "total": total, "failed": failed,
            "was_warming": was_warming, "stopped_warm": stopped_warm}


# ---------- dataclass → JSON ----------
def _art_to_dict(a) -> "dict | None":
    if a is None:
        return None
    author = getattr(a, "author", None)
    return {
        "artwork_id": a.artwork_id,
        "author_id": a.author_id,
        "title": a.title,
        "illust_type": getattr(a.illust_type, "value", a.illust_type),
        "page_count": a.page_count,
        "tags": list(a.tags) if a.tags else [],
        "image_urls": list(a.image_urls) if a.image_urls else [],
        "publish_date": a.publish_date,
        "is_r18": bool(a.is_r18),
        # pixiv 官方 AI 判定 (1=非AI, 2=AI, 0=未知): 查询页据此隐藏 AI 卡片 
        "ai_type": int(getattr(a, "ai_type", 0) or 0),
        "author_name": getattr(author, "name", None) or getattr(a, "author_name", None),
        "pixiv_url": f"https://www.pixiv.net/artworks/{a.artwork_id}",
    }


def _author_to_dict(a) -> "dict | None":
    if a is None:
        return None
    return {
        "author_id": a.author_id,
        "name": a.name,
        "avatar_url": a.avatar_url,
        "followers": a.followers,
        "following": a.following,
        "twitter": a.twitter,
        "bio": a.bio,
        "pixiv_url": a.pixiv_url or f"https://www.pixiv.net/users/{a.author_id}",
        # 名下作品总数  「共 N 件 · 换一批」用; None = 拿不到总数 (DOM 兜底)
        "works_total": getattr(a, "works_total", None),
    }


def _serialize_search(res: dict) -> dict:
    typ = res.get("type")
    if typ == "artwork":
        art = _art_to_dict(res.get("artwork"))
        auth = _author_to_dict(res.get("author"))
        # _execute_locked 把 author 作为独立键返回(没挂到 artwork.author slot),
        # 这里补齐 author_name, 否则作品卡作者名显示为空
        if art and auth and not art.get("author_name"):
            art["author_name"] = auth["name"]
        return {
            "type": "artwork",
            "artwork": art,
            "author": auth,
            "related_works": [_art_to_dict(w) for w in (res.get("related_works") or [])],
        }
    if typ == "author":
        return {
            "type": "author",
            "author": _author_to_dict(res.get("author")),
            "works": [_art_to_dict(w) for w in (res.get("works") or [])],
        }
    if typ == "keyword_works":
        return {
            "type": "keyword_works",
            "keyword": res.get("keyword", ""),
            "works": [_art_to_dict(w) for w in (res.get("works") or [])],
        }
    if typ == "keyword_authors":
        return {
            "type": "keyword_authors",
            "keyword": res.get("keyword", ""),
            "authors": [_author_to_dict(a) for a in (res.get("authors") or [])],
        }
    return {
        "type": "keyword",
        "keyword": res.get("keyword", ""),
        "related_authors": [_author_to_dict(a) for a in (res.get("related_authors") or [])],
        "works": [_art_to_dict(w) for w in (res.get("works") or [])],
    }


def _attach_local_status(db, res: dict) -> dict:
    """给搜索结果的作品补上本地状态。

    搜索结果来自 pixiv 实时抓取, 天然不含本地信息 —— 不补的话前端一律显示
    「📁 无本地文件」, 已入库的作品还会显示可点的「加入清单」, 点了才被告知
    「已下载完成」。补 local_path(首个本地文件相对路径) 与 dl_state
    (downloaded/in_queue/partial/none), 前端据此直接渲染
    「✓ 已入库 / ⏳ 已在下载列表 / ⬇ 补下缺失页」。
    """
    arts: list = []
    for key in ("artwork", "works", "related_works"):
        v = res.get(key)
        if isinstance(v, dict):
            arts.append(v)
        elif isinstance(v, list):
            arts.extend(x for x in v if isinstance(x, dict))
    aids = [str(a["artwork_id"]) for a in arts if a.get("artwork_id")]
    if not aids:
        return res
    try:
        paths = db.get_first_local_paths(aids)
        states = db.artwork_download_states(aids)
    except Exception:
        return res          # 本地状态查询失败不影响搜索本身
    for a in arts:
        aid = str(a.get("artwork_id") or "")
        if not aid:
            continue
        a["local_path"] = paths.get(aid)
        a["dl_state"] = states.get(aid, "none")
    return res


# =============================================================
# 查询页「没输入内容时显示一批推荐」(两个来源可切换)
# 🏆 排行榜 / ✨ 个性化推荐 —— 见 GET /api/search/feed
# =============================================================
_FEED_TTL = 600.0          # 推荐内容缓存 10 分钟: 来回切 tab 不该反复打 pixiv
_feed_cache: dict = {}     # kind -> (ts, list[ArtworkInfo])
_ai_fill_cache: dict = {}  # artwork_id -> ai_type (本进程内累积, 免反复联网问)
_feed_lock = threading.Lock()
_AI_MISS = object()        # 哨兵: "没问过" —— 跟"问过了, 结果是 0"必须能区分开


def _feed_ai_types(db, works, *, want: bool) -> int:
    """把推荐结果的 AI 判定补齐, 返回"本次实际联网问了几条"。

    **为什么非得补**: 排行榜接口 (ranking.php) 的返回体里**没有 aiType**(逐字段实测
    确认), 不补的话「隐藏 AI 作品」对排行榜完全失效 —— 而用户最在意的就是别看到 AI。
    个性化推荐 (discovery) 自带 aiType, 所以那个来源一条都不用问。

    三档来源, 一次比一次贵, 能用便宜的就别用贵的:
      ① ArtworkInfo.ai_type 已带值 (discovery)
      ② 本进程缓存 / 本地图库已回填的 ai_type
      ③ 联网问 pixiv —— **只有 want=True 才走** (前端开着「隐藏 AI 作品」时才值得花
         这个成本; 用户没开过滤时一个额外请求都不该发)

    ⚠ 判"问过没有"必须用哨兵而不是真值判断: pixiv 对老作品返回的就是 **0**,
    拿 `if not ai` 当"还没问过"会导致这批老作品**每次开页面都被重问一遍**
    (实测 discovery 那 10 条里就有 2 条是这样, 每次固定多花 2 个请求)。
    """
    from concurrent.futures import ThreadPoolExecutor

    pending: list = []
    for w in works:
        aid = str(w.artwork_id)
        if int(getattr(w, "ai_type", 0) or 0) in (1, 2):
            continue                                  # ① 接口自带
        hit = _ai_fill_cache.get(aid, _AI_MISS)
        if hit is _AI_MISS:                           # ② 本地图库已知
            try:
                md = db.get_artwork_metadata(aid)
            except Exception:
                md = None
            if md is not None and md.get("ai_type") is not None:
                hit = int(md["ai_type"])              # 0 也是"回填过了"的确定结论
                _ai_fill_cache[aid] = hit
        if hit is not _AI_MISS:
            w.ai_type = hit
        elif want:
            pending.append(w)                         # ③ 待联网
        # want=False 时**不写缓存**: 没问过就别假装知道, 免得挡住以后图库回填的结果
    if not pending:
        return 0

    sess = _pixiv_http_session()
    if sess is None:
        return 0            # 没登录/没 cookies → 保持「未知按非 AI」, 不报错也不空等

    from core.search_client import http_fetch_illust

    def _one(w):
        try:
            art = http_fetch_illust(sess, str(w.artwork_id), timeout=12.0)
            return w, int(getattr(art, "ai_type", 0) or 0)
        except Exception:
            return w, None          # 单条失败不影响其余 (删除/权限/网络都能容错)

    # 6 路并发: 约 24 条约 2s 问完 (实测 2022ms); 再高容易触发 pixiv 限速
    with ThreadPoolExecutor(max_workers=6) as ex:
        for w, at in ex.map(_one, pending):
            if at is None:
                continue            # 问失败不入缓存 → 下次还有机会问对
            w.ai_type = at
            _ai_fill_cache[str(w.artwork_id)] = at   # 含 0: 问过就是问过
    return len(pending)


_img_size_cache: "dict[str, tuple[int, int]]" = {}
_IMG_SIZE_CACHE_MAX = 8192

def _read_image_size(path) -> "tuple[int, int] | None":
    """读图片原始宽高 (仅解 header, 不解像素)。带 (mtime, size) 缓存,
    避免图库每页 60 张重复磁盘 IO。PIL 缺失/解码失败返回 None。"""
    try:
        st = os.stat(path)
    except OSError:
        return None
    key = f"{path}|{st.st_mtime_ns}|{st.st_size}"
    hit = _img_size_cache.get(key)
    if hit:
        return hit
    try:
        from PIL import Image
        with Image.open(path) as im:
            wh = (im.width, im.height)
    except Exception:
        return None
    if len(_img_size_cache) > _IMG_SIZE_CACHE_MAX:
        _img_size_cache.clear()
    _img_size_cache[key] = wh
    return wh


_ABS_PATH_CACHE: "dict[str, Path]" = {}
_ABS_PATH_CACHE_MAX = 40000


def _abs_path(img_root: Path, rel: str) -> Path:
    """(img_root / rel).resolve() 结果缓存: 图库一次响应要 resolve 200+ 次,
    Windows realpath(GetFinalPathName) 单次 ~0.2ms, 缓存后按 rel 命中零成本。
    rel 以页表 local_path 为 key, resolve 只是路径规范化, 内容不变则结果不变。"""
    v = _ABS_PATH_CACHE.get(rel)
    if v is None:
        v = (img_root / rel).resolve()
        if len(_ABS_PATH_CACHE) > _ABS_PATH_CACHE_MAX:
            _ABS_PATH_CACHE.clear()
        _ABS_PATH_CACHE[rel] = v
    return v


def _with_dl_state(db, items: list[dict]) -> list[dict]:
    """给图库条目补 dl_state (与搜索结果 _attach_local_status 同一套语义)。

    为什么非有不可 (「删一个作品, 整个列表的按钮都闪一下」):
    图库条目不带 dl_state 时, 卡片上的「加入下载」按钮一律按默认样式渲染, 再由前端
    decorateCartButtons 异步请求改成「✔ 已下载 / ⏳ 已在下载列表」—— 于是每次列表重画
    都会闪一遍(而删除会让列表连刷两次, 所以特别明显)。带上 dl_state 后首屏就是终态。
    """
    ids = sorted({str(x.get("artwork_id")) for x in items if x.get("artwork_id")})
    if not ids:
        return items
    try:
        states = db.artwork_download_states(ids)
    except Exception:
        return items                 # 状态查询失败不影响列表本身
    for x in items:
        x["dl_state"] = states.get(str(x.get("artwork_id")), "none")
    return items


def _lib_items(rows: list[dict], local_map: "dict[str, str] | None" = None,
               missing_set: "set[str] | None" = None,
               name_fallback: "dict[str, str] | None" = None,
               page_info: "dict[str, dict] | None" = None,
               db=None,
               page_list: "dict[str, list[dict]] | None" = None) -> list[dict]:
    """DB 行 → 前端网格需要的字段。

    - 缩略图「本地优先」: 作品有本地已下载文件就用 /api/local-img 直读本地,
      秒开且不受 pixiv 防盗链影响; 无本地文件才回退远端 thumb_url。
    - 附带 file_missing: 该作品在磁盘上已无任何文件(曾下载但被手动删了)。
    - 附带 local_path / local_dir: 首图绝对路径与所在文件夹(文件管理器式展示,
      前端可点击在资源管理器中定位)。
    - 附带 file_size / width / height: 首图文件字节数与原始宽高(卡片/大图显示用)。
      优先用 pages 表记录, 缺失时惰性读原图 header 并回填 DB (db 提供时)。
    - 附带 pages: 该作品库内页清单 (作品视图显示「原 N 页/库内哪几张」+ Lightbox 翻页)。
    - name_fallback: author_id→author_name 兜底(反搜归档作品 authors 表可能无名)。
    """
    img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
    local_map = local_map or {}
    missing_set = missing_set or set()
    page_info = page_info or {}
    pending_dim: "list[tuple[str, int, int, int]]" = []   # 缺尺寸 → 回填 DB
    out = []
    for d in rows:
        d = dict(d)
        aid = str(d["artwork_id"])
        d["pixiv_url"] = f"https://www.pixiv.net/artworks/{aid}"
        d["file_missing"] = aid in missing_set
        d["tags"] = d.get("tags") or []
        # 来源: DB 空值视为 pixiv; 其他来源 (ext_* 占位) 前端显示标记且不给 pixiv 链接
        d["source"] = d.get("source") or "pixiv"
        d["source_url"] = d.get("source_url") or ""
        # 「作品页已失效」这个客观事实来自 deleted_at 字段 (不是靠标题文案猜)
        d["deleted"] = bool(d.get("deleted_at"))
        if d["source"] != "pixiv" or aid.startswith("ext_"):
            d["pixiv_url"] = ""
        if not d.get("author_name") and name_fallback:
            d["author_name"] = name_fallback.get(str(d.get("author_id"))) or d.get("author_name")
        if not d.get("author_name"):
            # 空作者显示兜底: 外来源有账号 → 显示账号; 作品级无任何作者 → 「未知作者」
            # (保证未署名作品不会被当成"没有作者"而显示空白, 与状态筛选「未知作者」口径一致)
            if d.get("source_author"):
                d["author_name"] = str(d["source_author"])
            elif not d.get("author_id"):
                d["author_name"] = "未知作者"
        # 首图大小/尺寸 (无本地文件或读不到时保持 None, 前端不显示)
        d["file_size"] = None
        d["width"] = None
        d["height"] = None
        lp = local_map.get(aid)
        if lp and (img_root / lp).is_file():
            # 本地文件优先做缩略图(秒开, 不受防盗链影响); thumb=1 走 ~480px 缓存图, 不直出原图
            d["image_urls"] = [_local_img_url(lp, img_root)]
            d["has_local"] = True
            d["file_missing"] = False
            abs_p = _abs_path(img_root, lp)
            d["local_path"] = str(abs_p)
            d["local_dir"] = str(abs_p.parent)
            pi = page_info.get(aid) or {}
            d["file_size"] = pi.get("file_size_bytes")
            if pi.get("width") and pi.get("height"):
                d["width"], d["height"] = int(pi["width"]), int(pi["height"])
            else:
                wh = _read_image_size(abs_p)
                if wh:
                    d["width"], d["height"] = wh
                    if pi.get("page_num") is not None:
                        pending_dim.append((aid, int(pi["page_num"]), wh[0], wh[1]))
            if not d["file_size"]:
                try:
                    d["file_size"] = abs_p.stat().st_size
                except OSError:
                    pass
        elif lp:
            # 本地文件已被删(手动/意外), 但 DB 仍记录该路径: 缩略图仍走 /api/local-img,
            # 后端 api_local_img 在源文件缺失时回退 stable 稳定缩略图 → 能认出删掉的是哪张图;
            # 连稳定缩略图也没有时才 404 → 前端 onerror 灰「缺失」占位。
            d["image_urls"] = [_local_img_url(lp, None)]
            d["has_local"] = False
            d["file_missing"] = True
            abs_p = _abs_path(img_root, lp)
            d["local_path"] = str(abs_p)
            d["local_dir"] = str(abs_p.parent)
            pi = page_info.get(aid) or {}
            d["file_size"] = pi.get("file_size_bytes")
        else:
            # 从未下载过本地文件(只补了元数据/远端图) → 回退远端 thumb_url
            d["has_local"] = False
            d["local_path"] = None
            d["local_dir"] = None
            thumb = d.get("thumb_url") or ""
            d["image_urls"] = [thumb] if thumb else []
        # 库内页清单 (作品视图「原 N 页 / 库内哪几张」+ Lightbox 翻页)
        d["pages"] = [{
            "page_num": int(p["page_num"]),
            "local_path": p["local_path"],
            "url": _local_img_url(p["local_path"], img_root),
            "file_size": p.get("file_size_bytes"),
            "width": p.get("width"),
            "height": p.get("height"),
            "origin": p.get("origin") or "web",   # web=原网页 / merged=合并附加页
        } for p in (page_list or {}).get(aid, [])]
        out.append(d)
    if pending_dim and db is not None:
        try:
            db.fill_page_dimensions(pending_dim)
        except Exception:
            pass  # 回填失败不影响本次返回
    return out


def _lib_pages(rows: list[dict], name_fallback: "dict[str, str] | None" = None) -> list[dict]:
    """图片视图: 每「页」一张卡。行来自 store.list_images (pages 有 local_path 的页)。

    每行附带: url(本地缩略图) / file_missing(磁盘是否还在) / 所属作品/作者信息。
    前端双击该卡 → Lightbox 单张预览; 加清单/开文件夹按所属作品走。
    """
    img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
    out = []
    for d in rows:
        d = dict(d)
        aid = str(d["artwork_id"])
        rel = d.get("local_path") or ""
        abs_p = _abs_path(img_root, rel) if rel else None
        exists = bool(abs_p and abs_p.is_file())
        d["file_missing"] = not exists
        d["has_local"] = exists
        d["local_path"] = str(abs_p) if exists and abs_p else None
        d["local_dir"] = str(abs_p.parent) if exists and abs_p else None
        d["url"] = _local_img_url(rel, img_root) if rel else ""
        d["image_urls"] = [d["url"]] if d["url"] else []
        d["tags"] = []
        d["pixiv_url"] = f"https://www.pixiv.net/artworks/{aid}"
        d["source"] = d.get("source") or "pixiv"
        d["source_url"] = d.get("source_url") or ""
        d["deleted"] = bool(d.get("deleted_at"))   # 客观字段: 作品页已确认失效
        if d["source"] != "pixiv" or aid.startswith("ext_"):
            d["pixiv_url"] = ""
        if not d.get("author_name") and name_fallback:
            d["author_name"] = name_fallback.get(str(d.get("author_id"))) or d.get("author_name")
        if not d.get("author_name"):
            # 空作者显示兜底 (与 _lib_items 一致): 外来源有账号 → 账号; 无任何作者 → 未知作者
            if d.get("source_author"):
                d["author_name"] = str(d["source_author"])
            elif not d.get("author_id"):
                d["author_name"] = "未知作者"
        out.append(d)
    return out


# 活动日志里**一律打码**的字段名 (2026-09-27 补 api_key/auth: 「✨ 壁纸文案」的密钥会随
# POST /api/ai 进来, 而活动日志是明文落盘的 —— 密钥绝不能进日志文件)。
# 注: 别加裸的 "auth" —— 它是 "author_name" 的子串, 会把作者名一起打码掉。
_ACT_SECRET_KEYS = ("cookie", "password", "passwd", "token", "secret", "credential", "ck",
                    "api_key", "apikey", "authorization")
# 活动日志的进程级小状态 (启动线只记一次)
_ACT_STATE = {"startup_logged": False}


# 「其他来源 / 自定义作品」在图库里的落地目录 (与 guess_foreign_source / 反搜归档同一约定)。
# 单点定义: 导入时的"建自定义作品" 与 反搜收件箱里的"手动入库" 都用它, 免得两处各写一份漂移。
_CUSTOM_SRC_DIR = "#其他来源#"


def _act_short(obj, limit: int = 160) -> str:
    """把请求参数/请求体/响应压成一行短摘要 (给活动日志用): 长列表只留条数 + 头几个身份。

    为什么列表要留"头几个身份": 2026-09-18 排查"删图点了没反应"时, 日志只写了
    `items[1]` —— 看不出删的是哪个作品的哪一页, 关键线索缺失。现在写成
    `items[1]:125504541#1` (作品ID#页号), 一看就知道点的是哪张。
    """
    try:
        if not isinstance(obj, dict):
            return str(obj)[:limit]

        def _brief(x) -> str:
            if isinstance(x, dict):
                aid = x.get("artwork_id") or x.get("id") or x.get("artwork_ids") or "?"
                if "page_num" in x:
                    return f"{aid}#{x.get('page_num')}"
                return str(aid)
            return str(x).replace("\n", " ")[:24]

        parts = []
        for k, v in list(obj.items())[:12]:
            kk = str(k)
            if any(s in kk.lower() for s in _ACT_SECRET_KEYS):
                parts.append(f"{kk}=***")
            elif isinstance(v, (list, tuple)):
                head = ":".join(_brief(x) for x in list(v)[:3]) if v else ""
                parts.append(f"{kk}[{len(v)}]" + (f":{head}" if head else ""))
            elif isinstance(v, dict):
                parts.append(f"{kk}{{{len(v)}}}")
            else:
                parts.append(f"{kk}={str(v).replace(chr(10), ' ')[:60]}")
        return " ".join(parts)[:limit]
    except Exception:
        return ""


def _act_resp_summary(resp) -> str:
    """把 JSON 响应压成一行短摘要 —— 排查"点了没反应"时, 响应说了什么往往才是答案。

    安全前提: 只处理 application/json 且 direct_passthrough=False 的响应
    (后者是 send_file 这类流式响应, 去读它会把整个文件吸进内存)。读失败一律返回空。
    """
    try:
        if resp.direct_passthrough:
            return ""
        if str(getattr(resp, "mimetype", "")) != "application/json":
            return ""
        txt = resp.get_data(as_text=True)
        if not txt or len(txt) > 20000:
            return ""
        return _act_short(json.loads(txt), limit=110)
    except Exception:
        return ""


# ---------------------------------------------------------------------------
# 📁 路径设置 (所有路径都要有设置入口,
#   以及数据/配置/缓存不占系统盘)
#
#   分层口径 (按「体积 × 增量」分):
#     · 图片   = 又大又会长 → 单独一项可指定盘 (通常指到非系统盘); 相对名 = 数据目录下的子目录
#     · 数据根 = 数据库(百 MB 量级, 增量温和) + 日志 + 缩略图, 默认跟着程序目录 (在 C 盘也不碍事),
#                真嫌大的用户可以整根搬走 (data_root_override)
#     · 临时   = 浏览器 profile / 上传缓冲, 既能自动清理又能手动一键清; 默认数据目录下的 temp
#     · 配置 (config/user.json) 与内置资源都很小且不怎么长, 只展示不可改
#   三处改动**都要重启**才生效 (utils/paths._paths_cfg() 有进程内缓存, SQLite 连接也已建好);
#   界面上只写一句「重启 Vixiq 后生效」, 不摆理由。
# ---------------------------------------------------------------------------
def _norm_dir_setting(raw, *, allow_rel: bool = False) -> "tuple[str, str]":
    """规整一项目录设置: 返回 (值, 错误)。空串 = 清除回默认。

    ``allow_rel=True`` (图片目录这种挂在数据根下的子目录) 额外接受**单段相对名** ——
    不接受 ``a/b`` 或 ``..``: 前者语义含糊, 后者能爬到数据根外面去。"""
    s = str(raw if raw is not None else "").strip().strip('"')
    if not s:
        return "", ""
    try:
        p = Path(s).expanduser()
    except Exception:
        return "", "路径不合法"
    if p.is_absolute():
        return str(p), ""
    if not allow_rel:
        return "", "只接受绝对路径，例：D:/vixiq-data"
    if any(ch in s for ch in '\\/:*?"<>|') or s in (".", ".."):
        return "", "相对路径只能填一个子目录名；想放别的盘请填绝对路径"
    return s, ""


def _resolve_dir(override: str, fallback: Path) -> Path:
    """与 utils.paths._abs 同口径: 空/非法 → fallback。"""
    if not override:
        return fallback
    try:
        p = Path(str(override)).expanduser()
        return p if p.is_absolute() else fallback
    except Exception:
        return fallback


def _size_mb(target: "str | Path", *, cap: int = 30000) -> "float | None":
    """占用 (MB); 路径不存在 → None。

    目录是**有上限地数**: 最多数 ``cap`` 个文件就收手 (数字只算个大概的「有没有涨起来」,
    但设置页每次切换都要算一遍, 不能因为一个几十万文件的 temp 目录卡在那儿)。"""
    try:
        p = Path(target)
        if p.is_file():
            return round(p.stat().st_size / 1048576, 1)
        if not p.is_dir():
            return None
        total, seen = 0, 0
        stack = [p]
        while stack and seen < cap:
            d = stack.pop()
            try:
                it = os.scandir(d)
            except OSError:
                continue
            with it:
                for e in it:
                    try:
                        if e.is_dir(follow_symlinks=False):
                            # 链接/目录联接点不跟进去: 统计占用不能出根, 也不能成环
                            try:
                                if (e.is_symlink()
                                        or (getattr(e, "is_junction", None)
                                            and e.is_junction())):
                                    continue
                            except OSError:
                                continue
                            stack.append(Path(e.path))
                        elif e.is_file(follow_symlinks=False):
                            total += e.stat(follow_symlinks=False).st_size
                            seen += 1
                            if seen >= cap:
                                break
                    except OSError:
                        continue
        return round(total / 1048576, 1)
    except Exception:
        return None


def _paths_snapshot() -> dict:
    """路径卡片的一份快照: ``saved``(用户填过的) + ``defaults``(默认落点) +
    ``effective``(实际落点) + ``sizes``(占用 MB)。

    effective **不用** utils.paths.data_root() 去算 —— 它带进程内缓存, 刚改完配置也返回旧值;
    这里按落盘后的配置直接推, 保证「保存后立刻看到新落点」。"""
    from utils import paths as _p
    cfg = load_config().get("paths", {}) or {}
    overd = str(cfg.get("data_root_override") or "")
    overt = str(cfg.get("temp_root_override") or "")
    img_cfg = str(cfg.get("img_subdir") or "").strip()
    # "img" 是出厂默认, 视同「没设置过」—— 界面上那句清除按钮只在真改过时才出现
    saved_img = "" if img_cfg in ("", "img") else img_cfg
    wr = _p.writable_root()
    rr = _p.resource_root()
    default_data = wr / "data"
    droot = _resolve_dir(overd, default_data)
    troot = _resolve_dir(overt, droot / "temp")
    # 图片目录: 相对名挂在数据根下, 绝对路径 (D:/…) 直接就是它 —— 与 paths.user_data 同一语义
    img = Path(img_cfg) if img_cfg and Path(img_cfg).is_absolute() else (droot / (img_cfg or "img"))
    db = droot / str(cfg.get("db_filename") or "pixiv.db")
    thumbs = droot / "thumbs"
    feat = droot / str(cfg.get("feature_db_subdir") or "feature_db")
    return {
        "saved": {"data_root_override": overd, "temp_root_override": overt,
                  "img_subdir": saved_img},
        "defaults": {"data_root": str(default_data),
                     "temp_root": str(default_data / "temp"), "img_subdir": "img"},
        "effective": {
            "data_root": str(droot),
            "temp_root": str(troot),
            "img": str(img),
            "db": str(db),
            "logs": str(droot / str(cfg.get("logs_subdir") or "logs")),
            "thumbs": str(thumbs),
            "feature_db": str(feat),
            "wallpaper_dir": str(cfg.get("wallpaper_dir") or ""),
            "config_file": str(_p.user_config_path()),
            "install_root": str(wr),
            "resource_root": str(rr),
        },
        "sizes": {"db": _size_mb(db), "thumbs": _size_mb(thumbs),
                  "temp": _size_mb(troot), "feature_db": _size_mb(feat),
                  "img": _size_mb(img)},
    }


# (键, 是否允许单段相对名) —— 只有图片目录允许相对, 它本来就常填 "img" 这种子目录名
_PATH_SETTING_KEYS = (("img_subdir", True),
                      ("data_root_override", False),
                      ("temp_root_override", False))


def _save_path_overrides(body: dict) -> "tuple[dict | None, str]":
    """校验并落盘路径设置。成功 → (新快照, "")；失败 → (None, 错误)。"""
    from utils.config import save_user_config
    upd = {}
    for k, allow_rel in _PATH_SETTING_KEYS:
        if k not in body:
            continue
        val, err = _norm_dir_setting(body.get(k), allow_rel=allow_rel)
        if err:
            return None, err
        if val and os.path.isabs(val):
            # 建一下并验可写: 存个建不出来的路径进去, 下次启动就是一堆报错, 不如此刻就说清
            try:
                Path(val).mkdir(parents=True, exist_ok=True)
            except Exception as e:
                return None, f"这个路径建不出来：{e}"
            if not os.access(val, os.W_OK):
                return None, "这个路径当前不可写"
        upd[k] = val
    if not upd:
        return None, "没有可识别的路径设置"
    try:
        save_user_config({"paths": upd})
    except Exception as e:
        return None, str(e)
    return _paths_snapshot(), ""


# ---- 单件作品编辑: 只写/只记实际变化的字段 ----
_EDIT_CONTROL_FIELDS = {"artwork_id", "author_id", "author_name",
                        "merge_author_id", "force_new_author"}
_EDIT_TEXT_FIELDS = ("title", "source", "source_url", "source_author",
                     "publish_date", "thumb_url")
_EDIT_INT_FIELDS = ("illust_type", "is_r18", "bookmark_count")
_EDIT_FIELD_LABELS = {
    "title": "修改标题",
    "illust_type": "修改类型",
    "is_r18": "修改 R18",
    "source": "修改来源",
    "source_url": "修改来源链接",
    "source_author": "修改来源作者",
    "publish_date": "修改发布日期",
    "bookmark_count": "修改收藏数",
    "thumb_url": "修改封面",
    "tags": "修改标签",
    "author": "修改作者",
}


def _edit_text(v) -> str:
    return str(v or "").strip()


def _edit_norm_tags(tags) -> "list[str]":
    return sorted({_edit_text(t) for t in (tags or []) if _edit_text(t)})


def _edit_dedupe_tags(tags) -> "list[str]":
    out: "list[str]" = []
    seen: "set[str]" = set()
    for t in (tags or []):
        name = _edit_text(t)
        if name and name not in seen:
            seen.add(name)
            out.append(name)
    return out


def _edit_int(v) -> "int | None":
    if v is None or str(v).strip() == "":
        return None
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


def create_app() -> Flask:
    app = Flask(__name__)
    import sys
    from web.wallpaper_admin import register as register_wallpaper_admin, exclusive as wall_admin_exclusive
    register_wallpaper_admin(app, sys.modules[__name__], lambda: _notify_widget())
    static_dir = Path(__file__).resolve().parent / "static"

    # 全新环境第一次打开图库时，图片目录还不存在 —— 对账/扫描接口会直接
    # FileNotFoundError: ...\data\img。先建一个空目录（无副作用），
    # 让「刚装好、还没下载任何图」的图库是空列表而不是 500。
    try:
        Path(paths.user_data(_config["paths"].get("img_subdir") or "img")).mkdir(
            parents=True, exist_ok=True)
    except Exception:
        pass

    # ---- 公网访问密码 (web.access_pin; 空 = 不启用) ------------------------
    # 通过 Cloudflare Tunnel / 内网穿透暴露到公网时, 所有外部请求先输一次密码
    # (Cookie 记住 30 天)。本机回环放行, 否则托盘 / 桌面小控件 / 内部健康检查
    # 都会被挡。隧道请求虽然从 127.0.0.1 进来, 但带 Cloudflare 头, 必须按外部
    # 处理 —— 否则密码形同虚设。
    _ACCESS_COOKIE = "vixiq_access"

    def _pin_token(pin: str) -> str:
        return hashlib.sha256(("vixiq:" + pin).encode("utf-8")).hexdigest()

    def _is_local_request() -> bool:
        if request.remote_addr not in ("127.0.0.1", "::1"):
            return False
        return not (request.headers.get("CF-Connecting-IP")
                    or request.headers.get("CF-Ray")
                    or request.headers.get("X-Forwarded-For"))

    _UNLOCK_PAGE = """<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Vixiq · 访问验证</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
background:#f4f6f8;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;color:#171717}
form{background:#fff;border:1px solid #e3e7ec;border-radius:14px;padding:28px;
width:min(340px,86vw);box-shadow:0 10px 30px rgba(0,0,0,.06)}
h1{margin:0 0 6px;font-size:18px}
p{margin:0 0 16px;color:#6b7280;font-size:13px;line-height:1.6}
input{width:100%;box-sizing:border-box;padding:11px 12px;border:1px solid #d6dbe2;
border-radius:9px;font-size:16px;letter-spacing:2px;text-align:center;outline:none}
input:focus{border-color:#1976d2}
button{margin-top:14px;width:100%;padding:11px;border:0;border-radius:9px;
background:#1976d2;color:#fff;font-size:15px;cursor:pointer}
.err{color:#c62828;font-size:13px;margin:10px 0 0;text-align:center}
</style></head><body>
<form method="post" action="/unlock">
<h1>Vixiq</h1>
<p>请输入访问密码</p>
<input name="pin" inputmode="numeric" autocomplete="current-password" autofocus
 maxlength="12" placeholder="&#8226;&#8226;&#8226;&#8226;&#8226;&#8226;">
<button type="submit">进入</button>
{{ERR}}
</form></body></html>"""

    @app.before_request
    def _guard_access():
        pin = str((_config.get("web") or {}).get("access_pin") or "").strip()
        if not pin or _is_local_request():
            return None
        if request.cookies.get(_ACCESS_COOKIE) == _pin_token(pin):
            return None
        if request.path == "/unlock":
            if request.method == "POST":
                got = (request.form.get("pin") or "").strip()
                if hmac.compare_digest(got, pin):
                    nxt = request.args.get("next") or "/"
                    if not nxt.startswith("/") or nxt.startswith("//"):
                        nxt = "/"
                    resp = redirect(nxt)
                    resp.set_cookie(_ACCESS_COOKIE, _pin_token(pin),
                                    max_age=30 * 24 * 3600, httponly=True,
                                    samesite="Lax")
                    return resp
                return Response(
                    _UNLOCK_PAGE.replace("{{ERR}}", '<p class="err">密码不对</p>'),
                    mimetype="text/html", status=401)
            return Response(_UNLOCK_PAGE.replace("{{ERR}}", ""), mimetype="text/html")
        if request.path.startswith("/api/"):
            return jsonify({"ok": False, "error": "需要访问密码",
                            "need_pin": True}), 401
        return Response(_UNLOCK_PAGE.replace("{{ERR}}", ""), mimetype="text/html")

    # ---- 实时活动日志  ----------------------------------
    # 把「程序在做什么 + 用户点了什么」逐条打屏并落盘, 出事时有现场可回放。
    # 刻意**跳过**高频噪声路径: 图片代理/缩略图(一次首页就上百条)、心跳/再见、
    # SSE 长连接、静态资源、以及活动上报接口自身 —— 否则真事件会被洪水淹没。
    from utils import activity_log as _act
    _ACT_SKIP = ("/api/local-img", "/api/img", "/api/thumb", "/api/library/backup-img",
                 "/api/heartbeat", "/api/bye", "/api/focus", "/api/events",
                 "/api/activity", "/static/", "/favicon")

    def _act_skip(path: str) -> bool:
        return any(path.startswith(x) for x in _ACT_SKIP)

    # 启动落盘线程 + 记一条开机线 (之后每条日志都能和它对齐时间/版本)。
    # 只在**本进程第一次** create_app 时记: 冒烟会反复建 app, 不然日志开头全是重复的启动线。
    try:
        _act.start()
        if not _ACT_STATE["startup_logged"]:
            _ACT_STATE["startup_logged"] = True
            _act.log("SYS", "服务启动",
                     data_root=str(paths.data_root()),
                     img=_config["paths"].get("img_subdir", "img"),
                     safemode=bool((_config.get("safemode") or {}).get("enabled")),
                     log_dir=str(Path(paths.data_root()) / "logs" / "activity"))
    except Exception:
        pass

    @app.before_request
    def _act_timer_start():
        if not _act_skip(request.path):
            request.environ["_act_t0"] = time.perf_counter()

    @app.after_request
    def _act_log_request(resp):
        """每个 /api 请求记一条: 方法/路径/参数/请求体摘要/状态码/耗时。

        这是"程序在做什么"的流水 —— 与「用户点了什么」(前端上报) 合起来就能还原现场:
        用户点了哪个按钮 → 前端上报的 CLICK → 它触发的 HTTP → 结果与耗时。"""
        if _act_skip(request.path):
            return resp
        try:
            t0 = request.environ.get("_act_t0")
            cost = f"{(time.perf_counter() - t0) * 1000:.0f}ms" if t0 else ""
            q = request.args.to_dict(flat=True)
            body = request.get_json(silent=True)
            _act.log("HTTP", f"{request.method} {request.path}",
                     status=getattr(resp, "status_code", ""), cost=cost,
                     query=_act_short(q) if q else "",
                     body=_act_short(body) if isinstance(body, dict) else "",
                     resp=_act_resp_summary(resp))
        except Exception:
            pass
        return resp

    # ---- 前端行为上报 / 回读 ----------------------------------------------
    @app.route("/api/activity", methods=["POST"])
    def api_activity_report():
        """接收前端批量上报的用户行为 (点击/控件变化/切页), 落进活动日志。

        body: {"events": [{"k": "CLICK"|"CHANGE"|"NAV"|"KEY", "m": "描述", "f": {k:v}}]}
        设计要点: 必须**批量**(前端每 ~0.7s 或攒够一批才发), 且本接口自身不进日志,
        否则会形成"上报 → 记日志 → 再上报"的自激循环。
        """
        data = request.get_json(silent=True) or {}
        evs = data.get("events") or []
        n = 0
        for e in evs[:400]:
            if not isinstance(e, dict):
                continue
            f = e.get("f") if isinstance(e.get("f"), dict) else {}
            _act.log(str(e.get("k") or "UI"), str(e.get("m") or ""), **f)
            n += 1
        return jsonify({"status": "ok", "logged": n})

    @app.route("/api/activity/tail")
    def api_activity_tail():
        """回读最近若干行活动日志 (自检用; 也可在设置页看现场)。"""
        n = request.args.get("n", "200")
        day = request.args.get("day") or None
        try:
            return jsonify({"status": "ok", **_act.tail(int(n), day)})
        except (TypeError, ValueError):
            return jsonify({"status": "ok", **_act.tail(200)})

    @app.after_request
    def _mark_dirty_after_write(resp):
        """事件驱动的入口: 每次**成功的写请求**自动登记它影响的数据域 (见文件头 mark_dirty)。

        放在 after_request 而不是逐个接口里手动调用 —— 这样新加的写接口自动被覆盖,
        不会因为"忘了通知前端"再出现"改了但界面没变"。失败(4xx/5xx)不登记。"""
        try:
            if (request.path.startswith("/api/") and request.method != "GET"
                    and int(getattr(resp, "status_code", 500)) < 400):
                body = request.get_json(silent=True)
                scopes, ids = _scopes_for_request(
                    request.path, request.method,
                    body if isinstance(body, dict) else None,
                    request.args.to_dict(flat=True))
                if scopes and not (request.path.startswith("/api/library/sync")
                                   and not _sync_changed(resp)):
                    # 「同步/对账」是幂等写: 200 也可能一张没变 (切到图库页就会调一次),
                    # 看响应里的改动计数再决定要不要通知前端 —— 写后校验, 免得空转刷新
                    mark_dirty(*scopes, ids=ids)
        except Exception:
            pass
        return resp

    @app.errorhandler(Exception)
    def _handle_uncaught(e):
        """未捕获异常 → 记完整堆栈 + 给前端可读 JSON，而不是 Flask 默认的 HTML 500 页。

        为什么: 前端拿到裸 500 只能显示「HTTP 500」，用户和我都无从排查（exe 是窗口化
        进程，stderr 看不到）。落一份 data/logs/errors.log 让下次能直接看堆栈。
        """
        from werkzeug.exceptions import HTTPException
        if isinstance(e, HTTPException):
            return e      # 404/405 等按原样走
        import traceback as _tb
        try:
            p = Path(paths.data_root()) / "logs" / "errors.log"
            p.parent.mkdir(parents=True, exist_ok=True)
            with p.open("a", encoding="utf-8") as f:
                f.write(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] "
                        f"{request.method} {request.path}\n{_tb.format_exc()}\n")
        except Exception:
            pass
        first = (str(e).splitlines() or [""])[0]
        try:
            _reporter().error(f"接口异常 {request.path}: {type(e).__name__} {first}")
        except Exception:
            pass
        # 「database is locked」取证  写锁被别的任务长期占着时, 逐个打印
        # 存活线程的调用栈 —— 谁在持锁/卡在哪儿一目了然, 不必再靠猜。
        # (本次真凶就是这样定位的: 自检「作者改名同步」里的裸 UPDATE 从不 commit,
        #  循环里还有逐个作者的 HTTP 请求, 写锁被握数分钟。)
        if isinstance(e, sqlite3.OperationalError) and "locked" in str(e).lower():
            try:
                import sys as _sys
                import traceback as _tb2
                frames = _sys._current_frames()
                for t in threading.enumerate():
                    fr = frames.get(t.ident)
                    if fr is None:
                        continue
                    stack = "".join(_tb2.format_stack(fr, limit=8)).rstrip()
                    _reporter().error(
                        f"🔒 锁占用取证 · 线程「{t.name}」(daemon={t.daemon}):\n{stack}")
            except Exception:
                pass
            return jsonify({
                "status": "error", "path": request.path, "locked": True,
                "error": "数据库正被后台任务占用（正在整理/补全图库），请稍后重试；"
                         "本次操作没有生效"}), 409
        return jsonify({"status": "error", "path": request.path,
                        "error": f"{type(e).__name__}: {first}".strip()}), 500

    def _asset_ver() -> str:
        """app.js / style.css 的 mtime 指纹 —— 自动版本串的后半段。

        为什么自动加指纹 (2026-09-16 教训): 以前只靠人手改 index.html 的 `?v=xxx`,
        漏改/漏打包就会出现「代码改了但浏览器拿的是缓存旧文件」的假象 —— 一晚踩了两次
        (CSS 的 token 连续两轮忘了升, 页面仍在用旧样式)。挂上文件 mtime 后, 只要
        app.js/style.css 有改动, 版本串必然变化, 不再需要人工维护。
        """
        parts = []
        for name in ("app.js", "style.css", "wallpaper-admin.js"):
            try:
                parts.append(str(int((static_dir / name).stat().st_mtime)))
            except OSError:
                parts.append("0")
        return "-".join(parts)

    def _render_index_html() -> str:
        """把 index.html 里 app.js/style.css 的 `?v=` 注入为「手写标签-mtime指纹」。

        手写标签保留可读性 (看得出是哪一版), 指纹保证失效性 (改了必定换 URL)。
        """
        try:
            html = (static_dir / "index.html").read_text(encoding="utf-8")
        except OSError:
            return ""
        ver = _asset_ver()
        return re.sub(r'((?:app\.js|style\.css|wallpaper-admin\.js)\?v=)([\w.\-]+)',
                      lambda m: f"{m.group(1)}{m.group(2)}-{ver}", html)

    # ---------------- 页面 / 静态 ----------------
    @app.route("/")
    def index():
        # index.html 不缓存: 页面本身每次都重新拉取, 子资源靠 ?v= 版本号长缓存。
        # 防止 exe 重启/发版后浏览器还拿旧页面(旧 app.js), 造成"改了没生效"的假象。
        html = _render_index_html()
        resp = (Response(html, mimetype="text/html") if html
                else send_from_directory(str(static_dir), "index.html"))
        resp.headers["Cache-Control"] = "no-cache"
        return resp

    @app.route("/static/<path:filename>")
    def static_files(filename: str):
        return send_from_directory(str(static_dir), filename)

    @app.route("/favicon.ico")
    def favicon_ico():
        """浏览器默认请求根路径 favicon, 重定向到静态资源。"""
        return send_from_directory(str(static_dir), "favicon.ico",
                                   mimetype="image/x-icon", max_age=86400)

    @app.route("/manifest.webmanifest")
    def manifest_webmanifest():
        """PWA 清单: 手机「添加到主屏幕」用。"""
        return send_from_directory(str(static_dir), "manifest.webmanifest",
                                   mimetype="application/manifest+json", max_age=86400)

    @app.route("/sw.js")
    def service_worker():
        """Service Worker 必须从根路径提供 (scope=/), 否则拦截不到页面导航。"""
        resp = send_from_directory(str(static_dir), "sw.js",
                                   mimetype="application/javascript")
        resp.headers["Service-Worker-Allowed"] = "/"
        resp.headers["Cache-Control"] = "no-cache"
        return resp

    # ---------------- SSE 进度流 ----------------
    @app.route("/api/events")
    def sse_events():
        def gen():
            q = _hub.subscribe()
            try:
                yield "retry: 1000\n\n"
                while True:
                    try:
                        ev = q.get(timeout=15)
                        yield f"data: {json.dumps(ev, ensure_ascii=False)}\n\n"
                    except queue.Empty:
                        yield ": keepalive\n\n"
            finally:
                _hub.unsubscribe(q)

        return Response(gen(), mimetype="text/event-stream", headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        })

    @app.route("/api/focus", methods=["POST"])
    def api_focus():
        """桌面双击 exe 时单实例进程调用: 向所有已打开标签页广播 app_focus,
        让已有窗口跳到前台 (不重复启动服务、也不新开标签页)。
        返回 clients: 当前活跃 SSE 连接数, 调用方据此决定只激活窗口、
        还是没有窗口需要直接打开浏览器。"""
        try:
            _hub.publish({"type": "app_focus"})
        except Exception:
            pass
        return jsonify({"ok": True, "clients": _hub.client_count()})

    @app.route("/api/health")
    def api_health():
        # 健康检查只回答“服务活着”。数据盘（可能是外接盘）没挂载时 cookies 路径
        # 会抛 FileNotFoundError, 这里必须吞掉 —— 否则启动器把 500 当未就绪,
        # 启动画面会白等到超时。
        try:
            cookies = _cookies_path().exists()
        except Exception:
            cookies = False
        return jsonify({"ok": True, "app": "vixiq",
                        "cookies_exist": cookies})

    # ---------------- 🧭 首次使用引导 ----------------
    @app.route("/api/onboarding")
    def api_onboarding_status():
        """全新环境才需要引导 (没完成过 + 没有数据库/登录态), 前端打开页面时问一次。"""
        from utils.config import onboarding_needed
        return jsonify({"needed": onboarding_needed()})

    @app.route("/api/onboarding/complete", methods=["POST"])
    def api_onboarding_complete():
        """标记引导已完成, 之后不再自动出现 (设置页仍可手动重看)。"""
        from datetime import datetime
        from utils.config import save_user_config
        try:
            save_user_config({"onboarding": {
                "done": True,
                "completed_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            }})
        except Exception as e:
            return jsonify({"ok": False, "error": str(e)}), 500
        return jsonify({"ok": True})

    @app.route("/api/env")
    def api_env():
        """运行环境自检: 本机 Edge 与内置驱动版本 (引导页给普通用户看人话状态)。"""
        from utils import paths as _p
        from utils.browser import _driver_version, _edge_info, _major
        exe, edge_ver = _edge_info()
        drv = _p.resource("msedgedriver.exe")
        drv_ver = _driver_version(str(drv)) if drv.exists() else None
        return jsonify({
            "edge": {"path": exe or "", "version": edge_ver or ""},
            "driver": {
                "bundled": drv.exists(),
                "version": drv_ver or "",
                "matched": bool(edge_ver and drv_ver
                                and _major(edge_ver) == _major(drv_ver)),
            },
        })

    @app.route("/api/diag/liveness")
    def api_diag_liveness():
        """诊断「浏览器是否还活着」的原始信号 (排障用, 只读)。

        自动退出服务依赖这些信号, 出问题时 (处处 failed to fetch) 用它确认
        服务当时看到的到底是什么: clients>0 或心跳新鲜 → 本就不该退出。
        - clients: 当前 SSE (EventSource) 连接数
        - hb_ago : 距上次浏览器心跳的秒数 (None=本实例从未收到过心跳)
        - bye_ago: 距上次页面卸载告别信号的秒数 (None=没收到过)"""
        now = time.time()
        hb = _heartbeat
        return jsonify({
            "pid": os.getpid(),
            "clients": _hub.client_count(),
            "ever_heartbeat": bool(hb["ever"]),
            "hb_ago": round(now - hb["last"], 1) if hb["ever"] else None,
            "bye_ago": round(now - hb["bye_at"], 1) if hb["bye_at"] else None,
        })

    @app.route("/api/dirty")
    def api_dirty():
        """事件驱动刷新的**补偿通道**: 返回各数据域当前版本与待刷新 id。

        正常路径是 SSE 推送 {"type":"dirty"}; 这个接口用于 ① 页面刚打开时对齐基线
        ② SSE 断线/被浏览器节流时的兜底轮询 (since=上次收到的 rev, 只回更新的域)。
        since=0 返回全部域当前状态。"""
        try:
            since = int(request.args.get("since") or 0)
        except (TypeError, ValueError):
            since = 0
        snap = _dirty_snapshot(since)
        return jsonify({"status": "ok", "since": since, **snap})

    @app.route("/api/heartbeat")
    def api_heartbeat():
        """浏览器页面心跳: 页面开着时前端每 10s ping 一次。
        任何心跳都表示「还有页面活着」→ 取消 bye 快速退出倒计时。"""
        _heartbeat["last"] = time.time()
        _heartbeat["ever"] = True
        _heartbeat["bye_at"] = 0.0
        return jsonify({"ok": True})

    @app.route("/api/bye", methods=["POST"])
    def api_bye():
        """页面关闭信号: 前端 pagehide 时 sendBeacon 发出 (刷新/关标签/关浏览器都会触发)。
        不立即退出——刷新也会触发 pagehide, 由 main.py 守护线程等 12s,
        期间若有任何心跳 (刷新后的新页面/其他标签) 就取消退出。"""
        _heartbeat["bye_at"] = time.time()
        return jsonify({"ok": True})

    # ---------------- 搜索 ----------------
    @app.route("/api/search")
    def api_search():
        q = request.args.get("q", "").strip()
        if not q:
            return jsonify({"status": "error", "text": "搜索内容为空"}), 400
        scope = (request.args.get("scope", "") or "").strip()  # 'artwork' | 'author' | ''=auto
        # offset  作者结果里作品列表的「换一批」起点 (默认 0 = 最新一批)
        try:
            offset = max(0, int(request.args.get("offset", 0) or 0))
        except (TypeError, ValueError):
            offset = 0
        try:
            sc = _get_search_client()
            pq = parse_input(q)
            if scope in ('artwork', 'author'):
                res = _serialize_search(sc.execute_scoped(pq, scope, offset=offset))
            else:
                res = _serialize_search(sc.execute(pq))
            # 补本地状态: 前端据此显示「已入库/已在下载列表/补下缺失页」与本地路径
            with _db() as db:
                res = _attach_local_status(db, res)
            res["status"] = "ok"
            res["parsed"] = q
            res["works_offset"] = offset      # 作者作品列表本批起点 (前端算页数/按钮态)
            return jsonify(res)
        except (ArtworkNotFoundError, AuthorNotFoundError) as e:
            return jsonify({"status": "not_found", "text": str(e)}), 404
        except Exception as e:
            # 共享 driver 会话可能已损坏(崩溃/超时), 丢弃重建, 下次查询自愈
            _reset_search_client()
            tb = str(e).splitlines()[0] if str(e) else repr(e)
            return jsonify({"status": "error",
                            "text": f"查询出错: {tb}\n(若提示登录问题, 请到设置页重新登录)"}), 500

    @app.route("/api/artwork/<artwork_id>/pages")
    def api_artwork_pages(artwork_id: str):
        """某作品的「全部页 URL + 库内页状态」—— 查询页大图预览 / 按页下载用。

        只读接口, 不起浏览器。错误映射 (前端要能区分「没登录」与「请求失败」):
          未登录 → **200 + {"status":"need_login"}** (不要 401);
          作品不存在 → 404; 登录态失效/取页失败 → 502。
        `low` = urls.regular (弹窗默认先显示它), `high` = urls.original (点「显示原图」才用)。
        前端**一律走既有 /api/img?url= 代理**取图 —— i.pximg.net 不带 Referer 会 403。
        合并库内页状态: 已入库 → 该页 status 取 pages 表 (PSt 常量, 缺行 = 'none'); 未入库 → 全 'none'。"""
        aid = str(artwork_id or "").strip()
        if not aid.isdigit():
            return jsonify({"status": "error", "text": "作品 ID 无效"}), 400
        # 用模块级别名, 别用同名局部函数 (见 _pixiv_http_session_module 处的说明)
        sess = _pixiv_http_session_module()
        if sess is None:
            return jsonify({"status": "need_login",
                            "text": "需要先在设置页登录 pixiv 才能查看原图 / 下载"}), 200
        from core.search_client import http_fetch_illust, http_fetch_illust_pages
        try:
            info = http_fetch_illust(sess, aid)
            raw_pages = http_fetch_illust_pages(sess, aid)
        except ArtworkNotFoundError as e:
            return jsonify({"status": "not_found", "text": str(e)}), 404
        except PermissionError as e:
            return jsonify({"status": "error", "text": str(e)}), 502
        except Exception as e:
            tb = str(e).splitlines()[0] if str(e) else repr(e)
            return jsonify({"status": "error", "text": f"获取页列表失败: {tb}"}), 502

        in_lib = False
        local: dict = {}
        with _db() as db:
            meta = db.get_artwork_metadata(aid)
            in_lib = bool(meta and meta.get("trashed_at") is None)
            for r in db.conn.execute(
                    "SELECT page_num, status FROM pages "
                    "WHERE artwork_id=? AND trashed_at IS NULL", (aid,)).fetchall():
                local[int(r[0])] = int(r[1] or 0)

        total = int(getattr(info, "page_count", 0) or len(raw_pages))
        pages = []
        for p in raw_pages:
            pn = int(p["page_num"])
            pages.append({
                "page_num": pn,
                "low": p["regular"],
                "high": p["original"],
                # small/thumb 给「缩略图多选条」用 (整条几十格全用 regular 太费流量)
                "small": p["small"],
                "thumb": p["thumb"],
                "width": p["width"],
                "height": p["height"],
                "status": (local.get(pn, "none") if in_lib else "none"),
                "is_extra": bool(total > 0 and pn >= total),
            })
        author = getattr(info, "author", None)
        return jsonify({
            "status": "ok",
            "in_library": in_lib,
            "artwork": {
                "artwork_id": aid,
                "title": getattr(info, "title", "") or "",
                "author_id": getattr(info, "author_id", None),
                "author_name": (getattr(author, "name", None)
                                or getattr(info, "author_name", None) or ""),
                "page_count": total,
                "is_r18": bool(getattr(info, "is_r18", False)),
                "illust_type": str(getattr(getattr(info, "illust_type", ""), "value",
                                          getattr(info, "illust_type", "")) or ""),
            },
            "pages": pages,
        })

    @app.route("/api/search/feed")
    def api_search_feed():
        """查询页没输入内容时显示的推荐批次 (, 两个来源可切换)。

        kind=ranking   🏆 pixiv 日榜 (内容确定, 不依赖个性化)
        kind=discovery ✨ pixiv 个性化推荐 (按浏览/收藏记录算, 需登录)

        hide_ai=1 表示前端开着「隐藏 AI 作品」。**它只影响"要不要为排行榜联网补
        aiType"这一个成本决策** —— 响应永远带 ai_type 字段, 由前端统一过滤,
        这样用户拨开关能就地重渲染, 不必再请求一次。
        """
        from core.search_client import FEED_KINDS
        kind = (request.args.get("kind", "ranking") or "ranking").strip()
        if kind not in FEED_KINDS:
            kind = "ranking"
        hide_ai = (request.args.get("hide_ai", "0") or "0") != "0"

        now = time.time()
        with _feed_lock:
            hit = _feed_cache.get(kind)
        if hit and now - hit[0] < _FEED_TTL:
            works = list(hit[1])
        else:
            try:
                sc = _get_search_client()
                works = (sc.search_discovery() if kind == "discovery"
                         else sc.search_ranking())
            except Exception as e:
                # 共享 driver 可能已损坏 → 丢弃重建, 与 /api/search 同一套自愈
                _reset_search_client()
                tb = str(e).splitlines()[0] if str(e) else repr(e)
                return jsonify({"status": "error",
                                "text": f"取推荐失败: {tb}\n"
                                        f"(「为你推荐」需要登录；可切回「排行榜」)"}), 502
            if not works:
                return jsonify({"status": "error", "text": "没取到推荐内容, 稍后再试"}), 502
            # 缓存的就是这批 ArtworkInfo 对象本身 —— 后面补到的 aiType 会留在对象上,
            # 下次开页面直接命中, 不必重新联网 (这是刻意的, 不是副作用)
            with _feed_lock:
                _feed_cache[kind] = (now, list(works))
            works = list(works)

        filled = 0
        try:
            with _db() as db:
                filled = _feed_ai_types(db, works, want=hide_ai)
                res = {"type": "feed", "kind": kind,
                       "works": [_art_to_dict(w) for w in works]}
                res = _attach_local_status(db, res)
        except Exception as e:
            # AI 判定/本地状态补不上不该让整个推荐挂掉 —— 照旧把作品给出去
            tb = str(e).splitlines()[0] if str(e) else repr(e)
            res = {"type": "feed", "kind": kind,
                   "works": [_art_to_dict(w) for w in works]}
            res["warn"] = tb
        res["status"] = "ok"
        res["ai_filled"] = filled        # 本次为 AI 判定联网问了几条 (0 = 没花成本)
        return jsonify(res)

    # ---------------- 登录管理 ----------------
    @app.route("/api/auth/status")
    def api_auth_status():
        # 老版本升级后有 cookies 无 account.json: 后台补一次账号信息 (头像/昵称)
        _maybe_probe_account_background()
        return jsonify({"cookies_exist": _cookies_path().exists(),
                        "cookies_file": str(_cookies_path()),
                        "account": _load_account()})

    @app.route("/api/auth/avatar")
    def api_auth_avatar():
        """头像代理: pximg.net 有防盗链 (必须带 pixiv Referer), 浏览器直链会 403,
        所以由后端带 Referer 拉取并缓存后返回。"""
        acc = _load_account() or {}
        url = acc.get("avatar") or ""
        if not url:
            return ("", 204)
        try:
            req = Request(url, headers={
                "Referer": "https://www.pixiv.net/",
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            })
            with urlopen(req, timeout=15) as resp:
                data = resp.read()
                ctype = resp.headers.get("Content-Type", "image/jpeg")
            return Response(data, content_type=ctype,
                            headers={"Cache-Control": "max-age=86400"})
        except Exception:
            return ("", 204)

    @app.route("/api/auth/login", methods=["POST"])
    def api_auth_login():
        """打开可见浏览器到 Pixiv 登录页; 后端轮询检测登录成功后【自动保存 Cookies】,
        用户无需再点任何保存按钮。状态走 GET /api/auth/login-status 轮询。"""
        global _manual_driver
        with _login_lock:
            if _login_state["state"] == "waiting":
                return jsonify({"status": "already_open"})
        # 关掉上一轮残留的登录浏览器
        with _manual_lock:
            old = _manual_driver
            _manual_driver = None
        if old is not None:
            try:
                old.quit()
            except Exception:
                pass

        def _open_and_watch():
            global _manual_driver
            from core.auth import save_cookies
            from utils.browser import make_browser, fetch_pixiv_user
            rep = _reporter()
            try:
                driver, _ = make_browser(headless=False, reporter=rep, config=_config)
                driver.get("https://accounts.pixiv.net/login?lang=zh")
                with _manual_lock:
                    _manual_driver = driver
                with _login_lock:
                    _login_state.update(state="waiting", account=None,
                                        msg="浏览器已打开, 请在弹出的窗口中登录")
                rep.log("登录浏览器已打开, 登录成功后 Cookies 会自动保存…")

                # 轮询: 仅当浏览器落在 pixiv.net 域才探测 (登录页在 accounts.pixiv.co.jp,
                # 主动导航会打断用户输入); 登录成功跳回 www.pixiv.net 后即可读到账号
                deadline = time.time() + 600   # 最长等 10 分钟
                while time.time() < deadline:
                    time.sleep(2.5)
                    try:
                        url = driver.current_url or ""
                    except Exception:
                        # 窗口被用户手动关掉
                        with _login_lock:
                            _login_state.update(state="idle", msg="登录窗口已关闭")
                        with _manual_lock:
                            _manual_driver = None
                        return
                    if "pixiv.net" not in url:
                        continue
                    info = None
                    try:
                        info = fetch_pixiv_user(driver)   # 已在 pixiv.net 域, 不会再导航
                    except Exception:
                        info = None
                    if info and info.get("user_id"):
                        ok = save_cookies(driver, _cookies_path(), rep)
                        if ok:
                            _save_account(info)
                            _reset_search_client()
                            with _login_lock:
                                _login_state.update(state="success", account=info,
                                                    msg=f"登录成功, 欢迎 {info.get('name') or ''}")
                            rep.log(f"登录成功, Cookies 已自动保存 ✓ ({info.get('name')})")
                            return
                with _login_lock:
                    _login_state.update(state="idle", msg="登录等待超时, 已取消 (可重新点登录)")
            except Exception as e:
                rep.error(f"打开登录浏览器失败: {str(e).splitlines()[0]}")
                with _login_lock:
                    _login_state.update(state="idle", msg=f"打开失败: {str(e).splitlines()[0]}")

        threading.Thread(target=_open_and_watch, daemon=True).start()
        return jsonify({"status": "opening"})

    @app.route("/api/auth/login-status")
    def api_auth_login_status():
        with _login_lock:
            st = dict(_login_state)
        # success 是一次性事件: 取过之后回 idle(账号信息已持久化, status 里仍可查)
        if st["state"] == "success":
            with _login_lock:
                _login_state.update(state="idle", msg="")
        return jsonify(st)

    @app.route("/api/auth/cancel-login", methods=["POST"])
    def api_auth_cancel_login():
        """用户放弃登录: 关掉登录浏览器窗口。"""
        global _manual_driver
        with _manual_lock:
            driver, _manual_driver = _manual_driver, None
        if driver is not None:
            try:
                driver.quit()
            except Exception:
                pass
        with _login_lock:
            _login_state.update(state="idle", msg="")
        return jsonify({"status": "ok"})

    @app.route("/api/auth/show-browser", methods=["POST"])
    def api_auth_show_browser():
        """把共享查询浏览器切成【可见窗口】并打开 Pixiv (默认无头, 想围观时用)。
        Cookies 自动注入, 看到的就是登录后的真实状态。"""
        def _task():
            try:
                sc = _get_search_client(headless=False)
                sc.ensure_login()
                sc.driver.get("https://www.pixiv.net/")
                _reporter().log("已显示浏览器窗口 (登录态自动注入)")
            except Exception as e:
                _reporter().error(f"显示浏览器失败: {str(e).splitlines()[0]}")
        threading.Thread(target=_task, daemon=True).start()
        return jsonify({"status": "opening"})

    @app.route("/api/auth/hide-browser", methods=["POST"])
    def api_auth_hide_browser():
        """关闭可见浏览器窗口, 恢复无头模式 (下次查询自动重建无头浏览器)。"""
        _reset_search_client()
        return jsonify({"status": "ok"})

    @app.route("/api/auth/reset-client", methods=["POST"])
    def api_auth_reset():
        _reset_search_client()
        return jsonify({"status": "ok"})

    @app.route("/api/auth/logout", methods=["POST"])
    def api_auth_logout():
        """退出登录: 删除本地 Cookies + 账号信息, 重置共享查询浏览器。
        切换账号 = 退出后点【登录 Pixiv】, 在弹出的浏览器里登录另一个号即可。"""
        removed = False
        try:
            cf = Path(_cookies_path())
            if cf.is_file():
                cf.unlink()
                removed = True
        except Exception:
            pass
        _clear_account()
        _reset_search_client()   # 无头共享浏览器可能缓存了登录 cookie, 一并重置
        return jsonify({"status": "ok", "cookies_removed": removed})

    # ---------------- 缩略图缓存 ----------------
    @app.route("/api/thumbs/stats", methods=["GET"])
    def api_thumbs_stats():
        """返回 thumbs/ 缓存统计 (文件数/大小/失效数/当前任务)。设置页卡片用。"""
        return jsonify(_thumbs_stats())

    @app.route("/api/thumbs/task", methods=["GET"])
    def api_thumbs_task():
        """读取当前/最近一次缩略图缓存任务; 关闭设置页后再回来可接回。"""
        return jsonify({"status": "ok", "task": _thumb_task_snapshot()})

    @app.route("/api/thumbs/task", methods=["POST"])
    def api_thumbs_task_start():
        """启动缩略图缓存任务: warm / clear / clear-orphans 共用一条任务状态。

        clear 可以抢占正在运行的预热 (先停止预热再清空); 其他组合返回 busy,
        由前端接回当前任务, 不重复启动。"""
        data = request.get_json(silent=True) or {}
        action = str(data.get("action") or "").strip()
        if action not in ("warm", "clear", "clear-orphans"):
            return jsonify({"status": "error", "error": "未知操作"}), 400
        if action == "warm":
            if _thumb_warm_state["running"]:
                return jsonify({"status": "ok", "task": _thumb_task_snapshot(),
                                "reused": True})
            task, created = _thumb_task_begin("warm", "核对缩略图")
            if not created:
                return jsonify({"status": "error", "busy": True, "task": task,
                                "message": "已有另一项缩略图任务正在执行"}), 409
            snap = warm_thumbs_background(force=True, task_id=task["id"])
            if snap and snap.get("state") == "error":
                return jsonify({"status": "error",
                                "error": snap.get("error") or "预热启动失败",
                                "task": snap}), 500
            return jsonify({"status": "ok", "task": _thumb_task_snapshot(),
                            "reused": False})
        kind = "clear" if action == "clear" else "clear-orphans"
        stage = "停止预热" if action == "clear" else "核对缩略图"
        task, created = _thumb_task_begin(
            kind, stage, preempt_warm=(action == "clear"))
        if not created:
            return jsonify({"status": "error", "busy": True, "task": task,
                            "message": "已有另一项缩略图任务正在执行"}), 409
        task_id = task["id"]

        def _run() -> None:
            try:
                cb = _thumb_progress_cb(task_id)
                if action == "clear":
                    res = _clear_thumbs_cache(progress=cb)
                    total = int(res.get("total") or 0)
                    deleted = int(res.get("deleted") or 0)
                    failed = res.get("failed") or []
                    if total <= 0:
                        msg = "没有缓存文件可清理"
                    elif not failed:
                        msg = f"已清空 {deleted} 个缓存文件"
                    else:
                        msg = (f"已处理 {total} 个缓存文件：清空成功 {deleted} 个，"
                               f"未清空 {len(failed)} 个"
                               f"（{failed[0].get('error') or '原因未知'}）")
                    if res.get("was_warming"):
                        msg += ("（已停止预热）" if res.get("stopped_warm")
                                else "（预热未能及时停止，清理可能不完整）")
                    mark_dirty("thumbs")
                else:
                    res = _clear_thumbs_orphans(progress=cb)
                    total = int(res.get("total") or 0)
                    deleted = int(res.get("deleted") or 0)
                    failed = res.get("failed") or []
                    if not res.get("scan_complete", True):
                        roots = "、".join(res.get("skipped_roots") or [])
                        msg = ("部分缓存根暂时不可用"
                               + (f"（{roots}）" if roots else "")
                               + "，本次未清理")
                    elif total <= 0:
                        msg = "没有失效缩略图"
                    elif not failed:
                        msg = f"已清理 {deleted} 张失效缩略图"
                    else:
                        msg = (f"已处理 {total} 张失效缩略图：清理成功 {deleted} 张，"
                               f"未清理 {len(failed)} 张"
                               f"（{failed[0].get('error') or '原因未知'}）")
                    mark_dirty("thumbs")
                _thumb_task_finish(task_id, result=res, message=msg)
            except Exception as e:
                _thumb_task_finish(task_id, error=str(e) or e.__class__.__name__)

        try:
            threading.Thread(target=_run, daemon=True).start()
        except Exception as e:
            err = f"无法启动后台任务：{str(e).splitlines()[0]}"
            _thumb_task_finish(task_id, error=err)
            return jsonify({"status": "error", "error": err}), 500
        return jsonify({"status": "ok", "task": _thumb_task_snapshot()})

    @app.route("/api/thumbs/warm", methods=["POST"])
    def api_thumbs_warm():
        """立即重新预热全部缩略图 (force=True, 跳过 done 标志)。"""
        if _thumb_warm_state["running"]:
            return jsonify({"status": "already_running"})
        task, created = _thumb_task_begin("warm", "核对缩略图")
        if not created:
            return jsonify({"status": "already_running", "task": task})
        snap = warm_thumbs_background(force=True, task_id=task["id"])
        if snap and snap.get("state") == "error":
            return jsonify({"status": "error",
                            "error": snap.get("error") or "预热启动失败",
                            "task": snap}), 500
        return jsonify({"status": "started", "task": _thumb_task_snapshot()})

    @app.route("/api/thumbs/clear", methods=["POST"])
    def api_thumbs_clear():
        """清空缩略图缓存目录 (thumbs/ 下所有文件)。下次浏览原图时自动重建。
        不会删除原图, 仅清缓存。"""
        res = _clear_thumbs_cache()
        _reporter().log(f"🖼 缩略图缓存已清空: 删除 {res.get('deleted')} 个文件")
        return jsonify({"status": "ok", **res})

    @app.route("/api/thumbs/clear-orphans", methods=["POST"])
    def api_thumbs_clear_orphans():
        """只删除失效缩略图 (旧路径或旧版本残留), 不动当前图片的缓存。"""
        res = _clear_thumbs_orphans()
        if res.get("deleted"):
            _reporter().log(f"🧹 缩略图失效缓存已清理: 删除 {res.get('deleted')} 个")
        return jsonify({"status": "ok", **res})

    # ---------------- 程序退出 ----------------
    @app.route("/api/app/quit", methods=["POST"])
    def api_app_quit():
        """设置页「退出程序」按钮: 完全终止进程并释放所有占用端口。

        流程: 先立即返回 JSON 让前端收到响应 → 独立线程延迟 0.8s (等响应发出
        + 前端 toast) → 停全部后台线程 → 直接杀浏览器 driver 进程树 → os._exit(0)
        硬退出 (OS 立刻回收全部 socket/端口)。这里刻意不用 driver.quit():
        页面加载中它会卡十几秒, 期间 msedgedriver.exe 一直锁着程序目录,
        用户退出后删文件夹会提示「被另一个程序占用」(实测 17.8s)。"""
        global _quitting
        if _quitting:
            return jsonify({"status": "already_quitting"})
        _quitting = True
        _reporter().log("⏻ 收到退出指令, 正在停止服务并释放端口…")
        # 广播退出事件: 所有已打开的标签页 (SSE /api/events 连接) 收到后各自弹遮罩并
        # 尝试 window.close() —— 多窗口/多标签场景下一次退出全部关闭, 而不是只关点击的那个
        try:
            _hub.publish({"type": "app_quit"})
        except Exception:
            pass

        def _do_quit():
            time.sleep(0.8)  # 等 HTTP 响应发回浏览器
            print("🧹 正在清理...", flush=True)
            try:
                # 0. 摘托盘图标 + 关手机访问隧道 (os._exit 不触发 atexit/_cleanup)
                if _quit_hook is not None:
                    try:
                        _quit_hook()
                    except Exception:
                        pass
                # 1. 停后台循环: 元数据补全 / 缩略图预热
                _cancel_event.set()
                try:
                    _thumb_warm_state["abort"] = True
                except Exception:
                    pass
                # 2. 直接杀浏览器 driver 进程树 (os._exit 不触发 atexit;
                #    不用 driver.quit(), 它会卡十几秒并锁住程序目录)
                _kill_browsers_fast()
            finally:
                # 3. 硬退出: OS 立即回收端口 7790/78xx 与全部子进程句柄
                os._exit(0)

        threading.Thread(target=_do_quit, daemon=True).start()
        return jsonify({"status": "quitting"})

    # ---------------- 购物车 ----------------
    @app.route("/api/cart", methods=["GET"])
    def api_cart_list():
        with _db() as db:
            items = db.queue_list()
            thumbs = db.artwork_thumbs(it.get("artwork_id") for it in items)
        for it in items:
            it["thumb_url"] = thumbs.get(str(it.get("artwork_id"))) or ""
        return jsonify({"items": items})

    @app.route("/api/cart/retry-failed", methods=["POST"])
    def api_cart_retry_failed():
        """把所有失败任务重置为待下载并立即重跑, 返回被重置数量。"""
        with _db() as db:
            n = db.queue_reset_failed()
        if n:
            _launch_run_cart()
        return jsonify({"status": "ok", "resetted": n})

    @app.route("/api/cart/<int:item_id>/retry", methods=["POST"])
    def api_cart_retry(item_id: int):
        """单条重试: 该条重置为 pending 并只重跑它自己。"""
        with _db() as db:
            db.queue_update_status(item_id, "pending")
            # 确认存在, 否则报错
            exists = any(int(it["id"]) == item_id for it in db.queue_list())
        if not exists:
            return jsonify({"status": "error", "text": "任务不存在"}), 404
        _launch_run_cart([item_id])
        return jsonify({"status": "ok", "item_id": item_id})

    def _cart_add_item(db, data: dict) -> dict:
        """加一条购物车项: 入队 + 顺带把搜索已知的元数据写进 artworks/authors 表。
        供单个 /api/cart 与批量 /api/cart/batch-add 共用。

        pixez 式去重 , 返回 {reason, item_id?}:
          - 'in_queue'            : 同目标已有 pending/running 队列项 → 不重复插入;
          - 'already_downloaded'  : 作品已 DONE → 不开任务;
          - 'added'               : 正常入队。
        关键保护: 已在库且「已全部下载完成」(DONE) 的作品, 绝不重置状态/不覆盖元数据
        —— 否则 DONE 被降级成 NOT_YET, 状态显示错乱, 下载引擎也失去「整作品已下完」
        跳过能力 (2026-09-10 审计发现, 已记录)。

        force=True = 显式「重下修复」(2026-09-16 方案): 允许已 DONE 的作品入队并
        强制 overwrite 策略 (下载器把被覆盖的旧文件备份成 .bak)。**只有用户点了
        「♻ 重下修复」才会带 force** —— 「加入下载」(单个/批量) 永不传, 语义永远是
        "有则跳过、缺页补全", 所以批量场景不存在"该覆盖还是跳过"的猜测。"""
        force = bool(data.get("force"))
        item_type = data.get("item_type") or "artwork"
        aid = data.get("artwork_id")
        author_id = data.get("author_id")

        # ① 未完成队列里已有同目标 → 拒绝重复入队 (force 同理: 已在队列就等它跑)
        if db.queue_find_active(
                item_type,
                artwork_id=aid if item_type == "artwork" else None,
                author_id=author_id if item_type == "author_all" else None):
            return {"reason": "in_queue"}

        # ② 作品已下载完成 → 不开新任务 (partial/NOT_YET 允许入队补缺失页);
        #    显式强制重下 (force) 例外 —— 那正是"用官方源覆盖本地"的入口
        if item_type == "artwork" and aid and not force:
            info = db.get_work_info(str(aid))
            if info is not None and info.done:
                return {"reason": "already_downloaded"}

        item_id = db.queue_add(
            item_type=item_type,
            title=data.get("title"),
            author_id=author_id,
            author_name=data.get("author_name"),
            artwork_id=aid,
            page_count=data.get("page_count"),
            strategy=(DownloadStrategy.OVERWRITE.value if force
                      else (data.get("strategy") or DownloadStrategy.ONLY_NEW.value)),
            source_note=data.get("source_note") or "Web 加入清单",
            # 按页下载  只有作品项才认 pages; 不传 = 整部 (向后兼容)。
            # 注: page_count 始终是**远端总页数** (前端卡片带着), 绝不能改成选中页数 ——
            # 否则下面的 change_work_status(total_pages=...) 会把整部作品判成已下完。
            pages=(data.get("pages") if item_type == "artwork" else None),
        )
        if aid:
            if author_id and data.get("author_name"):
                db.upsert_author(str(author_id), str(data["author_name"]))
            raw_title = str(data.get("title") or "")
            m = re.match(r"^#\d+\s+(.*)$", raw_title)
            clean_title = m.group(1) if m else (raw_title or None)
            _info = db.get_artwork_metadata(str(aid))
            if _info is None or _info.get("status") != WSt.DONE:
                db.change_work_status(
                    str(aid), WSt.NOT_YET,
                    title=clean_title,
                    author_id=str(author_id) if author_id else None,
                    total_pages=data.get("page_count") or "hold",
                )
        return {"reason": "added", "item_id": item_id}

    @app.route("/api/cart", methods=["POST"])
    def api_cart_add():
        data = request.get_json(silent=True) or {}
        with _db() as db:
            res = _cart_add_item(db, data)
        # 已在队列/已下载: 409 语义 + reason, 前端据此给明确提示且不启动下载
        if res["reason"] != "added":
            return jsonify({"status": "ignored", **res}), 409
        return jsonify({"status": "ok", **res})

    @app.route("/api/cart/batch-add", methods=["POST"])
    def api_cart_batch_add():
        """图库批量加入清单: items=[{artwork_id,title,author_id,author_name,page_count},...]。
        前端已按作品去重 (图片视图选中多张自动归并到所属作品)。缺 ID 跳过计数;
        已在队列/已下载由 _cart_add_item 拦截并分类计数 (不重复开任务)。"""
        data = request.get_json(silent=True) or {}
        items = data.get("items") or []
        if not isinstance(items, list):
            return jsonify({"status": "error", "error": "items 必须是数组"}), 400
        counts = {"added": 0, "in_queue": 0, "already_downloaded": 0, "invalid": 0}
        with _db() as db:
            for it in items:
                if not isinstance(it, dict) or not it.get("artwork_id"):
                    counts["invalid"] += 1
                    continue
                res = _cart_add_item(db, {
                    "artwork_id": str(it["artwork_id"]),
                    "title": it.get("title"),
                    "author_id": it.get("author_id"),
                    "author_name": it.get("author_name"),
                    "page_count": it.get("page_count"),
                })
                counts[res["reason"]] += 1
        return jsonify({"status": "ok", **counts,
                        "skipped": counts["in_queue"] + counts["already_downloaded"]
                                 + counts["invalid"]})

    @app.route("/api/library/download-status", methods=["GET"])
    def api_library_download_status():
        """批量查作品/作者下载态, 供搜索结果按钮 pixez 式回显:
        ?ids=<作品ID逗号分隔>&author_ids=<作者UID逗号分隔>"""
        ids = [x for x in str(request.args.get("ids") or "").split(",") if x.strip()]
        author_ids = [x for x in str(request.args.get("author_ids") or "").split(",")
                      if x.strip()]
        with _db() as db:
            return jsonify({
                "works": db.artwork_download_states(ids),
                "authors": db.author_queue_state(author_ids),
            })

    @app.route("/api/cart/<int:item_id>", methods=["DELETE"])
    def api_cart_remove(item_id: int):
        with _db() as db:
            db.queue_remove(item_id)
        return jsonify({"status": "ok"})

    @app.route("/api/cart/clear", methods=["POST"])
    def api_cart_clear():
        """清空下载队列。scope 与「下载任务」页四个筛选栏一一对应:
        all(全部, 默认) / running(未完成) / done(已完成) / failed(失败)。

        「清空一条进行中的任务」= 撤销该次下载
。所以清掉的行**真的不会被下载**, 兑现方式在引擎侧:
          - 每项开跑前先 queue_claim_item 认领, 认领不到 (行已被清掉) → 整项跳过;
          - 正在跑的那一项, 引擎注册的 abort 回调逐页回查 queue_item_alive,
            行没了 → 当前作品立刻中止 (已下好的页保留, 图库里如实显示成「缺页」)。
        本接口自己不需要动 _cancel_event —— 那会把元数据补全等无关后台循环也停掉。
        """
        data = request.get_json(silent=True) or {}
        scope = str(data.get("scope") or request.args.get("scope") or "all")
        with _db() as db:
            n = db.queue_clear_scope(scope)
        return jsonify({"status": "ok", "removed": n, "scope": scope})

    @app.route("/api/cart/download", methods=["POST"])
    def api_cart_download():
        data = request.get_json(silent=True) or {}
        try:
            strategy = DownloadStrategy(data.get("strategy") or DownloadStrategy.ONLY_NEW.value)
        except Exception:
            strategy = DownloadStrategy.ONLY_NEW
        _launch_run_cart(strategy=strategy)
        return jsonify({"status": "started"})

    def _backup_work_files(db, img_root: Path, aid: str) -> dict:
        """重下修复前, 把该作品当前已落盘的每张图复制一份 `.bak` 再开下载。

        为什么要在这里做 (2026-09-16 实测发现): 下载器只在「它自己的落盘路径已存在文件」
        时才备份 .bak; 而用户的图库大多被手工分类进 `X图/作者_ID/` 这类子目录, 下载器的
        落盘目录未必等于当前文件所在目录 → 覆盖发生了却没有 .bak, 「备份管理」形同虚设。
        这里按数据库里**真实的 local_path** 逐张备份, 与下载器落盘位置无关, 保证"覆盖前
        一定留过一份旧文件"。.bak 不参与对账(后缀不匹配图片), 不会产生幽灵记录。

        与下载器共用 ensure_overwrite_backup: 上一轮旧图尚未恢复时沿用原 `.bak`，
        绝不用失败新图覆盖用户回执里给过的可恢复副本。"""
        out = {"count": 0, "created": 0, "reused": 0, "refused": []}
        try:
            rows = db.conn.execute(
                "SELECT local_path, md5, file_size_bytes FROM pages "
                "WHERE artwork_id=? AND local_path IS NOT NULL AND local_path <> ''",
                (str(aid),)).fetchall()
        except Exception:
            return out
        for r in rows:
            rel = str(r[0]).replace("\\", "/")
            try:
                src = img_root / rel
                if not src.is_file():
                    continue
                bak = src.with_name(src.name + ".bak")
                plan = ensure_overwrite_backup(src, bak, r[1], r[2])
                if plan.get("action") == "refuse":
                    out["refused"].append({
                        "path": str(src), "reason": plan.get("reason") or "无法核验"})
                    continue
                out["count"] += 1
                if plan.get("action") == "reuse":
                    out["reused"] += 1
                else:
                    out["created"] += 1
            except Exception as e:
                out["refused"].append({"path": str(src), "reason": str(e)})
        return out

    @app.route("/api/cart/repair", methods=["POST"])
    def api_cart_repair():
        """♻ 重下修复: 用官方源**覆盖重下**选中的作品 (旧文件自动备份为 .bak)。

        与「加入下载」的区别只在**意图是否显式声明** —— 这个接口永远是"覆盖重下",
        所以批量也无需任何隐式判定 (2026-09-16 方案):
          - 「加入下载」(单个/批量) = 有则跳过、缺页补全, 永不覆盖;
          - 「重下修复」= 永远覆盖, 必须由用户点这个按钮来表达。
        只接受纯数字 pixiv 作品 (外来源/合并产物没有可重下的官方源, 如实跳过并给出原因)。
        入队后只跑刚入队的这几条 (only_ids) 且固定 overwrite 策略,
        不会把队列里其他普通任务也一起变成"覆盖"。"""
        data = request.get_json(silent=True) or {}
        raw_ids = [str(x) for x in (data.get("ids") or []) if str(x).strip()]
        if not raw_ids:
            return jsonify({"status": "error", "error": "缺少作品 ids"}), 400
        if _cart_busy.is_set():
            return jsonify({"status": "error",
                            "error": "已有下载任务在运行，等它结束再重下修复"
                                     "（避免两套下载策略混在一轮里）"}), 409
        ids = list(dict.fromkeys(raw_ids))
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
        out = {"added": 0, "in_queue": 0, "skipped": [], "item_ids": [],
               "backed_up": 0, "backup_reused": 0}
        with _db() as db:
            for aid in ids:
                if not aid.isdigit():
                    out["skipped"].append({"artwork_id": aid,
                                           "reason": "非 pixiv 作品，没有官方源可重下"})
                    continue
                meta = db.get_artwork_metadata(aid)
                if meta is None:
                    out["skipped"].append({"artwork_id": aid, "reason": "不在库中"})
                    continue
                # 先确认旧图备份; 无法核验时不得入队覆盖 (避免把原图唯一副本冲掉)
                backup = _backup_work_files(db, img_root, aid)
                if backup["refused"]:
                    first = backup["refused"][0]
                    out["skipped"].append({
                        "artwork_id": aid,
                        "reason": ("上一轮原图备份无法核验，已停止覆盖；"
                                   f"请先按备份路径恢复（{first['path']}："
                                   f"{first['reason']}）")})
                    continue
                res = _cart_add_item(db, {
                    "item_type": "artwork", "artwork_id": aid,
                    "title": meta.get("title"),
                    "author_id": meta.get("author_id"),
                    "author_name": meta.get("author_name"),
                    "page_count": meta.get("page_count") or meta.get("total_pages"),
                    "strategy": DownloadStrategy.OVERWRITE.value,
                    "force": True,
                    "source_note": "重下修复（覆盖本地）",
                })
                if res.get("reason") == "added":
                    # 入队成功 = 这一轮马上会覆盖本地 → 按 DB 里的真实路径逐张留 .bak
                    out["backed_up"] += backup["count"]
                    out["backup_reused"] += backup["reused"]
                    out["added"] += 1
                    out["item_ids"].append(res["item_id"])
                elif res.get("reason") == "in_queue":
                    out["in_queue"] += 1
                else:
                    out["skipped"].append({"artwork_id": aid,
                                           "reason": res.get("reason") or "未入队"})
        if out["added"]:
            audit_log.record("update", "重下修复（覆盖本地）",
                             f"{out['added']} 个作品将用官方源覆盖重下"
                             f"（旧文件备份为 .bak：{out['backed_up']} 张）",
                             out["added"], ids=ids)
            _launch_run_cart(only_ids=out["item_ids"], strategy=DownloadStrategy.OVERWRITE)
        return jsonify({"status": "ok", **out})

    @app.route("/api/tasks/stop", methods=["POST"])
    def api_tasks_stop():
        _cancel_event.set()
        return jsonify({"status": "stopping"})

    # ---------------- 图库管理 ----------------
    # ---- 来源治理: 记录/解析来源 URL → 归类; 无 URL 才进反搜 (2026-09-10 方案) ----
    _SOURCE_SITES = {
        "pixiv": ("pixiv", "Pixiv 插画站"),
        "twitter": ("twitter", "X / Twitter"),
        "bili": ("bili", "bilibili"),
        "ggac": ("ggac", "GGAC 专业画师社区"),
        "danbooru": ("danbooru", "Danbooru 图站"),
        "saucenao": ("saucenao", "SauceNAO 识图站"),
        "artstation": ("artstation", "ArtStation 作品集"),
        "deviantart": ("deviantart", "DeviantArt 图站"),
        "niconico": ("niconico", "Nico静画"),
        "skeb": ("skeb", "Skeb 约稿"),
        "yandere": ("yandere", "yande.re"),
        "konachan": ("konachan", "Konachan"),
        "gelbooru": ("gelbooru", "Gelbooru"),
        "sankaku": ("sankaku", "Sankaku Channel"),
        "safebooru": ("safebooru", "Safebooru"),
        "zerochan": ("zerochan", "Zerochan"),
        "animepictures": ("animepictures", "Anime-Pictures"),
        "drawr": ("drawr", "drawr"),
        "shutterstock": ("shutterstock", "Shutterstock"),
        "mangadex": ("mangadex", "MangaDex"),
        "fakku": ("fakku", "FAKKU"),
        "kemono": ("kemono", "Kemono"),
        "nhentai": ("nhentai", "nHentai"),
        "ehentai": ("ehentai", "E-Hentai"),
        "bcy": ("bcy", "bcy.net"),
        "medibang": ("medibang", "MediBang"),
        "portalgraphics": ("portalgraphics", "PortalGraphics"),
        "madokami": ("madokami", "Madokami"),
        "doujinshi": ("doujinshi", "DoujinshiDB"),
        "2dmarket": ("2dmarket", "2D-Market"),
    }
    # 域名白名单: 站点键 → URL host 片段 (供 _classify_url 归类, 不提取作品 ID)
    _SOURCE_HOSTS = {
        "twitter": ("twitter.com", "x.com"),
        "bili": ("bilibili.com", "b23.tv"),
        "ggac": ("ggac.com",),
        "danbooru": ("danbooru.com", "donmai.us"),
        "saucenao": ("saucenao.com",),
        "artstation": ("artstation.com",),
        "deviantart": ("deviantart.com",),
        "niconico": ("nicovideo.jp",),
        "skeb": ("skeb.jp",),
        "yandere": ("yande.re",),
        "konachan": ("konachan.com", "konachan.net"),
        "gelbooru": ("gelbooru.com",),
        "sankaku": ("sankakucomplex.com",),
        "safebooru": ("safebooru.org",),
        "zerochan": ("zerochan.net",),
        "animepictures": ("anime-pictures.net",),
        "drawr": ("drawr.net",),
        "shutterstock": ("shutterstock.com",),
        "mangadex": ("mangadex.org",),
        "fakku": ("fakku.net",),
        "kemono": ("kemono.party",),
        "nhentai": ("nhentai.net",),
        "ehentai": ("e-hentai.org",),
        "bcy": ("bcy.net",),
        "medibang": ("medibang.com",),
        "portalgraphics": ("portalgraphics.net",),
        "madokami": ("madokami.com",),
        "doujinshi": ("doujinshi.org",),
        "2dmarket": ("2d-market.com",),
    }

    def _classify_url(url: str) -> "dict | None":
        """解析来源 URL → {site, label, artwork_id?, handle?, note}；无法识别返回 None。
        pixiv 优先提取作品页/作者页 ID, 其余站点只归类不推断作品 ID;
        画师主页 URL (artstation/twitter/skeb/deviantart/ggac 等) 顺带提取账号 handle,
        供 source-set 自动落 source_author。"""
        if not url:
            return None
        u = str(url).strip().lower()
        note = ""
        if "pixiv.net" in u:
            m = re.search(r"pixiv\.net/(?:[a-z]{2}/)?artworks/(\d+)", u)
            if m:
                return {"site": "pixiv", "label": "Pixiv 插画站",
                        "artwork_id": m.group(1), "note": "作品页"}
            m2 = re.search(r"pixiv\.net/(?:[a-z]{2}/)?users/(\d+)", u)
            if m2:
                return {"site": "pixiv", "label": "Pixiv 插画站",
                        "artwork_id": None, "handle": m2.group(1), "note": "作者主页"}
            return {"site": "pixiv", "label": "Pixiv 插画站",
                    "artwork_id": None, "note": "站点页面"}
        # 画师主页/账号 URL → 域名后第一段即账号 (排除非账号路径段, 如 artstation.com/artwork/…)
        _HANDLE_HOSTS = {"artstation.com", "twitter.com", "x.com", "skeb.jp",
                         "deviantart.com", "ggac.com"}
        _NON_HANDLE_SEG = {"artwork", "artworks", "posts", "post", "view", "users",
                           "user", "u", "artist", "authors", "profile", "art",
                           "home", "settings", "gallery", "projects", "store", "status",
                           "search", "explore", "login", "signup", "about", "jobs",
                           "work", "feed", "portfolio", "prints", "subscriptions",
                           "video", "space", "opus", "notifications", "messages"}
        for key in _SOURCE_SITES:
            if key == "pixiv":
                continue
            for host in _SOURCE_HOSTS.get(key, ()):
                if host not in u:
                    continue
                seg = ""
                m = re.match(r"https?://[^/]+/(?:@)?([^/?#]+)", u)
                if m:
                    seg = m.group(1).strip("/").lower()
                if host in _HANDLE_HOSTS and seg and seg not in _NON_HANDLE_SEG:
                    return {"site": key, "label": _SOURCE_SITES[key][1],
                            "artwork_id": None, "handle": seg, "note": ""}
                return {"site": key, "label": _SOURCE_SITES[key][1],
                        "artwork_id": None, "note": ""}
        if "http://" in u or "https://" in u:
            return None  # 是 URL 但站点未知
        return None

    @app.route("/api/library/source-detect")
    def api_library_source_detect():
        """检测作品来源 URL: 有 URL → 解析归类; 无 → 提示进反搜。"""
        aid = str(request.args.get("artwork_id") or "")
        if not aid:
            return jsonify({"status": "error", "error": "缺少 artwork_id"}), 400
        with _db() as db:
            row = db.conn.execute(
                "SELECT source, source_url FROM artworks WHERE artwork_id=?",
                (aid,)).fetchone()
        if row is None:
            return jsonify({"status": "error", "error": "作品不存在"}), 404
        url = (row["source_url"] or "").strip() if row["source_url"] else ""
        return jsonify({
            "artwork_id": aid,
            "source": row["source"] or "pixiv",
            "has_url": bool(url),
            "url": url,
            "detected": _classify_url(url) if url else None,
        })

    @app.route("/api/library/source-set", methods=["POST"])
    def api_library_source_set():
        """保存来源 URL（可选同时写 source 归类）。校验 source 必须是已知站点键。
        可选 author_name/author_id: 反搜确认当场把作者建库并关联作品
        (仅当作品尚无作者或作者为 local_ 本地作者时, 不覆盖已有 pixiv 作者)。"""
        data = request.get_json(silent=True) or {}
        aid = str(data.get("artwork_id") or "")
        if not aid:
            return jsonify({"status": "error", "error": "缺少 artwork_id"}), 400
        fields = {}
        url = str(data.get("source_url") or "").strip()
        if url:
            fields["source_url"] = url
        src = str(data.get("source") or "").strip()
        if src:
            if src not in _SOURCE_SITES and src not in ("other", "pixiv"):
                return jsonify({"status": "error",
                                "error": f"未知来源站点: {src}"}), 400
            fields["source"] = src
        sa = str(data.get("source_author") or "").strip()
        if sa:
            fields["source_author"] = sa
        # URL 里带画师账号 (画师主页链接) → 自动落 source_author (只增不覆盖, 用户未显式给时)
        if url and not sa:
            det = _classify_url(url)
            if det and det.get("handle"):
                with _db() as db:
                    cur = db.get_artwork_metadata(aid) or {}
                    if not str(cur.get("source_author") or "").strip():
                        fields.setdefault("source_author", str(det["handle"]))
        # 只带作者信息(无来源字段)也应允许 —— 用于把拆出来的图重新挂回作者
        # (拆分后想改回作者, 却因 fields 为空被 400 挡掉)
        _aid_in = str(data.get("author_id") or "").strip()
        _aname_in = str(data.get("author_name") or "").strip()
        if not fields and not (_aid_in or _aname_in):
            return jsonify({"status": "error", "error": "没有可写入的字段"}), 400
        author_id_out = None
        _rk: list = []
        with _db() as db:
            if fields:                    # 只给作者时 fields 为空, 跳过来源字段更新
                db.update_artwork(aid, **fields)
            # 反搜确认附带作者信息: 建作者记录 + 关联到作品
            a_id = str(data.get("author_id") or "").strip()
            a_name = str(data.get("author_name") or "").strip()
            if a_id or a_name:
                cur = db.get_artwork_metadata(aid)
                existing = (cur or {}).get("author_id") or ""
                # 安全: 已有 pixiv 作者不覆盖; 仅空作者或本地作者时可补
                if not existing or str(existing).startswith("local_"):
                    target_id = None
                    if a_id and a_id.isdigit():
                        if a_name:
                            db.upsert_author(a_id, a_name)
                        target_id = a_id
                    elif a_name:
                        # 外来源作者: 用「站点 + 账号」当身份 (账号稳定, 显示名只是名字),
                        # 同一个人不会因为"显示名/账号/改名"被拆成两条作者记录
                        _site = fields.get("source") or (cur or {}).get("source") or ""
                        _hd = (fields.get("source_author")
                               or (cur or {}).get("source_author") or "")
                        target_id = db.create_or_get_local_author(
                            a_name, source=str(_site), handle=str(_hd))
                    if target_id:
                        db.set_artworks_author([aid], target_id)
                        author_id_out = target_id
            # 来源一确认就顺带纠正身份: 合并产物一旦被标明是外部来源
            # (推特/ArtStation/…), 主键与标题就该从 merged_xxx 变成 ext_ 语义, 不能一直背着
            # 「合并」身份。只动 merged_ 前缀的作品, 纯 pixiv 合并产物不受影响。
            if fields.get("source") or fields.get("source_url"):
                try:
                    _rk = db.reidentify_merged_external(only_aid=aid)
                except Exception:
                    _rk = []
        resp = {"status": "ok", "updated": fields}
        if author_id_out:
            resp["author_id"] = author_id_out
        if _rk:
            # ID 变了 → 告诉前端新主键, 否则它还在按旧 ID 发后续请求
            resp["reidentified"] = [{"old": o, "new": n} for o, n in _rk]
            resp["artwork_id"] = _rk[-1][1]
        _parts = []
        if "source_url" in fields:
            _parts.append(f"来源URL={fields['source_url']}")
        if "source" in fields:
            _parts.append(f"来源={fields['source']}")
        if "source_author" in fields:
            _parts.append(f"来源作者={fields['source_author']}")
        if author_id_out:
            _parts.append(f"作者→{author_id_out}")
        audit_log.record("update", "标注来源",
                         f"{_labels_inline([aid])}：" + "，".join(_parts), 1, ids=[aid])
        return jsonify(resp)

    def _pixiv_http_session():
        """用本地 cookies.bin/account.json 构建 pixiv 直连会话 (与下载/查询同一套)。"""
        from utils.sec import load_cookies_smart
        from core.search_client import build_pixiv_http_session
        cf = Path(paths.user_data(_config["paths"]["cookies_filename"]))
        cookies = load_cookies_smart(str(cf), upgrade=False)
        uid = ""
        try:
            acc = json.loads(
                (paths.data_root() / "account.json").read_text(encoding="utf-8"))
            uid = str(acc.get("user_id") or "")
        except Exception:
            pass
        return build_pixiv_http_session(cookies, uid)

    def _apply_claim_moves(res: dict, img_root: Path) -> "tuple[int,int]":
        """执行认领/批量认领返回的物理移动: 同字节已存在 → 删源, 否则 rename。
        返回 (moved, dropped)。与 merge-pages 接口同一套物理规则。"""
        moved = dropped = 0
        for src_rel, dst_rel in res["rel_moves"]:
            try:
                s = Path(img_root) / src_rel
                d = Path(img_root) / dst_rel
                if s.is_file() and s != d:
                    d.parent.mkdir(parents=True, exist_ok=True)
                    if d.exists() and d.is_file() and d.stat().st_size == s.stat().st_size:
                        s.unlink(missing_ok=True)
                    else:
                        s.replace(d)
                    moved += 1
            except Exception:
                continue
        for rel in res.get("drop_files", []):
            try:
                (Path(img_root) / rel).unlink(missing_ok=True)
                dropped += 1
            except Exception:
                continue
        return moved, dropped

    # 🪄 批量认领散落页的后台进度 (与 _SRC_SEARCH 同款)
    _CLAIM_BATCH = {
        "running": False, "total": 0, "done": 0, "ok": 0, "failed": 0,
        "current": "", "results": None, "error": "",
        "started_at": None, "finished_at": None}

    @app.route("/api/library/claim-pixiv", methods=["POST"])
    def api_library_claim_pixiv():
        """✅ 认领转正: 把本地占位作品 (merged_xxx/ext_xxx) 变成真正的 pixiv 作品。

        body: {"artwork_id": 本地作品ID, "pixiv_id": "88007979"}
        当场拉 pixiv ajax 权威元数据 (标题/作者/页数/R18), 文件名 {pid}_pN 定页码,
        文件规范重命名、旧作品删除合并; 页 origin='web'。身份对不上/目标已被别的图占用
        一律拒绝, 绝不覆盖 (db.claim_pixiv_work 内硬闸)。"""
        data = request.get_json(silent=True) or {}
        old_id = str(data.get("artwork_id") or "").strip()
        pid = str(data.get("pixiv_id") or "").strip()
        if not old_id or not pid:
            return jsonify({"status": "error",
                            "message": "缺少 artwork_id 或 pixiv_id"}), 400
        if not pid.isdigit():
            return jsonify({"status": "error", "message": "pixiv_id 必须是纯数字"}), 400
        if old_id == pid:
            return jsonify({"status": "error",
                            "message": "该作品已经是正式 pixiv 作品"}), 400
        session = _pixiv_http_session()
        if session is None:
            return jsonify({"status": "error",
                            "message": "本地无可用的 pixiv 登录 cookies，"
                                       "请到「设置」页登录后再认领"}), 400
        from core.search_client import http_fetch_illust, ArtworkNotFoundError
        try:
            info = http_fetch_illust(session, pid)
        except PermissionError as e:
            return jsonify({"status": "error",
                            "message": f"pixiv 登录态已失效，请重新登录后再试（{e}）"}), 400
        except ArtworkNotFoundError:
            return jsonify({"status": "error",
                            "message": f"pixiv 上不存在作品 #{pid}（已删除或 ID 有误）"}), 404
        except Exception as e:
            return jsonify({"status": "error",
                            "message": f"拉取 pixiv 信息失败: {str(e).splitlines()[0]}"}), 502

        img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
        old_label = _labels([old_id]).get(old_id) or old_id
        try:
            with _db() as db:
                res = db.claim_pixiv_work(old_id, pid, info=info, img_root=img_root)
        except ValueError as e:
            return jsonify({"status": "error", "message": str(e)}), 400
        # DB 提交后执行文件重命名 + 同字节删重 (与合并接口同一套物理移动)
        moved, dropped = _apply_claim_moves(res, img_root)
        audit_log.record(
            "update", "认领转正",
            f"{old_label} 认领为 pixiv 作品 #{pid}《{res.get('title') or ''}》"
            f" · 作者 {res.get('author_name') or ''}：{len(res['pages'])} 页转正"
            + (f"，{moved} 个文件重命名" if moved else "")
            + (f"，{dropped} 个重复文件删除" if dropped else ""),
            len(res["pages"]), ids=[pid])
        return jsonify({"status": "ok", **res, "files_moved": moved,
                        "files_dropped": dropped})

    @app.route("/api/library/claim-scan", methods=["POST"])
    def api_library_claim_scan():
        """🪄 离线扫描「散落的 pixiv 页」: 所有非数字 ID 作品 (merged_/ext_/...) 里,
        文件名自带 {pid}_pN 的页本该属于哪个正式作品。不联网、不改库。
        返回 ready(全部页同一 pid, 可直接认领) / mixed(多 pid 混杂, 需先拆) / no_id。"""
        with _db() as db:
            scan = db.scan_claimable_pixiv_works()
        return jsonify({"status": "ok", **scan})

    @app.route("/api/library/claim-batch/status", methods=["GET"])
    def api_library_claim_batch_status():
        return jsonify(_CLAIM_BATCH)

    @app.route("/api/library/claim-batch", methods=["POST"])
    def api_library_claim_batch():
        """🪄 批量认领转正: body {"items":[{"artwork_id": 占位ID, "pixiv_id": pid}, ...]}。
        后台线程串行: 同一 pid 的 ajax 权威信息只拉一次 → claim_pixiv_work 硬闸校验
        → 文件重命名/删重。单条失败(身份不符/异图占用/404)只记录, 不拖垮整批;
        cookies 失效(403)整批中止。进度走 /api/library/claim-batch/status 轮询。"""
        data = request.get_json(silent=True) or {}
        items = data.get("items") or []
        clean, seen = [], set()
        for it in items:
            aid = str((it or {}).get("artwork_id") or "").strip()
            pid = str((it or {}).get("pixiv_id") or "").strip()
            if not aid or not pid.isdigit() or aid == pid:
                continue
            k = (aid, pid)
            if k not in seen:
                seen.add(k)
                clean.append({"artwork_id": aid, "pixiv_id": pid})
        if not clean:
            return jsonify({"status": "error",
                            "message": "没有可认领的条目（需指定非数字作品 ID + 纯数字 pixiv ID）"}), 400
        if _CLAIM_BATCH["running"]:
            return jsonify({"status": "error",
                            "message": "已有批量认领任务进行中，请等待完成"}), 409

        session = _pixiv_http_session()
        if session is None:
            return jsonify({"status": "error",
                            "message": "本地无可用的 pixiv 登录 cookies，请到「设置」页登录"}), 400
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
        _CLAIM_BATCH.update(running=True, total=len(clean), done=0, ok=0, failed=0,
                            current="", results=[], error="",
                            started_at=time.time(), finished_at=None)

        def _task():
            from core.search_client import http_fetch_illust, ArtworkNotFoundError
            info_cache: "dict[str, object]" = {}

            def _info(pid: str):
                if pid not in info_cache:
                    info_cache[pid] = http_fetch_illust(session, pid)
                return info_cache[pid]

            labels = _labels([it["artwork_id"] for it in clean])
            try:
                for i, it in enumerate(clean, 1):
                    aid, pid = it["artwork_id"], it["pixiv_id"]
                    _CLAIM_BATCH["current"] = f"{aid} → #{pid}"
                    row = {"artwork_id": aid, "pixiv_id": pid, "ok": False,
                           "title": "", "pages": 0, "files_moved": 0, "error": ""}
                    try:
                        info = _info(pid)
                    except PermissionError as e:
                        row["error"] = f"登录态失效（{str(e).splitlines()[0]}），整批中止"
                        _CLAIM_BATCH["results"].append(row)
                        _CLAIM_BATCH.update(
                            done=i, failed=_CLAIM_BATCH["failed"] + 1,
                            error=row["error"], running=False, finished_at=time.time())
                        return
                    except ArtworkNotFoundError:
                        row["error"] = "pixiv 上不存在该作品（已删除或 ID 有误）"
                    except Exception as e:
                        row["error"] = f"拉取信息失败: {str(e).splitlines()[0]}"
                    else:
                        try:
                            with _db() as db:
                                res = db.claim_pixiv_work(aid, pid, info=info,
                                                          img_root=img_root)
                            moved, dropped = _apply_claim_moves(res, img_root)
                            row.update(ok=True, title=res.get("title") or "",
                                       pages=len(res["pages"]), files_moved=moved)
                            audit_log.record(
                                "update", "批量认领转正",
                                f"{labels.get(aid) or aid} 认领为 pixiv 作品 #{pid}"
                                f"《{row['title']}》：{row['pages']} 页"
                                + (f"，{moved} 个文件重命名" if moved else ""),
                                row["pages"], ids=[pid])
                        except ValueError as e:
                            row["error"] = str(e)
                        except Exception as e:
                            row["error"] = f"系统错误: {str(e).splitlines()[0]}"
                    _CLAIM_BATCH["results"].append(row)
                    _CLAIM_BATCH.update(done=i,
                                       ok=_CLAIM_BATCH["ok"] + (1 if row["ok"] else 0),
                                       failed=_CLAIM_BATCH["failed"]
                                       + (0 if row["ok"] else 1))
                _CLAIM_BATCH.update(running=False, finished_at=time.time())
            except Exception as e:
                _CLAIM_BATCH.update(running=False, error=f"批量任务异常: {e}",
                                    finished_at=time.time())
            finally:
                # 非 HTTP 触发的写入 → 显式登记 (转正会改作品/页/来源分类);
                # 一个都没转正成功就不登记
                if _CLAIM_BATCH.get("ok"):
                    mark_dirty("artworks", "pages", "sources", "authors", "facets", "stats")

        threading.Thread(target=_task, daemon=True, name="claim-batch").start()
        return jsonify({"status": "started", "total": len(clean)})

    def _fill_filename_hits_author(hits: "list[dict]") -> None:
        """给「文件名捷径」命中的行补上作者 —— **只查本地 DB, 不联网**。

        文件名 `{pid}_pN` 只给出**作品 ID**, 给不出作者。这里以前把 `author_name`/`author_id`
        写死成空串, 于是结果行只剩「✅ 命中 Pixiv #xxx」, 作者一栏空着、确认框里也没有
        「作者 = …」那一行 —— `115531046`: 作品 ID 明明 能直接打开原网页,
        系统却说没识别出作者。而本地 `artworks`/`authors` 里其实早就记着这位作者了。

        库里有就填, 库里没有(占位作品/未入库)才留空 —— 保持这条捷径「秒回、不启浏览器」的性质。
        `author_src` 仍标 `filename`: 身份(作品 ID)确实来自文件名, 前端那颗
        「🟡 文件名自带ID·待确认」黄标不能因此变成「以图搜图命中」。
        """
        want = sorted({str(h["artwork_id"]) for h in hits if h.get("artwork_id")})
        if not want:
            return
        got = {}
        with _db() as db:
            ph = ",".join("?" * len(want))
            for ar in db.conn.execute(
                    "SELECT a.artwork_id AS aid, a.author_id AS auid, u.name AS aname "
                    "FROM artworks a LEFT JOIN authors u ON u.author_id = a.author_id "
                    f"WHERE a.artwork_id IN ({ph})", want):
                if ar["auid"]:
                    got[str(ar["aid"])] = (str(ar["aname"] or ""), str(ar["auid"]))
        for h in hits:
            nm, auid = got.get(str(h["artwork_id"]), ("", ""))
            if auid:
                h["author_name"], h["author_id"] = nm, auid

    @app.route("/api/library/source-search", methods=["POST"])
    def api_library_source_search():
        """对作品本地页跑 SauceNAO 反搜 (假设 pixiv 来源), 返回逐张命中。
        最多搜前 6 张, 串行; 任一失败不拖垮整次。
        后台线程执行, 进度经 /api/reverse/status 的 src_search 字段轮询 (前端弹窗进度条)。"""
        data = request.get_json(silent=True) or {}
        aid = str(data.get("artwork_id") or "")
        if not aid:
            return jsonify({"status": "error", "error": "缺少 artwork_id"}), 400
        # saucenao='force': 即使文件名自带 pixiv ID 也强制上传 SauceNAO 以图搜图核对
        force_sn = str(data.get("saucenao") or "") == "force"
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
        rows = []
        with _db() as db:
            rows = db.conn.execute(
                "SELECT local_path FROM pages WHERE artwork_id=? "
                "AND local_path IS NOT NULL AND local_path != '' "
                "ORDER BY page_num LIMIT 6", (aid,)).fetchall()
        if not rows:
            return jsonify({"status": "error", "error": "该作品无本地图片"}), 400
        # 文件名捷径 (信任链: 文件名自带作品 ID 高于 SauceNAO): 文件名已是 {pid}_pN 规范
        # 命名时直接给出结论, 不耗 SauceNAO 配额/不启浏览器; 命中的页不再上传反搜。
        from db.store import pixiv_natural_key
        filename_hits, sn_rows = [], []
        for r in rows:
            lp = r["local_path"]
            nkey = None if force_sn else pixiv_natural_key(Path(lp).name)
            if nkey:
                filename_hits.append({
                    "file": lp, "site": "pixiv", "artwork_id": nkey[0],
                    "author_name": "", "author_id": "",
                    "url": f"https://www.pixiv.net/artworks/{nkey[0]}",
                    "handle": "", "author_src": "filename", "page": nkey[1]})
            else:
                sn_rows.append(r)
        _fill_filename_hits_author(filename_hits)
        st = _SRC_SEARCH
        if st["running"]:
            return jsonify({"status": "error", "error": "已有反搜来源任务进行中，请稍候再试"}), 409
        st.update(running=True, artwork_id=aid, total=len(rows), done=0,
                  current="", phase="running", error="", result=None,
                  started_at=time.time(), finished_at=None)

        def _task():
            from core.reverse_search import ReverseSearch
            hits = list(filename_hits)
            for i, h in enumerate(hits, 1):
                st["current"] = h["file"]
                st["done"] = i
            if not sn_rows:
                # 全部页都能从文件名定身份 → 不起浏览器, 秒回
                st["phase"] = "done"
                st["result"] = hits
                st["running"] = False
                st["finished_at"] = time.time()
                return
            try:
                from utils.reporter import PrintReporter
                with ReverseSearch(search_path=str(img_root), config=_config,
                                   reporter=PrintReporter()) as rs:
                    for r in sn_rows:
                        i = len(hits) + 1
                        lp = r["local_path"]
                        st["current"] = lp
                        st["done"] = i - 1
                        abs_path = (Path(img_root) / lp).resolve()
                        if not abs_path.is_file():
                            hits.append({"file": lp, "error": "本地文件不存在"})
                            st["done"] = i
                            continue
                        try:
                            hit = rs.search_by_image(abs_path, detail=True)
                            hits.append({
                                "file": lp,
                                "site": hit.get("site"),
                                "artwork_id": hit.get("artwork_id"),
                                "author_name": hit.get("author_name"),
                                "author_id": hit.get("author_id"),
                                "url": hit.get("url") or "",
                                "handle": hit.get("handle") or "",
                                # page=源网页当前作者(权威) / handle=URL 里的账号 /
                                # saucenao_index=第三方索引快照(可能过时, 界面需提示核对)
                                "author_src": hit.get("author_src") or "",
                            })
                        except Exception as e:
                            hits.append({"file": lp, "error": str(e).splitlines()[0]})
                        st["done"] = i
                st["phase"] = "done"
            except Exception as e:
                st["phase"] = "error"
                st["error"] = f"反搜引擎启动失败: {str(e).splitlines()[0]}"
                if not hits:
                    hits.append({"file": "", "error": st["error"]})
            finally:
                st["result"] = hits
                st["running"] = False
                st["finished_at"] = time.time()

        threading.Thread(target=_task, daemon=True).start()
        return jsonify({"status": "started", "artwork_id": aid,
                        "filename_hits": len(filename_hits),
                        "saucenao_queued": len(sn_rows)})

    @app.route("/api/library/batch-source-search", methods=["POST"])
    def api_library_batch_source_search():
        """🔎 批量搜索来源 (2026-09-16 需求)。

        body: {"artwork_ids": [...]}
        逐个作品两阶段处理:
          ① 已记录 source_url 且能归类的 → **直接归类**(零成本, 不占反搜额度);
          ② 其余 → 取首张本地图跑 SauceNAO, 命中结果**只报告**由用户确认 (不自动改库,
             反搜可能误判, 不能代为决定)。
        SauceNAO 每张 5~15 秒且有限速, 所以后台串行 + 前端轮询 _SRC_SEARCH["batch"]。"""
        data = request.get_json(silent=True) or {}
        aids = [str(x).strip() for x in (data.get("artwork_ids") or []) if str(x).strip()]
        if not aids:
            return jsonify({"status": "error", "error": "未选择作品"}), 400
        st = _SRC_SEARCH
        if st["running"]:
            return jsonify({"status": "error",
                            "error": "已有搜索来源/反搜任务进行中，请稍候再试"}), 409
        st.update(running=True, artwork_id=None, total=len(aids), done=0, current="",
                  phase="running", error="", result=None, started_at=time.time(),
                  finished_at=None,
                  batch={"total": len(aids), "done": 0, "auto_classified": 0,
                         "items": [{"artwork_id": a, "status": "pending"} for a in aids]})

        def _task():
            from utils.reporter import PrintReporter
            img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
            bat = st["batch"]
            try:
                # ---- ① 零成本: 已记录 URL 的直接归类 ----
                todo = []
                for it in bat["items"]:
                    aid = it["artwork_id"]
                    st["current"] = aid
                    with _db() as db:
                        row = db.conn.execute(
                            "SELECT source_url FROM artworks WHERE artwork_id=?",
                            (aid,)).fetchone()
                    url = (row["source_url"] or "").strip() if row and row["source_url"] else ""
                    det = _classify_url(url) if url else None
                    if url and det and det.get("site"):
                        try:
                            with _db() as db:
                                db.update_artwork(aid, source=det["site"])
                            it.update(status="classified", site=det["site"],
                                      label=det.get("label"), url=url)
                            bat["auto_classified"] += 1
                        except Exception as e:
                            it.update(status="error", url=url,
                                      error=str(e).splitlines()[0])
                        bat["done"] += 1          # 归类完成才计数
                    else:
                        # 留给阶段②处理, 在那边计数 —— 这里若也 +1 会重复,
                        # 出现「4/2」这种 done 超过 total 的进度
                        it.update(status="queued", url=url)
                        todo.append(it)
                    st["done"] = bat["done"]

                # ---- ② 需要反搜的逐个跑 (慢, 引擎只在有活时才启动) ----
                if todo:
                    from core.reverse_search import ReverseSearch
                    with ReverseSearch(search_path=str(img_root), config=_config,
                                       reporter=PrintReporter()) as rs:
                        for it in todo:
                            aid = it["artwork_id"]
                            st["current"] = aid
                            try:
                                with _db() as db:
                                    r = db.conn.execute(
                                        "SELECT local_path FROM pages WHERE artwork_id=? "
                                        "AND local_path IS NOT NULL AND local_path != '' "
                                        "ORDER BY page_num LIMIT 1", (aid,)).fetchone()
                                if not r:
                                    it.update(status="error", error="该作品无本地图片")
                                    continue
                                abs_p = (img_root / r["local_path"]).resolve()
                                if not abs_p.is_file():
                                    it.update(status="error", error="本地文件不存在")
                                    continue
                                hit = rs.search_by_image(abs_p, detail=True)
                                it.update(site=hit.get("site"),
                                          artwork_id=hit.get("artwork_id"),
                                          author_name=hit.get("author_name"),
                                          url=hit.get("url") or "",
                                          handle=hit.get("handle") or "",
                                          status="hit" if (hit.get("site")
                                                           or hit.get("artwork_id"))
                                          else "miss")
                            except Exception as e:
                                it.update(status="error",
                                          error=str(e).splitlines()[0])
                            finally:
                                # finally 保证任何分支(含 continue)都计数一次
                                bat["done"] += 1
                                st["done"] = bat["done"]
                st["phase"] = "done"
            except Exception as e:
                st["phase"] = "error"
                st["error"] = f"批量搜索来源失败: {str(e).splitlines()[0]}"
            finally:
                st["running"] = False
                st["finished_at"] = time.time()
                # 批量搜来源会写回 source/source_url/source_author → 显式登记脏域
                if any(it.get("status") == "hit" for it in bat["items"]):
                    mark_dirty("artworks", "sources", "facets", "stats")

        threading.Thread(target=_task, daemon=True).start()
        return jsonify({"status": "started", "total": len(aids)})

    # ---- 备份管理: OVERWRITE 强制重下时旧文件自动存 .bak, 这里提供列出/对比/恢复/删除 ----
    _BACKUP_MIME = {'.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
                    '.webp': 'image/webp', '.gif': 'image/gif'}
    # 安全模式下的占位图: 不含任何图片内容。备份预览接口在无法确认「明确全年龄」时返回它。
    _SAFE_MASK_SVG = (
        '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="640">'
        '<rect width="100%" height="100%" fill="#2a2d34"/>'
        '<text x="240" y="320" font-family="sans-serif" font-size="34"'
        ' fill="#d9a441" text-anchor="middle">安全模式已打码</text></svg>')

    _BAK_SUFFIX_RE = re.compile(r"\.bak(?:-(\d{8}-\d{6}(?:-\d+)?))?$", re.I)

    def _parse_bak_rel(rel: str) -> "tuple[str | None, str]":
        """解析旧版本文件名: `x.jpg.bak` 或 `x.jpg.bak-20261123-141500`。

        返回 (原文件相对路径, 版本标记); 不是备份文件返回 (None, "")。"""
        rel_norm = str(rel or "").replace("\\", "/").strip("/")
        m = _BAK_SUFFIX_RE.search(rel_norm)
        if not m:
            return None, ""
        orig = rel_norm[:m.start()]
        if not orig:
            return None, ""
        return orig, (m.group(1) or "")

    def _local_bak_rel(rel: str) -> "Path | None":
        """把前端传的旧版本相对路径解析成 img_root 内绝对路径; 跨出根目录返回 None。"""
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"])).resolve()
        rel_norm = str(rel or "").replace("\\", "/").strip("/")
        orig, _ver = _parse_bak_rel(rel_norm)
        if not orig:
            return None
        p = (img_root / rel_norm).resolve()
        if p != img_root and img_root not in p.parents:
            return None
        return p

    def _backup_rating(orig_rel: str) -> "tuple[bool, int | None]":
        """按原图在 pages 的可靠归属返回 (owner_known, is_r18)。

        只认数据库里 `pages.local_path == 原文件相对路径` 的归属; 找不到页面/作品
        → 归属不明; `is_r18` 为 NULL → 分级未知。两者都不许加载真实图片。"""
        rel = str(orig_rel or "").replace("\\", "/").strip("/")
        if not rel:
            return False, None
        try:
            with _db() as db:
                row = db.conn.execute(
                    "SELECT p.artwork_id, a.is_r18 FROM pages p "
                    "LEFT JOIN artworks a ON a.artwork_id = p.artwork_id "
                    "WHERE p.local_path = ? LIMIT 1", (rel,)).fetchone()
        except Exception:
            return False, None
        if not row or not str(row["artwork_id"] or ""):
            return False, None
        return True, (int(row["is_r18"]) if row["is_r18"] is not None else None)

    def _safemode_on() -> bool:
        try:
            return bool((load_config().get("safemode") or {}).get("enabled"))
        except Exception:
            return True    # 读不到配置按开启处理 (安全优先)

    @app.route("/api/library/backups")
    def api_library_backups():
        """全库 .bak 备份清单 (按作品聚合, 供「备份管理」弹窗对比/恢复/删除)。

        每个条目都带可靠分级: owner_known=原文件在 pages 有归属, is_r18=0/1/None。
        前端对比只在「安全模式关闭」或「明确全年龄」时加载真实图片。"""
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
        items = []
        if img_root.is_dir():
            for p in img_root.rglob("*"):
                if not p.is_file():
                    continue
                rel = str(p.relative_to(img_root)).replace("\\", "/")
                orig_rel, ver = _parse_bak_rel(rel)
                if not orig_rel:
                    continue
                orig_name = Path(orig_rel).name
                nat = pixiv_natural_key(orig_name)
                try:
                    sz = p.stat().st_size
                    mt = p.stat().st_mtime
                except OSError:
                    sz, mt = 0, 0
                items.append({
                    "artwork_id": nat[0] if nat else None,
                    "page_num": nat[1] if nat else None,
                    "rel": rel,
                    "orig_rel": orig_rel,          # 去掉 .bak[-版本] 后的原文件相对路径
                    "orig_name": orig_name,
                    "version": ver or None,        # 空 = 旧 .bak; 非空 = 切换前留下的版本
                    "kind": "version" if ver else "legacy",
                    "backup_exists": p.exists(),
                    "size": sz,
                    "mtime": mt,
                    "owner_known": False,
                    "is_r18": None,
                })
        # 可靠归属: 以 pages.local_path 指到的作品为准 (文件名的自然键只用于显示)
        if items:
            rels = [x["orig_rel"] for x in items]
            owner = {}
            try:
                with _db() as db:
                    ph = ",".join("?" * len(rels))
                    for r in db.conn.execute(
                            f"SELECT p.local_path, p.artwork_id, a.is_r18 "
                            f"  FROM pages p LEFT JOIN artworks a "
                            f"    ON a.artwork_id = p.artwork_id "
                            f" WHERE p.local_path IN ({ph})", rels):
                        owner[str(r["local_path"]).replace("\\", "/")] = (
                            str(r["artwork_id"] or ""), r["is_r18"])
            except Exception:
                owner = {}
            for x in items:
                aid_db, r18 = owner.get(x["orig_rel"], ("", None))
                if aid_db:
                    x["artwork_id"] = aid_db
                    x["owner_known"] = True
                x["is_r18"] = int(r18) if r18 is not None else None
        items.sort(key=lambda x: (x["artwork_id"] or "", x["page_num"] or 0))
        return jsonify({"total": len(items), "items": items})

    @app.route("/api/library/backup-img")
    def api_library_backup_img():
        """读 .bak 文件二进制并以正确图片 mime 返回 (浏览器 <img> 才能渲染 .bak)。"""
        rel = request.args.get("rel", "")
        if not rel:
            return jsonify({"error": "missing rel"}), 400
        p = _local_bak_rel(rel)
        orig_rel, _ver = _parse_bak_rel(rel)
        if p is None or not orig_rel or not p.is_file():
            return jsonify({"error": "not found"}), 404
        # 安全模式兜底: 前端已按分级决定是否发请求, 这里再校验一次 ——
        # 只有「可靠归属 + 明确全年龄」才返回真实字节; R18 / 分级未知 / 归属不明 → 占位。
        if _safemode_on():
            _known, _rating = _backup_rating(orig_rel)
            if not (_known and _rating == 0):
                return Response(_SAFE_MASK_SVG, mimetype="image/svg+xml")
        ext = Path(orig_rel).suffix.lower()
        mime = _BACKUP_MIME.get(ext, "application/octet-stream")
        try:
            return send_file(str(p), mimetype=mime,
                             max_age=0, conditional=False)
        except Exception:
            return jsonify({"error": "read failed"}), 500

    def _perform_old_version_restore(rel: str, stage_cb=None):
        """切换原图旧版本 (同步接口与进度任务共用), 返回 (payload, http_status)。

        旧 `.bak` / 切换前留下的 `.bak-<时间>` 都留在列表里, 因此可以再切回当前版。
        """
        def _stage(name):
            if stage_cb is None:
                return
            try:
                stage_cb(name)
            except Exception:
                pass

        p = _local_bak_rel(rel)
        orig_rel, _ver = _parse_bak_rel(rel)
        if p is None or not orig_rel or not p.is_file():
            return {"status": "error", "error": "备份不存在"}, 404
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"])).resolve()
        # 第 6 项返修 ④: 以图库登记的作品/页号找当前文件, 而不是只看文件名。
        nat = pixiv_natural_key(Path(orig_rel).name)
        if not nat:
            return {"status": "error", "stage": "核对登记",
                    "error": "旧版本文件名无法识别作品/页号，不能切换"}, 409
        with _db() as db:
            rows = db.conn.execute(
                "SELECT local_path FROM pages WHERE artwork_id=? AND page_num=? "
                "AND trashed_at IS NULL",
                (nat[0], nat[1])).fetchall()
        registered = [str(r["local_path"] or "").replace("\\", "/")
                      for r in rows if str(r["local_path"] or "").strip()]
        if len(registered) != 1:
            return {"status": "error", "stage": "核对登记",
                    "error": f"作品 {nat[0]} 第 {nat[1]} 页没有唯一登记文件，"
                             f"不能切换旧版本"}, 409
        registered_rel = registered[0]
        cur_fmt = Path(registered_rel).suffix.lower()
        old_fmt = Path(orig_rel).suffix.lower()
        if cur_fmt != old_fmt:
            return {"status": "error", "stage": "核对登记",
                    "error": f"旧版本格式 {old_fmt or '未知'} 与当前登记 "
                             f"{cur_fmt or '未知'} 不一致；请用页级格式转换处理，"
                             f"不在这里生成同页普通文件"}, 409
        target = (img_root / registered_rel).resolve()
        if target != img_root and img_root not in target.parents:
            return {"status": "error", "error": "目标路径越界"}, 400
        snapshot_rel = None
        stage = "检查当前版本"
        tmp_snap = tmp_restore = None
        try:
            if target.is_file():
                _stage("保存当前版本")
                stage = "保存当前版本"
                ts = time.strftime("%Y%m%d-%H%M%S")
                snap = target.with_name(target.name + f".bak-{ts}")
                n = 2
                while snap.exists():
                    snap = target.with_name(target.name + f".bak-{ts}-{n}")
                    n += 1
                tmp_snap = snap.with_name(snap.name + f".tmp-{os.getpid()}")
                shutil.copy2(target, tmp_snap)
                if tmp_snap.stat().st_size != target.stat().st_size:
                    raise RuntimeError("当前版本快照大小校验失败")
                os.replace(tmp_snap, snap)
                snapshot_rel = str(snap.relative_to(img_root)).replace("\\", "/")
            _stage("切换所选旧图")
            stage = "切换所选旧版本"
            target.parent.mkdir(parents=True, exist_ok=True)
            tmp_restore = target.with_name(target.name + f".restore-{os.getpid()}.tmp")
            shutil.copy2(p, tmp_restore)
            if tmp_restore.stat().st_size != p.stat().st_size:
                raise RuntimeError("旧版本复制大小校验失败")
            os.replace(tmp_restore, target)
        except Exception as e:
            for tmp in (tmp_snap, tmp_restore):
                if tmp is not None:
                    try:
                        tmp.unlink(missing_ok=True)
                    except OSError:
                        pass
            return {"status": "error", "stage": stage,
                    "error": f"{stage}失败: {str(e).splitlines()[0]}",
                    "snapshot": snapshot_rel}, 500
        audit_log.record("update", "切换原图旧版本", registered_rel, 1)
        return {"status": "ok", "restored": registered_rel,
                "snapshot": snapshot_rel}, 200

    @app.route("/api/library/backup/restore", methods=["POST"])
    def api_library_backup_restore():
        """切换原图旧版本: 同步入口, 保留给旧调用方与回归测试。"""
        data = request.get_json(silent=True) or {}
        payload, code = _perform_old_version_restore(data.get("rel") or "")
        return jsonify(payload), code

    @app.route("/api/library/backup/delete", methods=["POST"])
    def api_library_backup_delete():
        """删除备份 (对比后决定放弃旧版)。"""
        data = request.get_json(silent=True) or {}
        rel = data.get("rel") or ""
        p = _local_bak_rel(rel)
        orig_rel, _ver = _parse_bak_rel(rel)
        if p is None or not orig_rel or not p.is_file():
            return jsonify({"status": "error", "error": "备份不存在"}), 404
        try:
            p.unlink()
            return jsonify({"status": "ok"})
        except Exception as e:
            return jsonify({"status": "error",
                            "error": f"删除失败: {str(e).splitlines()[0]}"}), 500

    def _db_backup_path(name: str) -> "Path | None":
        """把备份文件名解析成 backup 目录内的 zip; 拒绝子目录/路径穿越/其他文件。"""
        raw = str(name or "").strip()
        if not raw or "/" in raw or "\\" in raw:
            return None
        with _db() as db:
            bdir = Path(db.backup_dir).resolve()
        p = (bdir / raw).resolve()
        if p.parent != bdir or not p.is_file() or p.suffix.lower() != ".zip":
            return None
        if not (p.name.startswith("pixiv_backup_") or p.name.startswith("pre_restore_")):
            return None
        return p

    # ---- 备份中心耗时操作: 内存任务 + 轮询 (第一批进度) ----
    _BACKUP_JOBS = {}
    _BACKUP_JOB_LOCK = threading.Lock()
    _BACKUP_JOB_TTL = 900

    class _BackupJobError(RuntimeError):
        def __init__(self, stage, message, snapshot=None):
            self.stage = stage
            self.snapshot = snapshot
            super().__init__(message)

    def _backup_job_cleanup_locked():
        now = time.time()
        for jid, job in list(_BACKUP_JOBS.items()):
            if _backup_job_expired(job, now, _BACKUP_JOB_TTL):
                _BACKUP_JOBS.pop(jid, None)

    _RESTORE_FAILED_INDEX = {
        "校验备份": 0, "备份文件无法读取": 0,
        "等待图库写入结束": 1, "获取独占写入": 1,
        "保存恢复前快照": 2,
        "恢复并检查": 3, "恢复数据库内容": 3, "重新连接并迁移": 3,
        "对比差异": 1, "确认已失效": 1, "确认预览": 1,
    }

    def _restore_failed_index(stage, last_index):
        if stage in _RESTORE_FAILED_INDEX:
            return _RESTORE_FAILED_INDEX[stage]
        return max(0, min(3, int(last_index or 0)))

    def _backup_job_update(jid, **fields):
        with _BACKUP_JOB_LOCK:
            job = _BACKUP_JOBS.get(jid)
            if job is None:
                return
            if "stage" in fields:
                stages = job.get("stages") or []
                if fields["stage"] in stages:
                    job["stage_index"] = stages.index(fields["stage"])
                if fields["stage"] != job.get("stage"):
                    job.setdefault("stage_history", []).append(fields["stage"])
            job.update(fields)
            job["updated_at"] = time.time()

    def _backup_job_stage_cb(jid):
        def cb(stage):
            _backup_job_update(jid, stage=stage)
        return cb

    def _start_backup_job(kind, stages, work):
        stages = list(stages)
        job = {"id": uuid.uuid4().hex, "kind": kind, "stages": stages,
               "stage": stages[0] if stages else "", "stage_index": 0,
               "stage_history": [stages[0]] if stages else [],
               "state": "running", "done": 0, "total": 0,
               "created_at": time.time(), "updated_at": time.time(),
               "finished_at": None, "failed_index": None,
               "result": None, "error": None, "error_stage": None,
               "snapshot": None, "rolled_back": None, "rollback_error": None}
        with _BACKUP_JOB_LOCK:
            _backup_job_cleanup_locked()
            _BACKUP_JOBS[job["id"]] = job
        jid = job["id"]

        def _run():
            try:
                result = work(jid)
                _backup_job_update(jid, state="ok", result=result,
                                   finished_at=time.time(),
                                   stage=(stages[-1] if stages else "完成"))
                try:
                    if kind == "backup":
                        mark_dirty("backups", "ops")
                    elif kind == "restore":
                        mark_dirty("backups", "artworks", "pages", "stats", "ops")
                    elif kind == "restore-image":
                        mark_dirty("backups", "artworks", "pages", "stats", "ops")
                    elif kind == "save-as":
                        mark_dirty("ops")
                except Exception:
                    pass
            except BackupRestoreError as e:
                failed = (_restore_failed_index(e.stage, job.get("stage_index"))
                          if kind == "restore" else None)
                _backup_job_update(jid, state="error", error=str(e),
                                   error_stage=e.stage, snapshot=e.snapshot,
                                   rolled_back=e.rolled_back,
                                   rollback_error=e.rollback_error,
                                   failed_index=failed,
                                   finished_at=time.time(),
                                   stage=e.stage)
            except _BackupJobError as e:
                _backup_job_update(jid, state="error", error=str(e),
                                   error_stage=e.stage, snapshot=e.snapshot,
                                   finished_at=time.time(),
                                   stage=e.stage)
            except Exception as e:
                _backup_job_update(jid, state="error",
                                   error=str(e).splitlines()[0] or str(e),
                                   error_stage=job.get("stage"),
                                   finished_at=time.time())
        threading.Thread(target=_run, daemon=True,
                         name=f"backup-job-{kind}").start()
        return jid

    def _backup_job_get(jid):
        with _BACKUP_JOB_LOCK:
            job = _BACKUP_JOBS.get(jid)
            if job is None:
                return None
            return json.loads(json.dumps(job, ensure_ascii=False))

    def _backup_diff_payload(diff):
        return {
            "backup_only_authors": diff.backup_only_authors,
            "backup_only_artworks": diff.backup_only_artworks,
            "current_only_authors": diff.current_only_authors,
            "current_only_artworks": diff.current_only_artworks,
            "pages_added_in_backup": diff.pages_added_in_backup,
            "pages_removed_by_restore": diff.pages_removed_by_restore,
            "pages_changed": diff.pages_changed,
            "artworks_changed": diff.artworks_changed,
            "authors_changed": diff.authors_changed,
            "tags_added_in_backup": diff.tags_added_in_backup,
            "tags_removed_by_restore": diff.tags_removed_by_restore,
            "other_tables": diff.other_tables,
        }

    def _backup_compare_payload(db, p, stage_cb=None):
        preview = db.preview_backup(p, stage_cb=stage_cb)
        info, diff = preview["info"], preview["diff"]
        current = {
            "artworks": db.conn.execute(
                "SELECT COUNT(*) FROM artworks").fetchone()[0],
            "pages_done": db.conn.execute(
                "SELECT COUNT(*) FROM pages WHERE status=?",
                (PSt.DONE,)).fetchone()[0],
            "authors": db.conn.execute(
                "SELECT COUNT(*) FROM authors").fetchone()[0],
        }
        return {"status": "ok", "name": p.name,
                "manifest": info["manifest"], "counts": info["counts"],
                "manifest_matches": info.get("manifest_matches"),
                "current_counts": current,
                "diff": _backup_diff_payload(diff),
                "will_overwrite_current": diff.will_overwrite_current(),
                "will_lose_current": diff.will_lose_current(),
                "preview_token": preview["token"]}

    def _backup_restore_payload(db, p, confirm, token, stage_cb=None):
        res = db.restore_from_zip(
            p, confirm_accept_loss=bool(confirm),
            preview_token=token, stage_cb=stage_cb)
        return {"status": "ok", "snapshot": res["snapshot"],
                "counts": res["counts"], "manifest": res["manifest"],
                "diff": _backup_diff_payload(res["diff"])}

    def _sha256_file(path: Path) -> str:
        h = hashlib.sha256()
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(1024 * 1024), b""):
                h.update(chunk)
        return h.hexdigest()

    def _copy_backup_to_dir(src: Path, dest: Path, progress_cb=None) -> Path:
        """另存备份: 分块复制并报字节数, 完整写完后校验, 再原子且**不覆盖**发布。

        目标名在复制完成后可能被别的操作抢占; 发布时用硬链接/rename 的
        "目标已存在即失败"语义逐次换后缀, 不覆盖任何新出现的同名文件。
        """
        def _candidate(seq: int) -> Path:
            return dest / (src.name if seq <= 1
                           else f"{src.stem} ({seq}){src.suffix}")

        seq = 1
        target = _candidate(seq)
        while target.exists():
            seq += 1
            target = _candidate(seq)
        tmp = target.with_name(target.name + f".copy-{uuid.uuid4().hex}.tmp")
        total = src.stat().st_size
        done = 0
        if progress_cb:
            progress_cb("正在复制备份", done, total)
        try:
            with open(src, "rb") as fin, open(tmp, "wb") as fout:
                while True:
                    chunk = fin.read(1024 * 1024)
                    if not chunk:
                        break
                    fout.write(chunk)
                    done += len(chunk)
                    if progress_cb:
                        progress_cb("正在复制备份", done, total)
            if done != total:
                raise RuntimeError("复制后大小校验失败")
            if progress_cb:
                progress_cb("正在校验副本", total, total)
            if _sha256_file(tmp) != _sha256_file(src):
                raise RuntimeError("复制后内容校验失败")
            if _BACKUP_COPY_HOOK is not None:
                try:
                    _BACKUP_COPY_HOOK(src, target, dest)
                except Exception:
                    pass
            published = None
            for _ in range(100):
                try:
                    os.link(tmp, target)      # 原子创建; 目标已存在会失败
                except FileExistsError:
                    pass
                except OSError:
                    # 文件系统不支持硬链接 (如 exFAT); Windows 的 rename 本身不覆盖
                    if target.exists():
                        pass
                    else:
                        try:
                            os.rename(tmp, target)
                        except (FileExistsError, PermissionError):
                            pass
                        else:
                            published = target
                            break
                else:
                    try:
                        os.unlink(tmp)
                    except OSError:
                        pass
                    published = target
                    break
                seq += 1
                target = _candidate(seq)
            if published is None:
                raise RuntimeError("目标同名文件持续出现，无法发布")
            return published
        except Exception:
            tmp.unlink(missing_ok=True)
            raise

    @app.route("/api/library/db-backup/job", methods=["POST"])
    def api_library_db_backup_job_start():
        """启动备份中心的耗时任务; 返回 job_id, 由 /job/<id> 轮询。"""
        data = request.get_json(silent=True) or {}
        action = str(data.get("action") or "")
        if action == "backup":
            def _work(jid):
                with _db() as db:
                    path = db.backup_to_zip(stage_cb=_backup_job_stage_cb(jid))
                    info = db.inspect_backup_zip(path)
                    return {"status": "ok", "path": str(path),
                            "name": path.name, "size": path.stat().st_size,
                            "counts": info["counts"],
                            "manifest": info["manifest"],
                            "manifest_matches": info.get("manifest_matches")}
            jid = _start_backup_job(
                "backup", ["生成数据库副本", "压缩备份", "校验并保存"], _work)
            return jsonify({"status": "ok", "job_id": jid})
        if action in ("compare", "restore"):
            p = _db_backup_path(data.get("name"))
            if p is None:
                return jsonify({"status": "error", "stage": "校验备份",
                                "error": "备份不存在"}), 404
            if action == "compare":
                def _work(jid):
                    with _db() as db:
                        return _backup_compare_payload(
                            db, p, stage_cb=_backup_job_stage_cb(jid))
                jid = _start_backup_job("compare", ["校验备份", "核对差异"], _work)
                return jsonify({"status": "ok", "job_id": jid})
            token = str(data.get("preview_token") or "")
            if not token:
                return jsonify({"status": "error", "stage": "确认预览",
                                "error": "请先对比预览，确认后再恢复"}), 400

            def _work(jid):
                with _db() as db:
                    return _backup_restore_payload(
                        db, p, data.get("confirm_accept_loss"), token,
                        stage_cb=_backup_job_stage_cb(jid))
            jid = _start_backup_job(
                "restore",
                ["校验备份", "等待图库写入结束", "保存恢复前快照", "恢复并检查"],
                _work)
            return jsonify({"status": "ok", "job_id": jid})
        if action == "save-as":
            p = _db_backup_path(data.get("name"))
            if p is None:
                return jsonify({"status": "error", "error": "备份不存在"}), 404
            raw = str(data.get("dest_dir") or "").strip()
            if not raw:
                return jsonify({"status": "error", "error": "目标文件夹不能为空"}), 400
            dest = Path(raw).expanduser()
            if not dest.is_absolute():
                return jsonify({"status": "error", "error": "请填绝对路径"}), 400
            if not dest.is_dir():
                return jsonify({"status": "error", "error": "目标文件夹不存在"}), 400

            def _work(jid):
                def _progress(stage, done, total):
                    _backup_job_update(jid, stage=stage, done=done, total=total)
                target = _copy_backup_to_dir(p, dest, _progress)
                audit_log.record("create", "数据库备份另存", str(target), 1)
                return {"status": "ok", "path": str(target),
                        "name": target.name, "total_bytes": p.stat().st_size}
            jid = _start_backup_job(
                "save-as", ["正在复制备份", "正在校验副本"], _work)
            return jsonify({"status": "ok", "job_id": jid})
        if action == "restore-image":
            rel = str(data.get("rel") or "")

            def _work(jid):
                payload, code = _perform_old_version_restore(
                    rel, stage_cb=_backup_job_stage_cb(jid))
                if code != 200:
                    raise _BackupJobError(payload.get("stage"),
                                          payload.get("error") or "切换失败",
                                          payload.get("snapshot"))
                return payload
            jid = _start_backup_job(
                "restore-image", ["保存当前版本", "切换所选旧图"], _work)
            return jsonify({"status": "ok", "job_id": jid})
        return jsonify({"status": "error", "error": "未知任务类型"}), 400

    @app.route("/api/library/db-backup/job/<jid>")
    def api_library_db_backup_job_status(jid):
        job = _backup_job_get(str(jid or ""))
        if job is None:
            return jsonify({"status": "error",
                            "error": "任务不存在或已过期"}), 404
        return jsonify({"status": "ok", "job": job})

    @app.route("/api/library/db-backups")
    def api_library_db_backups():
        """数据库备份清单: 时间/大小/保存位置/覆盖范围, 预检 zip/清单/SQLite。"""
        with _db() as db:
            bdir = Path(db.backup_dir)
        items = []
        try:
            files = list(bdir.glob("pixiv_backup_*.zip")) + list(bdir.glob("pre_restore_*.zip"))
            seen = set()
            for p in sorted(files, key=lambda x: x.stat().st_mtime, reverse=True):
                if p.name in seen:
                    continue
                seen.add(p.name)
                st = p.stat()
                valid = True
                error = ""
                info = None
                try:
                    with _db() as db:
                        info = db.inspect_backup_zip(p)
                except Exception as e:
                    valid = False
                    error = str(e).splitlines()[0]
                kind = "pre_restore" if ("pre-restore" in p.name
                                        or p.name.startswith("pre_restore")) else "manual"
                items.append({
                    "name": p.name, "size": st.st_size,
                    "mtime": int(st.st_mtime), "kind": kind,
                    "valid": valid, "error": error,
                    "manifest": (info or {}).get("manifest"),
                    "counts": (info or {}).get("counts"),
                    "manifest_matches": (info or {}).get("manifest_matches"),
                    "dir": str(bdir),
                })
        except Exception:
            pass
        return jsonify({"status": "ok", "dir": str(bdir), "items": items})

    @app.route("/api/library/db-backup/compare", methods=["POST"])
    def api_library_db_backup_compare():
        """恢复前预检: 验证 zip/清单/SQLite, 展示当前库与备份的**同 ID**差异,
        并返回绑定当前库状态与备份文件的预览令牌。"""
        data = request.get_json(silent=True) or {}
        p = _db_backup_path(data.get("name"))
        if p is None:
            return jsonify({"status": "error", "stage": "校验备份",
                            "error": "备份不存在"}), 404
        try:
            with _db() as db:
                payload = _backup_compare_payload(db, p)
        except Exception as e:
            return jsonify({"status": "error", "stage": "校验备份",
                            "error": str(e).splitlines()[0]}), 400
        return jsonify(payload)

    @app.route("/api/library/db-backup/restore", methods=["POST"])
    def api_library_db_backup_restore():
        """确认后恢复数据库: 预览令牌必须仍然有效, 先存唯一快照, 再互斥恢复。"""
        data = request.get_json(silent=True) or {}
        p = _db_backup_path(data.get("name"))
        if p is None:
            return jsonify({"status": "error", "stage": "校验备份",
                            "error": "备份不存在"}), 404
        token = str(data.get("preview_token") or "")
        if not token:
            return jsonify({"status": "error", "stage": "确认预览",
                            "error": "请先对比预览，确认后再恢复"}), 400
        try:
            with _db() as db:
                payload = _backup_restore_payload(
                    db, p, data.get("confirm_accept_loss"), token)
        except BackupRestoreError as e:
            return jsonify({"status": "error", "stage": e.stage,
                            "error": str(e), "snapshot": e.snapshot,
                            "rolled_back": e.rolled_back,
                            "rollback_error": e.rollback_error}), 409
        except Exception as e:
            return jsonify({"status": "error", "stage": "恢复",
                            "error": str(e).splitlines()[0]}), 500
        audit_log.record("update", "从数据库备份恢复", p.name, 1)
        return jsonify(payload)

    @app.route("/api/library/db-backup/save-as", methods=["POST"])
    def api_library_db_backup_save_as():
        """把备份另存到用户指定文件夹 (支持其他磁盘); 不覆盖同名文件。"""
        data = request.get_json(silent=True) or {}
        p = _db_backup_path(data.get("name"))
        if p is None:
            return jsonify({"status": "error", "error": "备份不存在"}), 404
        raw = str(data.get("dest_dir") or "").strip()
        if not raw:
            return jsonify({"status": "error", "error": "目标文件夹不能为空"}), 400
        dest = Path(raw).expanduser()
        if not dest.is_absolute():
            return jsonify({"status": "error", "error": "请填绝对路径"}), 400
        if not dest.is_dir():
            return jsonify({"status": "error", "error": "目标文件夹不存在"}), 400
        try:
            target = _copy_backup_to_dir(p, dest)
        except Exception as e:
            return jsonify({"status": "error",
                            "error": f"另存失败: {str(e).splitlines()[0]}"}), 500
        audit_log.record("create", "数据库备份另存", str(target), 1)
        return jsonify({"status": "ok", "path": str(target), "name": target.name})

    @app.route("/api/library/db-backup/delete", methods=["POST"])
    def api_library_db_backup_delete():
        """删除一个数据库备份 zip (只删 backup 目录下的 pixiv_backup_*.zip, 防路径穿越)。"""
        data = request.get_json(silent=True) or {}
        name = str(data.get("name") or "").strip()
        p = _db_backup_path(name)
        if p is None:
            return jsonify({"status": "error", "error": "备份不存在"}), 404
        try:
            p.unlink()
        except Exception as e:
            return jsonify({"status": "error",
                            "error": f"删除失败: {str(e).splitlines()[0]}"}), 500
        audit_log.record("delete", "删除数据库备份", name, 1)
        return jsonify({"status": "ok"})

    @app.route("/api/library/stats")
    def api_library_stats():
        with _db() as db:
            stats = db.stats_overview()
            stats["missing_metadata"] = db.count_missing_metadata()
            return jsonify(stats)

    @app.route("/api/library/breakdown")
    def api_library_breakdown():
        """统计页分布数据: 作品来源/作者状态/作品类型/R18 各维度聚合(按作品数)。"""
        with _db() as db:
            return jsonify(db.stats_breakdown())

    @app.route("/api/library/authors")
    def api_library_authors():
        """作者管理页数据: 筛选(q/status/source) + 排序 + 分页, 返回 {items, total}。
        每行含作品数/来源分布/状态/曾用名。统计页的来源/状态分布另由 stats 提供。"""
        args = request.args
        q = args.get("q", "")
        status = args.get("status", "") or None
        source = args.get("source", "") or None
        sort = args.get("sort", "count")
        order = args.get("order", "desc")
        limit = int(args.get("limit", 50))
        offset = int(args.get("offset", 0))
        with _db() as db:
            items = db.list_authors(q=q, status=status, source=source,
                                    sort=sort, order=order,
                                    limit=limit, offset=offset)
            # 「同名但不同身份」提示 (同一作者出现两条记录):
            # 本地作者(= 站点账号 local_xxx)与真实 pixiv 作者同名时会各占一行 —— 这是**对的**,
            # 但界面要看得出来、并给一键绑定。只标出来让人判断, 谁也不自动合并。
            _same = db.same_name_pixiv_authors(
                [str(x.get("name") or "") for x in items
                 if not str(x.get("author_id") or "").isdigit()])
            for x in items:
                hit = _same.get(str(x.get("name") or ""))
                if hit and str(hit["author_id"]) != str(x.get("author_id")):
                    x["same_name_pixiv"] = hit
            return jsonify({
                "items": items,
                "total": db.count_authors_filtered(q=q, status=status, source=source),
            })

    def _norm_author_links(raw) -> list[dict]:
        """作者「来源链接」规范化 + 识别站点/账号 (链接不能只是记录)。

        复用作品来源那套 URL 分类 `_classify_url` → 每条链接带上:
          site   站点键 (用 _SITE_TO_SOURCE 归一到与 artworks.source 同口径, 如 bili→bilibili)
          label  人读站名 (X / Twitter、bilibili…)
          handle 该站账号 (画师主页 URL 里域名后第一段) ★关联的关键★
        有了 handle, 链接才能参与"作品账号回填 / 归档子夹 / 按链接搜索 / pixiv 身份绑定"。"""
        from db.store import _SITE_TO_SOURCE
        out: list[dict] = []
        for it in (raw or []):
            url = str((it.get("url") if isinstance(it, dict) else it) or "").strip()
            if not url.lower().startswith(("http://", "https://")):
                continue
            det = _classify_url(url) or {}
            site = str(det.get("site") or "")
            item = {"site": _SITE_TO_SOURCE.get(site, site), "url": url}
            if det.get("label"):
                item["label"] = str(det["label"])
            if det.get("handle"):
                item["handle"] = str(det["handle"])
            out.append(item)
        return out

    @app.route("/api/library/author-edit", methods=["POST"])
    def api_library_author_edit():
        """作者管理页编辑: body: {"author_id": "...", "name"?, "status"?, "aliases"?[list],
        "urls"?[list]}。改名时旧名自动并入曾用名; aliases/urls 传则整体替换。
        urls 可多条 (pixiv/X/bilibili/GGAC/danbooru… 主页链接), 保存时会识别出站点与账号,
        并**顺手把该作者名下来源=该站点且没记账号的作品补上 @账号** (链接产生实际关联)。"""
        data = request.get_json(silent=True) or {}
        aid = str(data.get("author_id") or "").strip()
        if not aid:
            return jsonify({"status": "error", "message": "缺少 author_id"}), 400
        links = _norm_author_links(data["urls"]) if "urls" in data else None
        filled = 0
        with _db() as db:
            try:
                old_author = db.get_author(aid)
                author = db.update_author(
                    aid,
                    name=(str(data["name"]).strip()
                          if data.get("name") is not None else None),
                    status=(str(data["status"]).strip()
                            if data.get("status") is not None else None),
                    aliases=([str(x).strip() for x in data["aliases"]
                              if str(x).strip()] if "aliases" in data else None),
                    urls=links,
                )
                if links is not None:
                    filled = db.fill_source_author_from_links(aid, links)
                # 改名后磁盘作者文件夹跟随新名 (pixiv 作者: 净名_ID), 网页路径同步
                new_name = author.get("name")
                if new_name and (not old_author or old_author.get("name") != new_name):
                    _sync_author_folder(db, aid, new_name)
            except KeyError as e:
                return jsonify({"status": "error", "message": str(e)}), 404
        _old_n = (old_author or {}).get("name")
        _new_n = author.get("name")
        audit_log.record("update", "编辑作者",
                         f"作者 {aid}："
                         + (f"改名「{_old_n}」→「{_new_n}」" if _old_n and _old_n != _new_n else "")
                         + ("状态改为 " + str(author.get("status")) if data.get("status") is not None else "")
                         + ("，曾用名整体替换" if "aliases" in data else "")
                         + (f"，来源链接 {len(links)} 条" + (f"（回填作品账号 {filled} 个）" if filled else "")
                            if links is not None else ""), 1)
        return jsonify({"status": "ok", "author": author,
                        "urls": author.get("urls") if author else None,
                        "source_author_filled": filled})

    @app.route("/api/library/author-bind-pixiv", methods=["POST"])
    def api_library_author_bind_pixiv():
        """把「本地作者」绑定到真实 pixiv 作者 ID —— 链接产生"关联"的核心动作。

        典型流程: 给作者记了 https://www.pixiv.net/users/12345
        → 说明他其实就是 pixiv 作者 12345 → 一键把该作者**全部作品迁到 pixiv 作者名下**,
        作者行合并 (曾用名/链接跟着走), 磁盘文件夹按新名同步 (名字_local_xxx → 名字_12345),
        之后体检的「作者改名同步/存续状态」也认得他。"""
        data = request.get_json(silent=True) or {}
        src = str(data.get("author_id") or "").strip()
        pid = str(data.get("pixiv_id") or "").strip()
        if not src or not pid.isdigit():
            return jsonify({"status": "error", "error": "缺少 author_id 或 pixiv_id(纯数字)"}), 400
        if src.isdigit():
            return jsonify({"status": "error", "error": "该作者已经是 pixiv 作者，无需绑定"}), 400
        with _db() as db:
            if db.get_author(src) is None:
                return jsonify({"status": "error", "error": "作者不存在"}), 404
            src_name = str((db.get_author(src) or {}).get("name") or "")
            res = db.merge_author_into(src, pid)
            # 目标作者没有可读名 → 用原作者的现用名顶着, 再联网校正 (失败不影响绑定)
            dst = db.get_author(pid) or {}
            if not str(dst.get("name") or "").strip() and src_name:
                db.upsert_author(pid, src_name)
            _fill_author_name_by_id(db, pid)
            new_name = str((db.get_author(pid) or {}).get("name") or src_name)
            try:
                # 磁盘夹名里还带着旧 ID (名字_local_xxx) → 一起换成 名字_12345
                res["folder_renamed"] = _sync_author_folder(db, pid, new_name, old_id=src)
            except Exception:
                res["folder_renamed"] = 0
            # 身份换了 → 文件也要跟着走 (绑定后文件还留在 #其他来源#/)
            try:
                _g = _gather_works_into_author_folder(db, res.get("artwork_ids") or [])
            except Exception as e:
                _g = {"moved": 0, "failed": [f"{type(e).__name__}: {e}"], "dests": []}
            res["files_gathered"] = int(_g.get("moved") or 0)
            res["gather_dests"] = _g.get("dests") or []
            res["gather_failed"] = _g.get("failed") or []
        audit_log.record("update", "作者绑定 pixiv ID",
                         f"{src} → pixiv {pid}（迁移 {res.get('artworks', 0)} 个作品）",
                         res.get("artworks", 0))
        return jsonify({"status": "ok", "author_id": pid, "name": new_name, **res})

    @app.route("/api/library/author-duplicates")
    def api_library_author_duplicates():
        """列出同名/同别名的重复作者组（只读，供作者管理页统一处理）。

        同名不等于同一人，这里只做发现；是否合并由用户逐组确认。"""
        with _db() as db:
            groups = db.find_author_duplicate_groups()
        return jsonify({"status": "ok", "groups": groups, "total": len(groups)})

    @app.route("/api/library/author-merge", methods=["POST"])
    def api_library_author_merge():
        """把一条作者身份整体并入另一条（作者页「重复作者」用）。

        body: {"src_id": "...", "dst_id": "..."} —— src 的作品/队列/曾用名/链接
        全部迁到 dst，作者行删除；能改文件夹名时一起改，并把文件归到目标作者夹。
        同名不自动合并，必须由用户在这个接口上显式确认。"""
        data = request.get_json(silent=True) or {}
        src = str(data.get("src_id") or "").strip()
        dst = str(data.get("dst_id") or "").strip()
        if not src or not dst or src == dst:
            return jsonify({"status": "error", "error": "缺少 src_id/dst_id 或两者相同"}), 400
        with _db() as db:
            if db.get_author(src) is None or db.get_author(dst) is None:
                return jsonify({"status": "error", "error": "作者不存在"}), 404
            res = db.merge_author_into(src, dst)
            dst_name = str((db.get_author(dst) or {}).get("name") or "")
            try:
                res["folder_renamed"] = _sync_author_folder(
                    db, dst, dst_name, old_id=src)
            except Exception:
                res["folder_renamed"] = 0
            try:
                _g = _gather_works_into_author_folder(db, res.get("artwork_ids") or [])
            except Exception as e:
                _g = {"moved": 0, "failed": [f"{type(e).__name__}: {e}"], "dests": []}
            res["files_gathered"] = int(_g.get("moved") or 0)
            res["gather_failed"] = _g.get("failed") or []
        audit_log.record("update", "合并重复作者",
                         f"{src} → {dst}（迁移 {res.get('artworks', 0)} 个作品）",
                         res.get("artworks", 0))
        return jsonify({"status": "ok", **res})

    def _probe_author_status(sess, aid: str):
        """复用的存续查询: 返回 (alive/gone, 现用名或 None)。"""
        from core.search_client import http_fetch_user_name
        nm = http_fetch_user_name(sess, aid)
        return ("alive" if nm else "gone"), nm

    @app.route("/api/library/author-status-targets")
    def api_library_author_status_targets():
        """全库作者存续刷新范围: 含当前筛选外作者, 本地作者标记为跳过。"""
        with _db() as db:
            rows = db.conn.execute(
                "SELECT author_id, name FROM authors ORDER BY author_id").fetchall()
        items = [{"author_id": str(r["author_id"]), "name": str(r["name"] or ""),
                  "pixiv": str(r["author_id"]).isdigit()} for r in rows]
        return jsonify({"ok": True, "items": items, "total": len(items),
                        "pixiv_total": sum(1 for x in items if x["pixiv"]),
                        "skipped_local": sum(1 for x in items if not x["pixiv"])})

    @app.route("/api/library/author-status-refresh", methods=["POST"])
    def api_library_author_status_refresh():
        """只刷新存续状态: 不改名、不移动文件夹、不改关注状态。"""
        data = request.get_json(silent=True) or {}
        aid = str(data.get("author_id") or "").strip()
        if not aid:
            return jsonify({"status": "error", "error": "缺少 author_id"}), 400
        if not aid.isdigit():
            return jsonify({"status": "skipped", "author_id": aid,
                            "reason": "本地作者没有 Pixiv 账号可核对"}), 200
        with _db() as db:
            if db.get_author(aid) is None:
                return jsonify({"status": "error", "error": "作者不存在"}), 404
            sess = _pixiv_http_session()
            if sess is None:
                return jsonify({"status": "error",
                                "error": "没有可用的登录凭据，无法联网核对"}), 400
            try:
                st, _nm = _probe_author_status(sess, aid)
            except Exception as e:
                return jsonify({"status": "error",
                                "error": f"联网核对失败：{str(e).splitlines()[0]}"}), 502
            db.set_author_status(aid, st)
        audit_log.record("update", "刷新作者存续状态",
                         f"作者 {aid}：" + ("活跃中" if st == "alive" else "已注销"), 1)
        return jsonify({"status": "ok", "author_id": aid, "author_status": st})

    @app.route("/api/library/author-refresh", methods=["POST"])
    def api_library_author_refresh():
        """轻量刷新**单个作者** (定向刷新): 联网核对现用名 + 存续状态。

        编辑完作者还得等"全量自检"才会更新状态 —— 不合理。
        自检已经是"一锅端拆成小项"了, 但每一项仍是**全量**的 (③ 要逐个核对几百位作者)。
        这里只查这一个人: HTTP 直连 /ajax/user/ 一次请求, 毫秒级;
        名字变了顺带把磁盘文件夹按新名对齐。"""
        data = request.get_json(silent=True) or {}
        aid = str(data.get("author_id") or "").strip()
        if not aid:
            return jsonify({"status": "error", "error": "缺少 author_id"}), 400
        if not aid.isdigit():
            return jsonify({"status": "error",
                            "error": "本地作者没有 pixiv 账号可核对"
                                     "（可先在「编辑作者」里记上 pixiv 主页链接并绑定）"}), 400
        with _db() as db:
            a = db.get_author(aid)
            if a is None:
                return jsonify({"status": "error", "error": "作者不存在"}), 404
            sess = _pixiv_http_session()
            if sess is None:
                return jsonify({"status": "error",
                                "error": "没有可用的登录凭据，无法联网核对"
                                         "（到「设置」页登录 Pixiv 后再试）"}), 400
            old_name = str(a.get("name") or "")
            try:
                st, nm = _probe_author_status(sess, aid)
            except Exception as e:
                return jsonify({"status": "error",
                                "error": f"联网核对失败：{str(e).splitlines()[0]}"}), 502
            st = "alive" if nm else "gone"      # None = 账号已注销
            renamed = 0
            if nm:
                nm2 = _readable_author_name(db, aid, nm)
                if nm2 != old_name:
                    db.upsert_author(aid, nm2)
                    renamed = 1
            db.set_author_status(aid, st)
            new_name = str((db.get_author(aid) or {}).get("name") or old_name)
            folder = 0
            if renamed:
                try:
                    folder = _sync_author_folder(db, aid, new_name)
                except Exception:
                    folder = 0
        audit_log.record("update", "刷新作者状态",
                         f"作者 {aid}（{new_name}）："
                         + ("活跃中" if st == "alive" else "已注销")
                         + ("，并同步了新名字" if renamed else ""), 1)
        return jsonify({"status": "ok", "author_id": aid, "name": new_name,
                        "author_status": st, "renamed": renamed,
                        "folder_renamed": folder})

    def _reclassify_work_source(db, aid: str) -> int:
        """按已记录的 source_url 重新识别站点并写回 (纯本地, 不联网)。

        只处理"现在等于未知/other 或空"的作品 —— 用户已确认过的来源绝不改动。
        这是「定向刷新」里"来源"那部分的本地动作 (对外来源图尤其有用)。"""
        row = db.conn.execute(
            "SELECT source, source_url FROM artworks WHERE artwork_id=?",
            (str(aid),)).fetchone()
        if row is None:
            return 0
        cur = str(row[0] or "").strip().lower()
        url = str(row[1] or "").strip()
        if not url or cur not in ("", "other", "unknown", "未知"):
            return 0
        det = _classify_url(url)
        if not det or not det.get("site"):
            return 0
        from db.store import _SITE_TO_SOURCE
        site = _SITE_TO_SOURCE.get(str(det["site"]), str(det["site"]))
        kw = {"source": site}
        if det.get("handle"):
            kw["source_author"] = str(det["handle"])
        db.update_artwork(str(aid), **kw)
        return 1

    @app.route("/api/library/refresh-scope", methods=["POST"])
    def api_library_refresh_scope():
        """🎯 定向(增量)刷新: 只把**刚动过的那一小块**重新核对到正确, 不跑全量。

        "自检虽然拆成了小项, 但每一项仍是全量; 能不能在触动某项时
        只针对这部分做一次快速自检" —— 这个端点就是那件事的后端:
          scope="work"   ids=[作品ID…]  本地核对: 状态/页数重算 + 来源 URL 归类 + 磁盘文件在不在
          scope="author" ids=[作者ID…]  本地重算该作者名下作品 + 联网核对这几位作者(1 次 HTTP/人)
        只碰这几条记录, 毫秒级(联网部分几百毫秒); 联网失败不影响本地重算结果。"""
        data = request.get_json(silent=True) or {}
        scope = str(data.get("scope") or "").strip()
        ids = [str(x) for x in (data.get("ids") or []) if str(x).strip()]
        out = {"status": "ok", "scope": scope, "works": 0, "authors": 0,
               "source_classified": 0, "renamed": 0, "missing_files": [], "note": ""}
        if scope == "work":
            img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
            with _db() as db:
                for aid in ids:
                    if db.get_artwork_metadata(aid) is None:
                        continue
                    db._refresh_work_progress(aid)
                    out["source_classified"] += _reclassify_work_source(db, aid)
                    out["works"] += 1
                    rows = db.conn.execute(
                        "SELECT local_path FROM pages WHERE artwork_id=? "
                        "AND local_path IS NOT NULL AND local_path <> '' "
                        "AND trashed_at IS NULL", (aid,)).fetchall()
                    miss = [str(r[0]) for r in rows
                            if not (img_root / str(r[0]).replace("\\", "/")).is_file()]
                    if miss:
                        out["missing_files"].append({"artwork_id": aid, "files": miss})
            return jsonify(out)
        if scope == "author":
            sess = _pixiv_http_session()
            with _db() as db:
                for aid in ids:
                    if db.get_author(aid) is None:
                        continue
                    out["authors"] += 1
                    for r in db.conn.execute(
                            "SELECT artwork_id FROM artworks WHERE author_id=?",
                            (aid,)).fetchall():
                        wid = str(r[0])
                        db._refresh_work_progress(wid)
                        out["source_classified"] += _reclassify_work_source(db, wid)
                    if aid.isdigit() and sess is not None:
                        try:
                            from core.search_client import http_fetch_user_name
                            nm = http_fetch_user_name(sess, aid)
                            if nm:
                                nm2 = _readable_author_name(db, aid, nm)
                                if nm2 != str((db.get_author(aid) or {}).get("name") or ""):
                                    db.upsert_author(aid, nm2)
                                    out["renamed"] += 1
                                    # 只更新资料; 磁盘作者夹改名必须由「整理文件夹」预览确认后执行,
                                    # 刷新不能在用户没看过计划时直接改目录 (2026-11-21 验收)。
                            db.set_author_status(aid, "alive" if nm else "gone")
                        except Exception as e:
                            out["note"] = f"联网核对失败：{str(e).splitlines()[0]}"
                    elif aid.isdigit():
                        out["note"] = "未登录，只做了本地核对（状态需联网）"
            return jsonify(out)
        out["note"] = "该范围前端刷新列表即可，无需后端处理"
        return jsonify(out)

    @app.route("/api/library/author-reconcile", methods=["POST"])
    def api_library_author_reconcile():
        """🗂 作者对账台: 左边"我库里来源未定的图" 右边"他 pixiv 主页的作品", 点一下就认领转正。

        场景: 一批外来源图被赋予了本地 ID (ext_xxx)、作者已手动指定成
        pixiv 画师, 但作品本身不是正式 pixiv 卡片。全站以图搜图(SauceNAO)慢且不稳,
        逐张翻 pixiv 又太贵 —— 候选集只要限定在**这个作者**就便宜得多。
        本接口只取数据不写库: pixiv 侧走 HTTP 直连(不开浏览器), 本地侧列出该作者名下
        "非纯数字 ID"的作品。"""
        data = request.get_json(silent=True) or {}
        aid = str(data.get("author_id") or "").strip()
        if not aid:
            return jsonify({"status": "error", "error": "缺少 author_id"}), 400
        if not aid.isdigit():
            return jsonify({"status": "error",
                            "error": "该作者还是本地作者（没有 pixiv 账号），"
                                     "请先在「编辑作者」里记上 pixiv 主页并绑定"}), 400
        limit = int(data.get("limit") or 500)
        with _db() as db:
            author = db.get_author(aid) or {}
            name = str(author.get("name") or aid)
            rows = db.conn.execute(
                """SELECT artwork_id, title, source, total_pages, author_id, is_r18,
                          (SELECT local_path FROM pages p WHERE p.artwork_id=a.artwork_id
                            AND p.local_path IS NOT NULL AND p.local_path <> ''
                            AND p.trashed_at IS NULL
                            ORDER BY p.page_num LIMIT 1) AS local_path,
                          (SELECT COUNT(*) FROM pages p WHERE p.artwork_id=a.artwork_id
                            AND p.trashed_at IS NULL) AS pages
                     FROM artworks a
                    WHERE a.author_id=? AND a.trashed_at IS NULL
                      AND NOT (a.artwork_id GLOB '[0-9]*' AND a.artwork_id NOT GLOB '*[^0-9]*')
                    ORDER BY a.artwork_id""", (aid,)).fetchall()
            locals_ = [{"artwork_id": str(r["artwork_id"]),
                        "title": r["title"] or "",
                        "source": r["source"] or "",
                        "local_path": r["local_path"] or "",
                        "pages": int(r["pages"] or 0),
                        "is_r18": int(r["is_r18"] or 0),
                        "total_pages": r["total_pages"]} for r in rows]
            # 库里已有的 pixiv 作品 (对账台上标"已在库", 避免重复认领)
            have = {str(x[0]) for x in db.conn.execute(
                "SELECT artwork_id FROM artworks WHERE author_id=? AND trashed_at IS NULL",
                (aid,))}
        sess = _pixiv_http_session()
        if sess is None:
            return jsonify({"status": "ok", "author": {"author_id": aid, "name": name},
                            "pixiv": [], "locals": locals_,
                            "note": "没有可用的登录凭据，拉不到 pixiv 作品列表"
                                    "（到「设置」页登录 Pixiv 后再试）；本地待认领图见左侧"})
        try:
            from core.search_client import http_fetch_user_works
            works = http_fetch_user_works(sess, aid, limit=limit)
        except Exception as e:
            return jsonify({"status": "error",
                            "error": f"拉取作者作品失败：{str(e).splitlines()[0]}",
                            "locals": locals_}), 502
        pixiv = [{"artwork_id": w.artwork_id, "title": w.title,
                  "page_count": int(getattr(w, "page_count", 1) or 1),
                  "thumb_url": (w.image_urls or [""])[0],
                  "is_r18": bool(getattr(w, "is_r18", False)),
                  "publish_date": getattr(w, "publish_date", None) or "",
                  "in_library": w.artwork_id in have}
                 for w in works]
        return jsonify({"status": "ok", "author": {"author_id": aid, "name": name},
                        "pixiv": pixiv, "locals": locals_, "note": ""})

    @app.route("/api/library/claim-image", methods=["POST"])
    def api_library_claim_image():
        """✅ 配对认领: 把一张"来源未定"的本地图挂到某个 pixiv 作品的第 N 页并转正。

        body: {local_artwork_id, target_artwork_id, page?, local_page?}
        做的事 (「作者对账台」的核心动作):
          ① 目标作品不在库 → 用 pixiv 元数据建壳 (标题/作者/页数/封面/标签…);
          ② 文件移进目标作品所在目录并规范命名为 `{pid}_p{N}{ext}`;
          ③ pages 写新行 (MD5/尺寸/大小一并落库) + 删掉本地那条;
          ④ 本地作品被搬空 → 删除该 ext_ 记录; 重算目标作品状态。
        页冲突(那页已有别的文件)会明确拒绝, 绝不覆盖。"""
        import shutil as _sh
        from utils.hashutil import md5_of
        data = request.get_json(silent=True) or {}
        lid = str(data.get("local_artwork_id") or "").strip()
        tid = str(data.get("target_artwork_id") or "").strip()
        if not lid or not tid:
            return jsonify({"status": "error", "error": "缺少 local_artwork_id / target_artwork_id"}), 400
        if not tid.isdigit():
            return jsonify({"status": "error", "error": "目标必须是 pixiv 作品的纯数字 ID"}), 400
        if lid == tid:
            return jsonify({"status": "error", "error": "本地作品与目标作品是同一个"}), 400
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
        with _db() as db:
            lrow = db.conn.execute(
                """SELECT artwork_id, title, source, source_url FROM artworks
                    WHERE artwork_id=?""", (lid,)).fetchone()
            if lrow is None:
                return jsonify({"status": "error", "error": f"本地作品 {lid} 不存在"}), 404
            lp = db.conn.execute(
                """SELECT page_num, local_path, md5 FROM pages
                    WHERE artwork_id=? AND local_path IS NOT NULL AND local_path <> ''
                      AND trashed_at IS NULL
                    ORDER BY page_num""", (lid,)).fetchall()
            if not lp:
                return jsonify({"status": "error", "error": "本地作品没有已落盘的图片"}), 400
            local_page = int(data.get("local_page") or 0)
            pick = next((r for r in lp if int(r["page_num"]) == local_page), lp[0])
            src_rel = str(pick["local_path"]).replace("\\", "/")
            src = img_root / src_rel
            if not src.is_file():
                return jsonify({"status": "error",
                                "error": f"本地文件不存在：{src_rel}"}), 404
            # 目标作品: 不在库就先按 pixiv 元数据建壳
            tinfo = db.get_artwork_metadata(tid)
            if tinfo is None:
                sess = _pixiv_http_session()
                if sess is None:
                    return jsonify({"status": "error",
                                    "error": "目标作品不在库，需要联网取元数据"
                                             "（到「设置」页登录 Pixiv 后再试）"}), 400
                try:
                    from core.search_client import http_fetch_illust
                    art = http_fetch_illust(sess, tid)
                except Exception as e:
                    return jsonify({"status": "error",
                                    "error": f"取目标作品信息失败：{str(e).splitlines()[0]}"}), 502
                db.change_work_status(tid, WSt.NOT_YET, title=art.title,
                                      author_id=art.author_id or None,
                                      illust_type=art.illust_type.value,
                                      tags=list(art.tags), publish_date=art.publish_date,
                                      is_r18=art.is_r18,
                                      thumb_url=(art.image_urls or [None])[0],
                                      total_pages=int(getattr(art, "page_count", 1) or 1))
                if art.author_id and art.author_name:
                    db.upsert_author(art.author_id, art.author_name)
                tinfo = db.get_artwork_metadata(tid)
            # 目标页: 默认第一个空位; 显式指定则用指定的
            used = {int(r[0]) for r in db.conn.execute(
                "SELECT page_num FROM pages WHERE artwork_id=? AND status=?",
                (tid, PSt.DONE))}
            page = int(data["page"]) if str(data.get("page") or "").strip() else None
            if page is None:
                page = next((i for i in range(0, max(1, len(used) + 1)) if i not in used),
                            (max(used) + 1) if used else 0)
            if page in used:
                return jsonify({"status": "error",
                                "error": f"目标作品第 {page} 页已有文件，换个页号或先处理它"}), 409
            # 目标目录: 优先该作品已有页所在目录, 否则用作者夹
            tdir = None
            trow = db.conn.execute(
                """SELECT local_path FROM pages WHERE artwork_id=?
                    AND local_path IS NOT NULL AND local_path <> '' LIMIT 1""",
                (tid,)).fetchone()
            if trow:
                rel = str(trow[0]).replace("\\", "/")
                if "/" in rel:
                    cand = img_root / rel.rsplit("/", 1)[0]
                    if cand.is_dir():
                        tdir = cand
            if tdir is None:
                auid = str((tinfo or {}).get("author_id") or "")
                aname = ""
                if auid:
                    aname = str((db.get_author(auid) or {}).get("name") or "")
                tdir = img_root / (_author_folder_name(db, auid or "0", aname or "未知画师"))
            tdir.mkdir(parents=True, exist_ok=True)
            ext = src.suffix.lower() or ".png"
            target = tdir / f"{tid}_p{page}{ext}"
            if target.exists():
                return jsonify({"status": "error",
                                "error": f"目标文件已存在：{target.name}"
                                         f"（该页可能已归到别处）"}), 409
            try:
                _sh.move(str(src), str(target))
            except Exception as e:
                return jsonify({"status": "error",
                                "error": f"移动文件失败：{str(e).splitlines()[0]}"}), 500
            new_rel = target.relative_to(img_root).as_posix()
            try:
                from PIL import Image as _Image
                with _Image.open(target) as _im:
                    w_, h_ = _im.size
                fmd5 = md5_of(str(target))
                size = target.stat().st_size
            except Exception:
                w_ = h_ = None
                fmd5 = str(pick["md5"] or "") or None
                size = None
            # 超出 pixiv 原网页页数的认领页 = 用户手动并入的「附加页」: 标 origin='merged',
            # 以后可再拆出; 作品 total_pages 保持原值不被覆盖 (2026-09-17 需求)。
            tp = int((tinfo or {}).get("total_pages") or 0)
            is_extra = bool(tp) and page >= tp
            db.mark_page_status(tid, page, PSt.DONE, local_path=new_rel, md5=fmd5,
                                width=w_, height=h_, file_size_bytes=size,
                                origin=("merged" if is_extra else None))
            # 删本地那条 (delete_pages 自己会: 搬空则级联删作品 + 重算剩余状态; 只删库不删文件,
            # 文件已经被我们移走了, 所以它返回的旧路径无需处理)
            _rels, emptied = db.delete_pages(
                [{"artwork_id": lid, "page_num": int(pick["page_num"])}])
            removed_local = bool(emptied and lid in [str(x) for x in emptied])
            db._refresh_work_progress(tid)
        audit_log.record("update", "配对认领转正",
                         f"本地 {lid} → pixiv 作品 {tid} 第 {page + 1} 页（{new_rel}）"
                         + ("（附加页）" if is_extra else "")
                         + (f"，已删占位作品 {lid}" if removed_local else ""),
                         1, ids=[tid])
        return jsonify({"status": "ok", "target_artwork_id": tid, "page": page,
                        "new_path": new_rel, "local_removed": bool(removed_local),
                        "is_extra": is_extra, "total_pages": tp,
                        "target_title": (tinfo or {}).get("title") or ""})

    @app.route("/api/library/similar/task", methods=["POST"])
    def api_library_similar_task_start():
        """启动一次后台以图搜图 (准备特征库 + 检索), 返回任务快照。

        只保留最新一条任务; 结果只能凭任务 id 读取。临时查询图由任务线程在
        正常/异常路径统一删除。
        """
        f = request.files.get("image")
        if not f or not f.filename:
            return jsonify({"status": "error", "message": "缺少图片"}), 400
        tmpdir = paths.user_data("tmp")
        os.makedirs(str(tmpdir), exist_ok=True)
        ext = os.path.splitext(f.filename)[1].lower()
        tmp = os.path.join(
            str(tmpdir),
            f"sim_query_{int(time.time() * 1000)}_{uuid.uuid4().hex[:8]}"
            f"{ext or '.png'}")
        try:
            f.save(tmp)
        except Exception as e:
            return jsonify({"status": "error",
                            "message": f"保存查询图失败：{e}"}), 500
        tid = uuid.uuid4().hex
        with _SIM_TASK_LOCK:
            _SIM_TASK.update({
                "id": tid, "status": "running", "stage": "checking",
                "done": 0, "total": 0, "extracted": 0, "skipped": 0,
                "failed": 0, "errors": [], "current": "", "error": "",
                "query_name": f.filename, "created_at": time.time(),
                "finished_at": 0.0, "result": None})
            started = {k: (list(v) if isinstance(v, list) else v)
                       for k, v in _SIM_TASK.items()}

        def _task():
            try:
                _sim_run(tid, tmp)
            except Exception as e:
                with _SIM_TASK_LOCK:
                    if _SIM_TASK["id"] == tid:
                        _SIM_TASK.update({
                            "status": "error", "stage": "",
                            "finished_at": time.time(),
                            "error": f"任务异常：{type(e).__name__}: {e}"})
            finally:
                try:
                    os.remove(tmp)
                except OSError:
                    pass

        try:
            threading.Thread(target=_task, daemon=True,
                             name="library-similar").start()
        except Exception as e:
            msg = f"无法启动检索线程：{type(e).__name__}: {e}"
            with _SIM_TASK_LOCK:
                if _SIM_TASK["id"] == tid:
                    _SIM_TASK.update({"status": "error", "stage": "",
                                      "finished_at": time.time(),
                                      "error": msg})
            try:
                os.remove(tmp)
            except OSError:
                pass
            return jsonify({"status": "error", "message": msg}), 500
        return jsonify({"status": "ok", "task": started})

    @app.route("/api/library/similar/task", methods=["GET"])
    def api_library_similar_task_status():
        """读当前检索任务; 不带 id 或 id 过期一律不返回结果。"""
        tid = str(request.args.get("id") or "").strip()
        if not tid:
            return jsonify({"status": "idle", "task": None}), 404
        with _SIM_TASK_LOCK:
            if _SIM_TASK["id"] != tid:
                return jsonify({"status": "idle", "task": None}), 404
            task = {k: (list(v) if isinstance(v, list) else v)
                    for k, v in _SIM_TASK.items()}
        return jsonify({"status": "ok", "task": task})

    @app.route("/api/library/similar", methods=["POST"])
    def api_library_similar():
        """本地以图搜图 (同步旧接口): 上传一张图 → ORB+颜色融合 → 最相似的 N 张。
        首次调用会先构建特征库 (可能几分钟), 之后秒回; 新前端走 /similar/task。"""
        f = request.files.get("image")
        if not f or not f.filename:
            return jsonify({"status": "error", "message": "缺少图片"}), 400
        tmpdir = paths.user_data("tmp")
        os.makedirs(str(tmpdir), exist_ok=True)
        ext = os.path.splitext(f.filename)[1].lower()
        tmp = os.path.join(str(tmpdir), f"sim_query_{int(time.time() * 1000)}{ext or '.png'}")
        f.save(tmp)
        try:
            global _ls_searcher
            with _ls_lock:
                md5_map = _ls_md5_map()
                if _ls_searcher is None:
                    from core.local_search import ImageSearcher
                    from utils.reporter import PrintReporter
                    img_root = str(Path(paths.user_data(_config["paths"]["img_subdir"])))
                    _ls_searcher = ImageSearcher(library_path=img_root,
                                                 reporter=PrintReporter(), config=_config,
                                                 content_md5=md5_map)
                else:
                    # 旧同步入口同样先增量更新, 与后台任务共用同一份内存索引
                    _ls_searcher.refresh(content_md5=md5_map)
                results = _ls_searcher.search(tmp, top_k=12)
        except Exception as e:
            return jsonify({"status": "error",
                            "message": f"检索失败: {str(e).splitlines()[0]}"}), 500
        finally:
            try:
                os.remove(tmp)
            except Exception:
                pass
        return jsonify({"status": "ok", "items": _sim_items(results)})

    @app.route("/api/library/recent")
    def api_library_recent():
        limit = int(request.args.get("limit", 200))
        with _db() as db:
            return jsonify({"items": _lib_items(
                db.list_recent_artworks(limit=limit),
                name_fallback=db.queue_author_names())})

    @app.route("/api/library/search")
    def api_library_search():
        q = request.args.get("q", "").strip()
        with _db() as db:
            return jsonify({"items": _lib_items(
                db.search_artworks(q, limit=200),
                name_fallback=db.queue_author_names())})

    @app.route("/api/library/missing")
    def api_library_missing():
        with _db() as db:
            return jsonify({"count": db.count_missing_metadata()})

    # ---------------- 🏷 标签维度 / 分区（2026-11-19） ----------------
    def _tag_category_dir(raw):
        """校验标签类别绑定目录：只接受图库根内真实存在的相对目录；空 = 不绑定。"""
        root = Path(_paths_snapshot()["effective"]["img"]).resolve()
        return _normalize_tag_category_dir(raw, root)

    @app.route("/api/tags/categories")
    def api_tag_categories():
        """标签维度列表（dir_name 非空 = 该维度绑定为分区目录）。"""
        with _db() as db:
            return jsonify({"ok": True, "items": db.list_tag_categories()})

    @app.route("/api/tags/categories", methods=["POST"])
    def api_tag_categories_create():
        body = request.get_json(silent=True) or {}
        try:
            dn = _tag_category_dir(body.get("dir_name")) \
                if body.get("dir_name") is not None else ""
            with _db() as db:
                db.create_tag_category(
                    body.get("category_id"), body.get("name"),
                    dn, int(body.get("sort_order") or 0))
        except Exception as e:
            return jsonify({"ok": False, "msg": str(e)}), 400
        _tag_partition_remember(dn)
        mark_dirty("artworks", "stats", "facets")
        return jsonify({"ok": True})

    @app.route("/api/tags/categories/<cid>", methods=["POST"])
    def api_tag_categories_update(cid):
        body = request.get_json(silent=True) or {}
        dn = body.get("dir_name")
        if dn is not None:
            # 只接受图库根内的、真实存在的相对目录；手填绝对路径/越界路径一律拒绝
            try:
                body["dir_name"] = _tag_category_dir(dn)
            except Exception as e:
                return jsonify({"ok": False, "msg": str(e)}), 400
        old_dir = ""
        try:
            with _db() as db:
                old = db.conn.execute(
                    "SELECT dir_name FROM tag_categories WHERE category_id=?",
                    (cid,)).fetchone()
                old_dir = str(old["dir_name"]) if old else ""
                db.update_tag_category(
                    cid, name=body.get("name"), dir_name=body.get("dir_name"),
                    sort_order=body.get("sort_order"), status=body.get("status"))
        except Exception as e:
            return jsonify({"ok": False, "msg": str(e)}), 400
        # 取消绑定/改绑后仍记住旧目录，普通整理不得把它当自动分区目标
        _tag_partition_remember(old_dir)
        _tag_partition_remember(body.get("dir_name"))
        mark_dirty("artworks", "stats", "facets")
        return jsonify({"ok": True})

    @app.route("/api/tags/categories/<cid>", methods=["DELETE"])
    def api_tag_categories_delete(cid):
        try:
            with _db() as db:
                db.delete_tag_category(cid)
        except Exception as e:
            return jsonify({"ok": False, "msg": str(e)}), 400
        mark_dirty("artworks", "stats", "facets")
        return jsonify({"ok": True})

    @app.route("/api/tags")
    def api_tags():
        """按维度/关键词列标签（带使用次数与所属维度）。"""
        try:
            limit = int(request.args.get("limit") or 100)
        except Exception:
            limit = 100
        with _db() as db:
            return jsonify({"ok": True, "items": db.list_tags(
                request.args.get("category_id", ""), request.args.get("q", ""), limit)})

    @app.route("/api/tags/<int:tag_id>/categories", methods=["POST"])
    def api_tag_set_categories(tag_id):
        body = request.get_json(silent=True) or {}
        try:
            with _db() as db:
                db.assign_tag_categories(tag_id, body.get("category_ids") or [])
        except Exception as e:
            return jsonify({"ok": False, "msg": str(e)}), 400
        mark_dirty("artworks", "facets")
        return jsonify({"ok": True})

    # ---- 标签工作台（2026-11-19）----
    @app.route("/api/tags/page")
    def api_tags_page():
        """服务端分页的标签列表；view=all/unclassified/inactive/<category_id>。

        ids 非空时返回这些标签（查看已选），忽略 view 过滤。响应附带导航计数与类别。"""
        args = request.args
        ids = [x for x in str(args.get("ids") or "").split(",") if x.strip()]
        try:
            page = int(args.get("page") or 1)
            page_size = int(args.get("page_size") or 20)
        except Exception:
            page, page_size = 1, 20
        with _db() as db:
            data = db.list_tags_page(
                view=args.get("view", "all"), q=args.get("q", ""),
                page=page, page_size=page_size,
                order=args.get("order", "desc"), ids=ids)
            data["counts"] = db.tag_workspace_counts()
            data["categories"] = db.list_tag_categories()
            return jsonify({"ok": True, **data})

    @app.route("/api/tags/batch", methods=["POST"])
    def api_tags_batch():
        body = request.get_json(silent=True) or {}
        action = str(body.get("action") or "")
        tag_ids = body.get("tag_ids") or []
        try:
            with _db() as db:
                if action in ("add", "remove"):
                    n = db.batch_tag_categories(
                        tag_ids, mode=action,
                        category_ids=body.get("category_ids") or [],
                        category_id=body.get("category_id") or "")
                elif action in ("disable", "restore"):
                    n = db.set_tags_status(
                        tag_ids, "disabled" if action == "disable" else "active")
                else:
                    return jsonify({"ok": False, "msg": "未知的批量操作"}), 400
        except Exception as e:
            return jsonify({"ok": False, "msg": str(e)}), 400
        mark_dirty("artworks", "facets")
        return jsonify({"ok": True, "count": n})

    @app.route("/api/tags/<int:tag_id>/edit", methods=["POST"])
    def api_tag_edit(tag_id):
        body = request.get_json(silent=True) or {}
        try:
            with _db() as db:
                db.update_tag_meta(tag_id, body.get("name"),
                                   body.get("category_ids") or [])
        except Exception as e:
            return jsonify({"ok": False, "msg": str(e)}), 400
        mark_dirty("artworks", "facets")
        return jsonify({"ok": True})

    @app.route("/api/tags/pick-folder", methods=["POST"])
    def api_tag_category_pick_folder():
        """本机弹原生「选择文件夹」，返回图库内的相对目录；只回填，不保存。

        远程/手机隧道访问一律拒绝：原生对话框只在服务端所在机器上有效。"""
        if not _is_local_request():
            return jsonify({"ok": False, "remote": True,
                            "msg": "选择文件夹只支持在本机操作"}), 403
        body = request.get_json(silent=True) or {}
        try:
            root = Path(_paths_snapshot()["effective"]["img"]).resolve()
        except Exception:
            return jsonify({"ok": False, "error": "读不到图库目录"}), 500
        rel = str(body.get("rel") or "").strip().replace("\\", "/").strip("/")
        initial = root
        if rel:
            cand = (root / rel).resolve()
            if cand.is_dir() and (cand == root or root in cand.parents):
                initial = cand
        from utils.folder_dialog import pick_folder
        try:
            picked = pick_folder("选择标签类别的文件夹", initial=str(initial))
        except Exception as e:
            return jsonify({"ok": False, "error": f"弹不出系统对话框: {e}"}), 500
        if not picked:
            return jsonify({"ok": False, "cancelled": True})
        try:
            p = Path(picked).resolve()
        except Exception as e:
            return jsonify({"ok": False, "error": str(e)}), 400
        if p == root or root not in p.parents:
            return jsonify({"ok": False, "error": "请选择图库目录下的子文件夹"}), 400
        if not p.is_dir():
            return jsonify({"ok": False, "error": "选择的文件夹不可用"}), 400
        return jsonify({"ok": True, "rel": p.relative_to(root).as_posix(),
                        "abs": str(p)})

    @app.route("/api/library/items")
    def api_library_items():
        """图库通用查询: 筛选(q/类型/R18/作者/标签/缺元数据/缺文件) + 排序 + 分页。

        view=artwork (默认): 一个作品一行, 附带 pages(库内页清单);
        view=image: 一张图片一行 (pages 有本地文件的页), 图片视图用。"""
        args = request.args
        only_missing_file = args.get("file_missing", "") == "1"
        view = args.get("view", "artwork")
        # 「缺失文件」筛选时强制重扫对账, 保证结果即时准确
        missing_set = set(_cached_reconcile(
            force=only_missing_file, write=False).missing_ids or [])
        file_missing_ids = missing_set if only_missing_file else None
        common = dict(
            q=args.get("q", ""),
            illust_type=args.get("type", ""),
            is_r18=args.get("r18", ""),
            # 「AI 作品」筛选  '2' 只看 AI / '0' 只看非 AI / 空 = 全部
            ai=args.get("ai", ""),
            author_id=args.get("author_id", "") or None,
            author_ids=[x.strip() for x in (args.get("author_ids", "") or "").split(",")
                        if x.strip()] or None,
            tag=args.get("tag", "") or None,
            tag_category=args.get("tag_category", "") or None,
            missing=args.get("missing", "") == "1",
            deleted=args.get("deleted", "") == "1",
            author_status=args.get("status", "") or None,
            source=args.get("source", "") or None,
            # 「仅查看该作品」 精确 ID 硬过滤, 覆盖其他条件
            only_aid=args.get("only", "") or None,
        )
        with _db() as db:
            if view == "image":
                items = db.list_images(
                    **common, file_missing_ids=file_missing_ids, sort=args.get("sort", "date"),
                    order=args.get("order", "desc"),
                    limit=int(args.get("limit", 200)),
                    offset=int(args.get("offset", 0)),
                )
                name_fallback = db.queue_author_names()
                counts = db.count_images_filtered(**common, file_missing_ids=file_missing_ids, summary=True)
                total = counts["images"]
                return jsonify({
                    "items": _with_dl_state(db, _lib_pages(items, name_fallback)),
                    "total": total, "counts": counts, "view": "image",
                })
            items = db.list_artworks(
                **common, sort=args.get("sort", "date"),
                order=args.get("order", "desc"),
                limit=int(args.get("limit", 200)),
                offset=int(args.get("offset", 0)),
                file_missing_ids=file_missing_ids,
            )
            ids = [str(r["artwork_id"]) for r in items]
            local_map = db.get_first_local_paths(ids)
            page_info = db.get_first_page_info(ids)
            page_list = db.get_artwork_page_list(ids)
            name_fallback = db.queue_author_names()
            counts = db.count_artworks_filtered(
                **common, file_missing_ids=file_missing_ids, summary=True,
            )
            total = counts["artworks"]
            return jsonify({
                "items": _with_dl_state(db, _lib_items(
                    items, local_map, missing_set, name_fallback,
                    page_info, db, page_list)),
                "total": total, "counts": counts, "view": "artwork",
            })

    @app.route("/api/library/sync", methods=["POST"])
    def api_library_sync():
        """图库 ↔ 磁盘实时对账 (前端进图库/刷新/手动同步/导入时调用)。

        以磁盘为准扫描: 识别手动删文件后残留的「缺失作品」、空目录、并补入磁盘新文件。
        对账完成后顺带清孤儿对象 (tags/authors/pages 残留), 保证顶部「作者」统计数字
        与实际作品一致——否则手动删完一个作者下全部作品后, authors 表残留行会让
        用户看到"明明没文件了还显示 3 个作者"的幻觉。

        periodic=1: 15s 定时轮询用, TTL 内不强制重扫磁盘 (图库大时全扫一次
        要遍历上千文件, 周期强扫会和图片加载抢磁盘 IO); 手动点同步/导入后
        仍 force 即时对账。
        """
        periodic = request.args.get("periodic", "") == "1"
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
        # 手动同步前: 按「入库时自动转为 PNG」只转换尚未登记的新静态图。
        # periodic 轮询与只读扫描不改写文件。
        auto_png_converted = auto_png_failed = 0
        auto_png_errors: "list[dict]" = []
        auto_png_blocked: "list[str]" = []
        if not periodic and img_root.is_dir():
            auto_png_converted, auto_png_failed, auto_png_errors, auto_png_blocked = \
                _auto_png_convert_new_disk_files(img_root)
        rep = (_cached_reconcile(force=False, write=False) if periodic
               else _cached_reconcile(force=True, skip_rels=auto_png_blocked))
        # 图库根目录不可访问: 明确告诉前端「图库不可用」, 本轮不产生缺失判定、不写库
        if not getattr(rep, "root_available", True):
            return jsonify({
                "status": "error",
                "error": "图库不可用：磁盘未连接或图库目录无法访问",
                "root_available": False,
                "missing_ids": [], "empty_dirs": [], "corrupt_files": [],
                "scanned_images": 0, "new_pages_linked": 0, "pages_relinked": 0,
                "duplicates": [], "conflicts": [], "pending": [],
                "normalize_pending": [],
                "auto_png_converted": auto_png_converted,
                "auto_png_failed": auto_png_failed,
                "auto_png_errors": auto_png_errors,
                "scan_incomplete": False, "unreadable_dirs": [],
            }), 503
        resp = _reconcile_to_json(rep)
        resp["auto_png_converted"] = auto_png_converted
        resp["auto_png_failed"] = auto_png_failed
        resp["auto_png_errors"] = auto_png_errors
        # 同页多份未登记文件: 自动转换只报告不动文件, 也要出现在冲突列表里
        _seen_conf = set()
        for _e in auto_png_errors:
            _k = _e.get("key")
            if not _k or _k in _seen_conf:
                continue
            _seen_conf.add(_k)
            resp.setdefault("conflicts", []).append({
                "artwork_id": _k[0], "page": _k[1], "registered": "",
                "path": _e.get("name") or "", "reason": _e.get("reason") or "",
            })
        if periodic:
            # 15s 定时轮询**只读**: 以前这里每轮都写库 (补作者表 + 清孤儿), 与自检/元数据
            # 补全这类长任务抢写锁 —— SQLite 单写者, 长任务持锁时轮询就报
            # `OperationalError: database is locked` (日志连报 4 次)。
            # 定时轮询本来只为「磁盘↔图库」状态显示, 写操作留给手动同步/导入/自检, 省 IO。
            resp["authors_adopted"] = 0
            resp["orphans_removed"] = 0
            return jsonify(resp)
        try:
            with _db() as db:
                # 文件夹名「作者名_ID」离线补 authors 表, 图库作者列直接显示名称
                resp["authors_adopted"] = _adopt_authors_from_folders(db, img_root)
                orph = db.cleanup_orphans() or {}
            resp["orphans_removed"] = sum(int(v) for v in orph.values())
        except sqlite3.OperationalError as e:
            # 后台长任务 (自检/批量下载/元数据补全) 正持写锁时, 手动同步也不该 500:
            # 对账结果照常返回, 只是这轮没写库, 提示用户稍后再点一次即可
            resp["authors_adopted"] = 0
            resp["orphans_removed"] = 0
            resp["write_skipped"] = str(e).splitlines()[0]
        # 磁盘上无 pixiv ID 的其他来源文件 (danbooru/推特/GGAC/贴吧等) 登记入库,
        # 纳入图库统一管理 (title=文件夹/文件名, source 启发式识别)。
        # periodic 轮询不做 (省 IO), 手动同步/导入/对账发现新文件时登记。
        if not periodic:
            try:
                IMG_EXT = {".jpg", ".jpeg", ".png", ".webp", ".gif",
                           ".bmp", ".tif", ".tiff"}
                _blocked = set(auto_png_blocked)
                disk_rels = [p.relative_to(img_root).as_posix()
                             for p in img_root.rglob("*")
                             if p.is_file() and p.suffix.lower() in IMG_EXT
                             and p.relative_to(img_root).as_posix() not in _blocked]
                with _db() as db:
                    resp["foreign_registered"] = db.register_foreign_files(
                        db.foreign_unregistered_files(disk_rels),
                        img_root=img_root)
                    # 按文件夹命名 (bili@/twi@/GGAC@ 等) 把「其他来源」细分到具体站点
                    resp["sources_refined"] = db.refresh_foreign_sources()
            except Exception:
                resp["foreign_registered"] = 0
        # 对账发现新入库图片 → 后台联网补标题/标签/作者 (导入即完整, 不等自检)
        if rep.new_pages_linked > 0 or auto_png_converted > 0:
            _kick_metadata_fill()
        return jsonify(resp)

    @app.route("/api/library/health")
    def api_library_health():
        """深度健康检查: 在普通对账基础上, 额外对每个图片做 PIL 打开校验, 识别损坏文件。"""
        img_root = paths.user_data(_config["paths"]["img_subdir"])
        with _db() as db:
            rep = db.reconcile_output(img_root, verify_corrupt=True, write=False)
        if not getattr(rep, "root_available", True):
            return jsonify({
                "status": "error",
                "error": "图库不可用：磁盘未连接或图库目录无法访问",
                "root_available": False,
            }), 503
        return jsonify(_reconcile_to_json(rep))

    # ── 安全模式发图守卫 (壁纸/回收站) ─────────────────────────────────────
    # 分级必须和实际发出的像素是同一文件版本: 用「拒绝写共享」的句柄读实际字节,
    # 用这批字节判级并原样发出; 正在写入、内容已换或拿不到稳定对象时只发占位。
    _WALL_MEDIA_RATING_CACHE: "dict[str, object]" = {}

    def _media_mask_response() -> Response:
        svg = ('<svg xmlns="http://www.w3.org/2000/svg" width="480" height="640">'
               '<rect width="100%" height="100%" fill="#2a2d34"/>'
               '<text x="240" y="300" font-family="sans-serif" font-size="58"'
               ' fill="#d9a441" text-anchor="middle">R18</text>'
               '<text x="240" y="360" font-family="sans-serif" font-size="28"'
               ' fill="#9fa6b2" text-anchor="middle">安全模式已打码</text></svg>')
        resp = Response(svg, mimetype="image/svg+xml")
        resp.headers["Cache-Control"] = "no-store"
        return resp

    def _media_release_ok(fp: Path, token: str) -> bool:
        """令牌未变且能拿到拒绝写句柄 → 内容仍是判级时那一版。"""
        if not token:
            return False
        return _content_check(fp, token=str(token)).get("status") == "ok"

    def _wall_index_row(fp: Path):
        try:
            with _db() as db:
                rows = db.conn.execute(
                    "SELECT artwork_id, source_artwork_id, md5, change_token, dir "
                    "FROM wallpaper_files WHERE file_name=?", (fp.name,)).fetchall()
        except Exception:
            return None
        for r in rows:
            try:
                if Path(r["dir"] or "").resolve() == fp.parent:
                    return r
            except OSError:
                continue
        return None

    def _wall_media_rating(fp: Path, md5: str):
        """按**实际字节** md5 判级: 字节命中 + 索引来源 + 当前归属, 任一受限即遮挡。"""
        try:
            with _db() as db:
                hits = md5_rating_map(db.conn, [md5]).get(md5, []) if md5 else []
                row = _wall_index_row(fp)
                src_aid = owner_aid = ""
                if row is not None and str(row["md5"] or "").strip().lower() == md5:
                    src_aid = str(row["source_artwork_id"] or "")
                    owner_aid = str(row["artwork_id"] or "")
                ids = [x for x in (src_aid, owner_aid) if x]
                meta = _wall_artwork_meta(db.conn, ids) if ids else {}
        except Exception:
            return None
        ratings = list(hits)
        if src_aid:
            sm = meta.get(src_aid) or {}
            ratings.append(None if (not sm.get("not_deleted") or sm.get("r18") is None)
                          else int(sm["r18"]))
        elif not hits:
            ratings.append(None)          # 没有真实来源也没有字节命中 → 未知
        if owner_aid:
            om = meta.get(owner_aid) or {}
            if om.get("r18") == 1:
                ratings.append(1)
            elif src_aid and om.get("not_deleted") and om.get("r18") is not None:
                ratings.append(int(om["r18"]))
        return combine_ratings(ratings)

    def _trash_media_rating(fp: Path, md5: str):
        """回收站文件按实际字节 md5 + 记录里的真实来源/当前归属判级。"""
        try:
            root = _trash_root().resolve()
            rel = fp.resolve().relative_to(root).as_posix()
            with _db() as db:
                row = db.conn.execute(
                    "SELECT metadata_json FROM wallpaper_trash WHERE trash_rel=?",
                    (rel,)).fetchone()
                hits = md5_rating_map(db.conn, [md5]).get(md5, []) if md5 else []
                if row is None:
                    return None
                meta = json.loads(row["metadata_json"] or "{}")
                src_aid = str(meta.get("source_artwork_id") or "")
                owner_aid = str(meta.get("artwork_id") or "")
                kind = str(meta.get("match_kind") or "")
                ids = [x for x in (src_aid, owner_aid) if x]
                arts = _wall_artwork_meta(db.conn, ids) if ids else {}
        except Exception:
            return None
        ratings = list(hits)
        if src_aid:
            s = arts.get(src_aid) or {}
            ratings.append(None if (not s.get("not_deleted") or s.get("r18") is None)
                          else int(s["r18"]))
        elif kind in ("md5", "name", "visual"):
            ratings.append(None)
        if owner_aid:
            o = arts.get(owner_aid) or {}
            if o.get("r18") == 1:
                ratings.append(1)
            elif kind in ("", "manual") and not src_aid and not hits:
                ratings.append(None)
            elif o.get("not_deleted") and o.get("r18") is not None:
                ratings.append(int(o["r18"]))
        return combine_ratings(ratings)

    def _library_media_rating(rel: str, md5: str):
        """图库原图（壁纸库引用/当前桌面直接来自图库）按实际字节判级。

        以页登记路径与内容一致为可信身份; 路径登记对不上时只有独立字节命中能确认。"""
        try:
            with _db() as db:
                hits = md5_rating_map(db.conn, [md5]).get(md5, []) if md5 else []
                regs = page_rows_by_rel(db.conn, [rel]).get(
                    str(rel).replace("\\", "/").strip("/").lower()) or []
                usable = [x for x in regs if x.get("reliable")]
                conflict = len(usable) > 1
                has_r18 = any(x.get("rating") == 1 for x in usable)
                matched = bool(usable) and not conflict and all(
                    x.get("md5") and x.get("md5") == md5 for x in usable)
        except Exception:
            return None
        if conflict:
            return None
        if has_r18:
            return 1
        ratings = list(hits)
        if matched:
            ratings.extend(x["rating"] for x in usable)
        elif usable and not hits:
            return None
        if not usable and not hits:
            return None
        return combine_ratings(ratings)

    def _media_bytes_response(fp: Path, data: bytes) -> Response:
        suffix = fp.suffix.lower()
        if suffix in {".bmp", ".tif", ".tiff"}:
            try:
                from io import BytesIO
                from PIL import Image, ImageOps
                buf = BytesIO()
                with Image.open(BytesIO(data)) as image:
                    ImageOps.exif_transpose(image).convert("RGB").save(
                        buf, "JPEG", quality=95)
                return Response(buf.getvalue(), mimetype="image/jpeg")
            except Exception:
                return _media_mask_response()
        mime = {".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
                ".webp": "image/webp", ".gif": "image/gif"}.get(
                    suffix, "application/octet-stream")
        return Response(data, mimetype=mime)

    def _safe_media_response(f: Path, root_key: str, p: str, thumb_req: bool,
                             reveal: bool = False):
        """安全模式发图: 判级与发出的字节绑定同一文件版本。

        reveal=True: 用户在大图里显式点「🔒 显示」后只放行这一张的实际字节,
        仍要求文件可完整读取; 列表/缩略图等其它入口继续占位。"""
        if reveal:
            snap = _content_check(f, need_data=True)
            if snap.get("status") != "ok" or not snap.get("md5"):
                return _media_mask_response()
            data = snap.get("data") or b""
            if thumb_req:
                out = _render_thumb_bytes(data)
                if out is None:
                    return _media_mask_response()
                return Response(out, mimetype="image/jpeg")
            return _media_bytes_response(f, data)
        if root_key == "img":
            try:
                img_root = Path(paths.user_data(
                    _config["paths"]["img_subdir"])).resolve()
                rel = f.resolve().relative_to(img_root).as_posix()
            except Exception:
                return _media_mask_response()
            snap = _content_check(f, need_data=True)
            if snap.get("status") != "ok" or not snap.get("md5"):
                return _media_mask_response()
            if _library_media_rating(rel, str(snap["md5"])) != 0:
                return _media_mask_response()
            data = snap.get("data") or b""
            if thumb_req:
                out = _render_thumb_bytes(data)
                if out is None:
                    return _media_mask_response()
                return Response(out, mimetype="image/jpeg")
            return _media_bytes_response(f, data)
        if root_key == "wall":
            row = _wall_index_row(f)
            tok = str(row["change_token"] or "") if row is not None else ""
            if row is not None and tok and str(row["md5"] or "").strip():
                probe = _content_check(f, token=tok)
                if probe.get("status") != "ok":
                    return _media_mask_response()
                rating = _wall_media_rating(
                    f, str(row["md5"]).strip().lower())
                if rating != 0:
                    return _media_mask_response()
                if thumb_req:
                    tc = _thumb_cache_path(f, root_key, p, token=tok)
                    if tc is not None and tc.is_file():
                        try:
                            return Response(tc.read_bytes(), mimetype="image/jpeg")
                        except OSError:
                            pass
        snap = _content_check(f, need_data=True)
        if snap.get("status") != "ok" or not snap.get("md5"):
            return _media_mask_response()
        md5 = str(snap["md5"])
        rating = (_wall_media_rating(f, md5) if root_key == "wall"
                  else _trash_media_rating(f, md5))
        if rating != 0:
            return _media_mask_response()
        data = snap.get("data") or b""
        if thumb_req:
            out = _render_thumb_bytes(data)
            if out is None:
                return _media_mask_response()
            return Response(out, mimetype="image/jpeg")
        return _media_bytes_response(f, data)

    @app.route("/api/local-img")
    def api_local_img() -> "Response | tuple[str, int]":
        """本地图片直读代理 (图库缩略图本地优先)。p 为相对 data/img 的路径, 含路径穿越防护。

        thumb=1: 返回 ~480px JPEG 缩略图 (data/thumbs/ 磁盘缓存, 首次生成后零成本);
        图库/反搜网格一律走缩略图, 不传 thumb 才给原图 (详情/打开文件夹场景)。"""
        p = request.args.get("p", "")
        root_key = request.args.get("root", "img")  # img=图库根(默认); input=反搜输入目录; trash=应用内回收站
        if not p:
            return "", 400
        if root_key == "input":
            root_abs = Path(paths.user_data(_config["paths"].get("input_subdir", "input"))).resolve()
        elif root_key == "trash":
            # 回收站里的图 (软删除已把文件搬过去) —— 回收站页要能显示缩略图,
            # 否则用户认不出自己删的是哪张。
            root_abs = _trash_root().resolve()
        elif root_key == "wall":
            # 壁纸夹里的图 —— 当前壁纸面板与「壁纸管理」页显示缩略图用。
            # 根目录按**配置的壁纸夹优先** (没配才回退当前壁纸所在文件夹), 与
            # 「上一张/下一张」的取夹口径完全一致; 客户端只给夹内文件名 → 没有任意路径读取的口子
            # (路径穿越仍由下面的 parents 校验兜住)。2026-11-16: 壁纸管理页要遍历整个壁纸夹。
            wd = candidates_dir(_wallpaper_file())
            if wd is None:
                return "", 404
            root_abs = wd.resolve()
        else:
            root_abs = Path(paths.user_data(_config["paths"]["img_subdir"])).resolve()
        f = (root_abs / p).resolve()
        if f != root_abs and root_abs not in f.parents:  # 防路径穿越
            return "", 403
        thumb_req = request.args.get("thumb", "") == "1"
        # 壁纸相关发图统一门禁: 墙/回收站本身, 或壁纸系统专用的 wp=1 标记
        # (图库原图、候选页、当前桌面直接来自图库时都带这个标记)。
        guarded = _safemode_on() and (
            request.args.get("wp") == "1" or root_key in ("wall", "trash"))
        if not f.is_file():
            # 安全模式优先: 源文件缺失时任何历史缓存都不能直接发图 (无法证明分级),
            # 直接给无图片响应 (404), 与「文件不存在」的既有语义一致。
            if guarded:
                return "", 404
            # 源文件缺失: 若生成过「稳定缩略图」则回退返回 (用户能认出删掉的是哪张图)
            if thumb_req:
                st = _stable_thumb_path(root_key, p)
                if st.is_file():
                    return send_file(str(st), mimetype="image/jpeg",
                                     conditional=True, max_age=30 * 86400)
            return "", 404
        # 限缩略图常见图片类型
        if f.suffix.lower() not in _THUMB_EXTS:
            return "", 403
        # 安全模式: 壁纸相关图片必须按「本次实际读到的字节」判级再发, 旧地址、
        # 已换内容或正在写入时只回占位, 不能把新像素借旧普通分级放出去。
        if guarded:
            return _safe_media_response(
                f, root_key, p, thumb_req,
                reveal=request.args.get("_reveal") == "1")
        if thumb_req:
            tc = _get_thumb(f, root_key, p)
            if tc is not None:
                # 键含 mtime+大小, 内容变了 URL 对应文件自然变 → 长缓存
                return send_file(str(tc), mimetype="image/jpeg",
                                 conditional=True, max_age=30 * 86400)
            # 生成失败则回退原图, 绝不留白
        try:
            if f.suffix.lower() in {".bmp", ".tif", ".tiff"}:
                from io import BytesIO
                from PIL import Image, ImageOps
                buffer = BytesIO()
                with Image.open(f) as image:
                    ImageOps.exif_transpose(image).convert('RGB').save(buffer, 'JPEG', quality=95)
                buffer.seek(0)
                return send_file(buffer, mimetype='image/jpeg', max_age=3600)
            return send_file(str(f), conditional=True, max_age=3600)
        except Exception:
            return "", 404

    # ---------------- 🖼 当前壁纸 (桌面幻灯片) ----------------
    def _wall_info_payload(wall_path) -> "dict | None":
        """按 ``/api/wallpaper/current`` 的口径取某张壁纸的完整 info (含 ✨ 文案)。

        2026-09-29: next/prev/recycle 换完壁纸**就地** trace 一份塞进响应 —— 桌面小控件
        点「下一张」本来还要再拉一轮 current (一次 HTTP 往返 + md5/尺寸全套重算), 现在
        响应里就是成品, 客户端拿去直接换卡, 链路短一截。
        """
        try:
            info = trace_current_wallpaper(
                deep=False,
                wall_path=wall_path,
                db_factory=_db,
                img_root=Path(paths.user_data(_config["paths"]["img_subdir"])).resolve(),
                img_url_fn=_local_img_url,
                orb_fn=_wall_orb_candidates,
            )
            if info.get("active") and info.get("is_r18") == 0 and _safemode_on():
                _f = info.get("file") or {}
                _fp = str(_f.get("path") or "")
                if not (_fp and _media_release_ok(
                        Path(_fp), str(_f.get("change_token") or ""))):
                    info["is_r18"] = None
            from core.ai_text import texts_for
            info["ai"] = texts_for(info)
            return info
        except Exception:
            return None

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

    def _wall_switch_payload(cur=None) -> dict:
        """上一张/下一张实际使用的候选目录 (与 _step_wallpaper 同源)。

        配置了有效壁纸夹就用它; 否则回退当前壁纸所在文件夹; 都没有时为空。
        前端按钮提示和切换结果都按这份口径显示, 不再按当前文件所在目录猜。
        """
        d = candidates_dir(cur)
        configured = wallpaper_dir() is not None
        if d is None:
            return {"switch_dir": "", "switch_dir_source": "none"}
        return {"switch_dir": str(d),
                "switch_dir_source": "configured" if configured else "current"}

    @app.route("/api/wallpaper/current")
    def api_wallpaper_current():
        """现在桌面播的是哪一张 + 它在图库里的来龙去脉 (只读, 不动任何文件)。

        deep=1 才跑 ORB 模糊溯源 (首次要加载整库特征, 可能几秒~几十秒);
        默认只走「文件就在图库内 / MD5 字节一致 / 文件名作品ID」这三条秒回的路。"""
        deep = request.args.get("deep", "") == "1"
        info = trace_current_wallpaper(
            deep=deep,
            wall_path=_wallpaper_file(),      # 读注册表; 传死路径即可离线跑 (冒烟 T130)
            db_factory=_db,                   # 每次新建连接 (SQLite 连接绑定创建线程)
            img_root=Path(paths.user_data(_config["paths"]["img_subdir"])).resolve(),
            img_url_fn=_local_img_url,
            orb_fn=_wall_orb_candidates,      # 复用本文件的整库检索器单例, 不加载两份
        )
        # 安全模式放行前复核: 判级用的令牌必须仍是当前文件的令牌, 且能拿到
        # 「拒绝写共享」句柄 (没有正在写入的句柄)。否则这张仍按未知遮挡。
        if info.get("active") and info.get("is_r18") == 0 and _safemode_on():
            _f = info.get("file") or {}
            _fp = str(_f.get("path") or "")
            if not (_fp and _media_release_ok(Path(_fp),
                                              str(_f.get("change_token") or ""))):
                info["is_r18"] = None
        # ✨ 壁纸文案  附上「标题 + 氛围句」。**只读缓存, 从不在这里发请求** ——
        # 生成是设置页那颗「上传当前壁纸」按钮手动触发的 (换壁纸不自动调接口)。
        # 小控件 8 秒轮询一次, 靠 info_key 里的 ai_sig 发现「文案到了」再重画卡片。
        try:
            from core.ai_text import texts_for
            info["ai"] = texts_for(info)
        except Exception as e:
            info["ai"] = {"state": "off", "error": f"{type(e).__name__}: {e}"}
        # 这张壁纸是怎么换上去的: 有应用设置记录就显示来源与时间, 没有就是系统幻灯片切的
        info["usage"] = None
        if info.get("active"):
            try:
                with _db() as db:
                    info["usage"] = db.find_wallpaper_usage_by_path(info["file"]["path"])
            except Exception:
                info["usage"] = None
        return jsonify(info)

    @app.route("/api/wallpaper/next", methods=["POST"])
    def api_wallpaper_next():
        """跳到壁纸夹里的下一张 (按文件名自然排序, 到底回到第一张)。

        Windows 没给「让幻灯片走下一张」的公开接口 (`shell:::{…}`、Shell 动词、CommandStore
        的 slideshow 委托都试过, 换了也不动), 所以这里自己挑下一张再用 SPI_SETDESKWALLPAPER
        设上去。**只换当前显示哪张**, 幻灯片的间隔/乱序/目录一律不动 (实测 BackgroundType 保持 2)。

        ``?shuffle=1`` 时**不按顺序**, 从候选夹里随机挑一张 (小控件上的「顺序/随机」键走这个参数)。

        注册表里那张已经不存在时**不再直接报错** —— 只要配了壁纸夹, 就从夹子的一端起头
        (2026-09-26 修: 那张壁纸被移出后注册表值不会自己更新, 之前这里一律 400, 表现就是
        点「下一张」也没有响应)。
        """
        with _WALL_OP_LOCK:
            cur = _wallpaper_file()
            nxt = next_wallpaper(cur, _shuffle_arg())
            if nxt is None:
                return jsonify({"status": "error",
                                "msg": "没找到可换的图（壁纸夹里只有这一张，或还没指定壁纸夹）"}), 400
            if not apply_wallpaper(nxt):
                return jsonify({"status": "error", "msg": "系统没接受这次换壁纸"}), 500
        _notify_widget()
        return jsonify({"status": "ok", "file": str(nxt), "name": nxt.name,
                        "info": _wall_info_payload(nxt),
                        **_wall_switch_payload(nxt)})

    @app.route("/api/wallpaper/prev", methods=["POST"])
    def api_wallpaper_prev():
        """跳到壁纸夹里的上一张 (按文件名自然排序, 到顶回到最后一张)。

        与 ``/api/wallpaper/next`` 同一份规则 (``core.wallpaper_trace._step_wallpaper``),
        只是步长取 -1 —— 桌面上小控件的「上一张」键走这里; ``?shuffle=1`` 同 next (随机)。
        """
        with _WALL_OP_LOCK:
            cur = _wallpaper_file()
            prv = prev_wallpaper(cur, _shuffle_arg())
            if prv is None:
                return jsonify({"status": "error",
                                "msg": "没找到可换的图（壁纸夹里只有这一张，或还没指定壁纸夹）"}), 400
            if not apply_wallpaper(prv):
                return jsonify({"status": "error", "msg": "系统没接受这次换壁纸"}), 500
        _notify_widget()
        return jsonify({"status": "ok", "file": str(prv), "name": prv.name,
                        "info": _wall_info_payload(prv),
                        **_wall_switch_payload(prv)})

    @app.route("/api/wallpaper/dupes/check")
    def api_wallpaper_dupes_check():
        """只读检测: 壁纸夹里是否已有该作品/该页的图 (不设置壁纸)。

        给「设为壁纸」的裁剪界面先提示用: 用户手动裁剪过的版本不带作品 ID、
        md5 也不同, 只查文件名会漏, 所以这里把视觉相似的也算上。
        """
        aid = str(request.args.get("artwork_id") or "").strip()
        if not aid:
            return jsonify({"ok": False, "error": "缺少作品 ID"}), 400
        try:
            page = int(request.args.get("page_num") or 0)
        except Exception:
            page = 0
        md5 = ""
        wh = (0, 0)
        with _db() as db:
            info = db.get_page_info(aid, page)
            use_info = bool(info and getattr(info, "local_path", None))
        if use_info:
            md5 = str(getattr(info, "md5", "") or "")
            wh = (int(info.width or 0), int(info.height or 0))
        items = _wall_dupes_for(aid, md5, wh,
                                deep=str(request.args.get("deep") or "") == "1", page_num=page)
        return jsonify({"ok": True,
                        "deep": str(request.args.get("deep") or "") == "1",
                        "count": len(items), "items": items})

    @app.route("/api/wallpaper/apply", methods=["POST"])
    def api_wallpaper_apply():
        """把图库里某一张图直接设为桌面壁纸。

        入参 ``{artwork_id, page_num, force}`` —— 只认数据库里已下载的库内页,
        不接受前端传任意路径 (否则等于给了一个"把系统任意文件设成壁纸"的入口)。

        返回里的 ``fit`` 说明这张图适不适合做壁纸 (长条/竖图会被 Windows 裁切或
        留边); 壁纸夹里已经有同一张图（包括裁剪版）时返回 409 + ``existing``。
        """
        body = request.get_json(silent=True) or {}
        aid = str(body.get("artwork_id") or "").strip()
        try:
            page = int(body.get("page_num") or 0)
        except Exception:
            page = 0
        if not aid:
            return jsonify({"status": "error", "msg": "缺少作品 ID"}), 400
        width = height = 0
        page_md5 = ""
        page_used = page
        with _db() as db:
            info = db.get_page_info(aid, page)
            rel = getattr(info, "local_path", None) if info else None
            if info:
                width, height = int(info.width or 0), int(info.height or 0)
                page_md5 = str(getattr(info, "md5", "") or "")
            if not rel:
                # 该页缺失 (删过页) → 回退到第一张已下载的页
                row = db.conn.execute(
                    "SELECT local_path, width, height, md5, page_num FROM pages WHERE artwork_id=? "
                    "AND local_path IS NOT NULL ORDER BY page_num LIMIT 1",
                    (aid,)).fetchone()
                rel = row["local_path"] if row else None
                if row:
                    width, height = int(row["width"] or 0), int(row["height"] or 0)
                    page_md5 = str(row["md5"] or "")
                    page_used = int(row["page_num"])
        if not rel:
            return jsonify({"status": "error", "msg": "这张图还没下载到本地"}), 404
        img_root = Path(paths.user_data(
            _config["paths"].get("img_subdir") or "img")).resolve()
        p = (img_root / str(rel).replace("\\", "/")).resolve()
        try:
            p.relative_to(img_root)      # 防路径穿越
        except ValueError:
            return jsonify({"status": "error", "msg": "路径不在图片目录内"}), 400
        if not p.is_file():
            return jsonify({"status": "error", "msg": "文件不存在"}), 404

        # 裁剪: 前端传相对原图的 0~1 比例 {x,y,w,h}, 这里按原图像素裁好另存一份
        # (存进壁纸夹, 避免壁纸指向会被清理的临时目录)
        # 检测必须早于写入裁剪文件，避免把本次刚生成的图片判作已有副本。
        if not bool(body.get("force")):
            # deep=False: 设置壁纸只做文件名/MD5 快查，不在这个请求里跑 ORB
            existing = _wall_dupes_for(aid, page_md5, (width, height),
                                       deep=False, page_num=page_used)
            if existing:
                return jsonify({"status": "dupe", "msg": "壁纸夹里已有这张图片的版本",
                                "existing": existing}), 409
        crop = body.get("crop")
        cropped = False
        if isinstance(crop, dict):
            try:
                cx = float(crop.get("x")); cy = float(crop.get("y"))
                cw = float(crop.get("w")); ch = float(crop.get("h"))
            except Exception:
                return jsonify({"status": "error", "msg": "裁剪参数无效"}), 400
            if cx <= 0.001 and cy <= 0.001 and cw >= 0.999 and ch >= 0.999:
                # 默认裁剪框就是整张图 = 用户没裁剪，按原图处理，不生成副本
                crop = None
            else:
                if (not (0 <= cx < 1 and 0 <= cy < 1 and 0 < cw <= 1 and 0 < ch <= 1)
                        or cx + cw > 1.001 or cy + ch > 1.001):
                    return jsonify({"status": "error", "msg": "裁剪范围超出图片"}), 400
                try:
                    from PIL import Image, ImageOps
                    with Image.open(p) as im:
                        im = ImageOps.exif_transpose(im)
                        W, H = im.size
                        box = (int(round(cx * W)), int(round(cy * H)),
                               int(round((cx + cw) * W)), int(round((cy + ch) * H)))
                        if box[2] - box[0] < 16 or box[3] - box[1] < 16:
                            return jsonify({"status": "error", "msg": "裁剪区域太小"}), 400
                        im2 = im.crop(box)
                        if im2.mode not in ("RGB", "L"):
                            im2 = im2.convert("RGB")
                        from core.wallpaper_trace import candidates_dir
                        out_dir = candidates_dir() or paths.user_data("wallpaper_crops")
                        out_dir.mkdir(parents=True, exist_ok=True)
                        out = out_dir / f"{aid}_p{page_used}_crop.jpg"
                        im2.save(out, quality=92)
                    p = out
                    cropped = True
                except Exception as e:
                    return jsonify({"status": "error",
                                    "msg": f"裁剪失败: {type(e).__name__}: {e}"}), 500

        with _WALL_OP_LOCK:
            if not p.is_file():
                return jsonify({"status": "error",
                                "msg": "目标壁纸已不存在，请重新选择"}), 409
            if not apply_wallpaper(p):
                return jsonify({"status": "error", "msg": "系统没接受这次换壁纸"}), 500
        # 刚设的这张立刻进归属索引 (不必等整夹重扫): 同一作品再设一次时能马上提示重复。
        # 只在文件确实落在壁纸夹里时登记 —— 直接指向图库原图的不算壁纸夹副本。
        try:
            wd = candidates_dir()
            if wd is not None and p.resolve().parent == wd.resolve():
                with _db() as db:
                    _wall_upsert_file(db, wd, p, aid, page_used, "manual", 1.0)
        except Exception:
            pass
        # 壁纸库使用记录: 原图只登记不复制, 裁剪版登记 + 已在壁纸夹
        try:
            with _db() as db:
                db.record_wallpaper_usage(
                    aid, page_used, str(p), "crop" if cropped else "library")
                if not cropped:
                    # 原图直接作壁纸: 立即登记/复用壁纸库虚拟条目
                    _register_library_entry_for(db, aid, page_used, p)
        except Exception:
            pass
        _notify_widget()
        # 不再在响应里现算完整 info（md5/尺寸是一次大文件读取）；前端浅刷新会异步补上
        return jsonify({"status": "ok", "file": str(p), "name": p.name,
                        "cropped": cropped, "info": None})

    @app.route("/api/wallpaper/use", methods=["POST"])
    def api_wallpaper_use():
        # 与回收共用保护: 等到锁后再重新核对目标是否仍可用, 避免设置已回收的文件
        with _WALL_OP_LOCK:
            return _wallpaper_use_body()

    def _wallpaper_use_body():
        """确认选用壁纸夹中的已有版本；不生成文件、不改变原图或归属。"""
        body = request.get_json(silent=True) or {}
        if not isinstance(body, dict):
            return jsonify({"status": "error", "msg": "请求必须为 JSON 对象"}), 400
        name = body.get("name")
        if not isinstance(name, str) or not name.strip() or len(Path(name).parts) != 1:
            return jsonify({"status": "error", "msg": "请选择壁纸夹中的图片文件"}), 400
        if body.get("targets"):
            _wd, stable, invalid = _wall_stable_targets({**body, "names": [name]})
            if invalid:
                return jsonify({"status": "error", "invalid": invalid,
                                "msg": "目标已变化，请刷新列表后重试："
                                       + "；".join(invalid[:5])}), 409
            if len(stable) != 1:
                return jsonify({"status": "error", "msg": "请选择一张壁纸"}), 400
            _, file = stable[0]
        else:
            targets, refused = _wall_targets([name])
            if refused or not targets:
                return jsonify({"status": "error", "msg": "该壁纸已不存在或不在壁纸夹中"}), 400
            _, file = targets[0]
        from core.wallpaper_trace import WALL_EXTS
        if file.suffix.lower() not in WALL_EXTS:
            return jsonify({"status": "error", "msg": "该文件不是支持的壁纸图片"}), 400
        if not apply_wallpaper(file):
            return jsonify({"status": "error", "msg": "系统未接受本次壁纸设置，请重试"}), 500
        try:
            with _db() as db:
                row = db.conn.execute(
                    "SELECT artwork_id, page_num FROM wallpaper_files WHERE file_name=?",
                    (name,)).fetchone()
                db.record_wallpaper_usage(
                    str(row["artwork_id"] or "") if row else "",
                    (row["page_num"] if row else None), str(file), "wall")
        except Exception:
            pass
        _notify_widget()
        return jsonify({"status": "ok", "name": file.name, "file": str(file),
                        "info": _wall_info_payload(file)})

    @app.route("/api/wallpaper/usage")
    def api_wallpaper_usage():
        """最近设置过的壁纸（原图只登记不复制，裁剪版同时进壁纸夹）。

        同一作品同一页只留最新一条（旧路径/重复设置不重复列出）；补登记的壁纸库条目
        （backfilled）不在这里出现。
        """
        try:
            limit = max(1, int(request.args.get("limit") or 50))
        except Exception:
            limit = 50
        with _db() as db:
            items = db.list_wallpaper_usage(limit=max(limit * 4, 60))
        out, seen = [], set()
        for it in items:
            aid = str(it.get("artwork_id") or "")
            key = (aid, it.get("page_num"), str(it.get("source") or "")) if aid \
                else ("", None, "", str(it.get("file_path") or ""))
            if key in seen:
                continue
            seen.add(key)
            out.append(it)
            if len(out) >= limit:
                break
        return jsonify({"ok": True, "items": out})

    @app.route("/api/wallpaper/dir")
    def api_wallpaper_dir_get():
        """壁纸夹设置 (只读): 用户配的那个 + 现在**实际生效**的那个。

        配置项 ``paths.wallpaper_dir`` 是 2026-09-26 加的: 系统幻灯片的壁纸夹是在 Windows
        设置里选的, 应用看不到 —— 于是「上一张/下一张/幻灯片」只能猜「当前这张所在文件夹」。
        配了就听用户的。``effective`` 是回退之后的最终目录, 界面直接显示它更直观。
        """
        from core.wallpaper_trace import candidates_dir, wallpaper_dir
        cur = _wallpaper_file()
        eff = candidates_dir(cur)
        return jsonify({"dir": str(wallpaper_dir() or ""),
                        "effective": str(eff or "")})

    @app.route("/api/wallpaper/dir", methods=["POST"])
    def api_wallpaper_dir_set():
        """改壁纸夹 (空字符串 = 清除, 回到「当前壁纸所在文件夹」这条默认口径)。

        存之前先验: 路径必须真实存在且是目录 —— 存一个不存在的路径进去, 之后「下一张」永远
        提示没有别的图可换, 还得自己回想是哪里打错了。
        """
        data = request.get_json(silent=True) or {}
        raw = str(data.get("dir") or "").strip().strip('"')
        if raw:
            p = Path(raw)
            if not p.is_dir():
                return jsonify({"ok": False, "error": "这个路径不是有效文件夹"}), 400
            raw = str(p)
        from utils.config import save_user_config
        try:
            save_user_config({"paths": {"wallpaper_dir": raw}})
        except Exception as e:
            return jsonify({"ok": False, "error": str(e)}), 500
        from core.wallpaper_trace import candidates_dir, wallpaper_dir
        cur = _wallpaper_file()
        eff = candidates_dir(cur)
        return jsonify({"ok": True, "dir": str(wallpaper_dir() or ""),
                        "effective": str(eff or "")})

    @app.route("/api/wallpaper/dir/pick", methods=["POST"])
    def api_wallpaper_dir_pick():
        """弹**系统「选择文件夹」对话框**挑壁纸夹, 选中即存; 取消则什么都不改。

        早期界面是「保存 + 读取」两个按钮, 且输入框空着时点保存等于什么都没做,
        现已合并为单个按钮。
        浏览器拿不到用户选中目录的绝对路径 (``<input webkitdirectory>`` 只给相对路径), 所以
        「选目录」只能由服务端进程弹原生对话框来完成, 见 ``utils/folder_dialog.pick_folder``。

        对话框是**阻塞**的: 会占住当前请求线程直到用户选完 (dev server 是 threaded, 不影响
        其他请求)。选中即落配置, 不需要用户再点一次保存。
        """
        from utils.folder_dialog import pick_folder
        from core.wallpaper_trace import candidates_dir, wallpaper_dir
        cur = _wallpaper_file()
        start = wallpaper_dir() or candidates_dir(cur)
        try:
            picked = pick_folder("选择壁纸文件夹", initial=str(start) if start else None)
        except Exception as e:
            # 这条路全是 ctypes/COM 调用, 任一环节失败都**必须是 JSON** 而不是 Flask 的 500 页:
            # 2026-09-26 真机上 SHBrowseForFolder 的结构体字段赋值抛 TypeError, 前端因为拿不到
            # error 字段, 把这次失败当成"用户取消"接着往下走 → 反而把输入框清空了。
            return jsonify({"ok": False, "error": f"弹不出系统对话框: {e}"}), 500
        if not picked:
            return jsonify({"ok": False, "cancelled": True,
                            "dir": str(wallpaper_dir() or ""),
                            "effective": str(candidates_dir(cur) or "")})
        from utils.config import save_user_config
        try:
            save_user_config({"paths": {"wallpaper_dir": picked}})
        except Exception as e:
            return jsonify({"ok": False, "error": str(e)}), 500
        return jsonify({"ok": True, "saved": True, "dir": str(wallpaper_dir() or ""),
                        "effective": str(candidates_dir(cur) or "")})

    @app.route("/api/wallpaper/open-folder", methods=["POST"])
    def api_wallpaper_open_folder():
        """在资源管理器里定位当前壁纸文件 (路径全部由服务端从注册表读, 客户端不传路径)。"""
        f = _wallpaper_file()
        if f is None:
            return jsonify({"status": "error", "msg": "读不到当前壁纸路径"}), 400
        try:
            # GUI 程序不能带 SW_HIDE, 否则窗口会被隐藏; 逗号必须在引号外
            proc.popen(f'explorer /select,"{f}"', hide=False)
            return jsonify({"status": "ok", "path": str(f)})
        except Exception as e:
            return jsonify({"status": "error", "msg": str(e)}), 500

    @app.route("/api/wallpaper/recycle/prepare", methods=["POST"])
    def api_wallpaper_recycle_prepare():
        """签发当前壁纸的回收确认身份 (只读, 不换图、不回收)。

        网页/小控件先拿这份身份再弹确认; 身份包含配置目录、完整路径、纳秒时间、
        大小、文件对象 ID 和内容 MD5。用户看到的卡片如果已被换掉, 这里就会 409,
        不会拿旧卡片去确认另一个文件。
        """
        data = request.get_json(silent=True) or {}
        if not isinstance(data, dict):
            data = {}
        f = _wallpaper_file()
        if f is None:
            return jsonify({"status": "error", "msg": "读不到当前壁纸路径"}), 400
        try:
            f = Path(f).resolve()
        except OSError:
            pass
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"])).resolve()
        if (f == img_root) or (img_root in f.parents):
            return jsonify({"status": "error",
                            "msg": "这张壁纸就是图库里的文件，请在图库里删除（会进应用内回收站）"}), 400
        wall_dir, dir_state = wallpaper_recycle_dir()
        if wall_dir is None:
            reason = {"unset": "还没设置壁纸夹，只能查看",
                      "invalid": "配置的壁纸夹不可用，只能查看",
                      "unreadable": "读不出壁纸夹配置，只能查看"}.get(
                          dir_state, "读不到壁纸夹，只能查看这张壁纸")
            return jsonify({"status": "error", "msg": reason,
                            "wall_dir_state": dir_state}), 400
        if f.parent != wall_dir:
            return jsonify({"status": "error",
                            "msg": f"当前壁纸在壁纸夹外，只能查看（壁纸夹：{wall_dir}）",
                            "wall_dir_state": "outside"}), 400
        try:
            st = f.stat()
        except OSError:
            return jsonify({"status": "error", "msg": "当前壁纸文件已读不到"}), 400
        # 卡片上的旧身份和新当前文件不一致 → 先让用户刷新, 不签发新确认
        try:
            expect_path = str(data.get("path") or "").strip()
            expect_file_id = str(data.get("file_id") or "").strip()
            if expect_path and Path(expect_path).resolve() != f:
                raise ValueError("path")
            if expect_file_id and expect_file_id != _wall_file_id(st):
                raise ValueError("file_id")
            if data.get("mtime_ns") not in (None, "") \
                    and str(int(data.get("mtime_ns"))) != str(int(st.st_mtime_ns)):
                raise ValueError("mtime_ns")
            if data.get("size") not in (None, "") \
                    and str(int(data.get("size"))) != str(int(st.st_size)):
                raise ValueError("size")
        except (OSError, TypeError, ValueError):
            return jsonify({"status": "error", "stale": True,
                            "msg": "当前壁纸已变化，请刷新后再确认"}), 409
        from core.wallpaper_trace import file_md5 as _file_md5
        content_md5 = _file_md5(f)
        if not content_md5:
            return jsonify({"status": "error", "msg": "读不到当前壁纸内容"}), 500
        return jsonify({"status": "ok", "identity": {
            "name": f.name, "path": str(f), "wall_dir": str(wall_dir),
            "mtime_ns": str(int(st.st_mtime_ns)), "size": int(st.st_size),
            "file_id": _wall_file_id(st), "content_md5": content_md5,
        }})

    @app.route("/api/wallpaper/recycle", methods=["POST"])
    def api_wallpaper_recycle():
        # 与设为壁纸共用保护: 回收从身份复核到系统回收完成前, 换图入口必须等待
        with _WALL_OP_LOCK:
            return _wallpaper_recycle_body()

    def _wallpaper_recycle_body():
        """把当前这张壁纸送进 **Windows 电脑回收站** (可还原)。

        只动壁纸夹里这**一个**文件: 图库、数据库改都不改 —— 用户嫌这张当壁纸不好看,
        删壁纸不该连带把库里的收藏也删掉。

        安全顺序 (2026-11-29 P0-1, 以服务端为准):
          ① 当前文件在图库内或不在配置的壁纸夹内时只允许查看, 一律不回收;
          ② 必须先**成功切换到壁纸夹里的另一张**, 再把用户确认时的那份原文件送回收站;
          ③ 无候选、切换失败、确认期间当前文件变化 → 返回可读原因, 回收调用 0;
          ④ 切换后按确认身份重新核对原文件, 再走与列表回收相同的边界检查。
        只删图片文件并不会换掉当前桌面壁纸: 桌面显示的是已经加载进内存的位图, 源文件没了
        它照样挂着不动 —— 只有 ``SPI_SETDESKWALLPAPER`` 指到另一个文件才会真的换。
        """
        data = request.get_json(silent=True) or {}
        if not isinstance(data, dict):
            data = {}
        f = _wallpaper_file()
        if f is None:
            return jsonify({"status": "error", "msg": "读不到当前壁纸路径"}), 400
        try:
            f = Path(f).resolve()
        except OSError:
            pass
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"])).resolve()
        if (f == img_root) or (img_root in f.parents):
            return jsonify({"status": "error",
                            "msg": "这张壁纸就是图库里的文件，请在图库里删除（会进应用内回收站）"}), 400
        # 删除动作的权限范围只取「明确配置且当前有效」的壁纸夹; 没设置/失效只查看。
        wall_dir, dir_state = wallpaper_recycle_dir()
        if wall_dir is None:
            reason = {"unset": "还没设置壁纸夹，只能查看",
                      "invalid": "配置的壁纸夹不可用，只能查看",
                      "unreadable": "读不出壁纸夹配置，只能查看"}.get(
                          dir_state, "读不到壁纸夹，只能查看这张壁纸")
            return jsonify({"status": "error", "msg": reason, "wall_dir_state": dir_state}), 400
        if f.parent != wall_dir:
            return jsonify({"status": "error",
                            "msg": f"当前壁纸在壁纸夹外，只能查看（壁纸夹：{wall_dir}）",
                            "wall_dir_state": "outside"}), 400
        try:
            st = f.stat()
        except OSError:
            return jsonify({"status": "error", "msg": "当前壁纸文件已读不到"}), 400
        # mtime_ns 是纳秒大整数: 统一按字符串比较, 避免浏览器 JSON 精度丢失。
        ident = {"mtime_ns": str(int(st.st_mtime_ns)), "size": str(int(st.st_size)),
                 "file_id": _wall_file_id(st)}
        # 确认必须绑定**实际目录 + 完整文件对象 + 内容版本**; 空身份不再回退到请求时刻的
        # 当前壁纸, 否则 A 夹的确认会在切到 B 夹后误删 B 的同名文件 (2026-11-29 P0-1)。
        need = (("name", "文件名"), ("path", "完整路径"), ("wall_dir", "壁纸夹"),
                ("mtime_ns", "修改时间"), ("size", "文件大小"),
                ("file_id", "文件身份"), ("content_md5", "内容版本"))
        missing = [label for key, label in need if data.get(key) in (None, "")]
        if missing:
            return jsonify({"status": "error", "stale": True,
                            "msg": "确认信息缺少" + "、".join(missing)
                                   + "，请刷新当前壁纸后再操作"}), 409
        want_name = str(data.get("name") or "").strip()
        if want_name != f.name:
            return jsonify({"status": "error",
                            "msg": f"当前桌面壁纸已变化（现在是 {f.name}），请刷新后再操作"}), 409
        try:
            want_path = Path(str(data.get("path") or "")).resolve()
        except OSError:
            want_path = None
        if want_path != f:
            return jsonify({"status": "error",
                            "msg": "确认的壁纸文件已变化，请刷新后再操作（未回收任何文件）"}), 409
        try:
            want_wall_dir = Path(str(data.get("wall_dir") or "")).resolve()
        except OSError:
            want_wall_dir = None
        if want_wall_dir != wall_dir:
            return jsonify({"status": "error",
                            "msg": "确认的壁纸夹已变化，请刷新后再操作（未换图、未回收）"}), 409
        for key, label in (("mtime_ns", "修改时间"), ("size", "文件大小")):
            try:
                want = str(int(data.get(key)))
            except (TypeError, ValueError):
                return jsonify({"status": "error",
                                "msg": f"确认信息里的{label}无效，请刷新后再操作"}), 400
            if want != ident[key]:
                return jsonify({"status": "error",
                                "msg": "当前壁纸在确认后发生变化，请刷新后再操作（未回收任何文件）"}), 409
        if str(data.get("file_id") or "") != ident["file_id"]:
            return jsonify({"status": "error",
                            "msg": "当前壁纸文件对象已变化，请刷新后再确认（未换图、未回收）"}), 409
        from core.wallpaper_trace import file_md5 as _file_md5
        want_content = str(data.get("content_md5") or "")
        if not want_content or _file_md5(f) != want_content:
            return jsonify({"status": "error",
                            "msg": "当前壁纸内容已变化，请刷新后再确认（未换图、未回收）"}), 409
        # 单次请求内也可能被换图/换目录: 真正切换前一瞬再核对当前桌面与配置目录
        try:
            cur_now = _wallpaper_file()
        except Exception:
            cur_now = None
        if cur_now is None:
            return jsonify({"status": "error",
                            "msg": "读不到当前桌面壁纸状态，未换图、未回收"}), 409
        try:
            cur_now = Path(cur_now).resolve()
        except OSError:
            return jsonify({"status": "error",
                            "msg": "当前桌面壁纸路径无法解析，未换图、未回收"}), 409
        if cur_now != f:
            return jsonify({"status": "error",
                            "msg": "当前桌面壁纸在确认后发生变化，未换图、未回收"}), 409
        wall_dir_now, state_now = wallpaper_recycle_dir()
        if wall_dir_now is None or wall_dir_now != wall_dir:
            return jsonify({"status": "error",
                            "msg": "壁纸夹配置在确认后发生变化，未换图、未回收",
                            "wall_dir_state": state_now}), 409
        nxt = next_wallpaper(f)
        if nxt is None:
            return jsonify({"status": "error",
                            "msg": "壁纸夹里没有另一张可切换的壁纸，本次未回收任何文件"}), 409
        try:
            nxt = Path(nxt).resolve()
        except OSError:
            nxt = Path(nxt)
        if nxt == f or nxt.parent != wall_dir:
            return jsonify({"status": "error",
                            "msg": "没有找到壁纸夹内的另一张壁纸，本次未回收任何文件"}), 409
        try:
            switched = bool(apply_wallpaper(nxt))
        except Exception:
            switched = False
        if not switched:
            return jsonify({"status": "error",
                            "msg": "切换到下一张失败，本次未回收任何文件"}), 500
        # 切换期间原文件可能被同名替换或删掉: 只回收确认时那一份身份
        try:
            st2 = f.stat()
        except OSError:
            st2 = None
        if (st2 is None or str(int(st2.st_mtime_ns)) != ident["mtime_ns"]
                or str(int(st2.st_size)) != ident["size"]
                or _wall_file_id(st2) != ident["file_id"]
                or _file_md5(f) != want_content):
            return jsonify({"status": "error",
                            "msg": "原壁纸在切换期间发生变化，未回收任何文件"}), 409
        # 确认后配置目录也可能失效: 回收临界点再取一次, 失效就不再退回当前目录
        wall_dir2, dir_state2 = wallpaper_recycle_dir()
        if wall_dir2 is None or wall_dir2 != wall_dir:
            return jsonify({"status": "error",
                            "msg": "壁纸夹配置在确认后发生变化，未回收任何文件",
                            "wall_dir_state": dir_state2}), 409
        # 与列表回收同一套边界: 只接受壁纸夹内的相对文件名, 图库内/夹外一律拒绝
        targets, refused = _wall_targets([f.name], wall_dir=wall_dir)
        if not targets:
            return jsonify({"status": "error",
                            "msg": "没有可回收的原文件：" + "；".join(refused[:3])}), 400
        target_name, target = targets[0]
        try:
            same_target = target.resolve() == f
        except OSError:
            same_target = False
        if not same_target:
            return jsonify({"status": "error",
                            "msg": "原壁纸路径在确认后发生变化，未回收任何文件"}), 409
        n, bad = _recycle_files([str(target)])
        if n <= 0:
            return jsonify({"status": "error",
                            "msg": f"桌面已切换到 {nxt.name}，但原壁纸没能送进回收站"
                                   + (f"：{bad[0]}" if bad else "")}), 500
        try:
            with _db() as db:
                with db.conn:
                    db.conn.executemany("DELETE FROM wallpaper_files WHERE file_name=?",
                                        [(target_name,)])
        except Exception:
            pass
        try:
            audit_log.record("delete", "移出壁纸",
                             f"把壁纸 {f.name} 送进电脑回收站（可还原）；桌面已切到 {nxt.name}")
        except Exception:
            pass
        _notify_widget()
        return jsonify({"status": "ok", "file": str(f), "recycled": n,
                        "switched": True, "next": str(nxt),
                        "dest": "windows_recycle_bin", "folder": str(wall_dir),
                        "info": _wall_info_payload(nxt)})

    # ---------------- 🧹 壁纸副本清理 (「省空间」) ----------------
    @app.route("/api/wallpaper/dupes")
    def api_wallpaper_dupes():
        """上一次「扫副本」的状态与结果 (只读)。

        status: ``idle`` 还没扫过 / ``scanning`` 正在扫 / ``done`` / ``error``。
        ``stage``: 核对壁纸夹与图库索引 → 扫描壁纸; ``done/total/current`` 就是进度。
        """
        with _WALL_DUPES_LOCK:
            return jsonify(dict(_WALL_DUPES))

    @app.route("/api/wallpaper/dupes/scan", methods=["POST"])
    def api_wallpaper_dupes_scan():
        """扫壁纸夹里与库内页 MD5 一致的副本 (后台跑, 立刻返回)。

        7.4 GB 全量算指纹要几十秒, 放在请求里等不起 —— 进度与结果看 ``GET /api/wallpaper/dupes``。
        第二次点会直接复用 (同一时间只跑一个扫描)。
        """
        cur = _wallpaper_file()
        if cur is None:
            return jsonify({"status": "error", "msg": "读不到当前壁纸路径"}), 400
        scan_id = uuid.uuid4().hex
        with _WALL_DUPES_LOCK:
            if _WALL_DUPES["status"] == "scanning":
                return jsonify({"status": "ok", "already": True,
                                "task": dict(_WALL_DUPES)})
            _WALL_DUPES.update({"status": "scanning",
                                "stage": "核对壁纸夹与图库索引",
                                "done": 0, "total": 0, "current": "",
                                "error": "", "scan_id": scan_id, "result": None})
            started = dict(_WALL_DUPES)
        wall_dir = candidates_dir(cur)      # 用户指定的壁纸夹优先, 没配才是当前壁纸所在文件夹

        def _task():
            try:
                def _prog(done, total, name):
                    # 候选数出来前是「核对壁纸夹与图库索引」, 之后按文件推进
                    stage = ("扫描壁纸" if int(total or 0) > 0
                             else "核对壁纸夹与图库索引")
                    with _WALL_DUPES_LOCK:
                        _WALL_DUPES.update({"stage": stage,
                                            "done": int(done or 0),
                                            "total": int(total or 0),
                                            "current": name or ""})

                res = find_wall_dupes(wall_dir, _db, progress_cb=_prog)
            except Exception as e:
                with _WALL_DUPES_LOCK:
                    _WALL_DUPES.update({"status": "error", "stage": "",
                                        "error": str(e), "current": ""})
                return
            res["scan_id"] = scan_id
            with _WALL_DUPES_LOCK:
                _WALL_DUPES.update({"status": "done", "stage": "",
                                    "at": time.time(), "current": "",
                                    "scan_id": scan_id, "result": res})

        try:
            threading.Thread(target=_task, daemon=True, name="wall-dupes").start()
        except Exception as e:
            # 线程都没起来 (资源耗尽/被安全软件拦): 不能把状态留在 scanning,
            # 否则下一次 POST 会一直返回 already, 用户永远无法重试。
            msg = f"无法启动扫描线程：{type(e).__name__}: {e}"
            with _WALL_DUPES_LOCK:
                _WALL_DUPES.update({"status": "error", "stage": "",
                                    "error": msg, "current": ""})
            return jsonify({"status": "error", "msg": msg}), 500
        return jsonify({"status": "ok", "task": started})

    @app.route("/api/wallpaper/dupes/recycle", methods=["POST"])
    def api_wallpaper_dupes_recycle():
        # 与设为壁纸共用保护: 回收进入系统操作后, 换图入口不能把目标设成当前壁纸
        with _WALL_OP_LOCK:
            return _wallpaper_dupes_recycle_body()

    def _wallpaper_dupes_recycle_body():
        """把扫描确认过的副本送进 **Windows 电脑回收站** (可还原)。

        扫描只产生候选; 真正回收前逐项复核 (2026-11-29 P0-2):
          ① 扫描目录仍等于当前壁纸夹, 换过目录就整体拒绝;
          ② 只接受**本次扫描结果里的相对文件名**, 解析后仍落在当前壁纸夹内;
          ③ 文件大小和内容 MD5 必须仍与扫描记录一致 (防同名替换);
          ④ 对应的保留原图必须仍存在; 当前桌面壁纸一律拒绝;
          ⑤ 未通过项逐项说明, 只回收通过项 (允许部分成功)。
        """
        data = request.get_json(silent=True) or {}
        names = list(dict.fromkeys(
            str(n) for n in (data.get("names") or []) if str(n or "").strip()))
        if not names:
            return jsonify({"status": "error", "msg": "没有勾选任何一项"}), 400
        # 确认必须绑定具体扫描批次与**本次显示**的候选身份 (2026-11-29 P0-2):
        # 只发文件名时, 另一轮扫描产生的同名新条目会被旧确认误处理。
        scan_id = str(data.get("scan_id") or "").strip()
        if not scan_id:
            return jsonify({"status": "error", "stale": True,
                            "msg": "确认已过期，请重新扫描并核对候选"}), 409
        req_items = {}
        for raw in (data.get("items") or []):
            if isinstance(raw, dict):
                nm = str(raw.get("name") or "").strip()
                if nm:
                    req_items[nm] = raw
        if not req_items:
            return jsonify({"status": "error", "stale": True,
                            "msg": "确认信息缺少候选身份，请重新核对"}), 409
        with _WALL_DUPES_LOCK:
            snap = dict(_WALL_DUPES)
        if snap.get("status") == "scanning":
            return jsonify({"status": "error",
                            "msg": "副本扫描进行中，请结束后再清理"}), 409
        res = snap.get("result")
        if not isinstance(res, dict) or not res.get("items"):
            return jsonify({"status": "error",
                            "msg": "还没有可清理的扫描结果，请先扫描副本"}), 400
        if str(snap.get("scan_id") or res.get("scan_id") or "") != scan_id:
            return jsonify({"status": "error", "stale": True,
                            "msg": "扫描结果已更新，请重新核对候选后再清理"}), 409
        cur = _wallpaper_file()
        if cur is None:
            return jsonify({"status": "error",
                            "msg": "读不到当前桌面壁纸状态，无法确认保护，未回收任何文件"}), 409
        try:
            current = Path(cur).resolve()
        except OSError:
            return jsonify({"status": "error",
                            "msg": "当前桌面壁纸路径无法解析，无法确认保护，未回收任何文件"}), 409
        wall_dir = candidates_dir(cur)
        if wall_dir is None:
            return jsonify({"status": "error", "msg": "读不到壁纸夹，不能清理副本"}), 400
        wall_dir = wall_dir.resolve()
        try:
            scan_dir = Path(str(res.get("dir") or "")).resolve()
        except OSError:
            scan_dir = None
        if not scan_dir or scan_dir != wall_dir:
            return jsonify({"status": "error",
                            "msg": "壁纸夹在扫描后发生变化，请重新扫描副本"}), 409
        img_root = Path(paths.user_data(_config["paths"].get("img_subdir") or "img")).resolve()
        by_name = {}
        for it in res.get("items") or []:
            nm = str(it.get("name") or "")
            if nm:
                by_name[nm] = it
        from core.wallpaper_trace import file_md5 as _file_md5
        targets, refused, refused_names = [], [], []

        def _deny(name: str, reason: str) -> None:
            refused.append(f"{name}：{reason}")
            refused_names.append(name)

        for n in names:
            req = req_items.get(n)
            if req is None:
                _deny(n, "确认信息缺少该候选身份，请重新核对")
                continue
            it = by_name.get(n)
            if it is None:
                _deny(n, "不在本次扫描结果里，请重新扫描")
                continue
            # 用户确认的是界面上那一份候选; 扫描条目的身份变了就不再处理
            try:
                req_size = int(req.get("size"))
            except (TypeError, ValueError):
                req_size = -1
            if (req_size != int(it.get("size") or 0)
                    or str(req.get("md5") or "") != str(it.get("md5") or "")):
                _deny(n, "候选身份与当前扫描不一致，请重新核对")
                continue
            p = Path(n)
            if p.is_absolute() or p.drive or len(p.parts) != 1:
                _deny(n, "只接受壁纸夹里的文件名")
                continue
            try:
                abs_f = (wall_dir / p).resolve()
            except Exception:
                _deny(n, "路径解析失败")
                continue
            if abs_f.parent != wall_dir:
                _deny(n, "不在当前壁纸夹内")
                continue
            if abs_f == img_root or img_root in abs_f.parents:
                _deny(n, "这是图库里的文件，请在图库里删除")
                continue
            if abs_f == current:
                _deny(n, "是当前桌面壁纸，请先切换后再清理")
                continue
            try:
                if not abs_f.is_file():
                    _deny(n, "文件已不在")
                    continue
                size_now = int(abs_f.stat().st_size)
            except OSError:
                _deny(n, "文件已读不到")
                continue
            want_size = int(it.get("size") or 0)
            want_md5 = str(it.get("md5") or "")
            if want_size and size_now != want_size:
                _deny(n, "扫描后文件大小已变化")
                continue
            if not want_md5:
                _deny(n, "扫描记录缺少指纹，无法复核")
                continue
            if _file_md5(abs_f) != want_md5:
                _deny(n, "扫描后文件内容已变化")
                continue
            rel = str(it.get("rel") or "").replace("\\", "/")
            if not rel:
                _deny(n, "扫描记录缺少保留的图库原图")
                continue
            try:
                orig = (img_root / rel).resolve()
            except OSError:
                orig = None
            if orig is None or not orig.is_file():
                _deny(n, "对应的图库原图已不在，未回收")
                continue
            try:
                orig_size = int(orig.stat().st_size)
            except OSError:
                _deny(n, "对应的图库原图已读不到，未回收")
                continue
            if orig_size != want_size or _file_md5(orig) != want_md5:
                _deny(n, "对应的图库原图已变化，未回收")
                continue
            # 候选与保留原图作为同一条记录进入最终保护与实际提交
            targets.append((n, abs_f, it, size_now, orig, orig_size))
        if not targets:
            return jsonify({"status": "error",
                            "msg": "没有一项可以清理：" + "；".join(refused[:5]),
                            "refused": refused, "refused_names": refused_names}), 400
        # 执行临界点再核对一次当前桌面与候选身份: 计算指纹期间可能刚好把某个候选
        # 设成桌面壁纸, 或在验证通过后被同名替换。读不到当前状态时整体不回收。
        try:
            cur2 = _wallpaper_file()
        except Exception:
            cur2 = None
        if cur2 is None:
            return jsonify({"status": "error", "refused": refused,
                            "refused_names": refused_names,
                            "msg": "读不到当前桌面壁纸状态，无法确认保护，未回收任何文件"}), 409
        try:
            current2 = Path(cur2).resolve()
        except OSError:
            return jsonify({"status": "error", "refused": refused,
                            "refused_names": refused_names,
                            "msg": "当前桌面壁纸路径无法解析，无法确认保护，未回收任何文件"}), 409
        final_targets = []
        for n, abs_f, it, size_now, orig, orig_size in targets:
            if abs_f == current2:
                _deny(n, "复核期间成为当前桌面壁纸，已跳过")
                continue
            try:
                if not abs_f.is_file():
                    _deny(n, "复核期间文件已不在，已跳过")
                    continue
                if int(abs_f.stat().st_size) != int(it.get("size") or 0):
                    _deny(n, "复核期间文件大小已变化，已跳过")
                    continue
            except OSError:
                _deny(n, "复核期间文件已读不到，已跳过")
                continue
            if _file_md5(abs_f) != str(it.get("md5") or ""):
                _deny(n, "复核期间文件内容已变化，已跳过")
                continue
            # 保留原图也必须仍是已核验的同一版本, 不能用「还在」代替
            try:
                if not orig.is_file():
                    _deny(n, "复核期间图库原图已不在，已跳过")
                    continue
                if int(orig.stat().st_size) != orig_size:
                    _deny(n, "复核期间图库原图大小已变化，已跳过")
                    continue
            except OSError:
                _deny(n, "复核期间图库原图已读不到，已跳过")
                continue
            if _file_md5(orig) != str(it.get("md5") or ""):
                _deny(n, "复核期间图库原图内容已变化，已跳过")
                continue
            final_targets.append((n, abs_f, it, size_now, orig, orig_size))
        if not final_targets:
            return jsonify({"status": "error", "refused": refused,
                            "refused_names": refused_names,
                            "msg": "没有一项可以清理：" + "；".join(refused[:5])}), 409
        # 完成所有耗时校验后、真正提交回收前再读一次当前壁纸:
        # 最后一轮 MD5 期间可能刚好把某个候选切成桌面壁纸。
        try:
            cur3 = _wallpaper_file()
        except Exception:
            cur3 = None
        if cur3 is None:
            return jsonify({"status": "error", "refused": refused,
                            "refused_names": refused_names,
                            "msg": "读不到当前桌面壁纸状态，无法确认保护，未回收任何文件"}), 409
        try:
            current3 = Path(cur3).resolve()
        except OSError:
            return jsonify({"status": "error", "refused": refused,
                            "refused_names": refused_names,
                            "msg": "当前桌面壁纸路径无法解析，无法确认保护，未回收任何文件"}), 409
        dispatch_targets = []
        for rec in final_targets:
            if rec[1] == current3:
                _deny(rec[0], "最终提交前成为当前桌面壁纸，已跳过")
                continue
            dispatch_targets.append(rec)
        if not dispatch_targets:
            return jsonify({"status": "error", "refused": refused,
                            "refused_names": refused_names,
                            "msg": "没有一项可以清理：" + "；".join(refused[:5])}), 409
        targets = dispatch_targets
        n_ok, bad = _recycle_files([str(r[1]) for r in targets])
        bad_set = set(bad)
        gone = [(r[0], r[2], r[3]) for r in targets if str(r[1]) not in bad_set]
        freed = sum(sz for _n, _it, sz in gone)
        gone_names = {n for n, _it, _sz in gone}
        # 只更新本次实际处理的那一轮扫描; 期间完成了新一轮就让它保持原样
        with _WALL_DUPES_LOCK:
            res_now = _WALL_DUPES.get("result")
            if (res_now is res
                    and str(_WALL_DUPES.get("scan_id") or "") == scan_id
                    and isinstance(res_now, dict) and res_now.get("items")):
                keep = [it for it in res_now["items"] if it.get("name") not in gone_names]
                res_now["bytes"] = sum(int(it.get("size") or 0) for it in keep)
                res_now["count"] = len(keep)
                res_now["items"] = keep
        # 删掉的是「与图库字节一致的副本」→ 图库原图仍在, 作为壁纸库条目补登记
        # (backfilled=1: 只参与壁纸库统计, 不进「最近设置」)。
        try:
            img_root_db = Path(paths.user_data(_config["paths"].get("img_subdir") or "img"))
            with _db() as _db3:
                for _n, it, _sz in gone:
                    aid = str(it.get("artwork_id") or "")
                    rel = str(it.get("rel") or "").replace("\\", "/")
                    if not aid or not rel:
                        continue
                    fp = img_root_db / rel
                    try:
                        if not fp.is_file():
                            continue
                    except OSError:
                        continue
                    _db3.record_wallpaper_usage(aid, it.get("page_num"), str(fp),
                                                "library", backfilled=True)
                    _register_library_entry_for(_db3, aid, it.get("page_num"), fp)
        except Exception:
            pass
        try:
            audit_log.record("delete", "清理壁纸副本",
                             f"把 {n_ok} 个与图库字节一致的壁纸副本送进电脑回收站"
                             f"（可还原）；释放 {freed / 1048576:.1f} MB")
        except Exception:
            pass
        failed_names = [r[0] for r in targets if str(r[1]) in bad_set]
        return jsonify({"status": "ok", "recycled": n_ok, "freed": freed,
                        "refused": refused, "refused_names": refused_names,
                        "failed": bad, "failed_names": failed_names})

    # ---------------- 🖼 壁纸管理: 归属索引 / 扫描 / 回收 (2026-11-16) ----------------
    def _ensure_wall_lib_backfill() -> None:
        """首次打开壁纸库时, 把 wallpaper_usage 里的原图引用补登记成虚拟条目。

        每个进程按 DB 路径只自动跑一次; backfill 方法本身幂等, 可再次手动执行。
        已有条目的库不再同步等待补登记 (旧库首次进入会因此慢数秒), 改为后台补齐;
        空库仍同步执行, 保证第一次打开就能看到历史原图引用。"""
        try:
            img_root = Path(paths.user_data(_config["paths"]["img_subdir"])).resolve()
            wall_dir = candidates_dir()
            with _db() as db:
                key = str(db.db_path)
                with _WALL_LIB_BACKFILL_LOCK:
                    if key in _WALL_LIB_BACKFILL_DONE:
                        return
                has_rows = bool(db.conn.execute(
                    "SELECT 1 FROM wallpaper_library_entries LIMIT 1").fetchone())
                if not has_rows:
                    db.backfill_library_wallpaper_entries(
                        img_root=img_root, wall_dir=wall_dir)
                    with _WALL_LIB_BACKFILL_LOCK:
                        _WALL_LIB_BACKFILL_DONE.add(key)
                    return
            with _WALL_LIB_BACKFILL_LOCK:
                if key in _WALL_LIB_BACKFILL_RUNNING:
                    return
                _WALL_LIB_BACKFILL_RUNNING.add(key)

            def _task():
                try:
                    with _db() as db2:
                        db2.backfill_library_wallpaper_entries(
                            img_root=img_root, wall_dir=wall_dir)
                    with _WALL_LIB_BACKFILL_LOCK:
                        _WALL_LIB_BACKFILL_DONE.add(key)
                except Exception:
                    pass
                finally:
                    with _WALL_LIB_BACKFILL_LOCK:
                        _WALL_LIB_BACKFILL_RUNNING.discard(key)

            _bf = threading.Timer(10.0, _task)
            _bf.daemon = True
            _bf.start()
        except Exception:
            pass

    def _register_library_entry_for(db, artwork_id, page_num, path) -> None:
        """直接使用图库原图时登记/复用虚拟条目; 壁纸夹内文件不登记。"""
        try:
            img_root = Path(paths.user_data(_config["paths"]["img_subdir"])).resolve()
            db.ensure_library_wallpaper_entry(
                artwork_id, page_num, str(path),
                img_root=img_root, wall_dir=candidates_dir())
        except Exception:
            pass

    def _wall_library_items(wall_dir: "Path | None",
                            timing: "dict | None" = None) -> "tuple[list, int, list]":
        """壁纸库里的「图库原图」虚拟条目。

        返回 (可浏览条目, 登记总数, 全部条目)。条目身份来自持久化虚拟表；
        文件缺失或不在图库根内时仍保留记录并标记状态，但不进可浏览列表。
        """
        _t0 = time.perf_counter()
        _ensure_wall_lib_backfill()
        # 安全模式明确关闭时, 列表不做全库内容复核 (逐条 MD5 + 分级映射会阻塞首屏);
        # 真实发图仍由 /api/local-img 等受保护入口核验。开启/未知时保持原完整复核。
        safe_on = _safemode_on()
        try:
            img_root = Path(paths.user_data(_config["paths"]["img_subdir"])).resolve()
        except Exception:
            return [], 0, []
        try:
            with _db() as db:
                entries = db.list_library_wallpaper_entries()
                aids = sorted({str(e.get(k) or "")
                               for e in entries
                               for k in ("source_artwork_id", "owner_artwork_id")
                               if str(e.get(k) or "")})
                meta = _wall_artwork_meta(db.conn, aids) if aids else {}
                groups = {int(r["id"]): str(r["name"] or "")
                          for r in db.conn.execute("SELECT id,name FROM wallpaper_groups")}
        except Exception:
            return [], 0, []
        if timing is not None:
            timing["db_ms"] = round((time.perf_counter() - _t0) * 1000, 1)
            timing["entries"] = len(entries)
        cur_path = None
        try:
            cur = _wallpaper_file()
            if cur is not None:
                cur_path = Path(cur).resolve()
        except Exception:
            cur_path = None
        browsable, all_items = [], []
        # 目录解析缓存: 同一父目录只解析一次, 复用「已验证祖先」判断根边界,
        # 避免 791 条原图逐条 resolve 拖慢首屏。
        _dir_cache: dict[str, "Path | None"] = {}

        def _dir_inside(d: Path):
            key = str(d)
            if key in _dir_cache:
                return _dir_cache[key]
            try:
                rd = d.resolve()
                rd.relative_to(img_root)
            except (OSError, ValueError):
                rd = None
            _dir_cache[key] = rd
            return rd

        def _path_key(p: Path) -> str:
            return os.path.normcase(os.path.abspath(str(p)))

        def _norm_rel(s) -> str:
            return str(s or "").replace("\\", "/").strip("/").lower()

        # 安全模式开启时逐条需要内容 MD5 复核。算 URL 版本令牌时已经拿过
        # stat/变更令牌, 这里顺带复用给 md5_cached, 避免同一文件重复打开句柄。
        md5_by_rel: "dict[str, str]" = {}
        _t_path = time.perf_counter()
        for e in entries:
            eid = f"lib:{int(e['id'])}"
            src_aid = str(e.get("source_artwork_id") or "")
            src_pn = e.get("source_page_num")
            mode = str(e.get("owner_mode") or "inherit")
            # 已解除归属不再回退到来源作品; 继承/人工才使用 owner 或来源
            owner_aid = "" if mode == "cleared" else (
                str(e.get("owner_artwork_id") or "") or src_aid)
            owner_pn = None if not owner_aid else e.get("owner_page_num")
            if owner_pn is None and owner_aid and owner_aid == src_aid:
                owner_pn = src_pn
            raw = str(e.get("source_path") or "")
            rel_hint = str(e.get("source_rel") or "").replace("\\", "/").strip("/")
            raw_p = Path(raw) if raw else None
            fp, st, outside = None, None, False
            raw_inside = False
            if raw_p is not None:
                try:
                    Path(os.path.abspath(str(raw_p))).relative_to(img_root)
                    raw_inside = True
                except ValueError:
                    raw_inside = False
            # source_rel 只用于快速定位当前登记文件: 必须与登记的绝对路径指向同一
            # 文件, 且实际解析结果仍在图库根内。根内恰好同名的新文件不能当成源。
            if raw_p is not None and rel_hint and raw_inside:
                cand = img_root / rel_hint
                if _path_key(cand) == _path_key(raw_p):
                    # 常见情况: source_rel 与登记路径是同一个写法。父目录已验证在根内、
                    # 文件本身不是链接时直接采用, 不做逐条完整 resolve。
                    pdir = _dir_inside(cand.parent)
                    if pdir is not None:
                        try:
                            cst = cand.stat()
                        except OSError:
                            cst = None
                        attrs = getattr(cst, "st_file_attributes", 0) if cst else 0
                        if (cst is not None and _statmod.S_ISREG(cst.st_mode)
                                and not (attrs & getattr(
                                    _statmod, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400))):
                            fp, st = pdir / cand.name, cst
                if fp is None:
                    # 写法不同或涉及链接: 解析后仍须指向同一登记文件且不越界。
                    try:
                        rp = cand.resolve()
                        rp.relative_to(img_root)      # 子目录链接改指根外 → 越界
                        cst = cand.stat()
                        if (_statmod.S_ISREG(cst.st_mode)
                                and raw_p.resolve() == rp):
                            fp, st = rp, cst
                    except (OSError, ValueError):
                        pass
            if fp is None and raw_p is not None:
                try:
                    rp = raw_p.resolve()
                    rst = rp.stat()
                    if _statmod.S_ISREG(rst.st_mode):
                        st = rst
                        try:
                            rp.relative_to(img_root)
                            fp = rp
                        except ValueError:
                            outside = True
                            fp = rp              # 保留缺失/根外记录, 但不进可浏览列表
                except OSError:
                    st = None
            rel = ""
            if fp is not None and not outside:
                try:
                    rel = fp.relative_to(img_root).as_posix()
                except ValueError:
                    rel = ""
                    outside = True
            exists = fp is not None
            # 同一路径只取一次版本令牌: 原图与缩略图 URL 共用, 不再各自 stat + 读变更令牌
            tok = ""
            ver = ""
            if st is not None and fp is not None:
                tok = file_change_token(fp)
                ver = f"{st.st_mtime_ns}-{st.st_size}-{tok}"
            status = "ok" if rel else ("outside" if outside else "missing")
            m = meta.get(src_aid) or {}
            om = meta.get(owner_aid) or {}
            # 只有未进回收站的作品才算有效当前归属; 已解除/无效时不回退来源标签
            owner_ok = bool(owner_aid and om.get("valid"))
            name = str(e.get("wallpaper_name") or "")
            if not name:
                name = fp.name if fp is not None else (Path(raw).name if raw else eid)
            try:
                labels = [str(x) for x in json.loads(e.get("labels_json") or "[]")]
            except Exception:
                labels = []
            gid = e.get("group_id")
            gname = ""
            try:
                if gid is not None:
                    gname = groups.get(int(gid), "")
            except (TypeError, ValueError):
                gname = ""
            item = {
                "kind": "library",
                "entry_id": eid,
                "entry_kind": "library",
                "storage": "library",
                "name": name,
                "rel": rel,
                "path": str(fp) if fp is not None else raw,
                "size": int(st.st_size) if st else 0,
                "mtime": int(st.st_mtime) if st else 0,
                "width": 0,
                "height": 0,
                "format": fp.suffix.lstrip(".").upper() if fp is not None else "",
                "artwork_id": owner_aid,
                "page_num": owner_pn,
                "owner_title": (om.get("title") or "") if owner_ok else "",
                "owner_author_id": (om.get("author_id") or "") if owner_ok else "",
                "owner_author_name": (om.get("author_name") or "") if owner_ok else "",
                "artwork_tags": list(om.get("tags") or []) if owner_ok else [],
                "source_artwork_id": src_aid,
                "source_page_num": src_pn,
                "source_title": m.get("title") or "",
                "source_author_name": m.get("author_name") or "",
                "revision": int(e.get("revision") or 0),
                "source_confirmed": str(e.get("source_key") or "").startswith("page:"),
                "source_status": status,
                "source_exists": bool(exists),
                "owner_mode": str(e.get("owner_mode") or "inherit"),
                "match_kind": "library",
                "match_label": "图库原图",
                "confidence": 0,
                "title": m.get("title") or "",
                "author_name": m.get("author_name") or "",
                "favorite": bool(e.get("favorite")),
                "labels": labels,
                "group_id": gid,
                "group_name": gname,
                "source": "library",
                "usage_source": "library",
                "used_at": str(e.get("last_used_at") or ""),
                "source_url": ("https://www.pixiv.net/artworks/" + src_aid
                               if src_aid.isdigit() else ""),
                "url": "",
                "thumb": "",
                "is_r18": None,
                "current": 1 if (fp is not None and cur_path is not None
                                 and fp == cur_path) else 0,
            }
            all_items.append(item)
            if rel:
                q = quote(rel, safe="")
                # wp=1: 壁纸系统的图库原图入口, 安全模式下同样走受保护发图
                item["url"] = ("/api/local-img?p=" + q + "&_img_v=" + ver
                               + "&wp=1")
                item["thumb"] = ("/api/local-img?p=" + q + "&thumb=1&_img_v="
                                 + ver + "&wp=1")
                browsable.append(item)
                if safe_on:
                    try:
                        md5_by_rel[_norm_rel(rel)] = md5_cached(fp, token=tok, st=st)
                    except Exception:
                        md5_by_rel[_norm_rel(rel)] = ""
        if timing is not None:
            timing["path_ms"] = round((time.perf_counter() - _t_path) * 1000, 1)
            timing["browsable"] = len(browsable)
        # 安全分级: 文件字节命中的所有图库页 + 本路径登记 + 来源作品 + 当前归属。
        # 任一 R18 → 遮挡; 任一条未知/冲突 → 保持未知; 只有全部可靠普通才放行。
        _t_md5 = time.perf_counter()
        if browsable and safe_on:
            try:
                with _db() as db:
                    md5_map = md5_rating_map(db.conn, md5_by_rel.values())
                    rel_map = page_rows_by_rel(db.conn, md5_by_rel.keys())
            except Exception:
                md5_map, rel_map = {}, {}
            for e in browsable:
                key = _norm_rel(e["rel"])
                md5 = md5_by_rel.get(key) or ""
                regs = rel_map.get(key) or []
                usable = [x for x in regs if x.get("reliable")]
                conflict = len(usable) > 1       # 多个页指向同一路径 = 归属冲突
                has_r18 = any(x.get("rating") == 1 for x in usable)
                # 空 MD5 的旧路径登记只是线索: 必须用当前文件字节与可靠记录对上。
                matched = bool(usable) and not conflict and all(
                    x.get("md5") and x["md5"] == md5 for x in usable)
                md5_hits = list(md5_map.get(md5, [])) if md5 else []
                ratings = list(md5_hits)
                if conflict:
                    ratings = [None]          # 归属冲突: 不让任何单条命中放行
                elif has_r18:
                    ratings.append(1)         # 已确认受限来源: 身份未知也遮挡
                elif usable and not matched:
                    # 路径登记对不上时, 只有独立的字节命中能确认身份/普通
                    if not md5_hits:
                        ratings.append(None)
                elif matched:
                    ratings.extend(x["rating"] for x in usable)
                elif regs and not md5_hits:
                    ratings.append(None)      # 只有回收站/已失效登记
                src_aid = str(e.get("source_artwork_id") or "")
                if src_aid:
                    sm = meta.get(src_aid) or {}
                    if matched and sm.get("not_deleted"):
                        ratings.append(None if sm.get("r18") is None
                                      else int(sm["r18"]))
                    elif sm.get("r18") == 1:
                        ratings.append(1)      # 来源明确受限, 不因路径身份未知放行
                    elif not md5_hits:
                        ratings.append(None)  # 来源登记无法用当前文件核实
                owner_aid = str(e.get("artwork_id") or "")
                if owner_aid:
                    om2 = meta.get(owner_aid) or {}
                    if om2.get("r18") == 1:
                        ratings.append(1)
                    elif matched and om2.get("valid") and om2.get("not_deleted"):
                        ratings.append(None if om2.get("r18") is None
                                      else int(om2["r18"]))
                e["is_r18"] = combine_ratings(ratings)
        elif browsable:
            # 安全模式关闭: 不做逐条 MD5/路径复核, 只用已加载的作品元数据给显示级分级。
            # 这只是列表展示与筛选; 实际发图入口在关闭模式下本就不做安全放行判断。
            for e in browsable:
                src_aid = str(e.get("source_artwork_id") or "")
                owner_aid = str(e.get("artwork_id") or "")
                sm = meta.get(src_aid) or {}
                om2 = meta.get(owner_aid) or {}
                ratings = []
                if sm.get("r18") is not None:
                    ratings.append(int(sm["r18"]))
                if om2.get("r18") is not None:
                    ratings.append(int(om2["r18"]))
                e["is_r18"] = combine_ratings(ratings) if ratings else None
        if safe_on and browsable:
            # 本批 MD5 已算完: 同步落盘一次, 不另起后台定时器 (避免测试临时目录清理竞争)
            try:
                flush_md5_cache()
            except Exception:
                pass
        if timing is not None:
            timing["safe_on"] = bool(safe_on)
            timing["md5_ms"] = round((time.perf_counter() - _t_md5) * 1000, 1)
            timing["md5_files"] = len(browsable) if safe_on else 0
            timing["md5_bytes"] = (sum(int(e.get("size") or 0) for e in browsable)
                                   if safe_on else 0)
        return browsable, len(entries), all_items

    @app.route("/api/wallpaper/files")
    def api_wallpaper_files():
        """壁纸夹归属清单 + 图库原图引用 + 统计 + 重复组 (只读)。

        items = 壁纸夹里的实际文件; library_items = 直接引用图库原图的设置记录,
        两者合起来才是「壁纸库」。items 为空 = 还没扫过, 前端提示先点「扫描归属」。
        """
        d = candidates_dir()
        # 本次请求只读一次安全模式: 关闭时跳过列表级内容复核 (发图入口仍各自核验)
        safe_on = _safemode_on()
        _t0 = time.perf_counter()
        timing_on = str(request.args.get("timing") or "").lower() in ("1", "true", "yes")
        timings = {} if timing_on else None
        # 兼容契约 (2026-12-05 尾项):
        #   默认无参数 = 旧行为: library_items 只含可浏览项, library_entries 含全部引用;
        #   compact=1 = 新壁纸页精简响应: 只回一份完整 library_items, 不再重复序列化。
        compact = str(request.args.get("compact") or "").lower() in ("1", "true", "yes")
        want_legacy = str(request.args.get("library_entries") or "").lower() in ("1", "true", "yes")
        zero = {"total": 0, "bytes": 0, "owned": 0, "orphan": 0,
                "dupes": 0, "dupe_files": 0, "scanned_at": "", "library_refs": 0,
                "library_total": 0}
        if d is None:
            lib_items, lib_total, lib_entries = _wall_library_items(
                None, timings.get("library") if timings is not None else None)
            zero["library_refs"] = lib_total
            zero["library_total"] = lib_total
            payload = {"ok": True, "dir": "", "scanned": False,
                       "stats": zero, "items": [],
                       "library_items": lib_entries if compact else lib_items,
                       "identity_pending": 0, "identity_upgrade": False,
                       "library_backfill": _wall_lib_backfill_running(),
                       "groups": []}
            if not compact or want_legacy:
                payload["library_entries"] = lib_entries
            if timings is not None:
                timings["total_ms"] = round((time.perf_counter() - _t0) * 1000, 1)
                payload["timings"] = timings
            return jsonify(payload)
        try:
            rows = _wall_list_files(_db)
        except Exception as e:
            return jsonify({"ok": False, "error": f"{type(e).__name__}: {e}"}), 500
        _t_rows = time.perf_counter()
        cur = _wallpaper_file()
        cur_name = ""
        try:
            if cur is not None and cur.parent.resolve() == d.resolve():
                cur_name = cur.name
        except Exception:
            pass
        # 归属作者、作品标签与来源分级按去重作品分块查询, 不在每张卡片上逐条 N+1
        artwork_meta = {}
        try:
            aids = sorted({str(r.get(k) or "") for r in rows
                           for k in ("artwork_id", "source_artwork_id")
                           if str(r.get(k) or "")})
            if aids:
                with _db() as db:
                    artwork_meta = _wall_artwork_meta(db.conn, aids)
        except Exception:
            artwork_meta = {}
        # 先核文件身份: 索引的 mtime/size 与当前文件不一致 = 同名替换/内容已变,
        # 索引里的来源、归属和 md5 都不能再作为放行依据。
        # 2026-12-06: 这里**不再同步全文哈希**。旧索引缺令牌时标记 identity_pending,
        # 由后台身份升级任务核对并补令牌; 首屏请求永远不会读完整图片。
        file_rows = []
        pending_identity = []
        token_missing = token_stale = 0
        for r in rows:
            name = str(r.get("file_name") or "")
            fp = d / name
            if Path(str(r.get("dir") or "")).resolve() != d.resolve() or not fp.is_file():
                continue
            try:
                st = fp.stat()
            except OSError:
                continue
            cur_token = ""
            ident_ok = False
            old_token = str(r.get("change_token") or "")
            if old_token:
                cur_token = file_change_token(fp)
                ident_ok = (bool(cur_token) and cur_token == old_token
                            and int(r.get("size") or 0) == int(st.st_size)
                            and abs(float(r.get("mtime") or 0) - st.st_mtime) < 1.0)
            # 旧索引缺令牌: 不再为判断身份而读令牌/整文件, 直接交给后台升级
            if not ident_ok:
                if old_token:
                    token_stale += 1
                else:
                    token_missing += 1
                pending_identity.append({
                    "name": name, "size": int(st.st_size),
                    "mtime_ns": int(st.st_mtime_ns), "token": str(cur_token or ""),
                })
            md5 = str(r.get("md5") or "").strip().lower()   # 未核验时只是线索, 不作为放行依据
            file_rows.append((r, name, fp, st, ident_ok, md5, cur_token,
                              f"{st.st_mtime_ns}-{st.st_size}-{cur_token}",
                              not ident_ok))
        _t_identity = time.perf_counter()
        if timings is not None:
            timings["rows_ms"] = round((_t_rows - _t0) * 1000, 1)
            timings["identity_ms"] = round((_t_identity - _t_rows) * 1000, 1)
            timings["token_missing"] = token_missing
            timings["token_stale"] = token_stale
            timings["hashed"] = 0
            timings["hash_bytes"] = 0
        upgrade_started = False
        if pending_identity:
            upgrade_started = _wall_start_identity_upgrade(d, pending_identity)
        with _WALL_FILES_LOCK:
            upgrade_running = (_WALL_FILES.get("status") == "scanning"
                               and _WALL_FILES.get("mode") == "identity")
        md5_map = {}
        try:
            with _db() as db:
                md5_map = md5_rating_map(db.conn, [x[5] for x in file_rows])
        except Exception:
            md5_map = {}
        _t_rating = time.perf_counter()
        if timings is not None:
            timings["rating_db_ms"] = round((_t_rating - _t_identity) * 1000, 1)
        items = []
        for r, name, fp, st, ident_ok, md5, cur_token, ver, needs_verify in file_rows:
            kind = str(r.get("match_kind") or "")
            aid = str(r.get("artwork_id") or "")
            wm = artwork_meta.get(aid) or {}
            owner_ok = bool(aid and wm.get("valid"))
            # 来源(文件字节命中的所有页) + 索引来源作品 + 当前归属, 任一受限都不放行。
            md5_hits = list(md5_map.get(md5, [])) if md5 else []
            ratings = list(md5_hits)
            src_aid = str(r.get("source_artwork_id") or "") if ident_ok else ""
            if src_aid:
                sm = artwork_meta.get(src_aid) or {}
                ratings.append(None if (not sm.get("not_deleted")
                                        or sm.get("r18") is None)
                              else int(sm["r18"]))
            elif ident_ok and kind in ("md5", "name", "visual"):
                ratings.append(None)       # 旧索引没有来源列, 按未知保护
            if owner_ok and wm.get("not_deleted"):
                if ident_ok:
                    if wm.get("r18") == 1:
                        ratings.append(1)
                    elif kind == "manual" and not src_aid and not md5_hits:
                        # 手工归属只说明「当前归属是谁」, 不能证明真实来源普通;
                        # 没有可核实来源/内容身份时保持未知 (安全模式继续遮挡)。
                        ratings.append(None)
                    else:
                        ratings.append(None if wm.get("r18") is None
                                      else int(wm["r18"]))
                elif wm.get("r18") == 1:
                    ratings.append(1)      # 文件已换但归属仍明确受限
                else:
                    ratings.append(None)   # 文件已换, 普通归属不能再作为放行依据
            elif wm.get("r18") == 1:
                ratings.append(1)          # 归属作品已失效但仍明确 R18: 继续遮挡
            safe_rating = combine_ratings(ratings)
            # 身份未核验 (旧索引缺令牌/文件已变): 安全模式一律按未知遮挡, 等后台核验写入令牌
            if needs_verify and safe_on:
                safe_rating = None
            # 要放行普通图时, 必须确认判级时的内容版本仍在: 令牌一致且能拿到
            # 「拒绝写共享」句柄 (没有任何写入者)。安全模式关闭时列表不需要这步;
            # 实际发图入口在关闭模式下也不做安全放行, 不会因此放出未核验字节。
            if safe_rating == 0 and safe_on and not _media_release_ok(fp, cur_token):
                safe_rating = None
            items.append({
                "name": name,
                "entry_id": "file:" + name,
                "entry_kind": "file",
                "storage": "wall",
                "dir": str(d),
                "path": str(fp),
                "mtime_ns": str(int(st.st_mtime_ns)),
                "file_id": _wall_file_id(st),
                "size": int(r.get("size") or 0),
                "md5": md5,
                "width": int(r.get("width") or 0),
                "height": int(r.get("height") or 0),
                "artwork_id": aid,
                "page_num": r.get("page_num"),
                "match_kind": kind,
                "match_label": _WALL_MATCH_LABELS.get(kind, "未归属"),
                "confidence": float(r.get("confidence") or 0),
                "identity_pending": bool(needs_verify),
                "title": r.get("title") or "",
                "author_id": (wm.get("author_id") or "") if owner_ok else "",
                "author_name": r.get("author_name") or "",
                "artwork_tags": list(wm.get("tags") or []) if owner_ok else [],
                "favorite": bool(r.get("favorite")),
                "labels": json.loads(r.get("labels_json") or "[]"),
                "group_id": r.get("group_id"),
                "group_name": r.get("group_name") or "",
                "mtime": r.get("mtime") or 0,
                "format": Path(name).suffix.lstrip('.').upper(),
                "source_url": r.get("source_url") or (
                    "https://www.pixiv.net/artworks/" + str(r.get("artwork_id"))
                    if r.get("source") == "pixiv" and str(r.get("artwork_id") or "").isdigit() else ""),
                "url": "/api/local-img?p=" + quote(name, safe="") + "&root=wall&_img_v=" + ver,
                # 安全模式: 0 才允许真实图; 1=受限, None=未知/冲突 (前端 fail-safe)
                "is_r18": safe_rating,
                "current": 1 if name == cur_name else 0,
                "thumb": "/api/local-img?p=" + quote(name, safe="") + "&root=wall&thumb=1&_img_v=" + ver,
            })
        _t_items = time.perf_counter()
        if timings is not None:
            timings["items_ms"] = round((_t_items - _t_rating) * 1000, 1)
            timings["items"] = len(items)
        groups = _wall_group_dupes(items)
        _t_groups = time.perf_counter()
        if timings is not None:
            timings["groups_ms"] = round((_t_groups - _t_items) * 1000, 1)
        stats = {
            "total": len(items),
            "bytes": sum(i["size"] for i in items),
            "owned": sum(1 for i in items if i["artwork_id"]),
            "orphan": sum(1 for i in items if not i["artwork_id"]),
            "dupes": len(groups),
            "dupe_files": sum(len(g["files"]) for g in groups),
            "scanned_at": max((str(r.get("scanned_at") or "") for r in rows), default=""),
        }
        # 壁纸库 ≠ 壁纸夹：直接引用图库原图的设置记录不复制文件，但也要能在壁纸库里浏览/搜索。
        # compact=1: 只序列化一份完整列表 (含缺失/根外条目), 壁纸页的展示/筛选/选择都基于它;
        # 默认: 保持旧契约 (library_items=可浏览, library_entries=全部)。
        lib_browsable, library_refs, library_entries = _wall_library_items(
            d, timings.setdefault("library", {}) if timings is not None else None)
        if timings is not None:
            timings["library_ms"] = round((time.perf_counter() - _t_groups) * 1000, 1)
        stats["library_refs"] = library_refs
        stats["library_total"] = len(items) + library_refs
        payload = {"ok": True, "dir": str(d), "scanned": bool(items),
                   "stats": stats, "items": items,
                   "library_items": library_entries if compact else lib_browsable,
                   "identity_pending": token_missing + token_stale,
                   "identity_upgrade": bool(upgrade_running),
                   "library_backfill": _wall_lib_backfill_running(),
                   "groups": groups}
        if not compact or want_legacy:
            payload["library_entries"] = library_entries
        if timings is not None:
            timings["total_ms"] = round((time.perf_counter() - _t0) * 1000, 1)
            payload["timings"] = timings
            payload["timings"]["json_bytes"] = len(json.dumps(
                payload, ensure_ascii=False, separators=(",", ":")))
        return jsonify(payload)

    @app.route("/api/wallpaper/files/scan", methods=["POST"])
    @wall_admin_exclusive
    def api_wallpaper_files_scan():
        """扫壁纸夹建立归属索引 (后台线程, 立刻返回; 进度看 scan/status)。

        body ``{deep: false}`` 只跑快扫 (文件名/MD5), 跳过 ORB 慢扫。
        """
        body = request.get_json(silent=True) or {}
        deep = body.get("deep", True) is not False
        d = candidates_dir()
        if d is None:
            return jsonify({"ok": False,
                            "error": "还没指定壁纸文件夹（去设置页选一个）"}), 400
        with _WALL_FILES_LOCK:
            if _WALL_FILES["status"] == "scanning":
                return jsonify({"ok": True, "already": True})
            _WALL_FILES.update({"status": "scanning", "stage": "fast", "mode": "scan",
                                "done": 0, "total": 0, "current": "", "error": "",
                                "result": None})
        img_root = Path(paths.user_data(
            _config["paths"].get("img_subdir") or "img")).resolve()

        def _task():
            try:
                def _prog(stage, done, total, name):
                    with _WALL_FILES_LOCK:
                        _WALL_FILES.update({"stage": stage, "done": done,
                                            "total": total, "current": name})
                res = _wall_scan_dir(_db, d, img_root=img_root,
                                     orb_fn=_wall_orb_candidates,
                                     progress_cb=_prog, deep=deep)
            except Exception as e:
                with _WALL_FILES_LOCK:
                    _WALL_FILES.update({"status": "error", "mode": "",
                                        "error": f"{type(e).__name__}: {e}",
                                        "current": ""})
                return
            with _WALL_FILES_LOCK:
                _WALL_FILES.update({"status": "done", "mode": "", "at": time.time(),
                                    "current": "", "result": res})

        threading.Thread(target=_task, daemon=True, name="wall-files-scan").start()
        return jsonify({"ok": True, "deep": deep})

    @app.route("/api/wallpaper/files/scan/status")
    def api_wallpaper_files_scan_status():
        """归属扫描进度 (只读)。status: idle / scanning / done / error。"""
        with _WALL_FILES_LOCK:
            payload = dict(_WALL_FILES)
        payload["library_backfill"] = _wall_lib_backfill_running()
        return jsonify(payload)

    @app.route("/api/wallpaper/files/recycle", methods=["POST"])
    @wall_admin_exclusive
    def api_wallpaper_files_recycle():
        # 与换图共用保护: 确认后到实际回收完成前, 目标不能被设为当前壁纸
        with _WALL_OP_LOCK:
            return _wallpaper_files_recycle_body()

    def _wallpaper_files_recycle_body():
        """把勾选的壁纸文件送进 **Windows 回收站** (可还原), 并清掉索引记录。

        只动壁纸夹里勾中的那几个文件; 图库与图库数据库一律不碰。
        确认清单、实际提交与回执使用同一批稳定目标 (目录/路径/大小/时间/对象/内容)。
        """
        data = request.get_json(silent=True) or {}
        if not isinstance(data, dict):
            return jsonify({"status": "error", "msg": "请求必须为 JSON 对象"}), 400
        if _wall_scan_active():
            return jsonify({"status": "error", "msg": "归属扫描进行中，请结束后再删除"}), 409
        wall_dir, targets, invalid = _wall_stable_targets(data)
        if invalid:
            return jsonify({"status": "error", "invalid": invalid,
                            "msg": "目标已变化，请刷新列表后重试：" + "；".join(invalid[:5])}), 409
        if not targets:
            return jsonify({"status": "error", "msg": "没有勾选任何一项"}), 400
        current = _wallpaper_file()
        if current and any(p.resolve() == Path(current).resolve() for _, p in targets):
            return jsonify({"status": "error", "msg": "包含当前桌面壁纸，请先切换桌面壁纸再删除"}), 400
        pre = {}
        for n, p in targets:
            try:
                pre[n] = p.stat().st_size
            except OSError:
                pre[n] = 0
        n_ok, bad = _recycle_files([str(p) for _n, p in targets])
        bad_set = set(bad)
        gone = [n for n, p in targets if str(p) not in bad_set]
        try:
            with _db() as db:
                with db.conn:
                    db.conn.executemany(
                        "DELETE FROM wallpaper_files WHERE file_name=?",
                        [(n,) for n in gone])
        except Exception:
            pass
        try:
            audit_log.record("delete", "删除壁纸文件",
                             f"把 {n_ok} 个壁纸文件送进电脑回收站（可还原）；"
                             f"释放 {sum(pre.get(n, 0) for n in gone) / 1048576:.1f} MB")
        except Exception:
            pass
        _notify_widget()
        return jsonify({"status": "ok", "recycled": n_ok,
                        "freed": sum(pre.get(n, 0) for n in gone),
                        "dir": str(wall_dir or ""),
                        "targets": gone,
                        "refused": [], "failed": bad})

    # ---------------- 🖼 壁纸库 (从图库生成, 2026-09-27) ----------------
    @app.route("/api/wallpaper/lib")
    def api_wallpaper_lib():
        """上一次「从图库生成壁纸」的状态与结果 (只读)。

        status: ``idle`` 还没跑过 / ``running`` 正在跑 / ``done`` / ``error``。
        跑的过程中 ``done/total/current`` 就是进度。
        """
        with _WALL_LIB_LOCK:
            return jsonify(dict(_WALL_LIB))

    @app.route("/api/wallpaper/lib/scan", methods=["POST"])
    def api_wallpaper_lib_scan():
        """扫图库 → 把够格当桌面的页复制进壁纸夹并登记 (后台跑, 立刻返回)。

        规则与「为什么是手动按钮」见 ``core/wallpaper_lib.py``。上千行判定 + 几百 MB 的复制
        放在请求里等不起, 进度与结果看 ``GET /api/wallpaper/lib``。

        **没配壁纸夹时先在这里挡住**: 生成的目标夹必须由用户明确指定 (设置页那颗「选择文件夹」),
        不能回退成「当前壁纸所在文件夹」—— 那等于把几百张图倒进用户的系统壁纸夹, 猜错了收不回来。
        """
        from core.wallpaper_trace import wallpaper_dir
        d = wallpaper_dir()
        if d is None:
            return jsonify({"ok": False,
                            "error": "还没指定壁纸夹（设置 → 桌面与壁纸 → 壁纸夹）"}), 400
        with _WALL_LIB_LOCK:
            if _WALL_LIB["status"] == "running":
                return jsonify({"ok": True, "already": True, "dir": str(d),
                                "task": dict(_WALL_LIB)})
            _WALL_LIB.update({"status": "running", "stage": "读取图库候选",
                              "done": 0, "total": 0, "current": "",
                              "error": "", "result": None})
            started = dict(_WALL_LIB)
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"])).resolve()

        def _task():
            from core.wallpaper_lib import generate
            try:
                def _prog(done, total, name):
                    # 总数出现前是「读取图库候选」; 检查完最后一张到登记完成之间是
                    # 「登记壁纸」—— 界面据此在 100% 后继续说明还在登记
                    if int(total or 0) <= 0:
                        stage = "读取图库候选"
                    elif int(done or 0) >= int(total):
                        stage = "登记壁纸"
                    else:
                        stage = "检查图片"
                    with _WALL_LIB_LOCK:
                        _WALL_LIB.update({"stage": stage,
                                          "done": int(done or 0),
                                          "total": int(total or 0),
                                          "current": name or ""})

                db = _db()
                try:
                    res = generate(db, wall_dir=d, img_root=img_root, progress_cb=_prog)
                finally:
                    db.close()
            except Exception as e:
                with _WALL_LIB_LOCK:
                    _WALL_LIB.update({"status": "error", "stage": "", "current": "",
                                      "error": f"{type(e).__name__}: {e}"})
                return
            with _WALL_LIB_LOCK:
                _WALL_LIB.update({"status": "done", "stage": "", "at": time.time(),
                                  "current": "", "result": res})
            try:
                audit_log.record("add", "生成壁纸",
                                 f"从图库生成 {res['added']} 张壁纸到 {res['wall_dir']}"
                                 f"（过门槛 {res['passed']} 张，已有 {res['skipped_exist']} 张）")
            except Exception:
                pass

        threading.Thread(target=_task, daemon=True, name="wall-lib").start()
        return jsonify({"ok": True, "dir": str(d), "task": started})

    @app.route("/api/library/open-folder", methods=["POST"])
    def api_library_open_folder():
        """在资源管理器中打开图片所在文件夹并定位文件 (文件管理器式管理)。"""
        data = request.get_json(silent=True) or {}
        p = str(data.get("path") or "")
        if not p:
            return jsonify({"status": "error", "msg": "缺少 path"}), 400
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"])).resolve()
        f = Path(p)
        # 相对路径 (整理预览 from 等) → 按图库根解析; 含 .. 的会被 parents 校验拦下
        if not f.is_absolute():
            f = (img_root / f).resolve()
        # 安全校验: 只允许打开图库根目录内的文件
        if f != img_root and img_root not in f.parents:
            return jsonify({"status": "error", "msg": "路径不在图库目录内"}), 403
        if f.is_dir():
            target = f
        elif f.is_file():
            target = f
        else:
            # 文件已不存在(被手动删了): 退化为打开图库根目录
            target = img_root
        try:
            if target.is_file():
                # GUI 程序不能带 SW_HIDE, 否则资源管理器窗口会被一起藏起来
                # (接口返回成功但什么都没弹出)。逗号在引号外才是 /select 的正确语法。
                proc.popen(f'explorer /select,"{target}"', hide=False)
            else:
                os.startfile(str(target))
            return jsonify({"status": "ok"})
        except Exception as e:
            return jsonify({"status": "error", "msg": str(e)}), 500

    @app.route("/api/library/page-conversion")
    def api_library_page_conversion():
        """只读: 某页的入库格式与转换来源 (4B-1 验收/页详情用)。

        返回 current_format / file_size_bytes / source_format / source_file_size /
        source_md5 / converted_at / convert_note; 没有转换记录时 converted_at 为空。"""
        aid = str(request.args.get("artwork_id") or "").strip()
        if not aid:
            return jsonify({"status": "error", "error": "缺少作品 ID"}), 400
        try:
            page = int(request.args.get("page_num") or 0)
        except Exception:
            page = 0
        with _db() as db:
            rec = db.get_page_conversion(aid, page)
        if not rec:
            return jsonify({"status": "error", "error": "页不存在"}), 404
        rec["status"] = "ok"
        rec["converted"] = bool(rec.get("converted_at"))
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
        rel = str(rec.get("local_path") or "").replace("\\", "/")
        src = img_root / rel if rel else None
        if src is not None and src.is_file():
            rec.update(_image_actual_info(src))
        else:
            rec.update({"actual_format": None, "frames": 0, "animated": False,
                        "static_png": False, "readable": False,
                        "image_error": "当前文件不存在"})
        return jsonify(rec)

    @app.route("/api/library/convert-to-jpg/preview", methods=["POST"])
    def api_library_convert_to_jpg_preview():
        """按所选质量把当前 PNG 重新编码为 JPG, 只返回大小预览 (不落正式文件)。"""
        data = request.get_json(silent=True) or {}
        aid = str(data.get("artwork_id") or "").strip()
        if not aid:
            return jsonify({"status": "error", "error": "缺少作品 ID"}), 400
        try:
            page = int(data.get("page_num") or 0)
            quality = max(1, min(100, int(data.get("quality") or 85)))
        except Exception:
            return jsonify({"status": "error", "error": "参数无效"}), 400
        rec, src, target_rel, _target, err = _jpg_convert_targets(aid, page)
        if err:
            extra = err[2] if len(err) > 2 else {}
            return jsonify({
                "status": "error", "error": err[0], "stage": "precheck",
                "already_jpg": "已经是 JPG" in err[0],
                "target_conflict": "目标 JPG 已存在" in err[0],
                "pending_recycle": (rec or {}).get("pending_recycle"),
                **extra,
            }), err[1]
        try:
            ident1 = _jpg_source_identity(src)
        except Exception as e:
            return jsonify({"status": "error",
                            "error": f"读取当前文件失败：{str(e).splitlines()[0]}",
                            "stage": "precheck"}), 500
        tmpdir = _new_ingest_tmpdir()
        try:
            out = tmpdir / f"{src.stem}.jpg"
            info = _encode_jpg(src, quality, out)
            cur_size = ident1["source_size"]
            new_size = out.stat().st_size
            ident2 = _jpg_source_identity(src)
            if ident1 != ident2:
                return jsonify({
                    "status": "error",
                    "error": "源文件在预览过程中发生变化，请重新预览",
                    "stage": "source_changed", "source_changed": True,
                }), 409
        except Exception as e:
            return jsonify({"status": "error",
                            "error": f"预览失败：{str(e).splitlines()[0]}",
                            "stage": "preview_failed"}), 500
        finally:
            _cleanup_ingest_tmpdir(tmpdir)
        token = _jpg_preview_issue(rec, src, target_rel, quality, info, ident2)
        saved = cur_size - new_size
        return jsonify({
            "status": "ok", "quality": quality,
            "preview_id": token,
            "source_md5": ident2["source_md5"],
            "source_size": ident2["source_size"],
            "source_mtime_ns": ident2["source_mtime_ns"],
            "registered_md5": rec.get("md5"),
            "registered_size": rec.get("file_size_bytes"),
            "current_size": cur_size, "jpg_size": new_size,
            "saved_bytes": saved,
            "saved_pct": round(saved * 100.0 / cur_size, 1) if cur_size else 0,
            "width": info["width"], "height": info["height"],
            "has_alpha": info["has_alpha"], "background": info["background"],
            "actual_format": info.get("actual_format"),
            "frames": info.get("frames"),
            "static_png": True,
            "target_rel": target_rel,
            "disk_note": "图库切换后只保留一份 JPG；旧 PNG 会送进系统回收站，"
                         "磁盘空间要等回收站清空后才真正释放。",
            "pending_recycle": rec.get("pending_recycle"),
        })

    @app.route("/api/library/convert-to-jpg", methods=["POST"])
    def api_library_convert_to_jpg():
        """用户确认后把当前 PNG 换成 JPG: 校验新 JPG → 单事务登记 → 回收旧 PNG。"""
        import uuid
        from datetime import datetime
        from utils.hashutil import md5_of
        data = request.get_json(silent=True) or {}
        if not data.get("confirm"):
            return jsonify({"status": "error", "error": "需要用户确认后再切换",
                            "stage": "unconfirmed"}), 400
        aid = str(data.get("artwork_id") or "").strip()
        if not aid:
            return jsonify({"status": "error", "error": "缺少作品 ID"}), 400
        try:
            page = int(data.get("page_num") or 0)
            quality = max(1, min(100, int(data.get("quality") or 85)))
        except Exception:
            return jsonify({"status": "error", "error": "参数无效"}), 400
        rec, src, target_rel, target, err = _jpg_convert_targets(aid, page)
        if err:
            extra = err[2] if len(err) > 2 else {}
            return jsonify({
                "status": "error", "error": err[0], "stage": "precheck",
                "already_jpg": "已经是 JPG" in err[0],
                "target_conflict": "目标 JPG 已存在" in err[0],
                "pending_recycle": (rec or {}).get("pending_recycle"),
                **extra,
            }), err[1]
        # 确认必须以服务端签发、绑定当前页面/质量/源文件身份的预览为准
        token = _jpg_preview_take(str(data.get("preview_id") or ""))
        if not token:
            return jsonify({"status": "error", "stage": "stale_preview",
                            "stale_preview": True,
                            "error": "预览已失效，请重新预览后再确认"}), 409
        old_rel = str(rec.get("local_path") or "").replace("\\", "/")
        old_choice = str(rec.get("format_choice") or "").lower()
        if (token.get("aid") != aid or int(token.get("page") or 0) != page
                or int(token.get("quality") or 0) != quality):
            return jsonify({"status": "error", "stage": "stale_preview",
                            "stale_preview": True,
                            "error": "预览已失效，请重新预览后再确认"}), 409
        if (token.get("rel") != old_rel
                or token.get("target_rel") != target_rel
                or str(token.get("registered_md5") or "") != str(rec.get("md5") or "")
                or str(token.get("registered_size") or "") != str(rec.get("file_size_bytes") or "")
                or str(token.get("format_choice") or "") != old_choice):
            return jsonify({"status": "error", "stage": "registration_changed",
                            "registration_changed": True,
                            "error": "页记录在预览后发生变化，请重新预览"}), 409
        try:
            ident = _jpg_source_identity(src)
        except Exception as e:
            return jsonify({"status": "error",
                            "error": f"读取当前文件失败：{str(e).splitlines()[0]}",
                            "stage": "precheck"}), 500
        if (ident["source_md5"] != token.get("source_md5")
                or ident["source_size"] != token.get("source_size")
                or ident["source_mtime_ns"] != token.get("source_mtime_ns")):
            return jsonify({"status": "error", "stage": "source_changed",
                            "source_changed": True,
                            "error": "源文件在预览后发生变化，请重新预览"}), 409
        old_size = int(ident["source_size"])
        old_md5 = str(ident["source_md5"])
        candidate = target.parent / f".vixiq-jpg-{uuid.uuid4().hex}.tmp"
        try:
            info = _encode_jpg(src, quality, candidate)
            new_md5 = md5_of(str(candidate))
            new_size = candidate.stat().st_size
            ident_after = _jpg_source_identity(src)
            if ident_after != ident:
                raise RuntimeError("源文件在编码过程中发生变化")
        except Exception as e:
            try:
                candidate.unlink(missing_ok=True)
            except Exception:
                pass
            actual = _image_actual_info(src)
            if not actual.get("static_png"):
                return jsonify({
                    "status": "error",
                    "error": f"仅支持静态单帧 PNG：{str(e).splitlines()[0]}",
                    "stage": "precheck", "unsupported_format": True,
                    "actual_format": actual.get("actual_format"),
                    "frames": actual.get("frames"),
                }), 409
            stage = ("source_changed" if "发生变化" in str(e)
                     else "encode_failed")
            return jsonify({"status": "error",
                            "error": f"JPG 编码/校验失败：{str(e).splitlines()[0]}",
                            "stage": stage,
                            "source_changed": stage == "source_changed"}), 500
        # 发布本身必须拒绝覆盖: 目标可能在预检后才出现 (含另一同页确认请求)
        if target.exists():
            try:
                candidate.unlink(missing_ok=True)
            except Exception:
                pass
            return jsonify({"status": "error", "stage": "target_conflict",
                            "target_conflict": True,
                            "error": "目标 JPG 已存在，本次未覆盖，请重新预览"}), 409
        try:
            os.rename(str(candidate), str(target))   # Windows 目标存在会抛 FileExistsError
        except FileExistsError:
            try:
                candidate.unlink(missing_ok=True)
            except Exception:
                pass
            return jsonify({"status": "error", "stage": "target_conflict",
                            "target_conflict": True,
                            "error": "目标 JPG 已存在，本次未覆盖，请重新预览"}), 409
        except Exception as e:
            try:
                candidate.unlink(missing_ok=True)
            except Exception:
                pass
            return jsonify({"status": "error",
                            "error": f"发布 JPG 失败：{str(e).splitlines()[0]}",
                            "stage": "replace_failed"}), 500
        conv = {
            "source_format": "png", "source_file_size": old_size,
            "source_md5": old_md5,
            "converted_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            "current_format": "jpg", "note": None,
        }
        try:
            with _db() as db:
                db.store_page_result(
                    aid, page, target_rel, new_md5, new_size,
                    conversion=conv, replace_conversion=True,
                    format_choice="jpg",
                    pending_recycle=old_rel,
                    pending_recycle_md5=old_md5,
                    pending_recycle_size=old_size)
        except Exception as e:
            # 只回退仍能确认由本次任务写入的目标; 被其他请求替换时保留现场
            removed = _remove_if_identity(target, new_md5, new_size)
            kept = bool(target.is_file() and not removed)
            msg = f"登记失败，当前 PNG 未动：{str(e).splitlines()[0]}"
            if kept:
                msg += "；本次 JPG 未能确认身份，已保留在磁盘"
            return jsonify({"status": "error", "error": msg,
                            "stage": "register_failed",
                            "target_kept": kept}), 500
        # 首次回收也要核对内容身份: 登记后到回收前源路径可能已被另一张 PNG 覆盖
        try:
            now_md5 = md5_of(str(src))
            now_size = src.stat().st_size
        except Exception:
            now_md5, now_size = None, None
        if now_md5 != old_md5 or now_size != old_size:
            recycled, recycle_bad = 0, [f"{old_rel} 已被替换，未回收"]
        else:
            try:
                recycled, recycle_bad = _recycle_files([str(src)])
            except Exception as e:
                recycled, recycle_bad = 0, [str(e)]
        if recycle_bad:
            audit_log.record("edit", "转为 JPG",
                             f"#{aid} p{page} 已换为 JPG（{old_size} → {new_size} 字节），"
                             f"旧 PNG 回收失败：{len(recycle_bad)} 个", 1, ids=[aid])
            return jsonify({
                "status": "ok", "new_rel": target_rel, "old_rel": old_rel,
                "current_size": old_size, "new_size": new_size,
                "saved_bytes": old_size - new_size, "quality": quality,
                "recycled": recycled, "recycle_failed": recycle_bad,
                "retry_recycle": True, "pending_recycle": old_rel,
                "pending_recycle_md5": old_md5,
                "disk_note": "新 JPG 已生效；旧 PNG 仍在磁盘，可在页详情重试回收。",
            })
        try:
            with _db() as db:
                db.set_pending_recycle(aid, page, None)
        except Exception:
            pass
        audit_log.record("edit", "转为 JPG",
                         f"#{aid} p{page} 已换为 JPG（{old_size} → {new_size} 字节），"
                         f"旧 PNG 已送回收站", 1, ids=[aid])
        return jsonify({
            "status": "ok", "new_rel": target_rel, "old_rel": old_rel,
            "current_size": old_size, "new_size": new_size,
            "saved_bytes": old_size - new_size, "quality": quality,
            "recycled": recycled, "recycle_failed": [],
            "retry_recycle": False,
            "disk_note": "图库已只保留一份 JPG；旧 PNG 在系统回收站，"
                         "清空回收站后磁盘空间才真正释放。",
        })

    @app.route("/api/library/convert-to-jpg/retry-recycle", methods=["POST"])
    def api_library_convert_to_jpg_retry_recycle():
        """重试把转 JPG 后遗留的旧 PNG 送进系统回收站。"""
        data = request.get_json(silent=True) or {}
        aid = str(data.get("artwork_id") or "").strip()
        try:
            page = int(data.get("page_num") or 0)
        except Exception:
            page = 0
        if not aid:
            return jsonify({"status": "error", "error": "缺少作品 ID"}), 400
        from utils.hashutil import md5_of
        with _db() as db:
            rec = db.get_page_conversion(aid, page)
        if not rec:
            return jsonify({"status": "error", "error": "页不存在"}), 404
        pending = str(rec.get("pending_recycle") or "").replace("\\", "/")
        if not pending:
            return jsonify({"status": "ok", "retried": 0, "pending": False})
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
        cur_rel = str(rec.get("local_path") or "").replace("\\", "/")

        def _clear_pending():
            """只清仍属于这条记录的待处理状态, 不误清后来任务。"""
            try:
                with _db() as db2:
                    db2.clear_pending_recycle_if(
                        aid, page, pending,
                        str(rec.get("pending_recycle_md5") or ""),
                        expected_local=cur_rel)
            except Exception:
                pass

        # 同页当前文件任何情况下都不能进入回收重试
        if pending == cur_rel:
            _clear_pending()
            return jsonify({"status": "error", "stage": "current_is_pending",
                            "error": "旧 PNG 路径与当前文件相同，已取消回收",
                            "pending": False}), 409
        # 只处理仍是「用户已选择 JPG」的页; 当前 JPG 必须仍在
        fmt_choice = str(rec.get("format_choice") or "").lower()
        if fmt_choice != "jpg":
            # 「入库自动转 PNG」遗留的原件清理: 当前必须是仍匹配登记的 PNG
            from core.image_format import actual_format_info
            cur = img_root / cur_rel
            if not cur.is_file():
                return jsonify({"status": "error", "stage": "current_missing",
                                "error": "当前 PNG 缺失，先恢复后再回收原件",
                                "pending": True}), 409
            if str(actual_format_info(cur).get("actual_format") or "").lower() != "png":
                return jsonify({"status": "error", "stage": "page_state_changed",
                                "error": "当前文件已不是 PNG，未回收原件",
                                "pending": True}), 409
            exp_cur = str(rec.get("md5") or "")
            if exp_cur and md5_of(str(cur)) != exp_cur:
                return jsonify({"status": "error", "stage": "current_changed",
                                "error": "当前 PNG 已被替换，未回收原件",
                                "pending": True}), 409
            src = img_root / pending
            if not src.is_file():
                _clear_pending()
                return jsonify({"status": "ok", "retried": 0, "pending": False})
            expected_md5 = str(rec.get("pending_recycle_md5") or "")
            expected_size = rec.get("pending_recycle_size")
            if not expected_md5:
                _clear_pending()
                return jsonify({"status": "error", "stage": "pending_unknown",
                                "error": "缺少原件指纹，已取消自动回收",
                                "pending": False}), 409
            # 页归属与待处理状态绑定: 取件前、回收前、回收后都按最新读数复核
            def _owned_now() -> "tuple[bool, str]":
                try:
                    with _db() as db2:
                        now = db2.get_page_conversion(aid, page)
                except Exception as e:
                    return False, f"页归属复核失败：{str(e).splitlines()[0]}"
                if (not now
                        or str(now.get("local_path") or "").replace("\\", "/") != cur_rel
                        or str(now.get("pending_recycle") or "").replace("\\", "/") != pending
                        or str(now.get("pending_recycle_md5") or "") != expected_md5):
                    return False, "页归属已变化，未回收原件"
                return True, ""

            ok, why = _owned_now()
            if not ok:
                return jsonify({"status": "error", "stage": "page_state_changed",
                                "error": why, "pending": True}), 409
            ok, note, changed = _recycle_verified_file(
                src, expected_md5, expected_size, owned=_owned_now)
            if not ok:
                stage = "page_state_changed" if "页归属" in note else "recycle_failed"
                return jsonify({"status": "error", "stage": stage,
                                "error": note,
                                "pending": True}), (409 if stage == "page_state_changed"
                                                    else 500)
            try:
                with _db() as db2:
                    cleared = db2.clear_pending_recycle_if(
                        aid, page, pending, expected_md5,
                        expected_local=cur_rel)
            except Exception:
                cleared = 0
            if not cleared:
                return jsonify({"status": "error", "stage": "page_state_changed",
                                "error": "待处理状态已被其他任务更新，未清除",
                                "pending": True}), 409
            audit_log.record("edit", "重试回收入库原件",
                             f"#{aid} p{page} 原件已送回收站", 1, ids=[aid])
            return jsonify({"status": "ok", "retried": 1,
                            "pending": False, "changed": changed,
                            "note": note or None})
        cur_fmt = str(rec.get("current_format")
                      or Path(cur_rel).suffix.lstrip(".")).lower()
        if cur_fmt not in ("jpg", "jpeg") \
                or Path(cur_rel).suffix.lower() not in (".jpg", ".jpeg"):
            return jsonify({"status": "error", "stage": "page_state_changed",
                            "error": "页已不是 JPG 选择，未回收旧 PNG",
                            "pending": True}), 409
        cur = img_root / cur_rel
        if not cur.is_file():
            return jsonify({"status": "error", "stage": "current_missing",
                            "error": "当前 JPG 缺失，先恢复或重新同步后再回收旧 PNG",
                            "pending": True}), 409
        src = img_root / pending
        if not src.is_file():
            _clear_pending()
            return jsonify({"status": "ok", "retried": 0, "pending": False})
        expected_md5 = str(rec.get("pending_recycle_md5")
                           or rec.get("source_md5") or "")
        expected_size = rec.get("pending_recycle_size")
        if expected_size is None:
            expected_size = rec.get("source_file_size")
        if not expected_md5:
            _clear_pending()
            return jsonify({"status": "error", "stage": "pending_unknown",
                            "error": "缺少旧 PNG 指纹，已取消自动回收",
                            "pending": False}), 409
        actual_size = src.stat().st_size
        if md5_of(str(src)) != expected_md5 \
                or (expected_size is not None and actual_size != int(expected_size)):
            # 原路径被另一张 PNG 覆盖: 保留新文件并报告, 本次绝不回收
            _clear_pending()
            return jsonify({"status": "error", "stage": "content_changed",
                            "content_changed": True, "path": pending,
                            "error": "旧 PNG 已被替换，本次未回收，文件已保留",
                            "pending": False}), 409
        try:
            recycled, recycle_bad = _recycle_files([str(src)])
        except Exception as e:
            recycled, recycle_bad = 0, [str(e)]
        if recycle_bad:
            return jsonify({"status": "error", "stage": "recycle_failed",
                            "error": "旧 PNG 回收失败",
                            "recycle_failed": recycle_bad,
                            "pending": True}), 500
        _clear_pending()
        audit_log.record("edit", "重试回收旧 PNG",
                         f"#{aid} p{page} 旧 PNG 已送回收站", 1, ids=[aid])
        return jsonify({"status": "ok", "retried": recycled, "pending": False})

    def _normalize_preview_run(progress=None) -> dict:
        """4B-3: 预览手动放入的静态 JPG/WEBP/BMP/TIF 转为 PNG 的计划。

        只读: 转换结果写在应用临时目录, 用后即删; 不碰图库文件。
        同页已有 PNG 或目标 PNG 已存在时只报告冲突, 不签发确认令牌。
        同步接口与后台任务共用; progress 只报告真实张数, 不按计时估算。"""
        from core.image_format import actual_format_info, normalize_to_png
        rep = _cached_reconcile(force=True)
        if not getattr(rep, "root_available", True):
            return {
                "status": "error",
                "error": "图库不可用：磁盘未连接或图库目录无法访问",
                "root_available": False, "items": [],
            }
        try:
            img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
        except Exception as e:
            return {
                "status": "error",
                "error": f"图库不可用：{str(e).splitlines()[0]}",
                "root_available": False, "items": [],
            }
        items: "list[dict]" = []
        cands = list(getattr(rep, "normalize_pending", []) or [])
        if progress:
            progress({"stage": "生成预览", "done": 0, "total": len(cands)})
        tmpdir = _new_ingest_tmpdir()
        try:
            for idx, raw in enumerate(cands):
                if progress:
                    progress({"stage": "生成预览", "done": idx,
                              "total": len(cands)})
                item = dict(raw)
                item["status"] = "pending"
                item["preview_id"] = None
                item["png_size"] = None
                item["saved_bytes"] = None
                item["saved_pct"] = None
                item["error"] = item.get("error") or ""
                src = img_root / str(item.get("path") or "")
                if not src.is_file():
                    item["status"] = "error"
                    item["error"] = "文件已不存在，请重新同步"
                    items.append(item)
                    continue
                item["size"] = src.stat().st_size
                # 以当前页记录为准复核冲突/选择
                with _db() as db:
                    pref = db.find_page_by_local_path(item["path"])
                    page = None
                    if pref:
                        page = db.get_page_conversion(pref["artwork_id"], pref["page_num"])
                    elif item.get("artwork_id") not in (None, ""):
                        page = db.get_page_conversion(str(item["artwork_id"]),
                                                       int(item.get("page") or 0))
                if page:
                    item["artwork_id"] = str(page.get("artwork_id"))
                    item["page"] = int(page.get("page_num") or 0)
                    item["foreign"] = False
                    item["registered"] = str(page.get("local_path") or "").replace("\\", "/")
                    item["registered_exists"] = bool(
                        item["registered"] and (img_root / item["registered"]).is_file())
                    item["registered_format"] = str(page.get("current_format") or "")
                    if str(page.get("format_choice") or "").lower() == "jpg":
                        item["status"] = "chosen"
                        item["error"] = "该页已主动选用 JPG，继续沿用所选格式"
                        items.append(item)
                        continue
                    if item["registered"] and item["registered"] != item["path"] \
                            and item["registered_exists"]:
                        item["conflict"] = True
                else:
                    item["registered"] = ""
                    item["registered_exists"] = False
                target_rel = str(item.get("target_rel") or "").replace("\\", "/")
                target = img_root / target_rel
                item["target_exists"] = bool(target_rel and target.is_file())
                if item.get("target_exists"):
                    item["status"] = "conflict"
                    item["error"] = "目标 PNG 已存在，请先处理冲突"
                    items.append(item)
                    continue
                if item.get("conflict"):
                    item["status"] = "conflict"
                    item["error"] = "同页已有图库当前使用的 PNG，未自动替换"
                    items.append(item)
                    continue
                info = actual_format_info(src)
                fmt = str(info.get("actual_format") or "")
                if not info.get("readable"):
                    item["status"] = "error"
                    item["error"] = "当前文件无法打开：" + str(info.get("error") or "未知")
                    items.append(item)
                    continue
                if fmt == "png" or fmt == "gif" or info.get("animated") \
                        or fmt not in ("jpeg", "webp", "bmp", "tiff"):
                    item["status"] = "error"
                    item["error"] = "该格式不需要或不能转为 PNG"
                    items.append(item)
                    continue
                out = tmpdir / f"n{idx}_{src.stem}.png"
                try:
                    ident_before = _jpg_source_identity(src)
                except Exception as e:
                    item["status"] = "error"
                    item["error"] = f"读取源文件失败：{str(e).splitlines()[0]}"
                    items.append(item)
                    continue
                r = normalize_to_png(src, out_path=out, delete_source=False,
                                     overwrite=False)
                if not r.get("ok"):
                    item["status"] = "error"
                    item["error"] = r.get("note") or "转换预览失败"
                    items.append(item)
                    continue
                if not r.get("converted"):
                    item["status"] = "error"
                    item["error"] = "该文件不需要转换"
                    items.append(item)
                    continue
                try:
                    ident = _jpg_source_identity(src)
                except Exception as e:
                    item["status"] = "error"
                    item["error"] = f"读取源文件失败：{str(e).splitlines()[0]}"
                    items.append(item)
                    continue
                # 4B-3 返修 ②: 预览过程中源图被改写 → 不签发令牌 (编码内容与身份不一致)
                if ident != ident_before:
                    item["status"] = "error"
                    item["error"] = "源文件在预览过程中发生变化，请重新预览"
                    items.append(item)
                    continue
                item["status"] = "ready"
                item["png_size"] = int(r["current_size"])
                item["saved_bytes"] = int(item["size"]) - int(r["current_size"])
                item["saved_pct"] = (round(item["saved_bytes"] * 100.0 / item["size"], 1)
                                     if item["size"] else 0)
                item["preview_id"] = _normalize_preview_issue(item, ident,
                                                              r["current_size"], page)
                items.append(item)
        finally:
            _cleanup_ingest_tmpdir(tmpdir)
        ready = [x for x in items if x.get("preview_id")]
        conflicts = [x for x in items if x.get("status") == "conflict"]
        errors = [x for x in items if x.get("status") == "error"]
        chosen = [x for x in items if x.get("status") == "chosen"]
        total_size = sum(int(x.get("size") or 0) for x in ready)
        total_png = sum(int(x.get("png_size") or 0) for x in ready)
        return {
            "status": "ok", "root_available": True,
            "scan_incomplete": bool(getattr(rep, "scan_incomplete", False)),
            "unreadable_dirs": getattr(rep, "unreadable_dirs", []) or [],
            "items": items,
            "ready_count": len(ready), "conflict_count": len(conflicts),
            "error_count": len(errors), "chosen_count": len(chosen),
            "total_size": total_size, "total_png_size": total_png,
            "saved_bytes": total_size - total_png,
        }

    @app.route("/api/library/normalize-pending/preview", methods=["POST"])
    def api_library_normalize_pending_preview():
        out = _normalize_preview_run()
        if out.get("status") != "ok":
            return jsonify(out), 503
        return jsonify(out)

    # ---- 批量转 PNG 共用任务: 初步核对/逐张预览/逐张执行都报真实状态 ----
    _normalize_jobs: "dict[str, dict]" = {}
    _normalize_jobs_lock = threading.Lock()
    _NORMALIZE_JOB_TTL = 7200

    def _normalize_job_purge_locked(now: float) -> None:
        for jid, old in list(_normalize_jobs.items()):
            if (old.get("state") != "running"
                    and now - (old.get("finished_at") or now) > _NORMALIZE_JOB_TTL):
                _normalize_jobs.pop(jid, None)

    def _normalize_job_claim(kind: str, stage: str, total: int,
                             batch_key: str = "", extra: "dict | None" = None):
        """在同一个临界区内判断并登记任务, 返回 (job, created|reused|busy)。

        预览任务总是接回运行中的那一个; 执行任务只接回同一批清单与选项,
        其他批次返回 busy, 由前端保留本批并提示稍后重试。"""
        now = time.time()
        with _normalize_jobs_lock:
            _normalize_job_purge_locked(now)
            for old in _normalize_jobs.values():
                if old.get("state") != "running" or old.get("kind") != kind:
                    continue
                if kind == "preview" or old.get("batch_key") == batch_key:
                    return old, "reused"
                return old, "busy"
            job = {"id": uuid.uuid4().hex, "kind": kind, "state": "running",
                   "stage": stage, "done": 0, "total": int(total or 0),
                   "batch_key": batch_key, "created_at": now,
                   "finished_at": None, "result": None, "error": None}
            if extra:
                job.update(extra)
            _normalize_jobs[job["id"]] = job
            return job, "created"

    def _normalize_job_launch(job: dict, run) -> "str | None":
        """只对新建任务启动一次线程; 启动失败要终结状态, 让下次请求可以重试。"""
        try:
            threading.Thread(target=run, daemon=True).start()
        except Exception as e:
            with _normalize_jobs_lock:
                job["state"] = "error"
                job["error"] = f"无法启动后台任务：{str(e).splitlines()[0]}"
                job["finished_at"] = time.time()
            return job["error"]
        return None

    def _normalize_apply_batch_key(req_items, recycle_old: bool) -> str:
        """本次确认内容 + 回收选项的稳定指纹; 同批重复请求才允许接回任务。"""
        norm = []
        for raw in req_items:
            item = raw if isinstance(raw, dict) else {}
            norm.append([str(item.get("preview_id") or ""),
                         str(item.get("path") or "").replace("\\", "/")])
        norm.sort()
        return json.dumps({"items": norm, "recycle_old": bool(recycle_old)},
                          ensure_ascii=False, sort_keys=True)

    @app.route("/api/library/normalize-pending/preview/job", methods=["POST"])
    def api_library_normalize_pending_preview_job():
        """后台生成预览: 初步核对用流动, 逐张预览按真实张数推进。"""
        job, mode = _normalize_job_claim("preview", "核对候选格式与冲突", 0)
        if mode == "reused":
            return jsonify({"status": "ok", "job_id": job["id"],
                            "reused": True,
                            "total": int(job.get("total") or 0)})

        def _progress(ev: dict) -> None:
            with _normalize_jobs_lock:
                job["stage"] = str(ev.get("stage") or "生成预览")
                job["done"] = int(ev.get("done") or 0)
                job["total"] = int(ev.get("total") or 0)

        def _run() -> None:
            try:
                out = _normalize_preview_run(progress=_progress)
                if out.get("status") != "ok":
                    raise RuntimeError(out.get("error") or "预览失败")
                with _normalize_jobs_lock:
                    job["result"] = out
                    job["state"] = "done"
                    job["stage"] = "预览完成"
                    job["done"] = job["total"]
                    job["finished_at"] = time.time()
            except Exception as e:
                with _normalize_jobs_lock:
                    job["state"] = "error"
                    job["error"] = str(e) or e.__class__.__name__
                    job["finished_at"] = time.time()

        err = _normalize_job_launch(job, _run)
        if err:
            return jsonify({"status": "error", "error": err}), 500
        return jsonify({"status": "ok", "job_id": job["id"]})

    @app.route("/api/library/normalize-pending/preview/job/<job_id>", methods=["GET"])
    def api_library_normalize_pending_preview_job_status(job_id):
        with _normalize_jobs_lock:
            job = _normalize_jobs.get(job_id)
            if not job:
                return jsonify({"status": "error",
                                "message": "任务不存在或已过期"}), 404
            return jsonify({"status": "ok", **dict(job)})

    def _normalize_apply_run(req_items, recycle_old: bool, progress=None) -> dict:
        """4B-3: 用户确认后把选中的静态图片转换为 PNG, 更新页登记并回收旧文件。

        同步接口与后台任务共用; progress 只按本次确认的张数报告真实进度。"""
        from core.image_format import (actual_format_info, normalize_to_png,
                                       PublishRejected)
        from utils.hashutil import md5_of
        total = len(req_items)
        if progress:
            progress({"stage": "执行转换", "done": 0, "total": total})
        rep = _cached_reconcile(force=True)
        if not getattr(rep, "root_available", True):
            return {
                "status": "error",
                "error": "图库不可用：磁盘未连接或图库目录无法访问",
                "root_available": False,
            }
        try:
            img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
        except Exception as e:
            return {
                "status": "error",
                "error": f"图库不可用：{str(e).splitlines()[0]}",
                "root_available": False,
            }
        results: "list[dict]" = []
        converted = failed = recycled_total = 0

        def _err(item, stage, msg, **extra):
            out = {"status": "error", "path": item.get("path", ""),
                   "stage": stage, "error": msg}
            out.update(extra)
            results.append(out)
            return out

        for _cur, req in enumerate(req_items):
            if progress:
                progress({"stage": "执行转换", "done": _cur, "total": total})
            token = _normalize_preview_take((req or {}).get("preview_id"))
            if not token:
                _err({"path": (req or {}).get("path", "")}, "stale_preview",
                     "预览已失效，请重新预览")
                failed += 1
                continue
            path = str(token.get("path") or "").replace("\\", "/")
            if (req or {}).get("path") and str(req.get("path")).replace("\\", "/") != path:
                _err({"path": path}, "stale_preview", "确认文件与预览不一致")
                failed += 1
                continue
            src = img_root / path
            target_rel = str(token.get("target_rel") or "").replace("\\", "/")
            target = img_root / target_rel
            if not src.is_file():
                _err({"path": path}, "source_missing", "源文件已不存在")
                failed += 1
                continue
            try:
                ident = _jpg_source_identity(src)
            except Exception as e:
                _err({"path": path}, "source_changed",
                     f"读取源文件失败：{str(e).splitlines()[0]}")
                failed += 1
                continue
            if (ident["source_md5"] != token.get("source_md5")
                    or ident["source_size"] != token.get("source_size")
                    or ident["source_mtime_ns"] != token.get("source_mtime_ns")):
                _err({"path": path}, "source_changed",
                     "源文件在预览后发生变化，请重新预览")
                failed += 1
                continue

            def _binding():
                """复核页归属/现图/格式选择, 返回 (page, stage, msg)。

                4B-3 返修 ②: 预览令牌绑定的是「哪一页的哪份现图」, 原路径被改登记
                到别页、页换了现图或用户改了格式选择时, 旧预览一律作废。"""
                with _db() as db0:
                    pref = db0.find_page_by_local_path(path)
                    page_now = None
                    if pref:
                        page_now = db0.get_page_conversion(pref["artwork_id"],
                                                           pref["page_num"])
                token_aid = token.get("artwork_id")
                if token_aid in (None, ""):
                    if pref:
                        return None, "registration_changed", \
                            "该文件在预览后已被登记到作品页，请重新预览"
                    return None, "", ""
                want_pg = int(token.get("page") or 0)
                if (not pref or str(pref.get("artwork_id")) != str(token_aid)
                        or int(pref.get("page_num") or 0) != want_pg):
                    return None, "registration_changed", \
                        "页归属在预览后发生变化，请重新预览"
                if not page_now:
                    return None, "registration_changed", "页记录已不存在，请重新预览"
                cur_rel = str(page_now.get("local_path") or "").replace("\\", "/")
                if (cur_rel != str(token.get("registered") or "").replace("\\", "/")
                        or str(page_now.get("md5") or "")
                        != str(token.get("registered_md5") or "")
                        or str(page_now.get("file_size_bytes") or "")
                        != str(token.get("registered_size") or "")
                        or str(page_now.get("format_choice") or "").lower()
                        != str(token.get("format_choice") or "")):
                    return None, "registration_changed", \
                        "页记录在预览后发生变化，请重新预览"
                return page_now, "", ""

            page, stage, msg = _binding()
            if stage:
                _err({"path": path}, stage, msg)
                failed += 1
                continue
            # 复核当前页状态: 已主动选 JPG 的页不动, 同页已有别的 PNG 也不覆盖
            if page and str(page.get("format_choice") or "").lower() == "jpg":
                _err({"path": path}, "chosen_jpg",
                     "该页已主动选用 JPG，继续沿用所选格式")
                failed += 1
                continue
            if page:
                cur_rel = str(page.get("local_path") or "").replace("\\", "/")
                if cur_rel and cur_rel == target_rel \
                        and (img_root / cur_rel).is_file():
                    _err({"path": path}, "target_conflict",
                         "目标 PNG 已被同页使用，未覆盖")
                    failed += 1
                    continue
            if target.exists():
                _err({"path": path}, "target_conflict",
                     "目标 PNG 已存在，未覆盖", target_rel=target_rel)
                failed += 1
                continue
            info = actual_format_info(src)
            fmt = str(info.get("actual_format") or "")
            if not info.get("readable") or fmt == "png" or fmt == "gif" \
                    or info.get("animated") \
                    or fmt not in ("jpeg", "webp", "bmp", "tiff"):
                _err({"path": path}, "unsupported_format",
                     info.get("error") or "该文件不是可转换的静态图片")
                failed += 1
                continue

            def _recheck_before_publish():
                """编码完成、正式发布前再次核对源身份与页登记 (4B-3 返修 ①②)。"""
                try:
                    ident2 = _jpg_source_identity(src)
                except Exception as e:
                    raise PublishRejected(
                        "source_changed",
                        f"读取源文件失败：{str(e).splitlines()[0]}")
                if ident2 != ident:
                    raise PublishRejected("source_changed",
                                          "源文件在确认过程中发生变化，请重新预览")
                _page2, stage2, msg2 = _binding()
                if stage2:
                    raise PublishRejected(stage2, msg2)

            # 发布本身拒绝覆盖: 目标在预检后才出现时报告冲突, 不碰已有文件
            r = normalize_to_png(src, out_path=target, delete_source=False,
                                 overwrite=False,
                                 before_publish=_recheck_before_publish)
            if not r.get("ok"):
                stage = {"exists": "target_conflict",
                         "source_changed": "source_changed",
                         "registration_changed": "registration_changed"}.get(
                             str(r.get("reason") or ""), "convert_failed")
                _err({"path": path}, stage, r.get("note") or "转换失败")
                failed += 1
                continue
            if not r.get("converted"):
                _err({"path": path}, "not_converted", "该文件不需要转换")
                failed += 1
                continue
            try:
                new_md5 = md5_of(str(target))
                new_size = target.stat().st_size
            except Exception as e:
                _err({"path": path}, "convert_failed",
                     f"新 PNG 校验失败：{str(e).splitlines()[0]}",
                     png_rel=target_rel)
                failed += 1
                continue
            # 发布后、登记前再核对一次: 期间页归属/现图被改也不写库
            page_now, stage_now, msg_now = _binding()
            if stage_now:
                _remove_if_identity(target, new_md5, new_size)
                _err({"path": path}, stage_now, msg_now, png_rel=target_rel)
                failed += 1
                continue
            page = page_now
            aid = str(page["artwork_id"]) if page else (
                str(token["artwork_id"]) if token.get("artwork_id") not in (None, "") else None)
            pg = int(page["page_num"]) if page else (
                int(token.get("page") or 0) if token.get("artwork_id") not in (None, "") else 0)
            conv = {
                "source_format": ("jpg" if fmt == "jpeg" else fmt),
                "source_file_size": int(token["source_size"]),
                "source_md5": token["source_md5"],
                "converted_at": r.get("converted_at"),
                "current_format": "png", "note": None,
            }
            created_foreign = None
            try:
                with _db() as db:
                    if not aid:
                        created_foreign = db.register_foreign_file(target_rel)
                        pref2 = db.find_page_by_local_path(target_rel)
                        if not pref2:
                            raise RuntimeError("无法登记转换后的 PNG")
                        aid = str(pref2["artwork_id"])
                        pg = int(pref2["page_num"])
                    db.store_page_result(aid, pg, target_rel, new_md5, new_size,
                                         conversion=conv, replace_conversion=True)
                    if not token.get("foreign"):
                        try:
                            db._adopt_author_from_rel(aid, target_rel)
                        except Exception:
                            pass
            except Exception as e:
                # 4B-3 返修 ③: 只撤回能证明属于本次任务的目标; 旧 JPG 与旧登记原样保留,
                # 故障消除后可直接重新预览再完成转换。
                removed = _remove_if_identity(target, new_md5, new_size)
                if created_foreign:
                    try:
                        with _db() as db2:
                            db2.discard_foreign_shell(created_foreign, target_rel)
                    except Exception:
                        pass
                if removed:
                    msg = ("登记失败，已撤回本次生成的 PNG，旧文件保留，"
                           f"可重新预览后再试：{str(e).splitlines()[0]}")
                else:
                    msg = ("登记失败，旧文件保留；本次 PNG 未能确认身份，已留在磁盘："
                           f"{str(e).splitlines()[0]}")
                _err({"path": path}, "register_failed", msg, png_rel=target_rel)
                failed += 1
                continue
            item_out = {
                "status": "ok", "path": path, "png_rel": target_rel,
                "artwork_id": aid, "page": pg,
                "old_size": int(token["source_size"]), "new_size": new_size,
                "saved_bytes": int(token["source_size"]) - new_size,
                "recycled": 0, "recycle_failed": [],
            }
            if recycle_old:
                try:
                    now_md5 = md5_of(str(src))
                    now_size = src.stat().st_size
                except Exception:
                    now_md5, now_size = None, None
                if now_md5 != token.get("source_md5") \
                        or now_size != token.get("source_size"):
                    item_out["recycle_failed"] = [f"{path} 已被替换，未回收"]
                else:
                    try:
                        rec_n, rec_bad = _recycle_files([str(src)])
                    except Exception as e:
                        rec_n, rec_bad = 0, [str(e)]
                    item_out["recycled"] = rec_n
                    item_out["recycle_failed"] = rec_bad
            else:
                item_out["recycle_skipped"] = True
            results.append(item_out)
            converted += 1
            recycled_total += int(item_out.get("recycled") or 0)
        # 让下一次同步立即看到新状态
        _reconcile_state["rep"] = None
        _reconcile_state["ts"] = 0.0
        if converted:
            _kick_metadata_fill()
        try:
            audit_log.record("edit", "转为 PNG",
                             f"手动放入的图片转 PNG：成功 {converted}，失败 {failed}，"
                             f"旧文件回收 {recycled_total}", 1)
        except Exception:
            pass
        if progress:
            progress({"stage": "执行转换", "done": total, "total": total})
        return {
            "status": "ok", "items": results,
            "converted": converted, "failed": failed,
            "recycled": recycled_total,
        }

    @app.route("/api/library/normalize-pending/apply", methods=["POST"])
    def api_library_normalize_pending_apply():
        data = request.get_json(silent=True) or {}
        req_items = data.get("items") or []
        recycle_old = bool(data.get("recycle_old", True))
        if not isinstance(req_items, list) or not req_items:
            return jsonify({"status": "error", "error": "没有要处理的文件"}), 400
        out = _normalize_apply_run(req_items, recycle_old)
        if out.get("status") != "ok":
            return jsonify(out), 503
        return jsonify(out)

    @app.route("/api/library/normalize-pending/apply/job", methods=["POST"])
    def api_library_normalize_pending_apply_job():
        """后台执行转换: 前端按本次确认的张数显示「已处理 n／N 张」。"""
        data = request.get_json(silent=True) or {}
        req_items = data.get("items") or []
        recycle_old = bool(data.get("recycle_old", True))
        if not isinstance(req_items, list) or not req_items:
            return jsonify({"status": "error", "error": "没有要处理的文件"}), 400
        batch_key = _normalize_apply_batch_key(req_items, recycle_old)
        request_ids = {str((x or {}).get("preview_id") or "")
                       for x in req_items if isinstance(x, dict)}
        request_ids.discard("")
        job, mode = _normalize_job_claim(
            "apply", "执行转换", len(req_items), batch_key,
            extra={"preview_ids": sorted(request_ids)})
        if mode == "reused":
            return jsonify({"status": "ok", "job_id": job["id"],
                            "reused": True,
                            "total": int(job.get("total") or 0)})
        if mode == "busy":
            running_ids = set(job.get("preview_ids") or [])
            return jsonify({
                "status": "error", "busy": True, "job_id": job["id"],
                "total": int(job.get("total") or 0),
                "overlap": bool(request_ids & running_ids),
                "message": "已有另一批转换正在执行，请等待完成后再试本批",
            }), 409

        def _progress(ev: dict) -> None:
            with _normalize_jobs_lock:
                job["stage"] = str(ev.get("stage") or "执行转换")
                job["done"] = int(ev.get("done") or 0)
                job["total"] = int(ev.get("total") or 0)

        def _run() -> None:
            try:
                out = _normalize_apply_run(req_items, recycle_old,
                                           progress=_progress)
                if out.get("status") != "ok":
                    raise RuntimeError(out.get("error") or "转换失败")
                with _normalize_jobs_lock:
                    job["result"] = out
                    job["state"] = "done"
                    job["stage"] = "转换完成"
                    job["done"] = job["total"]
                    job["finished_at"] = time.time()
            except Exception as e:
                with _normalize_jobs_lock:
                    job["state"] = "error"
                    job["error"] = str(e) or e.__class__.__name__
                    job["finished_at"] = time.time()

        err = _normalize_job_launch(job, _run)
        if err:
            return jsonify({"status": "error", "error": err}), 500
        return jsonify({"status": "ok", "job_id": job["id"],
                        "total": len(req_items)})

    @app.route("/api/library/normalize-pending/apply/job/<job_id>", methods=["GET"])
    def api_library_normalize_pending_apply_job_status(job_id):
        with _normalize_jobs_lock:
            job = _normalize_jobs.get(job_id)
            if not job:
                return jsonify({"status": "error",
                                "message": "任务不存在或已过期"}), 404
            return jsonify({"status": "ok", **dict(job)})

    @app.route("/api/library/missing-items")
    def api_library_missing_items():
        """缺失清理预览: 列出当前缺失作品与残留文件, 供勾选后再决定怎么处理。

        2026-11-21 第 4 项: 清理缺失必须先预览、勾选具体作品;
        只返回本次对账仍判定为缺失的记录, 扫描不完整时如实标注。"""
        rep = _cached_reconcile(force=False, write=False)
        if not getattr(rep, "root_available", True):
            return jsonify({
                "status": "error",
                "error": "图库不可用：磁盘未连接或图库目录无法访问",
                "root_available": False,
            }), 503
        ids_arg = [x.strip() for x in (request.args.get("ids", "") or "").split(",")
                   if x.strip()]
        missing = [str(x) for x in (rep.missing_ids or [])]
        missing_set = set(missing)
        ids = [x for x in ids_arg if x in missing_set] if ids_arg else missing
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
        items: "list[dict]" = []
        with _db() as db:
            rels = db.get_local_paths_by_artwork(ids)
            for aid in ids:
                meta = db.get_artwork_metadata(aid) or {}
                author = db.get_author(str(meta.get("author_id") or "")) \
                    if meta.get("author_id") else None
                paths_out = []
                for rel in rels.get(aid, []):
                    try:
                        exists = (img_root / rel).is_file()
                    except OSError:
                        exists = False
                    paths_out.append({"rel": rel, "exists": exists})
                items.append({
                    "artwork_id": aid,
                    "title": meta.get("title") or "",
                    "author_id": str(meta.get("author_id") or ""),
                    "author_name": (author or {}).get("name") or "",
                    "source": meta.get("source") or "",
                    "paths": paths_out,
                    "existing_files": sum(1 for p in paths_out if p["exists"]),
                })
        return jsonify({
            "status": "ok",
            "items": items,
            "total": len(items),
            "root_available": True,
            "scan_incomplete": bool(getattr(rep, "scan_incomplete", False)),
            "unreadable_dirs": getattr(rep, "unreadable_dirs", []) or [],
        })

    @app.route("/api/library/clean-missing/task", methods=["POST"])
    def api_library_clean_missing_task_start():
        """启动一批缺失作品清理 (body: {ids, recycle_files})。

        同一批仍在运行时重复提交接回同一任务; 异批在旧任务执行期间返回忙和当前
        任务快照, 不产生任何副作用; 旧任务结算后才允许新一批。预览只读, 真正的
        复核/删记录/回收都在后台线程完成, 结果凭任务 id 读取。
        """
        data = request.get_json(silent=True) or {}
        ids = list(dict.fromkeys(
            str(x) for x in (data.get("ids") or []) if str(x).strip()))
        if not ids:
            return jsonify({"status": "error",
                            "message": "未选择要清理的作品"}), 400
        recycle_files = bool(data.get("recycle_files"))
        batch_key = ",".join(sorted(ids)) + "|" + ("1" if recycle_files else "0")
        with _MISS_TASK_LOCK:
            if (_MISS_TASK["status"] == "running"
                    and _MISS_TASK["batch_key"] == batch_key):
                return jsonify({"status": "ok", "already": True,
                                "task": _miss_snapshot_locked()})
            if _MISS_TASK["status"] == "running":
                return jsonify({
                    "status": "busy",
                    "error": "已有清理任务在执行，请等它完成后再提交",
                    "task": _miss_snapshot_locked(),
                }), 409
        if not _MISS_EXEC_LOCK.acquire(blocking=False):
            with _MISS_TASK_LOCK:
                snapshot = _miss_snapshot_locked()
            return jsonify({
                "status": "busy",
                "error": "已有清理任务在执行，请等它完成后再提交",
                "task": snapshot,
            }), 409
        with _MISS_TASK_LOCK:
            if (_MISS_TASK["status"] == "running"
                    and _MISS_TASK["batch_key"] == batch_key):
                _MISS_EXEC_LOCK.release()
                return jsonify({"status": "ok", "already": True,
                                "task": _miss_snapshot_locked()})
            tid = uuid.uuid4().hex
            _MISS_TASK.update({
                "id": tid, "status": "running", "stage": "checking",
                "done": 0, "total": len(ids), "cleaned": 0, "skipped": 0,
                "failed": 0, "recycled": 0, "cleaned_ids": [],
                "skipped_items": [], "failed_items": [], "recycle_failed": [],
                "recycle_skipped": [], "errors": [], "current": "", "error": "",
                "recycle_files": recycle_files, "ids": list(ids),
                "scan_incomplete": False, "batch_key": batch_key,
                "created_at": time.time(), "finished_at": 0.0, "result": None,
            })
            started = _miss_snapshot_locked()

        def _task():
            try:
                _miss_run(tid, ids, recycle_files)
            except Exception as e:
                with _MISS_TASK_LOCK:
                    if _MISS_TASK["id"] == tid:
                        _MISS_TASK.update({
                            "status": "error", "stage": "",
                            "finished_at": time.time(),
                            "error": f"清理任务异常：{type(e).__name__}: {e}"})
            finally:
                _MISS_EXEC_LOCK.release()

        try:
            threading.Thread(target=_task, daemon=True,
                             name="clean-missing").start()
        except Exception as e:
            _MISS_EXEC_LOCK.release()
            msg = f"无法启动清理线程：{type(e).__name__}: {e}"
            with _MISS_TASK_LOCK:
                if _MISS_TASK["id"] == tid:
                    _MISS_TASK.update({"status": "error", "stage": "",
                                       "finished_at": time.time(),
                                       "error": msg})
            return jsonify({"status": "error", "message": msg}), 500
        return jsonify({"status": "ok", "task": started})

    @app.route("/api/library/clean-missing/task", methods=["GET"])
    def api_library_clean_missing_task_status():
        """读取当前清理任务; 不带 id 或 id 过期一律不返回结果。"""
        tid = str(request.args.get("id") or "").strip()
        with _MISS_TASK_LOCK:
            if not tid or _MISS_TASK["id"] != tid:
                return jsonify({"status": "idle", "task": None}), 404
            return jsonify({"status": "ok", "task": _miss_snapshot_locked()})

    @app.route("/api/library/clean-missing", methods=["POST"])
    def api_library_clean_missing():
        """清理勾选的「文件缺失」记录 (body: {ids, recycle_files})。

        - ids 必填: 只清理用户预览后勾选的作品, 不再默认清理全库;
        - 执行前强制重新对账, 只处理仍然缺失的记录 (预览后文件恢复的不动);
        - recycle_files=False 只删数据库索引; True 才把残留文件送 Windows 回收站
          (绝不直接 unlink, 保持可还原)。
        """
        if not _MISS_EXEC_LOCK.acquire(blocking=False):
            with _MISS_TASK_LOCK:
                snapshot = _miss_snapshot_locked()
            return jsonify({
                "status": "busy",
                "error": "已有清理任务在执行，请稍后再试",
                "task": snapshot,
            }), 409
        try:
            data = request.get_json(silent=True) or {}
            ids = [str(x) for x in (data.get("ids") or []) if str(x).strip()]
            if not ids:
                return jsonify({"status": "error", "error": "未选择要清理的作品"}), 400
            recycle_files = bool(data.get("recycle_files"))
            rep = _cached_reconcile(force=True)
            if not getattr(rep, "root_available", True):
                return jsonify({
                    "status": "error",
                    "error": "图库不可用：磁盘未连接或图库目录无法访问",
                    "root_available": False,
                }), 503
            verified = set(str(x) for x in (rep.missing_ids or []))
            skipped = [x for x in ids if x not in verified]
            ids = [x for x in ids if x in verified]
            if not ids:
                return jsonify({"status": "ok", "cleaned": 0, "files_recycled": 0,
                                "recycle_failed": [], "skipped": skipped,
                                "scan_incomplete": bool(getattr(rep, "scan_incomplete", False))})
            img_root = paths.user_data(_config["paths"]["img_subdir"])
            label_txt = _labels_inline(ids)   # 必须在删库前取: 删完就查不到标题/作者了
            with _db() as db:
                rel_paths = db.get_artwork_local_paths(ids)
                cleaned = db.delete_artworks(ids)
            files_recycled, recycle_failed = 0, []
            if recycle_files:
                existing = []
                for rel in rel_paths:
                    try:
                        f = Path(img_root) / rel
                        if f.is_file():
                            existing.append(str(f))
                    except OSError:
                        continue
                if existing:
                    files_recycled, recycle_failed = _recycle_files(existing)
            if cleaned:
                audit_log.record("delete", "清理缺失记录",
                                 f"清理 {cleaned} 个「磁盘文件已丢失」的作品记录：{label_txt}"
                                 + (f"（残留文件回收 {files_recycled} 个）" if files_recycled else ""),
                                 cleaned, ids=ids)
            return jsonify({"status": "ok", "cleaned": cleaned,
                            "files_recycled": files_recycled,
                            "recycle_failed": recycle_failed,
                            "skipped": skipped,
                            "scan_incomplete": bool(getattr(rep, "scan_incomplete", False))})
        finally:
            _MISS_EXEC_LOCK.release()

    @app.route("/api/library/facets")
    def api_library_facets():
        """分类数据: 全部标签 + 全部作者 + 实际来源 (下拉筛选/分类浏览用)。"""
        with _db() as db:
            return jsonify({
                "tags": db.list_all_tags(),
                "authors": db.list_authors(),
                "sources": db.list_sources(),
            })

    @app.route("/api/library/deleted-flag", methods=["POST"])
    def api_library_deleted_flag():
        """手动纠正「作品页已失效」这个客观标记 (自动标记来自联网补全时的 404)。

        body: {"artwork_id": "...", "deleted": true|false}
        只对 pixiv 数字作品 ID 有效 —— 非 pixiv 作品(ext_/merged_)没有 pixiv 作品页。
        """
        data = request.get_json(silent=True) or {}
        aid = str(data.get("artwork_id") or "").strip()
        if not aid:
            return jsonify({"status": "error", "message": "缺少 artwork_id"}), 400
        deleted = bool(data.get("deleted"))
        if not aid.isdigit():
            return jsonify({"status": "error",
                            "message": "只有 pixiv 数字作品 ID 才有「作品页是否失效」的概念"}), 400
        with _db() as db:
            n = db.mark_artwork_deleted(aid, deleted)
            exists = bool(db.get_artwork_metadata(aid))
        if not exists:
            return jsonify({"status": "error", "message": f"作品 {aid} 不存在"}), 404
        audit_log.record("update", "标记作品已失效" if deleted else "撤销作品已失效",
                         f"{_labels_inline([aid])}："
                         + ("作品页已确认不存在（不再参与联网补全）" if deleted
                            else "撤销失效标记，恢复参与联网补全"),
                         1, ids=[aid])
        return jsonify({"status": "ok", "deleted": deleted, "changed": int(n or 0)})

    @app.route("/api/library/delete", methods=["POST"])
    def api_library_delete():
        """批量删除作品 → **移入应用内回收站**(软删除), 一条 DB 记录都不删。

        body: {"ids": ["123", "456", ...]}

        语义变更 (双层保护): 旧实现是 `DELETE FROM` + 文件 unlink,
        误删一个作品就再也找不回 —— 太危险。现在这里只做两件可逆的事:
          ① DB 打 trashed_at 标记 → 图库立即不再显示它;
          ② 图片文件从 img/ 搬进 data_root/trash/ (还在本机, 用户随时能拿回)。
        真正的"卸载记录"只发生在回收站的「彻底删除」, 且那时文件也只送 **Windows
        电脑回收站** + 写操作日志留痕 —— 全程有退路。"""
        data = request.get_json(silent=True) or {}
        ids = [str(x) for x in (data.get("ids") or []) if str(x)]
        if not ids:
            return jsonify({"status": "ok", "deleted": 0, "files_removed": 0})
        label_txt = _labels_inline(ids)   # 必须在软删前取: 记录还在但列表已不显示它
        with _db() as db:
            res = db.soft_delete_artworks(ids)
        # DB 标记完成后再搬文件 (DB 是真源: 搬失败也只报告, 不回滚标记, 让用户能重试)
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
        moved, bad = _apply_rel_moves(res["rel_moves"], img_root, _trash_root())
        if res["count"]:
            audit_log.record("update", "移入回收站",
                             f"把 {res['count']} 个作品移入回收站（可恢复）：{label_txt}"
                             + (f"；图片已搬入回收站 {moved} 张" if moved else "")
                             + (f"；{len(bad)} 张搬运失败" if bad else ""),
                             res["count"], ids=ids)
        return jsonify({"status": "ok", "deleted": res["count"], "trashed": True,
                        "files_removed": moved, "move_errors": bad[:5]})

    @app.route("/api/library/delete-pages", methods=["POST"])
    def api_library_delete_pages():
        """图片视图: 把选中的单张图片**移入应用内回收站**(软删除)。

        body: {"items": [{"artwork_id": "123", "page_num": 0}, ...],
               "cascade_choice": "keep" | "trash"   (可选)}

        级联语义: 单图软删**不会**把整个作品也拖进回收站 ——
        删一张图就只是少一张图。但若这会导致某作品变成 0 个有效页, 先**不改任何东西**、
        返回 need_choice 让用户选:
          · "keep"  → 作品保留在图库(显示 0 页), 只删图;
          · "trash" → 作品也一并进回收站(trashed_reason='cascade')。
        画线原因: 这两种结果用户意图差别很大, 不该替他猜。"""
        data = request.get_json(silent=True) or {}
        items = data.get("items") or []
        if not isinstance(items, list) or not items:
            return jsonify({"status": "ok", "pages_deleted": 0,
                            "artworks_deleted": 0, "files_removed": 0})
        choice = str(data.get("cascade_choice") or "").strip()
        page_aids = list(dict.fromkeys(
            str(it.get("artwork_id")) for it in items
            if isinstance(it, dict) and it.get("artwork_id")))
        label_txt = _labels_inline(page_aids)
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
        with _db() as db:
            # ① 预检: 会不会把某些作品删空? 会且用户还没选 → 先不做任何修改
            would_empty = db.pages_would_empty(items)
            if would_empty and choice not in ("keep", "trash"):
                # 契约 (前端按此消费, 别混):
                #   would_empty        = 作品ID **数组** ["125504541"]
                #   would_empty_labels = 人读**字符串** "《标题》 · 作者 X · 来源 pixiv"
                # 2026-09-18 事故: 前端把 labels 当数组去 .join → TypeError 被吞成
                # 「移入回收站失败…」toast, 用户看到"点了没反应"。改字段时两边一起改。
                return jsonify({"status": "need_choice", "would_empty": would_empty,
                                "would_empty_labels": _labels_inline(would_empty)})
            res = db.soft_delete_pages(items)
            # ② 用户选「一并进回收站」→ 把这些已空的整作品也标记进回收站
            # (搬移统一在 with 外一次做完, 避免同一批文件被搬两遍)
            cascaded = []
            if choice == "trash" and would_empty:
                cres = db.soft_delete_artworks(would_empty, reason="cascade")
                res["rel_moves"] += cres["rel_moves"]
                cascaded = would_empty
        moved, bad = _apply_rel_moves(res["rel_moves"], img_root, _trash_root())
        if res["count"] or cascaded:
            audit_log.record("update", "移入回收站",
                             f"把 {res['count']} 张图片移入回收站（可恢复）：{label_txt}"
                             + (f"；其中 {len(cascaded)} 个作品被删空, 已一并移入回收站"
                                if cascaded else "")
                             + (f"；{len(bad)} 张搬运失败" if bad else ""),
                             res["count"], ids=page_aids)
        return jsonify({
            "status": "ok",
            "pages_deleted": res["count"],
            "artworks_trashed": len(cascaded),
            "would_empty": res["would_empty"],
            "files_removed": moved,
            "trashed": True,
        })

    # ---------------- 🗑 应用内回收站 API (列表/恢复/彻底删除) ----------------
    @app.route("/api/library/trash/count")
    def api_library_trash_count():
        """回收站数量 (导航角标): 作品 N 个 / 单图 M 张。轻量, 不返回明细。"""
        with _db() as db:
            wall_count = db.conn.execute('SELECT COUNT(*) FROM wallpaper_trash').fetchone()[0]
            wall_lib_count = db.conn.execute(
                'SELECT COUNT(*) FROM wallpaper_library_entries '
                'WHERE removed_at IS NOT NULL').fetchone()[0]
            return jsonify({"status": "ok", **db.count_trashed(),
                            "wallpapers": wall_count, "wall_library": wall_lib_count})

    @app.route("/api/library/trash/list")
    def api_library_trash_list():
        """回收站清单。kind=artwork(默认, 整作品) / page(单张图片)。"""
        kind = str(request.args.get("kind") or "artwork").strip()
        if kind not in ("artwork", "page"):
            kind = "artwork"
        with _db() as db:
            res = db.list_trashed(kind)
        # 缩略图: 文件已搬进回收站 → 走 /api/local-img?root=trash 直读 (R18 仍由前端屏蔽)
        items = res.get("items", [])
        md5_by_item = {}
        for it in items:
            rel = it.get("cover_trash") or it.get("trash_rel_path")
            try:
                fp = _trash_abs(rel) if rel else None
                md5_by_item[id(it)] = md5_cached(fp) if fp and fp.is_file() else ""
            except Exception:
                md5_by_item[id(it)] = ""
        try:
            with _db() as db:
                md5_map = md5_rating_map(db.conn, md5_by_item.values())
        except Exception:
            md5_map = {}
        for it in items:
            rel = it.get("cover_trash") or it.get("trash_rel_path")
            it["thumb"] = (f"/api/local-img?root=trash&p={quote(rel)}&thumb=1"
                           if rel else None)
            # 回收站同样按「文件字节命中的所有页 + 原作品分级」合成, 冲突保持未知。
            ratings = list(md5_map.get(md5_by_item.get(id(it)) or "", []))
            rating = it.get("is_r18")
            ratings.append(None if rating is None else int(rating))
            it["is_r18"] = combine_ratings(ratings)
        return jsonify({"status": "ok", **res})

    @app.route("/api/library/trash/preview", methods=["POST"])
    def api_library_trash_preview():
        """恢复**之前**的冲突预检 (只读): 哪些能恢复、哪些因冲突只能跳过。

        body: {"ids": [...]} 或 {"items": [{"artwork_id","page_num"}, ...]}
        冲突判据见 store._page_conflicts: 页号被占 / 原路径被不同内容占用。
        """
        data = request.get_json(silent=True) or {}
        ids = [str(x) for x in (data.get("ids") or []) if str(x)]
        items = data.get("items") or []
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
        with _db() as db:
            res = db.preview_restore(ids, items, img_root=img_root,
                                     trash_root=_trash_root())
        return jsonify({"status": "ok", **res})

    @app.route("/api/library/trash/restore", methods=["POST"])
    def api_library_trash_restore():
        """从回收站恢复: 无冲突的搬回原位, 冲突项**跳过**并回报原因(绝不覆盖)。

        body: {"ids": [...]} 或 {"items": [{"artwork_id","page_num"}, ...]}
        """
        data = request.get_json(silent=True) or {}
        ids = [str(x) for x in (data.get("ids") or []) if str(x)]
        items = data.get("items") or []
        if not ids and not items:
            return jsonify({"status": "ok", "restored": 0, "skipped": []})
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
        with _db() as db:
            res = db.restore_trashed(ids, items, img_root=img_root,
                                     trash_root=_trash_root())
        moved, bad = _apply_rel_moves(res["rel_moves"], _trash_root(), img_root)
        n = len(res["restored_artworks"]) + len(res["restored_pages"])
        if n or res["skipped"]:
            audit_log.record("update", "从回收站恢复",
                             f"恢复 {len(res['restored_artworks'])} 个作品 / "
                             f"{len(res['restored_pages'])} 张图片"
                             + (f"（{len(res['skipped'])} 项因冲突跳过）"
                                if res["skipped"] else ""),
                             n, ids=ids or None)
        return jsonify({"status": "ok", "restored": n,
                        "restored_artworks": res["restored_artworks"],
                        "restored_pages": res["restored_pages"],
                        "skipped": res["skipped"],
                        "files_moved": moved, "move_errors": bad[:5]})

    @app.route("/api/library/trash/restore/task", methods=["GET"])
    def api_library_trash_restore_task():
        """读取「全部恢复」任务; 关闭回收站页再回来可接回。"""
        return jsonify({"status": "ok", "task": _trash_restore_snapshot()})

    @app.route("/api/library/trash/restore/task", methods=["POST"])
    def api_library_trash_restore_task_start():
        """图库回收站「全部恢复」后台任务: 只恢复用户确认的那一批。

        body: {"kind":"artwork","ids":[...]} 或
              {"kind":"page","items":[{"artwork_id","page_num"}, ...]}。
        前端读取清单后固定候选并随请求提交; 确认以后新入回收站的条目不处理。
        同一批运行中重复提交接回原任务, 不重复搬文件。
        """
        data = request.get_json(silent=True) or {}
        kind = str(data.get("kind") or "").strip()
        if kind not in ("artwork", "page"):
            return jsonify({"status": "error", "error": "未知恢复视图"}), 400
        raw_ids = data.get("ids") or []
        raw_items = data.get("items") or []
        if kind == "artwork":
            ids = list(dict.fromkeys(
                str(x) for x in raw_ids if str(x).strip()))
            items: "list[dict]" = []
        else:
            ids = []
            items = []
            seen: "set[tuple[str, int]]" = set()
            for it in raw_items:
                if not isinstance(it, dict):
                    continue
                aid = str(it.get("artwork_id") or "").strip()
                try:
                    pn = int(it.get("page_num"))
                except (TypeError, ValueError):
                    continue
                if not aid or (aid, pn) in seen:
                    continue
                seen.add((aid, pn))
                items.append({"artwork_id": aid, "page_num": pn})
        if not ids and not items:
            return jsonify({"status": "error",
                            "error": "缺少已确认的恢复清单"}), 400
        batch_key = _trash_restore_batch_key(kind, ids, items)
        task, mode = _trash_restore_begin(
            kind, batch_key, len(ids) + len(items))
        if mode == "reused":
            return jsonify({"status": "ok", "task": task, "reused": True})
        if mode == "busy":
            return jsonify({"status": "error", "busy": True, "task": task,
                            "message": "已有其他批次的恢复任务正在执行"}), 409
        try:
            threading.Thread(target=_trash_restore_run,
                             args=(task["id"], kind, ids, items),
                             daemon=True).start()
        except Exception as e:
            err = f"无法启动后台任务：{str(e).splitlines()[0]}"
            _trash_restore_finish(task["id"], error=err)
            return jsonify({"status": "error", "error": err}), 500
        return jsonify({"status": "ok", "task": _trash_restore_snapshot()})

    @app.route("/api/library/trash/purge", methods=["POST"])
    def api_library_trash_purge():
        """**彻底删除**回收站内容: 卸载 DB 记录 + 文件送 **Windows 电脑回收站** + 日志留痕。

        body: {"ids": [...]}、{"items": [{"artwork_id","page_num"}, ...]} 或 {"all": true}
        这是最深的一层删除 —— 但即使在这一层, 文件也只是进电脑回收站(可还原),
        并且操作日志有留痕。顺序铁律: **先取路径 → 送回收站 → 再删 DB 记录**
        (删完就查不到路径了, server 层为这个顺序踩过坑)。
        """
        data = request.get_json(silent=True) or {}
        ids = [str(x) for x in (data.get("ids") or []) if str(x)]
        items = data.get("items") or []
        if data.get("all"):
            with _db() as db:
                ids = [str(r["artwork_id"]) for r in db.conn.execute(
                    "SELECT artwork_id FROM artworks WHERE trashed_at IS NOT NULL").fetchall()]
                items = [{"artwork_id": str(r["artwork_id"]), "page_num": int(r["page_num"])}
                         for r in db.conn.execute(
                             "SELECT p.artwork_id, p.page_num FROM pages p "
                             "WHERE p.trashed_at IS NOT NULL AND NOT EXISTS "
                             "(SELECT 1 FROM artworks a WHERE a.artwork_id=p.artwork_id "
                             " AND a.trashed_at IS NOT NULL)").fetchall()]
        if not ids and not items:
            return jsonify({"status": "ok", "deleted": 0, "recycled": 0})
        label_txt = _labels_inline(ids[:50])
        with _db() as db:
            ra = db.purge_trashed_artworks(ids) if ids else {"rel_paths": [], "deleted": 0}
            rp = db.purge_trashed_pages(items) if items else {"rel_paths": [], "deleted": 0}
        rel_paths = list(ra.get("rel_paths", [])) + list(rp.get("rel_paths", []))
        # ② 文件送 Windows 电脑回收站 (可还原) —— 失败只报告, DB 已卸载不再回滚
        abs_paths = [str(_trash_abs(r)) for r in rel_paths]
        recycled, recycle_bad = _recycle_files(abs_paths)
        # ③ 清理空的回收站子目录 (搬空了就别留一堆空文件夹)
        try:
            for d in sorted(_trash_root().rglob("*"), reverse=True):
                if d.is_dir() and not any(d.iterdir()):
                    d.rmdir()
        except Exception:
            pass
        n = int(ra.get("deleted", 0)) + int(rp.get("deleted", 0))
        if n:
            audit_log.record("delete", "彻底删除（已送电脑回收站）",
                             f"彻底删除 {ra.get('deleted', 0)} 个作品 / "
                             f"{rp.get('deleted', 0)} 张图片"
                             + (f"：{label_txt}" if label_txt else "")
                             + (f"；文件已送电脑回收站 {recycled} 个"
                                if recycled else "；磁盘无对应文件")
                             + (f"；送回收站失败 {len(recycle_bad)} 个"
                                if recycle_bad else ""),
                             n, ids=ids or None)
        return jsonify({"status": "ok", "deleted": n, "recycled": recycled,
                        "recycle_failed": [Path(x).name for x in recycle_bad][:5]})

    @app.route("/api/library/merge-pages", methods=["POST"])
    def api_library_merge_pages():
        """批量把选中的图片页合并为同一个作品（图片视图批量操作）。
        body: {"items": [{"artwork_id", "page_num"}, ...]（至少 2 张）,
               "target": "existing"|"new", "target_id": "...", "title": "..."}
        已有作品 → 页码追加到末尾; 新建作品 → 页码从 0 重排。
        图片文件移入目标作品目录但**保留原文件名**(同名才加 (2)), 不改写成 {ID}_p{n}
        —— 图片名归用户/来源, 内部 ID 只在数据库里管 (2026-09-13 定案)。"""
        data = request.get_json(silent=True) or {}
        items = data.get("items") or []
        if not isinstance(items, list) or len(items) < 2:
            return jsonify({"status": "error", "message": "至少选择 2 张图片才能合并"}), 400
        target = str(data.get("target") or "new")
        img_root_p = Path(paths.user_data(_config["paths"]["img_subdir"]))
        src_aids = list(dict.fromkeys(
            str(it.get("artwork_id")) for it in items
            if isinstance(it, dict) and it.get("artwork_id")))
        src_label = _labels_inline(src_aids, 2)   # 源作品可能被搬空删除 → 合并前先取标签
        try:
            with _db() as db:
                if target == "existing":
                    tid = str(data.get("target_id") or "").strip()
                    if not tid:
                        return jsonify({"status": "error", "message": "请选择要合并到的已有作品"}), 400
                    res = db.merge_pages(items, target_id=tid, img_root=img_root_p)
                else:
                    res = db.merge_pages(items,
                                         title=str(data.get("title") or "").strip() or None,
                                         img_root=img_root_p)
        except ValueError as e:
            return jsonify({"status": "error", "message": str(e)}), 400
        tgt_label = _labels([res["target_id"]]).get(res["target_id"]) or res["target_id"]
        # DB 提交后执行文件移动 (尽力而为; 目标已存在同大小文件则删源)
        moved = 0
        img_root = img_root_p
        for src_rel, dst_rel in res["rel_moves"]:
            try:
                s = Path(img_root) / src_rel
                d = Path(img_root) / dst_rel
                if s.is_file() and s != d:
                    d.parent.mkdir(parents=True, exist_ok=True)
                    if d.exists() and d.is_file() and d.stat().st_size == s.stat().st_size:
                        s.unlink(missing_ok=True)
                    else:
                        s.replace(d)
                    moved += 1
            except Exception:
                continue
        if res["pages_moved"]:
            audit_log.record(
                "update", "合并图片",
                f"把 {res['pages_moved']} 张图片合并为 {tgt_label}；来源：{src_label}"
                + (f"（其中 {len(res['artworks_removed'])} 个原作品已被搬空并删除）"
                   if res["artworks_removed"] else ""),
                res["pages_moved"], ids=[res["target_id"]])
        return jsonify({"status": "ok", "target_id": res["target_id"],
                        "pages_moved": res["pages_moved"],
                        "artworks_removed": res["artworks_removed"],
                        "files_moved": moved})

    @app.route("/api/library/split-pages", methods=["POST"])
    def api_library_split_pages():
        """✂ 把选中的图片页从各自作品拆出, 每张独立成一个新作品（图片视图批量操作）。
        body: {"items": [{"artwork_id", "page_num"}, ...]}（单张也能拆）
        文件不动, 只改数据库归属 —— 拆出的新作品目录 = 原文件所在目录。
        注: 合并时源页记录已搬走, 原归属无法还原, 所以拆出是**新建作品**而非回退。"""
        data = request.get_json(silent=True) or {}
        items = data.get("items") or []
        if not isinstance(items, list) or not items:
            return jsonify({"status": "error", "message": "请先选择要拆分的图片"}), 400
        src_aids = list(dict.fromkeys(
            str(it.get("artwork_id")) for it in items
            if isinstance(it, dict) and it.get("artwork_id")))
        src_label = _labels_inline(src_aids, 2)   # 源作品可能被搬空删除 → 拆分前先取标签
        try:
            with _db() as db:
                res = db.split_pages(items)
        except ValueError as e:
            return jsonify({"status": "error", "message": str(e)}), 400
        if res["pages_moved"]:
            audit_log.record(
                "update", "拆分图片",
                f"从 {src_label} 拆出 {res['pages_moved']} 张图片, 每张独立成新作品"
                + (f"（{len(res['artworks_removed'])} 个原作品已被搬空并删除）"
                   if res["artworks_removed"] else ""),
                res["pages_moved"], ids=res["created"][:5])
        return jsonify({"status": "ok", "created": res["created"],
                        "pages_moved": res["pages_moved"],
                        "artworks_removed": res["artworks_removed"]})

    @app.route("/api/library/reorder-pages", methods=["POST"])
    def api_library_reorder_pages():
        """↔ 调整作品内页序 / 把附加页填进空位 (2026-09-17 需求: 手动认领/自动溯源
        可能把页挂反, 用户要能事后调)。body 二选一:
          {"artwork_id", "order": [旧页码的完整排列]}      如 [2,0,1] → 页号压实成 0..n-1
          {"artwork_id", "assign": [{"old":5,"new":2}, ...]} 点对点改号, 只动点名的页
            —— 有空洞的作品(删过页)也能用 [{A→B},{B→A}] 交换两页; 把「附加页」填进空位
               也只动那一页, 其它页的页号一个都不变 (以前有洞就整体
               拒绝, 于是附加页既不能移动、更不能填洞)。
        DB 重排页号 (md5/origin 跟文件走, total_pages 不动); 规范命名的文件两阶段
        同步重命名, 用户自命名的文件只改库内顺序。

        磁盘改名与改库都在 store.reorder_pages 里完成: **先改名、成功才写库**,
        改名失败会回滚磁盘并抛 ValueError → 这里返回 400, 绝不会出现
        「库改了、盘没改」的分裂状态 (后收紧)。"""
        data = request.get_json(silent=True) or {}
        aid = str(data.get("artwork_id") or "").strip()
        order = data.get("order")
        assign = data.get("assign")
        if not aid:
            return jsonify({"status": "error", "message": "缺少 artwork_id"}), 400
        has_order = isinstance(order, list) and bool(order)
        has_assign = isinstance(assign, list) and bool(assign)
        if not has_order and not has_assign:
            return jsonify({"status": "error",
                            "message": "缺少页序 order（页码数组）或 assign（改号表）"}), 400
        img_root_p = Path(paths.user_data(_config["paths"]["img_subdir"]))
        try:
            with _db() as db:
                res = db.reorder_pages(aid, order if has_order else None,
                                       img_root=img_root_p,
                                       assign=assign if has_assign else None)
        except ValueError as e:
            return jsonify({"status": "error", "message": str(e)}), 400
        tgt_label = _labels([aid]).get(aid) or aid
        seq = " → ".join(f"p{m['old']}→p{m['new']}" for m in res["mapping"]
                         if m["old"] != m["new"]) or "未变动"
        audit_log.record("update", "调整页序",
                         f"{tgt_label}：{seq}"
                         + (f"；同步重命名 {res['files_renamed']} 个文件"
                            if res["files_renamed"] else ""),
                         res["n"], ids=[aid])
        return jsonify({"status": "ok", "artwork_id": aid,
                        "mapping": res["mapping"],
                        "files_renamed": res["files_renamed"]})

    @app.route("/api/library/set-author", methods=["POST"])
    def api_library_set_author():
        """手动批量设置作者: body: {"ids": [...], "author_name": "...", "author_id": "可选pixiv ID"}。
        - 给了纯数字 author_id (pixiv 作者): 直接关联, 有名字一并 upsert。
        - 只给名字 (danbooru/推特等来源、或 pixiv 已注销查无 ID): 建「本地作者」
          (ID=local_<名字哈希>, 不参与 pixiv 联网核对)。
        适用于其他来源文件无作者、或已删除作品作者归属的人工修正。"""
        data = request.get_json(silent=True) or {}
        ids = [str(x) for x in (data.get("ids") or []) if str(x)]
        author_id = str(data.get("author_id") or "").strip()
        author_name = str(data.get("author_name") or "").strip()
        if not ids:
            return jsonify({"status": "error", "message": "缺少作品 ids"}), 400
        with _db() as db:
            if author_id.isdigit():
                aid = author_id
                if author_name:
                    db.upsert_author(aid, author_name)
                else:
                    # 只给了 pixiv 作者 ID: 顺手联网补上现用名 (否则图库显示裸 ID)
                    _fill_author_name_by_id(db, aid)
            elif author_name:
                aid = db.create_or_get_local_author(author_name)
            else:
                return jsonify({"status": "error", "message": "请填写作者名称或 pixiv 作者 ID"}), 400
            updated = db.set_artworks_author(ids, aid)
            row = db.conn.execute(
                "SELECT name FROM authors WHERE author_id=?", (aid,)).fetchone()
            name = row[0] if row else author_name
        if updated:
            audit_log.record("update", "指定作者",
                             f"{updated} 个作品归入作者「{name}」：{_labels_inline(ids)}",
                             updated, ids=ids)
        return jsonify({"status": "ok", "updated": updated,
                        "author_id": aid, "name": name})

    @app.route("/api/library/pixiv-author", methods=["POST"])
    def api_library_pixiv_author():
        """—— 把这个名字/ID 问清楚。

        以前手动填作者时, 库里没有的名字一律建「本地作者」, 没法声明"这是 pixiv 作者"。
        这个接口只查不写, 三种模式:
          {"artwork_id": "12345"}  → 直接问作品页的作者 (最准; 作品是纯数字 pixiv ID 时首选)
          {"author_id": "12345"}   → 按作者 ID 查现用名 (填了 ID 却不知道名字时用)
          {"name": "作者名"}       → 按名字搜 pixiv 作者, 返回候选让用户挑
        前端拿到候选后填成「作者名_作者ID」, 再走原有保存路径 (那条路本来就支持 pixiv 关联)。"""
        data = request.get_json(silent=True) or {}
        art = str(data.get("artwork_id") or "").strip()
        auid = str(data.get("author_id") or "").strip()
        name = str(data.get("name") or "").strip()
        from core.search_client import http_fetch_illust, http_fetch_user_name
        if art.isdigit() or auid.isdigit():
            sess = _pixiv_http_session()
            if sess is None:
                return jsonify({"status": "error",
                                "error": "没有可用的登录凭据，无法联网核实（到「设置」页登录 Pixiv 后再试）"}), 400
            try:
                if art.isdigit():
                    info = http_fetch_illust(sess, art)
                    if not info.author_id:
                        return jsonify({"status": "ok", "source": "artwork", "candidates": []})
                    return jsonify({"status": "ok", "source": "artwork",
                                    "candidates": [{"author_id": str(info.author_id),
                                                    "name": info.author_name or ""}]})
                nm = str(http_fetch_user_name(sess, auid) or "")
                return jsonify({"status": "ok", "source": "author_id",
                                "candidates": [{"author_id": auid, "name": nm}]})
            except Exception as e:
                return jsonify({"status": "error",
                                "error": f"联网查询失败：{str(e).splitlines()[0]}"}), 502
        if not name:
            return jsonify({"status": "error", "error": "请提供作者名 / 作者ID / 作品ID"}), 400
        # 按名字搜 pixiv 作者 (只能走搜索页 DOM, 比 HTTP 直连慢, 前端要显示"查询中…")
        try:
            sc = _get_search_client()
            hits = sc.search_authors(name, limit=8) or []
        except Exception as e:
            return jsonify({"status": "error",
                            "error": f"搜索失败：{str(e).splitlines()[0]}"}), 502
        return jsonify({"status": "ok", "source": "search",
                        "candidates": [{"author_id": str(h.author_id),
                                        "name": h.name or ""} for h in hits]})

    @app.route("/api/library/tags", methods=["POST"])
    def api_library_tags():
        """标签增删改: body: {"artwork_id": "...", "tags": ["a","b"]} 整体替换。"""
        data = request.get_json(silent=True) or {}
        aid = str(data.get("artwork_id") or "")
        tags = [str(t) for t in (data.get("tags") or []) if str(t).strip()]
        if not aid:
            return jsonify({"status": "error", "message": "缺少 artwork_id"}), 400
        with _db() as db:
            db.set_artwork_tags(aid, tags)
        audit_log.record("update", "修改标签",
                         f"{_labels_inline([aid])} 标签改为 {tags if tags else '(清空)'}",
                         1, ids=[aid])
        return jsonify({"status": "ok", "artwork_id": aid, "tags": tags})

    @app.route("/api/library/update", methods=["POST"])
    def api_library_update():
        """编辑作品元数据: 只写入并记录相对当前值真正发生变化的字段。

        body: {"artwork_id", 可选 title/illust_type/is_r18/source/source_url/
        source_author/publish_date/bookmark_count/thumb_url/tags/author_id/author_name/
        merge_author_id/force_new_author}。仍接受完整的旧表单, 相同值会被过滤;
        作者留空=不修改; 明确清空用空串/空数组。"""
        data = request.get_json(silent=True) or {}
        aid = str(data.get("artwork_id") or "")
        if not aid:
            return jsonify({"status": "error", "message": "缺少 artwork_id"}), 400
        author_id = str(data.get("author_id") or "").strip()
        author_name = str(data.get("author_name") or "").strip()
        merge_from = str(data.get("merge_author_id") or "").strip()
        merge_res = None
        files_gathered = 0
        with _db() as db:
            old_meta = db.get_artwork_metadata(aid) or {}
            old_author = str(old_meta.get("author_id") or "")
            old_author_row = db.get_author(old_author) if old_author else None
            old_author_name = str((old_author_row or {}).get("name") or "")
            updates: "dict" = {}
            tags_to_write = None
            changed: "list[str]" = []
            labels: "list[str]" = []

            def mark(key: str) -> None:
                changed.append(key)
                labels.append(_EDIT_FIELD_LABELS.get(key, f"修改{key}"))

            for key in _EDIT_TEXT_FIELDS:
                if key not in data or data.get(key) is None:
                    continue
                new_v = _edit_text(data.get(key))
                old_v = _edit_text(old_meta.get(key))
                if new_v != old_v:
                    updates[key] = new_v
                    mark(key)
            for key in _EDIT_INT_FIELDS:
                if key not in data:
                    continue
                new_v = _edit_int(data.get(key))
                if new_v is None:
                    continue
                old_v = _edit_int(old_meta.get(key))
                if new_v != (0 if old_v is None else old_v):
                    updates[key] = new_v
                    mark(key)
            if "tags" in data and data.get("tags") is not None:
                new_tags = _edit_dedupe_tags(data.get("tags"))
                if _edit_norm_tags(new_tags) != _edit_norm_tags(old_meta.get("tags")):
                    tags_to_write = new_tags
                    mark("tags")

            # 作者: 只有身份/姓名真的变化才走查重、合并、归位与写库。
            author_changed = False
            if author_id:
                if author_id != old_author:
                    author_changed = True
                elif author_id.isdigit() and author_name:
                    author_changed = (_edit_text(author_name).lower()
                                      != _edit_text(old_author_name).lower())
                # 非数字 ID 的姓名以 authors 表为准; 只改输入框文字不算换作者。
            elif author_name:
                author_changed = (_edit_text(author_name).lower()
                                  != _edit_text(old_author_name).lower())
            if author_changed:
                if author_id.isdigit():
                    if author_name:
                        db.upsert_author(author_id, author_name)
                    else:
                        # 只填了 pixiv 作者 ID → 联网补现用名 (否则库里作者名空, 显示裸 ID)
                        _fill_author_name_by_id(db, author_id)
                    new_author = author_id
                elif author_id:
                    # 已存在的自定义作者（local_/foreign_ 等非数字 ID）: 直接用选中身份。
                    row = db.conn.execute(
                        "SELECT 1 FROM authors WHERE author_id=?", (author_id,)).fetchone()
                    if row is None:
                        return jsonify({"status": "error",
                                        "message": f"作者不存在：{author_id}"}), 400
                    new_author = author_id
                else:
                    # 源头查重: 库里已有同名 pixiv 作者时不许默默新建自定义作者。
                    _conf = db.find_author_conflicts(author_name)
                    _pixivs = [c for c in _conf if c["is_pixiv"]]
                    _force_new = bool(data.get("force_new_author"))
                    if _pixivs and not _force_new:
                        return jsonify({
                            "status": "conflict",
                            "message": f"库里已有同名作者：{_pixivs[0]['name']}"
                                       f"（pixiv {_pixivs[0]['author_id']}）",
                            "conflicts": _conf,
                        }), 409
                    new_author = db.ensure_local_author(
                        author_name, force_new=_force_new)
                updates["author_id"] = new_author
                mark("author")
            merge_target = ""
            if author_changed:
                merge_target = str(updates.get("author_id") or "")
            elif merge_from and author_id:
                # 作者关系未变, 但用户明确确认把另一个作者并入当前/指定作者;
                # 仍要校验合并 ID 并执行合并 (T148: 不存在的合并 ID 必须报错)。
                merge_target = author_id
            if merge_from and merge_target and merge_from != merge_target:
                if db.get_author(merge_from) is None:
                    return jsonify({"status": "error",
                                    "message": f"要合并的作者不存在：{merge_from}"}), 400
                merge_res = db.merge_author_into(merge_from, merge_target)
                if merge_res:
                    changed.append("merge_author")
                    labels.append("合并作者")

            if not changed:
                return jsonify({"status": "ok", "unchanged": True,
                                "changed_fields": [], "artwork_id": aid})
            write_fields = dict(updates)
            if tags_to_write is not None:
                write_fields["tags"] = tags_to_write
            db.update_artwork(aid, **write_fields)
            name = None
            if author_changed:
                row = db.conn.execute(
                    "SELECT name FROM authors WHERE author_id=?",
                    (updates["author_id"],)).fetchone()
                name = row[0] if row else author_name
            if merge_res:
                dst_name = str((db.get_author(merge_target) or {}).get("name")
                               or author_name or name or "")
                try:
                    merge_res["folder_renamed"] = _sync_author_folder(
                        db, merge_target, dst_name, old_id=merge_from)
                except Exception:
                    merge_res["folder_renamed"] = 0
                try:
                    _g = _gather_works_into_author_folder(
                        db, merge_res.get("artwork_ids") or [])
                    merge_res["files_gathered"] = int(_g.get("moved") or 0)
                    merge_res["gather_failed"] = _g.get("failed") or []
                except Exception as e:
                    merge_res["files_gathered"] = 0
                    merge_res["gather_failed"] = [f"{type(e).__name__}: {e}"]
            elif author_changed and old_author \
                    and old_author != updates["author_id"]:
                # 只改这一张、不合并: 文件也要跟着新作者走, 不能只改库
                try:
                    _g = _gather_works_into_author_folder(db, [aid])
                    files_gathered = int(_g.get("moved") or 0)
                except Exception:
                    files_gathered = 0
        audit_log.record("update", "编辑作品",
                         f"{_labels_inline([aid])} 实际改动: {'、'.join(labels)}"
                         + (f"（合并作者 {merge_from} → {merge_target}）"
                            if merge_res else ""),
                         1, ids=[aid])
        scopes = ["artworks", "pages", "facets", "stats", "search", "ops"]
        if author_changed or merge_res:
            scopes.append("authors")
        mark_dirty(*scopes, ids=[aid])
        out = {"status": "ok", "changed_fields": changed}
        if author_changed:
            # 回 author_id: 前端据此说明"已关联到 pixiv 作者 ID"(名字可能还没联网补上)
            out["name"] = name
            out["author_id"] = updates.get("author_id")
        if merge_res:
            out["merged"] = merge_res
        if files_gathered:
            out["files_gathered"] = files_gathered
        return jsonify(out)

    @app.route("/api/library/batch-update", methods=["POST"])
    def api_library_batch_update():
        """批量编辑选中作品: body: {"ids": [...], 仅提交要改的字段:
        "illust_type"/"is_r18"/"source", "author_id"/"author_name",
        "tags"[list] + "tag_mode": "replace"(默认)|"append"|"clear"}。
        未提供的字段不动 (前端每个字段带「修改」勾选)。"""
        data = request.get_json(silent=True) or {}
        ids = [str(x) for x in (data.get("ids") or []) if str(x)]
        if not ids:
            return jsonify({"status": "error", "message": "缺少作品 ids"}), 400
        fields = {}
        if data.get("illust_type") not in (None, ""):
            fields["illust_type"] = int(data["illust_type"])
        if data.get("is_r18") not in (None, ""):
            fields["is_r18"] = int(data["is_r18"])
        if data.get("source"):
            fields["source"] = str(data["source"])
        author_id = str(data.get("author_id") or "").strip()
        author_name = str(data.get("author_name") or "").strip()
        tags = data.get("tags")
        tag_mode = str(data.get("tag_mode") or "replace")
        retry_placement = bool(data.get("retry_placement"))
        expected_by_id = {}
        if retry_placement:
            raw_expected = data.get("expected_items")
            if not isinstance(raw_expected, list) or not raw_expected:
                return jsonify({"status": "error",
                                "message": "重试归位需要失败项快照，请重新选择"}), 400
            for x in raw_expected:
                if not isinstance(x, dict):
                    continue
                eid = str(x.get("artwork_id") or "")
                if eid:
                    expected_by_id[eid] = x
            if not expected_by_id:
                return jsonify({"status": "error",
                                "message": "重试归位需要失败项快照，请重新选择"}), 400
        placement = None
        active_ids = list(ids)
        with _db() as db:
            if author_id.isdigit():
                if author_name:
                    db.upsert_author(author_id, author_name)
                else:
                    _fill_author_name_by_id(db, author_id)
                fields["author_id"] = author_id
            elif author_id:
                # 批量编辑同样要认已存在的自定义作者 ID（不能只认数字或名字）
                row = db.conn.execute(
                    "SELECT 1 FROM authors WHERE author_id=?", (author_id,)).fetchone()
                if row is None:
                    return jsonify({"status": "error",
                                    "message": f"作者不存在：{author_id}"}), 400
                fields["author_id"] = author_id
            elif author_name:
                # 批量编辑同样源头查重（显式 force_new_author 才允许同名新建）
                _conf = db.find_author_conflicts(author_name)
                _pixivs = [c for c in _conf if c["is_pixiv"]]
                _force_new = bool(data.get("force_new_author"))
                if _pixivs and not _force_new:
                    return jsonify({
                        "status": "conflict",
                        "message": f"库里已有同名作者：{_pixivs[0]['name']}"
                                   f"（pixiv {_pixivs[0]['author_id']}）",
                        "conflicts": _conf,
                    }), 409
                fields["author_id"] = db.ensure_local_author(
                    author_name, force_new=_force_new)
            author_target = str(fields.pop("author_id", "") or "")
            if retry_placement and not author_target:
                return jsonify({"status": "error",
                                "message": "重试归位需要 author_id"}), 400
            # 开始写入前按当前状态排除已回收作品；原字段与文件保持不动
            ph = ",".join("?" * len(ids))
            rows = db.conn.execute(
                f"SELECT artwork_id, trashed_at FROM artworks WHERE artwork_id IN ({ph})",
                ids).fetchall()
            trashed = {str(r["artwork_id"]) for r in rows if r["trashed_at"]}
            exist = {str(r["artwork_id"]) for r in rows}
            active_ids = [wid for wid in ids if wid in exist and wid not in trashed]
            # 标签三策略: 替换 / 追加(去重) / 清空
            if tags is not None or tag_mode == "clear":
                tag_list = [str(t).strip() for t in (tags or []) if str(t).strip()]
                for wid in active_ids:
                    if tag_mode == "clear":
                        db.update_artwork(wid, tags=[])
                    elif tag_mode == "append":
                        base = db.get_artwork_tag_names(wid)
                        db.update_artwork(wid, tags=list(dict.fromkeys(base + tag_list)))
                    else:
                        db.update_artwork(wid, tags=tag_list)
            # 非作者字段沿用既有批量写入；作者字段走逐作品归位，避免只改库不搬文件
            if fields and active_ids:
                db.batch_update_artworks(active_ids, **fields)
            if author_target:
                img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
                placement = _batch_author_place(
                    db, img_root, ids, author_target,
                    retry=retry_placement, expected_by_id=expected_by_id)
            name = None
            if author_target:
                row = db.conn.execute(
                    "SELECT name FROM authors WHERE author_id=?", (author_target,)).fetchone()
                name = row[0] if row else author_name
        changed = list(fields)
        if author_target:
            changed.append("author_id")
        if tags is not None or tag_mode == "clear":
            changed.append("tags")
        other_changed = bool(fields) or tags is not None or tag_mode == "clear"
        if placement and not other_changed:
            updated = int(placement.get("author_updated") or 0)
        else:
            updated = len(active_ids)
        _place_note = ""
        if placement:
            c = placement.get("counts") or {}
            _place_note = (f"；作者更新{placement.get('author_updated', 0)}"
                           f"/归位 已归位{c.get('moved', 0)}/无需{c.get('already', 0)}"
                           f"/仅登记{c.get('not_downloaded', 0)}/跳过{c.get('skipped', 0)}"
                           f"/已回收{c.get('reclaimed', 0)}"
                           f"/状态变化{c.get('stale', 0)}"
                           f"/失败{c.get('failed', 0) + c.get('unrecovered', 0)}")
        audit_log.record("update", "批量编辑",
                         f"批量修改 {updated} 个作品的字段: {', '.join(changed) or '(无)'}"
                         f"{_place_note}；{_labels_inline(ids)}",
                         updated, ids=ids)
        out = {"status": "ok", "updated": updated, "name": name}
        if placement is not None:
            out["placement"] = placement
            out["author_updated"] = int(placement.get("author_updated") or 0)
        return jsonify(out)

    @app.route("/api/library/complement", methods=["POST"])
    def api_library_complement():
        """手动触发「补全缺元数据作品」。

        2026-09-15 审计: 旧实现自带一个**无锁**后台线程, 可与启动时的自动补全
        `_kick_metadata_fill` 并发 (同一批作品两路 fetch + 写库)。两者本来就是同一件事,
        现统一委托给 `_kick_metadata_fill` —— 共用 `_meta_fill_state` 单飞,
        自动/手动/并发点击都只会串行跑一轮。"""
        data = request.get_json(silent=True) or {}
        limit = int(data.get("limit", 50))
        if _meta_fill_state["running"]:
            return jsonify({"status": "running",
                            "error": "已有元数据补全任务进行中，请等待完成"}), 409
        _kick_metadata_fill(limit=limit)
        return jsonify({"status": "started", "count": 0})

    # ==================================================================
    # 🩺 体检 (原「一键自检」) —— 拆成 6 个可独立运行的步骤
    #   公共设施 (_CHECK_STEPS / _check_state / _journal_*) 定义在文件头部。
    #   这里只放: 各步骤实现 + 进度上报 + 汇总报告 + 忽略机制 + 任务续跑接口。
    # ==================================================================
    def _ck_img_root() -> Path:
        return Path(paths.user_data(_config["paths"]["img_subdir"]))

    def _ck_progress(step: str, done: int, total: int, current: str = "") -> None:
        """上报进度: 内存给前端轮询, 同时写进任务记录 —— 用户要的「看得到详细进度」。"""
        prev = dict(_check_state.get("progress") or {})
        prog = {"step": step, "done": int(done), "total": int(total), "current": current,
                "started_at": (prev.get("started_at") if prev.get("step") == step
                               else time.time())}
        _check_state["progress"] = prog
        key = _check_state.get("journal_key")
        if key:
            try:
                _journal_write(key, "running", progress=prog)
            except Exception:
                pass

    # ---------- ① 磁盘对账 ----------
    def _ck_sync_corrupt_report(files: "list[str]") -> None:
        """把本步校验出的损坏文件**当场**写进报告 (报告里能直接看到是哪个文件)。

        为什么必须由 ① 自己写: 图片损坏只有这一步校验得了 (它真去 PIL 开图, 是最重的 I/O),
        而报告一直是「⑥ 复检报告」在生成 —— 于是**单跑 ①** 时用户只看到一个「损坏 1」的数字,
        翻遍报告也查不到是哪个文件。
        口径: 谁校验得了谁负责维护报告里的 corrupt 组 —— 先删掉报告里全部旧的 corrupt
        条目 (已经修好的自动消失, 不留清不掉的幽灵条目), 再写入这次的**真实**清单。
        """
        try:
            _ck_load_report_from_disk()          # 内存里没有就先从盘读回上一版
        except Exception:
            pass
        rep_d = _check_state.get("report")
        if not isinstance(rep_d, dict):
            rep_d = {"time": _now_str(), "suspicious": [], "todos": [], "ignored": 0}
            _check_state["report"] = rep_d
        # 相对路径 → 作品ID: 报告里那条「♻ 重下修复」要按作品重下 (与 ⑥ 同一套映射)
        aid_of_rel: "dict[str, str]" = {}
        try:
            with _db() as db:
                for pr in db.conn.execute(
                        "SELECT artwork_id, local_path FROM pages "
                        "WHERE local_path IS NOT NULL AND local_path <> ''"):
                    aid_of_rel[str(pr[1]).replace("\\", "/")] = str(pr[0])
        except Exception:
            pass
        img_root = _ck_img_root()
        for bucket in ("suspicious", "todos"):
            rep_d[bucket] = [x for x in (rep_d.get(bucket) or [])
                             if str((x or {}).get("type") or "") != "corrupt"]
        for cf in files:
            path_s = str(cf)
            try:
                rel = Path(path_s).resolve().relative_to(Path(img_root).resolve()).as_posix()
            except Exception:
                rel = ""
            extra = {"path": path_s}
            aid = aid_of_rel.get(rel, "")
            if aid:
                extra["artwork_id"] = aid
            rep_d["suspicious"].append(dict(
                type="corrupt", ref=path_s,
                text=f"图片文件损坏，无法打开：{path_s}", **extra))
        # 本步真校验过损坏 → 报告里那句「这一次没有校验图片损坏」就不该再出现
        rep_d["corrupt_verified"] = True
        _save_self_check_compat()

    def _ck_step_inspect(ctx: dict) -> dict:
        """第 5 项「检查全部」: 只读扫描磁盘/数据库并统计待办。

        不调用任何修复动作: 不回填指纹、不重指路径、不补登记、不联网、不移动文件。
        产出的 rec / 待补资料 / 整理计划交给 ⑥ 汇总成报告; 修复由报告上的分组动作启动。
        根目录不可访问或子目录读不了时, 任务以失败结束 (状态=检查未完成), 但已确认的
        发现与未扫范围仍写进报告, 原有登记保持不动。"""
        _ck_progress("inspect", 0, 2, "扫描磁盘与数据库…")
        img_root = _ck_img_root()
        with _db() as db:
            rec = db.reconcile_output(img_root, verify_corrupt=True, write=False)
        ctx["rec"] = rec
        ctx["corrupt_keep"] = list(getattr(rec, "corrupt_files", None) or [])
        ctx["inspect"] = True
        ctx["scan_incomplete"] = bool(getattr(rec, "scan_incomplete", False))
        ctx["unreadable_dirs"] = list(getattr(rec, "unreadable_dirs", []) or [])
        root_ok = bool(getattr(rec, "root_available", True))
        scope_ok = root_ok and not ctx["scan_incomplete"]
        if scope_ok:
            # 只读对账完整覆盖「缺失/损坏/空夹/重复」→ ⑥ 才可据此判定已解决项
            ctx.setdefault("_ran", set()).add("reconcile")
        if not root_ok:
            ctx["skip_report"] = True   # 不跑报告复核, 上一份报告保留
            raise RuntimeError("图库不可用：磁盘未连接或图库目录无法访问")
        _ck_progress("inspect", 1, 2, "检查待补资料与待整理目录…")
        with _db() as db:
            # 第 5 项返修: 列表与总数用同一口径; 列表不再截断到 500
            meta_ids = db.works_missing_metadata(limit=100000)
            meta_total = db.count_works_missing_metadata()
            plans = _tidy_build_plans(db, img_root)
        ctx["metadata_missing_ids"] = meta_ids
        ctx["metadata_missing_total"] = meta_total
        ctx["tidy_plans"] = plans
        _ck_progress("inspect", 2, 2, "")
        if not scope_ok:
            raise RuntimeError(
                f"有 {len(ctx['unreadable_dirs'])} 个目录/文件无法读取，检查范围不完整")
        return {"scanned": int(getattr(rec, "scanned_images", 0) or 0),
                "missing": len(rec.missing_ids or []),
                "corrupt": len(ctx["corrupt_keep"]),
                "new_files": int(getattr(rec, "new_pages_linked", 0) or 0),
                "relinked": int(getattr(rec, "pages_relinked", 0) or 0),
                "metadata_missing": meta_total, "tidy": len(plans)}

    def _ck_step_reconcile(ctx: dict) -> dict:
        """扫描磁盘↔数据库一致性, 并校验图片能否打开 (最重的磁盘 I/O, 只读＋路径自愈)。

        这一步只做"核对与自愈": 不整理文件、不联网, 所以随时可中断且无害。"""
        _ck_progress("reconcile", 0, 1, "读取磁盘与数据库…")
        img_root = _ck_img_root()
        with _db() as db:
            rec = db.reconcile_output(img_root, verify_corrupt=True)
        ctx["rec"] = rec
        ctx["corrupt_keep"] = list(getattr(rec, "corrupt_files", None) or [])
        _ck_sync_corrupt_report(ctx["corrupt_keep"])
        _ck_progress("reconcile", 1, 1, "")
        return {"scanned": int(getattr(rec, "scanned_images", 0) or 0),
                "new_pages_linked": int(getattr(rec, "new_pages_linked", 0) or 0),
                "paths_relinked": int(getattr(rec, "pages_relinked", 0) or 0),
                "missing": len(rec.missing_ids or []),
                "corrupt": len(ctx["corrupt_keep"]),
                "empty_dirs": len(rec.empty_dirs or [])}

    # ---------- ② 离线清理 ----------
    def _ck_step_offline(ctx: dict) -> dict:
        """纯本地数据整理 (毫秒级, 不联网不动磁盘文件): 全是"改了就对"的事。

        旧实现把它夹在磁盘对账和联网之间, 一旦后面某步崩了, 这步的成果也一起没了。"""
        img_root = _ck_img_root()
        out: dict = {}
        phases = 7

        def _ph(i: int, txt: str) -> None:
            _ck_progress("offline", i, phases, txt)

        with _db() as db:
            _ph(0, "补作者名…")
            out["authors_adopted"] = _adopt_authors_from_folders(db, img_root)
            _ph(1, "登记其他来源文件…")
            disk_rels = [p.relative_to(img_root).as_posix() for p in img_root.rglob("*")
                         if p.is_file() and p.suffix.lower() in _TIDY_IMG_EXT]
            out["foreign_registered"] = db.register_foreign_files(
                db.foreign_unregistered_files(disk_rels), img_root=img_root)
            _ph(2, "来源细分…")
            out["sources_refined"] = db.refresh_foreign_sources()
            _ph(3, "清理孤儿数据…")
            orph = db.cleanup_orphans() or {}
            out["orphans_removed"] = sum(int(v) for v in orph.values())
            _ph(4, "修复无意义标题…")
            out["titles_repaired"] = db.repair_id_titles()
            _ph(5, "纠正合并产物身份 merged_ → ext_…")
            out["reidentified"] = len(db.reidentify_merged_external())
            _ph(6, "统一时间戳格式…")
            # 历史上几处写歪的 ISO 串(带 'T'/微秒)会让「按修改时间」排序错乱 ——
            # 带 'T' 的行字符串比较永远排最前 (几条旧记录一直顶在最前)
            out["timestamps_fixed"] = db.normalize_all_timestamps()
        _ck_progress("offline", phases, phases, "")
        return out

    # ---------- ③ 作者改名同步 ----------
    def _ck_step_authors(ctx: dict) -> dict:
        """联网核对作者现用名与存续状态 (每位作者一次 HTTP 请求)。

        旧实现把它塞在联网补元数据里, 于是"只是想补几个作品的标题"也要等几百位作者
        逐个核完 (每次还 sleep 0.5s)。现在拆开: 不想等就不跑这一步。"""
        out = {"checked": 0, "renamed": 0, "skipped": ""}
        try:
            from utils.sec import load_cookies_smart
            from core.search_client import build_pixiv_http_session
            ck = load_cookies_smart(str(_cookies_path()), upgrade=False)
            if not ck:
                out["skipped"] = "未检测到登录凭据，已跳过（到「设置」页登录后再跑这项）"
                return out
            _acc = _load_account()
            sess = build_pixiv_http_session(ck, str((_acc or {}).get("user_id") or ""))
        except Exception as e:
            out["skipped"] = f"登录态不可用，已跳过：{str(e).splitlines()[0]}"
            return out
        with _db() as db:
            total = int(db.conn.execute(
                "SELECT COUNT(*) FROM authors WHERE author_id GLOB '[0-9]*'"
            ).fetchone()[0])
        out["checked"] = total
        if not total:
            out["skipped"] = "库里还没有 pixiv 作者"
            return out
        _ck_progress("authors", 0, total, "")
        with _db() as db:
            out["renamed"] = _refresh_author_names(
                db, sess, _reporter(),
                progress_cb=lambda i, t, name: _ck_progress("authors", i, t, name))
        return out

    def _ck_metadata_ids() -> list[str]:
        """联网补全名单 = 缺元数据的 pixiv 作品 + authors 表缺行的 pixiv 作品
        + 图库根目录散落的 pixiv 命名图所属作品。

        **一律只保留纯数字 ID**  非 pixiv 作品(ext_/merged_)在 pixiv 上
        没有页面, 去问必然 404 —— 旧实现把它们也塞进来, 于是报告里永远挂着
        「元数据补全失败」这种补不回来的假问题。"""
        img_root = _ck_img_root()
        loose_aids: list[str] = []
        for p in img_root.iterdir():
            if p.is_file() and p.suffix.lower() in _TIDY_IMG_EXT:
                nkey = pixiv_natural_key(p.name)
                if nkey:
                    loose_aids.append(str(nkey[0]))
        with _db() as db:
            missing = [str(x) for x in db.works_missing_metadata(limit=100)]
            need_author = [str(r["artwork_id"]) for r in db.conn.execute(
                """SELECT a.artwork_id FROM artworks a
                   LEFT JOIN authors au ON a.author_id=au.author_id
                   WHERE a.author_id IS NOT NULL AND a.author_id != ''
                     AND au.author_id IS NULL""")]
        return [a for a in dict.fromkeys(missing + need_author + loose_aids)
                if a.isdigit()]

    # ---------- ④ 联网补元数据 ----------
    def _ck_step_metadata(ctx: dict) -> dict:
        """逐个作品抓标题/标签/封面/作者 (最慢的一步), 带 x/y 详细进度。

        只处理 pixiv 作品; 未登录直接给出提示并跳过 (不傻跑几百个超时);
        连续失败 5 次熔断 (网络/登录异常时不再耗下去)。被中断后重跑本步即可接着补 ——
        已补全的作品不会再进名单。"""
        out = {"filled": 0, "failed": 0, "deleted_marked": 0, "skipped": ""}
        if _meta_fill_state.get("running"):
            out["skipped"] = "已有「补全元数据」任务在跑，等它结束再跑这项"
            return out
        ids = _ck_metadata_ids()
        if not ids:
            out["skipped"] = "没有需要联网补全的 pixiv 作品"
            return out
        sc = _get_search_client()
        try:
            sc.driver.set_page_load_timeout(20)
        except Exception:
            pass
        try:
            online = bool(sc.ensure_login() and sc.fetch_logged_in_user())
        except Exception:
            online = False
        if not online:
            out["skipped"] = "未检测到有效登录态，已跳过（到「设置」页登录后再跑这项）"
            ctx.setdefault("metadata_alerts", []).append(
                "未登录或登录态已失效：联网补元数据已跳过，登录后单独跑这项即可自动补全")
            return out
        _ck_progress("metadata", 0, len(ids), "")
        fail_streak = 0
        for i, aid in enumerate(ids, 1):
            if _quitting or _cancel_event.is_set():
                out["skipped"] = f"被中断（已完成 {i - 1}/{len(ids)}，重跑本项即可接着补）"
                ctx.setdefault("metadata_alerts", []).append(out["skipped"])
                break
            _ck_progress("metadata", i - 1, len(ids), f"#{aid}")
            try:
                art = sc.fetch_artwork(aid, allow_dom_fallback=False)
                fail_streak = 0
                with _db() as db:
                    db.change_work_status(
                        aid, WSt.NOT_YET, title=art.title,
                        author_id=art.author_id or None,
                        illust_type=art.illust_type.value,
                        tags=list(art.tags), publish_date=art.publish_date,
                        is_r18=art.is_r18,
                        thumb_url=(art.image_urls or [None])[0])
                    if art.author_id and art.author_name:
                        db.upsert_author(art.author_id,
                                         _readable_author_name(db, art.author_id,
                                                               art.author_name))
                out["filled"] += 1
            except Exception as e:
                msg = str(e).splitlines()[0]
                if ("不存在" in msg or "找不到" in msg or "已删除" in msg):
                    # 作品页确认失效 → 客观事实落字段 (自动退出补全队列, 不再当"可疑项"挂着)
                    try:
                        with _db() as db:
                            db.mark_artwork_deleted(aid, True)
                        out["deleted_marked"] += 1
                    except Exception:
                        pass
                    continue
                out["failed"] += 1
                ctx.setdefault("metadata_failed_ids", []).append(str(aid))
                fail_streak += 1
                if fail_streak >= 5:
                    out["skipped"] = (f"连续失败 {fail_streak} 次（疑似网络/登录异常），"
                                      f"已提前结束（完成 {i}/{len(ids)}）")
                    ctx.setdefault("metadata_alerts", []).append(out["skipped"])
                    break
        _ck_progress("metadata", out["filled"] + out["failed"], len(ids), "")
        return out

    # ---------- ⑤ 文件整理 ----------
    def _ck_step_organize(ctx: dict) -> dict:
        """散落图归位 + 作者文件夹校正 + 历史文件名规范化 (唯一会移动磁盘文件的步骤)。

        所以它单独成项: 不放心的可以不跑; 跑之前/之后各步的结果都还在。"""
        import shutil as _shutil
        rep = _reporter()
        img_root = _ck_img_root()
        out = {"organized": 0, "legacy_renamed": 0, "relinked": 0}
        out["organized"] += _organize_loose_images(img_root)
        _ck_progress("organize", 0, 1, "校正作者文件夹…")

        # 5b 作者文件夹校正: 放错文件夹的图, 按 DB 里的作者移到正确文件夹
        with _db() as db:
            rows = db.conn.execute(
                """SELECT a.artwork_id AS aid, a.author_id AS author_id, au.name AS name
                     FROM artworks a LEFT JOIN authors au ON a.author_id=au.author_id
                    WHERE a.author_id IS NOT NULL AND a.author_id != ''""").fetchall()
            author_map = {str(r["aid"]): (str(r["author_id"]), r["name"] or "")
                          for r in rows}
            # 规范夹名 (与一键整理同一套, 2026-09-21 治本): 在连接有效期内算好循环里直接用。
            # 以前这里用「删掉非法字符」拼夹名, 与一键整理的「非法字符→下划线」对不上,
            # 结果同一位作者被摆成两个夹 (实测: 作者甲/作者乙)。
            folder_of = {aid: _author_folder_name(db, aid, nm)
                         for aid, (_a, nm) in author_map.items() if nm}
        dirs = [d for d in sorted(list(img_root.iterdir())) if d.is_dir()]
        for _di, author_dir in enumerate(dirs, 1):
            _ck_progress("organize", _di, len(dirs) + 1, author_dir.name)
            parts = author_dir.name.rsplit("_", 1)
            if len(parts) != 2 or not parts[1].isdigit():
                continue                      # 非「名字_ID」标准命名, 不动
            folder_aid = parts[1]
            for img_file in sorted(list(author_dir.iterdir())):
                if not (img_file.is_file()
                        and img_file.suffix.lower() in _TIDY_IMG_EXT):
                    continue
                m = re.search(r'(\d+)_p\d+', img_file.name)
                if not m:
                    continue
                entry = author_map.get(m.group(1))
                if not entry or not entry[0] or not entry[1]:
                    continue                  # DB 也不知道作者是谁
                db_aid, db_name = entry
                if db_aid == folder_aid:
                    continue                  # 放对了
                target_dir = img_root / folder_of[db_aid]
                target_dir.mkdir(parents=True, exist_ok=True)
                target = target_dir / img_file.name
                if target.exists():
                    try:
                        if target.stat().st_size == img_file.stat().st_size:
                            img_file.unlink()
                            out["organized"] += 1
                    except OSError:
                        pass
                    continue
                _shutil.move(str(img_file), str(target))
                out["organized"] += 1
                rep.log(f"🩺 校正: {img_file.name} {author_dir.name} → {target_dir.name}")

        # 5c 历史文件名规范化: 剥掉旧版反搜加的 "(识别ID)" 前缀。
        #   旧 bug: 这里引用了未定义的 `_km`, 一旦命中就抛 NameError 把整个自检打断
        #   (同类的还有未导入的 `_shutil`); 现在用从文件名解析出的主体 ID 判作者是否已验证。
        _ck_progress("organize", len(dirs) + 1, len(dirs) + 1, "历史文件名规范化…")
        legacy_re = re.compile(r'^\((\d+)\)(.+\.(?:jpg|jpeg|png|webp|gif))$', re.IGNORECASE)
        for f in sorted(img_root.rglob('*')):
            if not (f.is_file() and f.suffix.lower() in _TIDY_IMG_EXT):
                continue
            lm = legacy_re.match(f.name)
            if not lm:
                continue
            bracket_id, rest_name = lm.group(1), lm.group(2)
            nkey = pixiv_natural_key(rest_name)
            if not nkey:
                continue
            try:
                with _db() as db:
                    ok = db.conn.execute(
                        "SELECT 1 FROM artworks WHERE artwork_id=? "
                        "AND author_id IS NOT NULL AND author_id != '' LIMIT 1",
                        (str(nkey[0]),)).fetchone()
                if not ok:
                    # 主体作品作者未验证 → 改名有风险, 留给人工确认 (进报告)
                    ctx.setdefault("legacy_pending", []).append(
                        {"name": f.name, "bracket_id": bracket_id,
                         "subject": str(nkey[0])})
                    continue
                target = f.with_name(rest_name)
                if target.exists():
                    try:
                        if target.stat().st_size == f.stat().st_size:
                            f.unlink()        # 同内容副本
                    except OSError:
                        continue
                else:
                    try:
                        from utils.hashutil import md5_of as _md5_of
                        with _db() as db:
                            db.reverse_search_put(
                                f.name, _md5_of(str(f)), 0.0, "LegacyFilename",
                                hit_artwork_id=bracket_id,
                                raw_json=json.dumps(
                                    {"canonical_artwork_id": str(nkey[0])},
                                    ensure_ascii=False))
                    except Exception:
                        pass
                    _shutil.move(str(f), str(target))
                out["legacy_renamed"] += 1
                rep.log(f"🩺 规范化历史文件名: {f.name} → {rest_name}")
            except Exception as oe:
                rep.warn(f"🩺 规范化 {f.name} 失败: {str(oe).splitlines()[0]}")

        # 挪/改名后再对账, 让 pages 路径凭 MD5 自愈到新位置
        if out["organized"] or out["legacy_renamed"]:
            with _db() as db:
                rec = db.reconcile_output(img_root, verify_corrupt=False)
            out["relinked"] = int(getattr(rec, "pages_relinked", 0) or 0)
        return out

    # ---------- ⑥ 复检报告 ----------
    #   条目分类 (分开显示):
    #     可疑项 = 系统异常, 通常能自动/一键修 (文件损坏/丢失/重复/数据存疑/空夹);
    #     待办项 = 需人工决策的 (缺作者名要指定或反搜; 散落图要识别来源)。
    #   旧实现混在一起, 于是"待办"永远挂在"可疑"里, 数字看着永远不降。
    _CK_SUSPICIOUS = {"corrupt", "missing_file", "duplicate", "legacy_name",
                      "empty_dir", "sync_pending"}
    # 其余类型 (no_author / loose_image / metadata_failed …) 一律进「待办项」
    # 两个桶的判据 = **谁能修** (不是严重程度): 可疑项=系统异常、有现成的一键处理;
    # 待办项=缺信息、只能人工补。前端标题就按这个写。
    _ck_reverify_state = {"at": 0.0}      # GET 报告时顺手本地复核的节流时间戳

    # 本步 = **复检上一版报告** (, 原先是"顺带汇总"):
    #   "每个部分在检测到问题时不应该直接加入报告吗? 这个部分应该把现有的汇总报告重新检查一遍,
    #    看看问题是否还在, 已经解决了就清理掉, 或者看看问题是不是变化了。"
    # 于是: ① 从对账/DB/磁盘现场**重新推导**本次事实(=重新检查); ② 与上一版逐条 diff:
    #   已解决 → 清理(并列出让用户看见); 仍存在 → 保留但用最新事实刷新文案(变了就看得出来);
    #   新增 → 并入; ③ **本次没条件复检的**(对应来源步骤没跑) → 保留并标注, 绝不误清。
    # 为什么 ③ 必须有: 单跑本步时 ④ 的"联网补全失败"、⑤ 的"历史文件名存疑"都拿不到,
    #   若把它们当成"已解决"清掉, 用户会以为问题消失了 —— 那是骗人, 比不报更糟。
    _CK_FRESH_ALWAYS = {"loose_image", "no_author", "metadata_missing",
                        "tidy_plan", "sync_pending", "scan_incomplete"}
    _CK_FRESH_BY_STEP = {"reconcile": {"missing_file", "empty_dir", "duplicate"},
                         "organize": {"legacy_name"},
                         "metadata": {"metadata_failed"}}

    def _ck_item_digest(it: dict) -> str:
        """条目"问题内容"的指纹 (只看类型/标识/人读文案)。
        上下两版同一条目的指纹不同 → 说明"问题变了"(文案里的数量/路径/标签会跟着变)。"""
        return "|".join(str(it.get(k) or "") for k in ("type", "ref", "text"))

    def _ck_step_report(ctx: dict) -> dict:
        """复检上一版报告: 已解决清掉 / 变化的更新 / 仍存在的保留 / 未复检的如实标注。

        顺带把本次**所有步骤新发现**的问题并进报告 —— 所以"每个部分发现问题就直接进报告"
        这条本来就有 (本步从各步产物 + DB + 磁盘现场重新推导), 只是过去没跟上一版对账。
        """
        img_root = _ck_img_root()
        light = False
        rec = ctx.get("rec")
        if rec is None:
            # 单跑本步时没有对账结果 → 现场轻扫一次 (不校验损坏, 快)。
            # 损坏校验只属于「① 磁盘对账」, 所以这里要如实标注"没校验过损坏",
            # 否则用户会以为"可疑 0 项 = 一切正常"。
            with _db() as db:
                rec = db.reconcile_output(img_root, verify_corrupt=False, write=False)
            ctx["rec"] = rec
            light = True
        keep_corrupt = ctx.get("corrupt_keep")
        verified_corrupt = keep_corrupt is not None      # ① 跑过了才算真校验过损坏
        if keep_corrupt is None:
            keep_corrupt = list(getattr(rec, "corrupt_files", None) or [])
        root_ok = bool(getattr(rec, "root_available", True))
        scan_incomplete = bool(getattr(rec, "scan_incomplete", False))
        scope_ok = root_ok and not scan_incomplete
        unreadable = list(getattr(rec, "unreadable_dirs", []) or [])
        if not root_ok:
            # 第 5 项复验 ①: 根目录不可用时不重算报告, 上一份可查看的报告原样保留
            raise RuntimeError("图库不可用：跳过报告复核，保留上一份报告")
        with _db() as db:
            rows = db.list_recent_artworks(limit=100000)
            row_of = {str(r["artwork_id"]): r for r in rows}
            # 已失效作品不进「缺作者名」待办: 作品页都没了, 作者补不回来
            no_author = [r for r in rows
                         if not r.get("author_name") and not r.get("deleted_at")]
            na_ids = [str(r["artwork_id"]) for r in no_author[:50]]
            ids_with_local: "set[str]" = set()
            if na_ids:
                ph = ",".join("?" * len(na_ids))
                for pr in db.conn.execute(
                        f"SELECT DISTINCT artwork_id FROM pages WHERE artwork_id IN ({ph}) "
                        f"AND local_path IS NOT NULL AND local_path <> ''", na_ids):
                    ids_with_local.add(str(pr[0]))
            dismissed = db.dismissed_keys()
            # 「损坏文件」在报告里也要能一键「♻ 重下修复」→ 顺手建 相对路径→作品ID 的映射
            # (corrupt_files 是绝对路径; pages.local_path 是相对路径)
            aid_of_rel: "dict[str, str]" = {}
            try:
                for _pr in db.conn.execute(
                        "SELECT artwork_id, local_path FROM pages "
                        "WHERE local_path IS NOT NULL AND local_path <> ''"):
                    aid_of_rel[str(_pr[1]).replace("\\", "/")] = str(_pr[0])
            except Exception:
                pass

        items: list[dict] = []

        def _add(kind: str, ref: str, text: str, **extra):
            items.append(dict(type=kind, ref=str(ref), text=text, **extra))

        # 第 5 项返修 ②: 扫描范围不完整时明确标注, 不把「没扫到」当成「没有问题」
        if not root_ok:
            _add("scan_incomplete", "root",
                 "图库目录不可访问：本次未检查磁盘文件，已有登记保持不变",
                 unreadable_dirs=[])
        elif scan_incomplete:
            _add("scan_incomplete", f"dirs:{len(unreadable)}",
                 f"有 {len(unreadable)} 个目录/文件无法读取，本次检查范围不完整；"
                 f"这些范围保留原登记、暂不判定缺失",
                 unreadable_dirs=unreadable[:50])

        for aid in (rec.missing_ids or []):
            _add("missing_file", str(aid),
                 f"{_artwork_label(row_of.get(str(aid)), str(aid))}"
                 f" 数据库有记录，但磁盘上的图片文件已丢失", artwork_id=str(aid))
        for cf in keep_corrupt:
            # 尽量把损坏文件对回所属作品 → 报告里能直接「♻ 重下修复」(拿官方源覆盖坏的这张)
            _cfs = str(cf)
            _rel = ""
            try:
                _rel = Path(_cfs).resolve().relative_to(img_root.resolve()).as_posix()
            except Exception:
                _rel = ""
            _aid_c = aid_of_rel.get(_rel, "")
            _extra = {"path": _cfs}
            if _aid_c:
                _extra["artwork_id"] = _aid_c
            _add("corrupt", _cfs, f"图片文件损坏，无法打开：{_cfs}", **_extra)
        for ed in (rec.empty_dirs or []):
            _add("empty_dir", str(ed), f"空文件夹（可删）：{ed}", path=str(ed))
        for dup in (getattr(rec, "duplicates", None) or []):
            paths_ = dup.get("paths") or []
            aid = dup.get("artwork_id") or "?"
            page = dup.get("page")
            who = f"作品 {aid}" + (f" 第 {int(page)+1} 页" if page is not None else "")
            _add("duplicate", str(dup.get("md5") or (paths_[0] if paths_ else aid)),
                 f"{who} 有 {len(paths_)} 份重复副本：" + "；".join(paths_),
                 md5=dup.get("md5"), paths=paths_)
        if root_ok:
            for p in sorted(img_root.iterdir()):
                if p.is_file() and p.suffix.lower() in _TIDY_IMG_EXT:
                    _add("loose_image", p.name,
                         f"未整理图片「{p.name}」：无法确定作者（可到反搜页识别后自动归档）",
                         name=p.name)
        for lp in (ctx.get("legacy_pending") or []):
            _add("legacy_name", str(lp.get("name")),
                 f"历史反搜文件「{lp.get('name')}」带存疑前缀 ({lp.get('bracket_id')})，"
                 f"但主体作品 {lp.get('subject')} 尚未验证作者，暂不自动改名",
                 name=lp.get("name"))
        for r in no_author[:50]:
            _add("no_author", str(r["artwork_id"]),
                 f"{_artwork_label(r, str(r['artwork_id']))}"
                 f" 仍缺作者名（文件夹名里读不到，联网也补不到）",
                 artwork_id=str(r["artwork_id"]),
                 label=_artwork_label(r, str(r["artwork_id"])),
                 has_local=str(r["artwork_id"]) in ids_with_local)
        # 联网补全失败: 只可能是 pixiv 作品 (非 pixiv 已不进该队列)
        for mf in (ctx.get("metadata_failed_ids") or []):
            _add("metadata_failed", str(mf),
                 f"作品 {mf} 元数据补全失败（作品可能受限，或需重新登录后再试）",
                 artwork_id=str(mf))
        for i, alert in enumerate(ctx.get("metadata_alerts") or []):
            _add("metadata_failed", f"alert:{i}", str(alert))

        # 待补资料 (第 5 项): 缺标题/标签/封面/ai_type 的 pixiv 作品, 本地即可判定;
        # 真正联网补全由报告上的「补全资料」动作启动, 检查本身不联网。
        # 第 5 项返修 ③: 列表与总数用同一口径; 列表不再截断到 500, 保证末尾条目也能查看。
        meta_total = ctx.get("metadata_missing_total")
        meta_ids = ctx.get("metadata_missing_ids")
        if meta_ids is None or meta_total is None:
            with _db() as db:
                meta_ids = db.works_missing_metadata(limit=100000)
                meta_total = db.count_works_missing_metadata()
        for aid in meta_ids:
            _add("metadata_missing", str(aid),
                 f"作品 {aid} 缺少标题/标签/封面等资料（可联网补全）",
                 artwork_id=str(aid))
        # 待整理目录: 复用一键整理的只读预览 (只算计划, 不移动任何文件)
        plans = ctx.get("tidy_plans")
        if plans is None and root_ok:
            with _db() as db:
                plans = _tidy_build_plans(db, img_root)
        _plan_label = {"move": "移动", "rename": "文件夹改名", "filrename": "文件改名",
                       "categorize": "归类待确认", "rmdir": "清理空文件夹"}
        for pl in (plans or [])[:100]:
            ptype = str(pl.get("type") or "")
            files = list(pl.get("files") or [])
            _add("tidy_plan",
                 f"tidy:{ptype}:{pl.get('from')}:{pl.get('to')}",
                 f"{_plan_label.get(ptype, '整理')}：「{pl.get('from')}」"
                 f"→「{pl.get('to')}」（{len(files)} 个文件）",
                 plan_type=ptype, files=files[:50],
                 plan_from=pl.get("from") or "", plan_to=pl.get("to") or "",
                 reason=pl.get("reason") or "",
                 plan_conflict=bool(pl.get("conflict")))
        # 只读检查才会出现「磁盘新增/移动尚未写库」; 修复流程的 ① 已经当场写入。
        if ctx.get("inspect") and scope_ok:
            _new_n = int(getattr(rec, "new_pages_linked", 0) or 0)
            _rel_n = int(getattr(rec, "pages_relinked", 0) or 0)
            if _new_n or _rel_n:
                _add("sync_pending", f"sync:{_new_n}:{_rel_n}",
                     f"磁盘发现 {_new_n} 张新图片、{_rel_n} 个路径变化尚未写入索引",
                     new_files=_new_n, relinked=_rel_n)

        kept = [it for it in items if (it["type"], it["ref"]) not in dismissed]

        # ---- 复检: 与上一版报告逐条对账 ----
        # 本次"有条件复检"的类型: 现场重算的恒可; 依赖某步产物的, 看那步这次有没有跑成功。
        ran = set(ctx.get("_ran") or ())
        fresh = set(_CK_FRESH_ALWAYS)
        if scope_ok:
            for step, types in _CK_FRESH_BY_STEP.items():
                if step in ran:
                    fresh |= types
            if light:
                # 单跑本步时自己做了一次轻扫 → 这几类确实是"本次核对过"的
                fresh |= {"missing_file", "empty_dir", "duplicate"}
            if verified_corrupt:
                fresh.add("corrupt")
        else:
            # 第 5 项返修 ②: 范围不完整时, 磁盘相关类型一律不判"已解决",
            # 上一版条目原样保留; 只复核 DB 本地就能确认的缺作者/缺资料。
            fresh -= {"loose_image", "tidy_plan", "sync_pending"}
        prev = (list((_check_state.get("report") or {}).get("suspicious") or [])
                + list((_check_state.get("report") or {}).get("todos") or []))
        prev_map = {(str(x.get("type") or ""), str(x.get("ref") or "")): x for x in prev}
        new_map = {(it["type"], it["ref"]): it for it in kept}
        resolved, changed, unverified = [], [], []
        for key, p in prev_map.items():
            ptype = str(p.get("type") or "")
            if ptype not in fresh:
                unverified.append(p)          # 本次没条件复检 → 保留, 绝不算"已解决"
            elif key in new_map:
                if _ck_item_digest(p) != _ck_item_digest(new_map[key]):
                    changed.append({"type": ptype, "ref": key[1],
                                    "was": p.get("text") or "",
                                    "now": new_map[key].get("text") or ""})
            else:
                resolved.append({"type": ptype, "ref": key[1], "text": p.get("text") or ""})
        # 未复检的旧条目照原样留在报告里 (标注来源未跑), 不冒充本次结果
        for p in unverified:
            key = (str(p.get("type") or ""), str(p.get("ref") or ""))
            if key not in new_map and key not in dismissed:
                kept.append(p)
                new_map[key] = p
        added = len([k for k in new_map if k not in prev_map])

        suspicious = [it for it in kept if it["type"] in _CK_SUSPICIOUS]
        todos = [it for it in kept if it["type"] not in _CK_SUSPICIOUS]
        return {"suspicious": len(suspicious), "todos": len(todos),
                "ignored": len(dismissed),
                "resolved": len(resolved), "changed": len(changed),
                "added": added, "unverified": len(unverified),
                # 第 5 项返修 ③: 待补资料完整总数 + 本次实际列出数量
                "metadata_missing_total": int(meta_total or 0),
                "metadata_missing_shown": len(meta_ids or []),
                "_items": kept, "_suspicious": suspicious, "_todos": todos,
                "_resolved": resolved, "_changed": changed,
                # 本次真正复核过的**来源步骤** (不含 ⑥ 自己 —— 它是执行者不是来源)。
                # 由本步在执行时如实上报, 别在 _ck_run 里取 (那时 'report' 已被加进去了)。
                "_steps_ran": sorted(ran),
                "_corrupt_verified": bool(verified_corrupt and scope_ok)}

    _CK_FN = {"inspect": _ck_step_inspect,
              "reconcile": _ck_step_reconcile, "offline": _ck_step_offline,
              "authors": _ck_step_authors, "metadata": _ck_step_metadata,
              "organize": _ck_step_organize, "report": _ck_step_report}

    def _check_summary_text(name: str, res: dict) -> str:
        keys = {"reconcile": ("scanned", "new_pages_linked", "paths_relinked",
                              "missing", "corrupt"),
                "offline": ("authors_adopted", "foreign_registered", "orphans_removed",
                            "titles_repaired", "reidentified", "timestamps_fixed"),
                "authors": ("checked", "renamed"),
                "metadata": ("filled", "failed", "deleted_marked"),
                "organize": ("organized", "legacy_renamed", "relinked"),
                "report": ("suspicious", "todos", "resolved", "changed",
                           "added", "unverified", "ignored")}.get(name, ())
        parts = [f"{k}={res.get(k)}" for k in keys if res.get(k)]
        return "，".join(parts) or "完成"

    def _save_self_check_compat() -> None:
        """把报告写成旧的 self_check.json 结构, 让老入口/审批窗口继续可用。

        2026-09-18 修正: `suspicious` **不再**把 todos 拼进来 —— 老写法里同一件作品
        会在 `suspicious` 与 `todos` 各存一份(重复), 用户看文件/报告时以为"同一条出现两次";
        而且只在 `suspicious` 里删掉的条目会被 `todos` 那份又合并回来(见 self-check-dismiss)。
        读回侧 (`_ck_load_report_from_disk`) 本就同时吃两个字段并按 (type,ref) 去重, 不受影响。
        """
        rep = _check_state.get("report") or {}
        last_fixed = (_check_state.get("last_run") or {}).get("fixed") or {}
        if not last_fixed:
            # 从盘里读回的报告没有 last_run → 保住文件里原本的 fixed, 别把这份摘要清空
            last_fixed = (_ck_read_legacy_result() or {}).get("fixed") or {}
        last = _check_state.get("last_run") or {}
        run_ok = bool(rep.get("run_ok", True)) if rep else bool(last.get("ok", True))
        root_avail = bool(rep.get("root_available", True)) if rep \
            else bool(last.get("root_available", True))
        scan_inc = bool(rep.get("scan_incomplete", False)) if rep \
            else bool(last.get("scan_incomplete", False))
        legacy = {"time": rep.get("time"),
                  "fixed": last_fixed,
                  "suspicious": list(rep.get("suspicious") or []),
                  "todos": list(rep.get("todos") or []),
                  "ignored": rep.get("ignored", 0),
                  # 复检结论也落盘: 重启后仍能看到"上次清掉了哪些已解决的"
                  "recheck": rep.get("recheck") or {},
                  "bar_dismissed": rep.get("bar_dismissed") or "",
                  # 第 5 项: 重启后仍能区分「成功/未完成」与未扫描范围、待补资料总数
                  "run_ok": run_ok,
                  "scan_incomplete": scan_inc,
                  "root_available": root_avail,
                  "unreadable_dirs": list(rep.get("unreadable_dirs") or [])[:200],
                  "metadata_missing_total": int(rep.get("metadata_missing_total") or 0),
                  # 第 5 项复验 ②: 最近一次尝试 (含失败原因/时间) 与最近一次完整成功
                  "last_run": dict(last) or None,
                  "last_success": (dict(_check_state.get("last_success") or {}) or None)}
        _self_check_state["result"] = legacy
        try:
            Path(paths.data_root()).joinpath("self_check.json").write_text(
                json.dumps(legacy, ensure_ascii=False, indent=1), encoding="utf-8")
        except Exception:
            pass

    def _ck_legacy_drop(kind: str, ref: str, *, artwork_id: str = "") -> int:
        """从落盘的旧结构报告里删掉一条 (内存 + 文件同步), 返回删了几处。

        **两个字段都要删** (`suspicious` 与 `todos`) —— 
        「体检的条目处理完了还一直显示」, 根因就是老版只删了 `suspicious`: 老写法把
        todos 也拼进了 suspicious, 于是同一个条目在 `todos` 里还有一份, 重启读盘时
        (`_ck_load_report_from_disk` 合并两个字段) 又被合并回来, 看着就像"根本删不掉"。
        """
        res = _ck_read_legacy_result()
        if not isinstance(res, dict):
            return 0
        dropped = 0
        for key in ("suspicious", "todos"):
            arr = res.get(key)
            if not isinstance(arr, list):
                continue
            keep = [x for x in arr
                    if not (isinstance(x, dict)
                            and x.get("type") == kind
                            and (str(x.get("ref")) == ref
                                 or (artwork_id and str(x.get("artwork_id")) == artwork_id)))]
            dropped += len(arr) - len(keep)
            res[key] = keep
        _self_check_state["result"] = res
        try:
            Path(paths.data_root()).joinpath("self_check.json").write_text(
                json.dumps(res, ensure_ascii=False, indent=1), encoding="utf-8")
        except Exception:
            pass
        return dropped

    def _ck_reverify_local(force: bool = False) -> int:
        """打开体检相关界面时顺手做的**本地轻量复核**: 把已经解决的条目从报告里清掉。

        体检条目处理完了还一直显示: 报告是上次体检的快照, 只有再跑
        一次才刷新 —— 但「缺作者名 / 缺文件 / 空夹 / 散落图 / 损坏图(文件已删)」这几类
        **本地就能判定**, 没必要让用户为了消掉一条去跑一整轮体检。
        只判能现场判的类型; `legacy_name / metadata_failed` 需要重跑对应步骤,
        一律保持原样 —— **绝不误清**(宁可多留, 不可假报"已解决")。
        「损坏图」是 2026-09-21 加进来的, 且**只判文件存在性**: 见 `_ck_item_gone` 里那段注释。
        节流 60s: 这个函数挂在 GET 报告上, 不能每次轮询都全库扫。
        """
        rep = _check_state.get("report")
        if not isinstance(rep, dict) or not rep:
            return 0
        now = time.time()
        if not force and (now - float(_ck_reverify_state.get("at") or 0)) < 60.0:
            return 0
        _ck_reverify_state["at"] = now
        img_root = _ck_img_root()
        removed = 0
        try:
            with _db() as db:
                for bucket in ("suspicious", "todos"):
                    keep = []
                    for it in (rep.get(bucket) or []):
                        if isinstance(it, dict) and _ck_item_gone(it, db, img_root):
                            removed += 1
                            continue
                        keep.append(it)
                    rep[bucket] = keep
        except Exception:
            return 0
        if removed:
            from datetime import datetime as _dt
            rk = dict(rep.get("recheck") or {})
            rk["auto_resolved"] = int(rk.get("auto_resolved") or 0) + removed
            rk["auto_at"] = _dt.now().strftime("%Y-%m-%d %H:%M:%S")
            rep["recheck"] = rk
            _save_self_check_compat()
            _reporter().log(f"🩺 体检报告顺手复核: 清掉 {removed} 条已解决的条目")
        return removed

    def _ck_item_gone(it: dict, db, img_root: Path) -> bool:
        """条目描述的问题**现在**是否已经不存在了 (True=可清掉)。

        判不了的类型一律 False (保持原样): 宁可在报告里多留一条, 也绝不假报"已解决"。"""
        t = str(it.get("type") or "")
        if t == "no_author":
            aid = str(it.get("artwork_id") or it.get("ref") or "")
            if not aid:
                return False
            row = db.conn.execute(
                """SELECT a.trashed_at, a.deleted_at, au.name AS author_name
                     FROM artworks a
                LEFT JOIN authors au ON a.author_id = au.author_id
                    WHERE a.artwork_id = ?""", (aid,)).fetchone()
            if row is None:
                return True                      # 作品记录都没了 → 这个问题不存在了
            if row["trashed_at"] or row["deleted_at"]:
                return True                      # 已删除/已失效的作品不该再占用待办
            return bool(str(row["author_name"] or "").strip())
        if t == "missing_file":
            aid = str(it.get("artwork_id") or it.get("ref") or "")
            rows = db.conn.execute(
                "SELECT local_path FROM pages WHERE artwork_id=? "
                "AND local_path IS NOT NULL AND local_path <> ''", (aid,)).fetchall()
            if not rows:
                return True                      # 页记录没了 → 没有"文件丢失"这回事
            return any((img_root / str(r[0])).is_file() for r in rows)   # 文件回来了
        if t == "empty_dir":
            d = Path(str(it.get("path") or it.get("ref") or ""))
            return not d.is_dir() or not _tidy_dir_is_disposable(d)      # 夹没了 / 里面已经有东西
        if t == "corrupt":
            # 「明明把那张损坏图删了, 报告里还在」。
            # **只判文件还在不在**, 不重新校验像素: 文件还在就原样保留 —— 哪怕它其实已经被
            # 修好了, 也不在没重跑①的情况下宣称"损坏已修复"(那才是真的丢信息, 见本函数
            # 顶部那段设计取舍)。文件没了(删掉/移走/进了回收夹) → 这条描述本身不成立 → 清掉。
            #
            # 只认 `path`, **不认 `ref`**: ①/⑥ 写出来的 corrupt 条目一定带 path(绝对路径),
            # 而老报告里那条没标识的 corrupt 在读回来时 ref 会被兜底成 "idx:0" 这种下标
            # 占位符 —— 拿它去 is_file() 必然 False, 会把"判不了"误当成"文件已删"清掉。
            p = str(it.get("path") or "").strip()
            if not p:
                return False                     # 没有真实路径 → 判不了 → 原样保留
            return not Path(p).is_file()
        if t == "loose_image":
            return not (img_root / str(it.get("name") or it.get("ref") or "")).is_file()
        return False

    def _ck_read_legacy_result() -> "dict | None":
        """读落盘的 self_check.json (旧结构)。内存里没有时用它兜底 ——
        页面刷新/服务重启 (以及测试直接塞文件) 时, 老入口仍能拿到上次结果。"""
        res = _self_check_state.get("result")
        if res:
            return res
        try:
            p = Path(paths.data_root()) / "self_check.json"
            if p.is_file():
                res = json.loads(p.read_text(encoding="utf-8"))
                _self_check_state["result"] = res
        except Exception:
            res = None
        return res

    def _ck_load_report_from_disk() -> None:
        """启动时把上次的报告读回内存: 页面刷新/服务重启后仍能看到上次结果并逐条忽略。

        必须同时读 `suspicious` **和** `todos` 两个字段 (按 (type, ref) 去重):
        落盘格式里两个键都可能承载条目 (老版本只写 suspicious; 手写/第三方写的报告
        常把待办放 todos)。2026-09-18 实测踩到: 只读 suspicious 时, 放在 todos 里的
        待办项在重启后凭空消失 —— 叠到"复检"上就更糟: 它会显得"问题自己没了"。
        """
        if _check_state.get("report"):
            return
        try:
            p = Path(paths.data_root()) / "self_check.json"
            if not p.is_file():
                return
            old = json.loads(p.read_text(encoding="utf-8"))
            # 第 5 项复验 ②: 最近一次尝试与最近一次成功也随报告恢复,
            # 否则重启后「检查未完成」会被误判成「有待处理项」。
            if isinstance(old.get("last_run"), dict) and not _check_state.get("last_run"):
                _check_state["last_run"] = old["last_run"]
            if isinstance(old.get("last_success"), dict) \
                    and not _check_state.get("last_success"):
                _check_state["last_success"] = old["last_success"]
            merged: "list[dict]" = []
            seen: "set[tuple]" = set()
            for src in (old.get("suspicious") or []), (old.get("todos") or []):
                for x in src:
                    if not isinstance(x, dict):
                        continue
                    # 先补标识再去重: 旧报告里同类型条目常常都没写 ref,
                    # 直接拿 (type, "") 去重会把第二条起全部当成重复丢掉。
                    if not x.get("ref"):
                        x["ref"] = str(x.get("artwork_id") or x.get("name")
                                       or x.get("path") or x.get("md5")
                                       or f"idx:{len(merged)}")
                    k = (str(x.get("type") or ""), str(x.get("ref") or ""))
                    if k in seen:
                        continue
                    seen.add(k)
                    merged.append(x)
            for i, it in enumerate(merged):
                # 兜底: 理论上上面已补齐, 这里只防手写报告里 ref 是空串
                if not it.get("ref"):
                    it["ref"] = f"idx:{i}"
            _check_state["report"] = {
                "time": old.get("time"),
                "suspicious": [x for x in merged if x.get("type") in _CK_SUSPICIOUS],
                "todos": [x for x in merged if x.get("type") not in _CK_SUSPICIOUS],
                "ignored": old.get("ignored", 0),
                "recheck": old.get("recheck") or {},
                # 用户点过「✕ 不再显示」→ 顶部那条汇总保持隐藏 (下次真跑体检才恢复)
                "bar_dismissed": old.get("bar_dismissed") or "",
                # 第 5 项: 失败/范围不完整/待补资料总数要跟着报告一起恢复
                "run_ok": bool(old.get("run_ok", True)),
                "scan_incomplete": bool(old.get("scan_incomplete", False)),
                "root_available": bool(old.get("root_available", True)),
                "unreadable_dirs": list(old.get("unreadable_dirs") or [])[:200],
                "metadata_missing_total": int(old.get("metadata_missing_total") or 0),
                "from_disk": True,
            }
            _self_check_state["result"] = old
            # 老文件的 layout 可能与内存里规范化后的不一致 —— 老写法把 todos 拼进了
            # suspicious(同一件作品在文件里存了两份)。读回来顺手按新 layout 回写一次,
            # 免得用户/其它读文件的地方看到重复条目 ("同一条出现两次")。
            _rep = _check_state["report"]
            if (list(old.get("suspicious") or []) != list(_rep.get("suspicious") or [])
                    or list(old.get("todos") or []) != list(_rep.get("todos") or [])
                    or "bar_dismissed" not in old):
                _save_self_check_compat()
        except Exception:
            pass

    def _ck_dirty_scopes(name: str) -> tuple:
        """体检某一步改动了哪些数据域 (非 HTTP 触发 → 显式登记, 走同一套事件驱动刷新)。"""
        return {"reconcile": ("artworks", "pages", "facets", "stats"),
                "inspect": ("check",),
                "offline": ("authors", "artworks", "pages", "facets", "stats", "sources"),
                "authors": ("authors", "facets", "stats"),
                "metadata": ("artworks", "authors", "facets", "stats"),
                "organize": ("artworks", "pages", "facets", "stats"),
                "report": ("check",)}.get(name, ())

    def _ck_run(names: "list[str]", ctx: "dict | None" = None,
                key: "str | None" = None) -> dict:
        """依次跑给定步骤。每步独立: 某步异常只记录该步失败, 不拖垮其余步骤
        (旧实现 once error 全盘皆输)。返回各步汇总出来的自动修复计数。"""
        rep = _reporter()
        ctx = ctx if ctx is not None else {}
        fixed: dict = {}
        errors: "list[str]" = []
        batch = len(names) > 1
        key = key or ("check:all" if batch else f"check:{names[0]}")
        _check_state["journal_key"] = key
        _journal_start(key,
                       "🔍 检查全部（只读）" if key == "check:inspect"
                       else ("🧹 体检（全部）" if batch
                             else f"🩺 体检 · {_check_title(names[0])}"),
                       resumable=all(_check_resumable(n) for n in names),
                       steps=list(names))
        ok_all = True
        for i, name in enumerate(names):
            title = _check_title(name)
            if name == "report" and ctx.get("skip_report"):
                # 图库根目录不可用: 跳过报告复核, 上一份可查看的报告原样保留
                rep.log(f"🩺 [体检] {title} 跳过：图库目录不可访问，保留上一份报告")
                _journal_step_done(key, name,
                                   names[i + 1] if i + 1 < len(names) else None)
                _journal_write(key, "running",
                               note=f"{title} 跳过：图库目录不可访问，保留上一份报告")
                continue
            _check_state.update(running=name)
            _ck_progress(name, 0, 0, "")
            rep.log(f"🩺 [体检] {title} …")
            try:
                res = _CK_FN[name](ctx)
                # 「本次复检过哪些来源」= 成功跑完的步骤。⑥ 复检报告靠它判断能不能把
                # 上一版的某条问题判为"已解决"; 失败/没跑的步骤绝不参与判定。
                ctx.setdefault("_ran", set()).add(name)
                summary = {k: v for k, v in res.items() if not k.startswith("_")}
                _check_state["steps"][name] = {
                    "ok": True, "at": _now_str(), "summary": summary, "error": ""}
                if name == "report":
                    _check_state["report"] = {
                        "time": _now_str(),
                        "suspicious": list(res.get("_suspicious") or []),
                        "todos": list(res.get("_todos") or []),
                        "ignored": res.get("ignored", 0),
                        "corrupt_verified": bool(res.get("_corrupt_verified", True)),
                        # 第 5 项: 报告区分「只读检查」与「修复流程」, 并如实记录图库是否可用
                        "mode": "inspect" if ctx.get("inspect") else "repair",
                        "root_available": bool(
                            getattr(ctx.get("rec"), "root_available", True)),
                        # 第 5 项返修: 本次运行是否完整成功 + 扫描范围 + 待补资料总数
                        "run_ok": bool(ok_all),
                        "scan_incomplete": bool(
                            getattr(ctx.get("rec"), "scan_incomplete", False)),
                        "unreadable_dirs": list(
                            getattr(ctx.get("rec"), "unreadable_dirs", []) or [])[:200],
                        "metadata_missing_total": int(
                            res.get("metadata_missing_total") or 0),
                        "metadata_missing_shown": int(
                            res.get("metadata_missing_shown") or 0),
                        # 复检结论 ("已解决的清掉、变了的更新" → 要让他看见结果)
                        "recheck": {
                            "at": _now_str(),
                            "steps_ran": list(res.get("_steps_ran") or []),
                            "resolved": int(res.get("resolved", 0)),
                            "changed": int(res.get("changed", 0)),
                            "added": int(res.get("added", 0)),
                            "unverified": int(res.get("unverified", 0)),
                            "resolved_items": list(res.get("_resolved") or [])[:200],
                            "changed_items": list(res.get("_changed") or [])[:200],
                        },
                    }
                    _save_self_check_compat()
                else:
                    fixed.update({k: v for k, v in res.items()
                                  if isinstance(v, int) and not k.startswith("_")})
                rep.log(f"🩺 [体检] {title} 完成：{_check_summary_text(name, res)}")
                mark_dirty(*_ck_dirty_scopes(name))   # 每步完成各自登记数据域
                _journal_step_done(key, name, names[i + 1] if i + 1 < len(names) else None)
                _journal_write(key, "running",
                               note=f"{title} 完成（{_check_summary_text(name, res)}）")
            except Exception as e:
                ok_all = False
                err = str(e).splitlines()[0]
                errors.append(f"{title}：{err}")
                _check_state["steps"][name] = {
                    "ok": False, "at": _now_str(), "summary": {}, "error": err}
                rep.error(f"🩺 [体检] {title} 出错: {err}")
                _journal_step_done(key, name, names[i + 1] if i + 1 < len(names) else None)
                _journal_write(key, "running", note=f"{title} 出错：{err}")
        _check_state["last_run"] = {
            "steps": list(names), "at": _now_str(), "fixed": fixed,
            "ok": ok_all, "errors": errors,
            # 第 5 项复验 ①: 把本次任务的模式/根目录可用性/扫描范围一起存下来,
            # 状态接口不再在没有报告时默认 root_available=True / mode=""
            "mode": "inspect" if ctx.get("inspect") else "repair",
            "root_available": bool(getattr(ctx.get("rec"), "root_available", True)),
            "scan_incomplete": bool(getattr(ctx.get("rec"), "scan_incomplete", False)),
        }
        if ok_all:
            _check_state["last_success"] = {
                "at": _check_state["last_run"]["at"],
                "mode": "inspect" if ctx.get("inspect") else "repair"}
        _journal_finish(key, ok=ok_all,
                        note="体检完成" if ok_all
                             else "有步骤出错（其余步骤已完成，可单独重跑出错的那项）")
        # 保存本次尝试与最近一次成功: 重启后仍能如实显示「检查未完成」与上次完成时间
        try:
            _save_self_check_compat()
        except Exception:
            pass
        # running 必须等任务记录也写完再清: 否则下一个任务/测试可能抢在前一个线程
        # 收尾前开始, 被它写到错误的 journal 里 (实测顺序跑测试时会偶发)
        _check_state.update(running=None)
        _check_state["progress"] = {}
        return fixed

    def _ck_start_bg(names: "list[str]", key: "str | None" = None,
                     thread_name: str = "check") -> None:
        def _task():
            try:
                _ck_run(names, key=key)
                if len(names) > 1:
                    rep = _check_state.get("report") or {}
                    _reporter().log(
                        f"🩺 体检完成：可疑 {len(rep.get('suspicious') or [])} 项 · "
                        f"待办 {len(rep.get('todos') or [])} 项"
                        f"（已忽略 {rep.get('ignored', 0)} 项）")
            except Exception as e:
                _reporter().error(f"体检异常: {str(e).splitlines()[0]}")
                _check_state.update(running=None, progress={})
        threading.Thread(target=_task, daemon=True, name=thread_name).start()

    # ---------- 体检接口 ----------
    @app.route("/api/library/check", methods=["POST"])
    def api_library_check():
        """体检入口 (第 5 项: 检查与修复分开)。

        body {"inspect": true} → 只读「检查全部」(不改库/不联网/不动文件);
        body {"step": reconcile|offline|authors|metadata|organize|report} 单跑修复步骤;
        body {"all": true} 依次跑全部修复步骤 (保留给修复/兼容调用, 不是默认入口)。"""
        if _check_state.get("running"):
            return jsonify({"status": "error",
                            "error": f"「{_check_title(_check_state['running'])}」正在运行，"
                                     f"请等它结束",
                            "running": _check_state["running"]}), 409
        data = request.get_json(silent=True) or {}
        inspect = bool(data.get("inspect"))
        if inspect:
            names = [_CHECK_INSPECT_NAME, "report"]
        elif data.get("all"):
            names = list(_CHECK_STEP_NAMES)
        else:
            step = str(data.get("step") or "").strip()
            if step not in _CK_FN:
                return jsonify({"status": "error",
                                "error": f"未知的体检项: {step or '(空)'}"}), 400
            names = [step]
        if not data.get("all") and not inspect:
            _check_state["steps"].pop(names[0], None)
        _ck_start_bg(names, key=("check:inspect" if inspect else None))
        return jsonify({"status": "started", "steps": names,
                        "mode": "inspect" if inspect else "repair"})

    @app.route("/api/library/check-status")
    def api_library_check_status():
        """体检面板状态: 每项最近结果 + 当前进度 + 报告计数 + 统一状态口径。"""
        if _check_state.get("report") is None:
            # 重启后先恢复报告/最近一次尝试, 否则会把「检查未完成」误判成「有待处理」
            _ck_load_report_from_disk()
        rep = _check_state.get("report") or {}
        return jsonify({
            "running": _check_state.get("running"),
            "progress": _check_state.get("progress") or {},
            "steps": _check_state.get("steps") or {},
            "outline": [{"name": n, "title": t, "desc": _CHECK_DESC_OF[n]}
                        for n, t, _d in _CHECK_STEPS],
            "last_run": _check_state.get("last_run"),
            "status": _ck_status(),
            "report_count": {"suspicious": len(rep.get("suspicious") or []),
                             "todos": len(rep.get("todos") or []),
                             "ignored": rep.get("ignored", 0),
                             "time": rep.get("time")},
        })

    @app.route("/api/library/check-items")
    def api_library_check_items():
        """按类型分页查看体检报告条目 (第 5 项返修 ③)。

        报告里条目较多时前端只展示前 60 条; 这里提供分页, 保证末尾条目也能查看。"""
        typ = str(request.args.get("type") or "").strip()
        try:
            offset = max(0, int(request.args.get("offset") or 0))
        except (TypeError, ValueError):
            offset = 0
        try:
            limit = min(200, max(1, int(request.args.get("limit") or 100)))
        except (TypeError, ValueError):
            limit = 100
        rep = _check_state.get("report")
        if rep is None:
            _ck_load_report_from_disk()
        rep = _check_state.get("report") or {}
        items = [x for x in (rep.get("suspicious") or []) + (rep.get("todos") or [])
                 if str(x.get("type") or "") == typ]
        return jsonify({"status": "ok", "type": typ, "total": len(items),
                        "offset": offset, "limit": limit,
                        "items": items[offset:offset + limit]})

    @app.route("/api/library/check-report")
    def api_library_check_report():
        """体检报告: 分「🔧 系统异常(可一键修)」与「✋ 缺信息(需人工补齐)」。

        返回前会做一次**本地轻量复核**(节流 60s): 缺作者/缺文件/空夹/散落图这些
        本地就能判定的条目, 已经解决了就顺手清掉 —— 
        「处理完了还一直显示」, 不必为消掉一条去跑一整轮体检。
        """
        rep = _check_state.get("report")
        if rep is None:
            _ck_load_report_from_disk()
        _ck_reverify_local()
        rep = _check_state.get("report")
        with _db() as db:
            ignored = db.dismissed_issues()
        return jsonify({"status": "ok", "report": rep,
                        "ignored_items": ignored,
                        "check_status": _ck_status(),
                        "running": _check_state.get("running")})

    @app.route("/api/library/check-report/dismiss", methods=["POST"])
    def api_library_check_report_dismiss():
        """把图库顶部那条「🩺 上次体检：…」汇总收起来。

        只隐藏**这条汇总提示**(含「查看详情」按钮), 报告本身不删、体检面板照旧能看;
        下次真跑体检时会自动重新显示(新报告不带这个标记)。
        """
        rep = _check_state.get("report")
        if not isinstance(rep, dict):
            return jsonify({"status": "ok", "dismissed": False})
        from datetime import datetime as _dt
        rep["bar_dismissed"] = _dt.now().strftime("%Y-%m-%d %H:%M:%S")
        _save_self_check_compat()
        return jsonify({"status": "ok", "dismissed": True,
                        "at": rep["bar_dismissed"]})

    @app.route("/api/library/check-ignore", methods=["POST"])
    def api_library_check_ignore():
        """忽略 / 恢复一条体检条目 (待办项能"不再提示")。
        body: {kind, ref, undo?: true}"""
        data = request.get_json(silent=True) or {}
        kind = str(data.get("kind") or "").strip()
        ref = str(data.get("ref") or "").strip()
        if not kind or not ref:
            return jsonify({"status": "error", "error": "缺少 kind / ref"}), 400
        undo = bool(data.get("undo"))
        with _db() as db:
            if undo:
                n = db.restore_issue(kind, ref)
            else:
                db.dismiss_issue(kind, ref, str(data.get("note") or ""))
                n = 1
            ignored = db.dismissed_issues()
        # 同步从当前报告里摘掉 (前端不用等下次体检) —— 恢复时条目要等下次体检才重新列出,
        # 但「已忽略 N 项」这个计数当场就能校准, 否则用户看到恢复后数字没变会以为没生效
        rep = _check_state.get("report")
        if isinstance(rep, dict):
            if not undo:
                for bucket in ("suspicious", "todos"):
                    rep[bucket] = [x for x in (rep.get(bucket) or [])
                                   if not (x.get("type") == kind
                                           and str(x.get("ref")) == ref)]
                # 落盘那份也一起摘 (两个字段都摘) —— 否则重启读盘会把它合并回来
                _ck_legacy_drop(kind, ref)
            rep["ignored"] = len(ignored)
        audit_log.record("update", "体检恢复忽略" if undo else "体检忽略",
                         f"{kind} · {ref}", n)
        return jsonify({"status": "ok", "affected": n, "ignored_count": len(ignored),
                        "ignored_items": ignored})

    @app.route("/api/library/check-ignored")
    def api_library_check_ignored():
        """已忽略的体检条目 (可在这里一键恢复显示)。"""
        with _db() as db:
            return jsonify({"status": "ok", "items": db.dismissed_issues()})

    # ---------- 任务运行记录: 异常中断检测 / 续跑 ----------
    @app.route("/api/tasks/interrupted")
    def api_tasks_interrupted():
        """上次异常中断的任务 (进程被守护线程砍断留下的记录), 前端启动时提示是否继续。"""
        items = _journal_pending()
        return jsonify({"status": "ok", "items": items, "count": len(items)})

    @app.route("/api/tasks/resume", methods=["POST"])
    def api_tasks_resume():
        """继续上次中断的任务 (只重跑没跑完的步骤; 每步都幂等, 不会有副作用叠加)。"""
        data = request.get_json(silent=True) or {}
        key = str(data.get("key") or "").strip()
        t = {x["key"]: x for x in _journal_pending()}.get(key)
        if not t:
            return jsonify({"status": "error",
                            "error": "该任务已不在待处理列表（可能已被忽略或已跑完）"}), 400
        if not t.get("resumable"):
            return jsonify({"status": "error",
                            "error": f"「{t.get('title')}」不支持中途接续，请重新运行"}), 400
        if _check_state.get("running"):
            return jsonify({"status": "error", "error": "已有体检任务在跑，请等它结束"}), 409
        remain = [s for s in (t.get("remain") or []) if s in _CK_FN]
        if not remain:
            _journal_ack(key)
            return jsonify({"status": "error", "error": "没有可继续的步骤"}), 400
        _journal_ack(key)          # 先消掉待处理提示, 避免重复弹窗
        _ck_start_bg(remain, key=key, thread_name="check-resume")
        return jsonify({"status": "started", "steps": remain,
                        "title": t.get("title") or "体检"})

    @app.route("/api/tasks/ack", methods=["POST"])
    def api_tasks_ack():
        """用户选择"不继续" → 标记已确认, 不再提示。"""
        data = request.get_json(silent=True) or {}
        key = str(data.get("key") or "").strip()
        if not key:
            return jsonify({"status": "error", "error": "缺少 key"}), 400
        _journal_ack(key)
        return jsonify({"status": "ok", "items": _journal_pending()})

    # ---------- 兼容入口 (旧按钮/旧测试仍在用) ----------
    @app.route("/api/library/self-check", methods=["POST"])
    def api_library_self_check():
        """一键自检 (兼容入口): 第 5 项起等价于只读「检查全部」。

        旧行为会把联网补资料/写库修复/移动文件一起跑; 现在检查与修复分开:
        本入口只扫描与汇总, 修复由报告里的分组动作启动。"""
        if _check_state.get("running"):
            return jsonify({"status": "running", "step": _check_state["running"]})
        _check_state["steps"] = {}
        _ck_start_bg([_CHECK_INSPECT_NAME, "report"], key="check:inspect")
        return jsonify({"status": "started", "mode": "inspect"})

    @app.route("/api/library/self-check-status")
    def api_library_self_check_status():
        """兼容旧轮询: running + 报告 (旧前端靠 !running && result 判断结束)。"""
        return jsonify({"running": bool(_check_state.get("running")),
                        "step": _check_state.get("running"),
                        "progress": _check_state.get("progress") or {},
                        "result": _self_check_state.get("result")})

    @app.route("/api/library/self-check-last")
    def api_library_self_check_last():
        """最近一次体检报告 (含明细), 供随时回看。

        内存里有就用内存的 (最新); 否则读落盘的 self_check.json —— 页面刷新或
        服务重启后仍能看到上次结果。"""
        res = _ck_read_legacy_result()
        return jsonify({"running": bool(_check_state.get("running")), "result": res})

    @app.route("/api/library/self-check-dismiss", methods=["POST"])
    def api_library_self_check_dismiss():
        """审批窗口: 逐条处理完「缺作者名」后, 把它从最近一次报告里去掉。

        等价于「忽略」的旧写法 (内存 + 落盘 self_check.json 同步), 保留兼容旧入口。
        2026-09-18 修: 落盘那份必须**两个字段都删** —— 老写法只删 suspicious, todos 里
        还留着一份, 重启读盘时又合并回来, 用户看到的就是"处理完了这条还在"。
        """
        data = request.get_json(silent=True) or {}
        aid = str(data.get("artwork_id") or "").strip()
        res = _ck_read_legacy_result()
        if not res or not isinstance(res, dict):
            return jsonify({"status": "ok", "removed": 0, "result": res})
        removed = _ck_legacy_drop("no_author", aid, artwork_id=aid) if aid else 0
        rep = _check_state.get("report")
        if isinstance(rep, dict) and aid:
            for bucket in ("suspicious", "todos"):
                rep[bucket] = [
                    x for x in (rep.get(bucket) or [])
                    if not (x.get("type") == "no_author"
                            and (str(x.get("artwork_id")) == aid
                                 or str(x.get("ref")) == aid))
                ]
        return jsonify({"status": "ok", "removed": removed,
                        "result": _ck_read_legacy_result()})

    @app.route("/api/logs/operations")
    def api_logs_operations():
        """📋 操作记录 (审计): 图库/作者的增/改/删历史, 供设置页查看。
        query: limit=200, kind=add|update|delete (空=全部)。"""
        limit = request.args.get("limit", "200")
        try:
            limit = int(limit)
        except (TypeError, ValueError):
            limit = 200
        kind = (request.args.get("kind") or "").strip()
        return jsonify(audit_log.read(limit=limit, kind=kind))

    @app.route("/api/logs/operations/clear", methods=["POST"])
    def api_logs_operations_clear():
        """清空操作记录 (不影响任何图库数据, 只删审计文本)。"""
        return jsonify({"status": "ok", "cleared": audit_log.clear()})

    @app.route("/api/library/dedup", methods=["POST"])
    def api_library_dedup():
        """🧹 清理重复副本: 按 MD5 分组, 每组保留作者文件夹内的一份, 删其余。"""
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
        root_resolved = img_root.resolve()
        removed, kept, groups = [], [], 0
        with _db() as db:
            rec = db.reconcile_output(img_root, verify_corrupt=False)
            for dup in (getattr(rec, "duplicates", None) or []):
                rels = [r for r in (dup.get("paths") or []) if r]
                if len(rels) < 2:
                    continue
                groups += 1

                def _score(rel):
                    # 优先层级深的(在作者文件夹内), 其次路径短的
                    return (-len(Path(rel).parts), len(rel))
                keeper = sorted(rels, key=_score)[0]
                for rel in rels:
                    if rel == keeper:
                        kept.append(rel)
                        continue
                    victim = img_root / rel
                    try:
                        if victim.resolve().is_relative_to(root_resolved):
                            victim.unlink()
                            removed.append(rel)
                    except Exception:
                        pass
            # 删后再对账, 让 DB 状态收敛
            if removed:
                db.reconcile_output(img_root, verify_corrupt=False)
        if removed:
            audit_log.record("delete", "清理重复副本",
                             f"删除 {len(removed)} 个重复副本（{groups} 组，每组保留一份）",
                             len(removed))
        return jsonify({"status": "ok", "groups": groups,
                        "removed": removed, "kept": kept})

    @app.route("/api/library/backup", methods=["POST"])
    def api_library_backup():
        with _db() as db:
            p = db.backup_to_zip()
        return jsonify({"status": "ok", "path": str(p)})

    @app.route("/api/library/tidy/preview", methods=["POST"])
    def api_library_tidy_preview():
        """整理文件夹预览: 扫描图库生成规范化计划 (不移动任何文件)。"""
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
        plans = []
        with _db() as db:
            plans = _tidy_build_plans(db, img_root)
        counts = {
            "rename": sum(1 for p in plans if p["type"] == "rename"),
            "move": sum(1 for p in plans if p["type"] == "move"),
            "categorize": sum(1 for p in plans if p["type"] == "categorize"),
            "filrename": sum(1 for p in plans if p["type"] == "filrename"),
            "rmdir": sum(1 for p in plans if p["type"] == "rmdir"),
            "rmdir_pending": sum(1 for p in plans
                                 if p["type"] == "rmdir" and p.get("planned")),
            "conflict": sum(1 for p in plans if p.get("conflict")),
            "files": sum(len(p["files"]) for p in plans),
            "auto": sum(1 for p in plans if p["auto"]),
            "need_confirm": sum(1 for p in plans if not p["auto"]),
            "total": len(plans),
        }
        return jsonify({"status": "ok", "plans": plans, "counts": counts})

    _tidy_jobs = {}
    _tidy_jobs_lock = threading.Lock()
    _tidy_run_guard = threading.Lock()   # 同一图库同一时间只允许一个整理执行器

    def _tidy_running_job():
        with _tidy_jobs_lock:
            for _j in _tidy_jobs.values():
                if _j.get("state") == "running":
                    return _j
        return None

    def _tidy_after_apply(rep: dict) -> None:
        """整理完成后的收尾: 强制对账 + 审计。同步接口与后台任务共用。"""
        try:
            _cached_reconcile(force=True)
        except Exception:
            pass
        _n = (int(rep.get("renamed", 0) or 0) + int(rep.get("moved", 0) or 0)
              + int(rep.get("filenamed", 0) or 0) + int(rep.get("rmdirs", 0) or 0))
        if _n:
            _fl = rep.get("failed") or []
            _parts = []
            if rep.get("renamed"):
                _parts.append(f"目录规范 {rep['renamed']} 个")
            if rep.get("moved"):
                _parts.append(f"位置规范 {rep['moved']} 张")
            if rep.get("filenamed"):
                _parts.append(f"命名规范 {rep['filenamed']} 个")
            if rep.get("rmdirs"):
                _parts.append(f"清理空夹 {rep['rmdirs']} 个")
            audit_log.record("update", "整理文件夹",
                             "，".join(_parts) + (f"（{len(_fl)} 项失败）" if _fl else ""), _n)

    @app.route("/api/library/tidy/apply", methods=["POST"])
    def api_library_tidy_apply():
        """执行整理计划 (移动+改名+同步 local_path), 随后强制对账。"""
        data = request.get_json(silent=True) or {}
        plan_ids = data.get("plans")  # None = 全部
        expected = data.get("expected") or None   # 预览快照: 内容变了就不执行该项
        running = _tidy_running_job()
        if running:
            return jsonify({"status": "error", "job_id": running["id"],
                            "message": "整理正在执行中，请查看原任务"}), 409
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
        with _tidy_run_guard:
            with _db() as db:
                rep = _tidy_apply_plans(db, img_root, plan_ids, expected)
        _tidy_after_apply(rep)
        return jsonify({"status": "ok", **rep})

    @app.route("/api/library/tidy/apply/job", methods=["POST"])
    def api_library_tidy_apply_job():
        """后台执行整理计划: 前端轮询计数, 避免同步请求看不到进度。"""
        data = request.get_json(silent=True) or {}
        plan_ids = data.get("plans")
        expected = data.get("expected") or None
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
        job_id = uuid.uuid4().hex
        now = time.time()
        with _tidy_jobs_lock:
            for jid, old in list(_tidy_jobs.items()):
                if (old.get("state") != "running"
                        and now - (old.get("finished_at") or now) > 7200):
                    _tidy_jobs.pop(jid, None)
            for old in _tidy_jobs.values():
                if old.get("state") == "running":
                    return jsonify({"status": "ok", "job_id": old["id"],
                                    "reused": True})
            job = {"id": job_id, "state": "running", "stage": "执行整理",
                   "done": 0, "total": 0, "planned": False,
                   "rmdir_done": 0, "rmdir_total": 0,
                   "created_at": now, "finished_at": None,
                   "result": None, "error": None}
            _tidy_jobs[job_id] = job

        def _progress(ev: dict) -> None:
            with _tidy_jobs_lock:
                job["planned"] = True
                if ev.get("rmdir"):
                    job["rmdir_done"] = int(ev.get("done") or 0)
                    job["rmdir_total"] = int(ev.get("total") or 0)
                    job["stage"] = "清理空目录"
                else:
                    job["done"] = int(ev.get("done") or 0)
                    job["total"] = int(ev.get("total") or 0)
                    job["stage"] = "执行整理"

        def _run() -> None:
            try:
                with _tidy_run_guard:
                    with _db() as db:
                        rep = _tidy_apply_plans(db, img_root, plan_ids, expected,
                                                progress_cb=_progress)
                _tidy_after_apply(rep)
                with _tidy_jobs_lock:
                    job["planned"] = True
                    job["result"] = rep
                    job["state"] = "done"
                    job["finished_at"] = time.time()
                    job["done"] = job.get("total") or job.get("done") or 0
                    if job.get("rmdir_total"):
                        job["rmdir_done"] = job["rmdir_total"]
            except Exception as e:
                with _tidy_jobs_lock:
                    job["state"] = "error"
                    job["error"] = str(e) or e.__class__.__name__
                    job["finished_at"] = time.time()

        threading.Thread(target=_run, daemon=True).start()
        return jsonify({"status": "ok", "job_id": job_id})

    @app.route("/api/library/tidy/apply/job/<job_id>", methods=["GET"])
    def api_library_tidy_apply_job_status(job_id):
        with _tidy_jobs_lock:
            job = _tidy_jobs.get(job_id)
            if not job:
                return jsonify({"status": "error",
                                "message": "任务不存在或已过期"}), 404
            return jsonify({"status": "ok", **dict(job)})

    @app.route("/api/tags/categories/<cid>/apply/preview", methods=["POST"])
    def api_tag_category_apply_preview(cid):
        """标签类别应用目录预览：只计算，不移动文件。"""
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
        try:
            with _db() as db:
                data = _tag_category_preview(db, img_root, cid)
        except Exception as e:
            return jsonify({"ok": False, "msg": str(e)}), 400
        return jsonify({"ok": True, **data})

    @app.route("/api/tags/categories/<cid>/apply/job", methods=["POST"])
    def api_tag_category_apply_job(cid):
        """后台执行「应用标签类别目录」，复用整理任务互斥与任务状态。"""
        data = request.get_json(silent=True) or {}
        artwork_ids = [str(x) for x in (data.get("artwork_ids") or []) if str(x)]
        expected = data.get("expected") or []
        if not artwork_ids:
            return jsonify({"status": "error", "message": "请先勾选要移动的作品"}), 400
        if not expected:
            return jsonify({"status": "error",
                            "message": "缺少预览快照，请重新预览"}), 400
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
        job_id = uuid.uuid4().hex
        now = time.time()
        with _tidy_jobs_lock:
            for jid, old in list(_tidy_jobs.items()):
                if (old.get("state") != "running"
                        and now - (old.get("finished_at") or now) > 7200):
                    _tidy_jobs.pop(jid, None)
            for old in _tidy_jobs.values():
                if old.get("state") == "running":
                    return jsonify({"status": "error", "job_id": old["id"],
                                    "message": "已有任务正在执行，请查看原任务"}), 409
            job = {"id": job_id, "state": "running", "kind": "tag_category_apply",
                   "cid": str(cid), "stage": "准备应用目录", "done": 0, "total": 0,
                   "current": "", "created_at": now, "finished_at": None,
                   "result": None, "error": None}
            _tidy_jobs[job_id] = job

        def _progress(ev: dict) -> None:
            with _tidy_jobs_lock:
                job["stage"] = str(ev.get("stage") or job["stage"])
                job["done"] = int(ev.get("done") or 0)
                job["total"] = int(ev.get("total") or 0)
                job["current"] = str(ev.get("current") or "")

        def _run() -> None:
            try:
                with _tidy_run_guard:
                    with _db() as db:
                        rep = _tag_category_apply(
                            db, img_root, cid, artwork_ids, expected,
                            progress_cb=_progress)
                try:
                    _cached_reconcile(force=True)
                except Exception:
                    pass
                try:
                    n = int(rep.get("moved") or 0)
                    if n:
                        audit_log.record(
                            "update", "应用标签类别目录",
                            f"移动 {n} 个作品（{rep.get('moved_files', 0)} 张）",
                            n)
                except Exception:
                    pass
                try:
                    mark_dirty("artworks", "stats", "facets")
                except Exception:
                    pass
                with _tidy_jobs_lock:
                    job["state"] = "done"
                    job["result"] = rep
                    job["finished_at"] = time.time()
                    job["stage"] = "应用完成"
                    if job.get("total"):
                        job["done"] = job["total"]
            except Exception as e:
                with _tidy_jobs_lock:
                    job["state"] = "error"
                    job["error"] = str(e) or e.__class__.__name__
                    job["finished_at"] = time.time()

        threading.Thread(target=_run, daemon=True).start()
        return jsonify({"status": "ok", "job_id": job_id, "state": "running",
                        "stage": "准备应用目录", "done": 0, "total": 0})

    @app.route("/api/tags/categories/<cid>/apply/job/<job_id>", methods=["GET"])
    def api_tag_category_apply_job_status(cid, job_id):
        with _tidy_jobs_lock:
            job = _tidy_jobs.get(job_id)
            if (not job or job.get("kind") != "tag_category_apply"
                    or str(job.get("cid")) != str(cid)):
                return jsonify({"status": "error",
                                "message": "任务不存在或已过期"}), 404
            return jsonify({"status": "ok", **dict(job)})

    @app.route("/api/library/tidy/adopt-claim", methods=["POST"])
    def api_library_tidy_adopt_claim():
        """采纳「文件夹名」作为作者归属 —— 用户在「待确认」清单里判断后的回流写入。
        单向闭环里的唯一写库入口: 只改作品的作者归属; 作者已建档则**不动它的名字**
        (库里的现用名是权威值, 夹名只是用来定位"这个作品属于谁"), 未建档才用夹名建。"""
        data = request.get_json(silent=True) or {}
        artwork_id = str(data.get("artwork_id") or "").strip()
        claim_aid = str(data.get("author_id") or "").strip()
        claim_name = str(data.get("author_name") or "").strip()
        if not artwork_id or not claim_aid.isdigit():
            return jsonify({"status": "error", "message": "缺少作品 ID 或 pixiv 作者 ID"}), 400
        with _db() as db:
            if db.get_author(claim_aid) is None:
                if not claim_name:
                    return jsonify({"status": "error",
                                    "message": "该作者尚未建档且文件夹名里没有可用名字"}), 400
                db.upsert_author(claim_aid, claim_name)
            updated = db.set_artworks_author([artwork_id], claim_aid)
            row = db.conn.execute(
                "SELECT name FROM authors WHERE author_id=?", (claim_aid,)).fetchone()
            name = row[0] if row else claim_name
        if updated:
            audit_log.record("update", "确认作者归属",
                             f"{_labels_inline([artwork_id])} 归入作者「{name}」({claim_aid})",
                             updated, ids=[artwork_id])
        return jsonify({"status": "ok", "updated": updated,
                        "author_id": claim_aid, "name": name})

    # ---------------- 反搜来源 ----------------
    @app.route("/api/reverse/status")
    def api_reverse_status():
        # 待反搜图片放在独立输入目录 (input/), 不和图库 img/ 混放
        # 必须 .resolve: `_rev_resolve_input` 会把候选路径 resolve() 后再判"是否在 input/ 内",
        # 两边形式不一致时(短名 8.3 路径 / 大小写)会被当成"越界"而全部拒绝 ——
        # 2026-09-18 实测就因此把还在收件箱的文件误判成"已不在", 连带把它的失败记录剪掉。
        input_root = Path(paths.user_data(
            _config["paths"].get("input_subdir", "input"))).resolve()
        input_root.mkdir(parents=True, exist_ok=True)
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"])).resolve()
        IMG_EXT = {".jpg", ".jpeg", ".png", ".webp", ".gif"}
        pending = []
        # **递归**列: 之前只扫顶层, 而 SauceNAO 模式把未命中的图挪进了 input/not_found/ →
        # 那些图从待反搜区消失、再也勾不到, 用户以为"卡住了没法处理"。
        # 现在连子目录一起列, 并带 sub 标记, 前端显示成「未找到」并给「手动入库 / 丢弃」出口。
        for p in sorted(input_root.rglob("*")):
            if not (p.is_file() and p.suffix.lower() in IMG_EXT):
                continue
            rel = p.relative_to(input_root).as_posix()
            sub = rel.split("/")[0] if "/" in rel else ""
            pending.append({
                "name": p.name,
                "rel": rel,
                "sub": sub,                      # '' = 顶层; 'not_found' = 上次未识别被挪进来的
                "not_found": sub == "not_found",
                "url": f"/api/local-img?root=input&p={quote(rel)}&thumb=1",
            })
        # 最近一次反搜结果 (由 /api/reverse/run 完成后写入)
        # 先清掉"文件已不在收件箱"的过时条目: 否则入库/丢弃之后, 那些「未识别」失败项
        # 每次刷新又被重建出来, 用户点清空也没用 
        _rev_prune_results(input_root)
        last_result = None
        rp = Path(paths.data_root()) / "reverse_results.json"
        if rp.is_file():
            try:
                last_result = json.loads(rp.read_text(encoding="utf-8"))
            except Exception:
                last_result = None
        return jsonify({
            "scan_dir": str(input_root),
            "image_files": len(pending),
            "pending": pending,
            "last_result": last_result,
            "progress": dict(_REVERSE_PROGRESS),
            "src_search": dict(_SRC_SEARCH),
        })

    def _rev_prune_results(input_root: Path) -> int:
        """清掉「最近一次反搜结果」里**已经不在收件箱**的过时条目 (成功归档的那批除外)。

        手动入库/丢弃之后, 任务表里那些「未识别」失败项**反复出现**,
        点清空也没用 —— 因为任务表是从 `reverse_results.json` 重建的, 而入库/丢弃/清空
        **谁都没动过这个文件**, 于是每次刷新又把那几条捞回来, 还反过来提示"文件仍在待反搜区"
        (实际收件箱早空了)。
        规则: `failed / conflict / skipped / in_library` 这几类本来都对应"文件还在收件箱里等处理",
        文件一旦不在里面了(入库/丢弃/清空/手工搬走), 这条记录就过时 → 删掉;
        `success`(已归档) 是历史记录, 它的文件本来就搬进图库了, 保留。
        返回清掉的条数 (只在真有变化时写盘)。
        """
        rp = Path(paths.data_root()) / "reverse_results.json"
        if not rp.is_file():
            return 0
        try:
            res = json.loads(rp.read_text(encoding="utf-8"))
        except Exception:
            return 0
        if not isinstance(res, dict):
            return 0
        dropped = 0
        for key in ("failed", "conflict", "skipped", "in_library"):
            arr = res.get(key)
            if not isinstance(arr, list):
                continue
            keep = []
            for x in arr:
                name = str(x.get("original_file") or x.get("file") or "") \
                    if isinstance(x, dict) else str(x or "")
                if name and _rev_resolve_input(input_root, name) is None:
                    dropped += 1
                    continue
                keep.append(x)
            res[key] = keep
        if dropped:
            try:
                rp.write_text(json.dumps(res, ensure_ascii=False, indent=1),
                              encoding="utf-8")
            except Exception:
                pass
        return dropped

    def _rev_resolve_input(input_root: Path, rel: str) -> "Path | None":
        """把前端给的"待反搜文件"解析成 input/ 下的真实文件, 含两道护栏:
        ① 只接受 input/ 内部的路径(防 ../ 穿越); ② 裸文件名也允许, 依次在顶层与 not_found/ 找。

        `input_root` 在这里**再 resolve 一次**: 候选路径下面会 resolve 后比 parents, 调用方传进来的
        若是未 resolve 的短名/异形路径, 两边形式不一致 → 全部被误判成"越界"。2026-09-18 实测
        `api_reverse_status` 就漏了 resolve, 把还在收件箱的文件判成"已不在", 剪掉了它的失败记录。
        """
        import os as _os
        try:
            input_root = Path(input_root).resolve()
        except Exception:
            pass
        rel = str(rel or "").replace("\\", "/").strip().lstrip("/")
        if not rel:
            return None
        cands = [rel] if "/" in rel else [rel, f"not_found/{rel}"]
        for c in cands:
            f = (input_root / c)
            try:
                f = f.resolve()
            except Exception:
                continue
            if f != input_root and input_root not in f.parents:
                continue                      # 穿过 input/ 边界 → 拒绝
            if f.is_file():
                return f
        return None

    # ---------------- 📥 反搜收件箱「选中入库」后台任务 ----------------
    # 旧同步接口 /api/reverse/adopt 与新任务接口共用这一套: 扫描阶段锁定本次范围与
    # 文件身份 (size/mtime/ino/dev), 处理阶段逐张重新核验, 每张只在转换/登记/移源结果
    # 全部确认后结算一次。源文件实际移走才进 removed_rels; 移不走则 kept_rels + 原因。
    ADOPT_CAP = 500

    def _adopt_snapshot_locked() -> dict:
        return copy.deepcopy(_ADOPT_TASK)

    def _adopt_event_set(task_id: str) -> None:
        with _ADOPT_TASK_LOCK:
            ev = _ADOPT_TASK_EVENTS.get(task_id)
        if ev is not None:
            ev.set()

    def _adopt_call_hook(phase: str, **info) -> None:
        hook = _ADOPT_TASK_HOOK
        if not hook:
            return
        try:
            hook(phase, info)
        except Exception:
            pass

    def _adopt_identity(f: Path):
        try:
            st = os.stat(str(f))
            ident = {"size": int(st.st_size),
                     "mtime_ns": int(getattr(st, "st_mtime_ns", 0)),
                     "ino": int(getattr(st, "st_ino", 0)),
                     "dev": int(getattr(st, "st_dev", 0))}
            # 令牌 (ChangeTime:USN) 只用于快速判断变化; 权威依据是扫描时记下的内容哈希。
            ident["change_token"] = file_change_token(f)
            try:
                from utils.hashutil import md5_of
                ident["md5"] = md5_of(str(f))
            except Exception:
                ident["md5"] = ""
        except OSError:
            return None
        return ident

    def _adopt_same_identity(a, b) -> bool:
        """扫描时与处理时的身份是否指向同一版内容 (以内容哈希为准)。"""
        if not a or not b:
            return False
        ma = str(a.get("md5") or "")
        mb = str(b.get("md5") or "")
        if ma or mb:
            return bool(ma) and ma == mb
        # 没有内容哈希时两者都无法证明, 一律按「无法核验」处理 (调用方会保留源件)
        return False

    def _adopt_remove_source(src: Path, expected) -> "tuple[str, str]":
        """按扫描身份移除源文件; 返回 (removed|kept|replaced, reason)。

        内容哈希与删除在同一个拒绝写句柄上完成 (见 ``unlink_if_identity``),
        同大小/同时间/同令牌的原地改写也不会误删新文件。"""
        if not expected:
            return ("kept", "无法核验源文件身份，已保留")
        if not str(expected.get("md5") or ""):
            return ("kept", "无法核验文件内容，已保留")
        return _adopt_unlink_identity(str(src), expected)

    def _adopt_registered_identity_ok(rel_img: str, src: Path, img_root: Path,
                                      expect_md5: str = "",
                                      expect_size=None):
        """目标同名文件已登记时, 核验它是不是收件箱这张图的副本。

        优先用转换记录的 source_md5/source_file_size 比源文件; 没有转换记录时用目标
        的 md5/file_size 比源文件。调用方传入扫描时确认的内容哈希/大小时直接用,
        不再二次读源文件 (避免核验前后内容被换)。True=同一张, False=不是/未登记,
        None=无法核验。"""
        from utils.hashutil import md5_of
        try:
            with _db() as db:
                page = db.find_page_by_local_path(rel_img)
                if not page:
                    return False
                conv = db.get_page_conversion(page["artwork_id"], page["page_num"]) or {}
        except Exception:
            return None
        try:
            size = (int(expect_size) if expect_size is not None
                    else src.stat().st_size)
        except (OSError, TypeError, ValueError):
            return None
        scanned = str(expect_md5 or "").strip().lower()

        def _src_md5() -> str:
            return scanned if scanned else md5_of(str(src))

        src_md5 = conv.get("source_md5")
        src_size = conv.get("source_file_size")
        if src_md5:
            try:
                return (str(src_md5) == _src_md5()
                        and (src_size is None or int(src_size) == size))
            except Exception:
                return None
        target = img_root / rel_img
        try:
            target_size = target.stat().st_size
        except OSError:
            return None
        if int(target_size) != int(size):
            return False
        target_md5 = conv.get("md5")
        try:
            if target_md5:
                return str(target_md5) == _src_md5()
            return md5_of(str(target)) == _src_md5()
        except Exception:
            return None

    def _adopt_one(rel: str, src: Path, img_root: Path, dest_dir: Path,
                   auto_png: bool, img_ext: set, expected=None) -> dict:
        """处理一张: 沿用原入库逻辑, 返回统一结果 (不在这里结算计数)。"""
        import shutil as _sh
        from core.image_format import (
            actual_format_info, apply_ingest_format, extension_for_format,
        )
        from utils.hashutil import md5_of
        name = src.name
        if src.suffix.lower() not in img_ext:
            return {"outcome": "skipped", "rel": rel, "file": name,
                    "reason": "不是图片"}
        expect_md5 = str((expected or {}).get("md5") or "").strip().lower()
        expect_size = (expected or {}).get("size")
        if not expect_md5:
            return {"outcome": "skipped", "rel": rel, "file": name,
                    "reason": "无法核验文件内容，已保留（未入库）",
                    "removed": False, "kept": True}
        info = actual_format_info(src)
        fmt = str(info.get("actual_format") or "").lower()
        actual_ext = extension_for_format(fmt, src.suffix.lower())
        static = (fmt in ("jpeg", "webp", "bmp", "tiff")
                  and not info.get("animated"))
        target_ext = ".png" if (auto_png and (static or fmt == "png")) else actual_ext
        target = dest_dir / (src.stem + target_ext)
        # 同名已存在: 绝不覆盖; 同一图的原后缀/真实格式落点都算已存在。
        other_names = {src.name, src.stem + actual_ext, src.stem + target_ext}
        existing = [nm for nm in other_names if (dest_dir / nm).exists()]
        if existing:
            verdict = False
            for nm in existing:
                cand_rel = str((dest_dir / nm).relative_to(img_root)).replace("\\", "/")
                v = _adopt_registered_identity_ok(cand_rel, src, img_root,
                                                  expect_md5, expect_size)
                if v is True:
                    verdict = True
                    break
                if v is None:
                    verdict = None
                    break
            if verdict is True:
                rm, rm_reason = _adopt_remove_source(src, expected)
                if rm == "removed":
                    return {"outcome": "skipped", "rel": rel, "file": name,
                            "reason": "已入库（此前已处理）",
                            "removed": True, "kept": False}
                if rm == "replaced":
                    return {"outcome": "skipped", "rel": rel, "file": name,
                            "reason": "已入库，收件箱同名文件已被替换，已保留",
                            "removed": False, "kept": True}
                return {"outcome": "skipped", "rel": rel, "file": name,
                        "reason": "已入库，收件箱原件仍在（" + (rm_reason or "被占用") + "）",
                        "removed": False, "kept": True}
            if verdict is None:
                return {"outcome": "skipped", "rel": rel, "file": name,
                        "reason": "图库里已有同名文件，但无法核验内容，已保留",
                        "removed": False, "kept": True}
            # 同名但内容不同: 图库保留已入库原图, 收件箱里的新图保留待处理。
            return {"outcome": "skipped", "rel": rel, "file": name,
                    "reason": "图库里已有同名文件（内容不同），已保留",
                    "removed": False, "kept": True}

        # 复制前再确认一次：入库数据必须来自扫描时那一版内容。
        # 用「拒绝写共享」的句柄把源内容复制成临时副本并边复制边算 MD5，
        # 之后所有读取/转换都只碰这份稳定副本，源文件路径此后怎么变都不影响结果。
        _adopt_call_hook("precopy", rel=rel, file=name)
        stage = dest_dir / ".vixiq-adopt-tmp" / uuid.uuid4().hex
        try:
            work = stage / name
            status, why = _copy_if_content(src, work, expected)
            if status != "ok":
                return {"outcome": "skipped", "rel": rel, "file": name,
                        "reason": why or "内容核验失败，已保留（未入库）",
                        "removed": False, "kept": True}
            _adopt_call_hook("postcopy", rel=rel, file=name, work=str(work))
            if md5_of(str(work)) != expect_md5:
                return {"outcome": "skipped", "rel": rel, "file": name,
                        "reason": "源文件内容在复制期间发生变化，已保留（未入库）",
                        "removed": False, "kept": True}
            conv = apply_ingest_format(work, out_path=target, enabled=auto_png,
                                       delete_source=False)
            final_target = target
            convert_failed = None
            if conv.get("ok") and auto_png and not target.exists():
                # 动图/多帧保持原格式: 按实际扩展名复制入库
                fallback = dest_dir / (src.stem + actual_ext)
                if fallback.exists():
                    return {"outcome": "skipped", "rel": rel, "file": name,
                            "reason": "图库里已有同名文件，已保留",
                            "removed": False, "kept": True}
                try:
                    _sh.copy2(str(work), str(fallback))
                except Exception as e:
                    return {"outcome": "failed", "rel": rel, "file": name,
                            "reason": f"复制失败: {e}"}
                final_target = fallback
                conv = dict(conv, current_path=str(fallback))
            if not conv.get("ok"):
                if conv.get("reason") == "unreadable" or not auto_png:
                    return {"outcome": "failed", "rel": rel, "file": name,
                            "reason": conv.get("note") or "图片无法打开"}
                # 可解码但 PNG 编码失败: 回退原格式入库, 并作为附加结果说明原因
                fallback = dest_dir / (src.stem + actual_ext)
                if fallback.exists():
                    return {"outcome": "skipped", "rel": rel, "file": name,
                            "reason": "图库里已有同名文件，已保留",
                            "removed": False, "kept": True}
                try:
                    _sh.copy2(str(work), str(fallback))
                except Exception as e:
                    return {"outcome": "failed", "rel": rel, "file": name,
                            "reason": f"复制失败: {e}"}
                final_target = fallback
                convert_failed = {
                    "file": name,
                    "reason": conv.get("note") or "PNG 转换失败，已保留原格式",
                }
                conv = {"ok": True, "converted": False, "record": False,
                        "current_format": fmt or actual_ext.lstrip("."),
                        "source_format": None, "source_file_size": None,
                        "source_md5": None, "converted_at": None, "note": ""}
            rel_img = str(final_target.relative_to(img_root)).replace("\\", "/")
            try:
                with _db() as db:
                    ext_id = db.register_foreign_file(
                        rel_img, md5=md5_of(str(final_target)),
                        file_size=final_target.stat().st_size)
            except Exception as e:
                # 登记抛异常: 撤掉本次副本, 源图留在收件箱, 重试不被同名挡住
                try:
                    final_target.unlink(missing_ok=True)
                except OSError:
                    pass
                return {"outcome": "failed", "rel": rel, "file": name,
                        "reason": f"登记失败: {e}"}
            if not ext_id:
                # 登记不上 (例如已登记过同一路径) → 把复制进来的副本撤掉, 别留半成品
                try:
                    final_target.unlink(missing_ok=True)
                except OSError:
                    pass
                return {"outcome": "skipped", "rel": rel, "file": name,
                        "reason": "已在图库登记过"}
            try:
                with _db() as db:
                    db.cleanup_orphans()
            except Exception:
                pass
            _adopt_call_hook("preunlink", rel=rel, file=name)
            rm, rm_reason = _adopt_remove_source(src, expected)
            removed = rm == "removed"
            kept = not removed
            if removed:
                keep_reason = ""
            elif rm == "replaced":
                keep_reason = "已入库，收件箱同名文件已被替换，已保留（未移走）"
            else:
                keep_reason = "已入库，收件箱原件仍在" + (
                    f"（{rm_reason}）" if rm_reason else "")
            record = {
                "kind": "imported", "target": str(final_target), "ok": True,
                "converted": bool(conv.get("converted")),
                "record_conversion": bool(conv.get("record")),
                "current_format": conv.get("current_format"),
                "source_format": conv.get("source_format"),
                "source_file_size": conv.get("source_file_size"),
                "source_md5": conv.get("source_md5"),
                "converted_at": conv.get("converted_at"),
            }
            return {"outcome": "imported", "rel": rel, "file": name,
                    "target": rel_img, "removed": removed, "kept": kept,
                    "reason": keep_reason,
                    "convert_failed": convert_failed, "ingest_record": record}
        finally:
            try:
                _sh.rmtree(stage, ignore_errors=True)
            except Exception:
                pass

    def _adopt_run(task_id: str, rels: list, input_root: Path, img_root: Path,
                   dest_dir: Path) -> None:
        """后台执行一次选中入库; 扫描锁范围/身份, 逐张核验后结算一次。"""
        from utils.config import ingest_auto_png
        img_ext = {".jpg", ".jpeg", ".png", ".webp", ".gif"}
        auto_png = ingest_auto_png()
        imported_all: "list[str]" = []
        skipped_all: "list[dict]" = []
        failed_all: "list[dict]" = []
        convert_all: "list[dict]" = []
        removed_rels: "list[str]" = []
        kept_rels: "list[str]" = []
        kept_items: "list[dict]" = []
        ingest_records: "list[dict]" = []

        def upd(**kw) -> None:
            with _ADOPT_TASK_LOCK:
                if _ADOPT_TASK["id"] == task_id:
                    _ADOPT_TASK.update(kw)

        def fail(msg: str) -> None:
            upd(status="error", stage="", current="", error=msg,
                finished_at=time.time())
            try:
                _reporter().warn(f"📥 收件箱入库失败: {msg}")
            except Exception:
                pass

        def settle(res: dict) -> bool:
            outcome = str(res.get("outcome") or "failed")
            rel = str(res.get("rel") or "")
            file = str(res.get("file") or Path(rel).name)
            reason = str(res.get("reason") or "")
            if outcome == "imported":
                imported_all.append(str(res.get("target") or rel))
                if res.get("ingest_record"):
                    ingest_records.append(res["ingest_record"])
            elif outcome == "skipped":
                skipped_all.append({"file": file, "reason": reason})
            else:
                failed_all.append({"file": file, "reason": reason})
            if res.get("convert_failed"):
                convert_all.append(res["convert_failed"])
            if res.get("removed"):
                removed_rels.append(rel)
            if res.get("kept"):
                kept_rels.append(rel)
                kept_items.append({"file": file,
                                   "reason": reason or "已入库，收件箱原件仍在"})
            with _ADOPT_TASK_LOCK:
                if _ADOPT_TASK["id"] != task_id:
                    return False
                _ADOPT_TASK["done"] = int(_ADOPT_TASK["done"]) + 1
                _ADOPT_TASK["current"] = ""
                if outcome == "imported":
                    _ADOPT_TASK["imported"] = int(_ADOPT_TASK["imported"]) + 1
                elif outcome == "skipped":
                    _ADOPT_TASK["skipped"] = int(_ADOPT_TASK["skipped"]) + 1
                    if len(_ADOPT_TASK["skipped_items"]) < 50:
                        _ADOPT_TASK["skipped_items"].append(
                            {"file": file, "reason": reason})
                else:
                    _ADOPT_TASK["failed"] = int(_ADOPT_TASK["failed"]) + 1
                    if len(_ADOPT_TASK["failed_items"]) < 50:
                        _ADOPT_TASK["failed_items"].append(
                            {"file": file, "reason": reason})
                    if len(_ADOPT_TASK["errors"]) < 50:
                        _ADOPT_TASK["errors"].append(f"{file}：{reason}")
                if res.get("kept"):
                    _ADOPT_TASK["source_kept"] = int(_ADOPT_TASK["source_kept"]) + 1
                    if len(_ADOPT_TASK["kept_items"]) < 50:
                        _ADOPT_TASK["kept_items"].append(
                            {"file": file, "reason": reason})
                if res.get("convert_failed"):
                    _ADOPT_TASK["convert_failed"] = int(_ADOPT_TASK["convert_failed"]) + 1
                    if len(_ADOPT_TASK["convert_failed_items"]) < 50:
                        _ADOPT_TASK["convert_failed_items"].append(res["convert_failed"])
                return True

        try:
            # ① 扫描阶段: 锁定本次范围与每张的文件身份 (缺失也保留位置, 处理阶段如实失败)
            scope: "list[dict]" = []
            for rel in rels[:ADOPT_CAP]:
                rel = str(rel)
                src = _rev_resolve_input(input_root, rel)
                scope.append({"rel": rel,
                              "identity": _adopt_identity(src) if src else None})
            total = len(scope)
            upd(stage="processing", total=total)
            _adopt_call_hook("scan", root=str(input_root), scope=scope)
            # ② 处理阶段: 每张处理前重新解析+比对身份, 确认转换/登记/移源后才结算
            for idx, entry in enumerate(scope):
                rel = str(entry.get("rel") or "")
                upd(current=rel)
                _adopt_call_hook("item", rel=rel, index=idx, total=total)
                src = _rev_resolve_input(input_root, rel)
                if src is None:
                    settle({"outcome": "failed", "rel": rel,
                            "reason": "找不到该文件（可能已被处理/移走）"})
                    continue
                ident = _adopt_identity(src)
                if entry.get("identity") is None:
                    settle({"outcome": "failed", "rel": rel,
                            "reason": "无法核验该文件（读取失败），已保留"})
                    continue
                if ident is None:
                    settle({"outcome": "failed", "rel": rel,
                            "reason": "无法核验该文件（读取失败），已保留"})
                    continue
                if not (entry["identity"].get("md5") and ident.get("md5")):
                    settle({"outcome": "skipped", "rel": rel,
                            "reason": "无法核验文件内容，已保留（未入库）"})
                    continue
                if not _adopt_same_identity(entry["identity"], ident):
                    settle({"outcome": "skipped", "rel": rel,
                            "reason": "文件已被替换，已保留（未入库）"})
                    continue
                try:
                    res = _adopt_one(rel, src, img_root, dest_dir, auto_png,
                                     img_ext, entry.get("identity"))
                except Exception as e:
                    res = {"outcome": "failed", "rel": rel,
                           "reason": f"处理失败: {type(e).__name__}: {e}"}
                if not settle(res):
                    return
            if ingest_records:
                _record_ingested_conversions(img_root, ingest_records)
            if imported_all:
                audit_log.record(
                    "add", "反搜收件箱手动入库",
                    f"把 {len(imported_all)} 张待反搜图片收进图库（建自定义作品）："
                    + "；".join(Path(x).name for x in imported_all[:5])
                    + ("…" if len(imported_all) > 5 else ""),
                    len(imported_all))
                mark_dirty("artworks", "pages", "facets", "stats", "reverse")
            result = {
                "total": total, "imported": imported_all,
                "skipped": skipped_all, "failed": failed_all,
                "convert_failed": convert_all,
                "source_kept": len(kept_rels),
                "removed_rels": removed_rels, "kept_rels": kept_rels,
                "kept_items": kept_items,
                "over_limit": max(0, len(rels) - ADOPT_CAP),
            }
            with _ADOPT_TASK_LOCK:
                if _ADOPT_TASK["id"] != task_id:
                    return
                _ADOPT_TASK.update({
                    "status": "done", "stage": "", "current": "",
                    "done": int(_ADOPT_TASK["done"]),
                    "finished_at": time.time(), "result": result,
                })
            try:
                _reporter().log(
                    f"📥 收件箱入库完成: 入库 {len(imported_all)} 张, "
                    f"跳过 {len(skipped_all)}, 失败 {len(failed_all)}, "
                    f"原件仍在 {len(kept_rels)}")
            except Exception:
                pass
        except Exception as e:
            fail(f"入库任务异常：{type(e).__name__}: {e}")

    def _adopt_task_start(rels: "list") -> "tuple[str, dict]":
        """启动/接回一次选中入库。返回 (started|already|busy, 快照)。"""
        requested = [str(x) for x in (rels or []) if str(x).strip()]
        batch_key = hashlib.sha1(
            "\n".join(sorted(requested)).encode("utf-8")).hexdigest()
        with _ADOPT_TASK_LOCK:
            if _ADOPT_TASK["status"] == "running":
                same = _ADOPT_TASK["batch_key"] == batch_key
                return ("already" if same else "busy"), _adopt_snapshot_locked()
        if not _ADOPT_EXEC_LOCK.acquire(blocking=False):
            with _ADOPT_TASK_LOCK:
                same = (_ADOPT_TASK["status"] == "running"
                        and _ADOPT_TASK["batch_key"] == batch_key)
                return ("already" if same else "busy"), _adopt_snapshot_locked()
        input_root = Path(paths.user_data(
            _config["paths"].get("input_subdir", "input"))).resolve()
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"])).resolve()
        dest_dir = img_root / _CUSTOM_SRC_DIR
        try:
            dest_dir.mkdir(parents=True, exist_ok=True)
        except Exception as e:
            _ADOPT_EXEC_LOCK.release()
            return "busy", {"status": "error", "error": f"图库目录不可用：{e}"}
        with _ADOPT_TASK_LOCK:
            if _ADOPT_TASK["status"] == "running":
                same = _ADOPT_TASK["batch_key"] == batch_key
                _ADOPT_EXEC_LOCK.release()
                return ("already" if same else "busy"), _adopt_snapshot_locked()
            tid = uuid.uuid4().hex
            ev = threading.Event()
            _ADOPT_TASK_EVENTS.clear()
            _ADOPT_TASK_EVENTS[tid] = ev
            _ADOPT_TASK.update({
                "id": tid, "status": "running", "stage": "scanning",
                "done": 0, "total": 0, "current": "",
                "imported": 0, "skipped": 0, "failed": 0,
                "convert_failed": 0, "source_kept": 0,
                "over_limit": max(0, len(requested) - ADOPT_CAP),
                "removed_rels": [], "kept_rels": [],
                "skipped_items": [], "failed_items": [], "kept_items": [],
                "convert_failed_items": [], "errors": [],
                "files": requested[:ADOPT_CAP], "batch_key": batch_key,
                "error": "", "created_at": time.time(),
                "finished_at": 0.0, "result": None,
            })
            started = _adopt_snapshot_locked()

        def _task() -> None:
            try:
                _adopt_run(tid, requested, input_root, img_root, dest_dir)
            finally:
                _adopt_event_set(tid)
                try:
                    _ADOPT_EXEC_LOCK.release()
                except Exception:
                    pass

        try:
            threading.Thread(target=_task, daemon=True, name="reverse-adopt").start()
        except Exception as e:
            msg = f"无法启动入库线程：{type(e).__name__}: {e}"
            with _ADOPT_TASK_LOCK:
                if _ADOPT_TASK["id"] == tid:
                    _ADOPT_TASK.update({"status": "error", "stage": "",
                                        "error": msg, "finished_at": time.time()})
            _adopt_event_set(tid)
            try:
                _ADOPT_EXEC_LOCK.release()
            except Exception:
                pass
        return "started", started

    def _adopt_task_wait(task_id: str, timeout: float = 600.0) -> "dict | None":
        with _ADOPT_TASK_LOCK:
            ev = _ADOPT_TASK_EVENTS.get(task_id)
        if ev is not None:
            ev.wait(timeout)
        with _ADOPT_TASK_LOCK:
            if _ADOPT_TASK["id"] == task_id:
                return _adopt_snapshot_locked()
        return None

    @app.route("/api/reverse/adopt/task", methods=["POST"])
    def api_reverse_adopt_task_start():
        """启动/接回一次「选中入库」后台任务。

        同一批重复提交返回 already + 当前任务; 不同批正在跑返回 busy + 快照。
        """
        data = request.get_json(silent=True) or {}
        rels = data.get("files")
        if not isinstance(rels, list) or not rels:
            return jsonify({"status": "error", "error": "缺少 files"}), 400
        kind, task = _adopt_task_start(rels)
        if kind == "busy":
            return jsonify({"status": "busy",
                            "error": "已有收件箱入库任务在执行，请稍后重试",
                            "task": task}), 409
        if kind == "already":
            return jsonify({"status": "ok", "already": True, "task": task})
        return jsonify({"status": "ok", "task": task})

    @app.route("/api/reverse/adopt/task", methods=["GET"])
    def api_reverse_adopt_task_status():
        tid = str(request.args.get("id") or "").strip()
        with _ADOPT_TASK_LOCK:
            if not tid or _ADOPT_TASK["id"] != tid:
                return jsonify({"status": "idle", "task": None}), 404
            return jsonify({"status": "ok", "task": _adopt_snapshot_locked()})

    @app.route("/api/reverse/adopt", methods=["POST"])
    def api_reverse_adopt():
        """**手动入库**: 把反搜收件箱里的图直接收进图库 (建自定义作品)。

        为什么需要:
        反搜只有"命中才自动归档"这一条路, 没命中的图此前**没有任何出口** —— 永远堆在 input/。
        现在允许使用者自行决定: 收进 img/#其他来源#/ 并登记成 ext_ 壳作品 (标题=文件名),
        与导入时的「建自定义作品」完全同一套落地方式。

        body: {"files": ["a.png", "not_found/b.png", ...]}
        """
        data = request.get_json(silent=True) or {}
        rels = data.get("files")
        if not isinstance(rels, list) or not rels:
            return jsonify({"status": "error", "error": "缺少 files"}), 400
        kind, task = _adopt_task_start(rels)
        if kind == "busy":
            return jsonify({"status": "busy",
                            "error": "已有收件箱入库任务在执行，请稍后重试",
                            "task": task}), 409
        if task and task.get("status") == "running":
            task = _adopt_task_wait(str(task.get("id") or ""), 600.0)
        if not task:
            return jsonify({"status": "error", "error": "入库任务状态不可用"}), 500
        if task.get("status") == "error":
            return jsonify({"status": "error",
                            "error": task.get("error") or "入库失败"}), 500
        if task.get("status") == "running":
            return jsonify({"status": "error",
                            "error": "入库超时，请稍后查看任务状态"}), 500
        res = task.get("result") or {}
        return jsonify({"status": "ok",
                        "imported": res.get("imported", []),
                        "skipped": res.get("skipped", []),
                        "failed": res.get("failed", []),
                        "convert_failed": res.get("convert_failed", []),
                        "over_limit": res.get("over_limit", 0),
                        "removed_rels": res.get("removed_rels", []),
                        "kept_rels": res.get("kept_rels", []),
                        "source_kept": res.get("source_kept", 0)})

    @app.route("/api/reverse/discard", methods=["POST"])
    def api_reverse_discard():
        """把待反搜区里选中的图**丢弃** —— 送进 Windows 电脑回收站(可还原), 不是硬删。

        body: {"files": [...]}  传 ["*"] 表示全部
        """
        data = request.get_json(silent=True) or {}
        rels = data.get("files")
        if not isinstance(rels, list) or not rels:
            return jsonify({"status": "error", "error": "缺少 files"}), 400
        input_root = Path(paths.user_data(
            _config["paths"].get("input_subdir", "input"))).resolve()
        IMG_EXT = {".jpg", ".jpeg", ".png", ".webp", ".gif"}
        targets: "list[Path]" = []
        CAP = 500
        over_limit = 0
        if rels == ["*"]:
            targets = [p for p in sorted(input_root.rglob("*"))
                       if p.is_file() and p.suffix.lower() in IMG_EXT]
        else:
            over_limit = max(0, len(rels) - CAP)
            for rel in rels[:CAP]:
                f = _rev_resolve_input(input_root, rel)
                if f is not None:
                    targets.append(f)
        if not targets:
            return jsonify({"status": "ok", "removed": 0, "recycled": 0, "over_limit": over_limit})
        recycled, bad = _recycle_files([str(p) for p in targets])
        # 清掉搬空后的 not_found/ 之类空目录
        try:
            for d in sorted(input_root.rglob("*"), reverse=True):
                if d.is_dir() and not any(d.iterdir()):
                    d.rmdir()
        except Exception:
            pass
        if recycled:
            audit_log.record("delete", "丢弃待反搜图片（已送电脑回收站）",
                             f"丢弃 {recycled} 张待反搜图片："
                             + "；".join(p.name for p in targets[:5])
                             + ("…" if len(targets) > 5 else ""), recycled)
            mark_dirty("reverse")
        return jsonify({"status": "ok", "removed": len(targets), "recycled": recycled,
                        "over_limit": over_limit,
                        "failed": [p.name for p in targets][:5] if bad else []})


    @app.route("/api/reverse/clear", methods=["POST"])
    def api_reverse_clear():
        """清空待反搜区: 把 input/ 下所有图片 (含 not_found 子目录) 送进 **Windows 电脑回收站**。

        2026-09-18 改为走回收站 (原来是硬删 unlink): 用户定过规矩 —— 即使最深层的删除
        也只该到电脑回收站, 留一条退路; 这里删的是用户自己导入的图, 更不该例外。
        """
        input_root = Path(paths.user_data(
            _config["paths"].get("input_subdir", "input"))).resolve()
        IMG_EXT = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp"}
        targets: "list[Path]" = []
        if input_root.exists():
            targets = [p for p in sorted(input_root.rglob("*"))
                       if p.is_file() and p.suffix.lower() in IMG_EXT]
        recycled, _bad = _recycle_files([str(p) for p in targets])
        try:
            for d in sorted(input_root.rglob("*"), reverse=True):
                if d.is_dir() and not any(d.iterdir()):
                    d.rmdir()
        except Exception:
            pass
        if recycled:
            audit_log.record("delete", "清空待反搜（已送电脑回收站）",
                             f"清空待反搜区 {recycled} 张图片", recycled)
        return jsonify({"ok": True, "removed": len(targets), "recycled": recycled})

    @app.route("/api/reverse/clear-result", methods=["POST"])
    def api_reverse_clear_result():
        """清空「最近一次反搜结果」面板 (删除 reverse_results.json)。"""
        rp = Path(paths.data_root()) / "reverse_results.json"
        try:
            if rp.exists():
                rp.unlink()
        except OSError:
            pass
        return jsonify({"ok": True})

    @app.route("/api/reverse/run", methods=["POST"])
    def api_reverse_run():
        data = request.get_json(silent=True) or {}
        # 单飞 (2026-09-15 审计): 反搜会移动 input 文件 + 落库, 并发两单会互相抢文件。
        if _REVERSE_PROGRESS.get("running"):
            return jsonify({"status": "error",
                            "error": "已有反搜任务进行中，请等待当前批次完成"}), 409
        mode = data.get("mode") or "id"  # 'id' 按文件名ID直查pixiv | 'saucenao' 以图搜源
        # 勾选的图片 (basename 白名单); 不传 = 全部
        files = data.get("files")
        if files is not None:
            import os as _os
            files = [_os.path.basename(str(f).replace("\\", "/")) for f in files]
            files = [f for f in files if f]
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
        input_root = Path(paths.user_data(_config["paths"].get("input_subdir", "input")))
        input_root.mkdir(parents=True, exist_ok=True)

        def _rel_to_imgroot(abs_path: str) -> str:
            """归档后文件绝对路径 → 相对 img_root 的路径 (供 /api/local-img 显示缩略图)。"""
            try:
                return str(Path(abs_path).resolve().relative_to(img_root.resolve())).replace("\\", "/")
            except Exception:
                return ""

        def _task():
            results = {"success": [], "failed": [],
                       "conflict": [], "in_library": [], "skipped": []}
            # 归档方式: True=自动归档(移动文件+落库) | False=仅识别(文件留在 input/, 结果面板展示)
            archive = bool(data.get("archive", True))
            # 归档时目标已有同名文件: copy=加副本 / skip=跳过 / overwrite=覆盖
            existing = data.get("existing") or "copy"
            if existing not in ("skip", "copy", "overwrite"):
                existing = "copy"
            # ---- 反搜进度 (前端 1s 轮询 /api/reverse/status 展示进度条+批次队列) ----
            rscfg = _config.get("reverse_search", {})
            bs = max(1, int(data.get("batch_size") or 0)
                     or int(rscfg.get("batch_size") or 5))
            bbr = max(1, float(data.get("batch_break_sec") or 0)
                      or float(rscfg.get("batch_break_sec") or 30))
            prog = _REVERSE_PROGRESS
            prog.update(running=True, total=0, done=0, current="",
                        phase="running", rest_sec=0, batch=0, error="",
                        batch_size=bs, batch_break_sec=bbr,
                        started_at=time.time(), finished_at=None)

            def _on_progress(idx, total, name, status, rest_sec=None):
                prog["done"] = int(idx or 0)
                prog["total"] = int(total or 0)
                prog["current"] = str(name or "")
                prog["phase"] = status
                prog["rest_sec"] = int(rest_sec or 0)
                if prog["batch_size"]:
                    prog["batch"] = (int(idx or 0) // int(prog["batch_size"])) + 1

            try:
                if mode == "saucenao":
                    from core.reverse_search import ReverseSearch
                    with ReverseSearch(str(input_root), reporter=_reporter(),
                                       config=_config, archive_path=str(img_root)) as rs:
                        results = rs.run(files=files, archive=archive,
                                         existing=existing, on_progress=_on_progress,
                                         batch_size=bs, batch_break_sec=bbr) or results
                else:
                    from core.reverse_source import ReverseSource
                    with ReverseSource(search_path=str(input_root), reporter=_reporter(),
                                       config=_config, archive_path=str(img_root)) as rs:
                        results = rs.run(files=files, archive=archive,
                                         existing=existing, on_progress=_on_progress,
                                         batch_size=bs, batch_break_sec=bbr) or results
            except Exception as e:
                _reporter().error(f"反搜任务异常: {str(e).splitlines()[0]}")
                # 异常不能静默吞掉: 把原因带给前端结果面板, 否则用户看到「归档0 未识别0」空面板
                # 以为结果没显示 (真实案例: saucenao 网络/驱动异常时 results 保持全空)
                err = f"反搜任务异常: {str(e).splitlines()[0]}"
                prog["phase"] = "error"
                prog["error"] = err
                if not any(results[k] for k in ("success", "failed", "conflict",
                                                "in_library", "skipped")):
                    results["failed"] = [{"file": "（任务异常）", "reason": err}]
            finally:
                # ① 归档文件入库: 反搜只移动文件, 靠 reconcile 补 pages/建 artworks, 图库立即可见
                #    「仅识别不归档」模式不移动文件, 跳过入库/落历史 (文件仍留在 input/)
                if archive:
                  try:
                    _cached_reconcile(force=True)
                    with _db() as db:
                        # 归档文件夹名规范为「作者名_作者ID」, 顺带补 authors 表,
                        # 图库作者列直接显示名称而不是裸 ID
                        from utils.hashutil import md5_of
                        src_label = "SauceNAO" if mode == "saucenao" else "PixivID"
                        # 信任级别 → confidence 数值 (仅展示/排序用, 1.0=字节级确定)
                        _trust_conf = {"hash": 1.0, "consistent": 0.8,
                                       "unverified": 0.4, "conflict": 0.0}
                        def _put_history(path, md5, hit_aid, hit_wid, trust, extra):
                            db.reverse_search_put(
                                path or "", md5, _trust_conf.get(trust, 0.0), src_label,
                                hit_author_id=hit_aid or None,
                                hit_artwork_id=hit_wid or None,
                                raw_json=json.dumps(
                                    {"trust": trust, **(extra or {})},
                                    ensure_ascii=False))
                        for s in results.get("success", []):
                            try:
                                folder = Path(s.get("dest") or "").parent.name
                                name, _, aid = folder.rpartition("_")
                                if aid.isdigit() and name:
                                    db.upsert_author(aid, name)
                                orig = s.get("original_file") or s.get("file") or ""
                                dest = s.get("dest") or ""
                                fmd5 = md5_of(dest) if dest else None
                                _put_history(orig, fmd5, aid, s.get("artwork_id"),
                                             s.get("trust") or "consistent",
                                             {"renamed": bool(s.get("renamed")),
                                              "archived_as": s.get("file"),
                                              "warning": "仅 SauceNAO 参考, 未人工确认"
                                                  if s.get("trust") == "unverified" else None})
                            except Exception:
                                pass
                        # 冲突项: 文件留在 input/ 不动, 双方主张都落库待人工裁决
                        for c in results.get("conflict", []):
                            try:
                                fmd5 = md5_of(str(input_root / c["file"]))
                                _put_history(c["file"], fmd5, None, c.get("saucenao_id"),
                                             "conflict",
                                             {"status": "conflict_unresolved",
                                              "filename_claim_id": c.get("filename_id"),
                                              "saucenao_id": c.get("saucenao_id"),
                                              "saucenao_author": c.get("saucenao_author")})
                            except Exception:
                                pass
                        # 指纹命中: 图库里已有同一张, 记录确定身份
                        for it in results.get("in_library", []):
                            try:
                                fmd5 = md5_of(str(input_root / it["file"]))
                                _put_history(it["file"], fmd5, None, it.get("artwork_id"),
                                             "hash", {"status": "already_in_library"})
                            except Exception:
                                pass
                        db.cleanup_orphans()
                  except Exception as e:
                      _reporter().warn(f"反搜后对账失败: {str(e).splitlines()[0]}")
                # ② 结果落盘 (含缩略图相对路径), 供前端结果面板展示
                try:
                    from datetime import datetime
                    for s in results.get("success", []):
                        rel = _rel_to_imgroot(s.get("dest", ""))
                        if rel:
                            s["url"] = f"/api/local-img?p={quote(rel)}&thumb=1"
                        elif s.get("archived") is False and s.get("file"):
                            # 仅识别不归档: 文件仍在 input/, 用 input 缩略图
                            s["url"] = f"/api/local-img?root=input&p={quote(s['file'])}&thumb=1"
                        else:
                            s["url"] = ""
                    # 冲突/已跳过/已在图库的文件仍留在 input/, 用 input 缩略图
                    for it in (list(results.get("conflict", []))
                               + list(results.get("in_library", []))
                               + list(results.get("skipped", []))):
                        it["url"] = f"/api/local-img?root=input&p={quote(it['file'])}&thumb=1"
                    payload = {
                        "time": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                        "mode": mode,
                        "success": results.get("success", []),
                        "failed": results.get("failed", []),
                        "conflict": results.get("conflict", []),
                        "in_library": results.get("in_library", []),
                        "skipped": results.get("skipped", []),
                    }
                    rp = Path(paths.data_root()) / "reverse_results.json"
                    rp.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
                except Exception:
                    pass
            # 进度收尾: 结果已写完, 统一置位; 前端轮询到 running=False 即停并刷新结果面板
            prog["running"] = False
            prog["finished_at"] = time.time()
            if prog["phase"] in ("running", "break", "ok"):
                prog["phase"] = "done"

        threading.Thread(target=_task, daemon=True).start()
        return jsonify({"status": "started"})

    @app.route("/api/reverse/upload", methods=["POST"])
    def api_reverse_upload():
        """➕ 添加待反搜图片: multipart 多文件 → 存入 input/ (重名自动加 (2))。"""
        import os as _os
        input_root = Path(paths.user_data(_config["paths"].get("input_subdir", "input")))
        input_root.mkdir(parents=True, exist_ok=True)
        IMG_EXT = {".jpg", ".jpeg", ".png", ".webp", ".gif"}
        saved, rejected = [], []
        rejected_details = []
        # 先写本请求独占的 .part 暂存, 再在发布锁内选最终名并原子链接/改名;
        # 失败只清理本请求的暂存, 不碰既有收件箱文件。.part 不会被待反搜清单列出。
        staging_dir = input_root / ".upload-tmp"
        staging_dir.mkdir(parents=True, exist_ok=True)
        for f in request.files.getlist("files") or request.files.getlist("images"):
            # 只取 basename, 防路径穿越
            base = _os.path.basename((f.filename or "").replace("\\", "/"))
            if not base or Path(base).suffix.lower() not in IMG_EXT:
                name = base or "(空文件名)"
                rejected.append(name)
                rejected_details.append({"name": name, "reason": "格式不支持"})
                continue
            tmp = staging_dir / f".{uuid.uuid4().hex}.part"
            try:
                f.save(str(tmp))
                with _REVERSE_UPLOAD_LOCK:
                    stem, suf = Path(base).stem, Path(base).suffix
                    i = 1
                    while True:
                        name = base if i == 1 else f"{stem} ({i}){suf}"
                        target = input_root / name
                        try:
                            if target.exists():
                                i += 1
                                continue
                            try:
                                # 硬链接不覆盖已存在目标; 目标在等待期间被占则换 (2)
                                os.link(str(tmp), str(target))
                            except FileExistsError:
                                i += 1
                                continue
                            except OSError:
                                if target.exists():
                                    i += 1
                                    continue
                                # 文件系统不支持硬链接: Windows 的 rename 同样不覆盖
                                os.rename(str(tmp), str(target))
                            try:
                                tmp.unlink()
                            except OSError:
                                pass
                            saved.append(target.name)
                            break
                        except OSError as e:
                            if target.exists():
                                i += 1
                                continue
                            raise e
            except Exception as e:
                try:
                    tmp.unlink()
                except OSError:
                    pass
                rejected.append(base)
                rejected_details.append({"name": base,
                                         "reason": f"写入失败：{e}"})
        # saved/rejected 保持原字段; rejected_details 是新前端用的逐项原因
        return jsonify({"status": "ok", "saved": saved, "rejected": rejected,
                        "rejected_details": rejected_details})

    @app.route("/api/library/import", methods=["POST"])
    def api_library_import():
        """📥 导入已下载好的图片到图库 (multipart 多文件):
        - 文件名含 {作品ID}_p{页码} (pixiv 规范命名) → 存入 img/ 根目录,
          对账登记 + 后台联网补标题/标签/作者 + 自动归入作者文件夹;
        - 文件名无作品 ID (截图/随便命名) → 转存 input/ 反搜收件箱, 去反搜页识别;
        - 只取 basename 防路径穿越; 重名自动加 (2)。
        2026-11-26: 按「入库时自动转为 PNG」设置决定是否转 PNG (默认关闭, 保留原始
        格式与字节); 重复导入/同页已有文件按来源指纹与像素核对复用, 无法确认的
        保留现有登记并列为待确认。
        """
        import os as _os
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"]))
        input_root = Path(paths.user_data(_config["paths"].get("input_subdir", "input")))
        img_root.mkdir(parents=True, exist_ok=True)
        input_root.mkdir(parents=True, exist_ok=True)
        IMG_EXT = {".jpg", ".jpeg", ".png", ".webp", ".gif"}
        imported, redirected, rejected = [], [], []
        reused, pending, convert_failed = [], [], []
        ingest_records: "list[dict]" = []
        tmpdir = _new_ingest_tmpdir()
        try:
            for f in request.files.getlist("files") or request.files.getlist("images"):
                base = _os.path.basename((f.filename or "").replace("\\", "/"))
                if not base or Path(base).suffix.lower() not in IMG_EXT:
                    rejected.append(base or "(空文件名)")
                    continue
                tmp_src = tmpdir / base
                if tmp_src.exists():      # 同名上传: 临时副本换序, 防互相覆盖
                    stem, suf = tmp_src.stem, tmp_src.suffix
                    i = 2
                    while (tmpdir / f"{stem} ({i}){suf}").exists():
                        i += 1
                    tmp_src = tmpdir / f"{stem} ({i}){suf}"
                try:
                    f.save(str(tmp_src))
                except Exception:
                    rejected.append(base)
                    continue
                dest_root = img_root if pixiv_natural_key(base) else input_root
                r = _ingest_image_file(tmp_src, dest_root, img_root)
                ingest_records.append(r)
                if r["kind"] == "imported":
                    (imported if dest_root == img_root else redirected).append(r["name"])
                elif r["kind"] == "reused":
                    reused.append(r["name"])
                elif r["kind"] == "pending":
                    pending.append({"name": base, "reason": r["note"]})
                else:
                    rejected.append(base)
                if not r["ok"] and r.get("record_conversion"):
                    convert_failed.append({"name": base, "reason": r["note"]})
        finally:
            _cleanup_ingest_tmpdir(tmpdir)
        # 落盘即对账登记 + 离线作者回填 + 根目录散落图即时归位/去重
        rep = _cached_reconcile(force=True)
        _record_ingested_conversions(img_root, ingest_records)
        with _db() as db:
            _adopt_authors_from_folders(db, img_root)
            db.cleanup_orphans()
        if _organize_loose_images(img_root):
            rep = _cached_reconcile(force=True)  # 归位后 MD5 自愈刷新 local_path
        if rep.new_pages_linked > 0:
            _kick_metadata_fill()
        if imported or redirected or reused or convert_failed:
            audit_log.record("add", "导入图片",
                             f"图库入库 {len(imported)} 张，转反搜收件箱 {len(redirected)} 张"
                             + (f"，重复复用 {len(reused)} 张" if reused else "")
                             + (f"，待确认 {len(pending)} 张" if pending else "")
                             + (f"，转换失败保留原格式 {len(convert_failed)} 张" if convert_failed else "")
                             + (f"，跳过非图片 {len(rejected)} 个" if rejected else "")
                             + (f"，新登记 {rep.new_pages_linked} 页" if rep.new_pages_linked else ""),
                             len(imported) + len(redirected))
        return jsonify({"status": "ok", "imported": imported,
                        "redirected": redirected, "rejected": rejected,
                        "reused": reused, "pending": pending,
                        "convert_failed": convert_failed,
                        "new_pages": rep.new_pages_linked,
                        "conflicts": getattr(rep, "conflicts", []) or []})

    # ---------------- ℹ️ 版本/构建信息 ----------------
    @app.route("/api/version")
    def api_version():
        """当前运行的构建信息 —— 排查「改了怎么没生效」时先看这里。

        built_at 取可执行文件的修改时间(即打包时刻); frontend 是 index.html 里引用的
        前端资源版本串, 用于确认浏览器加载的是不是最新前端。"""
        import sys as _sys
        exe = Path(getattr(_sys, "executable", "") or "")
        built_at = ""
        try:
            if exe.is_file():
                built_at = time.strftime("%Y-%m-%d %H:%M:%S",
                                         time.localtime(exe.stat().st_mtime))
        except OSError:
            pass
        fe = ""
        try:
            html = (Path(__file__).resolve().parent / "static"
                    / "index.html").read_text(encoding="utf-8")
            m = re.search(r"app\.js\?v=([\w.\-]+)", html)
            fe = m.group(1) if m else ""
        except OSError:
            pass
        # 与页面实际拿到的版本串保持一致 (标签 + app.js/style.css 的 mtime 指纹):
        # 页面里显示的 frontend 与这里相同, 便于判断「浏览器是不是最新前端」
        if fe:
            fe = f"{fe}-{_asset_ver()}"
        return jsonify({
            "status": "ok",
            "built_at": built_at,
            "frontend": fe,
            "frozen": bool(getattr(_sys, "frozen", False)),
            "executable": str(exe),
            "python": _sys.version.split()[0],
        })

    # ---------------- 📁 从本地文件夹导入 (外部源文件保持原位) ----------------
    @app.route("/api/library/pick-folder", methods=["POST"])
    def api_library_pick_folder():
        """弹系统原生文件夹选择框; 返回 {path} (用户取消则 path 为 null)。"""
        return jsonify({"status": "ok", "path": _pick_folder_dialog()})

    @app.route("/api/library/pick-files", methods=["POST"])
    def api_library_pick_files():
        """弹系统原生「打开文件」框 (可多选图片); 返回 {paths: [...]} (取消则空数组)。

        为什么要两个入口: Windows 通用对话框一次只能「选多张文件」或「选一个文件夹」,
        没有二者合一的形态 —— 前端因此给两个按钮 (支持多选图片)。"""
        return jsonify({"status": "ok", "paths": _pick_files_dialog()})

    _import_jobs = {}
    _import_jobs_lock = threading.Lock()
    _import_run_guard = threading.Lock()   # 同一图库同一时间只允许一个导入执行器
    # 预览清单缓存: scan_token → {plan, snapshot, src_label, created_at}
    # 执行只认确认页那份清单, 预览后新增的文件留到后续批次。
    _import_previews = {}
    _import_previews_lock = threading.Lock()
    _IMPORT_PREVIEW_TTL = 7200

    def _import_running_job():
        with _import_jobs_lock:
            for _j in _import_jobs.values():
                if _j.get("state") == "running":
                    return _j
        return None

    @app.route("/api/library/import-from-path", methods=["POST"])
    def api_library_import_from_path():
        """📁 把本地文件夹 / 选中的图片导入图库 (外部源文件全程保持原位)。

        body: {path}          —— 选一个文件夹 (递归其内所有图片)
              {paths: [...]}  —— 选中的多张图片
              {dry_run: true} —— 只统计不动文件 (前端先预览再确认)
          - 文件名含 pixiv 作品ID → 入库 img/ (对账登记 + 后台补元数据 + 归入作者夹)
          - 无 ID (截图等)        → 入库 input/ 反搜收件箱
          - 目标同名/同页已有     → 按来源指纹与像素核对复用或列待确认
        2026-11-21 4B-1 返修: 外部源文件只读, 转换/导入全部在应用临时副本上完成;
        成功、复用、转换失败、待确认都不会移动或删除源文件。
        2026-11-24: 扫描与执行抽到模块级 _import_build_plan / _import_execute_plan,
                    供后台任务 (带逐张计数) 与同步接口共用。"""
        data = request.get_json(silent=True) or {}
        dry = bool(data.get("dry_run"))
        plan, src_label, err = _import_build_plan(data)
        if err:
            return jsonify({"status": "error", "error": err[0]}), err[1]
        if dry:
            n_pixiv = sum(1 for x in plan if x[2] == "pixiv")

            def _planned_target_name(fp: Path) -> str:
                # 预览只按扩展名估计转换后的目标名 (GIF/PNG 保持原名; 多帧 WEBP 实际执行时会保持)
                return fp.name if fp.suffix.lower() in (".png", ".gif") else fp.stem + ".png"

            taken = sum(1 for fp, dr, _k in plan
                        if (dr / _planned_target_name(fp)).exists())
            token = uuid.uuid4().hex
            now = time.time()
            with _import_previews_lock:
                for t, ent in list(_import_previews.items()):
                    if now - float(ent.get("created_at") or 0) > _IMPORT_PREVIEW_TTL:
                        _import_previews.pop(t, None)
                _import_previews[token] = {
                    "plan": plan,
                    "snapshot": _import_snapshot(plan),
                    "src_label": src_label,
                    "created_at": now,
                }
            return jsonify({"status": "ok", "dry_run": True, "path": src_label,
                            "total": len(plan), "with_id": n_pixiv,
                            "without_id": len(plan) - n_pixiv, "conflicts": taken,
                            "scan_token": token})
        running = _import_running_job()
        if running:
            return jsonify({"status": "error", "job_id": running["id"],
                            "source": running.get("source", ""),
                            "message": "导入正在执行中，请查看原任务"}), 409
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"])).resolve()
        with _import_run_guard:
            result = _import_execute_plan(plan, img_root, src_label)
        return jsonify({"status": "ok", **result})

    @app.route("/api/library/import-from-path/job", methods=["POST"])
    def api_library_import_from_path_job():
        """后台执行导入: 前端轮询计数「已处理 X／N 张」。

        `scan_token` 来自 dry-run 预览, 把执行绑定到确认页的那份清单:
        预览后新增的文件留到后续批次; 原清单文件消失/变化时返回 `preview_stale`,
        要求重新预览确认。同一图库同时只跑一个任务; 只有同一批 (清单 + 无 ID
        处理方式) 重试才复用任务, 不同批次返回 `busy`, 由前端保留该批并提供重试。
        """
        data = request.get_json(silent=True) or {}
        token = str(data.get("scan_token") or "").strip()
        make_custom = bool(data.get("make_custom_artworks"))
        mode_key = "custom" if make_custom else "reverse"
        img_root = Path(paths.user_data(_config["paths"]["img_subdir"])).resolve()
        input_root = Path(paths.user_data(
            _config["paths"].get("input_subdir", "input"))).resolve()

        if token:
            with _import_previews_lock:
                ent = _import_previews.get(token)
            if not ent:
                return jsonify({"status": "error", "code": "preview_expired",
                                "message": "预览已失效，请重新扫描确认"}), 400
            plan = _import_replan(ent["plan"], make_custom, img_root, input_root)
            snapshot = ent["snapshot"]
            src_label = ent["src_label"]
            batch_key = token + "|" + mode_key
        else:
            plan, src_label, err = _import_build_plan(data)
            if err:
                return jsonify({"status": "error", "error": err[0]}), err[1]
            snapshot = _import_snapshot(plan)
            batch_key = _import_source_key(data) + "|" + mode_key

        def _batch_conflict():
            """同批重试 → 复用任务; 另一批运行中 → busy; None = 可以创建。"""
            for old in _import_jobs.values():
                if old.get("state") != "running":
                    continue
                if old.get("batch_key") == batch_key:
                    return jsonify({"status": "ok", "job_id": old["id"],
                                    "reused": True, "total": old.get("total", 0),
                                    "source": old.get("source", "")})
                src = old.get("source") or ""
                return jsonify({"status": "error", "busy": True,
                                "job_id": old["id"], "source": src,
                                "message": "已有另一批导入正在执行"
                                           + (f"（{src}）" if src else "")
                                           + "，请等待完成后再试本批"}), 409
            return None

        now = time.time()
        with _import_jobs_lock:
            for jid, old in list(_import_jobs.items()):
                if (old.get("state") != "running"
                        and now - (old.get("finished_at") or now) > 7200):
                    _import_jobs.pop(jid, None)
            res = _batch_conflict()
            if res is not None:
                return res

        changed = _import_check_snapshot(snapshot)
        if changed:
            return jsonify({"status": "error", "code": "preview_stale",
                            "changed": changed,
                            "message": "预览后源文件有变化，请重新扫描确认"}), 409

        job_id = uuid.uuid4().hex
        with _import_jobs_lock:
            # 核对快照期间可能已有别的请求创建了任务
            res = _batch_conflict()
            if res is not None:
                return res
            job = {"id": job_id, "state": "running", "stage": "导入图片",
                   "prepared": True, "done": 0, "total": len(plan),
                   "batch_key": batch_key, "source": src_label,
                   "created_at": time.time(), "finished_at": None,
                   "result": None, "error": None}
            _import_jobs[job_id] = job

        def _progress(done: int, total: int) -> None:
            with _import_jobs_lock:
                job["done"] = int(done)
                job["total"] = int(total)

        def _run() -> None:
            try:
                with _import_run_guard:
                    result = _import_execute_plan(plan, img_root, src_label,
                                                  progress_cb=_progress,
                                                  expected=snapshot)
                with _import_jobs_lock:
                    job["result"] = result
                    job["state"] = "done"
                    job["finished_at"] = time.time()
                    job["done"] = job["total"]
            except Exception as e:
                with _import_jobs_lock:
                    job["state"] = "error"
                    job["error"] = str(e) or e.__class__.__name__
                    job["finished_at"] = time.time()

        threading.Thread(target=_run, daemon=True).start()
        return jsonify({"status": "ok", "job_id": job_id, "total": len(plan),
                        "source": src_label})

    @app.route("/api/library/import-from-path/job/<job_id>", methods=["GET"])
    def api_library_import_from_path_job_status(job_id):
        with _import_jobs_lock:
            job = _import_jobs.get(job_id)
            if not job:
                return jsonify({"status": "error",
                                "message": "任务不存在或已过期"}), 404
            return jsonify({"status": "ok", **dict(job)})

    # ---------------- 图片缩略图代理 (绕 pixiv 防盗链) ----------------
    @app.route("/api/img")
    def api_img():
        url = request.args.get("url", "")
        if not url or not url.startswith("http"):
            return "", 400
        try:
            req = Request(url, headers={
                "Referer": "https://www.pixiv.net/",
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
            })
            resp = urlopen(req, timeout=15)
        except Exception:
            return "", 502
        ctype = resp.headers.get("Content-Type", "image/jpeg")

        def _stream():
            # 流式转发: 首字节随读随发 —— 原来 `resp.read` 要先等 pixiv 把整张图下完再一次性
            # 回给浏览器, 「点开大图 → 出画面」的时间 = 整图下载耗时 (
            # 「只是打开低清的都要加载很久」的主因之一)。注意不能在 `with urlopen(...)` 里
            # return 生成器: 那会在 return 时就把连接关掉, 所以这里显式在生成器里 close。
            try:
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    yield chunk
            finally:
                resp.close()

        # 带缓存头: 同一 URL 24h 内浏览器直接复用, 不重复走 Flask→pixiv CDN 这条链路
        return Response(_stream(), content_type=ctype,
                        headers={"Cache-Control": "public, max-age=86400"})

    # ---------------- 对 pixiv 账号的写操作 (收藏 / 关注) ----------------
    @app.route("/api/pixiv-actions")
    def api_pixiv_actions_get():
        """读取「下载后自动收藏」设置 + 当前登录态（设置页那张卡片用）。"""
        from utils.config import load_config
        pa = load_config().get("pixiv_actions", {})
        return jsonify({"auto_bookmark": bool(pa.get("auto_bookmark")),
                        "bookmark_private": bool(pa.get("bookmark_private")),
                        "logged_in": _pixiv_http_session() is not None})

    @app.route("/api/pixiv-actions", methods=["POST"])
    def api_pixiv_actions_set():
        """设置自动收藏开关/可见性（写回 config/user.json 持久化）。"""
        body = request.get_json(silent=True) or {}
        upd = {}
        if "auto_bookmark" in body:
            upd["auto_bookmark"] = bool(body.get("auto_bookmark"))
        if "bookmark_private" in body:
            upd["bookmark_private"] = bool(body.get("bookmark_private"))
        if not upd:
            return jsonify({"ok": False, "error": "没有可保存的字段"}), 400
        from utils.config import save_user_config
        try:
            save_user_config({"pixiv_actions": upd})
        except Exception as e:
            return jsonify({"ok": False, "error": str(e)}), 500
        vis = "非公开" if upd.get("bookmark_private", False) else "公开"
        if upd.get("auto_bookmark"):
            _reporter().log(f"设置已保存: 下载后自动收藏到 pixiv（{vis}）")
        return jsonify({"ok": True, **upd})

    # ---- 作者关注状态: 按「Pixiv 账号 + 作者 ID」缓存最后一次确认值 ----
    def _follow_account_key() -> str:
        try:
            return str((_load_account() or {}).get("user_id") or "local")
        except Exception:
            return "local"

    def _follow_cache_get(author_ids, account=None) -> dict:
        ids = sorted({str(x).strip() for x in (author_ids or [])
                      if str(x).strip().isdigit()})[:500]
        if not ids:
            return {}
        acc = account or _follow_account_key()
        out = {}
        try:
            with _db() as db:
                for i in range(0, len(ids), 400):
                    chunk = ids[i:i + 400]
                    ph = ",".join("?" * len(chunk))
                    for r in db.conn.execute(
                            f"SELECT author_id, followed, checked_at "
                            f"  FROM author_follow_state "
                            f" WHERE account_id=? AND author_id IN ({ph})",
                            [acc] + chunk):
                        out[str(r["author_id"])] = {
                            "state": "followed" if int(r["followed"]) else "not_followed",
                            "checked_at": str(r["checked_at"] or ""),
                        }
        except Exception:
            return {}
        return out

    def _follow_cache_set(author_id, followed, account=None) -> None:
        aid = str(author_id or "").strip()
        if not aid.isdigit():
            return
        acc = account or _follow_account_key()
        try:
            with _db() as db:
                db.set_author_follow_state(acc, aid, followed)
        except Exception:
            pass

    @app.route("/api/authors/follow-state")
    def api_authors_follow_state():
        """批量读取当前 Pixiv 账号下已确认的关注状态 (只读缓存, 不联网)。"""
        ids = str(request.args.get("ids") or "").split(",")
        return jsonify({"ok": True, "account": _follow_account_key(),
                        "items": _follow_cache_get(ids)})

    @app.route("/api/library/author-follow-targets")
    def api_library_author_follow_targets():
        """全库可核对的 pixiv 作者 (纯数字 ID), 供「刷新全部作者状态」分批使用。"""
        with _db() as db:
            rows = db.conn.execute(
                "SELECT author_id FROM authors "
                " WHERE author_id GLOB '[0-9]*' "
                "   AND author_id NOT GLOB '*[^0-9]*' "
                " ORDER BY author_id").fetchall()
        ids = [str(r["author_id"]) for r in rows]
        return jsonify({"ok": True, "total": len(ids), "ids": ids,
                        "account": _follow_account_key()})

    @app.route("/api/library/author-delete", methods=["POST"])
    def api_library_author_delete():
        """批量删除作者记录 (只删作者行, 不删图片/作品, 不联动 pixiv 取关)。

        有作品、回收站记录或壁纸引用依赖的作者必须跳过并说明原因, 由用户先处理。
        """
        data = request.get_json(silent=True) or {}
        ids = [str(x).strip() for x in (data.get("author_ids") or [])
               if str(x).strip()]
        deleted, skipped = [], []
        with _db() as db:
            for aid in ids:
                row = db.conn.execute(
                    "SELECT author_id FROM authors WHERE author_id=?", (aid,)).fetchone()
                if not row:
                    skipped.append({"author_id": aid, "reason": "作者不存在"})
                    continue
                works = int(db.conn.execute(
                    "SELECT COUNT(*) FROM artworks WHERE author_id=?", (aid,)).fetchone()[0])
                trash = int(db.conn.execute(
                    "SELECT COUNT(*) FROM artworks WHERE author_id=? AND trashed_at IS NOT NULL",
                    (aid,)).fetchone()[0])
                wall = int(db.conn.execute(
                    "SELECT COUNT(*) FROM wallpaper_files WHERE artwork_id IN "
                    "(SELECT artwork_id FROM artworks WHERE author_id=?)", (aid,)).fetchone()[0])
                lib = int(db.conn.execute(
                    "SELECT COUNT(*) FROM wallpaper_library_entries WHERE "
                    "source_artwork_id IN (SELECT artwork_id FROM artworks WHERE author_id=?) "
                    "   OR owner_artwork_id IN (SELECT artwork_id FROM artworks WHERE author_id=?)",
                    (aid, aid)).fetchone()[0])
                if works or trash or wall or lib:
                    bits = []
                    if works:
                        bits.append(f"{works} 个作品")
                    if trash:
                        bits.append(f"{trash} 个回收站作品")
                    if wall or lib:
                        bits.append(f"{wall + lib} 条壁纸引用")
                    skipped.append({"author_id": aid,
                                    "reason": "存在依赖：" + "、".join(bits)})
                    continue
                db.delete_author_row(aid)
                deleted.append(aid)
            db.conn.commit()
        return jsonify({"ok": True, "deleted": deleted, "skipped": skipped})

    def _pixiv_user_id_from_url(url: str):
        """只接受归属明确的 Pixiv 用户主页, 返回规范十进制 ID; 其余返回 None。"""
        try:
            from urllib.parse import urlparse
            u = urlparse(str(url or "").strip())
            if u.scheme.lower() not in ("http", "https"):
                return None
            host = (u.hostname or "").lower()
            if host not in ("pixiv.net", "www.pixiv.net"):
                return None
            m = re.match(r"^/(?:[a-z]{2}/)?users/(\d+)/?(?:/.*)?$",
                         u.path or "", re.IGNORECASE)
            if not m:
                return None
            return str(int(m.group(1)))
        except Exception:
            return None

    @app.route("/api/library/author-add", methods=["POST"])
    def api_library_author_add():
        """添加作者: Pixiv 数字 ID / 合法 Pixiv 主页 / 本地作者名。

        Pixiv ID 先规范十进制再去重; 链接只认 pixiv.net 的用户主页 (含 /en/users/ 变体);
        本地作者沿用 ``ensure_local_author`` 建档, 同名可独立存在。
        """
        data = request.get_json(silent=True) or {}
        raw_id = str(data.get("author_id") or "").strip()
        raw_url = str(data.get("url") or "").strip()
        raw_name = str(data.get("name") or "").strip()
        aid = ""
        ref_url = ""
        if raw_url:
            if "://" in raw_url or "users/" in raw_url.lower():
                aid = _pixiv_user_id_from_url(raw_url) or ""
                if not aid:
                    return jsonify({"ok": False,
                                    "error": "只接受 pixiv.net 的作者主页链接"}), 400
                ref_url = raw_url
            else:
                return jsonify({"ok": False, "error": "作者主页链接格式无效"}), 400
        if raw_id:
            if raw_id.isdigit():
                nid = str(int(raw_id))
                if nid == "0":
                    return jsonify({"ok": False, "error": "作者 ID 无效"}), 400
                if aid and aid != nid:
                    return jsonify({"ok": False,
                                    "error": "作者 ID 与主页链接不一致"}), 400
                aid = nid
            elif "://" in raw_id or "users/" in raw_id.lower():
                parsed = _pixiv_user_id_from_url(raw_id)
                if not parsed:
                    return jsonify({"ok": False,
                                    "error": "只接受 pixiv.net 的作者主页链接"}), 400
                if aid and aid != parsed:
                    return jsonify({"ok": False,
                                    "error": "作者 ID 与主页链接不一致"}), 400
                aid = parsed
            else:
                raw_name = raw_name or raw_id
        if not aid:
            name = raw_name or raw_id or raw_url
            if not name:
                return jsonify({"ok": False,
                                "error": "请输入 Pixiv 作者 ID、主页链接或本地作者名"}), 400
            if len(name) > 80:
                return jsonify({"ok": False, "error": "作者名过长"}), 400
            with _db() as db:
                new_id = db.ensure_local_author(name, force_new=True)
                row = db.get_author(new_id) or {}
            return jsonify({"ok": True, "author": {
                "author_id": new_id, "name": row.get("name") or name,
                "local": True, "created": True}})
        canonical = f"https://www.pixiv.net/users/{aid}"
        with _db() as db:
            if db.conn.execute("SELECT 1 FROM authors WHERE author_id=?",
                               (aid,)).fetchone():
                return jsonify({"ok": False, "error": f"作者 ID {aid} 已存在"}), 409
            rows = db.conn.execute(
                "SELECT author_id, pixiv_url, urls_json FROM authors").fetchall()
            for r in rows:
                links = [str(r["pixiv_url"] or "")]
                try:
                    links += [str(x.get("url") if isinstance(x, dict) else x)
                              for x in json.loads(r["urls_json"] or "[]")]
                except Exception:
                    pass
                if any(_pixiv_user_id_from_url(x) == aid for x in links if x):
                    return jsonify({"ok": False,
                                    "error": f"该 Pixiv 主页已绑定作者 {r['author_id']}"}), 409
                if ref_url and str(r["pixiv_url"] or "").strip().rstrip("/") == ref_url.rstrip("/"):
                    return jsonify({"ok": False,
                                    "error": f"该主页已绑定作者 {r['author_id']}"}), 409
            name = raw_name or aid
            db.upsert_author(aid, name, pixiv_url=canonical)
            db.conn.commit()
        return jsonify({"ok": True, "author": {"author_id": aid, "name": name,
                                               "local": False}})

    @app.route("/api/pixiv/follow-status")
    def api_pixiv_follow_status():
        """查是否已关注某位 pixiv 作者（纯读，按钮回显用）。

        账号在请求开始时固定: 中途换号/退出时丢弃回包, 不把结果写进新账号缓存。
        """
        aid = str(request.args.get("author_id") or "").strip()
        if not aid.isdigit():
            return jsonify({"ok": False, "error": "只有 pixiv 作者（纯数字 ID）能关注"}), 400
        account = _follow_account_key()
        expected = str(request.args.get("account") or "").strip() or account
        if expected != account:
            return jsonify({"ok": False, "account": account, "account_changed": True,
                            "error": "账号已切换，未查询"}), 409
        sess = _pixiv_http_session()
        if sess is None:
            return jsonify({"ok": False, "account": account,
                            "error": "未登录 pixiv（到设置页登录后再试）"}), 400
        if _follow_account_key() != expected:
            return jsonify({"ok": False, "account": _follow_account_key(),
                            "account_changed": True,
                            "error": "账号已切换，未查询"}), 409
        try:
            followed = web_follow_state(sess, aid)
        except PixivWebActionError as e:
            return jsonify({"ok": False, "account": account,
                            "error": str(e),
                            "cached": _follow_cache_get([aid], account=account).get(aid)}), 502
        if _follow_account_key() != expected:
            return jsonify({"ok": False, "account": _follow_account_key(),
                            "account_changed": True,
                            "error": "账号已切换，查询结果未保存"}), 409
        _follow_cache_set(aid, followed, account=account)
        return jsonify({"ok": True, "author_id": aid, "followed": followed,
                        "account": account})

    @app.route("/api/pixiv/follow", methods=["POST"])
    def api_pixiv_follow():
        """关注 / 取关某位 pixiv 作者。

        body: {"author_id": "...", "follow": true|false, "private"?: bool,
               "account"?: "确认时的账号"}。
        follow 不传 = 按当前状态取反（前端一个按钮来回切）。
        远程写入前核对预期账号与实际会话; 换号后不向新账号发旧批次的写请求。
        """
        data = request.get_json(silent=True) or {}
        aid = str(data.get("author_id") or "").strip()
        if not aid.isdigit():
            return jsonify({"ok": False, "error": "只有 pixiv 作者（纯数字 ID）能关注"}), 400
        account = _follow_account_key()
        expected = str(data.get("account") or "").strip() or account
        if expected != account:
            return jsonify({"ok": False, "account": account, "account_changed": True,
                            "error": "账号已切换，未执行"}), 409
        sess = _pixiv_http_session()
        if sess is None:
            return jsonify({"ok": False, "account": account,
                            "error": "未登录 pixiv（到设置页登录后再关注）"}), 400
        if _follow_account_key() != expected:
            return jsonify({"ok": False, "account": _follow_account_key(),
                            "account_changed": True,
                            "error": "账号已切换，未执行"}), 409
        try:
            want = data.get("follow")
            if want is None:
                want = not web_follow_state(sess, aid)
            want = bool(want)
            if _follow_account_key() != expected:
                return jsonify({"ok": False, "account": _follow_account_key(),
                                "account_changed": True,
                                "error": "账号已切换，未执行"}), 409
            if want:
                web_follow(sess, aid, private=bool(data.get("private")))
            else:
                web_unfollow(sess, aid)
        except PixivWebActionError as e:
            return jsonify({"ok": False, "account": account, "error": str(e)}), 502
        who = aid
        try:
            with _db() as db:
                who = str((db.get_author(aid) or {}).get("name") or aid)
        except Exception:
            pass
        _follow_cache_set(aid, want, account=expected)
        audit_log.record("update", "关注 pixiv 作者",
                         f"{'已关注' if want else '已取关'} {who}（{aid}）", 1)
        _reporter().log(f"{'✅ 已关注' if want else '↩ 已取关'} pixiv 作者 {who}（{aid}）")
        mark_dirty("authors")
        return jsonify({"ok": True, "author_id": aid, "followed": want,
                        "account": expected,
                        "account_changed": _follow_account_key() != expected})

    @app.route("/api/safemode")
    def api_safemode_get():
        """读取安全模式状态 (R18 打码开关)。"""
        from utils.config import load_config
        sm = load_config().get("safemode", {})
        return jsonify({"enabled": bool(sm.get("enabled")), "blur_mode": bool(sm.get("blur_mode", True))})

    @app.route("/api/safemode", methods=["POST"])
    def api_safemode_set():
        """设置安全模式开关 (写回 config/user.json 持久化)。"""
        body = request.get_json(silent=True) or {}
        enabled = bool(body.get("enabled"))
        from utils.config import save_user_config
        try:
            save_user_config({"safemode": {"enabled": enabled}})
        except Exception as e:
            return jsonify({"ok": False, "error": str(e)}), 500
        return jsonify({"ok": True, "enabled": enabled})

    @app.route("/api/ingest")
    def api_ingest_get():
        """读取入库格式设置 (目前只有「入库时自动转为 PNG」)。"""
        from utils.config import INGEST_DEFAULTS, load_config
        ing = load_config().get("ingest", {})
        return jsonify({k: bool(ing.get(k, v)) for k, v in INGEST_DEFAULTS.items()})

    @app.route("/api/ingest", methods=["POST"])
    def api_ingest_set():
        """设置入库格式开关 (写回 config/user.json 持久化)。

        白名单只认 INGEST_DEFAULTS 里的键; 未出现的键不动, 交 _deep_merge 合并。
        保存后下一次入库立即按新设置处理, 不需要重启。
        """
        body = request.get_json(silent=True) or {}
        from utils.config import INGEST_DEFAULTS, save_user_config
        upd = {k: bool(body[k]) for k in INGEST_DEFAULTS if k in body}
        if not upd:
            return jsonify({"ok": False, "error": "没有可识别的入库格式开关"}), 400
        try:
            save_user_config({"ingest": upd})
        except Exception as e:
            return jsonify({"ok": False, "error": str(e)}), 500
        mark_dirty("settings")
        return jsonify({"ok": True, **upd})

    @app.route("/api/launcher")
    def api_launcher_get():
        """读取启动器形态开关 (托盘常驻 / 自动开浏览器 / 壁纸小控件 …)。

        键集以 utils/config.py 的 LAUNCHER_DEFAULTS 为准, 前端设置页照着它画开关;
        default.json 里带 _note 之类的非布尔键不返回, 免得前端还要过滤一遍。"""
        from utils.config import load_config, LAUNCHER_DEFAULTS
        ln = load_config().get("launcher", {})
        return jsonify({k: bool(ln.get(k, v)) for k, v in LAUNCHER_DEFAULTS.items()})

    @app.route("/api/launcher", methods=["POST"])
    def api_launcher_set():
        """改启动器形态开关 (写回 config/user.json 持久化), 存盘后**就地热应用**。

        白名单过滤: 只认 LAUNCHER_DEFAULTS 里的键, 防止前端 POST 一个 _note 或别的节
        把 user.json 写脏。未出现的键不动, 交 _deep_merge 与已有 user.json 合并。

        → 除了
        「启动自动开浏览器」(那一刻才有浏览器可开) 以外全部改成存盘即刻生效。热应用钩子由
        main.py 的 set_launcher_apply 交进来 (web 层碰不到托盘/小控件对象); 逐项结果放进
        ``applied`` 回传, 让界面能如实说清哪一项没立刻生效、为什么。"""
        body = request.get_json(silent=True) or {}
        from utils.config import LAUNCHER_DEFAULTS, save_user_config
        upd = {k: bool(body[k]) for k in LAUNCHER_DEFAULTS if k in body}
        if not upd:
            return jsonify({"ok": False, "error": "没有可识别的启动器开关"}), 400
        try:
            save_user_config({"launcher": upd})
        except Exception as e:
            return jsonify({"ok": False, "error": str(e)}), 500
        applied = None
        hook = _launcher_apply
        if hook is not None:
            try:
                applied = hook(dict(upd))
            except Exception as e:
                applied = {"error": str(e)}
        mark_dirty("settings")
        return jsonify({"ok": True, **upd, "applied": applied})

    # ---------------- 📱 手机访问 (Cloudflare 快速隧道) ----------------
    @app.route("/api/tunnel")
    def api_tunnel_get():
        """手机访问状态: 是否接入了隧道组件、是否开着、当前公网地址。

        地址是**临时域名**, 每次开启都会变; 状态由 main.py 提供 (见 set_tunnel_ctl)。
        设置页据此画开关与地址, 手机端自己不调用这个接口 (地址要在电脑上看)。"""
        from utils.config import load_config
        web = load_config().get("web") or {}
        st = {}
        if _tunnel_status is not None:
            try:
                st = dict(_tunnel_status() or {})
            except Exception as e:
                st = {"error": str(e)}
        return jsonify({
            "ok": True,
            "connected": _tunnel_status is not None,
            "enabled": bool(web.get("mobile_enabled")),
            "pin_set": bool(str(web.get("access_pin") or "").strip()),
            "running": bool(st.get("running")),
            "starting": bool(st.get("starting")),
            "url": str(st.get("url") or ""),
            "error": str(st.get("error") or ""),
        })

    @app.route("/api/tunnel", methods=["POST"])
    def api_tunnel_set():
        """设置手机访问: body ``{"on": bool}`` 和/或 ``{"pin": "123456"}``。

        - ``pin``: 4-12 位数字, 写回 config/user.json 并**就地更新内存里的 _config**
          —— 访问守卫 ``_guard_access`` 读的是 _config, 不更新的话新密码要等重启才生效
          (期间等于没设密码, 不能接受)。
        - ``on``: 开/关隧道。无密码时拒绝开启, ``_start_tunnel`` 里还会再兜一次。"""
        body = request.get_json(silent=True) or {}
        if "on" not in body and "pin" not in body:
            return jsonify({"ok": False, "error": "缺少 on 或 pin 参数"}), 400
        from utils.config import save_user_config
        if "pin" in body:
            pin = str(body.get("pin") or "").strip()
            if not re.fullmatch(r"\d{4,12}", pin):
                return jsonify({"ok": False, "error": "访问密码需要 4-12 位数字"}), 400
            try:
                save_user_config({"web": {"access_pin": pin}})
            except Exception as e:
                return jsonify({"ok": False, "error": f"保存密码失败: {e}"}), 500
            _config.setdefault("web", {})["access_pin"] = pin
        if "on" not in body:
            mark_dirty("settings")
            return jsonify({"ok": True, "pin_set": True})
        if _tunnel_set is None:
            return jsonify({"ok": False, "error": "当前版本未接入手机访问组件"}), 501
        want = bool(body.get("on"))
        try:
            r = dict(_tunnel_set(want) or {})
        except Exception as e:
            return jsonify({"ok": False, "error": str(e)}), 500
        mark_dirty("settings")
        r.setdefault("ok", True)
        r["enabled"] = want
        return jsonify(r), (200 if r.get("ok") else 400)

    # ---------------- 📁 路径设置 (所有路径都要有设置入口) ----------------
    @app.route("/api/paths")
    def api_paths_get():
        """读路径设置: 可改的两个重定向 + 其余位置的只读落点 (给设置页「📁 路径」卡片画)。"""
        return jsonify(_paths_snapshot())

    @app.route("/api/paths", methods=["POST"])
    def api_paths_set():
        """改数据目录 / 临时目录重定向 (写回 config/user.json)。

        空串 = 清除, 回到默认落点。非空必须是**绝对路径且能建出来、能写** —— 校验口径见
        ``_norm_path_override`` / ``_save_path_overrides``。改完**要重启**才生效 (理由见
        ``_paths_snapshot`` 上方的模块注释): 响应里带 ``restart_required`` 让界面如实提示。"""
        body = request.get_json(silent=True) or {}
        payload, err = _save_path_overrides(body)
        if err:
            return jsonify({"ok": False, "error": err}), 400
        mark_dirty("settings")
        return jsonify({"ok": True, "restart_required": True, **payload})

    @app.route("/api/paths/pick", methods=["POST"])
    def api_paths_pick():
        """弹**系统「选择文件夹」对话框**挑数据目录 / 临时目录, 选中即存; 取消什么都不改。

        ``which`` = ``img``(图片目录) / ``data``(数据目录) / ``temp``(临时目录)。浏览器拿不到用户选中目录的绝对
        路径, 所以「选目录」只能由服务端弹原生对话框 (复用 utils/folder_dialog.pick_folder,
        与壁纸夹那处同一套实现)。对话框阻塞当前请求线程到用户选完, dev server 是 threaded,
        不影响别的请求。"""
        body = request.get_json(silent=True) or {}
        which = str(body.get("which") or "data")
        _PICK = {"img": ("img_subdir", "选择图片目录（原始图片都存这里，建议放非系统盘）", "img"),
                 "data": ("data_root_override", "选择数据目录（数据库·日志·缩略图）", "data_root"),
                 "temp": ("temp_root_override", "选择临时目录", "temp_root")}
        if which not in _PICK:
            return jsonify({"ok": False, "error": "未知的路径项"}), 400
        key, title, cur_key = _PICK[which]
        cur = _paths_snapshot()["effective"][cur_key]
        from utils.folder_dialog import pick_folder
        try:
            picked = pick_folder(title, initial=str(cur) if cur else None)
        except Exception as e:
            # 这条路全是 ctypes/COM: 任一环节失败都必须是 JSON, 不能让前端把 500 当"取消"
            return jsonify({"ok": False, "error": f"弹不出系统对话框: {e}"}), 500
        if not picked:
            return jsonify({"ok": False, "cancelled": True, **_paths_snapshot()})
        payload, err = _save_path_overrides({key: picked})
        if err:
            return jsonify({"ok": False, "error": err}), 400
        mark_dirty("settings")
        return jsonify({"ok": True, "saved": True, "restart_required": True, **payload})

    @app.route("/api/paths/temp/clean/task", methods=["POST"])
    def api_paths_temp_clean_task_start():
        """启动/接回一次手动临时目录清理 (设置页共用进度)。

        同一临时目录同时只允许一个执行窗口: 正在运行则重复提交返回 already + 当前
        任务快照; 极小的启动窗口竞争返回 busy + 快照。任务在后台线程逐顶层项推进,
        结果凭任务 id 读取。
        """
        kind, task = _temp_task_start()
        if kind == "busy":
            return jsonify({"status": "busy",
                            "error": "已有临时目录清理任务在执行，请稍后重试",
                            "task": task}), 409
        if kind == "already":
            return jsonify({"status": "ok", "already": True, "task": task})
        return jsonify({"status": "ok", "task": task})

    @app.route("/api/paths/temp/clean/task", methods=["GET"])
    def api_paths_temp_clean_task_status():
        """读取当前手动临时清理任务; 不带 id 或 id 过期一律不返回结果。"""
        tid = str(request.args.get("id") or "").strip()
        with _TEMP_TASK_LOCK:
            if not tid or _TEMP_TASK["id"] != tid:
                return jsonify({"status": "idle", "task": None}), 404
            return jsonify({"status": "ok", "task": _temp_snapshot_locked()})

    @app.route("/api/paths/temp/clean", methods=["POST"])
    def api_paths_temp_clean():
        """一键清空临时目录 (浏览器 profile / 上传缓冲 / 各种临时文件)。

        旧调用保留同步等待与原有返回字段 (ok/removed/freed_mb/sizes), 内部复用
        设置页的后台任务: 空闲时启动同一任务并等它结束; 已有任务在跑则接回等待。
        链接/联接点只删链接本身, 不碰根外数据。
        """
        kind, task = _temp_task_start()
        if kind == "busy":
            if (task and task.get("status") == "running"
                    and task.get("id")):
                task = _temp_task_wait(str(task["id"]), 600.0)
            else:
                return jsonify({"ok": False,
                                "error": "已有临时目录清理任务在执行"}), 409
        elif task and task.get("status") == "running":
            task = _temp_task_wait(str(task.get("id") or ""), 600.0)
        if not task:
            return jsonify({"ok": False, "error": "清理任务状态不可用"}), 500
        if task.get("status") == "error":
            return jsonify({"ok": False,
                            "error": task.get("error") or "清理失败"}), 500
        if task.get("status") == "running":
            return jsonify({"ok": False,
                            "error": "清理超时，请稍后查看任务状态"}), 500
        sizes = _paths_snapshot()["sizes"]
        return jsonify({"ok": True, "removed": int(task.get("cleaned") or 0),
                        "freed_mb": float(task.get("freed_mb") or 0),
                        "sizes": sizes,
                        "skipped": int(task.get("skipped") or 0),
                        "failed": int(task.get("failed") or 0),
                        "freed_bytes": int(task.get("freed_bytes") or 0)})

    # ---------------- ✨ 壁纸文案 AI ----------------
    @app.route("/api/ai")
    def api_ai_get():
        """读壁纸文案 AI 的设置 (给设置页画表单)。

        **不回密钥原文** —— 只回「填过没有 + 后四位」。这是本机自用的界面, 但把可用的密钥
        明文塞进任何响应体都是坏习惯 (页面截图、日志、别人借用这台机器都能顺手看到)。
        """
        from core.ai_text import ai_section
        sec = ai_section()
        key = str(sec.get("api_key") or "")
        return jsonify({"enabled": bool(sec.get("enabled")),
                        "base_url": str(sec.get("base_url") or ""),
                        "model": str(sec.get("model") or ""),
                        "vision": bool(sec.get("vision")),
                        "timeout": int(sec.get("timeout") or 25),
                        "has_key": bool(key),
                        "key_tail": key[-4:] if len(key) >= 8 else ""})

    def _ai_form_upd(body: dict) -> dict:
        """设置页这次填的地址/模型/密钥 → 待写的配置片段。

        ``api_key`` 只在**这次真的传了非空值**时才写 —— 密钥框不回显, 只改模型名的一次提交
        不该把它抹成空。
        """
        upd: dict = {}
        for k in ("base_url", "model"):
            if body.get(k):
                upd[k] = str(body[k]).strip()
        if str(body.get("api_key") or "").strip():
            upd["api_key"] = str(body["api_key"]).strip()
        return upd

    def _ai_save_form(body: dict) -> "tuple | None":
        """存下这次填的配置。返回 ``(响应, 状态码)`` 表示失败了, ``None`` 表示成功。"""
        from utils.config import save_user_config
        upd = _ai_form_upd(body or {})
        if not upd:
            return None
        try:
            save_user_config({"ai_text": upd})
            mark_dirty("settings")
        except Exception as e:
            return jsonify({"ok": False, "error": f"配置保存失败: {e}"}), 500
        return None

    @app.route("/api/ai/test", methods=["POST"])
    def api_ai_test():
        """「🔌 测试连接」: 存下这次填的配置, 再用最便宜的一次请求验一遍。

        接口报错时加回来的 —— 只有一颗按钮
        就没有任何排障入口, 用户只能盲猜是哪一项填错。**不发图、不要求有当前壁纸**,
        地址 / 密钥 / 模型名三项错哪一项, 由接口返回的原话来说明。
        """
        from core.ai_text import AIError, test_connection
        body = request.get_json(silent=True) or {}
        failed = _ai_save_form(body)
        if failed:
            return failed
        try:
            out = test_connection(form=body, log=lambda m: _reporter().log(m))
        except AIError as e:
            return jsonify({"ok": False, "error": str(e)}), 502
        except Exception as e:
            return jsonify({"ok": False, "error": f"{type(e).__name__}: {e}"}), 502
        return jsonify({"ok": True, "model": out.get("model", ""), "ms": out.get("ms", 0)})

    @app.route("/api/ai/run", methods=["POST"])
    def api_ai_run():
        """「⬆ 上传当前壁纸」: 存下这次填的地址/模型/密钥, 给**当前这张壁纸**生成一次文案。

        设置页只留这一颗按钮 —— 点一次 = 保存配置 + 上传当前壁纸 +
        当场拿回「标题 + 氛围句」(同时写进缓存, 桌面小控件随即显示)。换壁纸**不自动**再调
        接口, 所以这条是**同步等待**的 (用户点了就是在等结果)。
        """
        from core.ai_text import AIError, generate_now
        from utils.config import save_user_config
        body = request.get_json(silent=True) or {}
        failed = _ai_save_form(body)
        if failed:
            return failed
        info = trace_current_wallpaper(
            deep=False,
            wall_path=_wallpaper_file(),
            db_factory=_db,
            img_root=Path(paths.user_data(_config["paths"]["img_subdir"])).resolve(),
            img_url_fn=_local_img_url,
            orb_fn=_wall_orb_candidates,
        )
        try:
            out = generate_now(info, form=body, log=lambda m: _reporter().log(m))
        except AIError as e:
            return jsonify({"ok": False, "error": str(e)}), 502
        except Exception as e:
            return jsonify({"ok": False, "error": f"{type(e).__name__}: {e}"}), 502
        # 生成成功才把「已启用」落上 —— 之后 texts_for 读缓存才会认这两行, 设置页也能显示
        # 「已配置」而不是一直「还缺 API 密钥」。
        try:
            save_user_config({"ai_text": {"enabled": True, "vision": True}})
            mark_dirty("settings")
        except Exception:
            pass
        # 文案刚落缓存, 别让小控件干等下一轮 8 秒轮询 —— 立刻捅它一下。
        _notify_widget()
        return jsonify({"ok": True, "title": out.get("title", ""), "mood": out.get("mood", "")})

    # 启动收尾: ① 把上次停在 running 的任务记录标成"异常中断"(关页面后进程被守护线程
    # 直接退出的痕迹), 前端启动时会提示是否继续; ② 把上次的体检报告读回内存。
    try:
        _journal_mark_interrupted()
    except Exception:
        pass
    _ck_load_report_from_disk()

    return app


def _kill_browsers_fast() -> None:
    """退出专用: 直接杀 driver 进程树, 不等 driver.quit() 优雅收尾。

    实测: 页面加载中/会话异常时 quit() 会阻塞十几秒, 这段时间 msedgedriver.exe
    一直锁着程序目录 —— 用户退出后删整个文件夹会提示「被另一个程序占用」。
    taskkill /T 连 Edge 子树一起杀, 退出耗时压到 1s 内; 临时 profile 留给下次
    启动的 temp 清理收敛。"""
    global _search_client, _manual_driver, _search_client_headless
    pids: "list[int]" = []
    for obj in (getattr(_search_client, "_driver", None), _manual_driver):
        try:
            pids.append(int(obj.service.process.pid))
        except Exception:
            pass
    for pid in pids:
        try:
            proc.run(["taskkill", "/F", "/T", "/PID", str(pid)],
                     capture_output=True, timeout=5)
        except Exception:
            pass
    with _client_lock:
        _search_client = None
        _search_client_headless = True
    with _manual_lock:
        _manual_driver = None
    # 兜底: driver 已退出但 Edge 子树逃逸时, 按 profile 特征再扫一遍 ——
    # 否则它们继续持有 profile 句柄, 用户删/改名程序文件夹会提示被占用
    try:
        from utils.browser import kill_orphan_browser_tree
        kill_orphan_browser_tree()
    except Exception:
        pass


def _close_all_browsers() -> None:
    """进程退出前统一收尾, 杀掉共享 Selenium / 手动登录可见浏览器,
    避免按 Ctrl+C / 关窗口后残留 msedge / msedgedriver 占用端口与进程
    (对应「进程不能完全刷新」问题)。"""
    try:
        _reset_search_client()
    except Exception:
        pass
    try:
        with _manual_lock:
            d = _manual_driver
            if d is not None:
                try:
                    d.quit()
                except Exception:
                    pass
                _manual_driver = None
    except Exception:
        pass


# atexit 注册在 create_app 时执行一次: dev server (threaded, use_reloader=False)
# 进程正常退出(Ctrl+C / 关窗口)会触发, 清理残留浏览器进程。
atexit.register(_close_all_browsers)
