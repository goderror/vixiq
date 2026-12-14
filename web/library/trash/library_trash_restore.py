"""图库回收站的全部恢复任务，负责批次核对、文件恢复与失败回退。"""

from __future__ import annotations

import hashlib
import json
import os
import threading
import time
import uuid
from pathlib import Path

from utils import audit_log, paths
from web.library.library_services import LibraryServices


# 图库回收站「全部恢复」共用任务: 确认/结果按作品或图片, 执行进度按本次文件数
_trash_restore_lock = threading.Lock()
_trash_restore_task = {
    "id": "", "kind": "", "batch_key": "", "state": "idle", "stage": "",
    "done": 0, "total": 0, "candidate_total": 0, "message": "",
    "result": None, "error": None, "created_at": None, "finished_at": None,
}


def snapshot() -> dict:
    with _trash_restore_lock:
        return dict(_trash_restore_task)


def batch_key(kind: str, ids: "list[str]",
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


def begin(kind: str, batch_key: str, candidate_total: int):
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


def _update(task_id: str, **fields) -> None:
    with _trash_restore_lock:
        if _trash_restore_task.get("id") != task_id:
            return
        _trash_restore_task.update(fields)


def finish(task_id: str, result=None, error: str = "",
           message: str = "") -> None:
    with _trash_restore_lock:
        if _trash_restore_task.get("id") != task_id:
            return
        _trash_restore_task["result"] = result
        _trash_restore_task["error"] = error or None
        _trash_restore_task["message"] = message or (error or "")
        _trash_restore_task["state"] = "error" if error else "done"
        _trash_restore_task["finished_at"] = time.time()


def _move_file(f: dict, trash_root: Path, img_root: Path) -> str:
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


def _drop_duplicate(f: dict, trash_root: Path,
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


def _rollback(moved: "list[dict]", trash_root: Path,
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


def _plan_one(db, kind: str, cand: dict, img_root: Path,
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


def run(
    task_id: str, kind: str, ids: "list[str]", items: "list[dict]",
    *, services: LibraryServices, get_trash_root, reporter, mark_dirty,
) -> None:
    """按确认批次逐个候选恢复: 先核对位置, 再按本次文件清单搬回并登记。

    每个候选只有文件全部安全落位且登记成功才计入「已恢复」; 搬回/登记失败
    会回退已搬文件并保留回收标记, 失败项仍可在回收站查看和重试。"""
    try:
        unit = "个作品" if kind == "artwork" else "张图片"
        candidates = ([{"artwork_id": str(x)} for x in ids] if kind == "artwork"
                      else [{"artwork_id": str(x.get("artwork_id")),
                             "page_num": int(x.get("page_num"))} for x in items])
        img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"]))
        trash_root = get_trash_root()
        _update(task_id, stage="核对恢复位置", done=0, total=0,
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
        with services.db() as db:
            for cand in candidates:
                plan, skip = _plan_one(
                    db, kind, cand, img_root, trash_root)
                if skip:
                    skipped.append(skip)
                else:
                    plans.append(plan)
                    total_files += len(plan["files"])
            _update(task_id, stage="恢复中", done=0,
                    total=total_files)
            for plan in plans:
                moved: "list[dict]" = []
                already: "list[dict]" = []
                errors: "list[str]" = []
                for f in plan["files"]:
                    try:
                        status = _move_file(f, trash_root, img_root)
                        if status == "moved":
                            moved.append(f)
                        else:
                            already.append(f)
                    except Exception as e:
                        errors.append(f"{f['src']}: {e}")
                    done += 1
                    _update(task_id, done=done)
                if errors:
                    rb = _rollback(moved, trash_root, img_root)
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
                    rb = _rollback(moved, trash_root, img_root)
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
                    rb = _rollback(moved, trash_root, img_root)
                    register_failed.append({
                        "item": plan["item"],
                        "error": str(e) or e.__class__.__name__,
                        "rollback_errors": rb[:5]})
                    continue
                if res["skipped"]:
                    rb = _rollback(moved, trash_root, img_root)
                    skip = dict(res["skipped"][0])
                    if rb:
                        skip["rollback_errors"] = rb[:5]
                    skipped.append(skip)
                    continue
                n = len(res["restored_artworks"]) + len(res["restored_pages"])
                if n <= 0:
                    rb = _rollback(moved, trash_root, img_root)
                    skipped.append({
                        "item": plan["item"], "type": "not_trashed",
                        "detail": "登记时已不在回收站（可能已被别处处理）",
                        "rollback_errors": rb[:5]})
                    continue
                # 原位同内容副本: 登记成功后再按实际内容复核并清理回收站副本
                for f in already:
                    why = _drop_duplicate(f, trash_root, img_root)
                    if why:
                        reporter().log(f"♻️ 回收站恢复副本保留: {why}")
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
        finish(task_id, result=result, message=msg)
        if restored or skipped or move_failed or register_failed:
            audit_log.record("update", "从回收站全部恢复", msg, restored,
                             ids=sorted(restored_aids) or None)
            mark_dirty("artworks", "pages", "facets", "stats", "search", "ops",
                       ids=sorted(restored_aids))
        for item in move_failed + register_failed:
            for e in item.get("rollback_errors") or []:
                reporter().log(f"♻️ 回收站恢复回退失败: {e}")
    except Exception as e:
        finish(task_id, error=str(e) or e.__class__.__name__)
