"""路径配置和空间统计。保存新路径后返回预览，运行中的图库仍使用启动时的配置。"""
from __future__ import annotations

import os
from pathlib import Path

from flask import jsonify, request


def _norm_dir_setting(raw, *, allow_rel: bool = False) -> "tuple[str, str]":
    """规整一项目录设置: 返回 (值, 错误)。空串 = 清除回默认。

    ``allow_rel=True`` (图片目录这种挂在数据根下的子目录) 额外接受**单段相对名** ——
    不接受 ``a/b`` 或 ``..``: 前者语义含糊, 后者能爬到数据根外面去。"""
    s = str(raw if raw is not None else "").strip().strip('"')
    if not s:
        return "", ""
    try:
        p = Path(s).expanduser()
    except Exception:
        return "", "路径不合法"
    if p.is_absolute():
        return str(p), ""
    if not allow_rel:
        return "", "只接受绝对路径，例：D:/vixiq-data"
    if any(ch in s for ch in '\\/:*?"<>|') or s in (".", ".."):
        return "", "相对路径只能填一个子目录名；想放别的盘请填绝对路径"
    return s, ""


def _resolve_dir(override: str, fallback: Path) -> Path:
    """与 utils.paths._abs 同口径: 空/非法 → fallback。"""
    if not override:
        return fallback
    try:
        p = Path(str(override)).expanduser()
        return p if p.is_absolute() else fallback
    except Exception:
        return fallback


def _size_mb(target: "str | Path", *, cap: int = 30000) -> "float | None":
    """占用 (MB); 路径不存在 → None。

    目录是**有上限地数**: 最多数 ``cap`` 个文件就收手 (数字只算个大概的「有没有涨起来」,
    但设置页每次切换都要算一遍, 不能因为一个几十万文件的 temp 目录卡在那儿)。"""
    try:
        p = Path(target)
        if p.is_file():
            return round(p.stat().st_size / 1048576, 1)
        if not p.is_dir():
            return None
        total, seen = 0, 0
        stack = [p]
        while stack and seen < cap:
            d = stack.pop()
            try:
                it = os.scandir(d)
            except OSError:
                continue
            with it:
                for e in it:
                    try:
                        if e.is_dir(follow_symlinks=False):
                            # 链接/目录联接点不跟进去: 统计占用不能出根, 也不能成环
                            try:
                                if (e.is_symlink()
                                        or (getattr(e, "is_junction", None)
                                            and e.is_junction())):
                                    continue
                            except OSError:
                                continue
                            stack.append(Path(e.path))
                        elif e.is_file(follow_symlinks=False):
                            total += e.stat(follow_symlinks=False).st_size
                            seen += 1
                            if seen >= cap:
                                break
                    except OSError:
                        continue
        return round(total / 1048576, 1)
    except Exception:
        return None


def snapshot(load_config) -> dict:
    """路径卡片的一份快照: ``saved``(用户填过的) + ``defaults``(默认落点) +
    ``effective``(实际落点) + ``sizes``(占用 MB)。

    effective **不用** utils.paths.data_root() 去算 —— 它带进程内缓存, 刚改完配置也返回旧值;
    这里按落盘后的配置直接推, 保证「保存后立刻看到新落点」。"""
    from utils import paths as _p
    cfg = load_config().get("paths", {}) or {}
    overd = str(cfg.get("data_root_override") or "")
    overt = str(cfg.get("temp_root_override") or "")
    img_cfg = str(cfg.get("img_subdir") or "").strip()
    # "img" 是出厂默认, 视同「没设置过」—— 界面上那句清除按钮只在真改过时才出现
    saved_img = "" if img_cfg in ("", "img") else img_cfg
    wr = _p.writable_root()
    rr = _p.resource_root()
    default_data = wr / "data"
    droot = _resolve_dir(overd, default_data)
    troot = _resolve_dir(overt, droot / "temp")
    # 图片目录: 相对名挂在数据根下, 绝对路径 (D:/…) 直接就是它 —— 与 paths.user_data 同一语义
    img = Path(img_cfg) if img_cfg and Path(img_cfg).is_absolute() else (droot / (img_cfg or "img"))
    db = droot / str(cfg.get("db_filename") or "pixiv.db")
    thumbs = droot / "thumbs"
    feat = droot / str(cfg.get("feature_db_subdir") or "feature_db")
    return {
        "saved": {"data_root_override": overd, "temp_root_override": overt,
                  "img_subdir": saved_img},
        "defaults": {"data_root": str(default_data),
                     "temp_root": str(default_data / "temp"), "img_subdir": "img"},
        "effective": {
            "data_root": str(droot),
            "temp_root": str(troot),
            "img": str(img),
            "db": str(db),
            "logs": str(droot / str(cfg.get("logs_subdir") or "logs")),
            "thumbs": str(thumbs),
            "feature_db": str(feat),
            "wallpaper_dir": str(cfg.get("wallpaper_dir") or ""),
            "config_file": str(_p.user_config_path()),
            "install_root": str(wr),
            "resource_root": str(rr),
        },
        "sizes": {"db": _size_mb(db), "thumbs": _size_mb(thumbs),
                  "temp": _size_mb(troot), "feature_db": _size_mb(feat),
                  "img": _size_mb(img)},
    }


# (键, 是否允许单段相对名) —— 只有图片目录允许相对, 它本来就常填 "img" 这种子目录名
_PATH_SETTING_KEYS = (("img_subdir", True),
                      ("data_root_override", False),
                      ("temp_root_override", False))


def _save_path_overrides(body: dict, get_paths) -> "tuple[dict | None, str]":
    """校验并落盘路径设置。成功 → (新快照, "")；失败 → (None, 错误)。"""
    from utils.config import save_user_config
    upd = {}
    for k, allow_rel in _PATH_SETTING_KEYS:
        if k not in body:
            continue
        val, err = _norm_dir_setting(body.get(k), allow_rel=allow_rel)
        if err:
            return None, err
        if val and os.path.isabs(val):
            # 建一下并验可写: 存个建不出来的路径进去, 下次启动就是一堆报错, 不如此刻就说清
            try:
                Path(val).mkdir(parents=True, exist_ok=True)
            except Exception as e:
                return None, f"这个路径建不出来：{e}"
            if not os.access(val, os.W_OK):
                return None, "这个路径当前不可写"
        upd[k] = val
    if not upd:
        return None, "没有可识别的路径设置"
    try:
        save_user_config({"paths": upd})
    except Exception as e:
        return None, str(e)
    return get_paths(), ""



def register(app, *, get_paths, mark_dirty):
    @app.route("/api/paths")
    def api_paths_get():
        """读路径设置: 可改的两个重定向 + 其余位置的只读落点 (给设置页「📁 路径」卡片画)。"""
        return jsonify(get_paths())

    @app.route("/api/paths", methods=["POST"])
    def api_paths_set():
        """修改图片目录、数据目录或临时目录 (写回 config/user.json)。

        空串恢复默认值。图片目录也可用单段相对名，绝对路径须可建、可写。校验见
        ``_norm_dir_setting`` / ``_save_path_overrides``。改完**要重启**才生效 (理由见
        ``snapshot`` 上方的模块注释): 响应里带 ``restart_required`` 让界面如实提示。"""
        body = request.get_json(silent=True) or {}
        payload, err = _save_path_overrides(body, get_paths)
        if err:
            return jsonify({"ok": False, "error": err}), 400
        mark_dirty("settings")
        return jsonify({"ok": True, "restart_required": True, **payload})

    @app.route("/api/paths/pick", methods=["POST"])
    def api_paths_pick():
        """弹**系统「选择文件夹」对话框**挑数据目录 / 临时目录, 选中即存; 取消什么都不改。

        ``which`` = ``img``(图片目录) / ``data``(数据目录) / ``temp``(临时目录)。浏览器拿不到用户选中目录的绝对
        路径, 所以「选目录」只能由服务端弹原生对话框 (复用 utils/folder_dialog.pick_folder,
        与壁纸夹那处同一套实现)。对话框阻塞当前请求线程到用户选完, dev server 是 threaded,
        不影响别的请求。"""
        body = request.get_json(silent=True) or {}
        which = str(body.get("which") or "data")
        _PICK = {"img": ("img_subdir", "选择图片目录（原始图片都存这里，建议放非系统盘）", "img"),
                 "data": ("data_root_override", "选择数据目录（数据库·日志·缩略图）", "data_root"),
                 "temp": ("temp_root_override", "选择临时目录", "temp_root")}
        if which not in _PICK:
            return jsonify({"ok": False, "error": "未知的路径项"}), 400
        key, title, cur_key = _PICK[which]
        cur = get_paths()["effective"][cur_key]
        from utils.folder_dialog import pick_folder
        try:
            picked = pick_folder(title, initial=str(cur) if cur else None)
        except Exception as e:
            # 这条路全是 ctypes/COM: 任一环节失败都必须是 JSON, 不能让前端把 500 当"取消"
            return jsonify({"ok": False, "error": f"弹不出系统对话框: {e}"}), 500
        if not picked:
            return jsonify({"ok": False, "cancelled": True, **get_paths()})
        payload, err = _save_path_overrides({key: picked}, get_paths)
        if err:
            return jsonify({"ok": False, "error": err}), 400
        mark_dirty("settings")
        return jsonify({"ok": True, "saved": True, "restart_required": True, **payload})
