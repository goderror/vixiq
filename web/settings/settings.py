"""首次引导、显示与入库设置、启动器开关和手机访问。"""
from __future__ import annotations

import re

from flask import jsonify, request


def safemode_on(load_config) -> bool:
    """发图和预览共用的安全模式判定。配置读取异常时按开启处理。"""
    try:
        return bool((load_config().get("safemode") or {}).get("enabled"))
    except Exception:
        return True


def register_onboarding(app):
    @app.route("/api/onboarding")
    def api_onboarding_status():
        """首次打开页面时按完成标记和已有登录态判断是否需要引导。"""
        from utils.config import onboarding_needed
        return jsonify({"needed": onboarding_needed()})

    @app.route("/api/onboarding/complete", methods=["POST"])
    def api_onboarding_complete():
        """标记引导已完成, 之后不再自动出现 (设置页仍可手动重看)。"""
        from datetime import datetime
        from utils.config import save_user_config
        try:
            save_user_config({"onboarding": {
                "done": True,
                "completed_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            }})
        except Exception as e:
            return jsonify({"ok": False, "error": str(e)}), 500
        return jsonify({"ok": True})

    @app.route("/api/env")
    def api_env():
        """运行环境自检: 本机 Edge 与内置驱动版本 (引导页给普通用户看人话状态)。"""
        from utils import paths as _p
        from utils.browser import _driver_version, _edge_info, _major
        exe, edge_ver = _edge_info()
        drv = _p.resource("msedgedriver.exe")
        drv_ver = _driver_version(str(drv)) if drv.exists() else None
        return jsonify({
            "edge": {"path": exe or "", "version": edge_ver or ""},
            "driver": {
                "bundled": drv.exists(),
                "version": drv_ver or "",
                "matched": bool(edge_ver and drv_ver
                                and _major(edge_ver) == _major(drv_ver)),
            },
        })


def register(app, *, get_config, get_launcher_apply, get_tunnel_status, get_tunnel_set, mark_dirty):
    """主程序在应用创建后挂接托盘和隧道，必须在收到请求时获取回调。"""
    @app.route("/api/safemode")
    def api_safemode_get():
        """读取安全模式状态 (R18 打码开关)。"""
        from utils.config import load_config
        sm = load_config().get("safemode", {})
        return jsonify({"enabled": bool(sm.get("enabled")), "blur_mode": bool(sm.get("blur_mode", True))})

    @app.route("/api/safemode", methods=["POST"])
    def api_safemode_set():
        """设置安全模式开关 (写回 config/user.json 持久化)。"""
        body = request.get_json(silent=True) or {}
        enabled = bool(body.get("enabled"))
        from utils.config import save_user_config
        try:
            save_user_config({"safemode": {"enabled": enabled}})
        except Exception as e:
            return jsonify({"ok": False, "error": str(e)}), 500
        return jsonify({"ok": True, "enabled": enabled})

    @app.route("/api/ingest")
    def api_ingest_get():
        """读取入库格式设置 (目前只有「入库时自动转为 PNG」)。"""
        from utils.config import INGEST_DEFAULTS, load_config
        ing = load_config().get("ingest", {})
        return jsonify({k: bool(ing.get(k, v)) for k, v in INGEST_DEFAULTS.items()})

    @app.route("/api/ingest", methods=["POST"])
    def api_ingest_set():
        """设置入库格式开关 (写回 config/user.json 持久化)。

        白名单只认 INGEST_DEFAULTS 里的键; 未出现的键不动, 交 _deep_merge 合并。
        保存后下一次入库立即按新设置处理, 不需要重启。
        """
        body = request.get_json(silent=True) or {}
        from utils.config import INGEST_DEFAULTS, save_user_config
        upd = {k: bool(body[k]) for k in INGEST_DEFAULTS if k in body}
        if not upd:
            return jsonify({"ok": False, "error": "没有可识别的入库格式开关"}), 400
        try:
            save_user_config({"ingest": upd})
        except Exception as e:
            return jsonify({"ok": False, "error": str(e)}), 500
        mark_dirty("settings")
        return jsonify({"ok": True, **upd})

    @app.route("/api/launcher")
    def api_launcher_get():
        """读取启动器形态开关 (托盘常驻 / 自动开浏览器 / 壁纸小控件 …)。

        键集以 utils/config.py 的 LAUNCHER_DEFAULTS 为准, 前端设置页照着它画开关;
        default.json 里带 _note 之类的非布尔键不返回, 免得前端还要过滤一遍。"""
        from utils.config import load_config, LAUNCHER_DEFAULTS
        ln = load_config().get("launcher", {})
        return jsonify({k: bool(ln.get(k, v)) for k, v in LAUNCHER_DEFAULTS.items()})

    @app.route("/api/launcher", methods=["POST"])
    def api_launcher_set():
        """改启动器形态开关 (写回 config/user.json 持久化), 存盘后**就地热应用**。

        白名单过滤: 只认 LAUNCHER_DEFAULTS 里的键, 防止前端 POST 一个 _note 或别的节
        把 user.json 写脏。未出现的键不动, 交 _deep_merge 与已有 user.json 合并。

        除了「启动自动开浏览器」(那一刻才有浏览器可开) 以外全部改成存盘即刻生效。热应用钩子由
        main.py 的 set_launcher_apply 交进来 (web 层碰不到托盘/小控件对象); 逐项结果放进
        ``applied`` 回传, 让界面能如实说清哪一项没立刻生效、为什么。"""
        body = request.get_json(silent=True) or {}
        from utils.config import LAUNCHER_DEFAULTS, save_user_config
        upd = {k: bool(body[k]) for k in LAUNCHER_DEFAULTS if k in body}
        if not upd:
            return jsonify({"ok": False, "error": "没有可识别的启动器开关"}), 400
        try:
            save_user_config({"launcher": upd})
        except Exception as e:
            return jsonify({"ok": False, "error": str(e)}), 500
        applied = None
        hook = get_launcher_apply()
        if hook is not None:
            try:
                applied = hook(dict(upd))
            except Exception as e:
                applied = {"error": str(e)}
        mark_dirty("settings")
        return jsonify({"ok": True, **upd, "applied": applied})

    # ---------------- 📱 手机访问 (Cloudflare 快速隧道) ----------------
    @app.route("/api/tunnel")
    def api_tunnel_get():
        """手机访问状态: 是否接入了隧道组件、是否开着、当前公网地址。

        地址是**临时域名**, 每次开启都会变; 状态由 main.py 提供 (见 set_tunnel_ctl)。
        设置页据此画开关与地址, 手机端自己不调用这个接口 (地址要在电脑上看)。"""
        from utils.config import load_config
        web = load_config().get("web") or {}
        st = {}
        status = get_tunnel_status()
        if status is not None:
            try:
                st = dict(status() or {})
            except Exception as e:
                st = {"error": str(e)}
        return jsonify({
            "ok": True,
            "connected": status is not None,
            "enabled": bool(web.get("mobile_enabled")),
            "pin_set": bool(str(web.get("access_pin") or "").strip()),
            "running": bool(st.get("running")),
            "starting": bool(st.get("starting")),
            "url": str(st.get("url") or ""),
            "error": str(st.get("error") or ""),
        })

    @app.route("/api/tunnel", methods=["POST"])
    def api_tunnel_set():
        """设置手机访问: body ``{"on": bool}`` 和/或 ``{"pin": "123456"}``。

        - ``pin``: 4-12 位数字, 写回 config/user.json 并**就地更新内存里的 _config**
          —— 访问守卫 ``_guard_access`` 读的是 _config, 不更新的话新密码要等重启才生效
          (期间等于没设密码, 不能接受)。
        手机访问由主程序负责启停，开启前由 main._start_tunnel 检查已保存的访问密码。"""
        body = request.get_json(silent=True) or {}
        if "on" not in body and "pin" not in body:
            return jsonify({"ok": False, "error": "缺少 on 或 pin 参数"}), 400
        from utils.config import save_user_config
        if "pin" in body:
            pin = str(body.get("pin") or "").strip()
            if not re.fullmatch(r"\d{4,12}", pin):
                return jsonify({"ok": False, "error": "访问密码需要 4-12 位数字"}), 400
            try:
                save_user_config({"web": {"access_pin": pin}})
            except Exception as e:
                return jsonify({"ok": False, "error": f"保存密码失败: {e}"}), 500
            get_config().setdefault("web", {})["access_pin"] = pin
        if "on" not in body:
            mark_dirty("settings")
            return jsonify({"ok": True, "pin_set": True})
        set_tunnel = get_tunnel_set()
        if set_tunnel is None:
            return jsonify({"ok": False, "error": "当前版本未接入手机访问组件"}), 501
        want = bool(body.get("on"))
        try:
            r = dict(set_tunnel(want) or {})
        except Exception as e:
            return jsonify({"ok": False, "error": str(e)}), 500
        mark_dirty("settings")
        r.setdefault("ok", True)
        r["enabled"] = want
        return jsonify(r), (200 if r.get("ok") else 400)
