# -*- coding: utf-8 -*-
"""标签类别「预览应用目录 / 勾选执行」隔离数据验收。

不触碰真实图库：临时数据库 + 临时目录 + 合成文件。
覆盖多类别优先级/并列、停用、绑定变更、多页、冲突/缺失、源变化、
回退、重复预览、普通整理不搬反、壁纸引用与墓碑、进度与报告。
"""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(ROOT))

import utils.paths as test_paths  # noqa: E402
import web.server as ws  # noqa: E402
from web.library import tags, tag_apply
from web.library.maintenance import library_moves  # noqa: E402
from db.store import PixivDatabase  # noqa: E402

fails = []


def check(name, cond, extra=""):
    print(("PASS " if cond else "FAIL ") + name + (" " + str(extra) if extra else ""))
    if not cond:
        fails.append(name)


def sha(path: Path) -> str:
    return hashlib.md5(path.read_bytes()).hexdigest()


def norm_abs(p: Path) -> str:
    return str(p.resolve()).replace("\\", "/")


def main() -> int:
    test_paths._CLEANUP_REGISTERED = True
    with tempfile.TemporaryDirectory(prefix="tagapply_") as td:
        base = Path(td)
        img = base / "img"
        img.mkdir()
        for d in ("角色", "风格", "并列A", "并列B", "停用区", "风格2"):
            (img / d).mkdir()
        db_path = base / "pixiv.db"
        old_user_data = ws.paths.user_data
        old_wall = ws.wallpaper_file
        ws.paths.user_data = lambda rel: base / str(rel)
        try:
            with PixivDatabase(str(db_path)) as db:
                # 类别：角色(0) 优先于 风格(1)；并列A/B 同为 5；停用区 -1 但停用
                db.update_tag_category("character", name="角色", dir_name="角色",
                                       sort_order=0)
                db.update_tag_category("style", name="风格", dir_name="风格",
                                       sort_order=1)
                db.create_tag_category("tie_a", "并列A", "并列A", 5)
                db.create_tag_category("tie_b", "并列B", "并列B", 5)
                db.create_tag_category("disabled_cat", "停用区", "停用区", -1)
                db.conn.execute(
                    "UPDATE tag_categories SET status='disabled' WHERE category_id='disabled_cat'")

                def add_author(aid, name):
                    db.conn.execute(
                        "INSERT INTO authors(author_id, name) VALUES(?,?)", (aid, name))

                def add_tag(name, cats, status="active"):
                    cur = db.conn.execute(
                        "INSERT INTO tags(tag_name, normalized_name, status) "
                        "VALUES(?,?,?)", (name, name.lower(), status))
                    tid = int(cur.lastrowid)
                    for cid in cats:
                        db.conn.execute(
                            "INSERT INTO category_tags(category_id, tag_id) VALUES(?,?)",
                            (cid, tid))
                    return tid

                def add_art(aid, title, author, source="pixiv", trashed=None,
                            deleted=None):
                    db.conn.execute(
                        "INSERT INTO artworks(artwork_id, title, author_id, source, "
                        "is_r18, trashed_at, deleted_at) VALUES(?,?,?,?,0,?,?)",
                        (aid, title, author, source, trashed, deleted))

                def add_page(aid, pn, rel, trashed=None, pending=None, content=None):
                    p = img / rel
                    p.parent.mkdir(parents=True, exist_ok=True)
                    p.write_bytes(content or f"{aid}-{pn}-data".encode())
                    db.conn.execute(
                        "INSERT INTO pages(artwork_id, page_num, local_path, "
                        "file_size_bytes, trashed_at, pending_recycle) "
                        "VALUES(?,?,?,?,?,?)",
                        (aid, pn, rel, p.stat().st_size, trashed, pending))
                    return p

                for i in range(1, 20):
                    add_author(f"9000{i:02d}", f"画师{i:02d}")
                t_cat = add_tag("猫娘", ["character"])
                t_style = add_tag("可爱", ["style"])
                t_tie = add_tag("并列", ["tie_a", "tie_b"])
                t_disabled = add_tag("停用标签", ["disabled_cat"])
                add_tag("停用旧标签", ["character"], status="disabled")

                # 101 多页：命中角色+风格，角色优先
                add_art("101", "多页作品", "900001")
                add_page("101", 0, "旧夹/101_p0.png")
                add_page("101", 1, "旧夹/101_p1.png")
                db.conn.execute("INSERT INTO artwork_tags VALUES('101',?)", (t_cat,))
                db.conn.execute("INSERT INTO artwork_tags VALUES('101',?)", (t_style,))
                # 102 只命中风格
                add_art("102", "风格作品", "900002")
                add_page("102", 0, "旧夹/102_p0.png")
                db.conn.execute("INSERT INTO artwork_tags VALUES('102',?)", (t_style,))
                # 103 已在目标
                add_art("103", "已就位", "900003")
                add_page("103", 0, "角色/画师03_900003/103_p0.png")
                db.conn.execute("INSERT INTO artwork_tags VALUES('103',?)", (t_cat,))
                # 104 目标同名不同内容
                add_art("104", "冲突作品", "900004")
                add_page("104", 0, "旧夹/104_p0.png", content=b"source-104")
                (img / "角色/画师04_900004").mkdir(parents=True)
                (img / "角色/画师04_900004/104_p0.png").write_bytes(b"target-104")
                db.conn.execute("INSERT INTO artwork_tags VALUES('104',?)", (t_cat,))
                # 105 文件缺失
                add_art("105", "缺文件", "900005")
                db.conn.execute(
                    "INSERT INTO pages(artwork_id, page_num, local_path) "
                    "VALUES('105',0,'旧夹/105_p0.png')")
                db.conn.execute("INSERT INTO artwork_tags VALUES('105',?)", (t_cat,))
                # 106 作品在回收站
                add_art("106", "回收站作品", "900006",
                        trashed="2026-12-01 00:00:00")
                add_page("106", 0, "旧夹/106_p0.png")
                db.conn.execute("INSERT INTO artwork_tags VALUES('106',?)", (t_cat,))
                # 107 两个同序类别：并列A(id 小)胜
                add_art("107", "并列作品", "900007")
                add_page("107", 0, "旧夹/107_p0.png")
                db.conn.execute("INSERT INTO artwork_tags VALUES('107',?)", (t_tie,))
                # 108 停用类别不参与，角色胜
                add_art("108", "停用类别作品", "900008")
                add_page("108", 0, "旧夹/108_p0.png")
                db.conn.execute("INSERT INTO artwork_tags VALUES('108',?)", (t_cat,))
                db.conn.execute("INSERT INTO artwork_tags VALUES('108',?)", (t_disabled,))
                # 109 当前壁纸使用记录
                add_art("109", "当前壁纸", "900009")
                p109 = add_page("109", 0, "旧夹/109_p0.png")
                db.conn.execute("INSERT INTO artwork_tags VALUES('109',?)", (t_cat,))
                db.record_wallpaper_usage("109", 0, str(p109), "library")
                # 110 壁纸库条目（非真实使用，不阻止移动）
                add_art("110", "壁纸条目", "900010")
                p110 = add_page("110", 0, "旧夹/110_p0.png")
                db.conn.execute("INSERT INTO artwork_tags VALUES('110',?)", (t_cat,))
                db.conn.execute(
                    "INSERT INTO wallpaper_library_entries(source_key, source_kind, "
                    "source_artwork_id, source_page_num, source_rel, source_path, "
                    "favorite, labels_json, group_id, wallpaper_name) "
                    "VALUES('page:110:0','library','110',0,?,?,1,'[\"收藏\"]',7,'旧名')",
                    ("旧夹/110_p0.png", norm_abs(p110)))
                # 111 backfilled 使用历史：不阻止，但路径要跟随
                add_art("111", "历史记录", "900011")
                p111 = add_page("111", 0, "旧夹/111_p0.png")
                db.conn.execute("INSERT INTO artwork_tags VALUES('111',?)", (t_cat,))
                db.record_wallpaper_usage("111", 0, str(p111), "library",
                                          backfilled=True)
                # 112 预览后改绑定
                add_art("112", "改绑定", "900012")
                add_page("112", 0, "旧夹/112_p0.png")
                db.conn.execute("INSERT INTO artwork_tags VALUES('112',?)", (t_style,))
                # 113 预览后源文件变化
                add_art("113", "源变化", "900013")
                p113 = add_page("113", 0, "旧夹/113_p0.png")
                db.conn.execute("INSERT INTO artwork_tags VALUES('113',?)", (t_cat,))
                # 114 双页，模拟第二页写库失败回退
                add_art("114", "回退作品", "900014")
                add_page("114", 0, "旧夹/114_p0.png")
                add_page("114", 1, "旧夹/114_p1.png")
                db.conn.execute("INSERT INTO artwork_tags VALUES('114',?)", (t_cat,))
                # 116 模拟当前桌面
                add_art("116", "当前桌面作品", "900016")
                add_page("116", 0, "旧夹/116_p0.png")
                db.conn.execute("INSERT INTO artwork_tags VALUES('116',?)", (t_cat,))
                # 117/118 批处理中途切换当前桌面
                add_art("117", "批处理甲", "900017")
                add_page("117", 0, "旧夹/117_p0.png")
                db.conn.execute("INSERT INTO artwork_tags VALUES('117',?)", (t_cat,))
                # 118 批处理乙
                add_art("118", "批处理乙", "900018")
                add_page("118", 0, "旧夹/118_p0.png")
                db.conn.execute("INSERT INTO artwork_tags VALUES('118',?)", (t_cat,))
                # 119 记录写入失败
                add_art("119", "记录失败作品", "900019")
                add_page("119", 0, "旧夹/119_p0.png")
                db.conn.execute("INSERT INTO artwork_tags VALUES('119',?)", (t_cat,))
                # 120/121 同一源文件被两个作品登记
                (img / "共享").mkdir(parents=True, exist_ok=True)
                (img / "共享/同一张.png").write_bytes(b"shared-data")
                for aid, author in (("120", "900020"), ("121", "900021")):
                    add_art(aid, f"共享源 {aid}", author)
                    db.conn.execute(
                        "INSERT INTO pages(artwork_id, page_num, local_path) "
                        "VALUES(?,0,'共享/同一张.png')", (aid,))
                    db.conn.execute("INSERT INTO artwork_tags VALUES(?,?)",
                                    (aid, t_cat))
                # 122/123 等价路径（相对/带 ..）指向同一文件
                add_art("122", "等价路径甲", "900022")
                p122 = add_page("122", 0, "旧夹/122_p0.png")
                db.conn.execute("INSERT INTO artwork_tags VALUES('122',?)", (t_cat,))
                add_art("123", "等价路径乙", "900023")
                db.conn.execute(
                    "INSERT INTO pages(artwork_id, page_num, local_path) "
                    "VALUES('123',0,'旧夹/../旧夹/122_p0.png')")
                db.conn.execute("INSERT INTO artwork_tags VALUES('123',?)", (t_cat,))
                for _a in range(30, 39):
                    add_author(f"9000{_a:02d}", f"画师{_a:02d}")
                # 130 根目录已规范作者夹：普通整理不得自动跨入标签分区
                add_art("130", "根目录作者夹", "900030")
                add_page("130", 0, "画师30_900030/130_p0.png")
                db.conn.execute("INSERT INTO artwork_tags VALUES('130',?)", (t_cat,))
                # 131 同作者部分已应用：根目录未选作品不得被既有目录推断拉入
                add_art("131", "部分已应用", "900003")
                add_page("131", 0, "画师03_900003/131_p0.png")
                db.conn.execute("INSERT INTO artwork_tags VALUES('131',?)", (t_cat,))
                # 132 内容指纹：同大小同时间原地改写
                add_art("132", "内容变化", "900032")
                p132 = add_page("132", 0, "旧夹/132_p0.png",
                                content=b"content-A")
                db.conn.execute("INSERT INTO artwork_tags VALUES('132',?)", (t_cat,))
                # 134 取消绑定后普通整理仍不得跨入旧标签目录
                add_art("134", "取消绑定作品", "900034")
                add_page("134", 0, "画师34_900034/134_p0.png")
                db.conn.execute("INSERT INTO artwork_tags VALUES('134',?)", (t_style,))
                # 135 已有目录联接：目标真实路径在绑定外
                add_art("135", "已有联接", "900035")
                add_page("135", 0, "旧夹/135_p0.png")
                db.conn.execute("INSERT INTO artwork_tags VALUES('135',?)", (t_cat,))
                (img / "外区/画师35_900035").mkdir(parents=True, exist_ok=True)
                subprocess.run(
                    ["cmd", "/c", "mklink", "/J",
                     str(img / "角色/画师35_900035"),
                     str(img / "外区/画师35_900035")],
                    capture_output=True, text=True)
                # 136 预览后才出现联结
                add_art("136", "后现联接", "900036")
                add_page("136", 0, "旧夹/136_p0.png")
                db.conn.execute("INSERT INTO artwork_tags VALUES('136',?)", (t_cat,))
                # 137 批次中优先级变更
                add_art("137", "优先级作品", "900037")
                add_page("137", 0, "旧夹/137_p0.png")
                db.conn.execute("INSERT INTO artwork_tags VALUES('137',?)", (t_cat,))
                db.conn.execute("INSERT INTO artwork_tags VALUES('137',?)", (t_style,))
                # 138 批次前标签变更
                add_art("138", "标签作品", "900038")
                add_page("138", 0, "旧夹/138_p0.png")
                db.conn.execute("INSERT INTO artwork_tags VALUES('138',?)", (t_cat,))
                db.conn.commit()
                for _d in ("角色", "风格", "并列A", "并列B"):
                    tags.remember_partition(_d)

                def preview(cid):
                    return tag_apply.preview(db, img, cid,
                                            wallpaper_file=ws.wallpaper_file)

                def apply(cid, ids, preview_items, expected_map=None,
                          progress_hook=None):
                    exp = []
                    for it in preview_items:
                        if it["artwork_id"] not in ids:
                            continue
                        exp.append(expected_map[it["artwork_id"]] if expected_map
                                   else {k: it.get(k) for k in
                                         ("artwork_id", "target", "winner_category_id",
                                          "category_dir", "sort_order", "files",
                                          "matched_tag_ids")})
                    events = []

                    def _cb(ev):
                        events.append(ev)
                        if progress_hook:
                            progress_hook(ev)

                    rep = tag_apply.apply_category(db, img, cid, list(ids), exp,
                                                   progress_cb=_cb,
                                                   wallpaper_file=ws.wallpaper_file)
                    return rep, events

                # ---------- 预览 ----------
                orig_wall = ws.wallpaper_file
                ws.wallpaper_file = lambda: None
                pv = preview("character")
                by = {x["artwork_id"]: x for x in pv["items"]}
                check("预览只列候选作品", set(by) == {
                    "101", "103", "104", "105", "106", "108", "109", "110",
                    "111", "113", "114", "116", "117", "118", "119", "120",
                    "121", "122", "123", "130", "131", "132", "135", "136",
                    "137", "138"}, set(by))
                check("角色优先于风格", by["101"]["status"] == "move"
                      and by["101"]["winner_category_id"] == "character", by["101"])
                check("多页目标与字节", by["101"]["target"] == "角色/画师01_900001"
                      and by["101"]["image_count"] == 2
                      and by["101"]["bytes"] == (img / "旧夹/101_p0.png").stat().st_size
                      + (img / "旧夹/101_p1.png").stat().st_size, by["101"])
                check("命中标签展示", "猫娘" in by["101"]["matched_tags"], by["101"])
                check("已在目标", by["103"]["status"] == "already", by["103"])
                check("目标同名冲突", by["104"]["status"] == "conflict", by["104"])
                check("文件缺失待处理", by["105"]["status"] == "pending", by["105"])
                check("回收站作品待处理", by["106"]["status"] == "pending", by["106"])
                check("停用类别不参与", by["108"]["status"] == "move"
                      and by["108"]["winner_category_id"] == "character", by["108"])
                check("历史使用不当作当前壁纸", by["109"]["status"] == "move",
                      by["109"])
                check("壁纸条目不阻止移动", by["110"]["status"] == "move", by["110"])
                check("共享源标为冲突", by["120"]["status"] == "conflict"
                      and by["121"]["status"] == "conflict", (by["120"], by["121"]))
                check("等价路径共享标为冲突", by["122"]["status"] == "conflict"
                      and by["123"]["status"] == "conflict", (by["122"], by["123"]))
                check("已有目录联目标为待处理", by["135"]["status"] == "pending"
                      and "联接" in by["135"]["reason"], by["135"])
                check("已有联接目标未写入",
                      not any((img / "外区/画师35_900035").iterdir()))
                check("已有联接页路径保持",
                      str(db.conn.execute(
                          "SELECT local_path FROM pages WHERE artwork_id='135'"
                      ).fetchone()["local_path"]) == "旧夹/135_p0.png")
                check("预览时无联接的目标可移动", by["136"]["status"] == "move",
                      by["136"])
                check("优先级/标签变更作品初始可移动",
                      by["137"]["status"] == "move" and by["138"]["status"] == "move",
                      (by["137"], by["138"]))
                ws.wallpaper_file = lambda: img / "旧夹/116_p0.png"
                pv_cur = preview("character")
                by_cur = {x["artwork_id"]: x for x in pv_cur["items"]}
                check("真实当前桌面标为待处理", by_cur["116"]["status"] == "pending"
                      and "当前桌面" in by_cur["116"]["reason"], by_cur["116"])
                ws.wallpaper_file = lambda: None
                style_pv = preview("style")
                bys = {x["artwork_id"]: x for x in style_pv["items"]}
                check("较高优先级归其他类", bys["101"]["status"] == "other"
                      and bys["101"]["winner_category_id"] == "character", bys["101"])
                check("风格类别自身可移动", bys["102"]["status"] == "move"
                      and bys["102"]["target"] == "风格/画师02_900002", bys["102"])
                tie_pv = preview("tie_a")
                tie_b = {x["artwork_id"]: x for x in tie_pv["items"]}["107"]
                check("并列按 category_id 稳定", tie_b["winner_category_id"] == "tie_a",
                      tie_b)
                tie_b_pv = preview("tie_b")
                check("并列低序类别显示归其他类",
                      {x["artwork_id"]: x for x in tie_b_pv["items"]}["107"]["status"]
                      == "other", tie_b_pv)
                try:
                    preview("disabled_cat")
                    check("停用类别预览拦截", False)
                except ValueError as e:
                    check("停用类别预览拦截", "停用" in str(e), str(e))
                try:
                    preview("uncategorized")
                    check("无绑定类别预览拦截", False)
                except ValueError as e:
                    check("无绑定类别预览拦截", "绑定" in str(e), str(e))

                # ---------- 执行 101 多页 + 壁纸条目/历史 ----------
                pv = preview("character")
                by = {x["artwork_id"]: x for x in pv["items"]}
                hash101 = sha(img / "旧夹/101_p0.png")
                others_before = {
                    (str(r["artwork_id"]), r["page_num"]): str(r["local_path"])
                    for r in db.conn.execute(
                        "SELECT artwork_id,page_num,local_path FROM pages")
                    if str(r["artwork_id"]) not in ("101", "110", "111")}
                ids = ["101", "110", "111"]
                rep, events = apply("character", ids, pv["items"])
                check("执行完成 3 个作品", rep["moved"] == 3
                      and not rep["failed"] and not rep["stale"], rep)
                check("进度有分母并完成", events and events[0]["stage"] == "应用目录"
                      and events[-1]["done"] == events[-1]["total"] == 3, events)
                others_after = {
                    (str(r["artwork_id"]), r["page_num"]): str(r["local_path"])
                    for r in db.conn.execute(
                        "SELECT artwork_id,page_num,local_path FROM pages")
                    if str(r["artwork_id"]) not in ("101", "110", "111")}
                check("只按确认作品写路径", others_before == others_after,
                      (others_before, others_after))
                for p in ("角色/画师01_900001/101_p0.png",
                          "角色/画师01_900001/101_p1.png"):
                    check("多页文件已到目标 " + p, (img / p).is_file(), p)
                check("源目录不再有 101 文件", not (img / "旧夹/101_p0.png").exists())
                check("页路径已更新",
                      all(str(r["local_path"]).startswith("角色/画师01_900001/")
                          for r in db.conn.execute(
                              "SELECT local_path FROM pages WHERE artwork_id='101'")))
                check("标签关联保持", db.conn.execute(
                    "SELECT COUNT(*) FROM artwork_tags WHERE artwork_id='101'").fetchone()[0] == 2)
                check("字节哈希保持",
                      sha(img / "角色/画师01_900001/101_p0.png") == hash101)
                ent = db.conn.execute(
                    "SELECT * FROM wallpaper_library_entries WHERE source_key='page:110:0'"
                ).fetchone()
                check("壁纸条目身份保持", ent and ent["source_key"] == "page:110:0", dict(ent) if ent else None)
                check("壁纸条目路径更新", ent
                      and str(ent["source_rel"]).startswith("角色/画师10_900010/"),
                      dict(ent) if ent else None)
                check("壁纸侧信息保持", ent and int(ent["favorite"]) == 1
                      and ent["labels_json"] == '["收藏"]'
                      and int(ent["group_id"]) == 7 and ent["wallpaper_name"] == "旧名",
                      dict(ent) if ent else None)
                u111 = db.conn.execute(
                    "SELECT file_path FROM wallpaper_usage WHERE artwork_id='111'"
                ).fetchone()
                check("backfilled 使用历史路径跟随", u111
                      and "画师11_900011/111_p0.png" in str(u111["file_path"]).replace("\\", "/"),
                      dict(u111) if u111 else None)

                # ---------- 共享源：执行前拦截，保留所有作品与原件 ----------
                shared_hash = sha(img / "共享/同一张.png")
                rep, _ = apply("character", ["120"], pv["items"])
                check("共享源执行前拦截", rep["moved"] == 0
                      and (rep["stale"] or rep["failed"]), rep)
                check("共享源原件保留", (img / "共享/同一张.png").is_file()
                      and sha(img / "共享/同一张.png") == shared_hash)
                shared_pages = {
                    str(r["artwork_id"]): str(r["local_path"])
                    for r in db.conn.execute(
                        "SELECT artwork_id,local_path FROM pages "
                        "WHERE artwork_id IN ('120','121')")}
                check("共享源两作品路径均未改",
                      shared_pages == {"120": "共享/同一张.png",
                                       "121": "共享/同一张.png"}, shared_pages)

                # ---------- 再次预览无重复 ----------
                again = {x["artwork_id"]: x for x in preview("character")["items"]}
                check("成功后 101 已在目标", again["101"]["status"] == "already", again["101"])
                check("成功后已应用作品无重复移动项",
                      all(again[aid]["status"] != "move"
                          for aid in ("101", "110", "111")), again)

                # ---------- 普通整理不搬反 ----------
                plans = ws._tidy_build_plans(db, img)
                bad = [p for p in plans if p["type"] == "move"
                       and p.get("from", "").startswith("角色/")
                       and not p.get("to", "").startswith("角色/")]
                check("普通整理不搬回根/其他分区", not bad, bad)

                # ---------- 预览后改绑定 → stale，不搬 ----------
                style_pv = preview("style")
                bys = {x["artwork_id"]: x for x in style_pv["items"]}
                old_exp = {k: bys[k] for k in ("112",)}
                db.update_tag_category("style", dir_name="风格2")
                rep, _ = apply("style", ["112"], style_pv["items"], old_exp)
                check("改绑定后要求重新预览", rep["moved"] == 0 and rep["stale"], rep)
                check("改绑定后文件未移动", (img / "旧夹/112_p0.png").is_file())
                db.update_tag_category("style", dir_name="风格")
                pv2 = preview("style")
                bys2 = {x["artwork_id"]: x for x in pv2["items"]}
                check("绑定恢复后重新预览可移动", bys2["112"]["status"] == "move",
                      bys2["112"])

                # ---------- 规则变更：首件执行前改绑定 ----------
                pv_s = preview("style")
                exp102 = {x["artwork_id"]: x for x in pv_s["items"]}["102"]

                def _bind_change(ev):
                    if ev.get("done") == 0:
                        db.update_tag_category("style", dir_name="风格2")

                rep, _ = apply("style", ["102"], pv_s["items"],
                               {"102": exp102}, progress_hook=_bind_change)
                db.update_tag_category("style", dir_name="风格")
                check("首件前改绑定不搬", rep["moved"] == 0 and rep["stale"], rep)
                check("首件前改绑定原件保留", (img / "旧夹/102_p0.png").is_file())

                # ---------- 规则变更：批次中改优先级 ----------
                pv_c = preview("character")
                byc = {x["artwork_id"]: x for x in pv_c["items"]}

                def _priority_change(ev):
                    if ev.get("done") == 1:
                        db.update_tag_category("style", sort_order=-1)

                rep, _ = apply("character", ["108", "137"], pv_c["items"],
                               progress_hook=_priority_change)
                db.update_tag_category("style", sort_order=1)
                check("批次中改优先级：前件完成、后件待重预览",
                      rep["moved"] == 1
                      and any(x["artwork_id"] == "137" for x in rep["stale"]),
                      rep)
                check("优先级变更后件保留原址",
                      (img / "旧夹/137_p0.png").is_file())
                check("前件照常完成",
                      (img / "角色/画师08_900008/108_p0.png").is_file())

                # ---------- 规则变更：首件执行前改标签 ----------
                pv_c = preview("character")
                exp138 = {x["artwork_id"]: x for x in pv_c["items"]}["138"]

                def _tag_change(ev):
                    if ev.get("done") == 0:
                        db.conn.execute(
                            "DELETE FROM artwork_tags WHERE artwork_id='138' "
                            "AND tag_id=?", (t_cat,))
                        db.conn.execute(
                            "INSERT INTO artwork_tags VALUES('138',?)", (t_style,))
                        db.conn.commit()

                rep, _ = apply("character", ["138"], pv_c["items"],
                               {"138": exp138}, progress_hook=_tag_change)
                check("首件前改标签不搬", rep["moved"] == 0 and rep["stale"], rep)
                check("改标签后原件保留", (img / "旧夹/138_p0.png").is_file())

                # ---------- 预览后出现目录联接 ----------
                pv_c = preview("character")
                exp136 = {x["artwork_id"]: x for x in pv_c["items"]}["136"]

                def _make_junction(ev):
                    if ev.get("done") == 0:
                        ext = img / "外区/画师36_900036"
                        ext.mkdir(parents=True, exist_ok=True)
                        subprocess.run(
                            ["cmd", "/c", "mklink", "/J",
                             str(img / "角色/画师36_900036"), str(ext)],
                            capture_output=True, text=True)

                rep, _ = apply("character", ["136"], pv_c["items"],
                               {"136": exp136}, progress_hook=_make_junction)
                check("预览后出现联目标待重预览",
                      rep["moved"] == 0 and rep["stale"], rep)
                ext136 = img / "外区/画师36_900036"
                check("联接目标未写入",
                      ext136.is_dir() and not any(ext136.iterdir()))
                check("联接拦截后页路径保持",
                      str(db.conn.execute(
                          "SELECT local_path FROM pages WHERE artwork_id='136'"
                      ).fetchone()["local_path"]) == "旧夹/136_p0.png")
                for link in ("角色/画师35_900035", "角色/画师36_900036"):
                    try:
                        os.rmdir(img / link)
                    except OSError:
                        pass

                # ---------- 取消绑定后普通整理仍不得跨入旧标签目录 ----------
                db.update_tag_category("style", dir_name="")
                plans_unbind = ws._tidy_build_plans(db, img)
                paths134 = {
                    str(r["local_path"]).replace("\\", "/")
                    for r in db.conn.execute(
                        "SELECT local_path FROM pages WHERE artwork_id='134'")}
                bad134 = [p for p in plans_unbind if p["type"] == "move"
                          and any(f in paths134 for f in p["files"])
                          and p.get("to", "").startswith("风格/")]
                check("取消绑定后普通整理不跨入旧标签目录", not bad134, bad134)

                # ---------- 源文件变化 → 不搬 ----------
                pv_c = preview("character")
                byc = {x["artwork_id"]: x for x in pv_c["items"]}
                exp113 = byc["113"]
                p113.write_bytes(b"changed-after-preview")
                rep, _ = apply("character", ["113"], pv_c["items"],
                               {"113": exp113})
                check("源变化后不搬", rep["moved"] == 0 and (rep["stale"] or rep["failed"]),
                      rep)
                check("源变化文件仍在原处", (img / "旧夹/113_p0.png").is_file())

                # ---------- 同大小同时间内容变化 → 不搬 ----------
                pv_c = preview("character")
                byc = {x["artwork_id"]: x for x in pv_c["items"]}
                exp132 = byc["132"]
                st132 = p132.stat()
                p132.write_bytes(b"content-B")
                os.utime(p132, ns=(st132.st_atime_ns, st132.st_mtime_ns))
                rep, _ = apply("character", ["132"], pv_c["items"],
                               {"132": exp132})
                check("同大小同时间内容变化要求重预览",
                      rep["moved"] == 0 and (rep["stale"] or rep["failed"]), rep)
                check("内容变化文件未搬",
                      (img / "旧夹/132_p0.png").is_file()
                      and (img / "旧夹/132_p0.png").read_bytes() == b"content-B")

                # ---------- 批处理中途当前桌面切换 → 该件保留 ----------
                current = {"p": None}
                ws.wallpaper_file = lambda: current["p"]
                pv_c = preview("character")
                byc = {x["artwork_id"]: x for x in pv_c["items"]}

                def _switch_current(ev):
                    if ev.get("done") == 1:
                        current["p"] = img / "旧夹/118_p0.png"

                rep, _ = apply("character", ["117", "118"], pv_c["items"],
                               progress_hook=_switch_current)
                ws.wallpaper_file = lambda: None
                check("批处理中途当前桌面切换被拦截",
                      rep["moved"] == 1
                      and any(x.get("status") == "current_wallpaper"
                              for x in rep["failed"]), rep)
                check("当前桌面作品保留原址",
                      (img / "旧夹/118_p0.png").is_file())
                check("前一件照常完成",
                      (img / "角色/画师17_900017/117_p0.png").is_file())

                # ---------- 写库第二页失败 → 文件与数据库一起回退 ----------
                pv_c = preview("character")
                byc = {x["artwork_id"]: x for x in pv_c["items"]}
                exp114 = byc["114"]
                orig_move = db.relink_artwork_move

                def flaky_move(aid, root, moves):
                    if len(moves) > 1:
                        with db.conn:
                            m0 = moves[0]
                            db.conn.execute(
                                "UPDATE pages SET local_path=? "
                                "WHERE artwork_id=? AND page_num=?",
                                (m0["new_rel"], aid, m0["page_num"]))
                            raise RuntimeError("模拟第二页写库失败")
                    return orig_move(aid, root, moves)

                db.relink_artwork_move = flaky_move
                try:
                    rep, _ = apply("character", ["114"], pv_c["items"],
                                   {"114": exp114})
                finally:
                    db.relink_artwork_move = orig_move
                check("写库失败已回退", rep["moved"] == 0 and rep["failed"]
                      and not rep["unrecovered"]
                      and rep["failed"][0].get("rolled_back") is True, rep)
                check("回退后文件在原处",
                      (img / "旧夹/114_p0.png").is_file()
                      and (img / "旧夹/114_p1.png").is_file())
                check("回退后页路径在原处",
                      db.conn.execute(
                          "SELECT COUNT(*) FROM pages WHERE artwork_id='114' "
                          "AND local_path LIKE '旧夹/114_p%'").fetchone()[0] == 2)

                # ---------- 回退失败 → 持久记录并标明哪侧未恢复 ----------
                pv_c = preview("character")
                byc = {x["artwork_id"]: x for x in pv_c["items"]}
                exp114b = byc["114"]
                orig_revert = library_moves.revert_files

                def fail_move(aid, root, moves):
                    raise RuntimeError("模拟写库失败")

                library_moves.revert_files = lambda root, done: {
                    "ok": False, "failed": ["模拟回退失败"]}
                db.relink_artwork_move = fail_move
                try:
                    rep, _ = apply("character", ["114"], pv_c["items"],
                                   {"114": exp114b})
                finally:
                    db.relink_artwork_move = orig_move
                    library_moves.revert_files = orig_revert
                state_file = base / "tag_category_apply_unrecovered.json"
                check("不可回退时持久记录", rep["unrecovered"] and state_file.is_file(),
                      rep)
                if state_file.is_file():
                    data = json.loads(state_file.read_text(encoding="utf-8"))
                    check("持久记录含原址/新址/状态/重试",
                          data and data[-1].get("status") and data[-1].get("retry")
                          and data[-1].get("old") is not None
                          and data[-1].get("new"), data[-1])
                    check("持久记录标明数据库/文件恢复状态",
                          data[-1].get("db_ok") is True
                          and data[-1].get("files_ok") is False, data[-1])

                # ---------- 记录自身写入失败也要报出 ----------
                ws.wallpaper_file = lambda: None
                pv_c = preview("character")
                byc = {x["artwork_id"]: x for x in pv_c["items"]}
                exp119 = byc["119"]
                orig_record = tag_apply._tag_apply_record_unrecovered
                library_moves.revert_files = lambda root, done: {
                    "ok": False, "failed": ["模拟回退失败"]}
                tag_apply._tag_apply_record_unrecovered = lambda entry: (False, "模拟记录失败")
                db.relink_artwork_move = fail_move
                try:
                    rep, _ = apply("character", ["119"], pv_c["items"],
                                   {"119": exp119})
                finally:
                    db.relink_artwork_move = orig_move
                    library_moves.revert_files = orig_revert
                    tag_apply._tag_apply_record_unrecovered = orig_record
                check("记录写入失败也报出",
                      rep["failed"] and rep["unrecovered"]
                      and rep["failed"][0].get("record_error") == "模拟记录失败",
                      rep)

                # ---------- 普通整理不得跨绑定目录搬（只能走专用确认） ----------
                plans = ws._tidy_build_plans(db, img)

                def _paths(aid):
                    return {str(r["local_path"]).replace("\\", "/")
                            for r in db.conn.execute(
                                "SELECT local_path FROM pages WHERE artwork_id=?",
                                (aid,))}

                for aid in ("130", "131"):
                    paths = _paths(aid)
                    bad = [p for p in plans if p["type"] == "move"
                           and any(f in paths for f in p["files"])
                           and p.get("to", "").startswith(
                               ("角色/", "风格/", "并列A/", "并列B/"))]
                    check(f"普通整理无跨绑定计划 {aid}", not bad, bad)
                bad_out = [p for p in plans if p["type"] == "move"
                           and p.get("from", "").startswith("角色/")
                           and not p.get("to", "").startswith("角色/")]
                check("已应用目录不回迁", not bad_out, bad_out)
                before_tidy = {aid: _paths(aid) for aid in ("130", "131")}
                ws._tidy_apply_plans(db, img, plan_ids=None)
                after_tidy = {aid: _paths(aid) for aid in ("130", "131")}
                check("普通整理执行不搬跨绑定作品",
                      before_tidy == after_tidy, (before_tidy, after_tidy))

            print("RESULT:", "ALL PASS" if not fails else "FAILED " + ", ".join(fails))
            return 0 if not fails else 1
        finally:
            ws.paths.user_data = old_user_data
            ws.wallpaper_file = old_wall


if __name__ == "__main__":
    raise SystemExit(main())
