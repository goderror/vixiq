# -*- coding: utf-8 -*-
"""作者刷新端点：按作者 ID 重新抓取资料、作品增量同步与作者文件夹整理。"""

from __future__ import annotations

from web.library.library_services import LibraryServices
from pathlib import Path
from flask import jsonify, request
from db.store import PSt, WSt
from utils import audit_log, paths
from utils.author_naming import author_folder_name as _author_folder_name


def register(app, services: LibraryServices, *,
    _classify_url,
    _pixiv_http_session,
    _readable_author_name,
    _sync_author_folder,
) -> None:
    def _probe_author_status(sess, aid: str):
        """复用的存续查询: 返回 (alive/gone, 现用名或 None)。"""
        from core.search_client import http_fetch_user_name
        nm = http_fetch_user_name(sess, aid)
        return ("alive" if nm else "gone"), nm

    @app.route("/api/library/author-status-targets")
    def api_library_author_status_targets():
        """全库作者存续刷新范围: 含当前筛选外作者, 本地作者标记为跳过。"""
        with services.db() as db:
            rows = db.conn.execute(
                "SELECT author_id, name FROM authors ORDER BY author_id").fetchall()
        items = [{"author_id": str(r["author_id"]), "name": str(r["name"] or ""),
                  "pixiv": str(r["author_id"]).isdigit()} for r in rows]
        return jsonify({"ok": True, "items": items, "total": len(items),
                        "pixiv_total": sum(1 for x in items if x["pixiv"]),
                        "skipped_local": sum(1 for x in items if not x["pixiv"])})

    @app.route("/api/library/author-status-refresh", methods=["POST"])
    def api_library_author_status_refresh():
        """只刷新存续状态: 不改名、不移动文件夹、不改关注状态。"""
        data = request.get_json(silent=True) or {}
        aid = str(data.get("author_id") or "").strip()
        if not aid:
            return jsonify({"status": "error", "error": "缺少 author_id"}), 400
        if not aid.isdigit():
            return jsonify({"status": "skipped", "author_id": aid,
                            "reason": "本地作者没有 Pixiv 账号可核对"}), 200
        with services.db() as db:
            if db.get_author(aid) is None:
                return jsonify({"status": "error", "error": "作者不存在"}), 404
            sess = _pixiv_http_session()
            if sess is None:
                return jsonify({"status": "error",
                                "error": "没有可用的登录凭据，无法联网核对"}), 400
            try:
                st, _nm = _probe_author_status(sess, aid)
            except Exception as e:
                return jsonify({"status": "error",
                                "error": f"联网核对失败：{str(e).splitlines()[0]}"}), 502
            db.set_author_status(aid, st)
        audit_log.record("update", "刷新作者存续状态",
                         f"作者 {aid}：" + ("活跃中" if st == "alive" else "已注销"), 1)
        return jsonify({"status": "ok", "author_id": aid, "author_status": st})

    @app.route("/api/library/author-refresh", methods=["POST"])
    def api_library_author_refresh():
        """轻量刷新**单个作者** (定向刷新): 联网核对现用名 + 存续状态。

        编辑完作者还得等"全量自检"才会更新状态 —— 不合理。
        自检已经是"一锅端拆成小项"了, 但每一项仍是**全量**的 (③ 要逐个核对几百位作者)。
        这里只查这一个人: HTTP 直连 /ajax/user/ 一次请求, 毫秒级;
        名字变了顺带把磁盘文件夹按新名对齐。"""
        data = request.get_json(silent=True) or {}
        aid = str(data.get("author_id") or "").strip()
        if not aid:
            return jsonify({"status": "error", "error": "缺少 author_id"}), 400
        if not aid.isdigit():
            return jsonify({"status": "error",
                            "error": "本地作者没有 pixiv 账号可核对"
                                     "（可先在「编辑作者」里记上 pixiv 主页链接并绑定）"}), 400
        with services.db() as db:
            a = db.get_author(aid)
            if a is None:
                return jsonify({"status": "error", "error": "作者不存在"}), 404
            sess = _pixiv_http_session()
            if sess is None:
                return jsonify({"status": "error",
                                "error": "没有可用的登录凭据，无法联网核对"
                                         "（到「设置」页登录 Pixiv 后再试）"}), 400
            old_name = str(a.get("name") or "")
            try:
                st, nm = _probe_author_status(sess, aid)
            except Exception as e:
                return jsonify({"status": "error",
                                "error": f"联网核对失败：{str(e).splitlines()[0]}"}), 502
            st = "alive" if nm else "gone"      # None = 账号已注销
            renamed = 0
            if nm:
                nm2 = _readable_author_name(db, aid, nm)
                if nm2 != old_name:
                    db.upsert_author(aid, nm2)
                    renamed = 1
            db.set_author_status(aid, st)
            new_name = str((db.get_author(aid) or {}).get("name") or old_name)
            folder = 0
            if renamed:
                try:
                    folder = _sync_author_folder(db, aid, new_name)
                except Exception:
                    folder = 0
        audit_log.record("update", "刷新作者状态",
                         f"作者 {aid}（{new_name}）："
                         + ("活跃中" if st == "alive" else "已注销")
                         + ("，并同步了新名字" if renamed else ""), 1)
        return jsonify({"status": "ok", "author_id": aid, "name": new_name,
                        "author_status": st, "renamed": renamed,
                        "folder_renamed": folder})

    def _reclassify_work_source(db, aid: str) -> int:
        """按已记录的 source_url 重新识别站点并写回 (纯本地, 不联网)。

        只处理"现在等于未知/other 或空"的作品 —— 用户已确认过的来源绝不改动。
        这是「定向刷新」里"来源"那部分的本地动作 (对外来源图尤其有用)。"""
        row = db.conn.execute(
            "SELECT source, source_url FROM artworks WHERE artwork_id=?",
            (str(aid),)).fetchone()
        if row is None:
            return 0
        cur = str(row[0] or "").strip().lower()
        url = str(row[1] or "").strip()
        if not url or cur not in ("", "other", "unknown", "未知"):
            return 0
        det = _classify_url(url)
        if not det or not det.get("site"):
            return 0
        from db.store import _SITE_TO_SOURCE
        site = _SITE_TO_SOURCE.get(str(det["site"]), str(det["site"]))
        kw = {"source": site}
        if det.get("handle"):
            kw["source_author"] = str(det["handle"])
        db.update_artwork(str(aid), **kw)
        return 1

    @app.route("/api/library/refresh-scope", methods=["POST"])
    def api_library_refresh_scope():
        """🎯 定向(增量)刷新: 只把**刚动过的那一小块**重新核对到正确, 不跑全量。

        "自检虽然拆成了小项, 但每一项仍是全量; 能不能在触动某项时
        只针对这部分做一次快速自检" —— 这个端点就是那件事的后端:
          scope="work"   ids=[作品ID…]  本地核对: 状态/页数重算 + 来源 URL 归类 + 磁盘文件在不在
          scope="author" ids=[作者ID…]  本地重算该作者名下作品 + 联网核对这几位作者(1 次 HTTP/人)
        只碰这几条记录, 毫秒级(联网部分几百毫秒); 联网失败不影响本地重算结果。"""
        data = request.get_json(silent=True) or {}
        scope = str(data.get("scope") or "").strip()
        ids = [str(x) for x in (data.get("ids") or []) if str(x).strip()]
        out = {"status": "ok", "scope": scope, "works": 0, "authors": 0,
               "source_classified": 0, "renamed": 0, "missing_files": [], "note": ""}
        if scope == "work":
            img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"]))
            with services.db() as db:
                for aid in ids:
                    if db.get_artwork_metadata(aid) is None:
                        continue
                    db._refresh_work_progress(aid)
                    out["source_classified"] += _reclassify_work_source(db, aid)
                    out["works"] += 1
                    rows = db.conn.execute(
                        "SELECT local_path FROM pages WHERE artwork_id=? "
                        "AND local_path IS NOT NULL AND local_path <> '' "
                        "AND trashed_at IS NULL", (aid,)).fetchall()
                    miss = [str(r[0]) for r in rows
                            if not (img_root / str(r[0]).replace("\\", "/")).is_file()]
                    if miss:
                        out["missing_files"].append({"artwork_id": aid, "files": miss})
            return jsonify(out)
        if scope == "author":
            sess = _pixiv_http_session()
            with services.db() as db:
                for aid in ids:
                    if db.get_author(aid) is None:
                        continue
                    out["authors"] += 1
                    for r in db.conn.execute(
                            "SELECT artwork_id FROM artworks WHERE author_id=?",
                            (aid,)).fetchall():
                        wid = str(r[0])
                        db._refresh_work_progress(wid)
                        out["source_classified"] += _reclassify_work_source(db, wid)
                    if aid.isdigit() and sess is not None:
                        try:
                            from core.search_client import http_fetch_user_name
                            nm = http_fetch_user_name(sess, aid)
                            if nm:
                                nm2 = _readable_author_name(db, aid, nm)
                                if nm2 != str((db.get_author(aid) or {}).get("name") or ""):
                                    db.upsert_author(aid, nm2)
                                    out["renamed"] += 1
                                    # 只更新资料; 磁盘作者夹改名必须由「整理文件夹」预览确认后执行,
                                    # 刷新不能在用户没看过计划时直接改目录 (2026-11-21 验收)。
                            db.set_author_status(aid, "alive" if nm else "gone")
                        except Exception as e:
                            out["note"] = f"联网核对失败：{str(e).splitlines()[0]}"
                    elif aid.isdigit():
                        out["note"] = "未登录，只做了本地核对（状态需联网）"
            return jsonify(out)
        out["note"] = "该范围前端刷新列表即可，无需后端处理"
        return jsonify(out)

    @app.route("/api/library/author-reconcile", methods=["POST"])
    def api_library_author_reconcile():
        """🗂 作者对账台: 左边"我库里来源未定的图" 右边"他 pixiv 主页的作品", 点一下就认领转正。

        场景: 一批外来源图被赋予了本地 ID (ext_xxx)、作者已手动指定成
        pixiv 画师, 但作品本身不是正式 pixiv 卡片。全站以图搜图(SauceNAO)慢且不稳,
        逐张翻 pixiv 又太贵 —— 候选集只要限定在**这个作者**就便宜得多。
        本接口只取数据不写库: pixiv 侧走 HTTP 直连(不开浏览器), 本地侧列出该作者名下
        "非纯数字 ID"的作品。"""
        data = request.get_json(silent=True) or {}
        aid = str(data.get("author_id") or "").strip()
        if not aid:
            return jsonify({"status": "error", "error": "缺少 author_id"}), 400
        if not aid.isdigit():
            return jsonify({"status": "error",
                            "error": "该作者还是本地作者（没有 pixiv 账号），"
                                     "请先在「编辑作者」里记上 pixiv 主页并绑定"}), 400
        limit = int(data.get("limit") or 500)
        with services.db() as db:
            author = db.get_author(aid) or {}
            name = str(author.get("name") or aid)
            rows = db.conn.execute(
                """SELECT artwork_id, title, source, total_pages, author_id, is_r18,
                          (SELECT local_path FROM pages p WHERE p.artwork_id=a.artwork_id
                            AND p.local_path IS NOT NULL AND p.local_path <> ''
                            AND p.trashed_at IS NULL
                            ORDER BY p.page_num LIMIT 1) AS local_path,
                          (SELECT COUNT(*) FROM pages p WHERE p.artwork_id=a.artwork_id
                            AND p.trashed_at IS NULL) AS pages
                     FROM artworks a
                    WHERE a.author_id=? AND a.trashed_at IS NULL
                      AND NOT (a.artwork_id GLOB '[0-9]*' AND a.artwork_id NOT GLOB '*[^0-9]*')
                    ORDER BY a.artwork_id""", (aid,)).fetchall()
            locals_ = [{"artwork_id": str(r["artwork_id"]),
                        "title": r["title"] or "",
                        "source": r["source"] or "",
                        "local_path": r["local_path"] or "",
                        "pages": int(r["pages"] or 0),
                        "is_r18": int(r["is_r18"] or 0),
                        "total_pages": r["total_pages"]} for r in rows]
            # 库里已有的 pixiv 作品 (对账台上标"已在库", 避免重复认领)
            have = {str(x[0]) for x in db.conn.execute(
                "SELECT artwork_id FROM artworks WHERE author_id=? AND trashed_at IS NULL",
                (aid,))}
        sess = _pixiv_http_session()
        if sess is None:
            return jsonify({"status": "ok", "author": {"author_id": aid, "name": name},
                            "pixiv": [], "locals": locals_,
                            "note": "没有可用的登录凭据，拉不到 pixiv 作品列表"
                                    "（到「设置」页登录 Pixiv 后再试）；本地待认领图见左侧"})
        try:
            from core.search_client import http_fetch_user_works
            works = http_fetch_user_works(sess, aid, limit=limit)
        except Exception as e:
            return jsonify({"status": "error",
                            "error": f"拉取作者作品失败：{str(e).splitlines()[0]}",
                            "locals": locals_}), 502
        pixiv = [{"artwork_id": w.artwork_id, "title": w.title,
                  "page_count": int(getattr(w, "page_count", 1) or 1),
                  "thumb_url": (w.image_urls or [""])[0],
                  "is_r18": bool(getattr(w, "is_r18", False)),
                  "publish_date": getattr(w, "publish_date", None) or "",
                  "in_library": w.artwork_id in have}
                 for w in works]
        return jsonify({"status": "ok", "author": {"author_id": aid, "name": name},
                        "pixiv": pixiv, "locals": locals_, "note": ""})

    @app.route("/api/library/claim-image", methods=["POST"])
    def api_library_claim_image():
        """✅ 配对认领: 把一张"来源未定"的本地图挂到某个 pixiv 作品的第 N 页并转正。

        body: {local_artwork_id, target_artwork_id, page?, local_page?}
        做的事 (「作者对账台」的核心动作):
          ① 目标作品不在库 → 用 pixiv 元数据建壳 (标题/作者/页数/封面/标签…);
          ② 文件移进目标作品所在目录并规范命名为 `{pid}_p{N}{ext}`;
          ③ pages 写新行 (MD5/尺寸/大小一并落库) + 删掉本地那条;
          ④ 本地作品被搬空 → 删除该 ext_ 记录; 重算目标作品状态。
        页冲突(那页已有别的文件)会明确拒绝, 绝不覆盖。"""
        import shutil as _sh
        from utils.hashutil import md5_of
        data = request.get_json(silent=True) or {}
        lid = str(data.get("local_artwork_id") or "").strip()
        tid = str(data.get("target_artwork_id") or "").strip()
        if not lid or not tid:
            return jsonify({"status": "error", "error": "缺少 local_artwork_id / target_artwork_id"}), 400
        if not tid.isdigit():
            return jsonify({"status": "error", "error": "目标必须是 pixiv 作品的纯数字 ID"}), 400
        if lid == tid:
            return jsonify({"status": "error", "error": "本地作品与目标作品是同一个"}), 400
        img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"]))
        with services.db() as db:
            lrow = db.conn.execute(
                """SELECT artwork_id, title, source, source_url FROM artworks
                    WHERE artwork_id=?""", (lid,)).fetchone()
            if lrow is None:
                return jsonify({"status": "error", "error": f"本地作品 {lid} 不存在"}), 404
            lp = db.conn.execute(
                """SELECT page_num, local_path, md5 FROM pages
                    WHERE artwork_id=? AND local_path IS NOT NULL AND local_path <> ''
                      AND trashed_at IS NULL
                    ORDER BY page_num""", (lid,)).fetchall()
            if not lp:
                return jsonify({"status": "error", "error": "本地作品没有已落盘的图片"}), 400
            local_page = int(data.get("local_page") or 0)
            pick = next((r for r in lp if int(r["page_num"]) == local_page), lp[0])
            src_rel = str(pick["local_path"]).replace("\\", "/")
            src = img_root / src_rel
            if not src.is_file():
                return jsonify({"status": "error",
                                "error": f"本地文件不存在：{src_rel}"}), 404
            # 目标作品: 不在库就先按 pixiv 元数据建壳
            tinfo = db.get_artwork_metadata(tid)
            if tinfo is None:
                sess = _pixiv_http_session()
                if sess is None:
                    return jsonify({"status": "error",
                                    "error": "目标作品不在库，需要联网取元数据"
                                             "（到「设置」页登录 Pixiv 后再试）"}), 400
                try:
                    from core.search_client import http_fetch_illust
                    art = http_fetch_illust(sess, tid)
                except Exception as e:
                    return jsonify({"status": "error",
                                    "error": f"取目标作品信息失败：{str(e).splitlines()[0]}"}), 502
                db.change_work_status(tid, WSt.NOT_YET, title=art.title,
                                      author_id=art.author_id or None,
                                      illust_type=art.illust_type.value,
                                      tags=list(art.tags), publish_date=art.publish_date,
                                      is_r18=art.is_r18,
                                      thumb_url=(art.image_urls or [None])[0],
                                      total_pages=int(getattr(art, "page_count", 1) or 1))
                if art.author_id and art.author_name:
                    db.upsert_author(art.author_id, art.author_name)
                tinfo = db.get_artwork_metadata(tid)
            # 目标页: 默认第一个空位; 显式指定则用指定的
            used = {int(r[0]) for r in db.conn.execute(
                "SELECT page_num FROM pages WHERE artwork_id=? AND status=?",
                (tid, PSt.DONE))}
            page = int(data["page"]) if str(data.get("page") or "").strip() else None
            if page is None:
                page = next((i for i in range(0, max(1, len(used) + 1)) if i not in used),
                            (max(used) + 1) if used else 0)
            if page in used:
                return jsonify({"status": "error",
                                "error": f"目标作品第 {page} 页已有文件，换个页号或先处理它"}), 409
            # 目标目录: 优先该作品已有页所在目录, 否则用作者夹
            tdir = None
            trow = db.conn.execute(
                """SELECT local_path FROM pages WHERE artwork_id=?
                    AND local_path IS NOT NULL AND local_path <> '' LIMIT 1""",
                (tid,)).fetchone()
            if trow:
                rel = str(trow[0]).replace("\\", "/")
                if "/" in rel:
                    cand = img_root / rel.rsplit("/", 1)[0]
                    if cand.is_dir():
                        tdir = cand
            if tdir is None:
                auid = str((tinfo or {}).get("author_id") or "")
                aname = ""
                if auid:
                    aname = str((db.get_author(auid) or {}).get("name") or "")
                tdir = img_root / (_author_folder_name(db, auid or "0", aname or "未知画师"))
            tdir.mkdir(parents=True, exist_ok=True)
            ext = src.suffix.lower() or ".png"
            target = tdir / f"{tid}_p{page}{ext}"
            if target.exists():
                return jsonify({"status": "error",
                                "error": f"目标文件已存在：{target.name}"
                                         f"（该页可能已归到别处）"}), 409
            try:
                _sh.move(str(src), str(target))
            except Exception as e:
                return jsonify({"status": "error",
                                "error": f"移动文件失败：{str(e).splitlines()[0]}"}), 500
            new_rel = target.relative_to(img_root).as_posix()
            try:
                from PIL import Image as _Image
                with _Image.open(target) as _im:
                    w_, h_ = _im.size
                fmd5 = md5_of(str(target))
                size = target.stat().st_size
            except Exception:
                w_ = h_ = None
                fmd5 = str(pick["md5"] or "") or None
                size = None
            # 超出 pixiv 原网页页数的认领页 = 用户手动并入的「附加页」: 标 origin='merged',
            # 以后可再拆出; 作品 total_pages 保持原值不被覆盖 (2026-09-17 需求)。
            tp = int((tinfo or {}).get("total_pages") or 0)
            is_extra = bool(tp) and page >= tp
            db.mark_page_status(tid, page, PSt.DONE, local_path=new_rel, md5=fmd5,
                                width=w_, height=h_, file_size_bytes=size,
                                origin=("merged" if is_extra else None))
            # 删本地那条 (delete_pages 自己会: 搬空则级联删作品 + 重算剩余状态; 只删库不删文件,
            # 文件已经被我们移走了, 所以它返回的旧路径无需处理)
            _rels, emptied = db.delete_pages(
                [{"artwork_id": lid, "page_num": int(pick["page_num"])}])
            removed_local = bool(emptied and lid in [str(x) for x in emptied])
            db._refresh_work_progress(tid)
        audit_log.record("update", "配对认领转正",
                         f"本地 {lid} → pixiv 作品 {tid} 第 {page + 1} 页（{new_rel}）"
                         + ("（附加页）" if is_extra else "")
                         + (f"，已删占位作品 {lid}" if removed_local else ""),
                         1, ids=[tid])
        return jsonify({"status": "ok", "target_artwork_id": tid, "page": page,
                        "new_path": new_rel, "local_removed": bool(removed_local),
                        "is_extra": is_extra, "total_pages": tp,
                        "target_title": (tinfo or {}).get("title") or ""})
