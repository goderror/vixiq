"""本地缩略图生成、缓存键与失效检查。所有路径均相对于当前数据根。"""
from __future__ import annotations

import hashlib
import os
import shutil
import threading
import time
import uuid
from dataclasses import dataclass
from io import BytesIO
from pathlib import Path
from typing import Callable

from core.wallpaper_trace import file_change_token
from utils import paths


@dataclass(frozen=True)
class ThumbServices:
    """只保存回调，切换路径或配置后使用最新值。"""
    get_config: Callable
    db: Callable
    trash_root: Callable
    wallpaper_dir: Callable
    reporter: Callable
    mark_dirty: Callable


_THUMB_MAX_PX = 480
_THUMB_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".tif", ".tiff"}
_thumb_lock = threading.Lock()


def _thumb_dir() -> Path:
    # 数据根可以切换，不能长期保留首次解析出的目录。
    directory = Path(paths.data_root()) / "thumbs"
    if not directory.is_dir():
        directory.mkdir(parents=True, exist_ok=True)
    return directory


def _stable_name(root_key: str, rel: str) -> str:
    key = f"stable|{root_key}|{rel.replace(chr(92), '/')}"
    return f"stable_{hashlib.md5(key.encode('utf-8')).hexdigest()}.jpg"


def _cache_name(root_key: str, rel: str, stat, token: str) -> str:
    # 生成与清理必须用同一算法。保留旧键，避免升级后重新生成整个图库。
    key = (f"{root_key}|{rel.replace(chr(92), '/')}|{stat.st_mtime_ns}|"
           f"{stat.st_size}|{token}")
    return hashlib.md5(key.encode("utf-8")).hexdigest() + ".jpg"


def _stable_thumb_path(root_key: str, rel: str) -> Path:
    """只按路径查找历史缩略图，原图缺失时供非受保护的预览使用。"""
    return _thumb_dir() / _stable_name(root_key, rel)


def _thumb_cache_path(src: Path, root_key: str, rel: str,
                      token: str | None = None, *, directory: Path | None = None) -> Path | None:
    """该源图对应的缩略图缓存路径 (只算路径, 不生成); 源文件读不到属性时返回 None。
    缓存键含 mtime+size+变更令牌 → 源图被替换后自动失效重算, 未变则长期命中。
    ``token`` 传入时使用调用方在受保护句柄上读到的令牌 (与发图核验绑定同一版本)。"""
    try:
        st = src.stat()
    except OSError:
        return None
    tok = file_change_token(src) if token is None else str(token)
    return (directory or _thumb_dir()) / _cache_name(root_key, rel, st, tok)


def _encode_thumb(source, destination) -> None:
    """路径与已核验字节共用编码规则。调用方持有 _thumb_lock，避免交错恢复 PIL 全局设置。"""
    from PIL import Image

    limit = Image.MAX_IMAGE_PIXELS
    Image.MAX_IMAGE_PIXELS = None
    try:
        with Image.open(source) as image:
            try:
                image.draft("RGB", (_THUMB_MAX_PX, _THUMB_MAX_PX))
            except Exception:
                pass
            image.thumbnail((_THUMB_MAX_PX, _THUMB_MAX_PX), Image.LANCZOS)
            if image.mode in ("RGBA", "LA", "P"):
                rgba = image.convert("RGBA")
                out = Image.new("RGB", image.size, (255, 255, 255))
                out.paste(rgba, mask=rgba.getchannel("A"))
            else:
                out = image.convert("RGB")
            out.save(destination, "JPEG", quality=82)
    finally:
        Image.MAX_IMAGE_PIXELS = limit


def _render_thumb_bytes(data: bytes) -> bytes | None:
    """安全模式只处理已核验的内容，不按路径重新打开原图。"""
    try:
        buf = BytesIO()
        with _thumb_lock:
            _encode_thumb(BytesIO(data), buf)
        return buf.getvalue()
    except Exception:
        return None


def _thumb_cached(src: Path, root_key: str, rel: str, *, directory=None) -> bool:
    """缩略图缓存是否已就绪 (轻量: 只 stat + 查文件, 不做任何解码/生成)。
    启动预热用它快速跳过已缓存的图 —— 否则每次开服务都要全库空转一遍。"""
    p = _thumb_cache_path(src, root_key, rel, directory=directory)
    return bool(p and p.is_file())


def _get_thumb(src: Path, root_key: str, rel: str, *, directory=None) -> Path | None:
    """命中时直接读取。首次生成时，完整 JPEG 写好后再让其它请求看到它。"""
    cache = _thumb_cache_path(src, root_key, rel, directory=directory)
    if cache is None or cache.is_file():
        return cache
    with _thumb_lock:
        if cache.is_file():
            return cache
        tmp = cache.with_name(uuid.uuid4().hex + ".tmp")
        try:
            _encode_thumb(src, tmp)
            tmp.replace(cache)
        except Exception:
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
            return None
        try:
            stable = cache.with_name(_stable_name(root_key, rel))
            if not stable.is_file():
                shutil.copy2(cache, tmp)
                tmp.replace(stable)
        except OSError:
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
    return cache


_img_size_cache: "dict[str, tuple[int, int]]" = {}
_IMG_SIZE_CACHE_MAX = 8192


def _read_image_size(path) -> "tuple[int, int] | None":
    """读图片原始宽高 (仅解 header, 不解像素)。带 (mtime, size) 缓存,
    避免图库每页 60 张重复磁盘 IO。PIL 缺失/解码失败返回 None。"""
    try:
        st = os.stat(path)
    except OSError:
        return None
    key = f"{path}|{st.st_mtime_ns}|{st.st_size}"
    hit = _img_size_cache.get(key)
    if hit:
        return hit
    try:
        from PIL import Image
        with Image.open(path) as im:
            wh = (im.width, im.height)
    except Exception:
        return None
    if len(_img_size_cache) > _IMG_SIZE_CACHE_MAX:
        _img_size_cache.clear()
    _img_size_cache[key] = wh
    return wh


_valid_names_cache = {"ts": 0.0, "names": None, "skipped": []}


def _thumb_roots(services: ThumbServices):
    """当前实际启用的缩略图根 + 配置读取失败时需要跳过的根。

    与 /api/local-img 的 root 参数保持一致: img / input / trash / wall。
    图库/反搜/回收站挂在数据根下, 数据根在而子目录不存在时按空目录处理;
    壁纸夹先读配置原值 —— 配置了但目录不可用必须标 wall 不完整, 不能走
    candidates_dir 的「读不到配置就回退当前壁纸目录」路径, 否则会误删壁纸缓存。"""
    skipped_extra = []
    try:
        droot_ok = Path(paths.data_root()).exists()
    except OSError:
        droot_ok = False
    config = services.get_config()
    roots = [
        ("img", Path(paths.user_data(config["paths"]["img_subdir"])), droot_ok),
        ("input", Path(paths.user_data(
            config["paths"].get("input_subdir", "input"))), droot_ok),
        ("trash", services.trash_root(), droot_ok),
    ]
    configured = ""
    try:
        from utils.config import load_config
        configured = str(
            (load_config().get("paths") or {}).get("wallpaper_dir") or ""
        ).strip()
    except Exception:
        skipped_extra.append("wall")
    if configured:
        roots.append(("wall", Path(configured), False))
    elif not skipped_extra:
        try:
            wd = services.wallpaper_dir()
        except Exception:
            skipped_extra.append("wall")
            wd = None
        if wd:
            roots.append(("wall", Path(wd), False))
    return roots, skipped_extra


def _scan_thumb_root(root: Path, missing_ok: bool):
    """扫描一个缩略图根, 返回 (可生成缩略图的图片列表, 是否完整)。

    os.walk 的 onerror 与文件 stat 失败都视为扫描不完整; 调用方收到不完整时
    必须放弃清理, 不能把扫不到的图片缓存当失效项删掉。"""
    try:
        root.stat()
        if not root.is_dir():
            return [], False
    except FileNotFoundError:
        return [], bool(missing_ok)
    except OSError:
        return [], False
    files = []
    complete = True

    def _onerror(_e):
        nonlocal complete
        complete = False

    for dirpath, _dirnames, filenames in os.walk(str(root), onerror=_onerror):
        for name in filenames:
            p = Path(dirpath) / name
            if p.suffix.lower() in _THUMB_EXTS:
                files.append(p)
    return files, complete


def _valid_thumb_names(services: ThumbServices, fresh: bool = False):
    """当前有效缩略图文件名 + 跳过/不完整的根。

    覆盖缩略图接口实际使用的根 (img/input/trash/wall) 与全部可生成格式;
    图库还会为数据库登记过的路径保留 stable 键 (文件缺失/进回收站后仍能看历史预览)。
    任一已启用根无法完整扫描时返回 skipped, 调用方必须放弃清理, 避免误删。"""
    root_list, skipped = _thumb_roots(services)
    scope = (tuple(root_list), tuple(skipped))
    now = time.monotonic()
    cached = _valid_names_cache.copy()
    if (not fresh and cached.get("scope") == scope and cached["names"] is not None
            and now - cached["ts"] < 10):
        return cached["names"], list(cached["skipped"])
    valid: set[str] = set()
    skipped = list(skipped)
    for root_key, root, missing_ok in root_list:
        files, complete = _scan_thumb_root(root, missing_ok)
        if not complete:
            skipped.append(root_key)
            continue
        bad = False
        for p in files:
            try:
                st = p.stat()
                rel = p.relative_to(root).as_posix()
            except (OSError, ValueError):
                bad = True
                break
            valid.add(_cache_name(root_key, rel, st, file_change_token(p)))
            valid.add(_stable_name(root_key, rel))
        if bad:
            skipped.append(root_key)
    # 数据库登记过的图库路径: 源文件缺失或已进回收站时, stable 缩略图仍用于历史预览
    try:
        with services.db() as db:
            rows = db.conn.execute(
                "SELECT DISTINCT local_path FROM pages "
                "WHERE local_path IS NOT NULL AND local_path != ''").fetchall()
            trash_rows = db.conn.execute(
                "SELECT DISTINCT trash_rel_path FROM pages "
                "WHERE trash_rel_path IS NOT NULL AND trash_rel_path != ''").fetchall()
        for r in rows:
            rel = str(r["local_path"] or "").replace("\\", "/")
            if rel:
                valid.add(_stable_name("img", rel))
        for r in trash_rows:
            rel = str(r["trash_rel_path"] or "").replace("\\", "/")
            if rel:
                valid.add(_stable_name("trash", rel))
    except Exception:
        skipped.append("db")
    _valid_names_cache.update(scope=scope, ts=now, names=valid, skipped=skipped)
    return valid, list(skipped)


def _thumbs_orphan_count(services: ThumbServices):
    """(缓存文件总数, 失效缩略图数, 扫描不完整的根)。失效 = 旧路径/旧版本残留。"""
    d = _thumb_dir()
    try:
        files = [f for f in d.iterdir() if f.is_file()]
    except Exception:
        return 0, 0, ["thumbs"]
    if not files:
        return 0, 0, []
    try:
        valid, skipped = _valid_thumb_names(services)
    except Exception:
        return len(files), 0, ["unknown"]
    if skipped:
        return len(files), 0, skipped
    orphans = sum(1 for f in files if f.name not in valid)
    return len(files), orphans, []


def _clear_thumbs_orphans(services: ThumbServices, progress=None) -> dict:
    """删除失效缩略图 (旧路径或旧版本残留); 扫描不完整时不删任何文件。"""
    d = _thumb_dir()
    if progress:
        progress({"stage": "核对缩略图", "done": 0, "total": 0})
    # 仅核对开始前已经存在的文件，不能误删扫描期间刚生成的预览。
    try:
        with _thumb_lock:
            files = [f for f in d.iterdir() if f.is_file()]
    except Exception as e:
        return {"deleted": 0, "total": 0, "failed": [],
                "skipped_roots": [], "scan_complete": False,
                "error": str(e)}
    _valid_names_cache["names"] = None
    try:
        valid, skipped = _valid_thumb_names(services, fresh=True)
        if d != _thumb_dir():
            skipped.append("thumbs")
    except Exception as e:
        return {"deleted": 0, "total": 0, "failed": [],
                "skipped_roots": ["unknown"], "scan_complete": False,
                "error": str(e)}
    if skipped:
        return {"deleted": 0, "total": 0, "failed": [],
                "skipped_roots": skipped, "scan_complete": False}
    invalid = [f for f in files if f.name not in valid]
    result = _delete_files(invalid, "清理失效缩略图", progress)
    return {**result, "skipped_roots": [], "scan_complete": True, "cache_files": len(files)}


def clear_files(progress=None) -> dict:
    """调用方已停止预热，只处理缓存目录的直接子文件。"""
    with _thumb_lock:
        files = [p for p in _thumb_dir().iterdir() if p.is_file()]
    return _delete_files(files, "清空缓存", progress)


def _delete_files(files, stage, progress) -> dict:
    total = len(files)
    if progress:
        progress({"stage": stage, "done": 0, "total": total})
    deleted = 0
    failed = []
    for i, path in enumerate(files, 1):
        try:
            with _thumb_lock:
                path.unlink()
            deleted += 1
        except OSError as exc:
            failed.append({"name": path.name, "error": str(exc)})
        if progress:
            progress({"stage": stage, "done": i, "total": total})
    _valid_names_cache["names"] = None
    return {"deleted": deleted, "total": total, "failed": failed}
