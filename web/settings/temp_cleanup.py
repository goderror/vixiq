"""手动清理临时目录。同步入口与设置页共用任务、完成事件和执行锁。"""
from __future__ import annotations

import copy
import os
import threading
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, ContextManager

from flask import jsonify, request

from utils import paths

from web.library.imports import ingest_temp


@dataclass(frozen=True)
class TempCleanupServices:
    """锁和忙状态由实际使用目录的业务提供，不在清理模块里复制。"""
    use_lock: ContextManager
    client_lock: ContextManager
    manual_lock: ContextManager
    downloads_busy: Callable[[], bool]
    browser_busy: Callable[[], bool]
    get_paths: Callable[[], dict]
    reporter: Callable
    mark_dirty: Callable


def _empty_task() -> dict:
    return {
        "id": "", "status": "idle", "stage": "", "done": 0, "total": 0,
        "current": "", "cleaned": 0, "skipped": 0, "failed": 0,
        "freed_bytes": 0, "freed_mb": 0.0,
        "skipped_items": [], "failed_items": [], "errors": [],
        "empty": False, "error": "", "root": "", "created_at": 0.0,
        "finished_at": 0.0, "result": None,
    }


# 🧹 手动清理临时目录: 设置页点击后后台逐顶层项清理; 同一时间只允许一个执行窗口。
# 与启动/atexit 的 paths._cleanup_temp 分开 —— 手动清理要逐项报告, 且链接/联接点
# 只删链接本身, 不碰根外数据。
_TEMP_TASK_LOCK = threading.Lock()
_TEMP_EXEC_LOCK = threading.Lock()
_TEMP_TASK = _empty_task()
# 完成事件不能放进 _TEMP_TASK (deepcopy 对 Lock/Event 会失败); 只保留当前任务的。
_TEMP_TASK_EVENTS: "dict[str, threading.Event]" = {}
# 测试钩子 (生产为 None): 覆盖临时根 / 在 scan、item 阶段插入动作。
_TEMP_TASK_ROOT = None
_TEMP_TASK_HOOK = None


def _temp_snapshot_locked() -> dict:
    return copy.deepcopy(_TEMP_TASK)


def _end_execution(task_id: str) -> None:
    """通知同步等待方。启动失败由请求方调用，成功启动后由后台线程调用。"""
    try:
        with _TEMP_TASK_LOCK:
            ev = _TEMP_TASK_EVENTS.get(task_id)
        if ev is not None:
            ev.set()
    finally:
        _TEMP_EXEC_LOCK.release()


def _temp_call_hook(phase: str, **info) -> None:
    hook = _TEMP_TASK_HOOK
    if not hook:
        return
    try:
        hook(phase, info)
    except Exception:
        pass


def _temp_active_reasons(root: Path, services: TempCleanupServices) -> dict[str, str]:
    """只跳过本临时根下仍在使用的顶层项。无法确认占用情况时保留对应目录。"""
    out = {f"pixiv_mem_db_{os.getpid()}": "当前进程正在使用的数据库临时目录"}
    try:
        if services.downloads_busy():
            out["downloads"] = "下载任务正在使用"
    except Exception:
        out["downloads"] = "无法确认下载任务状态"

    name = "browser"
    try:
        browser = Path(os.path.abspath(paths.browser_temp_root()))
        try:
            rel = browser.relative_to(os.path.abspath(root))
        except ValueError:
            return out
        if len(rel.parts) == 1:
            name = rel.parts[0]
            if services.browser_busy():
                out[name] = "搜索或登录浏览器正在使用"
    except Exception:
        out[name] = "无法确认浏览器状态"
    return out


def _temp_run(task_id: str, root: Path, services: TempCleanupServices) -> None:
    """后台执行一次手动临时目录清理; 每个顶层项结算后才推进 N。"""
    def upd(**kw) -> None:
        with _TEMP_TASK_LOCK:
            if _TEMP_TASK["id"] == task_id:
                _TEMP_TASK.update(kw)

    def is_current() -> bool:
        with _TEMP_TASK_LOCK:
            return _TEMP_TASK["id"] == task_id

    def fail(msg: str) -> None:
        upd(status="error", stage="", current="", error=msg,
            finished_at=time.time())
        try:
            services.reporter().warn(f"🧹 临时目录清理失败: {msg}")
        except Exception:
            pass

    def settle(outcome: str, name: str, reason: str = "",
               freed: int = 0) -> bool:
        with _TEMP_TASK_LOCK:
            if _TEMP_TASK["id"] != task_id:
                return False
            _TEMP_TASK["done"] = int(_TEMP_TASK["done"]) + 1
            _TEMP_TASK["current"] = ""
            _TEMP_TASK["freed_bytes"] = (int(_TEMP_TASK["freed_bytes"])
                                         + max(0, int(freed or 0)))
            if outcome == "cleaned":
                _TEMP_TASK["cleaned"] = int(_TEMP_TASK["cleaned"]) + 1
            elif outcome == "skipped":
                _TEMP_TASK["skipped"] = int(_TEMP_TASK["skipped"]) + 1
                if len(_TEMP_TASK["skipped_items"]) < 50:
                    _TEMP_TASK["skipped_items"].append(
                        {"name": name, "reason": reason})
            else:
                _TEMP_TASK["failed"] = int(_TEMP_TASK["failed"]) + 1
                if len(_TEMP_TASK["failed_items"]) < 50:
                    _TEMP_TASK["failed_items"].append(
                        {"name": name, "reason": reason})
                if len(_TEMP_TASK["errors"]) < 50:
                    _TEMP_TASK["errors"].append(f"{name}：{reason}")
            return True

    try:
        if not root.is_dir():
            fail(f"临时目录不可用：{root}")
            return
        try:
            entries = paths.list_temp_entries(root)
        except OSError as e:
            fail(f"无法读取临时目录：{e}")
            return
        _temp_call_hook("scan", root=str(root), entries=entries)
        total = len(entries)
        upd(stage="cleaning", total=total)
        if not total:
            with _TEMP_TASK_LOCK:
                if _TEMP_TASK["id"] != task_id:
                    return
                _TEMP_TASK.update({
                    "status": "done", "stage": "", "current": "",
                    "done": 0, "cleaned": 0, "skipped": 0, "failed": 0,
                    "freed_bytes": 0, "freed_mb": 0.0, "empty": True,
                    "finished_at": time.time(),
                    "result": {"total": 0, "cleaned": 0, "skipped": 0,
                               "failed": 0, "freed_bytes": 0, "freed_mb": 0.0,
                               "empty": True, "skipped_items": [],
                               "failed_items": [], "root": str(root)},
                })
            services.mark_dirty("settings")
            try:
                services.reporter().log("🧹 临时目录为空，无需清理")
            except Exception:
                pass
            return

        def _active_reason(name: str) -> str:
            return _temp_active_reasons(root, services).get(name) or ""

        def _remove_one(entry: dict) -> dict:
            try:
                return paths.remove_temp_entry(entry, root)
            except Exception as e:
                return {"outcome": "failed",
                        "reason": f"{type(e).__name__}: {e}", "freed": 0}

        for idx, entry in enumerate(entries):
            if not is_current():
                return
            name = str(entry.get("name") or "")
            upd(current=name)
            _temp_call_hook("item", name=name, index=idx, total=total)
            # 扫描后任务可能刚开始用 downloads / browser: 每项删前重查当前使用状态。
            if name == "downloads":
                with services.use_lock:
                    reason = _active_reason(name)
                    if reason:
                        settle("skipped", name, reason)
                        continue
                    res = _remove_one(entry)
            elif ingest_temp.INGEST_PREFIX and str(name).startswith(
                    ingest_temp.INGEST_PREFIX):
                # 导入目录: 与导入方同一把锁复核活跃登记后再删; 复核异常则跳过。
                try:
                    with services.use_lock:
                        if ingest_temp.is_active(name):
                            settle("skipped", name, "导入任务正在使用")
                            continue
                        res = _remove_one(entry)
                except Exception as e:
                    settle("skipped", name,
                           f"无法确认导入状态: {type(e).__name__}: {e}")
                    continue
            elif name == "browser":
                # 反搜登记、搜索客户端和登录窗口都可能新建 profile。
                # 使用与启动方相同的锁，最后核对和删除之间不再允许新任务进入。
                with services.use_lock, services.client_lock, services.manual_lock:
                    reason = _active_reason(name)
                    if reason:
                        settle("skipped", name, reason)
                        continue
                    res = _remove_one(entry)
            else:
                reason = _active_reason(name)
                if reason:
                    settle("skipped", name, reason)
                    continue
                res = _remove_one(entry)
            outcome = str((res or {}).get("outcome") or "failed")
            if outcome not in ("cleaned", "skipped", "failed"):
                outcome = "failed"
            settle(outcome, name, str((res or {}).get("reason") or ""),
                   int((res or {}).get("freed") or 0))

        with _TEMP_TASK_LOCK:
            if _TEMP_TASK["id"] != task_id:
                return
            cleaned = int(_TEMP_TASK["cleaned"])
            skipped = int(_TEMP_TASK["skipped"])
            failed = int(_TEMP_TASK["failed"])
            freed_bytes = int(_TEMP_TASK["freed_bytes"])
            freed_mb = round(freed_bytes / 1048576, 2)
            result = {
                "total": total, "cleaned": cleaned, "skipped": skipped,
                "failed": failed, "freed_bytes": freed_bytes,
                "freed_mb": freed_mb, "empty": False,
                "skipped_items": list(_TEMP_TASK["skipped_items"]),
                "failed_items": list(_TEMP_TASK["failed_items"]),
                "root": str(root),
            }
            _TEMP_TASK.update({
                "status": "done", "stage": "", "current": "",
                "done": cleaned + skipped + failed, "cleaned": cleaned,
                "skipped": skipped, "failed": failed,
                "freed_bytes": freed_bytes, "freed_mb": freed_mb,
                "empty": False, "finished_at": time.time(), "result": result,
            })
        services.mark_dirty("settings")
        try:
            services.reporter().log(f"🧹 临时目录已清理: 清理 {cleaned} 项, "
                            f"跳过 {skipped}, 失败 {failed}, 释放 {freed_mb} MB")
        except Exception:
            pass
    except Exception as e:
        fail(f"清理任务异常：{type(e).__name__}: {e}")


def _temp_task_start(services: TempCleanupServices) -> tuple[str, dict]:
    """启动或接回清理。线程接手之前的所有失败都由请求线程释放执行锁。"""
    with _TEMP_TASK_LOCK:
        if _TEMP_TASK["status"] == "running":
            return "already", _temp_snapshot_locked()
    if not _TEMP_EXEC_LOCK.acquire(blocking=False):
        with _TEMP_TASK_LOCK:
            return "busy", _temp_snapshot_locked()

    handed_off = False
    tid = ""
    try:
        with _TEMP_TASK_LOCK:
            if _TEMP_TASK["status"] == "running":
                return "already", _temp_snapshot_locked()
            tid = uuid.uuid4().hex
            _TEMP_TASK_EVENTS.clear()
            _TEMP_TASK.update(_empty_task(), id=tid, created_at=time.time())
            _TEMP_TASK_EVENTS[tid] = threading.Event()
            try:
                root = (Path(_TEMP_TASK_ROOT) if _TEMP_TASK_ROOT is not None
                        else paths.temp_root())
            except Exception as exc:
                _TEMP_TASK.update(status="error", error=f"临时目录不可用：{exc}",
                                  finished_at=time.time())
                return "started", _temp_snapshot_locked()
            _TEMP_TASK.update(status="running", stage="scanning", root=str(root))
            started = _temp_snapshot_locked()

        def _task():
            try:
                _temp_run(tid, root, services)
            finally:
                _end_execution(tid)

        threading.Thread(target=_task, daemon=True, name="temp-clean").start()
        handed_off = True
        return "started", started
    except Exception as exc:
        msg = f"无法启动清理线程：{type(exc).__name__}: {exc}"
        with _TEMP_TASK_LOCK:
            if not tid:
                _TEMP_TASK.update(_empty_task())
                _TEMP_TASK_EVENTS.clear()
            _TEMP_TASK.update(status="error", stage="", finished_at=time.time(), error=msg)
            # 从未进入扫描，不引用旧任务的列表。快照初始化本身失败时也可返回错误。
            return "started", dict(_TEMP_TASK)
    finally:
        if not handed_off:
            _end_execution(tid)


def _temp_task_wait(task_id: str, timeout: float = 600.0) -> "dict | None":
    with _TEMP_TASK_LOCK:
        ev = _TEMP_TASK_EVENTS.get(task_id)
    if ev is not None:
        ev.wait(timeout)
    with _TEMP_TASK_LOCK:
        if _TEMP_TASK["id"] == task_id:
            return _temp_snapshot_locked()
    return None


def register(app, services: TempCleanupServices):
    @app.route("/api/paths/temp/clean/task", methods=["POST"])
    def api_paths_temp_clean_task_start():
        """启动/接回一次手动临时目录清理 (设置页共用进度)。

        同一临时目录同时只允许一个执行窗口: 正在运行则重复提交返回 already + 当前
        任务快照; 极小的启动窗口竞争返回 busy + 快照。任务在后台线程逐顶层项推进,
        结果凭任务 id 读取。
        """
        kind, task = _temp_task_start(services)
        if kind == "busy":
            return jsonify({"status": "busy",
                            "error": "已有临时目录清理任务在执行，请稍后重试",
                            "task": task}), 409
        if kind == "already":
            return jsonify({"status": "ok", "already": True, "task": task})
        return jsonify({"status": "ok", "task": task})

    @app.route("/api/paths/temp/clean/task", methods=["GET"])
    def api_paths_temp_clean_task_status():
        """读取当前手动临时清理任务; 不带 id 或 id 过期一律不返回结果。"""
        tid = str(request.args.get("id") or "").strip()
        with _TEMP_TASK_LOCK:
            if not tid or _TEMP_TASK["id"] != tid:
                return jsonify({"status": "idle", "task": None}), 404
            return jsonify({"status": "ok", "task": _temp_snapshot_locked()})

    @app.route("/api/paths/temp/clean", methods=["POST"])
    def api_paths_temp_clean():
        """一键清空临时目录 (浏览器 profile / 上传缓冲 / 各种临时文件)。

        旧调用保留同步等待与原有返回字段 (ok/removed/freed_mb/sizes), 内部复用
        设置页的后台任务: 空闲时启动同一任务并等它结束; 已有任务在跑则接回等待。
        链接/联接点只删链接本身, 不碰根外数据。
        """
        kind, task = _temp_task_start(services)
        if kind == "busy":
            if (task and task.get("status") == "running"
                    and task.get("id")):
                task = _temp_task_wait(str(task["id"]), 600.0)
            else:
                return jsonify({"ok": False,
                                "error": "已有临时目录清理任务在执行"}), 409
        elif task and task.get("status") == "running":
            task = _temp_task_wait(str(task.get("id") or ""), 600.0)
        if not task:
            return jsonify({"ok": False, "error": "清理任务状态不可用"}), 500
        if task.get("status") == "error":
            return jsonify({"ok": False,
                            "error": task.get("error") or "清理失败"}), 500
        if task.get("status") == "running":
            return jsonify({"ok": False,
                            "error": "清理超时，请稍后查看任务状态"}), 500
        sizes = services.get_paths()["sizes"]
        return jsonify({"ok": True, "removed": int(task.get("cleaned") or 0),
                        "freed_mb": float(task.get("freed_mb") or 0),
                        "sizes": sizes,
                        "skipped": int(task.get("skipped") or 0),
                        "failed": int(task.get("failed") or 0),
                        "freed_bytes": int(task.get("freed_bytes") or 0)})
