"""Pixiv 账号资料、HTTP 会话和自动收藏设置。

账号信息落 account.json, 与 cookies.bin 同目录。老版本升级或手动拷入 cookies
后缺少 account.json 时, 后台用无头浏览器惰性探测一次并落盘。

探测的并发约束: 启动条件检查与去重在同一把锁内完成并捕获 revision; 网络调用在
锁外; 结果只在锁内确认 revision 未变、cookies 仍在、资料仍缺时才写入。save/clear
同锁并递增 revision, 防止旧探测结果覆盖新登录或退出后的状态回写。
"""
from __future__ import annotations

import json
import threading
from pathlib import Path

from flask import jsonify, request

from utils import paths

# 后台探测进行中标记 (唯一维护点)
_account_probing = False
_account_probe_lock = threading.Lock()
# 账号状态版本号: save/clear 递增, 用于丢弃过期的探测结果
_account_revision = 0


def cookies_path(config) -> Path:
    """cookies.bin 路径, 文件名取自 config。"""
    return paths.user_data(config["paths"]["cookies_filename"])


def _account_path() -> Path:
    """登录账号信息持久化文件, 与 cookies.bin 同目录。"""
    return Path(paths.data_root()) / "account.json"


def load_account() -> dict | None:
    """读取账号信息; 缺失或结构不合法返回 None。"""
    try:
        with _account_probe_lock:
            d = json.loads(_account_path().read_text(encoding="utf-8"))
        return d if isinstance(d, dict) and d.get("user_id") else None
    except Exception:
        return None


def _write_account(info: dict) -> None:
    """不加锁的落盘实现, 由调用方持锁时复用, 避免自锁。"""
    try:
        _account_path().write_text(
            json.dumps(info, ensure_ascii=False, indent=1), encoding="utf-8")
    except Exception:
        pass


def save_account(info: dict) -> None:
    """写入账号信息并递增 revision, 使在途探测结果失效。"""
    global _account_revision
    with _account_probe_lock:
        _account_revision += 1
        _write_account(info)


def clear_account() -> None:
    """删除账号信息并递增 revision, 避免退出后被旧探测结果回写。"""
    global _account_revision
    with _account_probe_lock:
        _account_revision += 1
        try:
            _account_path().unlink(missing_ok=True)
        except Exception:
            pass


def maybe_probe_account_background(cookies_path, get_search_client) -> None:
    """有 cookies 但缺 account.json 时, 后台探测一次登录账号信息。

    cookies_path: 无参可调用, 返回 cookies 文件路径;
    get_search_client: 接收 headless 关键字参数, 返回搜索客户端。
    探测失败不影响状态查询。
    """
    global _account_probing

    def _still_needed() -> bool:
        return cookies_path().exists() and not _account_path().exists()

    try:
        with _account_probe_lock:
            # 同一把锁内完成去重与版本捕获
            if _account_probing or not _still_needed():
                return
            _account_probing = True
            revision = _account_revision
    except Exception:
        # 启动前检查异常: 直接返回, 不动非本轮状态
        return

    def _probe() -> None:
        global _account_probing, _account_revision
        try:
            # 排队期间已退出或切换账号时，不再启动后台浏览器。
            with _account_probe_lock:
                if revision != _account_revision or not _still_needed():
                    return
            sc = get_search_client(headless=True)
            if not sc or not sc.ensure_login():
                return
            info = sc.fetch_logged_in_user()
            if not info or not info.get("user_id"):
                return
            with _account_probe_lock:
                if revision == _account_revision and _still_needed():
                    _account_revision += 1
                    _write_account(info)
        except Exception:
            # 探测失败时保留已有登录态，下次查询状态时可重试。
            pass
        finally:
            with _account_probe_lock:
                _account_probing = False

    try:
        threading.Thread(target=_probe, daemon=True).start()
    except Exception:
        # 线程启动失败也要复位, 否则后续探测被永久跳过
        with _account_probe_lock:
            _account_probing = False


def http_session(cookies_file, read_account, *, require_cookies=False):
    """只用本地凭据构建 HTTP 会话。搜索及下载在缺少凭据时直接返回。"""
    from core.search_client import build_pixiv_http_session
    from utils.sec import load_cookies_smart

    cookies = load_cookies_smart(str(cookies_file), upgrade=False)
    if require_cookies and not cookies:
        return None
    account = read_account() or {}
    return build_pixiv_http_session(cookies, str(account.get("user_id") or ""))


def register(app, *, get_session, reporter) -> None:
    """在原有注册位置提供登录态和自动收藏设置。"""
    @app.route("/api/pixiv-actions")
    def api_pixiv_actions_get():
        """读取「下载后自动收藏」设置 + 当前登录态（设置页那张卡片用）。"""
        from utils.config import load_config
        pa = load_config().get("pixiv_actions", {})
        return jsonify({"auto_bookmark": bool(pa.get("auto_bookmark")),
                        "bookmark_private": bool(pa.get("bookmark_private")),
                        "logged_in": get_session() is not None})

    @app.route("/api/pixiv-actions", methods=["POST"])
    def api_pixiv_actions_set():
        """设置自动收藏开关/可见性（写回 config/user.json 持久化）。"""
        body = request.get_json(silent=True) or {}
        upd = {}
        if "auto_bookmark" in body:
            upd["auto_bookmark"] = bool(body.get("auto_bookmark"))
        if "bookmark_private" in body:
            upd["bookmark_private"] = bool(body.get("bookmark_private"))
        if not upd:
            return jsonify({"ok": False, "error": "没有可保存的字段"}), 400
        from utils.config import save_user_config
        try:
            save_user_config({"pixiv_actions": upd})
        except Exception as e:
            return jsonify({"ok": False, "error": str(e)}), 500
        vis = "非公开" if upd.get("bookmark_private", False) else "公开"
        if upd.get("auto_bookmark"):
            reporter().log(f"设置已保存: 下载后自动收藏到 pixiv（{vis}）")
        return jsonify({"ok": True, **upd})
