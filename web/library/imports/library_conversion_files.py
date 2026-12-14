"""库转换文件辅助函数。"""
from __future__ import annotations

from pathlib import Path

from utils import paths

def image_actual_info(src: Path) -> dict:
    """只读实际解码格式与帧数, 不信任扩展名。"""
    from PIL import Image
    try:
        with Image.open(src) as im:
            fmt = str(im.format or "").upper()
            frames = int(getattr(im, "n_frames", 1) or 1)
            animated = bool(getattr(im, "is_animated", False)) or frames > 1
        return {"actual_format": fmt.lower() if fmt else None,
                "frames": frames, "animated": animated,
                "static_png": bool(fmt == "PNG" and not animated),
                "readable": True}
    except Exception as e:
        return {"actual_format": None, "frames": 0, "animated": False,
                "static_png": False, "readable": False,
                "image_error": str(e).splitlines()[0]}


def encode_jpg(src: Path, quality: int, out: Path) -> dict:
    """把静态单帧 PNG 重新编码为 JPG (透明区域填白), 并校验输出可打开、尺寸一致。"""
    from PIL import Image
    with Image.open(src) as im:
        im.load()
        fmt = str(im.format or "").upper()
        frames = int(getattr(im, "n_frames", 1) or 1)
        animated = bool(getattr(im, "is_animated", False)) or frames > 1
        if fmt != "PNG" or animated:
            raise ValueError(
                f"仅支持静态单帧 PNG（实际格式 {fmt or '未知'}，{frames} 帧）")
        has_alpha = (im.mode in ("RGBA", "LA")
                     or (im.mode == "P" and "transparency" in im.info))
        if has_alpha:
            rgba = im.convert("RGBA")
            rgb = Image.new("RGB", rgba.size, (255, 255, 255))
            rgb.paste(rgba, mask=rgba.getchannel("A"))
        else:
            rgb = im.convert("RGB")
        w, h = rgb.size
        out.parent.mkdir(parents=True, exist_ok=True)
        rgb.save(str(out), "JPEG", quality=int(quality), optimize=True)
    with Image.open(out) as chk:
        chk.load()
        if chk.size != (w, h):
            raise ValueError("输出尺寸与原图不一致")
    return {"width": w, "height": h, "has_alpha": bool(has_alpha),
            "background": "white" if has_alpha else "",
            "actual_format": "png", "frames": 1, "animated": False}


def jpg_source_identity(src: Path) -> dict:
    """源文件身份: 内容指纹 + 大小 + 纳秒时间戳 (确认时逐项比对)。"""
    from utils.hashutil import md5_of
    st = src.stat()
    return {"source_md5": md5_of(str(src)), "source_size": st.st_size,
            "source_mtime_ns": str(st.st_mtime_ns)}


def remove_if_identity(path: Path, md5: str, size: int) -> bool:
    """只删除仍能确认是本次任务写入的文件 (内容/大小都没被替换)。

    删除走 unlink_if_identity 的原子核验, 避免核对后换图误删。"""
    try:
        if not md5:
            return False
        if not path.is_file() or path.stat().st_size != int(size):
            return False
        from utils.file_identity import file_identity, unlink_if_identity
        from utils.hashutil import md5_of
        identity = file_identity(path)
        if not identity:
            return False
        if md5_of(str(path)) != str(md5):
            return False
        status, _reason = unlink_if_identity(
            path, {**identity, "md5": str(md5)})
        return status == "removed"
    except Exception:
        return False


def conversion_owned(open_db, aid, page, target: Path, target_rel: str,
                     expected_md5: str, expected_size, *, pending=None,
                     pending_md5=None) -> "tuple[bool, str]":
    """确认 target 仍是本次转换产物 (只读核实, 不写库)。"""
    try:
        exp_md5 = str(expected_md5 or "").strip().lower()
        if not exp_md5:
            return False, "缺少预期指纹"
        if not target.is_file():
            return False, "产物不存在"
        if expected_size is not None and target.stat().st_size != int(expected_size):
            return False, "产物大小不符"
        from utils.hashutil import md5_of
        if md5_of(str(target)).strip().lower() != exp_md5:
            return False, "产物指纹不符"
        with open_db() as db:
            row = db.get_page_conversion(aid, page)
        if not row:
            return False, "转换记录不存在"
        rel = str(row.get("local_path") or "").replace("\\", "/")
        if rel != str(target_rel or "").replace("\\", "/"):
            return False, "转换记录已指向其它文件"
        if str(row.get("md5") or "").strip().lower() != exp_md5:
            return False, "转换记录指纹不符"
        if pending is not None:
            if str(row.get("pending_recycle") or "") != str(pending or ""):
                return False, "转换记录状态已变"
            if str(row.get("pending_recycle_md5") or "").strip().lower() != str(
                    pending_md5 or "").strip().lower():
                return False, "转换记录待回收指纹不符"
        return True, ""
    except Exception:
        return False, "核验失败"



def jpg_convert_targets(aid: str, page: int, *, config, open_db, image_actual_info):
    """校验页与当前文件, 返回 (rec, src_path, target_rel, target_path, err)。

    err 第三项可选附加字段 (unsupported_format / actual_format / frames)。"""
    with open_db() as db:
        rec = db.get_page_conversion(aid, page)
    if not rec:
        return None, None, None, None, ("页不存在", 404)
    rel = str(rec.get("local_path") or "").replace("\\", "/")
    if not rel:
        return rec, None, None, None, ("该页还没有本地文件", 409)
    img_root = Path(paths.user_data(config["paths"]["img_subdir"]))
    src = img_root / rel
    if not src.is_file():
        return rec, None, None, None, ("当前文件不存在，请先同步磁盘", 409)
    cur_fmt = str(rec.get("current_format")
                  or src.suffix.lstrip(".")).lower()
    if cur_fmt in ("jpg", "jpeg"):
        return rec, src, None, None, ("当前已经是 JPG", 409)
    actual = image_actual_info(src)
    if not actual.get("static_png"):
        if not actual.get("readable"):
            msg = ("当前文件无法识别，不能转为 JPG"
                   + (f"：{actual.get('image_error')}" if actual.get("image_error") else ""))
        else:
            fmt = str(actual.get("actual_format") or "未知").upper()
            frames = int(actual.get("frames") or 0)
            extra = f"，{frames} 帧" if frames > 1 else ""
            msg = f"仅支持静态单帧 PNG（当前实际为 {fmt}{extra}），已保留原文件"
        return rec, src, None, None, (msg, 409, {
            "unsupported_format": True,
            "actual_format": actual.get("actual_format"),
            "frames": actual.get("frames"),
            "readable": actual.get("readable"),
        })
    target_rel = str(Path(rel).with_suffix(".jpg")).replace("\\", "/")
    target = img_root / target_rel
    if target.exists():
        return rec, src, target_rel, target, ("目标 JPG 已存在，请先处理冲突", 409)
    return rec, src, target_rel, target, None
