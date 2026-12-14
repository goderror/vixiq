"""图库查重、整理与认领。"""
from __future__ import annotations

import threading
import time
import uuid
from pathlib import Path

from flask import jsonify, request

from utils import audit_log, paths
from web.library.library_services import LibraryServices


def start_move_job(job, jobs_lock, target):
    """启动目录移动任务。线程未能启动时也要结束任务，避免阻塞后续整理和分类应用。"""
    try:
        threading.Thread(target=target, daemon=True).start()
    except Exception as exc:
        with jobs_lock:
            job["state"] = "error"
            job["error"] = str(exc) or type(exc).__name__
            job["finished_at"] = time.time()
        raise


def register_dedup(app, services: LibraryServices):
    @app.route("/api/library/dedup", methods=["POST"])
    def api_library_dedup():
        """🧹 清理重复副本: 按 MD5 分组, 每组保留作者文件夹内的一份, 删其余。"""
        img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"]))
        root_resolved = img_root.resolve()
        removed, kept, groups = [], [], 0
        with services.db() as db:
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


def register(
    app, services: LibraryServices, *,
    _tidy_apply_plans, _tidy_build_plans, _tidy_jobs, _tidy_jobs_lock, _tidy_run_guard,
):
    @app.route("/api/library/tidy/preview", methods=["POST"])
    def api_library_tidy_preview():
        """整理文件夹预览: 扫描图库生成规范化计划 (不移动任何文件)。"""
        img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"]))
        plans = []
        with services.db() as db:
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


    def _tidy_running_job():
        with _tidy_jobs_lock:
            for _j in _tidy_jobs.values():
                if _j.get("state") == "running":
                    return _j
        return None

    def _tidy_after_apply(rep: dict) -> None:
        """整理完成后的收尾: 强制对账 + 审计。同步接口与后台任务共用。"""
        try:
            services.cached_reconcile(force=True)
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
        img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"]))
        with _tidy_run_guard:
            with services.db() as db:
                rep = _tidy_apply_plans(db, img_root, plan_ids, expected)
        _tidy_after_apply(rep)
        return jsonify({"status": "ok", **rep})

    @app.route("/api/library/tidy/apply/job", methods=["POST"])
    def api_library_tidy_apply_job():
        """后台执行整理计划: 前端轮询计数, 避免同步请求看不到进度。"""
        data = request.get_json(silent=True) or {}
        plan_ids = data.get("plans")
        expected = data.get("expected") or None
        img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"]))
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
                    with services.db() as db:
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

        start_move_job(job, _tidy_jobs_lock, _run)
        return jsonify({"status": "ok", "job_id": job_id})

    @app.route("/api/library/tidy/apply/job/<job_id>", methods=["GET"])
    def api_library_tidy_apply_job_status(job_id):
        with _tidy_jobs_lock:
            job = _tidy_jobs.get(job_id)
            if not job:
                return jsonify({"status": "error",
                                "message": "任务不存在或已过期"}), 404
            return jsonify({"status": "ok", **dict(job)})


def register_claim(app, services: LibraryServices):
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
        with services.db() as db:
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
                             f"{services.labels_inline([artwork_id])} 归入作者「{name}」({claim_aid})",
                             updated, ids=[artwork_id])
        return jsonify({"status": "ok", "updated": updated,
                        "author_id": claim_aid, "name": name})
