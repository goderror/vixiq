"""库对账：把磁盘扫描结果与数据库状态对齐并缓存报告。"""
from __future__ import annotations

import threading
import time
from pathlib import Path

from db.store import ReconcileReport
from utils import paths


# ---------- 图库 ↔ 磁盘对账 (带 TTL 缓存, 避免每次筛选都全扫磁盘) ----------
# 全盘 reconcile 一次约 300ms (扫描 1700+ 文件), 每次查询热路径都会触发;
# TTL 从 60s 提到 300s, 普通浏览/搜索/翻页不再频繁全扫, 只有「缺失文件」筛选
# (api_library_items force) 和手动同步/导入才强制重扫, 保证那些入口结果即时准确。
_RECONCILE_TTL = 300.0
_reconcile_state = {"ts": 0.0, "rep": None}
# 定时轮询专用只读对账缓存: 只报告差异, 绝不登记/改写; 与写缓存分开, 避免
# 冷缓存 periodic 抢先登记新图 (2026-11-26 返修)。两份缓存各自以 (根目录, skip_rels)
# 为键, 命中时必须核对键, 否则换库/改跳过集会串用旧报告。
_reconcile_ro_state = {"ts": 0.0, "rep": None, "root": None}
# 对账锁: 全盘扫描期间并发调用 (15s 轮询/同步/导入/自检) 可能同时看到 rep=None 各自开扫,
# 造成重复扫描 + 日志重复。加锁后同一时刻只有一个扫描, 其余等待复用结果。
# 缓存键 = (resolve 后的根目录, 实际 skip_rels 集合); 键不符即视为未命中。
_reconcile_lock = threading.Lock()


def _skip_key(skip_rels) -> frozenset:
    """skip_rels 归一为集合键: None 与 [] 同键, 顺序/重复不影响。"""
    if not skip_rels:
        return frozenset()
    return frozenset(str(r) for r in skip_rels)


def scan_complete(report) -> bool:
    """报告是否可作为完整结果复用: 根目录可用且扫描完整。"""
    if report is None:
        return False
    if not bool(getattr(report, "root_available", True)):
        return False
    return not bool(getattr(report, "scan_incomplete", False))


def cached_reconcile(
    force: bool = False,
    write: bool = True,
    skip_rels: "list[str] | None" = None,
    *,
    config,
    open_db,
    write_state,
    read_state,
):
    """返回最近一次(≤ TTL)的磁盘对账结果; force=True 强制重扫(前端刷新/同步)。

    write=False: 只读扫描 (不登记/不改写), 供定时轮询; 使用独立的只读缓存。
    两份缓存均以 resolve 后的图库根目录 + 实际 skip_rels 集合为键, 避免换库/
    测试临时目录/不同跳过集时复用旧报告。不可用、扫描不完整的报告不作为完整
    结果复用; 扫描异常向外传播, 下次调用可重试。
    结果用于图库的 file_missing 标记与清理缺失。

    2026-11-21 第 4 项: 扫描前先确认图库根目录可访问。外接盘没接上时既不能 500,
    也不能拿一次空扫描把全部作品判成「缺失」 —— 返回 root_available=False 的空报告,
    缺失/清理入口全部暂缓; 盘接回后下一次调用立即重扫。"""
    img_root = paths.user_data(config["paths"]["img_subdir"])
    img_path = Path(img_root)
    # 非空 skip_rels 先做快照再传 DB, 避免扫描期间调用方改动入参
    skip_snapshot = list(skip_rels) if skip_rels else None
    skip_key = _skip_key(skip_rels)
    state = write_state if write else read_state
    try:
        root_key = str(img_path.resolve())
    except Exception:
        # 根路径解析失败: 不复用缓存, 直接按不可用报告返回
        root_key = None
    root_ok = img_path.is_dir()
    if not root_ok:
        # 用户手动删掉图片目录后也不该让图库接口 500: 父目录可写时照旧补建空目录
        try:
            img_path.mkdir(parents=True, exist_ok=True)
            root_ok = img_path.is_dir()
        except Exception:
            root_ok = False

    def _usable(t: float) -> bool:
        """当前缓存是否可直接复用: 必须在锁内调用。"""
        return (not force
                and state.get("root") == root_key
                and state.get("skip") == skip_key
                and (state.get("ts") or 0.0) > 0.0
                and scan_complete(state.get("rep"))
                and (t - state["ts"]) <= _RECONCILE_TTL)

    if not root_ok:
        # 不可用报告不写入可复用结果: 保持 ts<=0, 下次调用必重扫
        rep = ReconcileReport(
            missing_ids=[], empty_dirs=[], corrupt_files=[],
            scanned_images=0, new_pages_linked=0, db_artwork_count=0,
            root_available=False)
        with _reconcile_lock:
            state.update(rep=rep, ts=0.0, root=root_key, skip=skip_key)
        return rep

    # 一次持锁完成: 缓存命中判定 + 扫描 + 写缓存 + 返回, 避免锁外读共享 state
    with _reconcile_lock:
        if _usable(time.time()):
            return state["rep"]
        if write:
            # 写操作开始前先让只读缓存失效, 避免扫描期间轮询命中旧只读报告
            read_state.update(ts=0.0, rep=None)
        # 扫描开始即作废当前缓存: 失败/不完整时不会命中旧报告
        state.update(ts=0.0, rep=None)
        with open_db() as db:
            rep = db.reconcile_output(
                img_root, verify_corrupt=False, write=write,
                skip_rels=skip_snapshot)
            if write:
                # 外来作品标题随文件移动刷新 (懒收敛: 整理/同步/归档搬走的 ext_ 标题不再过期)
                try:
                    db.refresh_ext_titles()
                except Exception:
                    pass
        # 扫描异常直接传播: 下次可重试; 不完整报告只返回/缓存但 ts=0 不当有效命中
        state.update(rep=rep, ts=time.time() if scan_complete(rep) else 0.0,
                     root=root_key, skip=skip_key)
        if write and scan_complete(rep):
            # 写扫描成功后让只读缓存失效, 下一次定时轮询重新看真实状态
            read_state.update(ts=0.0, rep=None)
        return rep


def finish_import(services, img_root, ingest_records, *, record_ingested_conversions, organize_loose_images):
    """导入收尾: 对账、登记转换、收养作者、清理孤儿并整理散图。"""
    rep = services.cached_reconcile(force=True)
    record_ingested_conversions(img_root, ingest_records)
    if not scan_complete(rep):
        return rep
    with services.db() as db:
        services.adopt_authors_from_folders(db, img_root)
        db.cleanup_orphans()
    if organize_loose_images(img_root) != 0:
        rep = services.cached_reconcile(force=True)
    if scan_complete(rep) and rep.new_pages_linked > 0:
        services.kick_metadata_fill()
    return rep


def reconcile_to_json(rep) -> dict:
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
