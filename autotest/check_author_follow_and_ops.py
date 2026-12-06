# -*- coding: utf-8 -*-
"""第三项专项验收: 作者关注状态持久化、批量/全库操作与删除保护 (隔离临时库)。"""
from __future__ import annotations

import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import utils.paths as upaths
import web.server as ws
from core.wallpaper_trace import md5_cached
from db.store import PixivDatabase, PSt, WSt


def build(demo: Path):
    img = demo / "img"
    img.mkdir(parents=True, exist_ok=True)
    db = PixivDatabase(str(demo / "pixiv.db"))
    try:
        for aid, name in (("1001", "作者一"), ("1002", "作者二"),
                          ("1003", "作者三"), ("1005", "无作品作者"),
                          ("1006", "待核对作者"), ("1007", "已注销作者"),
                          ("1008", "限流作者"),
                          ("local_x", "本地作者")):
            db.upsert_author(aid, name)
        db.set_author_status("1007", "alive")
        db.set_author_status("1008", "alive")
        for aid, title in (("9001", "作品一"), ("9002", "作品二"), ("9003", "作品三")):
            author = "1001" if aid == "9001" else ("1002" if aid == "9002" else "1003")
            rel = f"a/{aid}_p0.png"
            p = img / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(b"IMG:" + aid.encode())
            db.change_work_status(aid, WSt.DONE, title=title, total_pages=1,
                                  author_id=author, is_r18=0)
            db.mark_page_status(aid, 0, PSt.DONE, local_path=rel,
                                md5=md5_cached(p))
        db.conn.commit()
    finally:
        db.close()


def run() -> None:
    with tempfile.TemporaryDirectory(prefix="author_ops_") as td:
        demo = Path(td)
        build(demo)
        orig_ud, orig_dr = upaths.user_data, upaths.data_root
        upaths.user_data = lambda rel: demo / str(rel)
        upaths.data_root = lambda: demo

        import core.search_client as scm
        orig_build = scm.build_pixiv_http_session
        orig_state = ws.web_follow_state
        orig_follow = ws.web_follow
        orig_unfollow = ws.web_unfollow
        orig_account = ws._load_account
        scm.build_pixiv_http_session = lambda *a, **k: object()
        follow_state = {"followed": True}
        called = []
        ws.web_follow_state = lambda sess, aid: bool(follow_state["followed"])
        ws.web_follow = lambda sess, aid, private=False: called.append(("follow", aid))
        ws.web_unfollow = lambda sess, aid: called.append(("unfollow", aid))
        ws._load_account = lambda: {"user_id": "7001"}

        def fake_fetch_name(sess, aid):
            if str(aid) == "1007":
                return None                    # 明确注销
            if str(aid) == "1008":
                raise RuntimeError("429 rate limited")
            return "联网新名字" if str(aid) == "1006" else "联网名字"
        orig_fetch = getattr(scm, "http_fetch_user_name", None)
        scm.http_fetch_user_name = fake_fetch_name
        try:
            client = ws.create_app().test_client()
            # 首次查询会写入当前账号的缓存
            r = client.get("/api/pixiv/follow-status?author_id=1001").get_json()
            assert r["ok"] and r["followed"] is True, r
            st = client.get("/api/authors/follow-state?ids=1001,1002").get_json()
            assert st["account"] == "7001", st
            assert st["items"]["1001"]["state"] == "followed", st
            assert "1002" not in st["items"], st

            # 换账号: 上一个账号的状态不能串用
            ws._load_account = lambda: {"user_id": "7002"}
            st2 = client.get("/api/authors/follow-state?ids=1001").get_json()
            assert st2["account"] == "7002" and st2["items"] == {}, st2

            # 取关成功后写新账号缓存
            called.clear()
            r = client.post("/api/pixiv/follow",
                            json={"author_id": "1001", "follow": False}).get_json()
            assert r["ok"] and r["followed"] is False, r
            assert called == [("unfollow", "1001")], called
            st3 = client.get("/api/authors/follow-state?ids=1001").get_json()
            assert st3["items"]["1001"]["state"] == "not_followed", st3

            # 换号竞态: GET 迟到不得污染新账号缓存
            with PixivDatabase(str(demo / "pixiv.db")) as db:
                db.conn.execute("DELETE FROM author_follow_state")
                db.conn.commit()
            ws._load_account = lambda: {"user_id": "7001"}
            orig_fake_state = ws.web_follow_state

            def late_state(sess, aid):
                ws._load_account = lambda: {"user_id": "7002"}
                return True
            ws.web_follow_state = late_state
            late = client.get("/api/pixiv/follow-status?author_id=1001&account=7001")
            assert late.status_code == 409, late.get_json()
            assert late.get_json()["account_changed"] is True, late.get_json()
            a = client.get("/api/authors/follow-state?ids=1001").get_json()
            assert a["account"] == "7002" and a["items"] == {}, a
            ws._load_account = lambda: {"user_id": "7001"}
            a = client.get("/api/authors/follow-state?ids=1001").get_json()
            assert a["account"] == "7001" and a["items"] == {}, a

            # 首笔写入后换号: 写完成回执带 account_changed, 缓存只记原账号
            ws.web_follow_state = lambda sess, aid: False
            orig_fake_follow = ws.web_follow

            def follow_then_switch(sess, aid, private=False):
                called.append(("follow", aid))
                ws._load_account = lambda: {"user_id": "7002"}
            ws.web_follow = follow_then_switch
            ws._load_account = lambda: {"user_id": "7001"}
            w = client.post("/api/pixiv/follow",
                            json={"author_id": "1001", "follow": True,
                                  "account": "7001"}).get_json()
            assert w["ok"] and w["account_changed"] is True, w
            a = client.get("/api/authors/follow-state?ids=1001").get_json()
            assert a["account"] == "7002" and a["items"] == {}, a
            ws._load_account = lambda: {"user_id": "7001"}
            a = client.get("/api/authors/follow-state?ids=1001").get_json()
            assert a["items"]["1001"]["state"] == "followed", a

            # 单笔提交时账号已切换: 远程写入前拒绝
            called.clear()
            ws._load_account = lambda: {"user_id": "7002"}
            denied = client.post("/api/pixiv/follow",
                                 json={"author_id": "1002", "follow": True,
                                       "account": "7001"})
            assert denied.status_code == 409, denied.get_json()
            assert called == [], called
            ws.web_follow = orig_fake_follow
            ws.web_follow_state = orig_fake_state

            # 全库存续刷新: 范围含本地作者/筛选外作者; 只写 status
            targets = client.get("/api/library/author-status-targets").get_json()
            assert targets["ok"], targets
            tmap = {x["author_id"]: x for x in targets["items"]}
            assert tmap["1006"]["pixiv"] is True, tmap
            assert tmap["local_x"]["pixiv"] is False, tmap
            assert targets["pixiv_total"] >= 4, targets
            before_pages = None
            with PixivDatabase(str(demo / "pixiv.db")) as db:
                before_pages = db.conn.execute(
                    "SELECT local_path FROM pages WHERE artwork_id='9001'"
                ).fetchone()[0]
            r = client.post("/api/library/author-status-refresh",
                            json={"author_id": "1006"}).get_json()
            assert r["status"] == "ok" and r["author_status"] == "alive", r
            r = client.post("/api/library/author-status-refresh",
                            json={"author_id": "1007"}).get_json()
            assert r["status"] == "ok" and r["author_status"] == "gone", r
            bad = client.post("/api/library/author-status-refresh",
                              json={"author_id": "1008"})
            assert bad.status_code == 502, bad.status_code
            skip = client.post("/api/library/author-status-refresh",
                               json={"author_id": "local_x"}).get_json()
            assert skip["status"] == "skipped", skip
            with PixivDatabase(str(demo / "pixiv.db")) as db:
                a6 = db.get_author("1006")
                a7 = db.get_author("1007")
                a8 = db.get_author("1008")
                assert a6["name"] == "待核对作者" and a6["status"] == "alive", a6
                assert a7["status"] == "gone", a7
                assert a8["status"] == "alive", a8      # 限流保留旧值
                now_pages = db.conn.execute(
                    "SELECT local_path FROM pages WHERE artwork_id='9001'"
                ).fetchone()[0]
                assert now_pages == before_pages, (before_pages, now_pages)

            # 并集筛选: 两位作者一次套用
            items = client.get(
                "/api/library/items?author_ids=1001,1002&r18=&limit=50").get_json()
            assert items["total"] == 2, items
            assert {x["author_id"] for x in items["items"]} == {"1001", "1002"}, items
            one = client.get(
                "/api/library/items?author_id=1001&r18=&limit=50").get_json()
            assert one["total"] == 1, one

            # 全库可核对作者只含纯数字 pixiv 作者
            t = client.get("/api/library/author-follow-targets").get_json()
            assert t["ok"] and "1001" in t["ids"] and "local_x" not in t["ids"], t

            # 添加作者: 新 ID 成功; 补零重复 ID / 等价主页 / 非 Pixiv 域名拒绝;
            # /en/users/ 变体接受; 同名本地作者可独立建档
            a = client.post("/api/library/author-add",
                            json={"author_id": "1004"}).get_json()
            assert a["ok"] and a["author"]["author_id"] == "1004", a
            dup = client.post("/api/library/author-add",
                              json={"author_id": "0001004"})
            assert dup.status_code == 409, dup.status_code
            dup2 = client.post("/api/library/author-add",
                               json={"url": "https://www.pixiv.net/users/1004"})
            assert dup2.status_code == 409, dup2.status_code
            bad = client.post("/api/library/author-add",
                              json={"url": "https://notpixiv.net/users/1012"})
            assert bad.status_code == 400, bad.status_code
            en = client.post("/api/library/author-add",
                             json={"url": "https://www.pixiv.net/en/users/1011"}).get_json()
            assert en["ok"] and en["author"]["author_id"] == "1011", en
            dup3 = client.post("/api/library/author-add",
                               json={"author_id": "0001011"})
            assert dup3.status_code == 409, dup3.status_code
            l1 = client.post("/api/library/author-add",
                             json={"author_id": "同名本地"}).get_json()
            l2 = client.post("/api/library/author-add",
                             json={"author_id": "同名本地"}).get_json()
            assert l1["ok"] and l2["ok"], (l1, l2)
            assert l1["author"]["author_id"].startswith("local_"), l1
            assert l2["author"]["author_id"].startswith("local_"), l2
            assert l1["author"]["author_id"] != l2["author"]["author_id"], (l1, l2)

            # 删除: 有作品的作者跳过; 无依赖的作者只删记录
            d = client.post("/api/library/author-delete",
                            json={"author_ids": ["1001", "1005", "1004"]}).get_json()
            assert d["ok"], d
            assert "1004" in d["deleted"], d
            assert "1005" in d["deleted"], d
            assert any(x["author_id"] == "1001" and "依赖" in x["reason"]
                       for x in d["skipped"]), d
            with PixivDatabase(str(demo / "pixiv.db")) as db:
                assert db.get_author("1001") is not None
                assert db.get_author("1005") is None
                assert db.conn.execute(
                    "SELECT COUNT(*) FROM artworks WHERE artwork_id='9001'"
                ).fetchone()[0] == 1, "删除作者不得删作品"
                assert (demo / "img" / "a" / "9001_p0.png").is_file(), "不得删图片"
        finally:
            upaths.user_data, upaths.data_root = orig_ud, orig_dr
            scm.build_pixiv_http_session = orig_build
            ws.web_follow_state = orig_state
            ws.web_follow = orig_follow
            ws.web_unfollow = orig_unfollow
            ws._load_account = orig_account
            if orig_fetch is None:
                try:
                    del scm.http_fetch_user_name
                except Exception:
                    pass
            else:
                scm.http_fetch_user_name = orig_fetch


def main() -> int:
    run()
    print("RESULT: ALL PASS")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
