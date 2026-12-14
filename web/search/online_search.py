"""网络搜索、作品多页详情和推荐内容。

推荐列表、AI 类型缓存及推荐锁由本模块统一维护。
搜索客户端和登录会话由应用提供，按请求获取。
"""
from __future__ import annotations

import threading
import time

from flask import Flask, jsonify, request

from core.search_client import ArtworkNotFoundError, AuthorNotFoundError, parse_input
from utils import paths


# ---------- dataclass → JSON ----------
def _art_to_dict(a) -> "dict | None":
    if a is None:
        return None
    author = getattr(a, "author", None)
    return {
        "artwork_id": a.artwork_id,
        "author_id": a.author_id,
        "title": a.title,
        "illust_type": getattr(a.illust_type, "value", a.illust_type),
        "page_count": a.page_count,
        "tags": list(a.tags) if a.tags else [],
        "image_urls": list(a.image_urls) if a.image_urls else [],
        "publish_date": a.publish_date,
        "is_r18": bool(a.is_r18),
        # pixiv 官方 AI 判定 (1=非AI, 2=AI, 0=未知): 查询页据此隐藏 AI 卡片
        "ai_type": int(getattr(a, "ai_type", 0) or 0),
        "author_name": getattr(author, "name", None) or getattr(a, "author_name", None),
        "pixiv_url": f"https://www.pixiv.net/artworks/{a.artwork_id}",
    }


def _author_to_dict(a) -> "dict | None":
    if a is None:
        return None
    return {
        "author_id": a.author_id,
        "name": a.name,
        "avatar_url": a.avatar_url,
        "followers": a.followers,
        "following": a.following,
        "twitter": a.twitter,
        "bio": a.bio,
        "pixiv_url": a.pixiv_url or f"https://www.pixiv.net/users/{a.author_id}",
        # 名下作品总数  「共 N 件 · 换一批」用; None = 拿不到总数 (DOM 兜底)
        "works_total": getattr(a, "works_total", None),
    }


def _serialize_search(res: dict) -> dict:
    typ = res.get("type")
    if typ == "artwork":
        art = _art_to_dict(res.get("artwork"))
        auth = _author_to_dict(res.get("author"))
        # _execute_locked 把 author 作为独立键返回(没挂到 artwork.author slot),
        # 这里补齐 author_name, 否则作品卡作者名显示为空
        if art and auth and not art.get("author_name"):
            art["author_name"] = auth["name"]
        return {
            "type": "artwork",
            "artwork": art,
            "author": auth,
            "related_works": [_art_to_dict(w) for w in (res.get("related_works") or [])],
        }
    if typ == "author":
        return {
            "type": "author",
            "author": _author_to_dict(res.get("author")),
            "works": [_art_to_dict(w) for w in (res.get("works") or [])],
        }
    if typ == "keyword_works":
        return {
            "type": "keyword_works",
            "keyword": res.get("keyword", ""),
            "works": [_art_to_dict(w) for w in (res.get("works") or [])],
        }
    if typ == "keyword_authors":
        return {
            "type": "keyword_authors",
            "keyword": res.get("keyword", ""),
            "authors": [_author_to_dict(a) for a in (res.get("authors") or [])],
        }
    return {
        "type": "keyword",
        "keyword": res.get("keyword", ""),
        "related_authors": [_author_to_dict(a) for a in (res.get("related_authors") or [])],
        "works": [_art_to_dict(w) for w in (res.get("works") or [])],
    }


def _attach_local_status(db, res: dict) -> dict:
    """给搜索结果的作品补上本地状态。

    搜索结果来自 pixiv 实时抓取, 天然不含本地信息 —— 不补的话前端一律显示
    「📁 无本地文件」, 已入库的作品还会显示可点的「加入清单」, 点了才被告知
    「已下载完成」。补 local_path(首个本地文件相对路径) 与 dl_state
    (downloaded/in_queue/partial/none), 前端据此直接渲染
    「✓ 已入库 / ⏳ 已在下载列表 / ⬇ 补下缺失页」。
    """
    arts: list = []
    for key in ("artwork", "works", "related_works"):
        v = res.get(key)
        if isinstance(v, dict):
            arts.append(v)
        elif isinstance(v, list):
            arts.extend(x for x in v if isinstance(x, dict))
    aids = [str(a["artwork_id"]) for a in arts if a.get("artwork_id")]
    if not aids:
        return res
    try:
        paths = db.get_first_local_paths(aids)
        states = db.artwork_download_states(aids)
    except Exception:
        return res          # 本地状态查询失败不影响搜索本身
    for a in arts:
        aid = str(a.get("artwork_id") or "")
        if not aid:
            continue
        a["local_path"] = paths.get(aid)
        a["dl_state"] = states.get(aid, "none")
    return res


# =============================================================
# 查询页「没输入内容时显示一批推荐」(两个来源可切换)
# 🏆 排行榜 / ✨ 个性化推荐 —— 见 GET /api/search/feed
# =============================================================
_FEED_TTL = 600.0          # 推荐内容缓存 10 分钟: 来回切 tab 不该反复打 pixiv
_feed_cache: dict = {}     # kind -> (ts, list[ArtworkInfo])
_ai_fill_cache: dict = {}  # artwork_id -> ai_type (本进程内累积, 免反复联网问)
_feed_lock = threading.Lock()
_AI_MISS = object()        # 哨兵: "没问过" —— 跟"问过了, 结果是 0"必须能区分开


def _feed_ai_types(db, works, *, want: bool, get_feed_session) -> int:
    """把推荐结果的 AI 判定补齐, 返回"本次实际联网问了几条"。

    **为什么非得补**: 排行榜接口 (ranking.php) 的返回体里**没有 aiType**(逐字段实测
    确认), 不补的话「隐藏 AI 作品」对排行榜完全失效 —— 而用户最在意的就是别看到 AI。
    个性化推荐 (discovery) 自带 aiType, 所以那个来源一条都不用问。

    三档来源, 一次比一次贵, 能用便宜的就别用贵的:
      ① ArtworkInfo.ai_type 已带值 (discovery)
      ② 本进程缓存 / 本地图库已回填的 ai_type
      ③ 联网问 pixiv —— **只有 want=True 才走** (前端开着「隐藏 AI 作品」时才值得花
         这个成本; 用户没开过滤时一个额外请求都不该发)

    ⚠ 判"问过没有"必须用哨兵而不是真值判断: pixiv 对老作品返回的就是 **0**,
    拿 `if not ai` 当"还没问过"会导致这批老作品**每次开页面都被重问一遍**
    (实测 discovery 那 10 条里就有 2 条是这样, 每次固定多花 2 个请求)。
    """
    from concurrent.futures import ThreadPoolExecutor

    pending: list = []
    for w in works:
        aid = str(w.artwork_id)
        if int(getattr(w, "ai_type", 0) or 0) in (1, 2):
            continue                                  # ① 接口自带
        hit = _ai_fill_cache.get(aid, _AI_MISS)
        if hit is _AI_MISS:                           # ② 本地图库已知
            try:
                md = db.get_artwork_metadata(aid)
            except Exception:
                md = None
            if md is not None and md.get("ai_type") is not None:
                hit = int(md["ai_type"])              # 0 也是"回填过了"的确定结论
                _ai_fill_cache[aid] = hit
        if hit is not _AI_MISS:
            w.ai_type = hit
        elif want:
            pending.append(w)                         # ③ 待联网
        # want=False 时**不写缓存**: 没问过就别假装知道, 免得挡住以后图库回填的结果
    if not pending:
        return 0

    sess = get_feed_session()
    if sess is None:
        return 0            # 没登录/没 cookies → 保持「未知按非 AI」, 不报错也不空等

    from core.search_client import http_fetch_illust

    def _one(w):
        try:
            art = http_fetch_illust(sess, str(w.artwork_id), timeout=12.0)
            return w, int(getattr(art, "ai_type", 0) or 0)
        except Exception:
            return w, None          # 单条失败不影响其余 (删除/权限/网络都能容错)

    # 6 路并发: 约 24 条约 2s 问完 (实测 2022ms); 再高容易触发 pixiv 限速
    with ThreadPoolExecutor(max_workers=6) as ex:
        for w, at in ex.map(_one, pending):
            if at is None:
                continue            # 问失败不入缓存 → 下次还有机会问对
            w.ai_type = at
            _ai_fill_cache[str(w.artwork_id)] = at   # 含 0: 问过就是问过
    return len(pending)


def register(
    app: Flask,
    *,
    get_db,
    get_search_client,
    reset_search_client,
    get_pages_session,
    get_feed_session,
):
    """注册网络查询接口，保留作品详情和推荐各自的会话入口。"""
    @app.route("/api/search")
    def api_search():
        q = request.args.get("q", "").strip()
        if not q:
            return jsonify({"status": "error", "text": "搜索内容为空"}), 400
        scope = (request.args.get("scope", "") or "").strip()  # 'artwork' | 'author' | ''=auto
        # offset  作者结果里作品列表的「换一批」起点 (默认 0 = 最新一批)
        try:
            offset = max(0, int(request.args.get("offset", 0) or 0))
        except (TypeError, ValueError):
            offset = 0
        try:
            sc = get_search_client()
            pq = parse_input(q)
            if scope in ('artwork', 'author'):
                res = _serialize_search(sc.execute_scoped(pq, scope, offset=offset))
            else:
                res = _serialize_search(sc.execute(pq))
            # 补本地状态: 前端据此显示「已入库/已在下载列表/补下缺失页」与本地路径
            with get_db() as db:
                res = _attach_local_status(db, res)
            res["status"] = "ok"
            res["parsed"] = q
            res["works_offset"] = offset      # 作者作品列表本批起点 (前端算页数/按钮态)
            return jsonify(res)
        except (ArtworkNotFoundError, AuthorNotFoundError) as e:
            return jsonify({"status": "not_found", "text": str(e)}), 404
        except Exception as e:
            # 共享 driver 会话可能已损坏(崩溃/超时), 丢弃重建, 下次查询自愈
            reset_search_client()
            tb = str(e).splitlines()[0] if str(e) else repr(e)
            return jsonify({"status": "error",
                            "text": f"查询出错: {tb}\n(若提示登录问题, 请到设置页重新登录)"}), 500

    @app.route("/api/artwork/<artwork_id>/pages")
    def api_artwork_pages(artwork_id: str):
        """某作品的「全部页 URL + 库内页状态」—— 查询页大图预览 / 按页下载用。

        只读接口, 不起浏览器。错误映射 (前端要能区分「没登录」与「请求失败」):
          未登录 → **200 + {"status":"need_login"}** (不要 401);
          作品不存在 → 404; 登录态失效/取页失败 → 502。
        `low` = urls.regular (弹窗默认先显示它), `high` = urls.original (点「显示原图」才用)。
        前端**一律走既有 /api/img?url= 代理**取图 —— i.pximg.net 不带 Referer 会 403。
        合并库内页状态: 已入库 → 该页 status 取 pages 表 (PSt 常量, 缺行 = 'none'); 未入库 → 全 'none'。"""
        aid = str(artwork_id or "").strip()
        if not aid.isdigit():
            return jsonify({"status": "error", "text": "作品 ID 无效"}), 400
        sess = get_pages_session()
        if sess is None:
            return jsonify({"status": "need_login",
                            "text": "需要先在设置页登录 pixiv 才能查看原图 / 下载"}), 200
        from core.search_client import http_fetch_illust, http_fetch_illust_pages
        try:
            info = http_fetch_illust(sess, aid)
            raw_pages = http_fetch_illust_pages(sess, aid)
        except ArtworkNotFoundError as e:
            return jsonify({"status": "not_found", "text": str(e)}), 404
        except PermissionError as e:
            return jsonify({"status": "error", "text": str(e)}), 502
        except Exception as e:
            tb = str(e).splitlines()[0] if str(e) else repr(e)
            return jsonify({"status": "error", "text": f"获取页列表失败: {tb}"}), 502

        in_lib = False
        local: dict = {}
        with get_db() as db:
            meta = db.get_artwork_metadata(aid)
            in_lib = bool(meta and meta.get("trashed_at") is None)
            for r in db.conn.execute(
                    "SELECT page_num, status FROM pages "
                    "WHERE artwork_id=? AND trashed_at IS NULL", (aid,)).fetchall():
                local[int(r[0])] = int(r[1] or 0)

        total = int(getattr(info, "page_count", 0) or len(raw_pages))
        pages = []
        for p in raw_pages:
            pn = int(p["page_num"])
            pages.append({
                "page_num": pn,
                "low": p["regular"],
                "high": p["original"],
                # small/thumb 给「缩略图多选条」用 (整条几十格全用 regular 太费流量)
                "small": p["small"],
                "thumb": p["thumb"],
                "width": p["width"],
                "height": p["height"],
                "status": (local.get(pn, "none") if in_lib else "none"),
                "is_extra": bool(total > 0 and pn >= total),
            })
        author = getattr(info, "author", None)
        return jsonify({
            "status": "ok",
            "in_library": in_lib,
            "artwork": {
                "artwork_id": aid,
                "title": getattr(info, "title", "") or "",
                "author_id": getattr(info, "author_id", None),
                "author_name": (getattr(author, "name", None)
                                or getattr(info, "author_name", None) or ""),
                "page_count": total,
                "is_r18": bool(getattr(info, "is_r18", False)),
                "illust_type": str(getattr(getattr(info, "illust_type", ""), "value",
                                          getattr(info, "illust_type", "")) or ""),
            },
            "pages": pages,
        })

    @app.route("/api/search/feed")
    def api_search_feed():
        """查询页没输入内容时显示的推荐批次 (, 两个来源可切换)。

        kind=ranking   🏆 pixiv 日榜 (内容确定, 不依赖个性化)
        kind=discovery ✨ pixiv 个性化推荐 (按浏览/收藏记录算, 需登录)

        hide_ai=1 表示前端开着「隐藏 AI 作品」。**它只影响"要不要为排行榜联网补
        aiType"这一个成本决策** —— 响应永远带 ai_type 字段, 由前端统一过滤,
        这样用户拨开关能就地重渲染, 不必再请求一次。
        """
        from core.search_client import FEED_KINDS
        kind = (request.args.get("kind", "ranking") or "ranking").strip()
        if kind not in FEED_KINDS:
            kind = "ranking"
        hide_ai = (request.args.get("hide_ai", "0") or "0") != "0"

        now = time.time()
        with _feed_lock:
            hit = _feed_cache.get(kind)
        if hit and now - hit[0] < _FEED_TTL:
            works = list(hit[1])
        else:
            try:
                sc = get_search_client()
                works = (sc.search_discovery() if kind == "discovery"
                         else sc.search_ranking())
            except Exception as e:
                # 共享 driver 可能已损坏 → 丢弃重建, 与 /api/search 同一套自愈
                reset_search_client()
                tb = str(e).splitlines()[0] if str(e) else repr(e)
                return jsonify({"status": "error",
                                "text": f"取推荐失败: {tb}\n"
                                        f"(「为你推荐」需要登录；可切回「排行榜」)"}), 502
            if not works:
                return jsonify({"status": "error", "text": "没取到推荐内容, 稍后再试"}), 502
            # 缓存的就是这批 ArtworkInfo 对象本身 —— 后面补到的 aiType 会留在对象上,
            # 下次开页面直接命中, 不必重新联网 (这是刻意的, 不是副作用)
            with _feed_lock:
                _feed_cache[kind] = (now, list(works))
            works = list(works)

        filled = 0
        try:
            with get_db() as db:
                filled = _feed_ai_types(
                    db, works, want=hide_ai, get_feed_session=get_feed_session,
                )
                res = {"type": "feed", "kind": kind,
                       "works": [_art_to_dict(w) for w in works]}
                res = _attach_local_status(db, res)
        except Exception as e:
            # AI 判定/本地状态补不上不该让整个推荐挂掉 —— 照旧把作品给出去
            tb = str(e).splitlines()[0] if str(e) else repr(e)
            res = {"type": "feed", "kind": kind,
                   "works": [_art_to_dict(w) for w in works]}
            res["warn"] = tb
        res["status"] = "ok"
        res["ai_filled"] = filled        # 本次为 AI 判定联网问了几条 (0 = 没花成本)
        return jsonify(res)
