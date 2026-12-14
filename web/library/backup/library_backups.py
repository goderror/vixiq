"""备份与恢复主流程的路由注册（备份任务、归档校验、备份浏览）。"""

from __future__ import annotations

import hashlib
import os
import uuid
from pathlib import Path

from flask import jsonify, request

from db.store import BackupRestoreError, PSt
from utils import audit_log

from web.library.backup.library_backup_jobs import _BackupJobError, build_jobs
from web.library.library_services import LibraryServices


def register(app, services: LibraryServices, *, restore_old_version, mark_dirty, get_copy_hook):
    jobs = build_jobs(mark_dirty=mark_dirty)
    def _db_backup_path(name: str) -> "Path | None":
        """把备份文件名解析成 backup 目录内的 zip; 拒绝子目录/路径穿越/其他文件。"""
        raw = str(name or "").strip()
        if not raw or "/" in raw or "\\" in raw:
            return None
        with services.db() as db:
            bdir = Path(db.backup_dir).resolve()
        p = (bdir / raw).resolve()
        if p.parent != bdir or not p.is_file() or p.suffix.lower() != ".zip":
            return None
        if not (p.name.startswith("pixiv_backup_") or p.name.startswith("pre_restore_")):
            return None
        return p
    def _backup_diff_payload(diff):
        return {
            "backup_only_authors": diff.backup_only_authors,
            "backup_only_artworks": diff.backup_only_artworks,
            "current_only_authors": diff.current_only_authors,
            "current_only_artworks": diff.current_only_artworks,
            "pages_added_in_backup": diff.pages_added_in_backup,
            "pages_removed_by_restore": diff.pages_removed_by_restore,
            "pages_changed": diff.pages_changed,
            "artworks_changed": diff.artworks_changed,
            "authors_changed": diff.authors_changed,
            "tags_added_in_backup": diff.tags_added_in_backup,
            "tags_removed_by_restore": diff.tags_removed_by_restore,
            "other_tables": diff.other_tables,
        }

    def _backup_compare_payload(db, p, stage_cb=None):
        preview = db.preview_backup(p, stage_cb=stage_cb)
        info, diff = preview["info"], preview["diff"]
        current = {
            "artworks": db.conn.execute(
                "SELECT COUNT(*) FROM artworks").fetchone()[0],
            "pages_done": db.conn.execute(
                "SELECT COUNT(*) FROM pages WHERE status=?",
                (PSt.DONE,)).fetchone()[0],
            "authors": db.conn.execute(
                "SELECT COUNT(*) FROM authors").fetchone()[0],
        }
        return {"status": "ok", "name": p.name,
                "manifest": info["manifest"], "counts": info["counts"],
                "manifest_matches": info.get("manifest_matches"),
                "current_counts": current,
                "diff": _backup_diff_payload(diff),
                "will_overwrite_current": diff.will_overwrite_current(),
                "will_lose_current": diff.will_lose_current(),
                "preview_token": preview["token"]}

    def _backup_restore_payload(db, p, confirm, token, stage_cb=None):
        res = db.restore_from_zip(
            p, confirm_accept_loss=bool(confirm),
            preview_token=token, stage_cb=stage_cb)
        return {"status": "ok", "snapshot": res["snapshot"],
                "counts": res["counts"], "manifest": res["manifest"],
                "diff": _backup_diff_payload(res["diff"])}

    def _sha256_file(path: Path) -> str:
        h = hashlib.sha256()
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(1024 * 1024), b""):
                h.update(chunk)
        return h.hexdigest()

    def _copy_backup_to_dir(src: Path, dest: Path, progress_cb=None) -> Path:
        """另存备份: 分块复制并报字节数, 完整写完后校验, 再原子且**不覆盖**发布。

        目标名在复制完成后可能被别的操作抢占; 发布时用硬链接/rename 的
        "目标已存在即失败"语义逐次换后缀, 不覆盖任何新出现的同名文件。
        """
        def _candidate(seq: int) -> Path:
            return dest / (src.name if seq <= 1
                           else f"{src.stem} ({seq}){src.suffix}")

        seq = 1
        target = _candidate(seq)
        while target.exists():
            seq += 1
            target = _candidate(seq)
        tmp = target.with_name(target.name + f".copy-{uuid.uuid4().hex}.tmp")
        total = src.stat().st_size
        done = 0
        if progress_cb:
            progress_cb("正在复制备份", done, total)
        try:
            with open(src, "rb") as fin, open(tmp, "wb") as fout:
                while True:
                    chunk = fin.read(1024 * 1024)
                    if not chunk:
                        break
                    fout.write(chunk)
                    done += len(chunk)
                    if progress_cb:
                        progress_cb("正在复制备份", done, total)
            if done != total:
                raise RuntimeError("复制后大小校验失败")
            if progress_cb:
                progress_cb("正在校验副本", total, total)
            if _sha256_file(tmp) != _sha256_file(src):
                raise RuntimeError("复制后内容校验失败")
            if get_copy_hook() is not None:
                try:
                    get_copy_hook()(src, target, dest)
                except Exception:
                    pass
            published = None
            for _ in range(100):
                try:
                    os.link(tmp, target)      # 原子创建; 目标已存在会失败
                except FileExistsError:
                    pass
                except OSError:
                    # 文件系统不支持硬链接 (如 exFAT); Windows 的 rename 本身不覆盖
                    if target.exists():
                        pass
                    else:
                        try:
                            os.rename(tmp, target)
                        except (FileExistsError, PermissionError):
                            pass
                        else:
                            published = target
                            break
                else:
                    try:
                        os.unlink(tmp)
                    except OSError:
                        pass
                    published = target
                    break
                seq += 1
                target = _candidate(seq)
            if published is None:
                raise RuntimeError("目标同名文件持续出现，无法发布")
            return published
        except Exception:
            tmp.unlink(missing_ok=True)
            raise

    @app.route("/api/library/db-backup/job", methods=["POST"])
    def api_library_db_backup_job_start():
        """启动备份中心的耗时任务; 返回 job_id, 由 /job/<id> 轮询。"""
        data = request.get_json(silent=True) or {}
        action = str(data.get("action") or "")
        if action == "backup":
            def _work(jid):
                with services.db() as db:
                    path = db.backup_to_zip(stage_cb=jobs.stage_cb(jid))
                    info = db.inspect_backup_zip(path)
                    return {"status": "ok", "path": str(path),
                            "name": path.name, "size": path.stat().st_size,
                            "counts": info["counts"],
                            "manifest": info["manifest"],
                            "manifest_matches": info.get("manifest_matches")}
            jid = jobs.start(
                "backup", ["生成数据库副本", "压缩备份", "校验并保存"], _work)
            return jsonify({"status": "ok", "job_id": jid})
        if action in ("compare", "restore"):
            p = _db_backup_path(data.get("name"))
            if p is None:
                return jsonify({"status": "error", "stage": "校验备份",
                                "error": "备份不存在"}), 404
            if action == "compare":
                def _work(jid):
                    with services.db() as db:
                        return _backup_compare_payload(
                            db, p, stage_cb=jobs.stage_cb(jid))
                jid = jobs.start("compare", ["校验备份", "核对差异"], _work)
                return jsonify({"status": "ok", "job_id": jid})
            token = str(data.get("preview_token") or "")
            if not token:
                return jsonify({"status": "error", "stage": "确认预览",
                                "error": "请先对比预览，确认后再恢复"}), 400

            def _work(jid):
                with services.db() as db:
                    return _backup_restore_payload(
                        db, p, data.get("confirm_accept_loss"), token,
                        stage_cb=jobs.stage_cb(jid))
            jid = jobs.start(
                "restore",
                ["校验备份", "等待图库写入结束", "保存恢复前快照", "恢复并检查"],
                _work)
            return jsonify({"status": "ok", "job_id": jid})
        if action == "save-as":
            p = _db_backup_path(data.get("name"))
            if p is None:
                return jsonify({"status": "error", "error": "备份不存在"}), 404
            raw = str(data.get("dest_dir") or "").strip()
            if not raw:
                return jsonify({"status": "error", "error": "目标文件夹不能为空"}), 400
            dest = Path(raw).expanduser()
            if not dest.is_absolute():
                return jsonify({"status": "error", "error": "请填绝对路径"}), 400
            if not dest.is_dir():
                return jsonify({"status": "error", "error": "目标文件夹不存在"}), 400

            def _work(jid):
                def _progress(stage, done, total):
                    jobs.update(jid, stage=stage, done=done, total=total)
                target = _copy_backup_to_dir(p, dest, _progress)
                audit_log.record("create", "数据库备份另存", str(target), 1)
                return {"status": "ok", "path": str(target),
                        "name": target.name, "total_bytes": p.stat().st_size}
            jid = jobs.start(
                "save-as", ["正在复制备份", "正在校验副本"], _work)
            return jsonify({"status": "ok", "job_id": jid})
        if action == "restore-image":
            rel = str(data.get("rel") or "")

            def _work(jid):
                payload, code = restore_old_version(
                    rel, stage_cb=jobs.stage_cb(jid))
                if code != 200:
                    raise _BackupJobError(payload.get("stage"),
                                          payload.get("error") or "切换失败",
                                          payload.get("snapshot"))
                return payload
            jid = jobs.start(
                "restore-image", ["保存当前版本", "切换所选旧图"], _work)
            return jsonify({"status": "ok", "job_id": jid})
        return jsonify({"status": "error", "error": "未知任务类型"}), 400

    @app.route("/api/library/db-backup/job/<jid>")
    def api_library_db_backup_job_status(jid):
        job = jobs.get(str(jid or ""))
        if job is None:
            return jsonify({"status": "error",
                            "error": "任务不存在或已过期"}), 404
        return jsonify({"status": "ok", "job": job})

    @app.route("/api/library/db-backups")
    def api_library_db_backups():
        """数据库备份清单: 时间/大小/保存位置/覆盖范围, 预检 zip/清单/SQLite。"""
        with services.db() as db:
            bdir = Path(db.backup_dir)
        items = []
        try:
            files = list(bdir.glob("pixiv_backup_*.zip")) + list(bdir.glob("pre_restore_*.zip"))
            seen = set()
            for p in sorted(files, key=lambda x: x.stat().st_mtime, reverse=True):
                if p.name in seen:
                    continue
                seen.add(p.name)
                st = p.stat()
                valid = True
                error = ""
                info = None
                try:
                    with services.db() as db:
                        info = db.inspect_backup_zip(p)
                except Exception as e:
                    valid = False
                    error = str(e).splitlines()[0]
                kind = "pre_restore" if ("pre-restore" in p.name
                                        or p.name.startswith("pre_restore")) else "manual"
                items.append({
                    "name": p.name, "size": st.st_size,
                    "mtime": int(st.st_mtime), "kind": kind,
                    "valid": valid, "error": error,
                    "manifest": (info or {}).get("manifest"),
                    "counts": (info or {}).get("counts"),
                    "manifest_matches": (info or {}).get("manifest_matches"),
                    "dir": str(bdir),
                })
        except Exception:
            pass
        return jsonify({"status": "ok", "dir": str(bdir), "items": items})

    @app.route("/api/library/db-backup/compare", methods=["POST"])
    def api_library_db_backup_compare():
        """恢复前预检: 验证 zip/清单/SQLite, 展示当前库与备份的**同 ID**差异,
        并返回绑定当前库状态与备份文件的预览令牌。"""
        data = request.get_json(silent=True) or {}
        p = _db_backup_path(data.get("name"))
        if p is None:
            return jsonify({"status": "error", "stage": "校验备份",
                            "error": "备份不存在"}), 404
        try:
            with services.db() as db:
                payload = _backup_compare_payload(db, p)
        except Exception as e:
            return jsonify({"status": "error", "stage": "校验备份",
                            "error": str(e).splitlines()[0]}), 400
        return jsonify(payload)

    @app.route("/api/library/db-backup/restore", methods=["POST"])
    def api_library_db_backup_restore():
        """确认后恢复数据库: 预览令牌必须仍然有效, 先存唯一快照, 再互斥恢复。"""
        data = request.get_json(silent=True) or {}
        p = _db_backup_path(data.get("name"))
        if p is None:
            return jsonify({"status": "error", "stage": "校验备份",
                            "error": "备份不存在"}), 404
        token = str(data.get("preview_token") or "")
        if not token:
            return jsonify({"status": "error", "stage": "确认预览",
                            "error": "请先对比预览，确认后再恢复"}), 400
        try:
            with services.db() as db:
                payload = _backup_restore_payload(
                    db, p, data.get("confirm_accept_loss"), token)
        except BackupRestoreError as e:
            return jsonify({"status": "error", "stage": e.stage,
                            "error": str(e), "snapshot": e.snapshot,
                            "rolled_back": e.rolled_back,
                            "rollback_error": e.rollback_error}), 409
        except Exception as e:
            return jsonify({"status": "error", "stage": "恢复",
                            "error": str(e).splitlines()[0]}), 500
        audit_log.record("update", "从数据库备份恢复", p.name, 1)
        return jsonify(payload)

    @app.route("/api/library/db-backup/save-as", methods=["POST"])
    def api_library_db_backup_save_as():
        """把备份另存到用户指定文件夹 (支持其他磁盘); 不覆盖同名文件。"""
        data = request.get_json(silent=True) or {}
        p = _db_backup_path(data.get("name"))
        if p is None:
            return jsonify({"status": "error", "error": "备份不存在"}), 404
        raw = str(data.get("dest_dir") or "").strip()
        if not raw:
            return jsonify({"status": "error", "error": "目标文件夹不能为空"}), 400
        dest = Path(raw).expanduser()
        if not dest.is_absolute():
            return jsonify({"status": "error", "error": "请填绝对路径"}), 400
        if not dest.is_dir():
            return jsonify({"status": "error", "error": "目标文件夹不存在"}), 400
        try:
            target = _copy_backup_to_dir(p, dest)
        except Exception as e:
            return jsonify({"status": "error",
                            "error": f"另存失败: {str(e).splitlines()[0]}"}), 500
        audit_log.record("create", "数据库备份另存", str(target), 1)
        return jsonify({"status": "ok", "path": str(target), "name": target.name})

    @app.route("/api/library/db-backup/delete", methods=["POST"])
    def api_library_db_backup_delete():
        """删除一个数据库备份 zip (只删 backup 目录下的 pixiv_backup_*.zip, 防路径穿越)。"""
        data = request.get_json(silent=True) or {}
        name = str(data.get("name") or "").strip()
        p = _db_backup_path(name)
        if p is None:
            return jsonify({"status": "error", "error": "备份不存在"}), 404
        try:
            p.unlink()
        except Exception as e:
            return jsonify({"status": "error",
                            "error": f"删除失败: {str(e).splitlines()[0]}"}), 500
        audit_log.record("delete", "删除数据库备份", name, 1)
        return jsonify({"status": "ok"})


def register_manual(app, services: LibraryServices):
    @app.route("/api/library/backup", methods=["POST"])
    def api_library_backup():
        with services.db() as db:
            p = db.backup_to_zip()
        return jsonify({"status": "ok", "path": str(p)})
