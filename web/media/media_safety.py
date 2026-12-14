"""安全模式下的图片分级和响应。判级、转码与发图必须使用同一版本的内容。"""
from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

from flask import Response

from core.wallpaper_trace import combine_ratings, md5_rating_map, page_rows_by_rel
from utils import paths
from web.settings import settings
from web.media import thumb_cache


@dataclass(frozen=True)
class MediaSafety:
    """每个应用共用一组回调，按请求读取配置、文件和数据库，不缓存放行结果。"""

    load_config: Callable[[], dict]
    get_config: Callable[[], dict]
    db: Callable
    content_check: Callable
    wall_artwork_meta: Callable
    trash_root: Callable[[], Path]

    def safemode_on(self) -> bool:
        return settings.safemode_on(self.load_config)

    def _media_mask_response(self) -> Response:
        svg = ('<svg xmlns="http://www.w3.org/2000/svg" width="480" height="640">'
               '<rect width="100%" height="100%" fill="#2a2d34"/>'
               '<text x="240" y="300" font-family="sans-serif" font-size="58"'
               ' fill="#d9a441" text-anchor="middle">R18</text>'
               '<text x="240" y="360" font-family="sans-serif" font-size="28"'
               ' fill="#9fa6b2" text-anchor="middle">安全模式已打码</text></svg>')
        resp = Response(svg, mimetype="image/svg+xml")
        resp.headers["Cache-Control"] = "no-store"
        return resp

    def media_release_ok(self, fp: Path, token: str) -> bool:
        """令牌未变且能拿到拒绝写句柄 → 内容仍是判级时那一版。"""
        if not token:
            return False
        return self.content_check(fp, token=str(token)).get("status") == "ok"

    def _wall_index_row(self, fp: Path):
        try:
            with self.db() as db:
                rows = db.conn.execute(
                    "SELECT artwork_id, source_artwork_id, md5, change_token, dir "
                    "FROM wallpaper_files WHERE file_name=?", (fp.name,)).fetchall()
        except Exception:
            return None
        for r in rows:
            try:
                if Path(r["dir"] or "").resolve() == fp.parent:
                    return r
            except OSError:
                continue
        return None

    def _wall_media_rating(self, fp: Path, md5: str):
        """按**实际字节** md5 判级: 字节命中 + 索引来源 + 当前归属, 任一受限即遮挡。"""
        try:
            with self.db() as db:
                hits = md5_rating_map(db.conn, [md5]).get(md5, []) if md5 else []
                row = self._wall_index_row(fp)
                src_aid = owner_aid = ""
                if row is not None and str(row["md5"] or "").strip().lower() == md5:
                    src_aid = str(row["source_artwork_id"] or "")
                    owner_aid = str(row["artwork_id"] or "")
                ids = [x for x in (src_aid, owner_aid) if x]
                meta = self.wall_artwork_meta(db.conn, ids) if ids else {}
        except Exception:
            return None
        ratings = list(hits)
        if src_aid:
            sm = meta.get(src_aid) or {}
            ratings.append(None if (not sm.get("not_deleted") or sm.get("r18") is None)
                          else int(sm["r18"]))
        elif not hits:
            ratings.append(None)          # 没有真实来源也没有字节命中 → 未知
        if owner_aid:
            om = meta.get(owner_aid) or {}
            if om.get("r18") == 1:
                ratings.append(1)
            elif src_aid and om.get("not_deleted") and om.get("r18") is not None:
                ratings.append(int(om["r18"]))
        return combine_ratings(ratings)

    def _trash_media_rating(self, fp: Path, md5: str):
        """回收站文件按实际字节 md5 + 记录里的真实来源/当前归属判级。"""
        try:
            root = self.trash_root().resolve()
            rel = fp.resolve().relative_to(root).as_posix()
            with self.db() as db:
                row = db.conn.execute(
                    "SELECT metadata_json FROM wallpaper_trash WHERE trash_rel=?",
                    (rel,)).fetchone()
                hits = md5_rating_map(db.conn, [md5]).get(md5, []) if md5 else []
                if row is None:
                    return None
                meta = json.loads(row["metadata_json"] or "{}")
                src_aid = str(meta.get("source_artwork_id") or "")
                owner_aid = str(meta.get("artwork_id") or "")
                kind = str(meta.get("match_kind") or "")
                ids = [x for x in (src_aid, owner_aid) if x]
                arts = self.wall_artwork_meta(db.conn, ids) if ids else {}
        except Exception:
            return None
        ratings = list(hits)
        if src_aid:
            s = arts.get(src_aid) or {}
            ratings.append(None if (not s.get("not_deleted") or s.get("r18") is None)
                          else int(s["r18"]))
        elif kind in ("md5", "name", "visual"):
            ratings.append(None)
        if owner_aid:
            o = arts.get(owner_aid) or {}
            if o.get("r18") == 1:
                ratings.append(1)
            elif kind in ("", "manual") and not src_aid and not hits:
                ratings.append(None)
            elif o.get("not_deleted") and o.get("r18") is not None:
                ratings.append(int(o["r18"]))
        return combine_ratings(ratings)

    def _library_media_rating(self, rel: str, md5: str):
        """图库原图（壁纸库引用/当前桌面直接来自图库）按实际字节判级。

        以页登记路径与内容一致为可信身份; 路径登记对不上时只有独立字节命中能确认。"""
        try:
            with self.db() as db:
                hits = md5_rating_map(db.conn, [md5]).get(md5, []) if md5 else []
                regs = page_rows_by_rel(db.conn, [rel]).get(
                    str(rel).replace("\\", "/").strip("/").lower()) or []
                usable = [x for x in regs if x.get("reliable")]
                conflict = len(usable) > 1
                has_r18 = any(x.get("rating") == 1 for x in usable)
                matched = bool(usable) and not conflict and all(
                    x.get("md5") and x.get("md5") == md5 for x in usable)
        except Exception:
            return None
        if conflict:
            return None
        if has_r18:
            return 1
        ratings = list(hits)
        if matched:
            ratings.extend(x["rating"] for x in usable)
        elif usable and not hits:
            return None
        if not usable and not hits:
            return None
        return combine_ratings(ratings)

    def _media_bytes_response(self, fp: Path, data: bytes) -> Response:
        suffix = fp.suffix.lower()
        if suffix in {".bmp", ".tif", ".tiff"}:
            try:
                from io import BytesIO
                from PIL import Image, ImageOps
                buf = BytesIO()
                with Image.open(BytesIO(data)) as image:
                    ImageOps.exif_transpose(image).convert("RGB").save(
                        buf, "JPEG", quality=95)
                return Response(buf.getvalue(), mimetype="image/jpeg")
            except Exception:
                return self._media_mask_response()
        mime = {".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
                ".webp": "image/webp", ".gif": "image/gif"}.get(
                    suffix, "application/octet-stream")
        return Response(data, mimetype=mime)

    def safe_media_response(self, f: Path, root_key: str, p: str, thumb_req: bool,
                            reveal: bool = False) -> Response:
        """安全模式发图: 判级与发出的字节绑定同一文件版本。

        reveal=True: 用户在大图里显式点「🔒 显示」后只放行这一张的实际字节,
        仍要求文件可完整读取; 列表/缩略图等其它入口继续占位。"""
        if reveal:
            snap = self.content_check(f, need_data=True)
            if snap.get("status") != "ok" or not snap.get("md5"):
                return self._media_mask_response()
            data = snap.get("data") or b""
            if thumb_req:
                out = thumb_cache._render_thumb_bytes(data)
                if out is None:
                    return self._media_mask_response()
                return Response(out, mimetype="image/jpeg")
            return self._media_bytes_response(f, data)
        if root_key == "img":
            try:
                img_root = Path(paths.user_data(
                    self.get_config()["paths"]["img_subdir"])).resolve()
                rel = f.resolve().relative_to(img_root).as_posix()
            except Exception:
                return self._media_mask_response()
            snap = self.content_check(f, need_data=True)
            if snap.get("status") != "ok" or not snap.get("md5"):
                return self._media_mask_response()
            if self._library_media_rating(rel, str(snap["md5"])) != 0:
                return self._media_mask_response()
            data = snap.get("data") or b""
            if thumb_req:
                out = thumb_cache._render_thumb_bytes(data)
                if out is None:
                    return self._media_mask_response()
                return Response(out, mimetype="image/jpeg")
            return self._media_bytes_response(f, data)
        if root_key == "wall":
            row = self._wall_index_row(f)
            tok = str(row["change_token"] or "") if row is not None else ""
            if row is not None and tok and str(row["md5"] or "").strip():
                probe = self.content_check(f, token=tok)
                if probe.get("status") != "ok":
                    return self._media_mask_response()
                rating = self._wall_media_rating(
                    f, str(row["md5"]).strip().lower())
                if rating != 0:
                    return self._media_mask_response()
                if thumb_req:
                    tc = thumb_cache._thumb_cache_path(f, root_key, p, token=tok)
                    if tc is not None and tc.is_file():
                        try:
                            return Response(tc.read_bytes(), mimetype="image/jpeg")
                        except OSError:
                            pass
        snap = self.content_check(f, need_data=True)
        if snap.get("status") != "ok" or not snap.get("md5"):
            return self._media_mask_response()
        md5 = str(snap["md5"])
        rating = (self._wall_media_rating(f, md5) if root_key == "wall"
                  else self._trash_media_rating(f, md5))
        if rating != 0:
            return self._media_mask_response()
        data = snap.get("data") or b""
        if thumb_req:
            out = thumb_cache._render_thumb_bytes(data)
            if out is None:
                return self._media_mask_response()
            return Response(out, mimetype="image/jpeg")
        return self._media_bytes_response(f, data)
