"""备份中心耗时任务注册表: 内存任务字典、轮询、过期回收与线程调度。

提供 build_jobs() 在应用内构造单份任务表与锁, 保证每个 app 实例独立。
"""

from __future__ import annotations

import json
import threading
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass

from db.store import BackupRestoreError


def _backup_job_expired(job: dict, now: float, ttl: float) -> bool:
    """任务过期回收: 只回收已结束任务, 从 finished_at 起算。

    正在运行的任务无论多久都不能被清掉; 旧实现按 updated_at 回收会让
    仍在压缩/恢复的任务在 15 分钟后查询 404, 前端误以为任务消失。
    """
    if not isinstance(job, dict) or job.get("state") == "running":
        return False
    finished = job.get("finished_at")
    if finished is None:
        return False
    try:
        return (float(now) - float(finished)) > float(ttl)
    except (TypeError, ValueError):
        return False

class _BackupJobError(RuntimeError):
    def __init__(self, stage, message, snapshot=None):
        self.stage = stage
        self.snapshot = snapshot
        super().__init__(message)


@dataclass(frozen=True, slots=True)
class BackupJobs:
    """备份任务的四项操作入口。"""

    start: Callable
    get: Callable
    update: Callable
    stage_cb: Callable


def build_jobs(*, mark_dirty: Callable) -> BackupJobs:
    # ---- 备份中心耗时操作: 内存任务 + 轮询 (第一批进度) ----
    _BACKUP_JOBS = {}
    _BACKUP_JOB_LOCK = threading.Lock()
    _BACKUP_JOB_TTL = 900

    def _backup_job_cleanup_locked():
        now = time.time()
        for jid, job in list(_BACKUP_JOBS.items()):
            if _backup_job_expired(job, now, _BACKUP_JOB_TTL):
                _BACKUP_JOBS.pop(jid, None)

    _RESTORE_FAILED_INDEX = {
        "校验备份": 0, "备份文件无法读取": 0,
        "等待图库写入结束": 1, "获取独占写入": 1,
        "保存恢复前快照": 2,
        "恢复并检查": 3, "恢复数据库内容": 3, "重新连接并迁移": 3,
        "对比差异": 1, "确认已失效": 1, "确认预览": 1,
    }

    def _restore_failed_index(stage, last_index):
        if stage in _RESTORE_FAILED_INDEX:
            return _RESTORE_FAILED_INDEX[stage]
        return max(0, min(3, int(last_index or 0)))

    def _backup_job_update(jid, **fields):
        with _BACKUP_JOB_LOCK:
            job = _BACKUP_JOBS.get(jid)
            if job is None:
                return
            if "stage" in fields:
                stages = job.get("stages") or []
                if fields["stage"] in stages:
                    job["stage_index"] = stages.index(fields["stage"])
                if fields["stage"] != job.get("stage"):
                    job.setdefault("stage_history", []).append(fields["stage"])
            job.update(fields)
            job["updated_at"] = time.time()

    def _backup_job_stage_cb(jid):
        def cb(stage):
            _backup_job_update(jid, stage=stage)
        return cb

    def _start_backup_job(kind, stages, work):
        stages = list(stages)
        job = {"id": uuid.uuid4().hex, "kind": kind, "stages": stages,
               "stage": stages[0] if stages else "", "stage_index": 0,
               "stage_history": [stages[0]] if stages else [],
               "state": "running", "done": 0, "total": 0,
               "created_at": time.time(), "updated_at": time.time(),
               "finished_at": None, "failed_index": None,
               "result": None, "error": None, "error_stage": None,
               "snapshot": None, "rolled_back": None, "rollback_error": None}
        with _BACKUP_JOB_LOCK:
            _backup_job_cleanup_locked()
            _BACKUP_JOBS[job["id"]] = job
        jid = job["id"]

        def _run():
            try:
                result = work(jid)
                _backup_job_update(jid, state="ok", result=result,
                                   finished_at=time.time(),
                                   stage=(stages[-1] if stages else "完成"))
                try:
                    if kind == "backup":
                        mark_dirty("backups", "ops")
                    elif kind == "restore":
                        mark_dirty("backups", "artworks", "pages", "stats", "ops")
                    elif kind == "restore-image":
                        mark_dirty("backups", "artworks", "pages", "stats", "ops")
                    elif kind == "save-as":
                        mark_dirty("ops")
                except Exception:
                    pass
            except BackupRestoreError as e:
                failed = (_restore_failed_index(e.stage, job.get("stage_index"))
                          if kind == "restore" else None)
                _backup_job_update(jid, state="error", error=str(e),
                                   error_stage=e.stage, snapshot=e.snapshot,
                                   rolled_back=e.rolled_back,
                                   rollback_error=e.rollback_error,
                                   failed_index=failed,
                                   finished_at=time.time(),
                                   stage=e.stage)
            except _BackupJobError as e:
                _backup_job_update(jid, state="error", error=str(e),
                                   error_stage=e.stage, snapshot=e.snapshot,
                                   finished_at=time.time(),
                                   stage=e.stage)
            except Exception as e:
                _backup_job_update(jid, state="error",
                                   error=str(e).splitlines()[0] or str(e),
                                   error_stage=job.get("stage"),
                                   finished_at=time.time())
        threading.Thread(target=_run, daemon=True,
                         name=f"backup-job-{kind}").start()
        return jid

    def _backup_job_get(jid):
        with _BACKUP_JOB_LOCK:
            job = _BACKUP_JOBS.get(jid)
            if job is None:
                return None
            return json.loads(json.dumps(job, ensure_ascii=False))
    return BackupJobs(
        start=_start_backup_job,
        get=_backup_job_get,
        update=_backup_job_update,
        stage_cb=_backup_job_stage_cb,
    )
