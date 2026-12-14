# -*- coding: utf-8 -*-
"""登录管理端点: 账号状态/头像代理/可见浏览器自动登录/显示与隐藏共享浏览器/退出登录。

登录并发约束 (本模块唯一持有): _manual_lock 保护 _manual_driver、_login_state、
_login_attempt 三者。每轮登录用 _login_attempt 的令牌标识, 线程在关键节点
先重验令牌, 被取消或被新一轮顶替后即作废, 不再发布 driver、写 cookie/账号或改状态。
凭据保存与退出互斥。打开或关闭浏览器、查询用户、重置搜索客户端都在锁外执行。
"""
from __future__ import annotations

import threading
import time
from pathlib import Path
from urllib.request import Request

from flask import Response, jsonify
from utils.net import urlopen

from web.account import pixiv_account

_PIXIV_LOGIN_URL = "https://accounts.pixiv.net/login?lang=zh"
_POLL_SECONDS = 2.5      # 轮询间隔
_POLL_TIMEOUT = 600      # 最长等 10 分钟

_manual_lock = threading.Lock()
_manual_driver = None  # 登录用的可见浏览器 driver
# waiting 包括浏览器启动阶段。登录成功或超时后仍保留窗口，直到下次登录或主动关闭。
_login_state = {"state": "idle", "account": None, "msg": ""}
_login_attempt = None  # 当前轮登录令牌; None=无在途轮次


def _msg_of(e: Exception) -> str:
    """异常首行摘要; 空时退回类名 (splitlines 可能返回空列表, 直接 [0] 会崩)。"""
    line = (str(e).splitlines() or [""])[0]
    return line or type(e).__name__


def _safe_quit(driver) -> None:
    """关闭窗口, 失败忽略。只在锁外调用。"""
    if driver is None:
        return
    try:
        driver.quit()
    except Exception:
        pass


def _detach_locked():
    """锁内摘掉并返回当前 driver (调用方须已持有 _manual_lock)。"""
    global _manual_driver
    driver, _manual_driver = _manual_driver, None
    return driver


def _invalidate_and_detach_locked():
    """锁内: 作废令牌、复位状态、摘掉旧 driver。
    调用方须已持有 _manual_lock; 返回的 driver 由调用方在锁外 quit。"""
    global _login_attempt
    _login_attempt = None
    _login_state.update(state="idle", account=None, msg="")
    return _detach_locked()


def detach_manual_driver():
    """作废在途登录并摘掉旧 driver, 返回它供调用方 (关闭程序/取消) 在锁外关闭。"""
    with _manual_lock:
        return _invalidate_and_detach_locked()


def manual_browser_busy() -> bool:
    """登录浏览器是否仍在用 (临时目录清理用)。

    列表阶段只做快照读, 不加锁; 删除阶段由调用方已持有 _manual_lock,
    故此处绝不再次获取该锁 (threading.Lock 不可重入)。
    """
    return _manual_driver is not None or _login_state["state"] == "waiting"


def register(app, *, get_config, cookies_path, load_account,
             get_search_client, reset_search_client, reporter) -> None:

    def _current(token) -> bool:
        with _manual_lock:
            return _login_attempt is token

    def _finish(token, **fields) -> bool:
        """只允许当前登录任务提交最终状态。"""
        global _login_attempt
        with _manual_lock:
            if _login_attempt is not token:
                return False
            _login_attempt = None
            _login_state.update(**fields)
            return True

    def _publish(token, driver) -> bool:
        """锁内发布 driver 并置 waiting; 本轮已作废则返回 False。"""
        global _manual_driver
        with _manual_lock:
            if _login_attempt is not token:
                return False
            _manual_driver = driver
            _login_state.update(state="waiting", account=None,
                                msg="浏览器已打开, 请在弹出的窗口中登录")
            return True

    def _wait_login(token, driver, rep) -> None:
        """轮询直到登录成功/超时/窗口被手动关闭。"""
        from core.auth import save_cookies
        from utils.browser import fetch_pixiv_user

        deadline = time.time() + _POLL_TIMEOUT
        while time.time() < deadline:
            time.sleep(_POLL_SECONDS)
            if not _current(token):
                return
            try:
                url = driver.current_url or ""
            except Exception:
                # 窗口被用户手动关掉: 只在仍是本轮时清理状态与引用
                with _manual_lock:
                    if _login_attempt is not token:
                        return
                    _invalidate_and_detach_locked()
                    _login_state["msg"] = "登录窗口已关闭"
                return
            # 仅当浏览器落在 pixiv.net 域才探测 (登录页在 accounts.pixiv.co.jp,
            # 主动导航会打断用户输入); 登录成功跳回 www.pixiv.net 后即可读到账号
            if "pixiv.net" not in url:
                continue
            try:
                info = fetch_pixiv_user(driver)
            except Exception:
                info = None
            if not (info and info.get("user_id")):
                continue
            # 探测期间可能已取消或切换账号。保存与退出互斥，保存失败可继续轮询。
            with _manual_lock:
                if _login_attempt is not token:
                    return
                if not save_cookies(driver, cookies_path(), rep):
                    continue
                pixiv_account.save_account(info)
            # 重置共享浏览器必须锁外做 (它有自己的 _client_lock), 之后再复核令牌
            reset_search_client()
            if _finish(token, state="success", account=info,
                       msg=f"登录成功, 欢迎 {info.get('name') or ''}"):
                rep.log(f"登录成功, Cookies 已自动保存 ✓ ({info.get('name')})")
            return
        _finish(token, state="idle", msg="登录等待超时, 已取消 (可重新点登录)")

    def _open_and_watch(token, rep) -> None:
        """旧任务只负责关闭自己尚未交给应用的窗口。"""
        driver = None
        try:
            if not _current(token):
                return   # 入场前已作废
            from utils.browser import make_browser
            driver, _ = make_browser(headless=False, reporter=rep, config=get_config())
            if not _current(token):
                return   # 建窗口期间被取消/顶替, driver 由 finally 关闭
            driver.get(_PIXIV_LOGIN_URL)
            if not _publish(token, driver):
                return   # 未发布: 由 finally 关闭
            local, driver = driver, None   # 已发布: 交给取消/下次/退出方关闭
            rep.log("登录浏览器已打开, 登录成功后 Cookies 会自动保存…")
            _wait_login(token, local, rep)
        except Exception as e:
            detail = _msg_of(e)
            if _finish(token, state="idle", msg=f"打开失败: {detail}"):
                rep.error(f"打开登录浏览器失败: {detail}")
        finally:
            # 仅关闭未发布的窗口; 已发布时 driver 已置 None/交接出去, 不重复 quit
            _safe_quit(driver)

    @app.route("/api/auth/status")
    def api_auth_status():
        # 老版本升级后有 cookies 无 account.json: 后台补一次账号信息 (头像/昵称)
        pixiv_account.maybe_probe_account_background(cookies_path, get_search_client)
        return jsonify({"cookies_exist": cookies_path().exists(),
                        "cookies_file": str(cookies_path()),
                        "account": load_account()})

    @app.route("/api/auth/avatar")
    def api_auth_avatar():
        """头像代理: pximg.net 有防盗链 (必须带 pixiv Referer), 浏览器直链会 403,
        所以由后端带 Referer 拉取并缓存后返回。"""
        acc = load_account() or {}
        url = acc.get("avatar") or ""
        if not url:
            return ("", 204)
        try:
            req = Request(url, headers={
                "Referer": "https://www.pixiv.net/",
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            })
            with urlopen(req, timeout=15) as resp:
                data = resp.read()
                ctype = resp.headers.get("Content-Type", "image/jpeg")
            return Response(data, content_type=ctype,
                            headers={"Cache-Control": "max-age=86400"})
        except Exception:
            return ("", 204)

    @app.route("/api/auth/login", methods=["POST"])
    def api_auth_login():
        """打开可见浏览器到 Pixiv 登录页; 后端轮询检测登录成功后【自动保存 Cookies】,
        用户无需再点任何保存按钮。状态走 GET /api/auth/login-status 轮询。"""
        global _login_attempt
        with _manual_lock:
            if _login_state["state"] == "waiting":
                return jsonify({"status": "already_open"})
            # 判重、置 waiting、换令牌、摘旧 driver 都在同一把锁内完成
            token = object()
            _login_attempt = token
            _login_state.update(state="waiting", account=None, msg="")
            old = _detach_locked()
        _safe_quit(old)   # 锁外关闭上一轮残留窗口

        try:
            threading.Thread(target=_open_and_watch, args=(token, reporter()),
                             daemon=True).start()
        except Exception as e:
            detail = _msg_of(e)
            _finish(token, state="idle", account=None, msg=f"启动登录线程失败: {detail}")
        return jsonify({"status": "opening"})

    @app.route("/api/auth/login-status")
    def api_auth_login_status():
        with _manual_lock:
            st = dict(_login_state)
            # success 是一次性事件: 取过之后回 idle(账号信息已持久化, status 里仍可查)
            if st["state"] == "success":
                _login_state.update(state="idle", msg="")
        return jsonify(st)

    @app.route("/api/auth/cancel-login", methods=["POST"])
    def api_auth_cancel_login():
        """用户放弃登录: 作废本轮并关掉登录浏览器窗口。"""
        driver = detach_manual_driver()   # 锁内作废令牌并摘掉 driver
        _safe_quit(driver)                # 锁外 quit
        return jsonify({"status": "ok"})

    @app.route("/api/auth/show-browser", methods=["POST"])
    def api_auth_show_browser():
        """把共享查询浏览器切成【可见窗口】并打开 Pixiv (默认无头, 想围观时用)。
        Cookies 自动注入, 看到的就是登录后的真实状态。"""
        def _task():
            try:
                sc = get_search_client(headless=False)
                sc.ensure_login()
                sc.driver.get("https://www.pixiv.net/")
                reporter().log("已显示浏览器窗口 (登录态自动注入)")
            except Exception as e:
                reporter().error(f"显示浏览器失败: {_msg_of(e)}")
        threading.Thread(target=_task, daemon=True).start()
        return jsonify({"status": "opening"})

    @app.route("/api/auth/hide-browser", methods=["POST"])
    def api_auth_hide_browser():
        """关闭可见浏览器窗口, 恢复无头模式 (下次查询自动重建无头浏览器)。"""
        reset_search_client()
        return jsonify({"status": "ok"})

    @app.route("/api/auth/reset-client", methods=["POST"])
    def api_auth_reset():
        reset_search_client()
        return jsonify({"status": "ok"})

    @app.route("/api/auth/logout", methods=["POST"])
    def api_auth_logout():
        """退出登录: 删除本地 Cookies + 账号信息, 重置共享查询浏览器。
        切换账号 = 退出后点【登录 Pixiv】, 在弹出的浏览器里登录另一个号即可。"""
        # 锁内: 作废令牌/复位状态/摘旧 driver/清 cookie 与账号(短操作),
        # 再退出锁去 quit 旧窗口, 避免关窗口慢期间清掉并发新登录的账号
        with _manual_lock:
            old = _invalidate_and_detach_locked()
            removed = False
            try:
                cf = Path(cookies_path())
                if cf.is_file():
                    cf.unlink()
                    removed = True
            except Exception:
                pass
            pixiv_account.clear_account()
        _safe_quit(old)
        reset_search_client()   # 无头共享浏览器可能缓存了登录 cookie, 一并重置
        return jsonify({"status": "ok", "cookies_removed": removed})
