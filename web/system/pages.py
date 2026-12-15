"""首页、静态文件和手机端添加到主屏幕所需的资源。"""
from __future__ import annotations

import re
from collections.abc import Callable
from functools import partial
from pathlib import Path

from flask import Flask, Response, send_from_directory


def _asset_ver(static_dir: Path) -> str:
    """按原顺序拼接三项资源的修改时间，单个文件缺失时保留其位置。"""
    parts = []
    for name in ("app.js", "style.css", "wallpaper/wallpaper-admin.js"):
        try:
            parts.append(str(int((static_dir / name).stat().st_mtime)))
        except OSError:
            parts.append("0")
    return "-".join(parts)


def render_index_html(static_dir: Path) -> str:
    """请求时读取首页并给资源版本加上指纹，热更新后无需重启服务。"""
    try:
        html = (static_dir / "index.html").read_text(encoding="utf-8")
    except OSError:
        return ""
    ver = _asset_ver(static_dir)
    return re.sub(r'((?:app\.js|style\.css|wallpaper/wallpaper-admin\.js)\?v=)([\w.\-]+)',
                  lambda m: f"{m.group(1)}{m.group(2)}-{ver}", html)


def register(app: Flask) -> Callable[[], str]:
    """注册页面路由，并将首页使用的渲染回调交给版本诊断接口。"""
    static_dir = Path(app.static_folder)
    render_index = partial(render_index_html, static_dir)

    @app.route("/")
    def index():
        html = render_index()
        resp = Response(html, mimetype="text/html") if html else app.send_static_file("index.html")
        resp.headers["Cache-Control"] = "no-cache"
        return resp

    @app.route("/static/<path:filename>")
    def static_files(filename: str):
        # 保留旧 endpoint，和 Flask 自动注册的 static 共用文件读取与缓存策略。
        return app.send_static_file(filename)

    @app.route("/favicon.ico")
    def favicon_ico():
        return send_from_directory(static_dir, "favicon.ico",
                                   mimetype="image/x-icon", max_age=86400)

    @app.route("/manifest.webmanifest")
    def manifest_webmanifest():
        return send_from_directory(static_dir, "manifest.webmanifest",
                                   mimetype="application/manifest+json", max_age=86400)

    @app.route("/sw.js")
    def service_worker():
        # Service Worker 从根路径提供，作用域覆盖整站。
        resp = send_from_directory(static_dir, "sw.js", mimetype="application/javascript")
        resp.headers["Service-Worker-Allowed"] = "/"
        resp.headers["Cache-Control"] = "no-cache"
        return resp

    return render_index
