"""健康与版本查询、浏览器在线诊断和统一接口异常处理。只读主程序传入的状态。"""
from __future__ import annotations

import os
import re
import sqlite3
import sys
import threading
import time
import traceback
from pathlib import Path

from flask import jsonify, request
from werkzeug.exceptions import HTTPException

from utils import paths


def register_errors(app, *, reporter):
    @app.errorhandler(Exception)
    def _handle_uncaught(e):
        """未捕获异常 → 记完整堆栈 + 给前端可读 JSON，而不是 Flask 默认的 HTML 500 页。

        为什么: 前端拿到裸 500 只能显示「HTTP 500」，用户和我都无从排查（exe 是窗口化
        进程，stderr 看不到）。落一份 data/logs/errors.log 让下次能直接看堆栈。
        """
        if isinstance(e, HTTPException):
            return e      # 404/405 等按原样走
        try:
            p = Path(paths.data_root()) / "logs" / "errors.log"
            p.parent.mkdir(parents=True, exist_ok=True)
            with p.open("a", encoding="utf-8") as f:
                f.write(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] "
                        f"{request.method} {request.path}\n{traceback.format_exc()}\n")
        except Exception:
            pass
        first = (str(e).splitlines() or [""])[0]
        try:
            reporter().error(f"接口异常 {request.path}: {type(e).__name__} {first}")
        except Exception:
            pass
        # 「database is locked」取证  写锁被别的任务长期占着时, 逐个打印
        # 存活线程的调用栈 —— 谁在持锁/卡在哪儿一目了然, 不必再靠猜。
        # (本次真凶就是这样定位的: 自检「作者改名同步」里的裸 UPDATE 从不 commit,
        #  循环里还有逐个作者的 HTTP 请求, 写锁被握数分钟。)
        if isinstance(e, sqlite3.OperationalError) and "locked" in str(e).lower():
            try:
                frames = sys._current_frames()
                for t in threading.enumerate():
                    fr = frames.get(t.ident)
                    if fr is None:
                        continue
                    stack = "".join(traceback.format_stack(fr, limit=8)).rstrip()
                    reporter().error(
                        f"🔒 锁占用取证 · 线程「{t.name}」(daemon={t.daemon}):\n{stack}")
            except Exception:
                pass
            return jsonify({
                "status": "error", "path": request.path, "locked": True,
                "error": "数据库正被后台任务占用（正在整理/补全图库），请稍后重试；"
                         "本次操作没有生效"}), 409
        return jsonify({"status": "error", "path": request.path,
                        "error": f"{type(e).__name__}: {first}".strip()}), 500


def register_health(app, *, cookies_path):
    @app.route("/api/health")
    def api_health():
        # 健康检查只回答“服务活着”。数据盘（可能是外接盘）没挂载时 cookies 路径
        # 会抛 FileNotFoundError, 这里必须吞掉 —— 否则启动器把 500 当未就绪,
        # 启动画面会白等到超时。
        try:
            cookies = cookies_path().exists()
        except Exception:
            cookies = False
        return jsonify({"ok": True, "app": "vixiq",
                        "cookies_exist": cookies})


def register_liveness(app, *, get_heartbeat, client_count):
    @app.route("/api/diag/liveness")
    def api_diag_liveness():
        """诊断「浏览器是否还活着」的原始信号 (排障用, 只读)。

        自动退出服务依赖这些信号, 出问题时 (处处 failed to fetch) 用它确认
        服务当时看到的到底是什么: clients>0 或心跳新鲜 → 本就不该退出。
        - clients: 当前 SSE (EventSource) 连接数
        - hb_ago : 距上次浏览器心跳的秒数 (None=本实例从未收到过心跳)
        - bye_ago: 距上次页面卸载告别信号的秒数 (None=没收到过)"""
        now = time.time()
        hb = get_heartbeat()
        return jsonify({
            "pid": os.getpid(),
            "clients": client_count(),
            "ever_heartbeat": bool(hb["ever"]),
            "hb_ago": round(now - hb["last"], 1) if hb["ever"] else None,
            "bye_ago": round(now - hb["bye_at"], 1) if hb["bye_at"] else None,
        })


def register_version(app, *, render_index_html):
    @app.route("/api/version")
    def api_version():
        """当前运行的构建信息 —— 排查「改了怎么没生效」时先看这里。

        built_at 取可执行文件的修改时间(即打包时刻); frontend 是 index.html 里引用的
        前端资源版本串, 用于确认浏览器加载的是不是最新前端。"""
        exe = Path(getattr(sys, "executable", "") or "")
        built_at = ""
        try:
            if exe.is_file():
                built_at = time.strftime("%Y-%m-%d %H:%M:%S",
                                         time.localtime(exe.stat().st_mtime))
        except OSError:
            pass
        # 直接取首页注入版本指纹后的地址，保持和浏览器拿到的资源版本一致。
        match = re.search(r"app\.js\?v=([\w.\-]+)", render_index_html())
        fe = match.group(1) if match else ""
        return jsonify({
            "status": "ok",
            "built_at": built_at,
            "frontend": fe,
            "frozen": bool(getattr(sys, "frozen", False)),
            "executable": str(exe),
            "python": sys.version.split()[0],
        })
