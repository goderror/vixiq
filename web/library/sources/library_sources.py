"""识别作品来源网址、设置来源并提供共用的网址解析函数。"""
from __future__ import annotations

import re

from flask import jsonify, request

from utils import audit_log
from web.library.library_services import LibraryServices


def register(app, services: LibraryServices):
    # ---- 来源治理: 记录/解析来源 URL → 归类; 无 URL 才进反搜 (2026-09-10 方案) ----
    _SOURCE_SITES = {
        "pixiv": ("pixiv", "Pixiv 插画站"),
        "twitter": ("twitter", "X / Twitter"),
        "bili": ("bili", "bilibili"),
        "ggac": ("ggac", "GGAC 专业画师社区"),
        "danbooru": ("danbooru", "Danbooru 图站"),
        "saucenao": ("saucenao", "SauceNAO 识图站"),
        "artstation": ("artstation", "ArtStation 作品集"),
        "deviantart": ("deviantart", "DeviantArt 图站"),
        "niconico": ("niconico", "Nico静画"),
        "skeb": ("skeb", "Skeb 约稿"),
        "yandere": ("yandere", "yande.re"),
        "konachan": ("konachan", "Konachan"),
        "gelbooru": ("gelbooru", "Gelbooru"),
        "sankaku": ("sankaku", "Sankaku Channel"),
        "safebooru": ("safebooru", "Safebooru"),
        "zerochan": ("zerochan", "Zerochan"),
        "animepictures": ("animepictures", "Anime-Pictures"),
        "drawr": ("drawr", "drawr"),
        "shutterstock": ("shutterstock", "Shutterstock"),
        "mangadex": ("mangadex", "MangaDex"),
        "fakku": ("fakku", "FAKKU"),
        "kemono": ("kemono", "Kemono"),
        "nhentai": ("nhentai", "nHentai"),
        "ehentai": ("ehentai", "E-Hentai"),
        "bcy": ("bcy", "bcy.net"),
        "medibang": ("medibang", "MediBang"),
        "portalgraphics": ("portalgraphics", "PortalGraphics"),
        "madokami": ("madokami", "Madokami"),
        "doujinshi": ("doujinshi", "DoujinshiDB"),
        "2dmarket": ("2dmarket", "2D-Market"),
    }
    # 域名白名单: 站点键 → URL host 片段 (供 _classify_url 归类, 不提取作品 ID)
    _SOURCE_HOSTS = {
        "twitter": ("twitter.com", "x.com"),
        "bili": ("bilibili.com", "b23.tv"),
        "ggac": ("ggac.com",),
        "danbooru": ("danbooru.com", "donmai.us"),
        "saucenao": ("saucenao.com",),
        "artstation": ("artstation.com",),
        "deviantart": ("deviantart.com",),
        "niconico": ("nicovideo.jp",),
        "skeb": ("skeb.jp",),
        "yandere": ("yande.re",),
        "konachan": ("konachan.com", "konachan.net"),
        "gelbooru": ("gelbooru.com",),
        "sankaku": ("sankakucomplex.com",),
        "safebooru": ("safebooru.org",),
        "zerochan": ("zerochan.net",),
        "animepictures": ("anime-pictures.net",),
        "drawr": ("drawr.net",),
        "shutterstock": ("shutterstock.com",),
        "mangadex": ("mangadex.org",),
        "fakku": ("fakku.net",),
        "kemono": ("kemono.party",),
        "nhentai": ("nhentai.net",),
        "ehentai": ("e-hentai.org",),
        "bcy": ("bcy.net",),
        "medibang": ("medibang.com",),
        "portalgraphics": ("portalgraphics.net",),
        "madokami": ("madokami.com",),
        "doujinshi": ("doujinshi.org",),
        "2dmarket": ("2d-market.com",),
    }

    def _classify_url(url: str) -> "dict | None":
        """解析来源 URL → {site, label, artwork_id?, handle?, note}；无法识别返回 None。
        pixiv 优先提取作品页/作者页 ID, 其余站点只归类不推断作品 ID;
        画师主页 URL (artstation/twitter/skeb/deviantart/ggac 等) 顺带提取账号 handle,
        供 source-set 自动落 source_author。"""
        if not url:
            return None
        u = str(url).strip().lower()
        note = ""
        if "pixiv.net" in u:
            m = re.search(r"pixiv\.net/(?:[a-z]{2}/)?artworks/(\d+)", u)
            if m:
                return {"site": "pixiv", "label": "Pixiv 插画站",
                        "artwork_id": m.group(1), "note": "作品页"}
            m2 = re.search(r"pixiv\.net/(?:[a-z]{2}/)?users/(\d+)", u)
            if m2:
                return {"site": "pixiv", "label": "Pixiv 插画站",
                        "artwork_id": None, "handle": m2.group(1), "note": "作者主页"}
            return {"site": "pixiv", "label": "Pixiv 插画站",
                    "artwork_id": None, "note": "站点页面"}
        # 画师主页/账号 URL → 域名后第一段即账号 (排除非账号路径段, 如 artstation.com/artwork/…)
        _HANDLE_HOSTS = {"artstation.com", "twitter.com", "x.com", "skeb.jp",
                         "deviantart.com", "ggac.com"}
        _NON_HANDLE_SEG = {"artwork", "artworks", "posts", "post", "view", "users",
                           "user", "u", "artist", "authors", "profile", "art",
                           "home", "settings", "gallery", "projects", "store", "status",
                           "search", "explore", "login", "signup", "about", "jobs",
                           "work", "feed", "portfolio", "prints", "subscriptions",
                           "video", "space", "opus", "notifications", "messages"}
        for key in _SOURCE_SITES:
            if key == "pixiv":
                continue
            for host in _SOURCE_HOSTS.get(key, ()):
                if host not in u:
                    continue
                seg = ""
                m = re.match(r"https?://[^/]+/(?:@)?([^/?#]+)", u)
                if m:
                    seg = m.group(1).strip("/").lower()
                if host in _HANDLE_HOSTS and seg and seg not in _NON_HANDLE_SEG:
                    return {"site": key, "label": _SOURCE_SITES[key][1],
                            "artwork_id": None, "handle": seg, "note": ""}
                return {"site": key, "label": _SOURCE_SITES[key][1],
                        "artwork_id": None, "note": ""}
        if "http://" in u or "https://" in u:
            return None  # 是 URL 但站点未知
        return None

    @app.route("/api/library/source-detect")
    def api_library_source_detect():
        """检测作品来源 URL: 有 URL → 解析归类; 无 → 提示进反搜。"""
        aid = str(request.args.get("artwork_id") or "")
        if not aid:
            return jsonify({"status": "error", "error": "缺少 artwork_id"}), 400
        with services.db() as db:
            row = db.conn.execute(
                "SELECT source, source_url FROM artworks WHERE artwork_id=?",
                (aid,)).fetchone()
        if row is None:
            return jsonify({"status": "error", "error": "作品不存在"}), 404
        url = (row["source_url"] or "").strip() if row["source_url"] else ""
        return jsonify({
            "artwork_id": aid,
            "source": row["source"] or "pixiv",
            "has_url": bool(url),
            "url": url,
            "detected": _classify_url(url) if url else None,
        })

    @app.route("/api/library/source-set", methods=["POST"])
    def api_library_source_set():
        """保存来源 URL（可选同时写 source 归类）。校验 source 必须是已知站点键。
        可选 author_name/author_id: 反搜确认当场把作者建库并关联作品
        (仅当作品尚无作者或作者为 local_ 本地作者时, 不覆盖已有 pixiv 作者)。"""
        data = request.get_json(silent=True) or {}
        aid = str(data.get("artwork_id") or "")
        if not aid:
            return jsonify({"status": "error", "error": "缺少 artwork_id"}), 400
        fields = {}
        url = str(data.get("source_url") or "").strip()
        if url:
            fields["source_url"] = url
        src = str(data.get("source") or "").strip()
        if src:
            if src not in _SOURCE_SITES and src not in ("other", "pixiv"):
                return jsonify({"status": "error",
                                "error": f"未知来源站点: {src}"}), 400
            fields["source"] = src
        sa = str(data.get("source_author") or "").strip()
        if sa:
            fields["source_author"] = sa
        # URL 里带画师账号 (画师主页链接) → 自动落 source_author (只增不覆盖, 用户未显式给时)
        if url and not sa:
            det = _classify_url(url)
            if det and det.get("handle"):
                with services.db() as db:
                    cur = db.get_artwork_metadata(aid) or {}
                    if not str(cur.get("source_author") or "").strip():
                        fields.setdefault("source_author", str(det["handle"]))
        # 只带作者信息(无来源字段)也应允许 —— 用于把拆出来的图重新挂回作者
        # (拆分后想改回作者, 却因 fields 为空被 400 挡掉)
        _aid_in = str(data.get("author_id") or "").strip()
        _aname_in = str(data.get("author_name") or "").strip()
        if not fields and not (_aid_in or _aname_in):
            return jsonify({"status": "error", "error": "没有可写入的字段"}), 400
        author_id_out = None
        _rk: list = []
        with services.db() as db:
            if fields:                    # 只给作者时 fields 为空, 跳过来源字段更新
                db.update_artwork(aid, **fields)
            # 反搜确认附带作者信息: 建作者记录 + 关联到作品
            a_id = str(data.get("author_id") or "").strip()
            a_name = str(data.get("author_name") or "").strip()
            if a_id or a_name:
                cur = db.get_artwork_metadata(aid)
                existing = (cur or {}).get("author_id") or ""
                # 安全: 已有 pixiv 作者不覆盖; 仅空作者或本地作者时可补
                if not existing or str(existing).startswith("local_"):
                    target_id = None
                    if a_id and a_id.isdigit():
                        if a_name:
                            db.upsert_author(a_id, a_name)
                        target_id = a_id
                    elif a_name:
                        # 外来源作者: 用「站点 + 账号」当身份 (账号稳定, 显示名只是名字),
                        # 同一个人不会因为"显示名/账号/改名"被拆成两条作者记录
                        _site = fields.get("source") or (cur or {}).get("source") or ""
                        _hd = (fields.get("source_author")
                               or (cur or {}).get("source_author") or "")
                        target_id = db.create_or_get_local_author(
                            a_name, source=str(_site), handle=str(_hd))
                    if target_id:
                        db.set_artworks_author([aid], target_id)
                        author_id_out = target_id
            # 来源一确认就顺带纠正身份: 合并产物一旦被标明是外部来源
            # (推特/ArtStation/…), 主键与标题就该从 merged_xxx 变成 ext_ 语义, 不能一直背着
            # 「合并」身份。只动 merged_ 前缀的作品, 纯 pixiv 合并产物不受影响。
            if fields.get("source") or fields.get("source_url"):
                try:
                    _rk = db.reidentify_merged_external(only_aid=aid)
                except Exception:
                    _rk = []
        resp = {"status": "ok", "updated": fields}
        if author_id_out:
            resp["author_id"] = author_id_out
        if _rk:
            # ID 变了 → 告诉前端新主键, 否则它还在按旧 ID 发后续请求
            resp["reidentified"] = [{"old": o, "new": n} for o, n in _rk]
            resp["artwork_id"] = _rk[-1][1]
        _parts = []
        if "source_url" in fields:
            _parts.append(f"来源URL={fields['source_url']}")
        if "source" in fields:
            _parts.append(f"来源={fields['source']}")
        if "source_author" in fields:
            _parts.append(f"来源作者={fields['source_author']}")
        if author_id_out:
            _parts.append(f"作者→{author_id_out}")
        audit_log.record("update", "标注来源",
                         f"{services.labels_inline([aid])}：" + "，".join(_parts), 1, ids=[aid])
        return jsonify(resp)

    return _classify_url
