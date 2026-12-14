"""自动 PNG 转换与待处理清理模块。"""
from __future__ import annotations

import uuid
from pathlib import Path

from db.store import pixiv_natural_key


def cleanup_pending(img_root: Path, *, open_db, recycle_verified_file):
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
        with open_db() as db:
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
                with open_db() as db:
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
                with open_db() as db:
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
        ok, note, changed = recycle_verified_file(
            src, exp_md5, exp_size, owned=_owned_now)
        if not ok:
            # 回收未完成 (含回收后归属变化): 当前文件本轮保持原样, 同样排除补登记
            blocked.add(cur)
            errors.append({"name": pending,
                           "reason": f"{note}，可在页详情重试回收"})
            continue
        try:
            with open_db() as db:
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


def convert_new_disk_files(img_root: Path, *, open_db, cleanup_pending, remove_if_identity):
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
    _cleaned, _cleanup_errors, _cleanup_blocked = cleanup_pending(img_root)
    errors.extend(_cleanup_errors)
    blocked.update(_cleanup_blocked)
    if not ingest_auto_png():
        return 0, 0, errors, sorted(blocked)
    from core.image_format import (
        PublishRejected, _publish_new_file, apply_ingest_format,
    )
    from utils.hashutil import md5_of
    from utils.file_identity import file_identity, unlink_if_identity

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
        with open_db() as db:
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
        with open_db() as db:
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
        src_ident = file_identity(p)
        identity = _identity(p)
        if identity is None or src_ident is None:
            blocked.add(rel)
            errors.append({"name": p.name, "reason": "源文件身份无法确认，本次跳过"})
            continue
        if (int(src_ident.get("size", -1)) != identity[0]
                or int(src_ident.get("mtime_ns", -1)) != identity[1]
                or identity[2] != src_md5):
            blocked.add(rel)
            errors.append({"name": p.name, "reason": "源文件身份无法确认，本次跳过"})
            continue
        # 候选归属复核: 期间已被登记/已有页/指纹命中旧记录 → 走原安全规则
        try:
            with open_db() as db:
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
            with open_db() as db:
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
            remove_if_identity(target, cand_md5, cand_size)
            blocked.add(rel)
            failed += 1
            errors.append({"name": p.name, "reason": f"登记失败，已保留原文件: {e}"})
            continue
        # 登记已提交; 清理前复核页归属、在位产物与源身份
        try:
            with open_db() as db:
                rec = db.get_page_conversion(reg_id, reg_page)
        except Exception:
            rec = None
        cur_rel = str((rec or {}).get("local_path") or "").replace("\\", "/")
        if cur_rel != rel_png:
            remove_if_identity(target, cand_md5, cand_size)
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
        replaced = _identity(p) != identity
        if not replaced:
            # 按初始文件对象身份删除: 核验与删除绑定同一句柄, 避免误删新文件
            try:
                result, reason = unlink_if_identity(
                    p, {**src_ident, "md5": src_md5})
            except Exception as exc:
                result, reason = "kept", str(exc)
            replaced = result == "replaced"
        else:
            reason = ""
            result = ""
        if replaced:
            blocked.add(rel)
            errors.append({"name": p.name,
                           "reason": "PNG 已登记，但原文件已变化，未删除"})
            converted += 1
            continue
        if result != "removed":
            # 记录「已登记 PNG，原件待处理」, 跨扫描/重启/开关切换续办
            try:
                with open_db() as db:
                    db.set_pending_recycle(
                        reg_id, reg_page, rel, src_md5, identity[0])
            except Exception:
                pass
            blocked.add(rel)
            errors.append({"name": p.name,
                           "reason": f"PNG 已登记，原件待回收（可在页详情重试）: {reason}"})
            converted += 1
            continue
        converted += 1
    return converted, failed, errors, sorted(blocked)
