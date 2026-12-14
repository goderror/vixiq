"""校验壁纸操作目标，清理已回收文件的归属索引。"""

from __future__ import annotations

import logging
from pathlib import Path

from flask import request

from utils import paths


def shuffle_arg() -> bool:
    """``?shuffle=1`` → 「顺序 / 随机」走随机 (小控件那个切换键传过来的)。"""
    return str(request.args.get("shuffle") or "").strip().lower() in ("1", "true", "on", "yes")


def file_id(st) -> str:
    """文件对象身份: 卷 + 文件索引。``os.replace`` 会换成新对象, 即使保留名字/大小/时间。"""
    return f"{int(getattr(st, 'st_dev', 0) or 0)}:{int(getattr(st, 'st_ino', 0) or 0)}"


def stable_targets(data: dict,
    *,
    get_config,
    wallpaper_file,
    candidates_dir,
    file_id,
) -> "tuple[Path | None, list[tuple[str, Path]], list[str]]":
    """解析列表页确认时的稳定目标: 目录 + 文件名 + 路径 + 大小/时间/对象/内容。

    ``data`` 必须带 ``wall_dir`` 与 ``targets``; 任一目标失效就整体拒绝, 由前端保留
    选择并提示具体原因。这样确认清单、实际提交和回执使用的是同一批文件对象。
    """
    raw = data.get("targets")
    if not isinstance(raw, list) or not 1 <= len(raw) <= 5000:
        return None, [], ["请选择壁纸（每次最多 5000 张）"]
    raw_dir = str(data.get("wall_dir") or "").strip()
    if not raw_dir:
        return None, [], ["确认清单缺少壁纸夹，请刷新列表后重试"]
    try:
        wall_dir = Path(raw_dir).resolve()
    except OSError:
        return None, [], ["确认的壁纸夹路径无效"]
    cur = wallpaper_file()
    cur_dir = candidates_dir(cur)
    if cur_dir is None:
        return None, [], ["读不到当前壁纸夹，请刷新列表后重试"]
    try:
        if cur_dir.resolve() != wall_dir:
            return None, [], ["壁纸夹在确认后发生变化，请刷新列表后重试"]
    except OSError:
        return None, [], ["壁纸夹路径无法解析，请刷新列表后重试"]
    img_root = Path(paths.user_data(get_config()["paths"].get("img_subdir") or "img")).resolve()
    names = [str(n) for n in (data.get("names") or []) if str(n or "").strip()]
    out, refused = [], []
    for item in raw:
        if not isinstance(item, dict):
            refused.append("目标清单格式无效")
            continue
        name = str(item.get("name") or "").strip()
        if not name:
            refused.append("目标缺少文件名")
            continue
        p = Path(name)
        if p.is_absolute() or p.drive or len(p.parts) != 1:
            refused.append(f"{name}：只接受壁纸夹里的文件名")
            continue
        try:
            abs_f = (wall_dir / p).resolve()
        except Exception:
            refused.append(f"{name}：路径解析失败")
            continue
        if abs_f.parent != wall_dir:
            refused.append(f"{name}：不在当前壁纸夹内")
            continue
        if abs_f == img_root or img_root in abs_f.parents:
            refused.append(f"{name}：这是图库里的文件，请在图库里删除")
            continue
        try:
            if not abs_f.is_file():
                refused.append(f"{name}：文件已不在")
                continue
            st = abs_f.stat()
        except OSError:
            refused.append(f"{name}：文件已读不到")
            continue
        try:
            want_path = Path(str(item.get("path") or "")).resolve()
        except OSError:
            want_path = None
        if want_path != abs_f:
            refused.append(f"{name}：文件路径已变化")
            continue
        try:
            if int(item.get("size")) != int(st.st_size):
                refused.append(f"{name}：文件大小已变化")
                continue
            if str(int(item.get("mtime_ns"))) != str(int(st.st_mtime_ns)):
                refused.append(f"{name}：修改时间已变化")
                continue
        except (TypeError, ValueError):
            refused.append(f"{name}：确认身份无效")
            continue
        if str(item.get("file_id") or "") != file_id(st):
            refused.append(f"{name}：文件对象已变化")
            continue
        want_content = str(item.get("content_md5") or "").strip()
        if want_content:
            from core.wallpaper_trace import file_md5 as _file_md5
            if _file_md5(abs_f) != want_content:
                refused.append(f"{name}：文件内容已变化")
                continue
        out.append((name, abs_f))
    if refused:
        return wall_dir, out, refused
    if names and set(names) != {n for n, _ in out}:
        return wall_dir, out, ["确认清单与实际目标不一致，请刷新列表后重试"]
    return wall_dir, out, []


def targets(names: "list[str]",
                  wall_dir: "Path | None" = None,
    *,
    get_config,
    wallpaper_file,
    candidates_dir,
) -> "tuple[list[tuple[str, Path]], list[str]]":
    """把勾选的**相对文件名**解析成壁纸夹内的真实文件, 返回 (可删列表, 拒绝理由)。

    安全边界 (用户"绝不自动删"的要求):
      ① 只收相对文件名, 解析后必须仍在当前壁纸夹内 —— 挡 ``../`` 与绝对路径;
      ② 落在图库目录里的一律拒绝 (那属于"从图库删", 要走图库软删除);
      ③ 文件已不在 / 读不到壁纸夹 → 拒绝, 由调用方决定整体不执行。

    ``wall_dir``: 调用方已确定权限范围时显式传入 (当前壁纸回收只认配置且有效的壁纸夹);
    不传才沿用 ``candidates_dir`` 的旧回退口径。
    """
    if wall_dir is None:
        cur = wallpaper_file()
        wall_dir = candidates_dir(cur)
    if wall_dir is None:
        return [], ["读不到壁纸夹"]
    wall_dir = wall_dir.resolve()
    img_root = Path(paths.user_data(get_config()["paths"].get("img_subdir") or "img")).resolve()
    targets, refused = [], []
    for raw in names:
        n = str(raw or "")
        if not n.strip():
            continue
        p = Path(n)
        if p.is_absolute() or p.drive or len(p.parts) != 1:
            refused.append(f"{n}: 只接受壁纸夹里的文件名")
            continue
        try:
            abs_f = (wall_dir / p).resolve()
        except Exception:
            refused.append(f"{n}: 路径解析失败")
            continue
        if abs_f.parent != wall_dir:
            refused.append(f"{n}: 不在当前壁纸夹内")
            continue
        if abs_f == img_root or img_root in abs_f.parents:
            refused.append(f"{n}: 这是图库里的文件，请在图库里删除")
            continue
        if not abs_f.is_file():
            refused.append(f"{n}: 文件已不在")
            continue
        targets.append((abs_f.name, abs_f))
    return targets, refused

_WALL_INDEX_WARNING = "文件已回收，但壁纸索引清理失败，请重新扫描归属"


def cleanup_recycled_index(file_names: "list[str]", *, open_db) -> "str | None":
    """回收成功后清掉这些壁纸文件在 ``wallpaper_files`` 里的索引记录。

    ``file_names``: 已成功送进回收站的文件名 (相对文件名), 空列表直接返回 None。
    只在索引 DELETE 失败时返回固定安全提示 (不含路径/异常细节), 由接口回执带给前端;
    不重试、不回滚已回收的文件。
    """
    names = [str(n or "") for n in (file_names or []) if str(n or "").strip()]
    if not names:
        return None
    try:
        with open_db() as db:
            db.delete_wallpaper_file_indices(names)
        return None
    except Exception:
        logging.getLogger(__name__).exception(
            "壁纸文件已回收, 但清理壁纸索引失败 (共 %d 个)", len(names))
        return _WALL_INDEX_WARNING
