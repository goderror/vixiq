"""作品编辑、批量修改、分页调整与元数据补全。"""
from __future__ import annotations

from pathlib import Path

from flask import jsonify, request

from utils import audit_log, paths
from web.library.library_services import LibraryServices


def register(
    app, services: LibraryServices, *,
    _EDIT_FIELD_LABELS, _EDIT_INT_FIELDS, _EDIT_TEXT_FIELDS, _batch_author_place,
    _edit_dedupe_tags, _edit_int, _edit_norm_tags, _edit_text, _fill_author_name_by_id,
    _gather_works_into_author_folder, _get_search_client, _labels, _meta_fill_state,
    _pixiv_http_session, _sync_author_folder, mark_dirty,
):
    @app.route("/api/library/merge-pages", methods=["POST"])
    def api_library_merge_pages():
        """批量把选中的图片页合并为同一个作品（图片视图批量操作）。
        body: {"items": [{"artwork_id", "page_num"}, ...]（至少 2 张）,
               "target": "existing"|"new", "target_id": "...", "title": "..."}
        已有作品 → 页码追加到末尾; 新建作品 → 页码从 0 重排。
        图片文件移入目标作品目录但**保留原文件名**(同名才加 (2)), 不改写成 {ID}_p{n}
        —— 图片名归用户/来源, 内部 ID 只在数据库里管 (2026-09-13 定案)。"""
        data = request.get_json(silent=True) or {}
        items = data.get("items") or []
        if not isinstance(items, list) or len(items) < 2:
            return jsonify({"status": "error", "message": "至少选择 2 张图片才能合并"}), 400
        target = str(data.get("target") or "new")
        img_root_p = Path(paths.user_data(services.config()["paths"]["img_subdir"]))
        src_aids = list(dict.fromkeys(
            str(it.get("artwork_id")) for it in items
            if isinstance(it, dict) and it.get("artwork_id")))
        src_label = services.labels_inline(src_aids, 2)   # 源作品可能被搬空删除 → 合并前先取标签
        try:
            with services.db() as db:
                if target == "existing":
                    tid = str(data.get("target_id") or "").strip()
                    if not tid:
                        return jsonify({"status": "error", "message": "请选择要合并到的已有作品"}), 400
                    res = db.merge_pages(items, target_id=tid, img_root=img_root_p)
                else:
                    res = db.merge_pages(items,
                                         title=str(data.get("title") or "").strip() or None,
                                         img_root=img_root_p)
        except ValueError as e:
            return jsonify({"status": "error", "message": str(e)}), 400
        tgt_label = _labels([res["target_id"]]).get(res["target_id"]) or res["target_id"]
        # DB 提交后执行文件移动 (尽力而为; 目标已存在同大小文件则删源)
        moved = 0
        img_root = img_root_p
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
        if res["pages_moved"]:
            audit_log.record(
                "update", "合并图片",
                f"把 {res['pages_moved']} 张图片合并为 {tgt_label}；来源：{src_label}"
                + (f"（其中 {len(res['artworks_removed'])} 个原作品已被搬空并删除）"
                   if res["artworks_removed"] else ""),
                res["pages_moved"], ids=[res["target_id"]])
        return jsonify({"status": "ok", "target_id": res["target_id"],
                        "pages_moved": res["pages_moved"],
                        "artworks_removed": res["artworks_removed"],
                        "files_moved": moved})

    @app.route("/api/library/split-pages", methods=["POST"])
    def api_library_split_pages():
        """✂ 把选中的图片页从各自作品拆出, 每张独立成一个新作品（图片视图批量操作）。
        body: {"items": [{"artwork_id", "page_num"}, ...]}（单张也能拆）
        文件不动, 只改数据库归属 —— 拆出的新作品目录 = 原文件所在目录。
        注: 合并时源页记录已搬走, 原归属无法还原, 所以拆出是**新建作品**而非回退。"""
        data = request.get_json(silent=True) or {}
        items = data.get("items") or []
        if not isinstance(items, list) or not items:
            return jsonify({"status": "error", "message": "请先选择要拆分的图片"}), 400
        src_aids = list(dict.fromkeys(
            str(it.get("artwork_id")) for it in items
            if isinstance(it, dict) and it.get("artwork_id")))
        src_label = services.labels_inline(src_aids, 2)   # 源作品可能被搬空删除 → 拆分前先取标签
        try:
            with services.db() as db:
                res = db.split_pages(items)
        except ValueError as e:
            return jsonify({"status": "error", "message": str(e)}), 400
        if res["pages_moved"]:
            audit_log.record(
                "update", "拆分图片",
                f"从 {src_label} 拆出 {res['pages_moved']} 张图片, 每张独立成新作品"
                + (f"（{len(res['artworks_removed'])} 个原作品已被搬空并删除）"
                   if res["artworks_removed"] else ""),
                res["pages_moved"], ids=res["created"][:5])
        return jsonify({"status": "ok", "created": res["created"],
                        "pages_moved": res["pages_moved"],
                        "artworks_removed": res["artworks_removed"]})

    @app.route("/api/library/reorder-pages", methods=["POST"])
    def api_library_reorder_pages():
        """↔ 调整作品内页序 / 把附加页填进空位 (2026-09-17 需求: 手动认领/自动溯源
        可能把页挂反, 用户要能事后调)。body 二选一:
          {"artwork_id", "order": [旧页码的完整排列]}      如 [2,0,1] → 页号压实成 0..n-1
          {"artwork_id", "assign": [{"old":5,"new":2}, ...]} 点对点改号, 只动点名的页
            —— 有空洞的作品(删过页)也能用 [{A→B},{B→A}] 交换两页; 把「附加页」填进空位
               也只动那一页, 其它页的页号一个都不变 (以前有洞就整体
               拒绝, 于是附加页既不能移动、更不能填洞)。
        DB 重排页号 (md5/origin 跟文件走, total_pages 不动); 规范命名的文件两阶段
        同步重命名, 用户自命名的文件只改库内顺序。

        磁盘改名与改库都在 store.reorder_pages 里完成: **先改名、成功才写库**,
        改名失败会回滚磁盘并抛 ValueError → 这里返回 400, 绝不会出现
        「库改了、盘没改」的分裂状态 (后收紧)。"""
        data = request.get_json(silent=True) or {}
        aid = str(data.get("artwork_id") or "").strip()
        order = data.get("order")
        assign = data.get("assign")
        if not aid:
            return jsonify({"status": "error", "message": "缺少 artwork_id"}), 400
        has_order = isinstance(order, list) and bool(order)
        has_assign = isinstance(assign, list) and bool(assign)
        if not has_order and not has_assign:
            return jsonify({"status": "error",
                            "message": "缺少页序 order（页码数组）或 assign（改号表）"}), 400
        img_root_p = Path(paths.user_data(services.config()["paths"]["img_subdir"]))
        try:
            with services.db() as db:
                res = db.reorder_pages(aid, order if has_order else None,
                                       img_root=img_root_p,
                                       assign=assign if has_assign else None)
        except ValueError as e:
            return jsonify({"status": "error", "message": str(e)}), 400
        tgt_label = _labels([aid]).get(aid) or aid
        seq = " → ".join(f"p{m['old']}→p{m['new']}" for m in res["mapping"]
                         if m["old"] != m["new"]) or "未变动"
        audit_log.record("update", "调整页序",
                         f"{tgt_label}：{seq}"
                         + (f"；同步重命名 {res['files_renamed']} 个文件"
                            if res["files_renamed"] else ""),
                         res["n"], ids=[aid])
        return jsonify({"status": "ok", "artwork_id": aid,
                        "mapping": res["mapping"],
                        "files_renamed": res["files_renamed"]})

    @app.route("/api/library/set-author", methods=["POST"])
    def api_library_set_author():
        """手动批量设置作者: body: {"ids": [...], "author_name": "...", "author_id": "可选pixiv ID"}。
        - 给了纯数字 author_id (pixiv 作者): 直接关联, 有名字一并 upsert。
        - 只给名字 (danbooru/推特等来源、或 pixiv 已注销查无 ID): 建「本地作者」
          (ID=local_<名字哈希>, 不参与 pixiv 联网核对)。
        适用于其他来源文件无作者、或已删除作品作者归属的人工修正。"""
        data = request.get_json(silent=True) or {}
        ids = [str(x) for x in (data.get("ids") or []) if str(x)]
        author_id = str(data.get("author_id") or "").strip()
        author_name = str(data.get("author_name") or "").strip()
        if not ids:
            return jsonify({"status": "error", "message": "缺少作品 ids"}), 400
        with services.db() as db:
            if author_id.isdigit():
                aid = author_id
                if author_name:
                    db.upsert_author(aid, author_name)
                else:
                    # 只给了 pixiv 作者 ID: 顺手联网补上现用名 (否则图库显示裸 ID)
                    _fill_author_name_by_id(db, aid)
            elif author_name:
                aid = db.create_or_get_local_author(author_name)
            else:
                return jsonify({"status": "error", "message": "请填写作者名称或 pixiv 作者 ID"}), 400
            updated = db.set_artworks_author(ids, aid)
            row = db.conn.execute(
                "SELECT name FROM authors WHERE author_id=?", (aid,)).fetchone()
            name = row[0] if row else author_name
        if updated:
            audit_log.record("update", "指定作者",
                             f"{updated} 个作品归入作者「{name}」：{services.labels_inline(ids)}",
                             updated, ids=ids)
        return jsonify({"status": "ok", "updated": updated,
                        "author_id": aid, "name": name})

    @app.route("/api/library/pixiv-author", methods=["POST"])
    def api_library_pixiv_author():
        """—— 把这个名字/ID 问清楚。

        以前手动填作者时, 库里没有的名字一律建「本地作者」, 没法声明"这是 pixiv 作者"。
        这个接口只查不写, 三种模式:
          {"artwork_id": "12345"}  → 直接问作品页的作者 (最准; 作品是纯数字 pixiv ID 时首选)
          {"author_id": "12345"}   → 按作者 ID 查现用名 (填了 ID 却不知道名字时用)
          {"name": "作者名"}       → 按名字搜 pixiv 作者, 返回候选让用户挑
        前端拿到候选后填成「作者名_作者ID」, 再走原有保存路径 (那条路本来就支持 pixiv 关联)。"""
        data = request.get_json(silent=True) or {}
        art = str(data.get("artwork_id") or "").strip()
        auid = str(data.get("author_id") or "").strip()
        name = str(data.get("name") or "").strip()
        from core.search_client import http_fetch_illust, http_fetch_user_name
        if art.isdigit() or auid.isdigit():
            sess = _pixiv_http_session()
            if sess is None:
                return jsonify({"status": "error",
                                "error": "没有可用的登录凭据，无法联网核实（到「设置」页登录 Pixiv 后再试）"}), 400
            try:
                if art.isdigit():
                    info = http_fetch_illust(sess, art)
                    if not info.author_id:
                        return jsonify({"status": "ok", "source": "artwork", "candidates": []})
                    return jsonify({"status": "ok", "source": "artwork",
                                    "candidates": [{"author_id": str(info.author_id),
                                                    "name": info.author_name or ""}]})
                nm = str(http_fetch_user_name(sess, auid) or "")
                return jsonify({"status": "ok", "source": "author_id",
                                "candidates": [{"author_id": auid, "name": nm}]})
            except Exception as e:
                return jsonify({"status": "error",
                                "error": f"联网查询失败：{str(e).splitlines()[0]}"}), 502
        if not name:
            return jsonify({"status": "error", "error": "请提供作者名 / 作者ID / 作品ID"}), 400
        # 按名字搜 pixiv 作者 (只能走搜索页 DOM, 比 HTTP 直连慢, 前端要显示"查询中…")
        try:
            sc = _get_search_client()
            hits = sc.search_authors(name, limit=8) or []
        except Exception as e:
            return jsonify({"status": "error",
                            "error": f"搜索失败：{str(e).splitlines()[0]}"}), 502
        return jsonify({"status": "ok", "source": "search",
                        "candidates": [{"author_id": str(h.author_id),
                                        "name": h.name or ""} for h in hits]})

    @app.route("/api/library/tags", methods=["POST"])
    def api_library_tags():
        """标签增删改: body: {"artwork_id": "...", "tags": ["a","b"]} 整体替换。"""
        data = request.get_json(silent=True) or {}
        aid = str(data.get("artwork_id") or "")
        tags = [str(t) for t in (data.get("tags") or []) if str(t).strip()]
        if not aid:
            return jsonify({"status": "error", "message": "缺少 artwork_id"}), 400
        with services.db() as db:
            db.set_artwork_tags(aid, tags)
        audit_log.record("update", "修改标签",
                         f"{services.labels_inline([aid])} 标签改为 {tags if tags else '(清空)'}",
                         1, ids=[aid])
        return jsonify({"status": "ok", "artwork_id": aid, "tags": tags})

    @app.route("/api/library/update", methods=["POST"])
    def api_library_update():
        """编辑作品元数据: 只写入并记录相对当前值真正发生变化的字段。

        body: {"artwork_id", 可选 title/illust_type/is_r18/source/source_url/
        source_author/publish_date/bookmark_count/thumb_url/tags/author_id/author_name/
        merge_author_id/force_new_author}。仍接受完整的旧表单, 相同值会被过滤;
        作者留空=不修改; 明确清空用空串/空数组。"""
        data = request.get_json(silent=True) or {}
        aid = str(data.get("artwork_id") or "")
        if not aid:
            return jsonify({"status": "error", "message": "缺少 artwork_id"}), 400
        author_id = str(data.get("author_id") or "").strip()
        author_name = str(data.get("author_name") or "").strip()
        merge_from = str(data.get("merge_author_id") or "").strip()
        merge_res = None
        files_gathered = 0
        with services.db() as db:
            old_meta = db.get_artwork_metadata(aid) or {}
            old_author = str(old_meta.get("author_id") or "")
            old_author_row = db.get_author(old_author) if old_author else None
            old_author_name = str((old_author_row or {}).get("name") or "")
            updates: "dict" = {}
            tags_to_write = None
            changed: "list[str]" = []
            labels: "list[str]" = []

            def mark(key: str) -> None:
                changed.append(key)
                labels.append(_EDIT_FIELD_LABELS.get(key, f"修改{key}"))

            for key in _EDIT_TEXT_FIELDS:
                if key not in data or data.get(key) is None:
                    continue
                new_v = _edit_text(data.get(key))
                old_v = _edit_text(old_meta.get(key))
                if new_v != old_v:
                    updates[key] = new_v
                    mark(key)
            for key in _EDIT_INT_FIELDS:
                if key not in data:
                    continue
                new_v = _edit_int(data.get(key))
                if new_v is None:
                    continue
                old_v = _edit_int(old_meta.get(key))
                if new_v != (0 if old_v is None else old_v):
                    updates[key] = new_v
                    mark(key)
            if "tags" in data and data.get("tags") is not None:
                new_tags = _edit_dedupe_tags(data.get("tags"))
                if _edit_norm_tags(new_tags) != _edit_norm_tags(old_meta.get("tags")):
                    tags_to_write = new_tags
                    mark("tags")

            # 作者: 只有身份/姓名真的变化才走查重、合并、归位与写库。
            author_changed = False
            if author_id:
                if author_id != old_author:
                    author_changed = True
                elif author_id.isdigit() and author_name:
                    author_changed = (_edit_text(author_name).lower()
                                      != _edit_text(old_author_name).lower())
                # 非数字 ID 的姓名以 authors 表为准; 只改输入框文字不算换作者。
            elif author_name:
                author_changed = (_edit_text(author_name).lower()
                                  != _edit_text(old_author_name).lower())
            if author_changed:
                if author_id.isdigit():
                    if author_name:
                        db.upsert_author(author_id, author_name)
                    else:
                        # 只填了 pixiv 作者 ID → 联网补现用名 (否则库里作者名空, 显示裸 ID)
                        _fill_author_name_by_id(db, author_id)
                    new_author = author_id
                elif author_id:
                    # 已存在的自定义作者（local_/foreign_ 等非数字 ID）: 直接用选中身份。
                    row = db.conn.execute(
                        "SELECT 1 FROM authors WHERE author_id=?", (author_id,)).fetchone()
                    if row is None:
                        return jsonify({"status": "error",
                                        "message": f"作者不存在：{author_id}"}), 400
                    new_author = author_id
                else:
                    # 源头查重: 库里已有同名 pixiv 作者时不许默默新建自定义作者。
                    _conf = db.find_author_conflicts(author_name)
                    _pixivs = [c for c in _conf if c["is_pixiv"]]
                    _force_new = bool(data.get("force_new_author"))
                    if _pixivs and not _force_new:
                        return jsonify({
                            "status": "conflict",
                            "message": f"库里已有同名作者：{_pixivs[0]['name']}"
                                       f"（pixiv {_pixivs[0]['author_id']}）",
                            "conflicts": _conf,
                        }), 409
                    new_author = db.ensure_local_author(
                        author_name, force_new=_force_new)
                updates["author_id"] = new_author
                mark("author")
            merge_target = ""
            if author_changed:
                merge_target = str(updates.get("author_id") or "")
            elif merge_from and author_id:
                # 作者关系未变, 但用户明确确认把另一个作者并入当前/指定作者;
                # 仍要校验合并 ID 并执行合并 (T148: 不存在的合并 ID 必须报错)。
                merge_target = author_id
            if merge_from and merge_target and merge_from != merge_target:
                if db.get_author(merge_from) is None:
                    return jsonify({"status": "error",
                                    "message": f"要合并的作者不存在：{merge_from}"}), 400
                merge_res = db.merge_author_into(merge_from, merge_target)
                if merge_res:
                    changed.append("merge_author")
                    labels.append("合并作者")

            if not changed:
                return jsonify({"status": "ok", "unchanged": True,
                                "changed_fields": [], "artwork_id": aid})
            write_fields = dict(updates)
            if tags_to_write is not None:
                write_fields["tags"] = tags_to_write
            db.update_artwork(aid, **write_fields)
            name = None
            if author_changed:
                row = db.conn.execute(
                    "SELECT name FROM authors WHERE author_id=?",
                    (updates["author_id"],)).fetchone()
                name = row[0] if row else author_name
            if merge_res:
                dst_name = str((db.get_author(merge_target) or {}).get("name")
                               or author_name or name or "")
                try:
                    merge_res["folder_renamed"] = _sync_author_folder(
                        db, merge_target, dst_name, old_id=merge_from)
                except Exception:
                    merge_res["folder_renamed"] = 0
                try:
                    _g = _gather_works_into_author_folder(
                        db, merge_res.get("artwork_ids") or [])
                    merge_res["files_gathered"] = int(_g.get("moved") or 0)
                    merge_res["gather_failed"] = _g.get("failed") or []
                except Exception as e:
                    merge_res["files_gathered"] = 0
                    merge_res["gather_failed"] = [f"{type(e).__name__}: {e}"]
            elif author_changed and old_author \
                    and old_author != updates["author_id"]:
                # 只改这一张、不合并: 文件也要跟着新作者走, 不能只改库
                try:
                    _g = _gather_works_into_author_folder(db, [aid])
                    files_gathered = int(_g.get("moved") or 0)
                except Exception:
                    files_gathered = 0
        audit_log.record("update", "编辑作品",
                         f"{services.labels_inline([aid])} 实际改动: {'、'.join(labels)}"
                         + (f"（合并作者 {merge_from} → {merge_target}）"
                            if merge_res else ""),
                         1, ids=[aid])
        scopes = ["artworks", "pages", "facets", "stats", "search", "ops"]
        if author_changed or merge_res:
            scopes.append("authors")
        mark_dirty(*scopes, ids=[aid])
        out = {"status": "ok", "changed_fields": changed}
        if author_changed:
            # 回 author_id: 前端据此说明"已关联到 pixiv 作者 ID"(名字可能还没联网补上)
            out["name"] = name
            out["author_id"] = updates.get("author_id")
        if merge_res:
            out["merged"] = merge_res
        if files_gathered:
            out["files_gathered"] = files_gathered
        return jsonify(out)

    @app.route("/api/library/batch-update", methods=["POST"])
    def api_library_batch_update():
        """批量编辑选中作品: body: {"ids": [...], 仅提交要改的字段:
        "illust_type"/"is_r18"/"source", "author_id"/"author_name",
        "tags"[list] + "tag_mode": "replace"(默认)|"append"|"clear"}。
        未提供的字段不动 (前端每个字段带「修改」勾选)。"""
        data = request.get_json(silent=True) or {}
        ids = [str(x) for x in (data.get("ids") or []) if str(x)]
        if not ids:
            return jsonify({"status": "error", "message": "缺少作品 ids"}), 400
        fields = {}
        if data.get("illust_type") not in (None, ""):
            fields["illust_type"] = int(data["illust_type"])
        if data.get("is_r18") not in (None, ""):
            fields["is_r18"] = int(data["is_r18"])
        if data.get("source"):
            fields["source"] = str(data["source"])
        author_id = str(data.get("author_id") or "").strip()
        author_name = str(data.get("author_name") or "").strip()
        tags = data.get("tags")
        tag_mode = str(data.get("tag_mode") or "replace")
        retry_placement = bool(data.get("retry_placement"))
        expected_by_id = {}
        if retry_placement:
            raw_expected = data.get("expected_items")
            if not isinstance(raw_expected, list) or not raw_expected:
                return jsonify({"status": "error",
                                "message": "重试归位需要失败项快照，请重新选择"}), 400
            for x in raw_expected:
                if not isinstance(x, dict):
                    continue
                eid = str(x.get("artwork_id") or "")
                if eid:
                    expected_by_id[eid] = x
            if not expected_by_id:
                return jsonify({"status": "error",
                                "message": "重试归位需要失败项快照，请重新选择"}), 400
        placement = None
        active_ids = list(ids)
        with services.db() as db:
            if author_id.isdigit():
                if author_name:
                    db.upsert_author(author_id, author_name)
                else:
                    _fill_author_name_by_id(db, author_id)
                fields["author_id"] = author_id
            elif author_id:
                # 批量编辑同样要认已存在的自定义作者 ID（不能只认数字或名字）
                row = db.conn.execute(
                    "SELECT 1 FROM authors WHERE author_id=?", (author_id,)).fetchone()
                if row is None:
                    return jsonify({"status": "error",
                                    "message": f"作者不存在：{author_id}"}), 400
                fields["author_id"] = author_id
            elif author_name:
                # 批量编辑同样源头查重（显式 force_new_author 才允许同名新建）
                _conf = db.find_author_conflicts(author_name)
                _pixivs = [c for c in _conf if c["is_pixiv"]]
                _force_new = bool(data.get("force_new_author"))
                if _pixivs and not _force_new:
                    return jsonify({
                        "status": "conflict",
                        "message": f"库里已有同名作者：{_pixivs[0]['name']}"
                                   f"（pixiv {_pixivs[0]['author_id']}）",
                        "conflicts": _conf,
                    }), 409
                fields["author_id"] = db.ensure_local_author(
                    author_name, force_new=_force_new)
            author_target = str(fields.pop("author_id", "") or "")
            if retry_placement and not author_target:
                return jsonify({"status": "error",
                                "message": "重试归位需要 author_id"}), 400
            # 开始写入前按当前状态排除已回收作品；原字段与文件保持不动
            ph = ",".join("?" * len(ids))
            rows = db.conn.execute(
                f"SELECT artwork_id, trashed_at FROM artworks WHERE artwork_id IN ({ph})",
                ids).fetchall()
            trashed = {str(r["artwork_id"]) for r in rows if r["trashed_at"]}
            exist = {str(r["artwork_id"]) for r in rows}
            active_ids = [wid for wid in ids if wid in exist and wid not in trashed]
            # 标签三策略: 替换 / 追加(去重) / 清空
            if tags is not None or tag_mode == "clear":
                tag_list = [str(t).strip() for t in (tags or []) if str(t).strip()]
                for wid in active_ids:
                    if tag_mode == "clear":
                        db.update_artwork(wid, tags=[])
                    elif tag_mode == "append":
                        base = db.get_artwork_tag_names(wid)
                        db.update_artwork(wid, tags=list(dict.fromkeys(base + tag_list)))
                    else:
                        db.update_artwork(wid, tags=tag_list)
            # 非作者字段沿用既有批量写入；作者字段走逐作品归位，避免只改库不搬文件
            if fields and active_ids:
                db.batch_update_artworks(active_ids, **fields)
            if author_target:
                img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"]))
                placement = _batch_author_place(
                    db, img_root, ids, author_target,
                    retry=retry_placement, expected_by_id=expected_by_id)
            name = None
            if author_target:
                row = db.conn.execute(
                    "SELECT name FROM authors WHERE author_id=?", (author_target,)).fetchone()
                name = row[0] if row else author_name
        changed = list(fields)
        if author_target:
            changed.append("author_id")
        if tags is not None or tag_mode == "clear":
            changed.append("tags")
        other_changed = bool(fields) or tags is not None or tag_mode == "clear"
        if placement and not other_changed:
            updated = int(placement.get("author_updated") or 0)
        else:
            updated = len(active_ids)
        _place_note = ""
        if placement:
            c = placement.get("counts") or {}
            _place_note = (f"；作者更新{placement.get('author_updated', 0)}"
                           f"/归位 已归位{c.get('moved', 0)}/无需{c.get('already', 0)}"
                           f"/仅登记{c.get('not_downloaded', 0)}/跳过{c.get('skipped', 0)}"
                           f"/已回收{c.get('reclaimed', 0)}"
                           f"/状态变化{c.get('stale', 0)}"
                           f"/失败{c.get('failed', 0) + c.get('unrecovered', 0)}")
        audit_log.record("update", "批量编辑",
                         f"批量修改 {updated} 个作品的字段: {', '.join(changed) or '(无)'}"
                         f"{_place_note}；{services.labels_inline(ids)}",
                         updated, ids=ids)
        out = {"status": "ok", "updated": updated, "name": name}
        if placement is not None:
            out["placement"] = placement
            out["author_updated"] = int(placement.get("author_updated") or 0)
        return jsonify(out)

    @app.route("/api/library/complement", methods=["POST"])
    def api_library_complement():
        """手动触发「补全缺元数据作品」。

        2026-09-15 审计: 旧实现自带一个**无锁**后台线程, 可与启动时的自动补全
        `_kick_metadata_fill` 并发 (同一批作品两路 fetch + 写库)。两者本来就是同一件事,
        现统一委托给 `_kick_metadata_fill` —— 共用 `_meta_fill_state` 单飞,
        自动/手动/并发点击都只会串行跑一轮。"""
        data = request.get_json(silent=True) or {}
        limit = int(data.get("limit", 50))
        if _meta_fill_state["running"]:
            return jsonify({"status": "running",
                            "error": "已有元数据补全任务进行中，请等待完成"}), 409
        services.kick_metadata_fill(limit=limit)
        return jsonify({"status": "started", "count": 0})
