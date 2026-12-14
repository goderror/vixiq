"""反搜收件箱采纳入库。同步和后台入口共用任务、锁和源文件身份检查。"""
from __future__ import annotations

import copy
import hashlib
import os
import threading
import time
import uuid
from pathlib import Path

from flask import Flask, jsonify, request

from utils import audit_log, paths
from utils.file_identity import unlink_if_identity as _unlink_by_identity
from utils.file_identity import copy_if_content as _copy_if_content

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


def register(
    app: Flask,
    *,
    get_config,
    get_db,
    reporter,
    record_ingested_conversions,
    mark_dirty,
    resolve_input,
    get_custom_src_dir,
    file_change_token,
):
    """注册采纳接口，输入路径与反搜和丢弃操作使用同一套边界检查。"""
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
            with get_db() as db:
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
                with get_db() as db:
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
                with get_db() as db:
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
                reporter().warn(f"📥 收件箱入库失败: {msg}")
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
                src = resolve_input(input_root, rel)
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
                src = resolve_input(input_root, rel)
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
                record_ingested_conversions(img_root, ingest_records)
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
                reporter().log(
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
        handoff = False
        try:
            input_root = Path(paths.user_data(
                get_config()["paths"].get("input_subdir", "input"))).resolve()
            img_root = Path(paths.user_data(get_config()["paths"]["img_subdir"])).resolve()
            dest_dir = img_root / get_custom_src_dir()
            try:
                dest_dir.mkdir(parents=True, exist_ok=True)
            except Exception as e:
                return "busy", {"status": "error", "error": f"图库目录不可用：{e}"}
            with _ADOPT_TASK_LOCK:
                if _ADOPT_TASK["status"] == "running":
                    same = _ADOPT_TASK["batch_key"] == batch_key
                    return ("already" if same else "busy"), _adopt_snapshot_locked()
                tid = uuid.uuid4().hex
                started = {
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
                }
                _ADOPT_TASK.update(copy.deepcopy(started))
                ev = threading.Event()
                _ADOPT_TASK_EVENTS.clear()
                _ADOPT_TASK_EVENTS[tid] = ev
                started = _adopt_snapshot_locked()

            def _task() -> None:
                try:
                    _adopt_run(tid, requested, input_root, img_root, dest_dir)
                finally:
                    try:
                        _adopt_event_set(tid)
                    finally:
                        _ADOPT_EXEC_LOCK.release()

            try:
                threading.Thread(
                    target=_task, daemon=True, name="reverse-adopt").start()
                handoff = True
            except Exception as e:
                msg = f"无法启动入库线程：{type(e).__name__}: {e}"
                with _ADOPT_TASK_LOCK:
                    if _ADOPT_TASK["id"] == tid:
                        _ADOPT_TASK.update({"status": "error", "stage": "",
                                            "error": msg,
                                            "finished_at": time.time()})
                _adopt_event_set(tid)
            return "started", started
        finally:
            if not handoff:
                _ADOPT_EXEC_LOCK.release()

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
