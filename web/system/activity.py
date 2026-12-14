"""活动日志的 HTTP 计时、脱敏摘要、前端事件上报和回读。落盘归 utils.activity_log。"""
from __future__ import annotations

import json
import re
import threading
import time
from pathlib import Path

from flask import jsonify, request

from utils import activity_log, paths

# 活动日志里**一律打码**的字段名 (2026-09-27 补 api_key/auth: 「✨ 壁纸文案」的密钥会随
# POST /api/ai 进来, 而活动日志是明文落盘的 —— 密钥绝不能进日志文件)。
# 注: 别加裸的 "auth" —— 它是 "author_name" 的子串, 会把作者名一起打码掉。
_ACT_SECRET_KEYS = ("cookie", "password", "passwd", "token", "secret", "credential", "ck",
                    "api_key", "apikey", "authorization")
# 活动日志的进程级小状态 (启动线只记一次)
_ACT_STATE = {"startup_logged": False}
_ACT_START_LOCK = threading.Lock()
# 高频请求和日志自身不记流水，避免刷屏或自激。
_ACT_SKIP = ("/api/local-img", "/api/img", "/api/thumb", "/api/library/backup-img",
             "/api/heartbeat", "/api/bye", "/api/focus", "/api/events",
             "/api/activity", "/static/", "/favicon")
_SECRET_CONTROL = re.compile(r"#(?:tunnel-pin|ai-key)(?=[.\s]|$)", re.IGNORECASE)
_OLD_SECRET = re.compile(r"(?:^|[=\s])(?:access_pin|pin|api_key)=(?!\*\*\*)\S", re.IGNORECASE)


def _secret_key(name: str) -> bool:
    # 完整匹配访问密码，保留 pin_set 等非敏感状态。
    key = name.lower().replace("-", "_")
    return key in ("pin", "access_pin") or any(s in key for s in _ACT_SECRET_KEYS)


def _ui_fields(fields: dict) -> dict:
    """前端只发送简单字段。复合值不展开，避免嵌套密钥进入日志或覆盖 log 的形参。"""
    result = {}
    for key, value in fields.items():
        if key in ("kind", "message"):
            continue
        if _secret_key(key):
            value = "***"
        elif isinstance(value, (dict, list)):
            value = f"[{len(value)}]"
        result[key] = value
    return result


def _log_event(event) -> bool:
    if not isinstance(event, dict):
        return False
    kind = event.get("k") or "UI"
    message = event.get("m") or ""
    if not isinstance(kind, str) or not isinstance(message, str):
        return False
    fields = event.get("f")
    if not isinstance(fields, dict):
        fields = {}
    # 旧页面会把密码框内容放在普通 text/value 字段中，快捷键则用 target 标记控件。
    target = fields.get("target")
    if _SECRET_CONTROL.search(message) or (isinstance(target, str) and _SECRET_CONTROL.search(target)):
        return False
    activity_log.log(kind, message, **_ui_fields(fields))
    return True


def _act_short(obj, limit: int = 160) -> str:
    """把请求参数/请求体/响应压成一行短摘要 (给活动日志用): 长列表只留条数 + 头几个身份。

    为什么列表要留"头几个身份": 2026-09-18 排查"删图点了没反应"时, 日志只写了
    `items[1]` —— 看不出删的是哪个作品的哪一页, 关键线索缺失。现在写成
    `items[1]:125504541#1` (作品ID#页号), 一看就知道点的是哪张。
    """
    try:
        if isinstance(obj, list):
            return f"[{len(obj)}]"
        if not isinstance(obj, dict):
            return str(obj)[:limit]

        def _brief(x) -> str:
            if isinstance(x, dict):
                aid = x.get("artwork_id") or x.get("id") or x.get("artwork_ids") or "?"
                if isinstance(aid, (list, dict)):
                    return f"[{len(aid)}]"
                if "page_num" in x and not isinstance(x["page_num"], (list, dict)):
                    return f"{aid}#{x.get('page_num')}"
                return str(aid)
            if isinstance(x, (list, tuple)):
                return f"[{len(x)}]"
            return str(x).replace("\n", " ")[:24]

        parts = []
        for k, v in list(obj.items())[:12]:
            kk = str(k)
            if _secret_key(kk):
                parts.append(f"{kk}=***")
            elif isinstance(v, (list, tuple)):
                head = ":".join(_brief(x) for x in v[:3])
                parts.append(f"{kk}[{len(v)}]" + (f":{head}" if head else ""))
            elif isinstance(v, dict):
                parts.append(f"{kk}{{{len(v)}}}")
            else:
                parts.append(f"{kk}={str(v).replace(chr(10), ' ')[:60]}")
        return " ".join(parts)[:limit]
    except Exception:
        return ""


def _act_resp_summary(resp) -> str:
    """把 JSON 响应压成一行短摘要 —— 排查"点了没反应"时, 响应说了什么往往才是答案。

    安全前提: 只处理 application/json 且 direct_passthrough=False 的响应
    (后者是 send_file 这类流式响应, 去读它会把整个文件吸进内存)。读失败一律返回空。
    """
    try:
        if resp.direct_passthrough or resp.is_streamed:
            return ""
        if str(getattr(resp, "mimetype", "")) != "application/json":
            return ""
        txt = resp.get_data(as_text=True)
        if not txt or len(txt) > 20000:
            return ""
        return _act_short(json.loads(txt), limit=110)
    except Exception:
        return ""


def _start(get_config):
    """同一进程的多个应用只记一次启动信息。启动失败时允许下次重试。"""
    try:
        activity_log.start()
        with _ACT_START_LOCK:
            if _ACT_STATE["startup_logged"]:
                return
            config = get_config()
            root = Path(paths.data_root())
            activity_log.log("SYS", "服务启动",
                             data_root=str(root),
                             img=config["paths"].get("img_subdir", "img"),
                             safemode=bool((config.get("safemode") or {}).get("enabled")),
                             log_dir=str(root / "logs" / "activity"))
            _ACT_STATE["startup_logged"] = True
    except Exception:
        pass  # 数据盘或日志服务不可用时也要允许应用启动。


def register(app, *, get_config):
    _start(get_config)

    @app.before_request
    def _act_timer_start():
        if not request.path.startswith(_ACT_SKIP):
            request.environ["_act_t0"] = time.perf_counter()

    @app.after_request
    def _act_log_request(resp):
        """每个 /api 请求记一条: 方法/路径/参数/请求体摘要/状态码/耗时。

        这是"程序在做什么"的流水 —— 与「用户点了什么」(前端上报) 合起来就能还原现场:
        用户点了哪个按钮 → 前端上报的 CLICK → 它触发的 HTTP → 结果与耗时。"""
        if request.path.startswith(_ACT_SKIP):
            return resp
        try:
            t0 = request.environ.get("_act_t0")
            cost = f"{(time.perf_counter() - t0) * 1000:.0f}ms" if t0 else ""
            q = request.args.to_dict(flat=True)
            body = request.get_json(silent=True)
            activity_log.log(
                "HTTP", f"{request.method} {request.path}",
                status=getattr(resp, "status_code", ""), cost=cost,
                query=_act_short(q) if q else "",
                body=_act_short(body) if isinstance(body, dict) else "",
                resp=_act_resp_summary(resp),
            )
        except Exception:
            pass
        return resp

    # ---- 前端行为上报 / 回读 ----------------------------------------------
    @app.route("/api/activity", methods=["POST"])
    def api_activity_report():
        """接收前端批量上报的用户行为 (点击/控件变化/切页), 落进活动日志。

        body: {"events": [{"k": "CLICK"|"CHANGE"|"NAV"|"KEY", "m": "描述", "f": {k:v}}]}
        设计要点: 必须**批量**(前端每 ~0.7s 或攒够一批才发), 且本接口自身不进日志,
        否则会形成"上报 → 记日志 → 再上报"的自激循环。
        """
        data = request.get_json(silent=True) or {}
        events = data.get("events") if isinstance(data, dict) else None
        n = sum(_log_event(event) for event in events[:400]) if isinstance(events, list) else 0
        return jsonify({"status": "ok", "logged": n})

    @app.route("/api/activity/tail")
    def api_activity_tail():
        """回读最近若干行活动日志 (自检用; 也可在设置页看现场)。"""
        n = request.args.get("n", "200")
        day = request.args.get("day") or None
        result = activity_log.tail(n, day)
        # 旧版上报可能已写入明文。仅遮挡回读内容，不改动历史文件。
        result["lines"] = [
            "（已隐藏敏感记录）" if _SECRET_CONTROL.search(line) or _OLD_SECRET.search(line) else line
            for line in result["lines"]
        ]
        return jsonify({"status": "ok", **result})
