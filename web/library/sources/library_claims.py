"""Pixiv 整作品认领、扫描和批量认领任务。"""
from __future__ import annotations

import threading
import time
from pathlib import Path

from flask import jsonify, request

from utils import audit_log, paths
from web.library.library_services import LibraryServices


def register(
    app, services: LibraryServices, *, _pixiv_http_session, _labels, mark_dirty,
):
    def _apply_claim_moves(res: dict, img_root: Path) -> "tuple[int,int]":
        """执行认领/批量认领返回的物理移动: 同字节已存在 → 删源, 否则 rename。
        返回 (moved, dropped)。与 merge-pages 接口同一套物理规则。"""
        moved = dropped = 0
        for src_rel, dst_rel in res["rel_moves"]:
            try:
                s = Path(img_root) / src_rel
                d = Path(img_root) / dst_rel
                if s.is_file() and s != d:
                    d.parent.mkdir(parents=True, exist_ok=True)
                    if d.exists() and d.is_file() and d.stat().st_size == s.stat().st_size:
                        s.unlink(missing_ok=True)
                    else:
                        s.replace(d)
                    moved += 1
            except Exception:
                continue
        for rel in res.get("drop_files", []):
            try:
                (Path(img_root) / rel).unlink(missing_ok=True)
                dropped += 1
            except Exception:
                continue
        return moved, dropped

    # 🪄 批量认领散落页的后台进度 (与 _SRC_SEARCH 同款)
    _CLAIM_BATCH = {
        "running": False, "total": 0, "done": 0, "ok": 0, "failed": 0,
        "current": "", "results": None, "error": "",
        "started_at": None, "finished_at": None}

    @app.route("/api/library/claim-pixiv", methods=["POST"])
    def api_library_claim_pixiv():
        """✅ 认领转正: 把本地占位作品 (merged_xxx/ext_xxx) 变成真正的 pixiv 作品。

        body: {"artwork_id": 本地作品ID, "pixiv_id": "88007979"}
        当场拉 pixiv ajax 权威元数据 (标题/作者/页数/R18), 文件名 {pid}_pN 定页码,
        文件规范重命名、旧作品删除合并; 页 origin='web'。身份对不上/目标已被别的图占用
        一律拒绝, 绝不覆盖 (db.claim_pixiv_work 内硬闸)。"""
        data = request.get_json(silent=True) or {}
        old_id = str(data.get("artwork_id") or "").strip()
        pid = str(data.get("pixiv_id") or "").strip()
        if not old_id or not pid:
            return jsonify({"status": "error",
                            "message": "缺少 artwork_id 或 pixiv_id"}), 400
        if not pid.isdigit():
            return jsonify({"status": "error", "message": "pixiv_id 必须是纯数字"}), 400
        if old_id == pid:
            return jsonify({"status": "error",
                            "message": "该作品已经是正式 pixiv 作品"}), 400
        session = _pixiv_http_session()
        if session is None:
            return jsonify({"status": "error",
                            "message": "本地无可用的 pixiv 登录 cookies，"
                                       "请到「设置」页登录后再认领"}), 400
        from core.search_client import http_fetch_illust, ArtworkNotFoundError
        try:
            info = http_fetch_illust(session, pid)
        except PermissionError as e:
            return jsonify({"status": "error",
                            "message": f"pixiv 登录态已失效，请重新登录后再试（{e}）"}), 400
        except ArtworkNotFoundError:
            return jsonify({"status": "error",
                            "message": f"pixiv 上不存在作品 #{pid}（已删除或 ID 有误）"}), 404
        except Exception as e:
            return jsonify({"status": "error",
                            "message": f"拉取 pixiv 信息失败: {str(e).splitlines()[0]}"}), 502

        img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"]))
        old_label = _labels([old_id]).get(old_id) or old_id
        try:
            with services.db() as db:
                res = db.claim_pixiv_work(old_id, pid, info=info, img_root=img_root)
        except ValueError as e:
            return jsonify({"status": "error", "message": str(e)}), 400
        # DB 提交后执行文件重命名 + 同字节删重 (与合并接口同一套物理移动)
        moved, dropped = _apply_claim_moves(res, img_root)
        audit_log.record(
            "update", "认领转正",
            f"{old_label} 认领为 pixiv 作品 #{pid}《{res.get('title') or ''}》"
            f" · 作者 {res.get('author_name') or ''}：{len(res['pages'])} 页转正"
            + (f"，{moved} 个文件重命名" if moved else "")
            + (f"，{dropped} 个重复文件删除" if dropped else ""),
            len(res["pages"]), ids=[pid])
        return jsonify({"status": "ok", **res, "files_moved": moved,
                        "files_dropped": dropped})

    @app.route("/api/library/claim-scan", methods=["POST"])
    def api_library_claim_scan():
        """🪄 离线扫描「散落的 pixiv 页」: 所有非数字 ID 作品 (merged_/ext_/...) 里,
        文件名自带 {pid}_pN 的页本该属于哪个正式作品。不联网、不改库。
        返回 ready(全部页同一 pid, 可直接认领) / mixed(多 pid 混杂, 需先拆) / no_id。"""
        with services.db() as db:
            scan = db.scan_claimable_pixiv_works()
        return jsonify({"status": "ok", **scan})

    @app.route("/api/library/claim-batch/status", methods=["GET"])
    def api_library_claim_batch_status():
        return jsonify(_CLAIM_BATCH)

    @app.route("/api/library/claim-batch", methods=["POST"])
    def api_library_claim_batch():
        """🪄 批量认领转正: body {"items":[{"artwork_id": 占位ID, "pixiv_id": pid}, ...]}。
        后台线程串行: 同一 pid 的 ajax 权威信息只拉一次 → claim_pixiv_work 硬闸校验
        → 文件重命名/删重。单条失败(身份不符/异图占用/404)只记录, 不拖垮整批;
        cookies 失效(403)整批中止。进度走 /api/library/claim-batch/status 轮询。"""
        data = request.get_json(silent=True) or {}
        items = data.get("items") or []
        clean, seen = [], set()
        for it in items:
            aid = str((it or {}).get("artwork_id") or "").strip()
            pid = str((it or {}).get("pixiv_id") or "").strip()
            if not aid or not pid.isdigit() or aid == pid:
                continue
            k = (aid, pid)
            if k not in seen:
                seen.add(k)
                clean.append({"artwork_id": aid, "pixiv_id": pid})
        if not clean:
            return jsonify({"status": "error",
                            "message": "没有可认领的条目（需指定非数字作品 ID + 纯数字 pixiv ID）"}), 400
        if _CLAIM_BATCH["running"]:
            return jsonify({"status": "error",
                            "message": "已有批量认领任务进行中，请等待完成"}), 409

        session = _pixiv_http_session()
        if session is None:
            return jsonify({"status": "error",
                            "message": "本地无可用的 pixiv 登录 cookies，请到「设置」页登录"}), 400
        img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"]))
        _CLAIM_BATCH.update(running=True, total=len(clean), done=0, ok=0, failed=0,
                            current="", results=[], error="",
                            started_at=time.time(), finished_at=None)

        def _task():
            from core.search_client import http_fetch_illust, ArtworkNotFoundError
            info_cache: "dict[str, object]" = {}

            def _info(pid: str):
                if pid not in info_cache:
                    info_cache[pid] = http_fetch_illust(session, pid)
                return info_cache[pid]

            labels = _labels([it["artwork_id"] for it in clean])
            try:
                for i, it in enumerate(clean, 1):
                    aid, pid = it["artwork_id"], it["pixiv_id"]
                    _CLAIM_BATCH["current"] = f"{aid} → #{pid}"
                    row = {"artwork_id": aid, "pixiv_id": pid, "ok": False,
                           "title": "", "pages": 0, "files_moved": 0, "error": ""}
                    try:
                        info = _info(pid)
                    except PermissionError as e:
                        row["error"] = f"登录态失效（{str(e).splitlines()[0]}），整批中止"
                        _CLAIM_BATCH["results"].append(row)
                        _CLAIM_BATCH.update(
                            done=i, failed=_CLAIM_BATCH["failed"] + 1,
                            error=row["error"], running=False, finished_at=time.time())
                        return
                    except ArtworkNotFoundError:
                        row["error"] = "pixiv 上不存在该作品（已删除或 ID 有误）"
                    except Exception as e:
                        row["error"] = f"拉取信息失败: {str(e).splitlines()[0]}"
                    else:
                        try:
                            with services.db() as db:
                                res = db.claim_pixiv_work(aid, pid, info=info,
                                                          img_root=img_root)
                            moved, dropped = _apply_claim_moves(res, img_root)
                            row.update(ok=True, title=res.get("title") or "",
                                       pages=len(res["pages"]), files_moved=moved)
                            audit_log.record(
                                "update", "批量认领转正",
                                f"{labels.get(aid) or aid} 认领为 pixiv 作品 #{pid}"
                                f"《{row['title']}》：{row['pages']} 页"
                                + (f"，{moved} 个文件重命名" if moved else ""),
                                row["pages"], ids=[pid])
                        except ValueError as e:
                            row["error"] = str(e)
                        except Exception as e:
                            row["error"] = f"系统错误: {str(e).splitlines()[0]}"
                    _CLAIM_BATCH["results"].append(row)
                    _CLAIM_BATCH.update(done=i,
                                       ok=_CLAIM_BATCH["ok"] + (1 if row["ok"] else 0),
                                       failed=_CLAIM_BATCH["failed"]
                                       + (0 if row["ok"] else 1))
                _CLAIM_BATCH.update(running=False, finished_at=time.time())
            except Exception as e:
                _CLAIM_BATCH.update(running=False, error=f"批量任务异常: {e}",
                                    finished_at=time.time())
            finally:
                # 非 HTTP 触发的写入 → 显式登记 (转正会改作品/页/来源分类);
                # 一个都没转正成功就不登记
                if _CLAIM_BATCH.get("ok"):
                    mark_dirty("artworks", "pages", "sources", "authors", "facets", "stats")

        threading.Thread(target=_task, daemon=True, name="claim-batch").start()
        return jsonify({"status": "started", "total": len(clean)})
