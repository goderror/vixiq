"""浏览器心跳、页面告别、退出通知和浏览器收尾。守护线程仍由 main.py 管理。"""
from __future__ import annotations

import os
import threading
import time

from flask import jsonify

from utils import proc


# 多个应用实例对应同一个进程，退出线程只启动一次。
_quit_lock = threading.Lock()
_quitting = False


def is_quitting() -> bool:
    with _quit_lock:
        return _quitting


def register(app, *, get_heartbeat):
    @app.route("/api/heartbeat")
    def api_heartbeat():
        # 其它标签页仍在使用或页面刷新后恢复，取消告别倒计时。
        get_heartbeat().update(last=time.time(), ever=True, bye_at=0.0)
        return jsonify({"ok": True})

    @app.route("/api/bye", methods=["POST"])
    def api_bye():
        # pagehide 也可能由刷新触发，是否退出由启动器的心跳守护线程判断。
        get_heartbeat()["bye_at"] = time.time()
        return jsonify({"ok": True})


def _run_steps(*actions):
    """单项通知或清理失败时仍尝试剩下的步骤。"""
    for action in actions:
        try:
            action()
        except Exception:
            pass


def register_quit(app, *, get_quit_hook, reporter, publish, cancel, abort_warm, kill_browsers):
    def run_hook():
        # main.py 可以在创建应用之后挂接托盘、小控件和隧道的收尾动作。
        hook = get_quit_hook()
        if hook is not None:
            hook()

    def stop_service(announced):
        announced.wait()
        time.sleep(0.8)  # 给浏览器留出接收 HTTP 响应和 SSE 广播的时间
        try:
            # os._exit 不运行 atexit，退出前要主动释放托盘、隧道和浏览器。
            _run_steps(lambda: print("🧹 正在清理...", flush=True),
                       run_hook, cancel, abort_warm, kill_browsers)
        finally:
            os._exit(0)

    @app.route("/api/app/quit", methods=["POST"])
    def api_app_quit():
        global _quitting
        with _quit_lock:
            if _quitting:
                return jsonify({"status": "already_quitting"})
            try:
                announced = threading.Event()
                threading.Thread(target=stop_service, args=(announced,), daemon=True).start()
            except Exception:
                return jsonify({"status": "error", "error": "无法启动退出任务，请重试"}), 500
            _quitting = True

        # 线程成功启动后才能通知所有页面关闭。报告或广播异常也不能阻止收尾。
        try:
            _run_steps(
                lambda: reporter().log("⏻ 收到退出指令, 正在停止服务并释放端口…"),
                lambda: publish({"type": "app_quit"}),
            )
        finally:
            announced.set()
        return jsonify({"status": "quitting"})


def kill_browsers_fast(*, search_driver, detach_manual_driver, clear_search_client):
    """快速退出时直接清理驱动进程树，避免页面加载中的 driver.quit() 长时间阻塞。"""
    def stop_driver(driver):
        if driver is None:
            return
        pid = int(driver.service.process.pid)
        proc.run(["taskkill", "/F", "/T", "/PID", str(pid)], capture_output=True, timeout=5)

    def clean_orphans():
        from utils.browser import kill_orphan_browser_tree
        kill_orphan_browser_tree()

    # 先让登录尝试失效，再等待驱动进程结束，避免等待期间登录线程继续写入。
    try:
        manual_driver = detach_manual_driver()
    except Exception:
        manual_driver = None
    _run_steps(
        lambda: stop_driver(search_driver),
        lambda: stop_driver(manual_driver),
        clear_search_client,
        clean_orphans,
    )


def close_all_browsers(*, reset_search_client, detach_manual_driver):
    """正常退出时关闭共享搜索客户端和手动登录浏览器。"""
    def close_manual():
        driver = detach_manual_driver()
        if driver is not None:
            driver.quit()

    _run_steps(reset_search_client, close_manual)
