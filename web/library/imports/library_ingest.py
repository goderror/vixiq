"""图片入库与转换结果记录模块。"""
from __future__ import annotations

from pathlib import Path

from db.store import PSt, pixiv_natural_key


def _publish_ingest(src: Path, target: Path) -> None:
    """把入库临时结果发布到正式路径; 目标被抢占时抛 FileExistsError, 绝不覆盖。

    同盘直接交给 core.image_format._publish_new_file 排他发布 (运行时取函数以便替换);
    仅跨卷 (errno.EXDEV / winerror 17) 才回退: 目标同目录唯一暂存文件 + 再次排他发布。
    """
    import errno as _errno
    import os as _os
    import shutil as _sh
    import tempfile as _tf
    from core import image_format as _ifmt

    publish = _ifmt._publish_new_file
    src, target = Path(src), Path(target)
    try:
        publish(src, target)
        return
    except OSError as e:
        if not (e.errno == _errno.EXDEV or getattr(e, "winerror", None) == 17):
            raise
    fd, tmp_name = _tf.mkstemp(prefix=".vixiq-ingest-", suffix=".tmp",
                               dir=str(target.parent))
    tmp = Path(tmp_name)
    published = False
    try:
        _os.close(fd)
        _sh.copy2(str(src), str(tmp))
        publish(tmp, target)
        published = True
    finally:
        if not published:
            try:
                tmp.unlink(missing_ok=True)
            except Exception:
                pass
    # 已确认发布成功, 再尽力删除源临时副本 (失败不影响结果)
    try:
        src.unlink(missing_ok=True)
    except Exception:
        pass


def ingest_image_file(src_copy: Path, dest_root: Path, img_root: Path, *, open_db) -> dict:
    """把应用临时副本按入库设置落盘, 并处理重复导入/同页已有文件。

    2026-11-21 4B-1: 上传与路径导入共用; 2026-11-26 起按「入库时自动转为 PNG」
    设置决定是否转换 (关闭时保留原扩展名与原始字节)。src_copy 必须是**应用临时目录里的副本**
    (外部源文件保持原位); 调用方负责事后清理整个临时目录。
    返回 {kind: imported|reused|pending|failed, name, target, restored, converted,
          note, source_md5, source_format, source_file_size, current_format, converted_at}
    - reused: 原始指纹/像素确认一致, 且库内当前文件可用, 不落第二份;
    - pending: 同页/同名已有文件但无法确认一致或现图不可用, 保留现有登记与文件;
    - imported: 落盘成功; restored=True 表示库内登记缺失但磁盘已有相同文件, 只补登记;
    - failed: 入库移动失败 (临时文件仍可用于排查)。
    """
    import shutil as _sh
    from core.image_format import (
        actual_format_info, apply_ingest_format, extension_for_format,
        is_readable, same_pixels,
    )
    from utils.config import ingest_auto_png
    from utils.hashutil import md5_of

    src_copy = Path(src_copy)
    dest_root = Path(dest_root)
    try:
        src_md5 = md5_of(str(src_copy))
    except Exception:
        src_md5 = None

    # 反搜收件箱不是正式入库: 只搬运原文件, 不要求可解码、不转 PNG;
    # 后续反搜/手动入库时再按入库规则校验。
    try:
        _root = Path(img_root).resolve()
        _dest = dest_root.resolve()
        _in_library = (_dest == _root or _root in _dest.parents)
    except Exception:
        _in_library = True
    if not _in_library:
        target = dest_root / src_copy.name
        if target.exists():
            stem, suf = target.stem, target.suffix
            i = 2
            while (dest_root / f"{stem} ({i}){suf}").exists():
                i += 1
            target = dest_root / f"{stem} ({i}){suf}"
        try:
            dest_root.mkdir(parents=True, exist_ok=True)
            _publish_ingest(src_copy, target)
        except Exception as e:
            return {"kind": "failed", "name": src_copy.name, "target": None,
                    "restored": False, "ok": False, "converted": False,
                    "record_conversion": False,
                    "note": f"收件箱移动失败：{str(e).splitlines()[0]}",
                    "source_md5": src_md5, "source_format": None,
                    "source_file_size": None,
                    "current_format": src_copy.suffix.lstrip(".").lower(),
                    "converted_at": None}
        return {"kind": "imported", "name": target.name, "target": str(target),
                "restored": False, "ok": True, "converted": False,
                "record_conversion": False,
                "note": "反搜收件箱只搬运，不转换", "source_md5": src_md5,
                "source_format": None, "source_file_size": None,
                "current_format": src_copy.suffix.lstrip(".").lower(),
                "converted_at": None}

    # 入库格式: 全局设置决定是否转 PNG; 该页此前明确选过 JPG 时尊重用户选择。
    enabled = ingest_auto_png()
    nkey_src = pixiv_natural_key(src_copy.name)
    if enabled and nkey_src:
        try:
            with open_db() as db:
                rec = db.get_page_conversion(nkey_src[0], nkey_src[1])
        except Exception:
            rec = None
        if rec and str(rec.get("format_choice") or "").lower() == "jpg":
            enabled = False

    # 以实际解码格式决定落点扩展名 (扩展名可能是错的, 如 JPEG 字节命名成 .png)
    _info = actual_format_info(src_copy)
    _fmt = str(_info.get("actual_format") or "").lower()
    _actual_ext = extension_for_format(_fmt, src_copy.suffix.lower())
    _convertible = (_fmt in ("jpeg", "webp", "bmp", "tiff")
                    and not _info.get("animated"))
    out_ext = ".png" if (enabled and (_convertible or _fmt == "png")) else _actual_ext
    out_path = src_copy.with_name(src_copy.stem + out_ext)
    conv = apply_ingest_format(src_copy, out_path=out_path, enabled=enabled,
                               delete_source=True)
    ok = bool(conv.get("ok"))
    final_tmp = Path(conv.get("current_path") or src_copy)
    target_name = final_tmp.name if ok else src_copy.name
    result = {
        "kind": "imported", "name": target_name, "target": None, "restored": False,
        "ok": ok, "converted": bool(conv.get("converted")),
        "record_conversion": bool(conv.get("record")),
        "note": conv.get("note") or "", "source_md5": src_md5,
        "source_format": conv.get("source_format"),
        "source_file_size": conv.get("source_file_size"),
        "current_format": conv.get("current_format"),
        "converted_at": conv.get("converted_at"),
    }
    # 单帧图片才做像素核对; 动图/多帧只认指纹, 其余列待确认
    single_frame = (not conv.get("animated")
                    and conv.get("current_format") != "gif"
                    and "动图" not in (conv.get("note") or "")
                    and "多帧" not in (conv.get("note") or ""))

    if not ok:
        if conv.get("reason") == "unreadable":
            # 源图无法解码: 任何模式都不入库, 源文件留在原处
            result.update(kind="failed", record_conversion=False,
                          note=conv.get("note") or "源图片无法打开")
            return result
        # 可解码但 PNG 编码失败: 按实际格式回退入库 (扩展名跟随真实格式)
        fallback = src_copy.with_name(src_copy.stem + _actual_ext)
        try:
            if fallback.resolve() != src_copy.resolve():
                _sh.copy2(str(src_copy), str(fallback))
            final_tmp = fallback
            target_name = fallback.name
            result["name"] = target_name
        except Exception as e:
            result.update(kind="failed", record_conversion=False,
                          note=f"原格式保留失败：{str(e).splitlines()[0]}")
            return result

    def _drop_tmp():
        try:
            final_tmp.unlink(missing_ok=True)
        except Exception:
            pass

    nkey = pixiv_natural_key(target_name) or pixiv_natural_key(src_copy.name)

    # ① 原始指纹命中同一页: 还要核对库内当前文件确实可用
    if src_md5:
        with open_db() as db:
            hit = db.find_page_by_source_md5(src_md5)
        if hit and (not nkey
                    or (str(hit["artwork_id"]), int(hit["page_num"])) == nkey):
            cur = None
            if hit.get("local_path"):
                cand = img_root / str(hit["local_path"])
                if cand.is_file() and is_readable(cand):
                    cur = cand
            if cur is not None:
                if single_frame and same_pixels(final_tmp, cur):
                    _drop_tmp()
                    result.update(kind="reused",
                                  note="已有同一来源的入库记录，复用已有登记")
                else:
                    _drop_tmp()
                    result.update(kind="pending",
                                  note="同页已有文件，但内容无法确认一致；保留现有登记")
                return result
            # 现图缺失/打不开 → 继续走同页校验与补回流程, 不能直接 reused

    target = dest_root / target_name
    if nkey:
        # ② 同一作品页已有登记: 现图可用才复用; 缺失则补回, 不可用则列待确认
        with open_db() as db:
            page = db.get_page_info(nkey[0], nkey[1])
        existing_rel = getattr(page, "local_path", None) if page else None
        existing = (img_root / str(existing_rel)) if existing_rel else None
        if existing is not None and existing.is_file():
            if not is_readable(existing):
                _drop_tmp()
                result.update(kind="pending",
                              note="同页现有文件无法打开；保留现有登记")
                return result
            if single_frame and same_pixels(final_tmp, existing):
                _drop_tmp()
                result.update(kind="reused", note="同页已有相同图片，复用已有登记")
            else:
                _drop_tmp()
                result.update(kind="pending",
                              note="同页已有文件，但内容无法确认一致；保留现有登记")
            return result
        # ③ 登记缺失或现图不存在: 目标已有相同文件时只补登记 (不落第二份)
        if target.exists():
            if is_readable(target) and single_frame and same_pixels(final_tmp, target):
                _drop_tmp()
                result.update(kind="imported", name=target.name,
                              target=str(target), restored=True,
                              note="目标已有相同文件，已补回登记")
            else:
                _drop_tmp()
                result.update(kind="pending",
                              note="目标已有同名文件，内容无法确认一致；保留现有文件")
            return result
    elif target.exists():
        # 无作品页身份的图片: 同名自动换序 (与原有导入语义一致)
        stem, suf = target.stem, target.suffix
        i = 2
        while (dest_root / f"{stem} ({i}){suf}").exists():
            i += 1
        target = dest_root / f"{stem} ({i}){suf}"

    # ④ 真正入库: 移动临时结果 (临时目录由调用方统一清理)
    try:
        dest_root.mkdir(parents=True, exist_ok=True)
        _publish_ingest(final_tmp, target)
    except Exception as e:
        result.update(kind="failed",
                      note=f"入库失败：{str(e).splitlines()[0]}")
        return result
    result.update(kind="imported", name=target.name, target=str(target))
    return result


def record_ingested_conversions(img_root: Path, results: "list[dict]", *, open_db, reconcile_state) -> int:
    """入库文件对账补页后, 按 local_path 找到页补写格式转换记录。

    上传/路径导入是「先落文件 → 对账补页」, 转换记录要在页存在之后写;
    归位/整理只改 local_path, 这些列随页保留。
    restored=True 表示库内登记还在但现图缺失/目标已有同内容文件: 这里把页补回新路径,
    避免对账把它继续当成缺失。"""
    n = 0
    try:
        with open_db() as db:
            for r in results:
                if r.get("kind") != "imported" or not r.get("target"):
                    continue
                # 关闭自动转 PNG 时不得留下转换来源记录 (只有真的转换过才写)
                if not r.get("record_conversion", True):
                    continue
                target = Path(r["target"])
                try:
                    rel = target.relative_to(img_root).as_posix()
                except Exception:
                    continue
                page = db.find_page_by_local_path(rel)
                if not page:
                    nkey = pixiv_natural_key(target.name)
                    if not nkey or not r.get("restored"):
                        continue
                    try:
                        from utils.hashutil import md5_of
                        md5 = md5_of(str(target))
                        size = target.stat().st_size
                    except Exception:
                        md5 = size = None
                    try:
                        db.mark_page_status(nkey[0], nkey[1], PSt.DONE, rel,
                                            md5=md5, file_size_bytes=size)
                    except Exception:
                        continue
                    page = {"artwork_id": nkey[0], "page_num": nkey[1]}
                    # 旧路径已不可用, 让下一次对账重新扫描
                    reconcile_state["ts"] = 0.0
                db.set_page_conversion(
                    page["artwork_id"], page["page_num"],
                    source_format=r.get("source_format"),
                    source_file_size=r.get("source_file_size"),
                    source_md5=r.get("source_md5"),
                    converted_at=r.get("converted_at"),
                    current_format=r.get("current_format"),
                    convert_note=(None if r.get("ok") else (r.get("note") or None)),
                    replace=bool(r.get("ok")))
                n += 1
    except Exception:
        pass
    return n
