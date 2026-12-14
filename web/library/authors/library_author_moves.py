"""批量修改作品作者时，逐件规划、移动文件并更新数据库。

移动复用壁纸操作锁。_BATCH_AUTHOR_STATE_LOCK 只保护回退失败记录。
"""

from __future__ import annotations

import json
import threading
import time
from pathlib import Path

from core.wallpaper_trace import wallpaper_file
from utils import paths
from web.library.maintenance import library_moves
from web.library.maintenance.library_moves import _tidy_parent_prefix, expected_folder as _tidy_expected_folder
from web.wallpaper.wallpaper_state import _WALL_OP_LOCK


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
        resolved = library_moves.resolve_file(img_root, raw)
        key = library_moves.path_key(resolved[0]) if resolved else library_moves.path_key(raw)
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
    if library_moves.reparse_between(root, target_abs):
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
    current_key = library_moves.current_wallpaper_key(wallpaper_file)
    errors, moves, pages = [], [], []
    targets = set()
    for r in local:
        pn = r["page_num"]
        raw = str(r["local_path"] or "").strip()
        snap = {"page_num": pn, "from": "", "to": "", "size": None,
                "mtime_ns": None, "md5": "", "exists": False}
        pages.append(snap)
        resolved = library_moves.resolve_file(root, raw)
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
                         "md5": library_moves.file_md5(src), "exists": True})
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
        key = library_moves.path_key(src)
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
        current_key = library_moves.current_wallpaper_key(wallpaper_file)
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
                    or library_moves.file_md5(src) != str(m["md5"])):
                return _finish("failed", f"源文件在移动前已变化: {m['from']}")
            if dst.exists():
                return _finish("failed", f"目标已存在: {m['to']}")
            if not _batch_author_target_ok(root, m["to"]):
                return _finish("failed", f"目标路径含软链接/目录联接: {m['to']}")
            key = library_moves.path_key(src)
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
            rev = library_moves.revert_files(root, done)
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
            rev = library_moves.revert_files(root, done)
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


def batch_author_place(db, img_root, artwork_ids: list, new_author: str,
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
