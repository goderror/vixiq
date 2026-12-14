"""缺失清理后台任务模块：持有任务状态与执行锁，提供 start/snapshot。"""
from __future__ import annotations

import copy
import hashlib
import threading
import time
import uuid
from pathlib import Path

from utils import audit_log, paths

from web.library.library_services import LibraryServices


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


def snapshot(task_id: str | None = None) -> dict | None:
    with _MISS_TASK_LOCK:
        if task_id is not None and (not task_id or _MISS_TASK["id"] != task_id):
            return None
        return _miss_snapshot_locked()


def start(services: LibraryServices, ids: list[str], recycle_files: bool, *, mark_dirty) -> dict:
    batch_key = ",".join(sorted(ids)) + "|" + ("1" if recycle_files else "0")
    tid = None
    acquired = False
    handoff = False
    try:
        with _MISS_TASK_LOCK:
            if _MISS_TASK["status"] == "running":
                if (_MISS_TASK["batch_key"] == batch_key
                        and _MISS_TASK["recycle_files"] == recycle_files
                        and sorted(_MISS_TASK["ids"] or []) == sorted(ids)):
                    return {"status": "ok", "already": True,
                                    "task": _miss_snapshot_locked()}
                return {
                    "status": "busy",
                    "error": "已有清理任务在执行，请等它完成后再提交",
                    "task": _miss_snapshot_locked(),
                }
            if not _MISS_EXEC_LOCK.acquire(blocking=False):
                return {
                    "status": "busy",
                    "error": "已有清理任务在执行，请等它完成后再提交",
                    "task": _miss_snapshot_locked(),
                }
            acquired = True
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
                _miss_run(tid, ids, recycle_files, services=services, mark_dirty=mark_dirty)
            except Exception as e:
                with _MISS_TASK_LOCK:
                    if _MISS_TASK["id"] == tid:
                        _MISS_TASK.update({
                            "status": "error", "stage": "",
                            "finished_at": time.time(),
                            "error": f"清理任务异常：{type(e).__name__}: {e}"})
            finally:
                _MISS_EXEC_LOCK.release()

        threading.Thread(target=_task, daemon=True,
                         name="clean-missing").start()
        # 线程已启动，执行锁改由 _task 的 finally 释放，主线程不再释放
        handoff = True
    except Exception as e:
        msg = f"无法启动清理线程：{type(e).__name__}: {e}"
        if tid:
            with _MISS_TASK_LOCK:
                if _MISS_TASK["id"] == tid:
                    _MISS_TASK.update({"status": "error", "stage": "",
                                       "finished_at": time.time(),
                                       "error": msg})
        return {"status": "error", "message": msg}
    finally:
        if acquired and not handoff:
            _MISS_EXEC_LOCK.release()
    return {"status": "ok", "task": started}

def _miss_run(
    task_id: str,
    ids: "list[str]",
    recycle_files: bool,
    *,
    services: LibraryServices,
    mark_dirty,
) -> None:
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
        rep = services.cached_reconcile(force=True)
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
        with services.db() as db:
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

    img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"]))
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
            with services.db() as db:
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
                rep2 = services.cached_reconcile(force=True)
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
                        with services.db() as db:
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
                    labels = services.labels_inline(to_clean)   # 删库前取标题/作者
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
                    with services.db() as db:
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
                    with services.db() as db:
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
                n, bad = services.recycle_files(to_recycle)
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
