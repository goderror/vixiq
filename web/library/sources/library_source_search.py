"""图库作品的单次和批量来源搜索，共用反搜页面的进度记录。"""
from __future__ import annotations

import threading
import time
from pathlib import Path

from flask import jsonify, request

from utils import paths
from web.library.library_services import LibraryServices


def register(app, services: LibraryServices, *, _classify_url, search_state, mark_dirty):
    def _fill_filename_hits_author(hits: "list[dict]") -> None:
        """给「文件名捷径」命中的行补上作者 —— **只查本地 DB, 不联网**。

        文件名 `{pid}_pN` 只给出**作品 ID**, 给不出作者。这里以前把 `author_name`/`author_id`
        写死成空串, 于是结果行只剩「✅ 命中 Pixiv #xxx」, 作者一栏空着、确认框里也没有
        「作者 = …」那一行 —— `115531046`: 作品 ID 明明 能直接打开原网页,
        系统却说没识别出作者。而本地 `artworks`/`authors` 里其实早就记着这位作者了。

        库里有就填, 库里没有(占位作品/未入库)才留空 —— 保持这条捷径「秒回、不启浏览器」的性质。
        `author_src` 仍标 `filename`: 身份(作品 ID)确实来自文件名, 前端那颗
        「🟡 文件名自带ID·待确认」黄标不能因此变成「以图搜图命中」。
        """
        want = sorted({str(h["artwork_id"]) for h in hits if h.get("artwork_id")})
        if not want:
            return
        got = {}
        with services.db() as db:
            ph = ",".join("?" * len(want))
            for ar in db.conn.execute(
                    "SELECT a.artwork_id AS aid, a.author_id AS auid, u.name AS aname "
                    "FROM artworks a LEFT JOIN authors u ON u.author_id = a.author_id "
                    f"WHERE a.artwork_id IN ({ph})", want):
                if ar["auid"]:
                    got[str(ar["aid"])] = (str(ar["aname"] or ""), str(ar["auid"]))
        for h in hits:
            nm, auid = got.get(str(h["artwork_id"]), ("", ""))
            if auid:
                h["author_name"], h["author_id"] = nm, auid

    @app.route("/api/library/source-search", methods=["POST"])
    def api_library_source_search():
        """对作品本地页跑 SauceNAO 反搜 (假设 pixiv 来源), 返回逐张命中。
        最多搜前 6 张, 串行; 任一失败不拖垮整次。
        后台线程执行, 进度经 /api/reverse/status 的 src_search 字段轮询 (前端弹窗进度条)。"""
        data = request.get_json(silent=True) or {}
        aid = str(data.get("artwork_id") or "")
        if not aid:
            return jsonify({"status": "error", "error": "缺少 artwork_id"}), 400
        # saucenao='force': 即使文件名自带 pixiv ID 也强制上传 SauceNAO 以图搜图核对
        force_sn = str(data.get("saucenao") or "") == "force"
        img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"]))
        rows = []
        with services.db() as db:
            rows = db.conn.execute(
                "SELECT local_path FROM pages WHERE artwork_id=? "
                "AND local_path IS NOT NULL AND local_path != '' "
                "ORDER BY page_num LIMIT 6", (aid,)).fetchall()
        if not rows:
            return jsonify({"status": "error", "error": "该作品无本地图片"}), 400
        # 文件名捷径 (信任链: 文件名自带作品 ID 高于 SauceNAO): 文件名已是 {pid}_pN 规范
        # 命名时直接给出结论, 不耗 SauceNAO 配额/不启浏览器; 命中的页不再上传反搜。
        from db.store import pixiv_natural_key
        filename_hits, sn_rows = [], []
        for r in rows:
            lp = r["local_path"]
            nkey = None if force_sn else pixiv_natural_key(Path(lp).name)
            if nkey:
                filename_hits.append({
                    "file": lp, "site": "pixiv", "artwork_id": nkey[0],
                    "author_name": "", "author_id": "",
                    "url": f"https://www.pixiv.net/artworks/{nkey[0]}",
                    "handle": "", "author_src": "filename", "page": nkey[1]})
            else:
                sn_rows.append(r)
        _fill_filename_hits_author(filename_hits)
        st = search_state
        if st["running"]:
            return jsonify({"status": "error", "error": "已有反搜来源任务进行中，请稍候再试"}), 409
        st.update(running=True, artwork_id=aid, total=len(rows), done=0,
                  current="", phase="running", error="", result=None,
                  started_at=time.time(), finished_at=None)

        def _task():
            from core.reverse_search import ReverseSearch
            hits = list(filename_hits)
            for i, h in enumerate(hits, 1):
                st["current"] = h["file"]
                st["done"] = i
            if not sn_rows:
                # 全部页都能从文件名定身份 → 不起浏览器, 秒回
                st["phase"] = "done"
                st["result"] = hits
                st["running"] = False
                st["finished_at"] = time.time()
                return
            try:
                from utils.reporter import PrintReporter
                with ReverseSearch(search_path=str(img_root), config=services.config(),
                                   reporter=PrintReporter()) as rs:
                    for r in sn_rows:
                        i = len(hits) + 1
                        lp = r["local_path"]
                        st["current"] = lp
                        st["done"] = i - 1
                        abs_path = (Path(img_root) / lp).resolve()
                        if not abs_path.is_file():
                            hits.append({"file": lp, "error": "本地文件不存在"})
                            st["done"] = i
                            continue
                        try:
                            hit = rs.search_by_image(abs_path, detail=True)
                            hits.append({
                                "file": lp,
                                "site": hit.get("site"),
                                "artwork_id": hit.get("artwork_id"),
                                "author_name": hit.get("author_name"),
                                "author_id": hit.get("author_id"),
                                "url": hit.get("url") or "",
                                "handle": hit.get("handle") or "",
                                # page=源网页当前作者(权威) / handle=URL 里的账号 /
                                # saucenao_index=第三方索引快照(可能过时, 界面需提示核对)
                                "author_src": hit.get("author_src") or "",
                            })
                        except Exception as e:
                            hits.append({"file": lp, "error": str(e).splitlines()[0]})
                        st["done"] = i
                st["phase"] = "done"
            except Exception as e:
                st["phase"] = "error"
                st["error"] = f"反搜引擎启动失败: {str(e).splitlines()[0]}"
                if not hits:
                    hits.append({"file": "", "error": st["error"]})
            finally:
                st["result"] = hits
                st["running"] = False
                st["finished_at"] = time.time()

        threading.Thread(target=_task, daemon=True).start()
        return jsonify({"status": "started", "artwork_id": aid,
                        "filename_hits": len(filename_hits),
                        "saucenao_queued": len(sn_rows)})

    @app.route("/api/library/batch-source-search", methods=["POST"])
    def api_library_batch_source_search():
        """🔎 批量搜索来源 (2026-09-16 需求)。

        body: {"artwork_ids": [...]}
        逐个作品两阶段处理:
          ① 已记录 source_url 且能归类的 → **直接归类**(零成本, 不占反搜额度);
          ② 其余 → 取首张本地图跑 SauceNAO, 命中结果**只报告**由用户确认 (不自动改库,
             反搜可能误判, 不能代为决定)。
        SauceNAO 每张 5~15 秒且有限速, 所以后台串行 + 前端轮询 _SRC_SEARCH["batch"]。"""
        data = request.get_json(silent=True) or {}
        aids = [str(x).strip() for x in (data.get("artwork_ids") or []) if str(x).strip()]
        if not aids:
            return jsonify({"status": "error", "error": "未选择作品"}), 400
        st = search_state
        if st["running"]:
            return jsonify({"status": "error",
                            "error": "已有搜索来源/反搜任务进行中，请稍候再试"}), 409
        st.update(running=True, artwork_id=None, total=len(aids), done=0, current="",
                  phase="running", error="", result=None, started_at=time.time(),
                  finished_at=None,
                  batch={"total": len(aids), "done": 0, "auto_classified": 0,
                         "items": [{"artwork_id": a, "status": "pending"} for a in aids]})

        def _task():
            from utils.reporter import PrintReporter
            img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"]))
            bat = st["batch"]
            try:
                # ---- ① 零成本: 已记录 URL 的直接归类 ----
                todo = []
                for it in bat["items"]:
                    aid = it["artwork_id"]
                    st["current"] = aid
                    with services.db() as db:
                        row = db.conn.execute(
                            "SELECT source_url FROM artworks WHERE artwork_id=?",
                            (aid,)).fetchone()
                    url = (row["source_url"] or "").strip() if row and row["source_url"] else ""
                    det = _classify_url(url) if url else None
                    if url and det and det.get("site"):
                        try:
                            with services.db() as db:
                                db.update_artwork(aid, source=det["site"])
                            it.update(status="classified", site=det["site"],
                                      label=det.get("label"), url=url)
                            bat["auto_classified"] += 1
                        except Exception as e:
                            it.update(status="error", url=url,
                                      error=str(e).splitlines()[0])
                        bat["done"] += 1          # 归类完成才计数
                    else:
                        # 留给阶段②处理, 在那边计数 —— 这里若也 +1 会重复,
                        # 出现「4/2」这种 done 超过 total 的进度
                        it.update(status="queued", url=url)
                        todo.append(it)
                    st["done"] = bat["done"]

                # ---- ② 需要反搜的逐个跑 (慢, 引擎只在有活时才启动) ----
                if todo:
                    from core.reverse_search import ReverseSearch
                    with ReverseSearch(search_path=str(img_root), config=services.config(),
                                       reporter=PrintReporter()) as rs:
                        for it in todo:
                            aid = it["artwork_id"]
                            st["current"] = aid
                            try:
                                with services.db() as db:
                                    r = db.conn.execute(
                                        "SELECT local_path FROM pages WHERE artwork_id=? "
                                        "AND local_path IS NOT NULL AND local_path != '' "
                                        "ORDER BY page_num LIMIT 1", (aid,)).fetchone()
                                if not r:
                                    it.update(status="error", error="该作品无本地图片")
                                    continue
                                abs_p = (img_root / r["local_path"]).resolve()
                                if not abs_p.is_file():
                                    it.update(status="error", error="本地文件不存在")
                                    continue
                                hit = rs.search_by_image(abs_p, detail=True)
                                # artwork_id 是应用结果时的图库目标；站外作品 ID 单独存放
                                it.update(site=hit.get("site"),
                                          matched_artwork_id=hit.get("artwork_id"),
                                          author_name=hit.get("author_name"),
                                          url=hit.get("url") or "",
                                          handle=hit.get("handle") or "",
                                          status="hit" if (hit.get("site")
                                                           or hit.get("artwork_id"))
                                          else "miss")
                            except Exception as e:
                                it.update(status="error",
                                          error=str(e).splitlines()[0])
                            finally:
                                # finally 保证任何分支(含 continue)都计数一次
                                bat["done"] += 1
                                st["done"] = bat["done"]
                st["phase"] = "done"
            except Exception as e:
                st["phase"] = "error"
                st["error"] = f"批量搜索来源失败: {str(e).splitlines()[0]}"
            finally:
                st["running"] = False
                st["finished_at"] = time.time()
                # 批量搜来源会写回 source/source_url/source_author → 显式登记脏域
                if any(it.get("status") == "hit" for it in bat["items"]):
                    mark_dirty("artworks", "sources", "facets", "stats")

        threading.Thread(target=_task, daemon=True).start()
        return jsonify({"status": "started", "total": len(aids)})
