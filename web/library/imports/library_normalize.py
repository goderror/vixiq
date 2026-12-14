"""待处理图片转 PNG 的预览、执行和任务进度。"""
from __future__ import annotations

import json
import threading
import time
import uuid
from pathlib import Path

from flask import jsonify, request

from utils import audit_log, paths
from web.library.library_services import LibraryServices
from web.library.trash.library_recycle import recycle_verified_file
from web.library.imports.library_conversion_files import conversion_owned


def register(
    app, services: LibraryServices, *,
    _normalize_preview_issue, _normalize_preview_take, _reconcile_state,
):
    def _normalize_preview_run(progress=None) -> dict:
        """4B-3: 预览手动放入的静态 JPG/WEBP/BMP/TIF 转为 PNG 的计划。

        只读: 转换结果写在应用临时目录, 用后即删; 不碰图库文件。
        同页已有 PNG 或目标 PNG 已存在时只报告冲突, 不签发确认令牌。
        同步接口与后台任务共用; progress 只报告真实张数, 不按计时估算。"""
        from core.image_format import actual_format_info, normalize_to_png
        rep = services.cached_reconcile(force=True)
        if not getattr(rep, "root_available", True):
            return {
                "status": "error",
                "error": "图库不可用：磁盘未连接或图库目录无法访问",
                "root_available": False, "items": [],
            }
        try:
            img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"]))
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
        tmpdir = services.new_ingest_tmpdir()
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
                with services.db() as db:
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
                    ident_before = services.jpg_source_identity(src)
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
                    ident = services.jpg_source_identity(src)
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
            services.cleanup_ingest_tmpdir(tmpdir)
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
        rep = services.cached_reconcile(force=True)
        if not getattr(rep, "root_available", True):
            return {
                "status": "error",
                "error": "图库不可用：磁盘未连接或图库目录无法访问",
                "root_available": False,
            }
        try:
            img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"]))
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
                ident = services.jpg_source_identity(src)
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
                with services.db() as db0:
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
                    ident2 = services.jpg_source_identity(src)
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
                services.remove_if_identity(target, new_md5, new_size)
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
                with services.db() as db:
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
                removed = services.remove_if_identity(target, new_md5, new_size)
                if created_foreign:
                    try:
                        with services.db() as db2:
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
                        rec_ok, rec_note, _rec_changed = recycle_verified_file(
                            src, now_md5, now_size,
                            recycle_files=services.recycle_files,
                            owned=lambda: conversion_owned(
                                services.db, aid, pg, target, target_rel,
                                new_md5, new_size),
                        )
                        if rec_ok:
                            rec_n, rec_bad = 1, []
                        else:
                            rec_n = 0
                            rec_bad = [rec_note or "回收失败"]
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
            services.kick_metadata_fill()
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
