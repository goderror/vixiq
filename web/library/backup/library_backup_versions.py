"""旧版本备份恢复相关的路由注册（备份版本视图与恢复执行）。"""

from __future__ import annotations

import os
import re
import shutil
import time
from pathlib import Path

from flask import Response, jsonify, request, send_file

from db.store import pixiv_natural_key
from utils import audit_log, paths

from web.library.library_services import LibraryServices


def register(app, services: LibraryServices, *, safemode_on):
    # ---- 备份管理: OVERWRITE 强制重下时旧文件自动存 .bak, 这里提供列出/对比/恢复/删除 ----
    _BACKUP_MIME = {'.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
                    '.webp': 'image/webp', '.gif': 'image/gif'}
    # 安全模式下的占位图: 不含任何图片内容。备份预览接口在无法确认「明确全年龄」时返回它。
    _SAFE_MASK_SVG = (
        '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="640">'
        '<rect width="100%" height="100%" fill="#2a2d34"/>'
        '<text x="240" y="320" font-family="sans-serif" font-size="34"'
        ' fill="#d9a441" text-anchor="middle">安全模式已打码</text></svg>')

    _BAK_SUFFIX_RE = re.compile(r"\.bak(?:-(\d{8}-\d{6}(?:-\d+)?))?$", re.I)

    def _parse_bak_rel(rel: str) -> "tuple[str | None, str]":
        """解析旧版本文件名: `x.jpg.bak` 或 `x.jpg.bak-20261123-141500`。

        返回 (原文件相对路径, 版本标记); 不是备份文件返回 (None, "")。"""
        rel_norm = str(rel or "").replace("\\", "/").strip("/")
        m = _BAK_SUFFIX_RE.search(rel_norm)
        if not m:
            return None, ""
        orig = rel_norm[:m.start()]
        if not orig:
            return None, ""
        return orig, (m.group(1) or "")

    def _local_bak_rel(rel: str) -> "Path | None":
        """把前端传的旧版本相对路径解析成 img_root 内绝对路径; 跨出根目录返回 None。"""
        img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"])).resolve()
        rel_norm = str(rel or "").replace("\\", "/").strip("/")
        orig, _ver = _parse_bak_rel(rel_norm)
        if not orig:
            return None
        p = (img_root / rel_norm).resolve()
        if p != img_root and img_root not in p.parents:
            return None
        return p

    def _backup_rating(orig_rel: str) -> "tuple[bool, int | None]":
        """按原图在 pages 的可靠归属返回 (owner_known, is_r18)。

        只认数据库里 `pages.local_path == 原文件相对路径` 的归属; 找不到页面/作品
        → 归属不明; `is_r18` 为 NULL → 分级未知。两者都不许加载真实图片。"""
        rel = str(orig_rel or "").replace("\\", "/").strip("/")
        if not rel:
            return False, None
        try:
            with services.db() as db:
                row = db.conn.execute(
                    "SELECT p.artwork_id, a.is_r18 FROM pages p "
                    "LEFT JOIN artworks a ON a.artwork_id = p.artwork_id "
                    "WHERE p.local_path = ? LIMIT 1", (rel,)).fetchone()
        except Exception:
            return False, None
        if not row or not str(row["artwork_id"] or ""):
            return False, None
        return True, (int(row["is_r18"]) if row["is_r18"] is not None else None)

    @app.route("/api/library/backups")
    def api_library_backups():
        """全库 .bak 备份清单 (按作品聚合, 供「备份管理」弹窗对比/恢复/删除)。

        每个条目都带可靠分级: owner_known=原文件在 pages 有归属, is_r18=0/1/None。
        前端对比只在「安全模式关闭」或「明确全年龄」时加载真实图片。"""
        img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"]))
        items = []
        if img_root.is_dir():
            for p in img_root.rglob("*"):
                if not p.is_file():
                    continue
                rel = str(p.relative_to(img_root)).replace("\\", "/")
                orig_rel, ver = _parse_bak_rel(rel)
                if not orig_rel:
                    continue
                orig_name = Path(orig_rel).name
                nat = pixiv_natural_key(orig_name)
                try:
                    sz = p.stat().st_size
                    mt = p.stat().st_mtime
                except OSError:
                    sz, mt = 0, 0
                items.append({
                    "artwork_id": nat[0] if nat else None,
                    "page_num": nat[1] if nat else None,
                    "rel": rel,
                    "orig_rel": orig_rel,          # 去掉 .bak[-版本] 后的原文件相对路径
                    "orig_name": orig_name,
                    "version": ver or None,        # 空 = 旧 .bak; 非空 = 切换前留下的版本
                    "kind": "version" if ver else "legacy",
                    "backup_exists": p.exists(),
                    "size": sz,
                    "mtime": mt,
                    "owner_known": False,
                    "is_r18": None,
                })
        # 可靠归属: 以 pages.local_path 指到的作品为准 (文件名的自然键只用于显示)
        if items:
            rels = [x["orig_rel"] for x in items]
            owner = {}
            try:
                with services.db() as db:
                    ph = ",".join("?" * len(rels))
                    for r in db.conn.execute(
                            f"SELECT p.local_path, p.artwork_id, a.is_r18 "
                            f"  FROM pages p LEFT JOIN artworks a "
                            f"    ON a.artwork_id = p.artwork_id "
                            f" WHERE p.local_path IN ({ph})", rels):
                        owner[str(r["local_path"]).replace("\\", "/")] = (
                            str(r["artwork_id"] or ""), r["is_r18"])
            except Exception:
                owner = {}
            for x in items:
                aid_db, r18 = owner.get(x["orig_rel"], ("", None))
                if aid_db:
                    x["artwork_id"] = aid_db
                    x["owner_known"] = True
                x["is_r18"] = int(r18) if r18 is not None else None
        items.sort(key=lambda x: (x["artwork_id"] or "", x["page_num"] or 0))
        return jsonify({"total": len(items), "items": items})

    @app.route("/api/library/backup-img")
    def api_library_backup_img():
        """读 .bak 文件二进制并以正确图片 mime 返回 (浏览器 <img> 才能渲染 .bak)。"""
        rel = request.args.get("rel", "")
        if not rel:
            return jsonify({"error": "missing rel"}), 400
        p = _local_bak_rel(rel)
        orig_rel, _ver = _parse_bak_rel(rel)
        if p is None or not orig_rel or not p.is_file():
            return jsonify({"error": "not found"}), 404
        # 安全模式兜底: 前端已按分级决定是否发请求, 这里再校验一次 ——
        # 只有「可靠归属 + 明确全年龄」才返回真实字节; R18 / 分级未知 / 归属不明 → 占位。
        if safemode_on():
            _known, _rating = _backup_rating(orig_rel)
            if not (_known and _rating == 0):
                return Response(_SAFE_MASK_SVG, mimetype="image/svg+xml")
        ext = Path(orig_rel).suffix.lower()
        mime = _BACKUP_MIME.get(ext, "application/octet-stream")
        try:
            return send_file(str(p), mimetype=mime,
                             max_age=0, conditional=False)
        except Exception:
            return jsonify({"error": "read failed"}), 500

    def _perform_old_version_restore(rel: str, stage_cb=None):
        """切换原图旧版本 (同步接口与进度任务共用), 返回 (payload, http_status)。

        旧 `.bak` / 切换前留下的 `.bak-<时间>` 都留在列表里, 因此可以再切回当前版。
        """
        def _stage(name):
            if stage_cb is None:
                return
            try:
                stage_cb(name)
            except Exception:
                pass

        p = _local_bak_rel(rel)
        orig_rel, _ver = _parse_bak_rel(rel)
        if p is None or not orig_rel or not p.is_file():
            return {"status": "error", "error": "备份不存在"}, 404
        img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"])).resolve()
        # 第 6 项返修 ④: 以图库登记的作品/页号找当前文件, 而不是只看文件名。
        nat = pixiv_natural_key(Path(orig_rel).name)
        if not nat:
            return {"status": "error", "stage": "核对登记",
                    "error": "旧版本文件名无法识别作品/页号，不能切换"}, 409
        with services.db() as db:
            rows = db.conn.execute(
                "SELECT local_path FROM pages WHERE artwork_id=? AND page_num=? "
                "AND trashed_at IS NULL",
                (nat[0], nat[1])).fetchall()
        registered = [str(r["local_path"] or "").replace("\\", "/")
                      for r in rows if str(r["local_path"] or "").strip()]
        if len(registered) != 1:
            return {"status": "error", "stage": "核对登记",
                    "error": f"作品 {nat[0]} 第 {nat[1]} 页没有唯一登记文件，"
                             f"不能切换旧版本"}, 409
        registered_rel = registered[0]
        cur_fmt = Path(registered_rel).suffix.lower()
        old_fmt = Path(orig_rel).suffix.lower()
        if cur_fmt != old_fmt:
            return {"status": "error", "stage": "核对登记",
                    "error": f"旧版本格式 {old_fmt or '未知'} 与当前登记 "
                             f"{cur_fmt or '未知'} 不一致；请用页级格式转换处理，"
                             f"不在这里生成同页普通文件"}, 409
        target = (img_root / registered_rel).resolve()
        if target != img_root and img_root not in target.parents:
            return {"status": "error", "error": "目标路径越界"}, 400
        snapshot_rel = None
        stage = "检查当前版本"
        tmp_snap = tmp_restore = None
        try:
            if target.is_file():
                _stage("保存当前版本")
                stage = "保存当前版本"
                ts = time.strftime("%Y%m%d-%H%M%S")
                snap = target.with_name(target.name + f".bak-{ts}")
                n = 2
                while snap.exists():
                    snap = target.with_name(target.name + f".bak-{ts}-{n}")
                    n += 1
                tmp_snap = snap.with_name(snap.name + f".tmp-{os.getpid()}")
                shutil.copy2(target, tmp_snap)
                if tmp_snap.stat().st_size != target.stat().st_size:
                    raise RuntimeError("当前版本快照大小校验失败")
                os.replace(tmp_snap, snap)
                snapshot_rel = str(snap.relative_to(img_root)).replace("\\", "/")
            _stage("切换所选旧图")
            stage = "切换所选旧版本"
            target.parent.mkdir(parents=True, exist_ok=True)
            tmp_restore = target.with_name(target.name + f".restore-{os.getpid()}.tmp")
            shutil.copy2(p, tmp_restore)
            if tmp_restore.stat().st_size != p.stat().st_size:
                raise RuntimeError("旧版本复制大小校验失败")
            os.replace(tmp_restore, target)
        except Exception as e:
            for tmp in (tmp_snap, tmp_restore):
                if tmp is not None:
                    try:
                        tmp.unlink(missing_ok=True)
                    except OSError:
                        pass
            return {"status": "error", "stage": stage,
                    "error": f"{stage}失败: {str(e).splitlines()[0]}",
                    "snapshot": snapshot_rel}, 500
        audit_log.record("update", "切换原图旧版本", registered_rel, 1)
        return {"status": "ok", "restored": registered_rel,
                "snapshot": snapshot_rel}, 200

    @app.route("/api/library/backup/restore", methods=["POST"])
    def api_library_backup_restore():
        """切换原图旧版本: 同步入口, 保留给旧调用方与回归测试。"""
        data = request.get_json(silent=True) or {}
        payload, code = _perform_old_version_restore(data.get("rel") or "")
        return jsonify(payload), code

    @app.route("/api/library/backup/delete", methods=["POST"])
    def api_library_backup_delete():
        """删除备份 (对比后决定放弃旧版)。"""
        data = request.get_json(silent=True) or {}
        rel = data.get("rel") or ""
        p = _local_bak_rel(rel)
        orig_rel, _ver = _parse_bak_rel(rel)
        if p is None or not orig_rel or not p.is_file():
            return jsonify({"status": "error", "error": "备份不存在"}), 404
        try:
            p.unlink()
            return jsonify({"status": "ok"})
        except Exception as e:
            return jsonify({"status": "error",
                            "error": f"删除失败: {str(e).splitlines()[0]}"}), 500

    return _perform_old_version_restore
