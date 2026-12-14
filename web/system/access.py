"""手机端访问密码校验。所有页面和接口都经过同一访问守卫。"""
from __future__ import annotations

import hashlib
import hmac

from flask import Flask, Response, jsonify, redirect, request

_ACCESS_COOKIE = "vixiq_access"
_UNLOCK_PAGE = """<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Vixiq · 访问验证</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
background:#f4f6f8;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;color:#171717}
form{background:#fff;border:1px solid #e3e7ec;border-radius:14px;padding:28px;
width:min(340px,86vw);box-shadow:0 10px 30px rgba(0,0,0,.06)}
h1{margin:0 0 6px;font-size:18px}
p{margin:0 0 16px;color:#6b7280;font-size:13px;line-height:1.6}
input{width:100%;box-sizing:border-box;padding:11px 12px;border:1px solid #d6dbe2;
border-radius:9px;font-size:16px;letter-spacing:2px;text-align:center;outline:none}
input:focus{border-color:#1976d2}
button{margin-top:14px;width:100%;padding:11px;border:0;border-radius:9px;
background:#1976d2;color:#fff;font-size:15px;cursor:pointer}
.err{color:#c62828;font-size:13px;margin:10px 0 0;text-align:center}
</style></head><body>
<form method="post" action="/unlock">
<h1>Vixiq</h1>
<p>请输入访问密码</p>
<input type="password" name="pin" inputmode="numeric" autocomplete="current-password" autofocus
 maxlength="12" placeholder="&#8226;&#8226;&#8226;&#8226;&#8226;&#8226;">
<button type="submit">进入</button>
{{ERR}}
</form></body></html>"""


def is_local_request() -> bool:
    """本机托盘和小控件可直连。经隧道或代理转发的请求按外部访问处理。"""
    if request.remote_addr not in ("127.0.0.1", "::1"):
        return False
    return not (request.headers.get("CF-Connecting-IP")
                or request.headers.get("CF-Ray")
                or request.headers.get("X-Forwarded-For"))


def _pin_token(pin: str) -> str:
    return hashlib.sha256(("vixiq:" + pin).encode("utf-8")).hexdigest()


def _unlock_page(*, failed: bool = False) -> Response:
    error = '<p class="err">密码不对</p>' if failed else ""
    return Response(_UNLOCK_PAGE.replace("{{ERR}}", error),
                    mimetype="text/html", status=401 if failed else 200)


def _unlock(pin: str) -> Response:
    got = (request.form.get("pin") or "").strip()
    # 设置页接受 Unicode 数字，按 UTF-8 字节比较。
    if not hmac.compare_digest(got.encode("utf-8"), pin.encode("utf-8")):
        return _unlock_page(failed=True)
    target = request.args.get("next") or "/"
    if (not target.startswith("/") or target.startswith("//")
            or "\\" in target or any(ord(c) < 32 for c in target)):
        target = "/"
    resp = redirect(target)
    resp.set_cookie(_ACCESS_COOKIE, _pin_token(pin), max_age=30 * 24 * 3600,
                    httponly=True, samesite="Lax")
    return resp


def register(app: Flask, *, get_config):
    """在活动日志计时之前注册，每次请求使用设置页刚保存的密码。"""
    @app.before_request
    def _guard_access():
        pin = str((get_config().get("web") or {}).get("access_pin") or "").strip()
        if not pin or is_local_request():
            return None
        token = request.cookies.get(_ACCESS_COOKIE)
        if token and hmac.compare_digest(token.encode("utf-8"), _pin_token(pin).encode("ascii")):
            return None
        # /unlock 由钩子处理，未解锁时页面返回表单，API 返回原有的 401 JSON。
        if request.path == "/unlock" and request.method == "POST":
            return _unlock(pin)
        if request.path.startswith("/api/"):
            return jsonify({"ok": False, "error": "需要访问密码", "need_pin": True}), 401
        return _unlock_page()
