# -*- coding: utf-8 -*-
"""作者操作端点：关注/取消关注、关注状态查询与本地可见性等即时动作。"""

from __future__ import annotations

from web.library.library_services import LibraryServices
import re
import json
from flask import jsonify, request
from core.search_client import PixivWebActionError
from utils import audit_log


def register(app, services: LibraryServices, *,
    _load_account,
    _pixiv_http_session,
    _reporter,
    mark_dirty,
    web_follow,
    web_follow_state,
    web_unfollow,
) -> None:
    def _follow_account_key() -> str:
        try:
            return str((_load_account() or {}).get("user_id") or "local")
        except Exception:
            return "local"

    def _follow_cache_get(author_ids, account=None) -> dict:
        ids = sorted({str(x).strip() for x in (author_ids or [])
                      if str(x).strip().isdigit()})[:500]
        if not ids:
            return {}
        acc = account or _follow_account_key()
        out = {}
        try:
            with services.db() as db:
                for i in range(0, len(ids), 400):
                    chunk = ids[i:i + 400]
                    ph = ",".join("?" * len(chunk))
                    for r in db.conn.execute(
                            f"SELECT author_id, followed, checked_at "
                            f"  FROM author_follow_state "
                            f" WHERE account_id=? AND author_id IN ({ph})",
                            [acc] + chunk):
                        out[str(r["author_id"])] = {
                            "state": "followed" if int(r["followed"]) else "not_followed",
                            "checked_at": str(r["checked_at"] or ""),
                        }
        except Exception:
            return {}
        return out

    def _follow_cache_set(author_id, followed, account=None) -> None:
        aid = str(author_id or "").strip()
        if not aid.isdigit():
            return
        acc = account or _follow_account_key()
        try:
            with services.db() as db:
                db.set_author_follow_state(acc, aid, followed)
        except Exception:
            pass

    @app.route("/api/authors/follow-state")
    def api_authors_follow_state():
        """批量读取当前 Pixiv 账号下已确认的关注状态 (只读缓存, 不联网)。"""
        ids = str(request.args.get("ids") or "").split(",")
        return jsonify({"ok": True, "account": _follow_account_key(),
                        "items": _follow_cache_get(ids)})

    @app.route("/api/library/author-follow-targets")
    def api_library_author_follow_targets():
        """全库可核对的 pixiv 作者 (纯数字 ID), 供「刷新全部作者状态」分批使用。"""
        with services.db() as db:
            rows = db.conn.execute(
                "SELECT author_id FROM authors "
                " WHERE author_id GLOB '[0-9]*' "
                "   AND author_id NOT GLOB '*[^0-9]*' "
                " ORDER BY author_id").fetchall()
        ids = [str(r["author_id"]) for r in rows]
        return jsonify({"ok": True, "total": len(ids), "ids": ids,
                        "account": _follow_account_key()})

    @app.route("/api/library/author-delete", methods=["POST"])
    def api_library_author_delete():
        """批量删除作者记录 (只删作者行, 不删图片/作品, 不联动 pixiv 取关)。

        有作品、回收站记录或壁纸引用依赖的作者必须跳过并说明原因, 由用户先处理。
        """
        data = request.get_json(silent=True) or {}
        ids = [str(x).strip() for x in (data.get("author_ids") or [])
               if str(x).strip()]
        deleted, skipped = [], []
        with services.db() as db:
            for aid in ids:
                row = db.conn.execute(
                    "SELECT author_id FROM authors WHERE author_id=?", (aid,)).fetchone()
                if not row:
                    skipped.append({"author_id": aid, "reason": "作者不存在"})
                    continue
                works = int(db.conn.execute(
                    "SELECT COUNT(*) FROM artworks WHERE author_id=?", (aid,)).fetchone()[0])
                trash = int(db.conn.execute(
                    "SELECT COUNT(*) FROM artworks WHERE author_id=? AND trashed_at IS NOT NULL",
                    (aid,)).fetchone()[0])
                wall = int(db.conn.execute(
                    "SELECT COUNT(*) FROM wallpaper_files WHERE artwork_id IN "
                    "(SELECT artwork_id FROM artworks WHERE author_id=?)", (aid,)).fetchone()[0])
                lib = int(db.conn.execute(
                    "SELECT COUNT(*) FROM wallpaper_library_entries WHERE "
                    "source_artwork_id IN (SELECT artwork_id FROM artworks WHERE author_id=?) "
                    "   OR owner_artwork_id IN (SELECT artwork_id FROM artworks WHERE author_id=?)",
                    (aid, aid)).fetchone()[0])
                if works or trash or wall or lib:
                    bits = []
                    if works:
                        bits.append(f"{works} 个作品")
                    if trash:
                        bits.append(f"{trash} 个回收站作品")
                    if wall or lib:
                        bits.append(f"{wall + lib} 条壁纸引用")
                    skipped.append({"author_id": aid,
                                    "reason": "存在依赖：" + "、".join(bits)})
                    continue
                db.delete_author_row(aid)
                deleted.append(aid)
            db.conn.commit()
        return jsonify({"ok": True, "deleted": deleted, "skipped": skipped})

    def _pixiv_user_id_from_url(url: str):
        """只接受归属明确的 Pixiv 用户主页, 返回规范十进制 ID; 其余返回 None。"""
        try:
            from urllib.parse import urlparse
            u = urlparse(str(url or "").strip())
            if u.scheme.lower() not in ("http", "https"):
                return None
            host = (u.hostname or "").lower()
            if host not in ("pixiv.net", "www.pixiv.net"):
                return None
            m = re.match(r"^/(?:[a-z]{2}/)?users/(\d+)/?(?:/.*)?$",
                         u.path or "", re.IGNORECASE)
            if not m:
                return None
            return str(int(m.group(1)))
        except Exception:
            return None

    @app.route("/api/library/author-add", methods=["POST"])
    def api_library_author_add():
        """添加作者: Pixiv 数字 ID / 合法 Pixiv 主页 / 本地作者名。

        Pixiv ID 先规范十进制再去重; 链接只认 pixiv.net 的用户主页 (含 /en/users/ 变体);
        本地作者沿用 ``ensure_local_author`` 建档, 同名可独立存在。
        """
        data = request.get_json(silent=True) or {}
        raw_id = str(data.get("author_id") or "").strip()
        raw_url = str(data.get("url") or "").strip()
        raw_name = str(data.get("name") or "").strip()
        aid = ""
        ref_url = ""
        if raw_url:
            if "://" in raw_url or "users/" in raw_url.lower():
                aid = _pixiv_user_id_from_url(raw_url) or ""
                if not aid:
                    return jsonify({"ok": False,
                                    "error": "只接受 pixiv.net 的作者主页链接"}), 400
                ref_url = raw_url
            else:
                return jsonify({"ok": False, "error": "作者主页链接格式无效"}), 400
        if raw_id:
            if raw_id.isdigit():
                nid = str(int(raw_id))
                if nid == "0":
                    return jsonify({"ok": False, "error": "作者 ID 无效"}), 400
                if aid and aid != nid:
                    return jsonify({"ok": False,
                                    "error": "作者 ID 与主页链接不一致"}), 400
                aid = nid
            elif "://" in raw_id or "users/" in raw_id.lower():
                parsed = _pixiv_user_id_from_url(raw_id)
                if not parsed:
                    return jsonify({"ok": False,
                                    "error": "只接受 pixiv.net 的作者主页链接"}), 400
                if aid and aid != parsed:
                    return jsonify({"ok": False,
                                    "error": "作者 ID 与主页链接不一致"}), 400
                aid = parsed
            else:
                raw_name = raw_name or raw_id
        if not aid:
            name = raw_name or raw_id or raw_url
            if not name:
                return jsonify({"ok": False,
                                "error": "请输入 Pixiv 作者 ID、主页链接或本地作者名"}), 400
            if len(name) > 80:
                return jsonify({"ok": False, "error": "作者名过长"}), 400
            with services.db() as db:
                new_id = db.ensure_local_author(name, force_new=True)
                row = db.get_author(new_id) or {}
            return jsonify({"ok": True, "author": {
                "author_id": new_id, "name": row.get("name") or name,
                "local": True, "created": True}})
        canonical = f"https://www.pixiv.net/users/{aid}"
        with services.db() as db:
            if db.conn.execute("SELECT 1 FROM authors WHERE author_id=?",
                               (aid,)).fetchone():
                return jsonify({"ok": False, "error": f"作者 ID {aid} 已存在"}), 409
            rows = db.conn.execute(
                "SELECT author_id, pixiv_url, urls_json FROM authors").fetchall()
            for r in rows:
                links = [str(r["pixiv_url"] or "")]
                try:
                    links += [str(x.get("url") if isinstance(x, dict) else x)
                              for x in json.loads(r["urls_json"] or "[]")]
                except Exception:
                    pass
                if any(_pixiv_user_id_from_url(x) == aid for x in links if x):
                    return jsonify({"ok": False,
                                    "error": f"该 Pixiv 主页已绑定作者 {r['author_id']}"}), 409
                if ref_url and str(r["pixiv_url"] or "").strip().rstrip("/") == ref_url.rstrip("/"):
                    return jsonify({"ok": False,
                                    "error": f"该主页已绑定作者 {r['author_id']}"}), 409
            name = raw_name or aid
            db.upsert_author(aid, name, pixiv_url=canonical)
            db.conn.commit()
        return jsonify({"ok": True, "author": {"author_id": aid, "name": name,
                                               "local": False}})

    @app.route("/api/pixiv/follow-status")
    def api_pixiv_follow_status():
        """查是否已关注某位 pixiv 作者（纯读，按钮回显用）。

        账号在请求开始时固定: 中途换号/退出时丢弃回包, 不把结果写进新账号缓存。
        """
        aid = str(request.args.get("author_id") or "").strip()
        if not aid.isdigit():
            return jsonify({"ok": False, "error": "只有 pixiv 作者（纯数字 ID）能关注"}), 400
        account = _follow_account_key()
        expected = str(request.args.get("account") or "").strip() or account
        if expected != account:
            return jsonify({"ok": False, "account": account, "account_changed": True,
                            "error": "账号已切换，未查询"}), 409
        sess = _pixiv_http_session()
        if sess is None:
            return jsonify({"ok": False, "account": account,
                            "error": "未登录 pixiv（到设置页登录后再试）"}), 400
        if _follow_account_key() != expected:
            return jsonify({"ok": False, "account": _follow_account_key(),
                            "account_changed": True,
                            "error": "账号已切换，未查询"}), 409
        try:
            followed = web_follow_state(sess, aid)
        except PixivWebActionError as e:
            return jsonify({"ok": False, "account": account,
                            "error": str(e),
                            "cached": _follow_cache_get([aid], account=account).get(aid)}), 502
        if _follow_account_key() != expected:
            return jsonify({"ok": False, "account": _follow_account_key(),
                            "account_changed": True,
                            "error": "账号已切换，查询结果未保存"}), 409
        _follow_cache_set(aid, followed, account=account)
        return jsonify({"ok": True, "author_id": aid, "followed": followed,
                        "account": account})

    @app.route("/api/pixiv/follow", methods=["POST"])
    def api_pixiv_follow():
        """关注 / 取关某位 pixiv 作者。

        body: {"author_id": "...", "follow": true|false, "private"?: bool,
               "account"?: "确认时的账号"}。
        follow 不传 = 按当前状态取反（前端一个按钮来回切）。
        远程写入前核对预期账号与实际会话; 换号后不向新账号发旧批次的写请求。
        """
        data = request.get_json(silent=True) or {}
        aid = str(data.get("author_id") or "").strip()
        if not aid.isdigit():
            return jsonify({"ok": False, "error": "只有 pixiv 作者（纯数字 ID）能关注"}), 400
        account = _follow_account_key()
        expected = str(data.get("account") or "").strip() or account
        if expected != account:
            return jsonify({"ok": False, "account": account, "account_changed": True,
                            "error": "账号已切换，未执行"}), 409
        sess = _pixiv_http_session()
        if sess is None:
            return jsonify({"ok": False, "account": account,
                            "error": "未登录 pixiv（到设置页登录后再关注）"}), 400
        if _follow_account_key() != expected:
            return jsonify({"ok": False, "account": _follow_account_key(),
                            "account_changed": True,
                            "error": "账号已切换，未执行"}), 409
        try:
            want = data.get("follow")
            if want is None:
                want = not web_follow_state(sess, aid)
            want = bool(want)
            if _follow_account_key() != expected:
                return jsonify({"ok": False, "account": _follow_account_key(),
                                "account_changed": True,
                                "error": "账号已切换，未执行"}), 409
            if want:
                web_follow(sess, aid, private=bool(data.get("private")))
            else:
                web_unfollow(sess, aid)
        except PixivWebActionError as e:
            return jsonify({"ok": False, "account": account, "error": str(e)}), 502
        who = aid
        try:
            with services.db() as db:
                who = str((db.get_author(aid) or {}).get("name") or aid)
        except Exception:
            pass
        _follow_cache_set(aid, want, account=expected)
        audit_log.record("update", "关注 pixiv 作者",
                         f"{'已关注' if want else '已取关'} {who}（{aid}）", 1)
        _reporter().log(f"{'✅ 已关注' if want else '↩ 已取关'} pixiv 作者 {who}（{aid}）")
        mark_dirty("authors")
        return jsonify({"ok": True, "author_id": aid, "followed": want,
                        "account": expected,
                        "account_changed": _follow_account_key() != expected})
