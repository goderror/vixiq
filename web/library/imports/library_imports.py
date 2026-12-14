"""上传图片、从本地路径导入和查询导入进度。"""
from __future__ import annotations

import threading
import time
import uuid
from pathlib import Path

from flask import jsonify, request

from db.store import pixiv_natural_key
from utils import audit_log, paths
from web.library.maintenance.library_reconcile import finish_import
from web.library.library_services import LibraryServices


def register_upload(
    app, services: LibraryServices, *,
    _ingest_image_file, _organize_loose_images, _record_ingested_conversions,
):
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
        img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"]))
        input_root = Path(paths.user_data(services.config()["paths"].get("input_subdir", "input")))
        img_root.mkdir(parents=True, exist_ok=True)
        input_root.mkdir(parents=True, exist_ok=True)
        IMG_EXT = {".jpg", ".jpeg", ".png", ".webp", ".gif"}
        imported, redirected, rejected = [], [], []
        reused, pending, convert_failed = [], [], []
        ingest_records: "list[dict]" = []
        tmpdir = services.new_ingest_tmpdir()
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
            services.cleanup_ingest_tmpdir(tmpdir)
        # 落盘即对账登记 + 离线作者回填 + 根目录散落图即时归位/去重
        rep = finish_import(
            services, img_root, ingest_records,
            record_ingested_conversions=_record_ingested_conversions,
            organize_loose_images=_organize_loose_images,
        )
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


def register_paths(
    app, services: LibraryServices, *,
    _import_build_plan, _import_check_snapshot, _import_execute_plan, _import_replan,
    _import_snapshot, _import_source_key, _pick_files_dialog, _pick_folder_dialog,
):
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
        img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"])).resolve()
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
        img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"])).resolve()
        input_root = Path(paths.user_data(
            services.config()["paths"].get("input_subdir", "input"))).resolve()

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
