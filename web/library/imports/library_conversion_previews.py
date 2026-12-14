"""库转换预览辅助函数。"""
from __future__ import annotations

import threading
import time
from pathlib import Path

# 预览令牌: 确认时必须带回, 且绑定当前对话框提交的质量、源路径与文件身份。
_JPG_PREVIEWS: "dict[str, dict]" = {}
_JPG_PREVIEWS_LOCK = threading.Lock()
_JPG_PREVIEW_TTL = 600


def _store_preview(store: dict, lock, ttl: int, token: str, data: dict) -> str:
    """登记令牌, 顺带清理过期项。"""
    with lock:
        cutoff = time.time() - ttl
        for k in [k for k, v in store.items()
                  if float(v.get("created_at") or 0) < cutoff]:
            store.pop(k, None)
        store[token] = data
    return token


def _take_preview(store: dict, lock, ttl: int, token: str) -> "dict | None":
    """取走一次性令牌; 不存在/过期返回 None。"""
    key = str(token or "")
    if not key:
        return None
    with lock:
        data = store.pop(key, None)
    if not data:
        return None
    if time.time() - float(data.get("created_at") or 0) > ttl:
        return None
    return data


def jpg_preview_issue(rec: dict, src: Path, target_rel: str, quality: int,
                       info: dict, ident: dict) -> str:
    """登记一次性预览令牌; 确认成功后即失效。"""
    import uuid
    token = uuid.uuid4().hex
    data = {
        "aid": str(rec.get("artwork_id")),
        "page": int(rec.get("page_num") or 0),
        "quality": int(quality),
        "rel": str(rec.get("local_path") or "").replace("\\", "/"),
        "target_rel": str(target_rel or "").replace("\\", "/"),
        "registered_md5": rec.get("md5"),
        "registered_size": rec.get("file_size_bytes"),
        "format_choice": str(rec.get("format_choice") or "").lower(),
        "created_at": time.time(),
        "source_md5": ident["source_md5"],
        "source_size": ident["source_size"],
        "source_mtime_ns": ident["source_mtime_ns"],
        "actual_format": info.get("actual_format"),
        "frames": info.get("frames"),
    }
    return _store_preview(_JPG_PREVIEWS, _JPG_PREVIEWS_LOCK,
                          _JPG_PREVIEW_TTL, token, data)


def jpg_preview_take(token: str) -> "dict | None":
    """取走一次性预览令牌; 不存在/过期返回 None。"""
    return _take_preview(_JPG_PREVIEWS, _JPG_PREVIEWS_LOCK,
                         _JPG_PREVIEW_TTL, token)


_NORMALIZE_PREVIEWS: "dict[str, dict]" = {}
_NORMALIZE_PREVIEWS_LOCK = threading.Lock()
_NORMALIZE_PREVIEW_TTL = 600


def normalize_preview_issue(item: dict, ident: dict, png_size: int,
                             page: "dict | None" = None) -> str:
    """4B-3: 登记一次性「待转 PNG」预览令牌, 绑定源文件身份与页归属/登记。

    确认时逐项比对: 源路径/内容指纹 + 页归属 + 页当前文件指纹 + 格式选择。
    4B-3 返修 ②: 预览后原路径改登记到别页或页换图/改格式选择, 旧令牌必须作废。"""
    import uuid
    token = uuid.uuid4().hex
    page = page or {}
    data = {
        "path": str(item.get("path") or "").replace("\\", "/"),
        "target_rel": str(item.get("target_rel") or "").replace("\\", "/"),
        "artwork_id": (None if item.get("artwork_id") in (None, "")
                       else str(item.get("artwork_id"))),
        "page": (None if item.get("page") is None else int(item.get("page") or 0)),
        "foreign": bool(item.get("foreign")),
        "registered": str(item.get("registered") or "").replace("\\", "/"),
        "registered_exists": bool(item.get("registered_exists")),
        "registered_md5": str(page.get("md5") or ""),
        "registered_size": str(page.get("file_size_bytes") or ""),
        "format_choice": str(page.get("format_choice") or "").lower(),
        "format": str(item.get("format") or ""),
        "created_at": time.time(),
        "png_size": int(png_size or 0),
        "source_md5": ident["source_md5"],
        "source_size": ident["source_size"],
        "source_mtime_ns": ident["source_mtime_ns"],
    }
    return _store_preview(_NORMALIZE_PREVIEWS, _NORMALIZE_PREVIEWS_LOCK,
                          _NORMALIZE_PREVIEW_TTL, token, data)


def normalize_preview_take(token: str) -> "dict | None":
    return _take_preview(_NORMALIZE_PREVIEWS, _NORMALIZE_PREVIEWS_LOCK,
                         _NORMALIZE_PREVIEW_TTL, token)
