"""清理缺失作品、删除与回收站管理。"""
from __future__ import annotations

import threading
from urllib.parse import quote
from pathlib import Path

from flask import jsonify, request

from utils import audit_log, paths
from core.wallpaper_trace import combine_ratings, md5_cached, md5_rating_map
from web.library.library_services import LibraryServices
from web.library.trash import library_trash_restore
from web.library.trash import library_missing


def register_missing(app, services: LibraryServices, *, mark_dirty):
    @app.route("/api/library/missing-items")
    def api_library_missing_items():
        """缺失清理预览: 列出当前缺失作品与残留文件, 供勾选后再决定怎么处理。

        2026-11-21 第 4 项: 清理缺失必须先预览、勾选具体作品;
        只返回本次对账仍判定为缺失的记录, 扫描不完整时如实标注。"""
        rep = services.cached_reconcile(force=False, write=False)
        if not getattr(rep, "root_available", True):
            return jsonify({
                "status": "error",
                "error": "图库不可用：磁盘未连接或图库目录无法访问",
                "root_available": False,
            }), 503
        ids_arg = [x.strip() for x in (request.args.get("ids", "") or "").split(",")
                   if x.strip()]
        missing = [str(x) for x in (rep.missing_ids or [])]
        missing_set = set(missing)
        ids = [x for x in ids_arg if x in missing_set] if ids_arg else missing
        img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"]))
        items: "list[dict]" = []
        with services.db() as db:
            rels = db.get_local_paths_by_artwork(ids)
            for aid in ids:
                meta = db.get_artwork_metadata(aid) or {}
                author = db.get_author(str(meta.get("author_id") or "")) \
                    if meta.get("author_id") else None
                paths_out = []
                for rel in rels.get(aid, []):
                    try:
                        exists = (img_root / rel).is_file()
                    except OSError:
                        exists = False
                    paths_out.append({"rel": rel, "exists": exists})
                items.append({
                    "artwork_id": aid,
                    "title": meta.get("title") or "",
                    "author_id": str(meta.get("author_id") or ""),
                    "author_name": (author or {}).get("name") or "",
                    "source": meta.get("source") or "",
                    "paths": paths_out,
                    "existing_files": sum(1 for p in paths_out if p["exists"]),
                })
        return jsonify({
            "status": "ok",
            "items": items,
            "total": len(items),
            "root_available": True,
            "scan_incomplete": bool(getattr(rep, "scan_incomplete", False)),
            "unreadable_dirs": getattr(rep, "unreadable_dirs", []) or [],
        })

    @app.route("/api/library/clean-missing/task", methods=["POST"])
    def api_library_clean_missing_task_start():
        """启动一批缺失作品清理 (body: {ids, recycle_files})。

        同一批仍在运行时重复提交接回同一任务; 异批在旧任务执行期间返回忙和当前
        任务快照, 不产生任何副作用; 旧任务结算后才允许新一批。预览只读, 真正的
        复核/删记录/回收都在后台线程完成, 结果凭任务 id 读取。
        """
        data = request.get_json(silent=True) or {}
        ids = list(dict.fromkeys(
            str(x) for x in (data.get("ids") or []) if str(x).strip()))
        if not ids:
            return jsonify({"status": "error",
                            "message": "未选择要清理的作品"}), 400
        recycle_files = bool(data.get("recycle_files"))
        result = library_missing.start(
            services, ids, recycle_files, mark_dirty=mark_dirty)
        return jsonify(result), {"busy": 409, "error": 500}.get(
            result["status"], 200)

    @app.route("/api/library/clean-missing/task", methods=["GET"])
    def api_library_clean_missing_task_status():
        """读取当前清理任务; 不带 id 或 id 过期一律不返回结果。"""
        tid = str(request.args.get("id") or "").strip()
        task = library_missing.snapshot(tid)
        if task is None:
            return jsonify({"status": "idle", "task": None}), 404
        return jsonify({"status": "ok", "task": task})

    @app.route("/api/library/clean-missing", methods=["POST"])
    def api_library_clean_missing():
        """清理勾选的「文件缺失」记录 (body: {ids, recycle_files})。

        - ids 必填: 只清理用户预览后勾选的作品, 不再默认清理全库;
        - 执行前强制重新对账, 只处理仍然缺失的记录 (预览后文件恢复的不动);
        - recycle_files=False 只删数据库索引; True 才把残留文件送 Windows 回收站
          (绝不直接 unlink, 保持可还原)。
        """
        if not library_missing._MISS_EXEC_LOCK.acquire(blocking=False):
            snapshot = library_missing.snapshot()
            return jsonify({
                "status": "busy",
                "error": "已有清理任务在执行，请稍后再试",
                "task": snapshot,
            }), 409
        try:
            data = request.get_json(silent=True) or {}
            ids = [str(x) for x in (data.get("ids") or []) if str(x).strip()]
            if not ids:
                return jsonify({"status": "error", "error": "未选择要清理的作品"}), 400
            recycle_files = bool(data.get("recycle_files"))
            rep = services.cached_reconcile(force=True)
            if not getattr(rep, "root_available", True):
                return jsonify({
                    "status": "error",
                    "error": "图库不可用：磁盘未连接或图库目录无法访问",
                    "root_available": False,
                }), 503
            verified = set(str(x) for x in (rep.missing_ids or []))
            skipped = [x for x in ids if x not in verified]
            ids = [x for x in ids if x in verified]
            if not ids:
                return jsonify({"status": "ok", "cleaned": 0, "files_recycled": 0,
                                "recycle_failed": [], "skipped": skipped,
                                "scan_incomplete": bool(getattr(rep, "scan_incomplete", False))})
            img_root = paths.user_data(services.config()["paths"]["img_subdir"])
            label_txt = services.labels_inline(ids)   # 必须在删库前取: 删完就查不到标题/作者了
            with services.db() as db:
                rel_paths = db.get_artwork_local_paths(ids)
                cleaned = db.delete_artworks(ids)
            files_recycled, recycle_failed = 0, []
            if recycle_files:
                existing = []
                for rel in rel_paths:
                    try:
                        f = Path(img_root) / rel
                        if f.is_file():
                            existing.append(str(f))
                    except OSError:
                        continue
                if existing:
                    files_recycled, recycle_failed = services.recycle_files(existing)
            if cleaned:
                audit_log.record("delete", "清理缺失记录",
                                 f"清理 {cleaned} 个「磁盘文件已丢失」的作品记录：{label_txt}"
                                 + (f"（残留文件回收 {files_recycled} 个）" if files_recycled else ""),
                                 cleaned, ids=ids)
            return jsonify({"status": "ok", "cleaned": cleaned,
                            "files_recycled": files_recycled,
                            "recycle_failed": recycle_failed,
                            "skipped": skipped,
                            "scan_incomplete": bool(getattr(rep, "scan_incomplete", False))})
        finally:
            library_missing._MISS_EXEC_LOCK.release()


def register_trash(
    app, services: LibraryServices, *,
    _apply_rel_moves, _trash_abs, _trash_root, reporter, mark_dirty,
):
    @app.route("/api/library/deleted-flag", methods=["POST"])
    def api_library_deleted_flag():
        """手动纠正「作品页已失效」这个客观标记 (自动标记来自联网补全时的 404)。

        body: {"artwork_id": "...", "deleted": true|false}
        只对 pixiv 数字作品 ID 有效 —— 非 pixiv 作品(ext_/merged_)没有 pixiv 作品页。
        """
        data = request.get_json(silent=True) or {}
        aid = str(data.get("artwork_id") or "").strip()
        if not aid:
            return jsonify({"status": "error", "message": "缺少 artwork_id"}), 400
        deleted = bool(data.get("deleted"))
        if not aid.isdigit():
            return jsonify({"status": "error",
                            "message": "只有 pixiv 数字作品 ID 才有「作品页是否失效」的概念"}), 400
        with services.db() as db:
            n = db.mark_artwork_deleted(aid, deleted)
            exists = bool(db.get_artwork_metadata(aid))
        if not exists:
            return jsonify({"status": "error", "message": f"作品 {aid} 不存在"}), 404
        audit_log.record("update", "标记作品已失效" if deleted else "撤销作品已失效",
                         f"{services.labels_inline([aid])}："
                         + ("作品页已确认不存在（不再参与联网补全）" if deleted
                            else "撤销失效标记，恢复参与联网补全"),
                         1, ids=[aid])
        return jsonify({"status": "ok", "deleted": deleted, "changed": int(n or 0)})

    @app.route("/api/library/delete", methods=["POST"])
    def api_library_delete():
        """批量删除作品 → **移入应用内回收站**(软删除), 一条 DB 记录都不删。

        body: {"ids": ["123", "456", ...]}

        语义变更 (双层保护): 旧实现是 `DELETE FROM` + 文件 unlink,
        误删一个作品就再也找不回 —— 太危险。现在这里只做两件可逆的事:
          ① DB 打 trashed_at 标记 → 图库立即不再显示它;
          ② 图片文件从 img/ 搬进 data_root/trash/ (还在本机, 用户随时能拿回)。
        真正的"卸载记录"只发生在回收站的「彻底删除」, 且那时文件也只送 **Windows
        电脑回收站** + 写操作日志留痕 —— 全程有退路。"""
        data = request.get_json(silent=True) or {}
        ids = [str(x) for x in (data.get("ids") or []) if str(x)]
        if not ids:
            return jsonify({"status": "ok", "deleted": 0, "files_removed": 0})
        label_txt = services.labels_inline(ids)   # 必须在软删前取: 记录还在但列表已不显示它
        with services.db() as db:
            res = db.soft_delete_artworks(ids)
        # DB 标记完成后再搬文件 (DB 是真源: 搬失败也只报告, 不回滚标记, 让用户能重试)
        img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"]))
        moved, bad = _apply_rel_moves(res["rel_moves"], img_root, _trash_root())
        if res["count"]:
            audit_log.record("update", "移入回收站",
                             f"把 {res['count']} 个作品移入回收站（可恢复）：{label_txt}"
                             + (f"；图片已搬入回收站 {moved} 张" if moved else "")
                             + (f"；{len(bad)} 张搬运失败" if bad else ""),
                             res["count"], ids=ids)
        return jsonify({"status": "ok", "deleted": res["count"], "trashed": True,
                        "files_removed": moved, "move_errors": bad[:5]})

    @app.route("/api/library/delete-pages", methods=["POST"])
    def api_library_delete_pages():
        """图片视图: 把选中的单张图片**移入应用内回收站**(软删除)。

        body: {"items": [{"artwork_id": "123", "page_num": 0}, ...],
               "cascade_choice": "keep" | "trash"   (可选)}

        级联语义: 单图软删**不会**把整个作品也拖进回收站 ——
        删一张图就只是少一张图。但若这会导致某作品变成 0 个有效页, 先**不改任何东西**、
        返回 need_choice 让用户选:
          · "keep"  → 作品保留在图库(显示 0 页), 只删图;
          · "trash" → 作品也一并进回收站(trashed_reason='cascade')。
        画线原因: 这两种结果用户意图差别很大, 不该替他猜。"""
        data = request.get_json(silent=True) or {}
        items = data.get("items") or []
        if not isinstance(items, list) or not items:
            return jsonify({"status": "ok", "pages_deleted": 0,
                            "artworks_deleted": 0, "files_removed": 0})
        choice = str(data.get("cascade_choice") or "").strip()
        page_aids = list(dict.fromkeys(
            str(it.get("artwork_id")) for it in items
            if isinstance(it, dict) and it.get("artwork_id")))
        label_txt = services.labels_inline(page_aids)
        img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"]))
        with services.db() as db:
            # ① 预检: 会不会把某些作品删空? 会且用户还没选 → 先不做任何修改
            would_empty = db.pages_would_empty(items)
            if would_empty and choice not in ("keep", "trash"):
                # 契约 (前端按此消费, 别混):
                #   would_empty        = 作品ID **数组** ["125504541"]
                #   would_empty_labels = 人读**字符串** "《标题》 · 作者 X · 来源 pixiv"
                # 2026-09-18 事故: 前端把 labels 当数组去 .join → TypeError 被吞成
                # 「移入回收站失败…」toast, 用户看到"点了没反应"。改字段时两边一起改。
                return jsonify({"status": "need_choice", "would_empty": would_empty,
                                "would_empty_labels": services.labels_inline(would_empty)})
            res = db.soft_delete_pages(items)
            # ② 用户选「一并进回收站」→ 把这些已空的整作品也标记进回收站
            # (搬移统一在 with 外一次做完, 避免同一批文件被搬两遍)
            cascaded = []
            if choice == "trash" and would_empty:
                cres = db.soft_delete_artworks(would_empty, reason="cascade")
                res["rel_moves"] += cres["rel_moves"]
                cascaded = would_empty
        moved, bad = _apply_rel_moves(res["rel_moves"], img_root, _trash_root())
        if res["count"] or cascaded:
            audit_log.record("update", "移入回收站",
                             f"把 {res['count']} 张图片移入回收站（可恢复）：{label_txt}"
                             + (f"；其中 {len(cascaded)} 个作品被删空, 已一并移入回收站"
                                if cascaded else "")
                             + (f"；{len(bad)} 张搬运失败" if bad else ""),
                             res["count"], ids=page_aids)
        return jsonify({
            "status": "ok",
            "pages_deleted": res["count"],
            "artworks_trashed": len(cascaded),
            "would_empty": res["would_empty"],
            "files_removed": moved,
            "trashed": True,
        })

    # ---------------- 🗑 应用内回收站 API (列表/恢复/彻底删除) ----------------
    @app.route("/api/library/trash/count")
    def api_library_trash_count():
        """回收站数量 (导航角标): 作品 N 个 / 单图 M 张。轻量, 不返回明细。"""
        with services.db() as db:
            wall_count = db.conn.execute('SELECT COUNT(*) FROM wallpaper_trash').fetchone()[0]
            wall_lib_count = db.conn.execute(
                'SELECT COUNT(*) FROM wallpaper_library_entries '
                'WHERE removed_at IS NOT NULL').fetchone()[0]
            return jsonify({"status": "ok", **db.count_trashed(),
                            "wallpapers": wall_count, "wall_library": wall_lib_count})

    @app.route("/api/library/trash/list")
    def api_library_trash_list():
        """回收站清单。kind=artwork(默认, 整作品) / page(单张图片)。"""
        kind = str(request.args.get("kind") or "artwork").strip()
        if kind not in ("artwork", "page"):
            kind = "artwork"
        with services.db() as db:
            res = db.list_trashed(kind)
        # 缩略图: 文件已搬进回收站 → 走 /api/local-img?root=trash 直读 (R18 仍由前端屏蔽)
        items = res.get("items", [])
        md5_by_item = {}
        for it in items:
            rel = it.get("cover_trash") or it.get("trash_rel_path")
            try:
                fp = _trash_abs(rel) if rel else None
                md5_by_item[id(it)] = md5_cached(fp) if fp and fp.is_file() else ""
            except Exception:
                md5_by_item[id(it)] = ""
        try:
            with services.db() as db:
                md5_map = md5_rating_map(db.conn, md5_by_item.values())
        except Exception:
            md5_map = {}
        for it in items:
            rel = it.get("cover_trash") or it.get("trash_rel_path")
            it["thumb"] = (f"/api/local-img?root=trash&p={quote(rel)}&thumb=1"
                           if rel else None)
            # 回收站同样按「文件字节命中的所有页 + 原作品分级」合成, 冲突保持未知。
            ratings = list(md5_map.get(md5_by_item.get(id(it)) or "", []))
            rating = it.get("is_r18")
            ratings.append(None if rating is None else int(rating))
            it["is_r18"] = combine_ratings(ratings)
        return jsonify({"status": "ok", **res})

    @app.route("/api/library/trash/preview", methods=["POST"])
    def api_library_trash_preview():
        """恢复**之前**的冲突预检 (只读): 哪些能恢复、哪些因冲突只能跳过。

        body: {"ids": [...]} 或 {"items": [{"artwork_id","page_num"}, ...]}
        冲突判据见 store._page_conflicts: 页号被占 / 原路径被不同内容占用。
        """
        data = request.get_json(silent=True) or {}
        ids = [str(x) for x in (data.get("ids") or []) if str(x)]
        items = data.get("items") or []
        img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"]))
        with services.db() as db:
            res = db.preview_restore(ids, items, img_root=img_root,
                                     trash_root=_trash_root())
        return jsonify({"status": "ok", **res})

    @app.route("/api/library/trash/restore", methods=["POST"])
    def api_library_trash_restore():
        """从回收站恢复: 无冲突的搬回原位, 冲突项**跳过**并回报原因(绝不覆盖)。

        body: {"ids": [...]} 或 {"items": [{"artwork_id","page_num"}, ...]}
        """
        data = request.get_json(silent=True) or {}
        ids = [str(x) for x in (data.get("ids") or []) if str(x)]
        items = data.get("items") or []
        if not ids and not items:
            return jsonify({"status": "ok", "restored": 0, "skipped": []})
        img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"]))
        with services.db() as db:
            res = db.restore_trashed(ids, items, img_root=img_root,
                                     trash_root=_trash_root())
        moved, bad = _apply_rel_moves(res["rel_moves"], _trash_root(), img_root)
        n = len(res["restored_artworks"]) + len(res["restored_pages"])
        if n or res["skipped"]:
            audit_log.record("update", "从回收站恢复",
                             f"恢复 {len(res['restored_artworks'])} 个作品 / "
                             f"{len(res['restored_pages'])} 张图片"
                             + (f"（{len(res['skipped'])} 项因冲突跳过）"
                                if res["skipped"] else ""),
                             n, ids=ids or None)
        return jsonify({"status": "ok", "restored": n,
                        "restored_artworks": res["restored_artworks"],
                        "restored_pages": res["restored_pages"],
                        "skipped": res["skipped"],
                        "files_moved": moved, "move_errors": bad[:5]})

    @app.route("/api/library/trash/restore/task", methods=["GET"])
    def api_library_trash_restore_task():
        """读取「全部恢复」任务; 关闭回收站页再回来可接回。"""
        return jsonify({"status": "ok", "task": library_trash_restore.snapshot()})

    @app.route("/api/library/trash/restore/task", methods=["POST"])
    def api_library_trash_restore_task_start():
        """图库回收站「全部恢复」后台任务: 只恢复用户确认的那一批。

        body: {"kind":"artwork","ids":[...]} 或
              {"kind":"page","items":[{"artwork_id","page_num"}, ...]}。
        前端读取清单后固定候选并随请求提交; 确认以后新入回收站的条目不处理。
        同一批运行中重复提交接回原任务, 不重复搬文件。
        """
        data = request.get_json(silent=True) or {}
        kind = str(data.get("kind") or "").strip()
        if kind not in ("artwork", "page"):
            return jsonify({"status": "error", "error": "未知恢复视图"}), 400
        raw_ids = data.get("ids") or []
        raw_items = data.get("items") or []
        if kind == "artwork":
            ids = list(dict.fromkeys(
                str(x) for x in raw_ids if str(x).strip()))
            items: "list[dict]" = []
        else:
            ids = []
            items = []
            seen: "set[tuple[str, int]]" = set()
            for it in raw_items:
                if not isinstance(it, dict):
                    continue
                aid = str(it.get("artwork_id") or "").strip()
                try:
                    pn = int(it.get("page_num"))
                except (TypeError, ValueError):
                    continue
                if not aid or (aid, pn) in seen:
                    continue
                seen.add((aid, pn))
                items.append({"artwork_id": aid, "page_num": pn})
        if not ids and not items:
            return jsonify({"status": "error",
                            "error": "缺少已确认的恢复清单"}), 400
        batch_key = library_trash_restore.batch_key(kind, ids, items)
        task, mode = library_trash_restore.begin(
            kind, batch_key, len(ids) + len(items))
        if mode == "reused":
            return jsonify({"status": "ok", "task": task, "reused": True})
        if mode == "busy":
            return jsonify({"status": "error", "busy": True, "task": task,
                            "message": "已有其他批次的恢复任务正在执行"}), 409
        try:
            threading.Thread(target=library_trash_restore.run,
                             args=(task["id"], kind, ids, items),
                             kwargs=dict(services=services, get_trash_root=_trash_root,
                                         reporter=reporter, mark_dirty=mark_dirty),
                             daemon=True).start()
        except Exception as e:
            err = f"无法启动后台任务：{str(e).splitlines()[0]}"
            library_trash_restore.finish(task["id"], error=err)
            return jsonify({"status": "error", "error": err}), 500
        return jsonify({"status": "ok", "task": library_trash_restore.snapshot()})

    @app.route("/api/library/trash/purge", methods=["POST"])
    def api_library_trash_purge():
        """**彻底删除**回收站内容: 卸载 DB 记录 + 文件送 **Windows 电脑回收站** + 日志留痕。

        body: {"ids": [...]}、{"items": [{"artwork_id","page_num"}, ...]} 或 {"all": true}
        这是最深的一层删除 —— 但即使在这一层, 文件也只是进电脑回收站(可还原),
        并且操作日志有留痕。顺序铁律: **先取路径 → 送回收站 → 再删 DB 记录**
        (删完就查不到路径了, server 层为这个顺序踩过坑)。
        """
        data = request.get_json(silent=True) or {}
        ids = [str(x) for x in (data.get("ids") or []) if str(x)]
        items = data.get("items") or []
        if data.get("all"):
            with services.db() as db:
                ids = [str(r["artwork_id"]) for r in db.conn.execute(
                    "SELECT artwork_id FROM artworks WHERE trashed_at IS NOT NULL").fetchall()]
                items = [{"artwork_id": str(r["artwork_id"]), "page_num": int(r["page_num"])}
                         for r in db.conn.execute(
                             "SELECT p.artwork_id, p.page_num FROM pages p "
                             "WHERE p.trashed_at IS NOT NULL AND NOT EXISTS "
                             "(SELECT 1 FROM artworks a WHERE a.artwork_id=p.artwork_id "
                             " AND a.trashed_at IS NOT NULL)").fetchall()]
        if not ids and not items:
            return jsonify({"status": "ok", "deleted": 0, "recycled": 0})
        label_txt = services.labels_inline(ids[:50])
        with services.db() as db:
            ra = db.purge_trashed_artworks(ids) if ids else {"rel_paths": [], "deleted": 0}
            rp = db.purge_trashed_pages(items) if items else {"rel_paths": [], "deleted": 0}
        rel_paths = list(ra.get("rel_paths", [])) + list(rp.get("rel_paths", []))
        # ② 文件送 Windows 电脑回收站 (可还原) —— 失败只报告, DB 已卸载不再回滚
        abs_paths = [str(_trash_abs(r)) for r in rel_paths]
        recycled, recycle_bad = services.recycle_files(abs_paths)
        # ③ 清理空的回收站子目录 (搬空了就别留一堆空文件夹)
        try:
            for d in sorted(_trash_root().rglob("*"), reverse=True):
                if d.is_dir() and not any(d.iterdir()):
                    d.rmdir()
        except Exception:
            pass
        n = int(ra.get("deleted", 0)) + int(rp.get("deleted", 0))
        if n:
            audit_log.record("delete", "彻底删除（已送电脑回收站）",
                             f"彻底删除 {ra.get('deleted', 0)} 个作品 / "
                             f"{rp.get('deleted', 0)} 张图片"
                             + (f"：{label_txt}" if label_txt else "")
                             + (f"；文件已送电脑回收站 {recycled} 个"
                                if recycled else "；磁盘无对应文件")
                             + (f"；送回收站失败 {len(recycle_bad)} 个"
                                if recycle_bad else ""),
                             n, ids=ids or None)
        return jsonify({"status": "ok", "deleted": n, "recycled": recycled,
                        "recycle_failed": [Path(x).name for x in recycle_bad][:5]})
