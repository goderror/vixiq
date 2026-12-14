"""桌面壁纸相关路由（由 web/server.py 精确搬迁）。"""

from __future__ import annotations
from pathlib import Path

from flask import jsonify, request
from utils import paths, proc, audit_log
from core.wallpaper_index import upsert_wall_file as _wall_upsert_file
from web.wallpaper.wallpaper_state import _WALL_OP_LOCK
from web.wallpaper.wallpaper_services import WallpaperServices, _notify_widget, register_library_entry_for


def register(app, services: WallpaperServices, *, _safemode_on, _media_release_ok):
    # ---------------- 🖼 当前壁纸 (桌面幻灯片) ----------------
    def _wall_info_payload(wall_path) -> "dict | None":
        """按 ``/api/wallpaper/current`` 的口径取某张壁纸的完整 info (含 ✨ 文案)。

        2026-09-29: next/prev/recycle 换完壁纸**就地** trace 一份塞进响应 —— 桌面小控件
        点「下一张」本来还要再拉一轮 current (一次 HTTP 往返 + md5/尺寸全套重算), 现在
        响应里就是成品, 客户端拿去直接换卡, 链路短一截。
        """
        try:
            info = services.trace_current_wallpaper(
                deep=False,
                wall_path=wall_path,
                db_factory=services.db,
                img_root=Path(paths.user_data(services.get_config()["paths"]["img_subdir"])).resolve(),
                img_url_fn=services.local_img_url,
                orb_fn=services.orb_candidates,
            )
            if info.get("active") and info.get("is_r18") == 0 and _safemode_on():
                _f = info.get("file") or {}
                _fp = str(_f.get("path") or "")
                if not (_fp and _media_release_ok(
                        Path(_fp), str(_f.get("change_token") or ""))):
                    info["is_r18"] = None
            from core.ai_text import texts_for
            info["ai"] = texts_for(info)
            return info
        except Exception:
            return None

    def _wall_switch_payload(cur=None) -> dict:
        """上一张/下一张实际使用的候选目录 (与 _step_wallpaper 同源)。

        配置了有效壁纸夹就用它; 否则回退当前壁纸所在文件夹; 都没有时为空。
        前端按钮提示和切换结果都按这份口径显示, 不再按当前文件所在目录猜。
        """
        d = services.candidates_dir(cur)
        configured = services.wallpaper_dir() is not None
        if d is None:
            return {"switch_dir": "", "switch_dir_source": "none"}
        return {"switch_dir": str(d),
                "switch_dir_source": "configured" if configured else "current"}

    @app.route("/api/wallpaper/current")
    def api_wallpaper_current():
        """现在桌面播的是哪一张 + 它在图库里的来龙去脉 (只读, 不动任何文件)。

        deep=1 才跑 ORB 模糊溯源 (首次要加载整库特征, 可能几秒~几十秒);
        默认只走「文件就在图库内 / MD5 字节一致 / 文件名作品ID」这三条秒回的路。"""
        deep = request.args.get("deep", "") == "1"
        info = services.trace_current_wallpaper(
            deep=deep,
            wall_path=services.wallpaper_file(),      # 读注册表; 传死路径即可离线跑 (冒烟 T130)
            db_factory=services.db,                   # 每次新建连接 (SQLite 连接绑定创建线程)
            img_root=Path(paths.user_data(services.get_config()["paths"]["img_subdir"])).resolve(),
            img_url_fn=services.local_img_url,
            orb_fn=services.orb_candidates,      # 复用本文件的整库检索器单例, 不加载两份
        )
        # 安全模式放行前复核: 判级用的令牌必须仍是当前文件的令牌, 且能拿到
        # 「拒绝写共享」句柄 (没有正在写入的句柄)。否则这张仍按未知遮挡。
        if info.get("active") and info.get("is_r18") == 0 and _safemode_on():
            _f = info.get("file") or {}
            _fp = str(_f.get("path") or "")
            if not (_fp and _media_release_ok(Path(_fp),
                                              str(_f.get("change_token") or ""))):
                info["is_r18"] = None
        # ✨ 壁纸文案  附上「标题 + 氛围句」。**只读缓存, 从不在这里发请求** ——
        # 生成是设置页那颗「上传当前壁纸」按钮手动触发的 (换壁纸不自动调接口)。
        # 小控件 8 秒轮询一次, 靠 info_key 里的 ai_sig 发现「文案到了」再重画卡片。
        try:
            from core.ai_text import texts_for
            info["ai"] = texts_for(info)
        except Exception as e:
            info["ai"] = {"state": "off", "error": f"{type(e).__name__}: {e}"}
        # 这张壁纸是怎么换上去的: 有应用设置记录就显示来源与时间, 没有就是系统幻灯片切的
        info["usage"] = None
        if info.get("active"):
            try:
                with services.db() as db:
                    info["usage"] = db.find_wallpaper_usage_by_path(info["file"]["path"])
            except Exception:
                info["usage"] = None
        return jsonify(info)

    @app.route("/api/wallpaper/next", methods=["POST"])
    def api_wallpaper_next():
        """跳到壁纸夹里的下一张 (按文件名自然排序, 到底回到第一张)。

        Windows 没给「让幻灯片走下一张」的公开接口 (`shell:::{…}`、Shell 动词、CommandStore
        的 slideshow 委托都试过, 换了也不动), 所以这里自己挑下一张再用 SPI_SETDESKWALLPAPER
        设上去。**只换当前显示哪张**, 幻灯片的间隔/乱序/目录一律不动 (实测 BackgroundType 保持 2)。

        ``?shuffle=1`` 时**不按顺序**, 从候选夹里随机挑一张 (小控件上的「顺序/随机」键走这个参数)。

        注册表里那张已经不存在时**不再直接报错** —— 只要配了壁纸夹, 就从夹子的一端起头
        (2026-09-26 修: 那张壁纸被移出后注册表值不会自己更新, 之前这里一律 400, 表现就是
        点「下一张」也没有响应)。
        """
        with _WALL_OP_LOCK:
            cur = services.wallpaper_file()
            nxt = services.next_wallpaper(cur, services.shuffle_arg())
            if nxt is None:
                return jsonify({"status": "error",
                                "msg": "没找到可换的图（壁纸夹里只有这一张，或还没指定壁纸夹）"}), 400
            if not services.apply_wallpaper(nxt):
                return jsonify({"status": "error", "msg": "系统没接受这次换壁纸"}), 500
        _notify_widget()
        return jsonify({"status": "ok", "file": str(nxt), "name": nxt.name,
                        "info": _wall_info_payload(nxt),
                        **_wall_switch_payload(nxt)})

    @app.route("/api/wallpaper/prev", methods=["POST"])
    def api_wallpaper_prev():
        """跳到壁纸夹里的上一张 (按文件名自然排序, 到顶回到最后一张)。

        与 ``/api/wallpaper/next`` 同一份规则 (``core.wallpaper_trace._step_wallpaper``),
        只是步长取 -1 —— 桌面上小控件的「上一张」键走这里; ``?shuffle=1`` 同 next (随机)。
        """
        with _WALL_OP_LOCK:
            cur = services.wallpaper_file()
            prv = services.prev_wallpaper(cur, services.shuffle_arg())
            if prv is None:
                return jsonify({"status": "error",
                                "msg": "没找到可换的图（壁纸夹里只有这一张，或还没指定壁纸夹）"}), 400
            if not services.apply_wallpaper(prv):
                return jsonify({"status": "error", "msg": "系统没接受这次换壁纸"}), 500
        _notify_widget()
        return jsonify({"status": "ok", "file": str(prv), "name": prv.name,
                        "info": _wall_info_payload(prv),
                        **_wall_switch_payload(prv)})

    @app.route("/api/wallpaper/dupes/check")
    def api_wallpaper_dupes_check():
        """只读检测: 壁纸夹里是否已有该作品/该页的图 (不设置壁纸)。

        给「设为壁纸」的裁剪界面先提示用: 用户手动裁剪过的版本不带作品 ID、
        md5 也不同, 只查文件名会漏, 所以这里把视觉相似的也算上。
        """
        aid = str(request.args.get("artwork_id") or "").strip()
        if not aid:
            return jsonify({"ok": False, "error": "缺少作品 ID"}), 400
        try:
            page = int(request.args.get("page_num") or 0)
        except Exception:
            page = 0
        md5 = ""
        wh = (0, 0)
        with services.db() as db:
            info = db.get_page_info(aid, page)
            use_info = bool(info and getattr(info, "local_path", None))
        if use_info:
            md5 = str(getattr(info, "md5", "") or "")
            wh = (int(info.width or 0), int(info.height or 0))
        items = services.duplicates_for(aid, md5, wh,
                                deep=str(request.args.get("deep") or "") == "1", page_num=page)
        return jsonify({"ok": True,
                        "deep": str(request.args.get("deep") or "") == "1",
                        "count": len(items), "items": items})

    @app.route("/api/wallpaper/apply", methods=["POST"])
    def api_wallpaper_apply():
        """把图库里某一张图直接设为桌面壁纸。

        入参 ``{artwork_id, page_num, force}`` —— 只认数据库里已下载的库内页,
        不接受前端传任意路径 (否则等于给了一个"把系统任意文件设成壁纸"的入口)。

        返回里的 ``fit`` 说明这张图适不适合做壁纸 (长条/竖图会被 Windows 裁切或
        留边); 壁纸夹里已经有同一张图（包括裁剪版）时返回 409 + ``existing``。
        """
        body = request.get_json(silent=True) or {}
        aid = str(body.get("artwork_id") or "").strip()
        try:
            page = int(body.get("page_num") or 0)
        except Exception:
            page = 0
        if not aid:
            return jsonify({"status": "error", "msg": "缺少作品 ID"}), 400
        width = height = 0
        page_md5 = ""
        page_used = page
        with services.db() as db:
            info = db.get_page_info(aid, page)
            rel = getattr(info, "local_path", None) if info else None
            if info:
                width, height = int(info.width or 0), int(info.height or 0)
                page_md5 = str(getattr(info, "md5", "") or "")
            if not rel:
                # 该页缺失 (删过页) → 回退到第一张已下载的页
                row = db.conn.execute(
                    "SELECT local_path, width, height, md5, page_num FROM pages WHERE artwork_id=? "
                    "AND local_path IS NOT NULL ORDER BY page_num LIMIT 1",
                    (aid,)).fetchone()
                rel = row["local_path"] if row else None
                if row:
                    width, height = int(row["width"] or 0), int(row["height"] or 0)
                    page_md5 = str(row["md5"] or "")
                    page_used = int(row["page_num"])
        if not rel:
            return jsonify({"status": "error", "msg": "这张图还没下载到本地"}), 404
        img_root = Path(paths.user_data(
            services.get_config()["paths"].get("img_subdir") or "img")).resolve()
        p = (img_root / str(rel).replace("\\", "/")).resolve()
        try:
            p.relative_to(img_root)      # 防路径穿越
        except ValueError:
            return jsonify({"status": "error", "msg": "路径不在图片目录内"}), 400
        if not p.is_file():
            return jsonify({"status": "error", "msg": "文件不存在"}), 404

        # 裁剪: 前端传相对原图的 0~1 比例 {x,y,w,h}, 这里按原图像素裁好另存一份
        # (存进壁纸夹, 避免壁纸指向会被清理的临时目录)
        # 检测必须早于写入裁剪文件，避免把本次刚生成的图片判作已有副本。
        if not bool(body.get("force")):
            # deep=False: 设置壁纸只做文件名/MD5 快查，不在这个请求里跑 ORB
            existing = services.duplicates_for(aid, page_md5, (width, height),
                                       deep=False, page_num=page_used)
            if existing:
                return jsonify({"status": "dupe", "msg": "壁纸夹里已有这张图片的版本",
                                "existing": existing}), 409
        crop = body.get("crop")
        cropped = False
        if isinstance(crop, dict):
            try:
                cx = float(crop.get("x")); cy = float(crop.get("y"))
                cw = float(crop.get("w")); ch = float(crop.get("h"))
            except Exception:
                return jsonify({"status": "error", "msg": "裁剪参数无效"}), 400
            if cx <= 0.001 and cy <= 0.001 and cw >= 0.999 and ch >= 0.999:
                # 默认裁剪框就是整张图 = 用户没裁剪，按原图处理，不生成副本
                crop = None
            else:
                if (not (0 <= cx < 1 and 0 <= cy < 1 and 0 < cw <= 1 and 0 < ch <= 1)
                        or cx + cw > 1.001 or cy + ch > 1.001):
                    return jsonify({"status": "error", "msg": "裁剪范围超出图片"}), 400
                try:
                    from PIL import Image, ImageOps
                    with Image.open(p) as im:
                        im = ImageOps.exif_transpose(im)
                        W, H = im.size
                        box = (int(round(cx * W)), int(round(cy * H)),
                               int(round((cx + cw) * W)), int(round((cy + ch) * H)))
                        if box[2] - box[0] < 16 or box[3] - box[1] < 16:
                            return jsonify({"status": "error", "msg": "裁剪区域太小"}), 400
                        im2 = im.crop(box)
                        if im2.mode not in ("RGB", "L"):
                            im2 = im2.convert("RGB")
                        from core.wallpaper_trace import candidates_dir
                        out_dir = services.candidates_dir() or paths.user_data("wallpaper_crops")
                        out_dir.mkdir(parents=True, exist_ok=True)
                        out = out_dir / f"{aid}_p{page_used}_crop.jpg"
                        im2.save(out, quality=92)
                    p = out
                    cropped = True
                except Exception as e:
                    return jsonify({"status": "error",
                                    "msg": f"裁剪失败: {type(e).__name__}: {e}"}), 500

        with _WALL_OP_LOCK:
            if not p.is_file():
                return jsonify({"status": "error",
                                "msg": "目标壁纸已不存在，请重新选择"}), 409
            if not services.apply_wallpaper(p):
                return jsonify({"status": "error", "msg": "系统没接受这次换壁纸"}), 500
        # 刚设的这张立刻进归属索引 (不必等整夹重扫): 同一作品再设一次时能马上提示重复。
        # 只在文件确实落在壁纸夹里时登记 —— 直接指向图库原图的不算壁纸夹副本。
        try:
            wd = services.candidates_dir()
            if wd is not None and p.resolve().parent == wd.resolve():
                with services.db() as db:
                    _wall_upsert_file(db, wd, p, aid, page_used, "manual", 1.0)
        except Exception:
            pass
        # 壁纸库使用记录: 原图只登记不复制, 裁剪版登记 + 已在壁纸夹
        try:
            with services.db() as db:
                db.record_wallpaper_usage(
                    aid, page_used, str(p), "crop" if cropped else "library")
                if not cropped:
                    # 原图直接作壁纸: 立即登记/复用壁纸库虚拟条目
                    register_library_entry_for(services, db, aid, page_used, p)
        except Exception:
            pass
        _notify_widget()
        # 不再在响应里现算完整 info（md5/尺寸是一次大文件读取）；前端浅刷新会异步补上
        return jsonify({"status": "ok", "file": str(p), "name": p.name,
                        "cropped": cropped, "info": None})

    @app.route("/api/wallpaper/use", methods=["POST"])
    def api_wallpaper_use():
        # 与回收共用保护: 等到锁后再重新核对目标是否仍可用, 避免设置已回收的文件
        with _WALL_OP_LOCK:
            return _wallpaper_use_body()

    def _wallpaper_use_body():
        """确认选用壁纸夹中的已有版本；不生成文件、不改变原图或归属。"""
        body = request.get_json(silent=True) or {}
        if not isinstance(body, dict):
            return jsonify({"status": "error", "msg": "请求必须为 JSON 对象"}), 400
        name = body.get("name")
        if not isinstance(name, str) or not name.strip() or len(Path(name).parts) != 1:
            return jsonify({"status": "error", "msg": "请选择壁纸夹中的图片文件"}), 400
        if body.get("targets"):
            _wd, stable, invalid = services.stable_targets({**body, "names": [name]})
            if invalid:
                return jsonify({"status": "error", "invalid": invalid,
                                "msg": "目标已变化，请刷新列表后重试："
                                       + "；".join(invalid[:5])}), 409
            if len(stable) != 1:
                return jsonify({"status": "error", "msg": "请选择一张壁纸"}), 400
            _, file = stable[0]
        else:
            targets, refused = services.targets([name])
            if refused or not targets:
                return jsonify({"status": "error", "msg": "该壁纸已不存在或不在壁纸夹中"}), 400
            _, file = targets[0]
        from core.wallpaper_trace import WALL_EXTS
        if file.suffix.lower() not in WALL_EXTS:
            return jsonify({"status": "error", "msg": "该文件不是支持的壁纸图片"}), 400
        if not services.apply_wallpaper(file):
            return jsonify({"status": "error", "msg": "系统未接受本次壁纸设置，请重试"}), 500
        try:
            with services.db() as db:
                row = db.conn.execute(
                    "SELECT artwork_id, page_num FROM wallpaper_files WHERE file_name=?",
                    (name,)).fetchone()
                db.record_wallpaper_usage(
                    str(row["artwork_id"] or "") if row else "",
                    (row["page_num"] if row else None), str(file), "wall")
        except Exception:
            pass
        _notify_widget()
        return jsonify({"status": "ok", "name": file.name, "file": str(file),
                        "info": _wall_info_payload(file)})

    @app.route("/api/wallpaper/usage")
    def api_wallpaper_usage():
        """最近设置过的壁纸（原图只登记不复制，裁剪版同时进壁纸夹）。

        同一作品同一页只留最新一条（旧路径/重复设置不重复列出）；补登记的壁纸库条目
        （backfilled）不在这里出现。
        """
        try:
            limit = max(1, int(request.args.get("limit") or 50))
        except Exception:
            limit = 50
        with services.db() as db:
            items = db.list_wallpaper_usage(limit=max(limit * 4, 60))
        out, seen = [], set()
        for it in items:
            aid = str(it.get("artwork_id") or "")
            key = (aid, it.get("page_num"), str(it.get("source") or "")) if aid \
                else ("", None, "", str(it.get("file_path") or ""))
            if key in seen:
                continue
            seen.add(key)
            out.append(it)
            if len(out) >= limit:
                break
        return jsonify({"ok": True, "items": out})

    @app.route("/api/wallpaper/dir")
    def api_wallpaper_dir_get():
        """壁纸夹设置 (只读): 用户配的那个 + 现在**实际生效**的那个。

        配置项 ``paths.wallpaper_dir`` 是 2026-09-26 加的: 系统幻灯片的壁纸夹是在 Windows
        设置里选的, 应用看不到 —— 于是「上一张/下一张/幻灯片」只能猜「当前这张所在文件夹」。
        配了就听用户的。``effective`` 是回退之后的最终目录, 界面直接显示它更直观。
        """
        from core.wallpaper_trace import candidates_dir, wallpaper_dir
        cur = services.wallpaper_file()
        eff = services.candidates_dir(cur)
        return jsonify({"dir": str(services.wallpaper_dir() or ""),
                        "effective": str(eff or "")})

    @app.route("/api/wallpaper/dir", methods=["POST"])
    def api_wallpaper_dir_set():
        """改壁纸夹 (空字符串 = 清除, 回到「当前壁纸所在文件夹」这条默认口径)。

        存之前先验: 路径必须真实存在且是目录 —— 存一个不存在的路径进去, 之后「下一张」永远
        提示没有别的图可换, 还得自己回想是哪里打错了。
        """
        data = request.get_json(silent=True) or {}
        raw = str(data.get("dir") or "").strip().strip('"')
        if raw:
            p = Path(raw)
            if not p.is_dir():
                return jsonify({"ok": False, "error": "这个路径不是有效文件夹"}), 400
            raw = str(p)
        from utils.config import save_user_config
        try:
            save_user_config({"paths": {"wallpaper_dir": raw}})
        except Exception as e:
            return jsonify({"ok": False, "error": str(e)}), 500
        from core.wallpaper_trace import candidates_dir, wallpaper_dir
        cur = services.wallpaper_file()
        eff = services.candidates_dir(cur)
        return jsonify({"ok": True, "dir": str(services.wallpaper_dir() or ""),
                        "effective": str(eff or "")})

    @app.route("/api/wallpaper/dir/pick", methods=["POST"])
    def api_wallpaper_dir_pick():
        """弹**系统「选择文件夹」对话框**挑壁纸夹, 选中即存; 取消则什么都不改。

        早期界面是「保存 + 读取」两个按钮, 且输入框空着时点保存等于什么都没做,
        现已合并为单个按钮。
        浏览器拿不到用户选中目录的绝对路径 (``<input webkitdirectory>`` 只给相对路径), 所以
        「选目录」只能由服务端进程弹原生对话框来完成, 见 ``utils/folder_dialog.pick_folder``。

        对话框是**阻塞**的: 会占住当前请求线程直到用户选完 (dev server 是 threaded, 不影响
        其他请求)。选中即落配置, 不需要用户再点一次保存。
        """
        from utils.folder_dialog import pick_folder
        from core.wallpaper_trace import candidates_dir, wallpaper_dir
        cur = services.wallpaper_file()
        start = services.wallpaper_dir() or services.candidates_dir(cur)
        try:
            picked = pick_folder("选择壁纸文件夹", initial=str(start) if start else None)
        except Exception as e:
            # 这条路全是 ctypes/COM 调用, 任一环节失败都**必须是 JSON** 而不是 Flask 的 500 页:
            # 2026-09-26 真机上 SHBrowseForFolder 的结构体字段赋值抛 TypeError, 前端因为拿不到
            # error 字段, 把这次失败当成"用户取消"接着往下走 → 反而把输入框清空了。
            return jsonify({"ok": False, "error": f"弹不出系统对话框: {e}"}), 500
        if not picked:
            return jsonify({"ok": False, "cancelled": True,
                            "dir": str(services.wallpaper_dir() or ""),
                            "effective": str(services.candidates_dir(cur) or "")})
        from utils.config import save_user_config
        try:
            save_user_config({"paths": {"wallpaper_dir": picked}})
        except Exception as e:
            return jsonify({"ok": False, "error": str(e)}), 500
        return jsonify({"ok": True, "saved": True, "dir": str(services.wallpaper_dir() or ""),
                        "effective": str(services.candidates_dir(cur) or "")})

    @app.route("/api/wallpaper/open-folder", methods=["POST"])
    def api_wallpaper_open_folder():
        """在资源管理器里定位当前壁纸文件 (路径全部由服务端从注册表读, 客户端不传路径)。"""
        f = services.wallpaper_file()
        if f is None:
            return jsonify({"status": "error", "msg": "读不到当前壁纸路径"}), 400
        try:
            # GUI 程序不能带 SW_HIDE, 否则窗口会被隐藏; 逗号必须在引号外
            proc.popen(f'explorer /select,"{f}"', hide=False)
            return jsonify({"status": "ok", "path": str(f)})
        except Exception as e:
            return jsonify({"status": "error", "msg": str(e)}), 500

    @app.route("/api/wallpaper/recycle/prepare", methods=["POST"])
    def api_wallpaper_recycle_prepare():
        """签发当前壁纸的回收确认身份 (只读, 不换图、不回收)。

        网页/小控件先拿这份身份再弹确认; 身份包含配置目录、完整路径、纳秒时间、
        大小、文件对象 ID 和内容 MD5。用户看到的卡片如果已被换掉, 这里就会 409,
        不会拿旧卡片去确认另一个文件。
        """
        data = request.get_json(silent=True) or {}
        if not isinstance(data, dict):
            data = {}
        f = services.wallpaper_file()
        if f is None:
            return jsonify({"status": "error", "msg": "读不到当前壁纸路径"}), 400
        try:
            f = Path(f).resolve()
        except OSError:
            pass
        img_root = Path(paths.user_data(services.get_config()["paths"]["img_subdir"])).resolve()
        if (f == img_root) or (img_root in f.parents):
            return jsonify({"status": "error",
                            "msg": "这张壁纸就是图库里的文件，请在图库里删除（会进应用内回收站）"}), 400
        wall_dir, dir_state = services.wallpaper_recycle_dir()
        if wall_dir is None:
            reason = {"unset": "还没设置壁纸夹，只能查看",
                      "invalid": "配置的壁纸夹不可用，只能查看",
                      "unreadable": "读不出壁纸夹配置，只能查看"}.get(
                          dir_state, "读不到壁纸夹，只能查看这张壁纸")
            return jsonify({"status": "error", "msg": reason,
                            "wall_dir_state": dir_state}), 400
        if f.parent != wall_dir:
            return jsonify({"status": "error",
                            "msg": f"当前壁纸在壁纸夹外，只能查看（壁纸夹：{wall_dir}）",
                            "wall_dir_state": "outside"}), 400
        try:
            st = f.stat()
        except OSError:
            return jsonify({"status": "error", "msg": "当前壁纸文件已读不到"}), 400
        # 卡片上的旧身份和新当前文件不一致 → 先让用户刷新, 不签发新确认
        try:
            expect_path = str(data.get("path") or "").strip()
            expect_file_id = str(data.get("file_id") or "").strip()
            if expect_path and Path(expect_path).resolve() != f:
                raise ValueError("path")
            if expect_file_id and expect_file_id != services.file_id(st):
                raise ValueError("file_id")
            if data.get("mtime_ns") not in (None, "") \
                    and str(int(data.get("mtime_ns"))) != str(int(st.st_mtime_ns)):
                raise ValueError("mtime_ns")
            if data.get("size") not in (None, "") \
                    and str(int(data.get("size"))) != str(int(st.st_size)):
                raise ValueError("size")
        except (OSError, TypeError, ValueError):
            return jsonify({"status": "error", "stale": True,
                            "msg": "当前壁纸已变化，请刷新后再确认"}), 409
        from core.wallpaper_trace import file_md5 as _file_md5
        content_md5 = _file_md5(f)
        if not content_md5:
            return jsonify({"status": "error", "msg": "读不到当前壁纸内容"}), 500
        return jsonify({"status": "ok", "identity": {
            "name": f.name, "path": str(f), "wall_dir": str(wall_dir),
            "mtime_ns": str(int(st.st_mtime_ns)), "size": int(st.st_size),
            "file_id": services.file_id(st), "content_md5": content_md5,
        }})

    @app.route("/api/wallpaper/recycle", methods=["POST"])
    def api_wallpaper_recycle():
        # 与设为壁纸共用保护: 回收从身份复核到系统回收完成前, 换图入口必须等待
        with _WALL_OP_LOCK:
            return _wallpaper_recycle_body()

    def _wallpaper_recycle_body():
        """把当前这张壁纸送进 **Windows 电脑回收站** (可还原)。

        只动壁纸夹里这**一个**文件: 图库、数据库改都不改 —— 用户嫌这张当壁纸不好看,
        删壁纸不该连带把库里的收藏也删掉。

        安全顺序 (2026-11-29 P0-1, 以服务端为准):
          ① 当前文件在图库内或不在配置的壁纸夹内时只允许查看, 一律不回收;
          ② 必须先**成功切换到壁纸夹里的另一张**, 再把用户确认时的那份原文件送回收站;
          ③ 无候选、切换失败、确认期间当前文件变化 → 返回可读原因, 回收调用 0;
          ④ 切换后按确认身份重新核对原文件, 再走与列表回收相同的边界检查。
        只删图片文件并不会换掉当前桌面壁纸: 桌面显示的是已经加载进内存的位图, 源文件没了
        它照样挂着不动 —— 只有 ``SPI_SETDESKWALLPAPER`` 指到另一个文件才会真的换。
        """
        data = request.get_json(silent=True) or {}
        if not isinstance(data, dict):
            data = {}
        f = services.wallpaper_file()
        if f is None:
            return jsonify({"status": "error", "msg": "读不到当前壁纸路径"}), 400
        try:
            f = Path(f).resolve()
        except OSError:
            pass
        img_root = Path(paths.user_data(services.get_config()["paths"]["img_subdir"])).resolve()
        if (f == img_root) or (img_root in f.parents):
            return jsonify({"status": "error",
                            "msg": "这张壁纸就是图库里的文件，请在图库里删除（会进应用内回收站）"}), 400
        # 删除动作的权限范围只取「明确配置且当前有效」的壁纸夹; 没设置/失效只查看。
        wall_dir, dir_state = services.wallpaper_recycle_dir()
        if wall_dir is None:
            reason = {"unset": "还没设置壁纸夹，只能查看",
                      "invalid": "配置的壁纸夹不可用，只能查看",
                      "unreadable": "读不出壁纸夹配置，只能查看"}.get(
                          dir_state, "读不到壁纸夹，只能查看这张壁纸")
            return jsonify({"status": "error", "msg": reason, "wall_dir_state": dir_state}), 400
        if f.parent != wall_dir:
            return jsonify({"status": "error",
                            "msg": f"当前壁纸在壁纸夹外，只能查看（壁纸夹：{wall_dir}）",
                            "wall_dir_state": "outside"}), 400
        try:
            st = f.stat()
        except OSError:
            return jsonify({"status": "error", "msg": "当前壁纸文件已读不到"}), 400
        # mtime_ns 是纳秒大整数: 统一按字符串比较, 避免浏览器 JSON 精度丢失。
        ident = {"mtime_ns": str(int(st.st_mtime_ns)), "size": str(int(st.st_size)),
                 "file_id": services.file_id(st)}
        # 确认必须绑定**实际目录 + 完整文件对象 + 内容版本**; 空身份不再回退到请求时刻的
        # 当前壁纸, 否则 A 夹的确认会在切到 B 夹后误删 B 的同名文件 (2026-11-29 P0-1)。
        need = (("name", "文件名"), ("path", "完整路径"), ("wall_dir", "壁纸夹"),
                ("mtime_ns", "修改时间"), ("size", "文件大小"),
                ("file_id", "文件身份"), ("content_md5", "内容版本"))
        missing = [label for key, label in need if data.get(key) in (None, "")]
        if missing:
            return jsonify({"status": "error", "stale": True,
                            "msg": "确认信息缺少" + "、".join(missing)
                                   + "，请刷新当前壁纸后再操作"}), 409
        want_name = str(data.get("name") or "").strip()
        if want_name != f.name:
            return jsonify({"status": "error",
                            "msg": f"当前桌面壁纸已变化（现在是 {f.name}），请刷新后再操作"}), 409
        try:
            want_path = Path(str(data.get("path") or "")).resolve()
        except OSError:
            want_path = None
        if want_path != f:
            return jsonify({"status": "error",
                            "msg": "确认的壁纸文件已变化，请刷新后再操作（未回收任何文件）"}), 409
        try:
            want_wall_dir = Path(str(data.get("wall_dir") or "")).resolve()
        except OSError:
            want_wall_dir = None
        if want_wall_dir != wall_dir:
            return jsonify({"status": "error",
                            "msg": "确认的壁纸夹已变化，请刷新后再操作（未换图、未回收）"}), 409
        for key, label in (("mtime_ns", "修改时间"), ("size", "文件大小")):
            try:
                want = str(int(data.get(key)))
            except (TypeError, ValueError):
                return jsonify({"status": "error",
                                "msg": f"确认信息里的{label}无效，请刷新后再操作"}), 400
            if want != ident[key]:
                return jsonify({"status": "error",
                                "msg": "当前壁纸在确认后发生变化，请刷新后再操作（未回收任何文件）"}), 409
        if str(data.get("file_id") or "") != ident["file_id"]:
            return jsonify({"status": "error",
                            "msg": "当前壁纸文件对象已变化，请刷新后再确认（未换图、未回收）"}), 409
        from core.wallpaper_trace import file_md5 as _file_md5
        want_content = str(data.get("content_md5") or "")
        if not want_content or _file_md5(f) != want_content:
            return jsonify({"status": "error",
                            "msg": "当前壁纸内容已变化，请刷新后再确认（未换图、未回收）"}), 409
        # 单次请求内也可能被换图/换目录: 真正切换前一瞬再核对当前桌面与配置目录
        try:
            cur_now = services.wallpaper_file()
        except Exception:
            cur_now = None
        if cur_now is None:
            return jsonify({"status": "error",
                            "msg": "读不到当前桌面壁纸状态，未换图、未回收"}), 409
        try:
            cur_now = Path(cur_now).resolve()
        except OSError:
            return jsonify({"status": "error",
                            "msg": "当前桌面壁纸路径无法解析，未换图、未回收"}), 409
        if cur_now != f:
            return jsonify({"status": "error",
                            "msg": "当前桌面壁纸在确认后发生变化，未换图、未回收"}), 409
        wall_dir_now, state_now = services.wallpaper_recycle_dir()
        if wall_dir_now is None or wall_dir_now != wall_dir:
            return jsonify({"status": "error",
                            "msg": "壁纸夹配置在确认后发生变化，未换图、未回收",
                            "wall_dir_state": state_now}), 409
        nxt = services.next_wallpaper(f)
        if nxt is None:
            return jsonify({"status": "error",
                            "msg": "壁纸夹里没有另一张可切换的壁纸，本次未回收任何文件"}), 409
        try:
            nxt = Path(nxt).resolve()
        except OSError:
            nxt = Path(nxt)
        if nxt == f or nxt.parent != wall_dir:
            return jsonify({"status": "error",
                            "msg": "没有找到壁纸夹内的另一张壁纸，本次未回收任何文件"}), 409
        try:
            switched = bool(services.apply_wallpaper(nxt))
        except Exception:
            switched = False
        if not switched:
            return jsonify({"status": "error",
                            "msg": "切换到下一张失败，本次未回收任何文件"}), 500
        # 切换期间原文件可能被同名替换或删掉: 只回收确认时那一份身份
        try:
            st2 = f.stat()
        except OSError:
            st2 = None
        if (st2 is None or str(int(st2.st_mtime_ns)) != ident["mtime_ns"]
                or str(int(st2.st_size)) != ident["size"]
                or services.file_id(st2) != ident["file_id"]
                or _file_md5(f) != want_content):
            return jsonify({"status": "error",
                            "msg": "原壁纸在切换期间发生变化，未回收任何文件"}), 409
        # 确认后配置目录也可能失效: 回收临界点再取一次, 失效就不再退回当前目录
        wall_dir2, dir_state2 = services.wallpaper_recycle_dir()
        if wall_dir2 is None or wall_dir2 != wall_dir:
            return jsonify({"status": "error",
                            "msg": "壁纸夹配置在确认后发生变化，未回收任何文件",
                            "wall_dir_state": dir_state2}), 409
        # 与列表回收同一套边界: 只接受壁纸夹内的相对文件名, 图库内/夹外一律拒绝
        targets, refused = services.targets([f.name], wall_dir=wall_dir)
        if not targets:
            return jsonify({"status": "error",
                            "msg": "没有可回收的原文件：" + "；".join(refused[:3])}), 400
        target_name, target = targets[0]
        try:
            same_target = target.resolve() == f
        except OSError:
            same_target = False
        if not same_target:
            return jsonify({"status": "error",
                            "msg": "原壁纸路径在确认后发生变化，未回收任何文件"}), 409
        n, bad = services.recycle_files([str(target)])
        if n <= 0:
            return jsonify({"status": "error",
                            "msg": f"桌面已切换到 {nxt.name}，但原壁纸没能送进回收站"
                                   + (f"：{bad[0]}" if bad else "")}), 500
        index_warning = services.cleanup_recycled_index([target_name])
        try:
            audit_log.record("delete", "移出壁纸",
                             f"把壁纸 {f.name} 送进电脑回收站（可还原）；桌面已切到 {nxt.name}")
        except Exception:
            pass
        _notify_widget()
        return jsonify({"status": "ok", "file": str(f), "recycled": n,
                        "switched": True, "next": str(nxt),
                        "dest": "windows_recycle_bin", "folder": str(wall_dir),
                        "info": _wall_info_payload(nxt),
                        "index_warning": index_warning})
