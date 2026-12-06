# -*- coding: utf-8 -*-
"""壁纸安全模式专项验收 (隔离临时库, 不碰真实数据)。

覆盖: 实体壁纸/图库原图/当前桌面/回收站的分级聚合; 来源与当前归属冲突;
人工重归属/解除归属; 同名文件替换; MD5 多来源; NULL 不算普通。
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import utils.paths as upaths
import web.server as ws
from core.wallpaper_trace import file_change_token, md5_cached
from db.store import PixivDatabase, PSt, WSt

def _png_bytes(color=(5, 6, 7), size=(16, 12)) -> bytes:
    from io import BytesIO
    from PIL import Image
    buf = BytesIO()
    Image.new("RGB", size, color).save(buf, "PNG")
    return buf.getvalue()


TAMPER_AFTER = b"TAMPER-BYTES"
LEGACY_CHANGED = b"LEGACY-PATH-CHANGED"
MANUAL_ONLY = b"MANUAL-ONLY-NORMAL-BYTES"
CROPPED_R18 = b"CROPPED-R18-BYTE-ONLY"
CROPPED_NORMAL = _png_bytes((9, 9, 9))      # 真实可解码, 正对照缩略图可生成
AUTO_SCAN = b"AUTO-SCAN-NORMAL-BYTES"
STALE_NORMAL = _png_bytes((11, 22, 33))     # 旧地址正对照: 真实 PNG
R18_SWAP = b"R18-BYTES"                     # 与 990002 页同字节 (已登记受限)
REVEAL_R18 = _png_bytes((180, 10, 10))      # 可解码的 R18 壁纸: 验证大图「显示」放行
RAPID_BEFORE = b"RAPID-BEFORE-BYTES"   # 18 字节
RAPID_AFTER = b"RAPID-AFTERX-BYTES"    # 18 字节 (等长不同内容)
OPEN_WRITER_BEFORE = b"OPEN-WRITER-BEFORE"   # 18 字节, 写入句柄保持打开
OPEN_WRITER_AFTER = b"OPEN-WRITER-AFTERX"    # 18 字节, 同句柄写入


def _write(p: Path, data: bytes) -> None:
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(data)


def build(demo: Path):
    img, wall, trash = demo / "img", demo / "wall", demo / "trash"
    for d in (img, wall, trash):
        d.mkdir(parents=True, exist_ok=True)

    normal = b"NORMAL-BYTES"
    r18 = b"R18-BYTES"
    unknown = b"UNKNOWN-BYTES"
    replaced = b"REPLACED-AFTER-INDEX"
    legacy = b"LEGACY-PATH-NO-MD5"
    legacy_changed = LEGACY_CHANGED

    files = {
        "normal_p0.png": normal,
        "r18_p0.png": r18,
        "unknown_p0.png": unknown,
        "dup_p0.png": r18,          # 与 R18 同字节, 登记在普通作品下
        "replaced_p0.png": normal,
        "legacy_p0.png": legacy,
        "independent_p0.png": normal,
        "auto_scan_p0.png": AUTO_SCAN,
        "stale_src_p0.png": STALE_NORMAL,
    }
    for name, data in files.items():
        _write(img / name, data)
    _write(wall / "normal_wall.png", normal)
    _write(wall / "r18_wall.png", r18)
    _write(wall / "unknown_wall.png", unknown)
    _write(wall / "conflict_wall.png", r18)
    _write(wall / "manual_wall.png", normal)
    _write(wall / "replaced_wall.png", normal)
    _write(wall / "independent_wall.png", normal)
    _write(wall / "tamper_wall.png", normal)
    # 图库没有任何字节匹配, 只有手工归属普通 (不构成真实来源)
    _write(wall / "manual_only_wall.png", MANUAL_ONLY)
    _write(wall / "rapid_wall.png", RAPID_BEFORE)
    _write(wall / "open_writer_wall.png", OPEN_WRITER_BEFORE)
    # 旧地址场景: 先普通, 随后同路径换成 R18 已登记内容
    _write(wall / "stale_url_wall.png", STALE_NORMAL)
    _write(wall / "reveal_r18_wall.png", REVEAL_R18)
    _write(trash / "wall_r18_in_normal_trash.png", r18)
    _write(trash / "990005_p0.png", r18)
    _write(trash / "manual_only_trash.png", MANUAL_ONLY)
    _write(trash / "cropped_r18_trash.png", CROPPED_R18)
    _write(trash / "cropped_normal_trash.png", CROPPED_NORMAL)
    # Pixiv 侧已失效 (deleted_at) 的作品: 本地分级仍明确, 不能当作未知
    _write(img / "deleted_normal_p0.png", _png_bytes((21, 22, 23)))
    _write(img / "deleted_r18_p0.png", _png_bytes((24, 25, 26)))

    db = PixivDatabase(str(demo / "pixiv.db"))
    try:
        db.upsert_author("1", "作者")
        for aid, title, rating, rel in (
                ("990001", "普通", 0, "normal_p0.png"),
                ("990002", "受限", 1, "r18_p0.png"),
                ("990003", "未知", 0, "unknown_p0.png"),
                ("990004", "普通副本", 0, "dup_p0.png"),
                ("990006", "替换前普通", 0, "replaced_p0.png"),
                ("990008", "独立普通", 0, "independent_p0.png"),
                ("990009", "扫描普通", 0, "auto_scan_p0.png"),
                ("990010", "旧地址普通", 0, "stale_src_p0.png"),
                ("990011", "已失效普通", 0, "deleted_normal_p0.png"),
                ("990012", "已失效受限", 1, "deleted_r18_p0.png")):
            db.change_work_status(aid, WSt.DONE, title=title, total_pages=1,
                                  author_id="1", is_r18=rating)
            db.mark_page_status(aid, 0, PSt.DONE, local_path=rel,
                                md5=md5_cached(img / rel))
        # 旧库记录: 路径登记在, 但 MD5 为空 (只能当线索, 不能确认普通)
        db.change_work_status("990007", WSt.DONE, title="空MD5旧页", total_pages=1,
                              author_id="1", is_r18=0)
        db.mark_page_status("990007", 0, PSt.DONE, local_path="legacy_p0.png")
        db.conn.execute("UPDATE artworks SET is_r18=NULL WHERE artwork_id='990003'")
        # 当前桌面/回收站用: 一张已回收的 R18 页
        db.change_work_status("990005", WSt.DONE, title="回收受限", total_pages=1,
                              author_id="1", is_r18=1)
        db.mark_page_status("990005", 0, PSt.DONE, local_path="990005_p0.png",
                            md5=md5_cached(trash / "990005_p0.png"))
        db.conn.execute(
            "UPDATE pages SET trashed_at=datetime('now'), "
            "trash_rel_path='990005_p0.png' WHERE artwork_id='990005'")
        # 实体壁纸索引
        rows = [
            ("normal_wall.png", "990001", "990001", "md5"),
            ("r18_wall.png", "990002", "990002", "md5"),
            ("unknown_wall.png", "", "", "manual"),
            # 人工改到普通作品, 但来源仍是 R18
            ("conflict_wall.png", "990004", "990002", "manual"),
            ("manual_wall.png", "990004", "990001", "manual"),
            ("replaced_wall.png", "990001", "990001", "manual"),
            # 没有路径登记, 但字节与普通页一致 → 独立内容身份可确认普通
            ("independent_wall.png", "", "", "manual"),
            # 等长改写场景: 索引/来源普通, 预热后原地换内容
            ("tamper_wall.png", "990001", "990001", "manual"),
            # 只有手工归属普通, 来源为空, 图库无字节匹配 → 不能放行
            ("manual_only_wall.png", "990001", "", "manual"),
            # 快速连续等长改写: ChangeTime 可能同刻, 靠 USN 组合令牌识别
            ("rapid_wall.png", "990001", "990001", "manual"),
            # 写入句柄未关闭: 令牌/大小/mtime 不变, 靠「拒绝写句柄」判定仍未知
            ("open_writer_wall.png", "990001", "990001", "manual"),
            # 旧地址: 字节与普通页一致 (独立内容身份)
            ("stale_url_wall.png", "990010", "990010", "manual"),
            # 大图「显示」: 显式 _reveal=1 时放行这一张真实字节
            ("reveal_r18_wall.png", "990002", "990002", "md5"),
        ]
        for name, aid, src_aid, kind in rows:
            db.conn.execute(
                "INSERT INTO wallpaper_files(file_name, dir, mtime, size, md5, "
                "width, height, change_token, artwork_id, page_num, "
                "source_artwork_id, source_page_num, match_kind, confidence, "
                "scanned_at) "
                "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))",
                (name, str(wall), (wall / name).stat().st_mtime,
                 (wall / name).stat().st_size, md5_cached(wall / name),
                 0, 0, file_change_token(wall / name),
                 aid or None, 0 if aid else None,
                 src_aid or None, 0 if src_aid else None, kind, 1.0))
        # 同名替换: 索引仍是普通来源, 文件内容已换掉 (无图库命中)
        _write(wall / "replaced_wall.png", replaced)
        db.conn.commit()
        # 图库原图引用
        for aid, rel in (("990001", "normal_p0.png"), ("990002", "r18_p0.png"),
                         ("990003", "unknown_p0.png"), ("990004", "dup_p0.png"),
                         ("990006", "replaced_p0.png"),
                         ("990007", "legacy_p0.png"),
                         ("990008", "independent_p0.png"),
                         ("990010", "stale_src_p0.png"),
                         ("990011", "deleted_normal_p0.png"),
                         ("990012", "deleted_r18_p0.png")):
            db.record_wallpaper_usage(aid, 0, str(img / rel), "library")
        db.backfill_library_wallpaper_entries(img_root=img, wall_dir=wall)
        # Pixiv 侧已失效: deleted_at 只表示作品页不在了, 不改变本地已记录的分级
        db.conn.execute(
            "UPDATE artworks SET deleted_at='2026-09-13 20:24:11' "
            "WHERE artwork_id IN ('990011','990012')")
        # 人工重归属到普通 (来源仍是 R18)
        db.conn.execute(
            "UPDATE wallpaper_library_entries SET owner_mode='manual', "
            "owner_artwork_id='990004', owner_page_num=0 "
            "WHERE source_artwork_id='990002'")
        # 解除归属 (来源仍是 R18)
        db.conn.execute(
            "UPDATE wallpaper_library_entries SET owner_mode='cleared', "
            "owner_artwork_id='', owner_page_num=NULL "
            "WHERE source_artwork_id='990001'")
        # 同名替换
        _write(img / "replaced_p0.png", replaced)
        # 壁纸回收站: 原作品普通, 但回收文件与 R18 页同字节
        db.conn.execute(
            "INSERT INTO wallpaper_trash(id, original_name, original_dir, "
            "trash_rel, metadata_json, trashed_at) VALUES(1,?,?,?,?,datetime('now'))",
            ("x.png", str(wall),
             "wall_r18_in_normal_trash.png",
             json.dumps({"artwork_id": "990001", "size": len(r18)})))
        # 裁剪图: 字节与原图不同, 真实来源 R18, 当前归属普通 → 遮挡
        db.conn.execute(
            "INSERT INTO wallpaper_trash(id, original_name, original_dir, "
            "trash_rel, metadata_json, trashed_at) VALUES(2,?,?,?,?,datetime('now'))",
            ("cropped_r18.png", str(wall), "cropped_r18_trash.png",
             json.dumps({"artwork_id": "990001", "source_artwork_id": "990002",
                         "match_kind": "manual", "size": len(CROPPED_R18)})))
        # 只有手工归属普通, 来源为空, 无图库字节匹配 → 未知
        db.conn.execute(
            "INSERT INTO wallpaper_trash(id, original_name, original_dir, "
            "trash_rel, metadata_json, trashed_at) VALUES(3,?,?,?,?,datetime('now'))",
            ("manual_only_trash.png", str(wall), "manual_only_trash.png",
             json.dumps({"artwork_id": "990001", "match_kind": "manual",
                         "size": len(MANUAL_ONLY)})))
        # 真实来源与当前归属都普通 → 放行
        db.conn.execute(
            "INSERT INTO wallpaper_trash(id, original_name, original_dir, "
            "trash_rel, metadata_json, trashed_at) VALUES(4,?,?,?,?,datetime('now'))",
            ("cropped_normal.png", str(wall), "cropped_normal_trash.png",
             json.dumps({"artwork_id": "990001", "source_artwork_id": "990001",
                         "match_kind": "manual", "size": len(CROPPED_NORMAL)})))
        db.conn.commit()
    finally:
        db.close()


def run() -> None:
    with tempfile.TemporaryDirectory(prefix="safemode_") as td:
        demo = Path(td)
        build(demo)
        wall = demo / "wall"
        orig_ud, orig_dr = upaths.user_data, upaths.data_root
        orig_cd, orig_cf = ws.candidates_dir, ws._wallpaper_file
        upaths.user_data = lambda rel: demo / str(rel)
        upaths.data_root = lambda: demo
        ws.candidates_dir = lambda cur=None: wall
        ws._wallpaper_file = lambda: None
        try:
            client = ws.create_app().test_client()
            j = client.get("/api/wallpaper/files").get_json()
            assert j["ok"], j
            items = {x["name"]: x for x in j["items"]}
            lib = {x["name"]: x for x in j["library_items"]}
            checks = {
                "normal_wall.png": 0,
                "r18_wall.png": 1,
                "unknown_wall.png": None,
                "conflict_wall.png": 1,      # 普通归属不能放行 R18 来源
                "manual_wall.png": 0,
                "replaced_wall.png": None,   # 同名替换后索引身份失效
                "independent_wall.png": 0,   # 字节与普通页一致 = 独立可信身份
                "tamper_wall.png": 0,        # 预热时内容未变
                "manual_only_wall.png": None,  # 手工归属普通不能证明来源
                "rapid_wall.png": 0,         # 尚未改写
                "open_writer_wall.png": 0,   # 写入句柄未打开时内容未变
                "stale_url_wall.png": 0,     # 旧地址正对照
            }
            for name, want in checks.items():
                assert items[name]["is_r18"] == want, (
                    name, items[name]["is_r18"], want)
            lib_checks = {
                "normal_p0.png": 0,
                "r18_p0.png": 1,
                "unknown_p0.png": None,
                "dup_p0.png": 1,             # MD5 多来源, 任一 R18 就遮挡
                "replaced_p0.png": None,     # 有效 MD5 同路径替换
                "legacy_p0.png": None,       # 空 MD5 旧登记只能当线索
                "independent_p0.png": 0,     # 独立可信内容身份
                "deleted_normal_p0.png": 0, # Pixiv 页已失效, 本地分级明确普通
                "deleted_r18_p0.png": 1,    # 页失效不改变受限分级
            }
            for name, want in lib_checks.items():
                assert lib[name]["is_r18"] == want, (
                    name, lib[name]["is_r18"], want)

            # 已失效作品的实际发图: 普通放行真实字节, 受限仍占位
            r_dn = client.get(lib["deleted_normal_p0.png"]["url"])
            assert (r_dn.status_code == 200
                    and r_dn.mimetype == "image/png"), \
                (r_dn.status_code, r_dn.mimetype)
            r_dr = client.get(lib["deleted_r18_p0.png"]["url"])
            assert (r_dr.status_code != 200
                    or r_dr.mimetype == "image/svg+xml"), r_dr.mimetype

            # 当前桌面: 未知保持未知, 冲突与 R18 不放行
            for name, want in (("normal_wall.png", 0),
                               ("r18_wall.png", 1),
                               ("unknown_wall.png", None),
                               ("conflict_wall.png", 1),
                               ("replaced_wall.png", None),
                               ("independent_wall.png", 0),
                               ("tamper_wall.png", 0),
                               ("manual_only_wall.png", None)):
                ws._wallpaper_file = lambda n=name: wall / n
                cur = client.get("/api/wallpaper/current").get_json()
                assert cur["active"], (name, cur)
                assert cur["is_r18"] == want, (name, cur.get("is_r18"), want)
            # 图库内路径: 明确普通
            ws._wallpaper_file = lambda: demo / "img" / "normal_p0.png"
            cur = client.get("/api/wallpaper/current").get_json()
            assert cur["is_r18"] == 0, cur.get("is_r18")
            # 空 MD5 旧路径: 即使内容没换也不能确认普通
            ws._wallpaper_file = lambda: demo / "img" / "legacy_p0.png"
            cur = client.get("/api/wallpaper/current").get_json()
            assert cur["is_r18"] is None, cur.get("is_r18")

            # 等长原地改写 + 还原 mtime: ChangeTime 缓存键必须让 MD5 重算
            if os.name == "nt":
                tamper = wall / "tamper_wall.png"
                st = tamper.stat()
                old_md5 = md5_cached(tamper)
                _write(tamper, TAMPER_AFTER)
                os.utime(tamper, ns=(st.st_atime_ns, st.st_mtime_ns))
                assert tamper.stat().st_size == st.st_size
                assert md5_cached(tamper) != old_md5, "等长改写后 MD5 缓存必须失效"
                items2 = {x["name"]: x for x in
                          client.get("/api/wallpaper/files").get_json()["items"]}
                assert items2["tamper_wall.png"]["is_r18"] is None, \
                    items2["tamper_wall.png"]
                ws._wallpaper_file = lambda: tamper
                cur2 = client.get("/api/wallpaper/current").get_json()
                assert cur2["is_r18"] is None, cur2.get("is_r18")
                # 空 MD5 旧路径被替换: 仍然未知
                _write(demo / "img" / "legacy_p0.png", LEGACY_CHANGED)
                ws._wallpaper_file = lambda: demo / "img" / "legacy_p0.png"
                cur3 = client.get("/api/wallpaper/current").get_json()
                assert cur3["is_r18"] is None, cur3.get("is_r18")

                # 快速连续等长改写: ChangeTime 可能同刻撞值, USN 组合令牌必须变化
                from core.wallpaper_trace import file_change_token as _fct
                rapid = wall / "rapid_wall.png"
                rst = rapid.stat()
                tok0 = _fct(rapid)
                _write(rapid, RAPID_AFTER)
                os.utime(rapid, ns=(rst.st_atime_ns, rst.st_mtime_ns))
                tok1 = _fct(rapid)
                now = rapid.stat()
                assert now.st_size == rst.st_size, (now.st_size, rst.st_size)
                assert now.st_mtime_ns == rst.st_mtime_ns, (
                    now.st_mtime_ns, rst.st_mtime_ns)
                assert tok0 and tok1 and tok0 != tok1, (tok0, tok1)
                items_rapid = {x["name"]: x for x in
                               client.get("/api/wallpaper/files").get_json()["items"]}
                assert items_rapid["rapid_wall.png"]["is_r18"] is None, \
                    items_rapid["rapid_wall.png"]
                ws._wallpaper_file = lambda: rapid
                cur_rapid = client.get("/api/wallpaper/current").get_json()
                assert cur_rapid["is_r18"] is None, cur_rapid.get("is_r18")
                # 令牌整体不可用 (模拟非 NTFS/读取失败) 时也不能凭旧索引放行
                saved_fct = ws.file_change_token
                ws.file_change_token = lambda _p: ""
                try:
                    items_no = {x["name"]: x for x in
                                client.get("/api/wallpaper/files").get_json()["items"]}
                finally:
                    ws.file_change_token = saved_fct
                assert items_no["rapid_wall.png"]["is_r18"] is None, \
                    items_no["rapid_wall.png"]

                # 写入句柄未关闭: 复合令牌仍同值, 必须靠「拒绝写句柄」保持占位
                ow = wall / "open_writer_wall.png"
                ow_before = ow.read_bytes()
                assert len(ow_before) == len(OPEN_WRITER_AFTER)
                fh = open(ow, "r+b")
                try:
                    fh.seek(0)
                    fh.write(OPEN_WRITER_AFTER)
                    fh.flush()
                    assert ow.stat().st_size == len(ow_before)
                    items_ow = {x["name"]: x for x in
                                client.get("/api/wallpaper/files").get_json()["items"]}
                    assert items_ow["open_writer_wall.png"]["is_r18"] is None, \
                        items_ow["open_writer_wall.png"]
                    ws._wallpaper_file = lambda: ow
                    cur_ow = client.get("/api/wallpaper/current").get_json()
                    assert cur_ow["is_r18"] is None, cur_ow.get("is_r18")
                    # 旧地址同样不能把写入中的像素发出去
                    r_ow = client.get(items_ow["open_writer_wall.png"]["url"])
                    assert (r_ow.status_code != 200
                            or r_ow.get_data() != OPEN_WRITER_AFTER), r_ow.status_code
                    assert (r_ow.status_code != 200
                            or r_ow.mimetype == "image/svg+xml")
                finally:
                    fh.close()
                # 句柄关闭后内容已与索引不符 → 仍为未知; 且列表/当前桌面一致
                items_ow2 = {x["name"]: x for x in
                             client.get("/api/wallpaper/files").get_json()["items"]}
                assert items_ow2["open_writer_wall.png"]["is_r18"] is None, \
                    items_ow2["open_writer_wall.png"]
                cur_ow2 = client.get("/api/wallpaper/current").get_json()
                assert cur_ow2["is_r18"] is None, cur_ow2.get("is_r18")

                # 旧图片地址: 同路径换入 R18 后, 旧 URL/旧缩略图必须只给占位
                su = wall / "stale_url_wall.png"
                j_su = client.get("/api/wallpaper/files").get_json()
                item_su = next(x for x in j_su["items"]
                               if x["name"] == "stale_url_wall.png")
                assert item_su["is_r18"] == 0, item_su
                url_su, thumb_su = item_su["url"], item_su["thumb"]
                r_ok = client.get(url_su)
                assert r_ok.status_code == 200 and r_ok.get_data() == STALE_NORMAL, \
                    (r_ok.status_code, len(r_ok.get_data()))
                r_thumb = client.get(thumb_su)
                assert r_thumb.status_code == 200 and r_thumb.mimetype == "image/jpeg", \
                    (r_thumb.status_code, r_thumb.mimetype)
                _write(su, R18_SWAP)
                j_su2 = client.get("/api/wallpaper/files").get_json()
                item2 = next(x for x in j_su2["items"]
                             if x["name"] == "stale_url_wall.png")
                assert item2["is_r18"] in (1, None), item2
                # 2026-12-06: 列表不再为「内容已变」同步全文哈希; 未知(None)同样遮挡,
                # 真正安全由下面旧 URL/缩略图必须占位来证明。
                for u in (url_su, thumb_su):
                    rr = client.get(u)
                    assert rr.status_code != 200 or rr.get_data() != R18_SWAP, \
                        (u, rr.status_code)
                    assert rr.status_code != 200 or rr.mimetype == "image/svg+xml", \
                        (u, rr.mimetype)

                # 大图「🔒 显示」: 显式 _reveal=1 时放行这一张真实字节;
                # 不带标记的列表/常规地址仍必须占位, 安全模式不能整体失效。
                j_rev = client.get("/api/wallpaper/files").get_json()
                rev = next(x for x in j_rev["items"]
                           if x["name"] == "reveal_r18_wall.png")
                assert rev["is_r18"] == 1, rev
                for u in (rev["url"], rev["thumb"]):
                    rr = client.get(u)
                    assert rr.status_code != 200 or rr.get_data() != REVEAL_R18, \
                        (u, rr.status_code)
                    assert rr.status_code != 200 or rr.mimetype == "image/svg+xml", \
                        (u, rr.mimetype)
                rr_rev = client.get(rev["url"] + "&_reveal=1")
                assert (rr_rev.status_code == 200
                        and rr_rev.get_data() == REVEAL_R18), \
                    (rr_rev.status_code, rr_rev.mimetype)
                rr_rev_thumb = client.get(rev["thumb"] + "&_reveal=1")
                assert (rr_rev_thumb.status_code == 200
                        and rr_rev_thumb.mimetype == "image/jpeg"), \
                    (rr_rev_thumb.status_code, rr_rev_thumb.mimetype)
                assert rr_rev_thumb.get_data().startswith(b"\xff\xd8")

                # 壁纸库「图库原图」: url/thumb 必须带 wp=1 并走同一安全门禁
                j_lib = client.get("/api/wallpaper/files").get_json()
                lib_su = next(x for x in j_lib["library_items"]
                              if x["name"] == "stale_src_p0.png")
                assert "wp=1" in lib_su["url"] and "wp=1" in lib_su["thumb"], lib_su
                r_lib = client.get(lib_su["url"])
                assert r_lib.status_code == 200 and r_lib.get_data() == STALE_NORMAL, \
                    (r_lib.status_code, len(r_lib.get_data()))
                r_lib_thumb = client.get(lib_su["thumb"])
                assert (r_lib_thumb.status_code == 200
                        and r_lib_thumb.mimetype == "image/jpeg"), r_lib_thumb.mimetype
                # 同路径换入已登记 R18 内容后, 旧 url/thumb 只能回占位
                _write(demo / "img" / "stale_src_p0.png", R18_SWAP)
                j_lib2 = client.get("/api/wallpaper/files").get_json()
                lib2 = next(x for x in j_lib2["library_items"]
                            if x["name"] == "stale_src_p0.png")
                assert lib2["is_r18"] == 1, lib2
                for u in (lib_su["url"], lib_su["thumb"]):
                    rr = client.get(u)
                    assert rr.status_code != 200 or rr.get_data() != R18_SWAP, \
                        (u, rr.status_code)
                    assert rr.status_code != 200 or rr.mimetype == "image/svg+xml", \
                        (u, rr.mimetype)
                # 当前桌面直接来自图库: 旧缩略图地址同样占位
                ws._wallpaper_file = lambda: demo / "img" / "stale_src_p0.png"
                cur_lib = client.get("/api/wallpaper/current").get_json()
                assert cur_lib["is_r18"] == 1, cur_lib.get("is_r18")
                cur_thumb = str((cur_lib.get("file") or {}).get("thumb") or "")
                assert "wp=1" in cur_thumb, cur_thumb
                rr = client.get(cur_thumb)
                assert rr.status_code != 200 or rr.get_data() != R18_SWAP, rr.status_code
                assert rr.status_code != 200 or rr.mimetype == "image/svg+xml"

                # 源文件缺失: 开启安全模式后不能回退历史稳定缩略图
                miss = wall / "missing_thumb.png"
                _write(miss, STALE_NORMAL)
                saved_lc = ws.load_config
                cfg_off = dict(ws.load_config())
                cfg_off["safemode"] = {"enabled": False}
                ws.load_config = lambda: cfg_off
                try:
                    r_pre = client.get(
                        "/api/local-img?root=wall&p=missing_thumb.png&thumb=1")
                    assert (r_pre.status_code == 200
                            and r_pre.mimetype == "image/jpeg"), r_pre.mimetype
                    r_pre.close()   # send_file 响应: 及时关掉句柄, 临时目录才能清理
                finally:
                    ws.load_config = saved_lc
                miss.unlink()
                r_post = client.get(
                    "/api/local-img?root=wall&p=missing_thumb.png&thumb=1")
                assert (r_post.status_code != 200
                        or r_post.mimetype == "image/svg+xml"), \
                    (r_post.status_code, r_post.mimetype)
                assert r_post.status_code != 200 or r_post.get_data() != STALE_NORMAL
                r_full = client.get("/api/local-img?root=wall&p=missing_thumb.png")
                assert (r_full.status_code != 200
                        or r_full.mimetype == "image/svg+xml"), r_full.mimetype

                # 回收站预览: 受限裁剪图占位, 普通裁剪图正常发真实像素
                t_r18 = client.get(
                    "/api/local-img?root=trash&thumb=1&p=cropped_r18_trash.png")
                assert t_r18.status_code != 200 or t_r18.mimetype == "image/svg+xml"
                t_norm = client.get(
                    "/api/local-img?root=trash&thumb=1&p=cropped_normal_trash.png")
                assert t_norm.status_code == 200 and t_norm.mimetype == "image/jpeg", \
                    (t_norm.status_code, t_norm.mimetype)
                assert t_norm.get_data().startswith(b"\xff\xd8")

            # 壁纸回收站: 字节命中 + 真实来源 + 当前归属一起参与分级
            tr = client.get("/api/wallpaper/trash").get_json()
            assert tr["ok"], tr
            trash = {x["name"]: x for x in tr["items"]}
            assert trash["x.png"]["is_r18"] == 1, trash["x.png"]
            # 裁剪图字节不命中原图, 但真实来源 R18 → 遮挡
            assert trash["cropped_r18.png"]["is_r18"] == 1, trash["cropped_r18.png"]
            # 只有手工归属普通且无字节命中 → 未知
            assert trash["manual_only_trash.png"]["is_r18"] is None, \
                trash["manual_only_trash.png"]
            # 真实来源与当前归属都普通 → 放行
            assert trash["cropped_normal.png"]["is_r18"] == 0, trash["cropped_normal.png"]

            # 快扫: 只改 mtime 不改字节, 手工归属不得回填成真实来源;
            # 可核实的自动来源仍应正常写入。
            from core.wallpaper_index import scan_wall_dir
            manual_only = wall / "manual_only_wall.png"
            now = time.time() + 5
            os.utime(manual_only, (now, now))
            _write(wall / "auto_scan_wall.png", AUTO_SCAN)
            scan_wall_dir(lambda: PixivDatabase(str(demo / "pixiv.db")), wall,
                          deep=False)
            with PixivDatabase(str(demo / "pixiv.db")) as db:
                row = dict(db.conn.execute(
                    "SELECT * FROM wallpaper_files WHERE file_name='manual_only_wall.png'"
                ).fetchone())
                auto = dict(db.conn.execute(
                    "SELECT * FROM wallpaper_files WHERE file_name='auto_scan_wall.png'"
                ).fetchone())
            assert row["artwork_id"] == "990001" and row["match_kind"] == "manual", row
            assert row["source_artwork_id"] is None, row
            assert auto["match_kind"] == "md5" and auto["source_artwork_id"] == "990009", auto
            items4 = {x["name"]: x for x in
                      client.get("/api/wallpaper/files").get_json()["items"]}
            assert items4["manual_only_wall.png"]["is_r18"] is None, \
                items4["manual_only_wall.png"]
            assert items4["auto_scan_wall.png"]["is_r18"] == 0, items4["auto_scan_wall.png"]

            # 图库回收站: 原页 R18 → 1
            lt = client.get("/api/library/trash/list?kind=page").get_json()
            assert lt["items"], lt
            assert lt["items"][0]["is_r18"] == 1, lt["items"][0]
        finally:
            upaths.user_data, upaths.data_root = orig_ud, orig_dr
            ws.candidates_dir, ws._wallpaper_file = orig_cd, orig_cf


def main() -> int:
    run()
    print("RESULT: ALL PASS")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
