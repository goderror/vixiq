"""缩略图设置接口和后台任务。启动预热与各应用实例共用同一份进度。"""
from __future__ import annotations

import threading
import time
import uuid
from pathlib import Path

from flask import jsonify, request

from utils import paths
from web.media import thumb_cache
from web.media.thumb_cache import ThumbServices


_WAIT_STEPS = 50  # 清空缓存前最多等待预热 5 秒
_thumb_warm_state = {"running": False, "done": False, "abort": False}
_thumb_warm_thread = None

# 设置页三个缩略图缓存操作共用一条可重开的任务状态
_thumb_task_lock = threading.Lock()
_thumb_task = {
    "id": "", "kind": "", "state": "idle", "stage": "", "done": 0,
    "total": 0, "message": "", "result": None, "error": None,
    "created_at": None, "finished_at": None,
}


def _thumb_task_snapshot() -> dict:
    with _thumb_task_lock:
        return dict(_thumb_task)


def _thumb_task_begin(kind: str, stage: str, *, force=True, task_id=None):
    """原子登记任务。只有清空缓存可以接替正在运行的预热。"""
    with _thumb_task_lock:
        active = _thumb_task.get("state") == "running"
        warming = _thumb_warm_state["running"]
        if active and not (kind == "clear" and _thumb_task["kind"] == "warm"):
            return dict(_thumb_task), False
        if warming and kind != "clear":
            return dict(_thumb_task), False
        if kind == "warm" and not force and _thumb_warm_state["done"]:
            return None, False

        task_id = task_id or uuid.uuid4().hex
        if kind == "warm":
            # 线程尚未启动时也算忙，清空不能从登记和启动之间穿过。
            _thumb_warm_state.update(running=True, done=False, abort=False, task_id=task_id)
        elif kind == "clear" and warming:
            _thumb_warm_state["abort"] = True
        _thumb_task.update(id=task_id, kind=kind, state="running", stage=stage,
                           done=0, total=0, message="", result=None, error=None,
                           created_at=time.time(), finished_at=None)
        return dict(_thumb_task), True


def _thumb_task_update(task_id: str, **fields) -> None:
    with _thumb_task_lock:
        if _thumb_task.get("id") == task_id and _thumb_task["state"] == "running":
            _thumb_task.update(fields)


def _thumb_task_finish(task_id: str, result=None, error: str = "", message: str = "") -> None:
    global _thumb_warm_thread
    with _thumb_task_lock:
        if _thumb_warm_state.get("task_id") == task_id:
            completed = not error and not _thumb_warm_state["abort"]
            _thumb_warm_state.update(running=False, done=completed, abort=False, task_id=None)
            _thumb_warm_thread = None
        # 清空可能已接替本轮预热，旧线程只释放自身状态，不覆盖清空进度。
        if _thumb_task.get("id") != task_id:
            return
        _thumb_task.update(result=result, error=error or None, message=message or error,
                           state="error" if error else "done", finished_at=time.time())


def _thumb_progress_cb(task_id: str):
    def _cb(ev: dict) -> None:
        _thumb_task_update(task_id, stage=str(ev.get("stage") or ""),
                           done=int(ev.get("done") or 0),
                           total=int(ev.get("total") or 0))
    return _cb


def abort_warm() -> None:
    """程序退出和清空缓存使用同一停止信号。"""
    with _thumb_task_lock:
        if _thumb_warm_state["running"]:
            _thumb_warm_state["abort"] = True


def _warm(services: ThumbServices, task_id: str):
    if _thumb_warm_state["abort"]:
        return None, "缩略图预热已中止"
    rep = services.reporter()
    with services.db() as db:
        rels = [r["local_path"] for r in db.conn.execute(
            "SELECT DISTINCT local_path FROM pages "
            "WHERE local_path IS NOT NULL AND local_path != ''").fetchall()]
    if not rels:
        return {"total": 0, "generated": 0, "existing": 0, "failed": 0}, "没有可预热的图片"

    img_root = Path(paths.user_data(services.get_config()["paths"]["img_subdir"]))
    # 每轮只解析一次目录，避免逐页创建目录或把同一批图写到不同的库。
    directory = thumb_cache._thumb_dir()
    pending = []
    cached = 0
    for rel in rels:
        if _thumb_warm_state["abort"]:
            return None, "缩略图预热已中止"
        source = img_root / rel
        try:
            if not source.is_file():
                continue
        except OSError:
            continue
        if thumb_cache._thumb_cached(source, "img", rel, directory=directory):
            cached += 1
        else:
            pending.append((source, rel))

    total = cached + len(pending)
    _thumb_task_update(task_id, stage="预热缩略图", done=cached, total=total)
    if pending:
        rep.log(f"🖼 开始后台预热缩略图: 缺 {len(pending)}/{total} 张…")
    generated = failed = 0
    for i, (source, rel) in enumerate(pending, 1):
        if _thumb_warm_state["abort"]:
            rep.log(f"🖼 缩略图预热已中止, 已处理 {i - 1}/{len(pending)}")
            return None, "缩略图预热已中止"
        if thumb_cache._get_thumb(source, "img", rel, directory=directory) is not None:
            generated += 1
        else:
            failed += 1
        _thumb_task_update(task_id, done=cached + i)
        if i % 300 == 0:
            rep.log(f"🖼 缩略图预热中: {i}/{len(pending)}")
        time.sleep(0.02)  # 让路用户请求

    if pending:
        rep.log(f"🖼 缩略图预热完成: {generated} 张就绪, {failed} 张失败(浏览时回退原图)")
    else:
        rep.log(f"🖼 缩略图缓存已就绪 (全库 {total} 张), 无需预热")
    result = {"total": total, "generated": generated, "existing": cached, "failed": failed}
    return result, (f"已检查 {total} 张：已生成 {generated} 张，"
                    f"已存在 {cached} 张，失败 {failed} 张")


def _complete(task_id, result, message):
    error = message if result and result.get("stopped_warm") is False else ""
    _thumb_task_finish(task_id, result=result, message=message, error=error)
    return error


def _launch(task, worker):
    """启动失败或工作线程抛错都要发布终态，后续请求才可继续。"""
    global _thumb_warm_thread
    task_id = task["id"]

    def run():
        try:
            _complete(task_id, *worker(task_id))
        except Exception as exc:
            _thumb_task_finish(task_id, error=str(exc) or type(exc).__name__)

    try:
        thread = threading.Thread(target=run, daemon=True)
        if task["kind"] == "warm":
            with _thumb_task_lock:
                _thumb_warm_thread = thread
        thread.start()
    except Exception as exc:
        detail = str(exc).splitlines()
        error = "无法启动后台任务：" + (detail[0] if detail else type(exc).__name__)
        _thumb_task_finish(task_id, error=error)
        return error
    return None


def _begin_warm(services, *, force, task_id=None):
    task, created = _thumb_task_begin("warm", "核对缩略图", force=force, task_id=task_id)
    if created:
        _launch(task, lambda tid: _warm(services, tid))
        current = _thumb_task_snapshot()
        if current["id"] == task["id"]:
            task = current
    return task, created


def warm_thumbs_background(services: ThumbServices, force=False, task_id=None):
    """主程序启动时只预热一次，设置页可强制重扫。"""
    task, _ = _begin_warm(services, force=force, task_id=task_id)
    return task if task and task["kind"] == "warm" else None


def _thumbs_stats(services: ThumbServices) -> dict:
    """返回缩略图缓存统计: 文件数 + 总字节数 + 失效缩略图数 + 当前任务。"""
    d = thumb_cache._thumb_dir()
    count = 0
    total = 0
    try:
        for p in d.iterdir():
            if p.is_file():
                count += 1
                try:
                    total += p.stat().st_size
                except OSError:
                    pass
    except Exception:
        pass
    try:
        _total_n, orphans_n, skipped = thumb_cache._thumbs_orphan_count(services)
    except Exception:
        orphans_n, skipped = 0, ["unknown"]
    with _thumb_task_lock:
        warming = _thumb_warm_state["running"]
        done = _thumb_warm_state["done"]
        task = dict(_thumb_task)
    return {
        "count": count,
        "size_bytes": total,
        "size_mb": round(total / 1024 / 1024, 1),
        "orphans": orphans_n,
        "invalid": orphans_n,
        "scan_complete": not skipped,
        "skipped_roots": skipped,
        "warming": warming,
        "done": done,
        "task": task,
    }


def _clear_thumbs_cache(progress=None) -> dict:
    """预热彻底停止后才允许删除。超时保留停止信号，等待线程自行收尾。"""
    was_warming = bool(_thumb_warm_state["running"])
    if was_warming:
        if progress:
            progress({"stage": "停止预热", "done": 0, "total": 0})
        abort_warm()
        for _ in range(_WAIT_STEPS):
            if not _thumb_warm_state["running"]:
                break
            time.sleep(0.1)
        if _thumb_warm_state["running"]:
            return {"deleted": 0, "total": 0, "failed": [],
                    "was_warming": True, "stopped_warm": False}

    result = thumb_cache.clear_files(progress)
    with _thumb_task_lock:
        _thumb_warm_state["done"] = False
    return {**result, "was_warming": was_warming, "stopped_warm": True}


def _cleanup_message(kind, result):
    if result.get("stopped_warm") is False:
        return "预热未能及时停止，本次未清理，请稍后重试"
    if not result.get("scan_complete", True):
        roots = "、".join(result.get("skipped_roots") or [])
        return "部分缓存根暂时不可用" + (f"（{roots}）" if roots else "") + "，本次未清理"
    total = result["total"]
    deleted = result["deleted"]
    failed = result["failed"]
    if kind == "clear":
        if total <= 0:
            msg = "没有缓存文件可清理"
        elif not failed:
            msg = f"已清空 {deleted} 个缓存文件"
        else:
            msg = (f"已处理 {total} 个缓存文件：清空成功 {deleted} 个，"
                   f"未清空 {len(failed)} 个（{failed[0].get('error') or '原因未知'}）")
        return msg + ("（已停止预热）" if result.get("was_warming") else "")
    if total <= 0:
        return "没有失效缩略图"
    if not failed:
        return f"已清理 {deleted} 张失效缩略图"
    return (f"已处理 {total} 张失效缩略图：清理成功 {deleted} 张，"
            f"未清理 {len(failed)} 张（{failed[0].get('error') or '原因未知'}）")


def _cleanup(services, kind, task_id):
    progress = _thumb_progress_cb(task_id)
    if kind == "clear":
        result = _clear_thumbs_cache(progress)
    else:
        result = thumb_cache._clear_thumbs_orphans(services, progress)
    return result, _cleanup_message(kind, result)


def register(app, services: ThumbServices):
    def _busy(task):
        return jsonify({"status": "error", "busy": True, "task": task,
                        "message": "已有另一项缩略图任务正在执行"}), 409

    def _start_warm(*, legacy=False):
        task, created = _begin_warm(services, force=True)
        if not created:
            if legacy:
                if task["kind"] == "warm":
                    return jsonify({"status": "already_running"})
                return jsonify({"status": "already_running", "task": task})
            if task["kind"] == "warm":
                return jsonify({"status": "ok", "task": task, "reused": True})
            return _busy(task)
        if task["state"] == "error":
            return jsonify({"status": "error", "error": task["error"], "task": task}), 500
        if legacy:
            return jsonify({"status": "started", "task": task})
        return jsonify({"status": "ok", "task": task, "reused": False})

    def _start_cleanup(kind, *, background):
        stage = "停止预热" if kind == "clear" else "核对缩略图"
        task, created = _thumb_task_begin(kind, stage)
        if not created:
            return _busy(task)

        def worker(task_id):
            result, message = _cleanup(services, kind, task_id)
            services.mark_dirty("thumbs")
            return result, message

        if background:
            error = _launch(task, worker)
            if error:
                return jsonify({"status": "error", "error": error}), 500
            return jsonify({"status": "ok", "task": _thumb_task_snapshot()})

        # 兼容早期同步入口。沿用请求结束时的刷新通知，不再重复登记。
        try:
            result, message = _cleanup(services, kind, task["id"])
        except Exception as exc:
            _thumb_task_finish(task["id"], error=str(exc) or type(exc).__name__)
            raise
        error = _complete(task["id"], result, message)
        if error:
            return jsonify({"status": "error", "error": error, **result}), 409
        if kind == "clear":
            services.reporter().log(f"🖼 缩略图缓存已清空: 删除 {result['deleted']} 个文件")
        elif result["deleted"]:
            services.reporter().log(f"🧹 缩略图失效缓存已清理: 删除 {result['deleted']} 个")
        return jsonify({"status": "ok", **result})

    @app.route("/api/thumbs/stats", methods=["GET"])
    def api_thumbs_stats():
        """返回 thumbs/ 缓存统计 (文件数/大小/失效数/当前任务)。设置页卡片用。"""
        return jsonify(_thumbs_stats(services))

    @app.route("/api/thumbs/task", methods=["GET"])
    def api_thumbs_task():
        """读取当前/最近一次缩略图缓存任务; 关闭设置页后再回来可接回。"""
        return jsonify({"status": "ok", "task": _thumb_task_snapshot()})

    @app.route("/api/thumbs/task", methods=["POST"])
    def api_thumbs_task_start():
        """启动缩略图缓存任务: warm / clear / clear-orphans 共用一条任务状态。

        clear 可以抢占正在运行的预热 (先停止预热再清空); 其他组合返回 busy,
        由前端接回当前任务, 不重复启动。"""
        data = request.get_json(silent=True) or {}
        action = str(data.get("action") or "").strip()
        if action not in ("warm", "clear", "clear-orphans"):
            return jsonify({"status": "error", "error": "未知操作"}), 400
        if action == "warm":
            return _start_warm()
        return _start_cleanup(action, background=True)

    @app.route("/api/thumbs/warm", methods=["POST"])
    def api_thumbs_warm():
        return _start_warm(legacy=True)

    @app.route("/api/thumbs/clear", methods=["POST"])
    def api_thumbs_clear():
        return _start_cleanup("clear", background=False)

    @app.route("/api/thumbs/clear-orphans", methods=["POST"])
    def api_thumbs_clear_orphans():
        return _start_cleanup("clear-orphans", background=False)
