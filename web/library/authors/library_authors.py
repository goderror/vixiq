# -*- coding: utf-8 -*-
"""作者库相关端点：作者列表、关注/关注流筛选、作者作品归档与元数据补全。"""

from __future__ import annotations

from web.library.library_services import LibraryServices
from flask import jsonify, request
from utils import audit_log


def register(app, services: LibraryServices, *,
    _classify_url,
    _fill_author_name_by_id,
    _gather_works_into_author_folder,
    _sync_author_folder,
) -> None:
    @app.route("/api/library/authors")
    def api_library_authors():
        """作者管理页数据: 筛选(q/status/source) + 排序 + 分页, 返回 {items, total}。
        每行含作品数/来源分布/状态/曾用名。统计页的来源/状态分布另由 stats 提供。"""
        args = request.args
        q = args.get("q", "")
        status = args.get("status", "") or None
        source = args.get("source", "") or None
        sort = args.get("sort", "count")
        order = args.get("order", "desc")
        limit = int(args.get("limit", 50))
        offset = int(args.get("offset", 0))
        with services.db() as db:
            items = db.list_authors(q=q, status=status, source=source,
                                    sort=sort, order=order,
                                    limit=limit, offset=offset)
            # 「同名但不同身份」提示 (同一作者出现两条记录):
            # 本地作者(= 站点账号 local_xxx)与真实 pixiv 作者同名时会各占一行 —— 这是**对的**,
            # 但界面要看得出来、并给一键绑定。只标出来让人判断, 谁也不自动合并。
            _same = db.same_name_pixiv_authors(
                [str(x.get("name") or "") for x in items
                 if not str(x.get("author_id") or "").isdigit()])
            for x in items:
                hit = _same.get(str(x.get("name") or ""))
                if hit and str(hit["author_id"]) != str(x.get("author_id")):
                    x["same_name_pixiv"] = hit
            return jsonify({
                "items": items,
                "total": db.count_authors_filtered(q=q, status=status, source=source),
            })

    def _norm_author_links(raw) -> list[dict]:
        """作者「来源链接」规范化 + 识别站点/账号 (链接不能只是记录)。

        复用作品来源那套 URL 分类 `_classify_url` → 每条链接带上:
          site   站点键 (用 _SITE_TO_SOURCE 归一到与 artworks.source 同口径, 如 bili→bilibili)
          label  人读站名 (X / Twitter、bilibili…)
          handle 该站账号 (画师主页 URL 里域名后第一段) ★关联的关键★
        有了 handle, 链接才能参与"作品账号回填 / 归档子夹 / 按链接搜索 / pixiv 身份绑定"。"""
        from db.store import _SITE_TO_SOURCE
        out: list[dict] = []
        for it in (raw or []):
            url = str((it.get("url") if isinstance(it, dict) else it) or "").strip()
            if not url.lower().startswith(("http://", "https://")):
                continue
            det = _classify_url(url) or {}
            site = str(det.get("site") or "")
            item = {"site": _SITE_TO_SOURCE.get(site, site), "url": url}
            if det.get("label"):
                item["label"] = str(det["label"])
            if det.get("handle"):
                item["handle"] = str(det["handle"])
            out.append(item)
        return out

    @app.route("/api/library/author-edit", methods=["POST"])
    def api_library_author_edit():
        """作者管理页编辑: body: {"author_id": "...", "name"?, "status"?, "aliases"?[list],
        "urls"?[list]}。改名时旧名自动并入曾用名; aliases/urls 传则整体替换。
        urls 可多条 (pixiv/X/bilibili/GGAC/danbooru… 主页链接), 保存时会识别出站点与账号,
        并**顺手把该作者名下来源=该站点且没记账号的作品补上 @账号** (链接产生实际关联)。"""
        data = request.get_json(silent=True) or {}
        aid = str(data.get("author_id") or "").strip()
        if not aid:
            return jsonify({"status": "error", "message": "缺少 author_id"}), 400
        if "urls" in data and not isinstance(data["urls"], list):
            return jsonify({"status": "error", "message": "链接应为列表，如需清空请传空列表"}), 400
        links = _norm_author_links(data["urls"]) if "urls" in data else None
        filled = 0
        with services.db() as db:
            try:
                old_author = db.get_author(aid)
                author = db.update_author(
                    aid,
                    name=(str(data["name"]).strip()
                          if data.get("name") is not None else None),
                    status=(str(data["status"]).strip()
                            if data.get("status") is not None else None),
                    aliases=([str(x).strip() for x in data["aliases"]
                              if str(x).strip()] if "aliases" in data else None),
                    urls=links,
                )
                if links is not None:
                    filled = db.fill_source_author_from_links(aid, links)
                # 改名后磁盘作者文件夹跟随新名 (pixiv 作者: 净名_ID), 网页路径同步
                new_name = author.get("name")
                if new_name and (not old_author or old_author.get("name") != new_name):
                    _sync_author_folder(db, aid, new_name)
            except KeyError as e:
                return jsonify({"status": "error", "message": str(e)}), 404
        _old_n = (old_author or {}).get("name")
        _new_n = author.get("name")
        audit_log.record("update", "编辑作者",
                         f"作者 {aid}："
                         + (f"改名「{_old_n}」→「{_new_n}」" if _old_n and _old_n != _new_n else "")
                         + ("状态改为 " + str(author.get("status")) if data.get("status") is not None else "")
                         + ("，曾用名整体替换" if "aliases" in data else "")
                         + (f"，来源链接 {len(links)} 条" + (f"（回填作品账号 {filled} 个）" if filled else "")
                            if links is not None else ""), 1)
        return jsonify({"status": "ok", "author": author,
                        "urls": author.get("urls") if author else None,
                        "source_author_filled": filled})

    @app.route("/api/library/author-bind-pixiv", methods=["POST"])
    def api_library_author_bind_pixiv():
        """把「本地作者」绑定到真实 pixiv 作者 ID —— 链接产生"关联"的核心动作。

        典型流程: 给作者记了 https://www.pixiv.net/users/12345
        → 说明他其实就是 pixiv 作者 12345 → 一键把该作者**全部作品迁到 pixiv 作者名下**,
        作者行合并 (曾用名/链接跟着走), 磁盘文件夹按新名同步 (名字_local_xxx → 名字_12345),
        之后体检的「作者改名同步/存续状态」也认得他。"""
        data = request.get_json(silent=True) or {}
        src = str(data.get("author_id") or "").strip()
        pid = str(data.get("pixiv_id") or "").strip()
        if not src or not pid.isdigit():
            return jsonify({"status": "error", "error": "缺少 author_id 或 pixiv_id(纯数字)"}), 400
        if src.isdigit():
            return jsonify({"status": "error", "error": "该作者已经是 pixiv 作者，无需绑定"}), 400
        with services.db() as db:
            if db.get_author(src) is None:
                return jsonify({"status": "error", "error": "作者不存在"}), 404
            src_name = str((db.get_author(src) or {}).get("name") or "")
            res = db.merge_author_into(src, pid)
            # 目标作者没有可读名 → 用原作者的现用名顶着, 再联网校正 (失败不影响绑定)
            dst = db.get_author(pid) or {}
            if not str(dst.get("name") or "").strip() and src_name:
                db.upsert_author(pid, src_name)
            _fill_author_name_by_id(db, pid)
            new_name = str((db.get_author(pid) or {}).get("name") or src_name)
            try:
                # 磁盘夹名里还带着旧 ID (名字_local_xxx) → 一起换成 名字_12345
                res["folder_renamed"] = _sync_author_folder(db, pid, new_name, old_id=src)
            except Exception:
                res["folder_renamed"] = 0
            # 身份换了 → 文件也要跟着走 (绑定后文件还留在 #其他来源#/)
            try:
                _g = _gather_works_into_author_folder(db, res.get("artwork_ids") or [])
            except Exception as e:
                _g = {"moved": 0, "failed": [f"{type(e).__name__}: {e}"], "dests": []}
            res["files_gathered"] = int(_g.get("moved") or 0)
            res["gather_dests"] = _g.get("dests") or []
            res["gather_failed"] = _g.get("failed") or []
        audit_log.record("update", "作者绑定 pixiv ID",
                         f"{src} → pixiv {pid}（迁移 {res.get('artworks', 0)} 个作品）",
                         res.get("artworks", 0))
        return jsonify({"status": "ok", "author_id": pid, "name": new_name, **res})

    @app.route("/api/library/author-duplicates")
    def api_library_author_duplicates():
        """列出同名/同别名的重复作者组（只读，供作者管理页统一处理）。

        同名不等于同一人，这里只做发现；是否合并由用户逐组确认。"""
        with services.db() as db:
            groups = db.find_author_duplicate_groups()
        return jsonify({"status": "ok", "groups": groups, "total": len(groups)})

    @app.route("/api/library/author-merge", methods=["POST"])
    def api_library_author_merge():
        """把一条作者身份整体并入另一条（作者页「重复作者」用）。

        body: {"src_id": "...", "dst_id": "..."} —— src 的作品/队列/曾用名/链接
        全部迁到 dst，作者行删除；能改文件夹名时一起改，并把文件归到目标作者夹。
        同名不自动合并，必须由用户在这个接口上显式确认。"""
        data = request.get_json(silent=True) or {}
        src = str(data.get("src_id") or "").strip()
        dst = str(data.get("dst_id") or "").strip()
        if not src or not dst or src == dst:
            return jsonify({"status": "error", "error": "缺少 src_id/dst_id 或两者相同"}), 400
        with services.db() as db:
            if db.get_author(src) is None or db.get_author(dst) is None:
                return jsonify({"status": "error", "error": "作者不存在"}), 404
            res = db.merge_author_into(src, dst)
            dst_name = str((db.get_author(dst) or {}).get("name") or "")
            try:
                res["folder_renamed"] = _sync_author_folder(
                    db, dst, dst_name, old_id=src)
            except Exception:
                res["folder_renamed"] = 0
            try:
                _g = _gather_works_into_author_folder(db, res.get("artwork_ids") or [])
            except Exception as e:
                _g = {"moved": 0, "failed": [f"{type(e).__name__}: {e}"], "dests": []}
            res["files_gathered"] = int(_g.get("moved") or 0)
            res["gather_failed"] = _g.get("failed") or []
        audit_log.record("update", "合并重复作者",
                         f"{src} → {dst}（迁移 {res.get('artworks', 0)} 个作品）",
                         res.get("artworks", 0))
        return jsonify({"status": "ok", **res})
