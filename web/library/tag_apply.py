"""预览和应用标签分类目录，移动失败时回滚并记录未恢复的文件。"""
from __future__ import annotations

import json
import threading
import time
import uuid
from pathlib import Path

from flask import Flask, jsonify, request

from utils import audit_log, paths
from web.library.maintenance import library_moves
from web.library import tags
from web.library.maintenance.library_tidy import start_move_job
from web.wallpaper.wallpaper_state import _WALL_OP_LOCK


# ===================== 标签类别应用绑定目录（2026-12-01） =====================
# 与「整理文件夹」共用作者/来源子目录规则，但目标分区由标签类别绑定目录决定：
#   目标 = 类别目录 / 作者夹 / 来源子夹（library_moves.expected_folder）。
# 预览与执行都重新计算，并用快照核对绑定、排序、标签命中和文件指纹。

_TAG_APPLY_STATE_LOCK = threading.Lock()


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
    if library_moves.reparse_between(root, target_abs):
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
        resolved = library_moves.resolve_file(img_root, raw)
        key = library_moves.path_key(resolved[0]) if resolved else library_moves.path_key(raw)
        if key:
            reg.setdefault(key, []).append(
                (str(r["artwork_id"]), r["page_num"], raw))
    return reg


def preview(db, img_root, category_id: str, *, wallpaper_file) -> dict:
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
    dir_rel = tags.normalize_category_dir(cat.get("dir_name"), root)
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
    current_key = library_moves.current_wallpaper_key(wallpaper_file)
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
                wt = library_moves.expected_folder(db, meta, winner["dir"])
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
                    resolved = library_moves.resolve_file(root, raw)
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
                    file_key = library_moves.path_key(abs_p)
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
                        "md5": library_moves.file_md5(abs_p),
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
                            target = library_moves.expected_folder(db, meta, dir_rel)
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
                                                      and library_moves.file_md5(dst)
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
        dir_now = tags.normalize_category_dir(w["dir"], img_root)
    except Exception:
        return False, "绑定目录在预览后已失效，请重新预览"
    if dir_now != str(item.get("category_dir") or ""):
        return False, "绑定目录在预览后已变化，请重新预览"
    return True, ""


def _apply_one(db, img_root, item: dict, *, wallpaper_file) -> dict:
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
        current_key = library_moves.current_wallpaper_key(wallpaper_file)
        reg_map = _tag_apply_registrations(db, root)
        # 真正移动前逐文件复核：路径、内容指纹、共享登记、当前桌面、目标占用
        for f in files:
            resolved = library_moves.resolve_file(root, f["from"])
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
            md5 = library_moves.file_md5(src)
            if not f.get("md5") or md5 != str(f.get("md5")):
                return _fail(f"源文件内容在预览后已变化: {f.get('from')}")
            key = library_moves.path_key(src)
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
            rev = library_moves.revert_files(root, done)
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
            rev = library_moves.revert_files(root, done)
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


def apply_category(db, img_root, category_id: str, artwork_ids: list,
                   expected: list, progress_cb=None, *, wallpaper_file) -> dict:
    """执行标签类别应用目录：只处理预览中确认且快照仍一致的作品。"""
    root = Path(img_root).resolve()
    current_preview = preview(db, root, category_id, wallpaper_file=wallpaper_file)
    by_id = {str(x["artwork_id"]): x for x in current_preview["items"]}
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
            rep = _apply_one(db, root, item, wallpaper_file=wallpaper_file)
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


def register(
    app: Flask, *, get_db, get_config, wallpaper_file, cached_reconcile, mark_dirty,
    tidy_jobs, tidy_jobs_lock, tidy_run_guard,
):
    """分类应用和图库整理使用同一份任务表和执行锁。"""
    @app.route("/api/tags/categories/<cid>/apply/preview", methods=["POST"])
    def api_tag_category_apply_preview(cid):
        """标签类别应用目录预览：只计算，不移动文件。"""
        img_root = Path(paths.user_data(get_config()["paths"]["img_subdir"]))
        try:
            with get_db() as db:
                data = preview(db, img_root, cid, wallpaper_file=wallpaper_file)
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
        img_root = Path(paths.user_data(get_config()["paths"]["img_subdir"]))
        job_id = uuid.uuid4().hex
        now = time.time()
        with tidy_jobs_lock:
            for jid, old in list(tidy_jobs.items()):
                if (old.get("state") != "running"
                        and now - (old.get("finished_at") or now) > 7200):
                    tidy_jobs.pop(jid, None)
            for old in tidy_jobs.values():
                if old.get("state") == "running":
                    return jsonify({"status": "error", "job_id": old["id"],
                                    "message": "已有任务正在执行，请查看原任务"}), 409
            job = {"id": job_id, "state": "running", "kind": "tag_category_apply",
                   "cid": str(cid), "stage": "准备应用目录", "done": 0, "total": 0,
                   "current": "", "created_at": now, "finished_at": None,
                   "result": None, "error": None}
            tidy_jobs[job_id] = job

        def _progress(ev: dict) -> None:
            with tidy_jobs_lock:
                job["stage"] = str(ev.get("stage") or job["stage"])
                job["done"] = int(ev.get("done") or 0)
                job["total"] = int(ev.get("total") or 0)
                job["current"] = str(ev.get("current") or "")

        def _run() -> None:
            try:
                with tidy_run_guard:
                    with get_db() as db:
                        rep = apply_category(
                            db, img_root, cid, artwork_ids, expected,
                            progress_cb=_progress, wallpaper_file=wallpaper_file)
                try:
                    cached_reconcile(force=True)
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
                with tidy_jobs_lock:
                    job["state"] = "done"
                    job["result"] = rep
                    job["finished_at"] = time.time()
                    job["stage"] = "应用完成"
                    if job.get("total"):
                        job["done"] = job["total"]
            except Exception as e:
                with tidy_jobs_lock:
                    job["state"] = "error"
                    job["error"] = str(e) or e.__class__.__name__
                    job["finished_at"] = time.time()

        start_move_job(job, tidy_jobs_lock, _run)
        return jsonify({"status": "ok", "job_id": job_id, "state": "running",
                        "stage": "准备应用目录", "done": 0, "total": 0})

    @app.route("/api/tags/categories/<cid>/apply/job/<job_id>", methods=["GET"])
    def api_tag_category_apply_job_status(cid, job_id):
        with tidy_jobs_lock:
            job = tidy_jobs.get(job_id)
            if (not job or job.get("kind") != "tag_category_apply"
                    or str(job.get("cid")) != str(cid)):
                return jsonify({"status": "error",
                                "message": "任务不存在或已过期"}), 404
            return jsonify({"status": "ok", **dict(job)})
