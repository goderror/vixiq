"""设置页的壁纸文案配置、连接测试和手动生成。"""
from __future__ import annotations

from pathlib import Path

from flask import jsonify, request

from utils import paths
from web.wallpaper.wallpaper_services import WallpaperServices


def _ai_form_upd(body: dict) -> dict:
    """设置页这次填的地址/模型/密钥 → 待写的配置片段。

    ``api_key`` 只在**这次真的传了非空值**时才写 —— 密钥框不回显, 只改模型名的一次提交
    不该把它抹成空。
    """
    upd: dict = {}
    for k in ("base_url", "model"):
        if body.get(k):
            upd[k] = str(body[k]).strip()
    if str(body.get("api_key") or "").strip():
        upd["api_key"] = str(body["api_key"]).strip()
    return upd


def register(app, services: WallpaperServices, *, mark_dirty, reporter, notify_widget):
    @app.route("/api/ai")
    def api_ai_get():
        """读壁纸文案 AI 的设置 (给设置页画表单)。

        **不回密钥原文** —— 只回「填过没有 + 后四位」。这是本机自用的界面, 但把可用的密钥
        明文塞进任何响应体都是坏习惯 (页面截图、日志、别人借用这台机器都能顺手看到)。
        """
        from core.ai_text import ai_section
        sec = ai_section()
        key = str(sec.get("api_key") or "")
        return jsonify({"enabled": bool(sec.get("enabled")),
                        "base_url": str(sec.get("base_url") or ""),
                        "model": str(sec.get("model") or ""),
                        "vision": bool(sec.get("vision")),
                        "timeout": int(sec.get("timeout") or 25),
                        "has_key": bool(key),
                        "key_tail": key[-4:] if len(key) >= 8 else ""})

    def _ai_save_form(body: dict) -> "tuple | None":
        """存下这次填的配置。返回 ``(响应, 状态码)`` 表示失败了, ``None`` 表示成功。"""
        from utils.config import save_user_config
        upd = _ai_form_upd(body or {})
        if not upd:
            return None
        try:
            save_user_config({"ai_text": upd})
            mark_dirty("settings")
        except Exception as e:
            return jsonify({"ok": False, "error": f"配置保存失败: {e}"}), 500
        return None

    @app.route("/api/ai/test", methods=["POST"])
    def api_ai_test():
        """「🔌 测试连接」: 存下这次填的配置, 再用最便宜的一次请求验一遍。

        接口报错时加回来的 —— 只有一颗按钮
        就没有任何排障入口, 用户只能盲猜是哪一项填错。**不发图、不要求有当前壁纸**,
        地址 / 密钥 / 模型名三项错哪一项, 由接口返回的原话来说明。
        """
        from core.ai_text import AIError, test_connection
        body = request.get_json(silent=True) or {}
        failed = _ai_save_form(body)
        if failed:
            return failed
        try:
            out = test_connection(form=body, log=lambda m: reporter().log(m))
        except AIError as e:
            return jsonify({"ok": False, "error": str(e)}), 502
        except Exception as e:
            return jsonify({"ok": False, "error": f"{type(e).__name__}: {e}"}), 502
        return jsonify({"ok": True, "model": out.get("model", ""), "ms": out.get("ms", 0)})

    @app.route("/api/ai/run", methods=["POST"])
    def api_ai_run():
        """「⬆ 上传当前壁纸」: 存下这次填的地址/模型/密钥, 给**当前这张壁纸**生成一次文案。

        设置页只留这一颗按钮 —— 点一次 = 保存配置 + 上传当前壁纸 +
        当场拿回「标题 + 氛围句」(同时写进缓存, 桌面小控件随即显示)。换壁纸**不自动**再调
        接口, 所以这条是**同步等待**的 (用户点了就是在等结果)。
        """
        from core.ai_text import AIError, generate_now
        from utils.config import save_user_config
        body = request.get_json(silent=True) or {}
        failed = _ai_save_form(body)
        if failed:
            return failed
        info = services.trace_current_wallpaper(
            deep=False,
            wall_path=services.wallpaper_file(),
            db_factory=services.db,
            img_root=Path(paths.user_data(services.get_config()["paths"]["img_subdir"])).resolve(),
            img_url_fn=services.local_img_url,
            orb_fn=services.orb_candidates,
        )
        try:
            out = generate_now(info, form=body, log=lambda m: reporter().log(m))
        except AIError as e:
            return jsonify({"ok": False, "error": str(e)}), 502
        except Exception as e:
            return jsonify({"ok": False, "error": f"{type(e).__name__}: {e}"}), 502
        # 生成成功才把「已启用」落上 —— 之后 texts_for 读缓存才会认这两行, 设置页也能显示
        # 「已配置」而不是一直「还缺 API 密钥」。
        try:
            save_user_config({"ai_text": {"enabled": True, "vision": True}})
            mark_dirty("settings")
        except Exception:
            pass
        # 文案刚落缓存, 别让小控件干等下一轮 8 秒轮询 —— 立刻捅它一下。
        notify_widget()
        return jsonify({"ok": True, "title": out.get("title", ""), "mood": out.get("mood", "")})
