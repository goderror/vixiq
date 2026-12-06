# -*- coding: utf-8 -*-
"""T211 壁纸归属联动: 作者/作品标签在两类条目上的读取与刷新。

隔离临时库验证:
- 实体与图库原图统一返回作者 ID、作者显示名、只读 artwork_tags;
- 继承/人工/解除归属; 回收作品不回退标签;
- 去重作品分块查询 (>400), 不触发 SQLite 变量上限;
- 保存壁纸标签不修改图库作品标签;
- 修改作者/标签/壁纸归属后重新读取立即生效。
"""
from __future__ import annotations

import json
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import utils.paths as upaths  # noqa: E402
import web.server as ws  # noqa: E402
from core.wallpaper_index import upsert_wall_file  # noqa: E402
from db.store import PixivDatabase, PSt, WSt  # noqa: E402


def _tags(db, aid):
    return sorted(r[0] for r in db.conn.execute(
        "SELECT t.tag_name FROM artwork_tags at JOIN tags t ON t.tag_id=at.tag_id "
        "WHERE at.artwork_id=?", (aid,)))


def run() -> None:
    tmp = Path(tempfile.mkdtemp(prefix="wfowner_"))
    img, wall = tmp / "img", tmp / "wall"
    wall.mkdir(parents=True, exist_ok=True)
    db_path = tmp / "pixiv.db"
    rels = {
        "201": "作者甲_201/one.png",
        "202": "作者乙_202/two.png",
        "203": "作者甲_203/trashed.png",
        "204": "作者乙_204/manual.png",
    }
    for rel in rels.values():
        p = img / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"IMG:" + rel.encode("utf-8"))
    for name in ("owned.jpg", "orphan.jpg", "trashed.jpg"):
        (wall / name).write_bytes(b"WALL:" + name.encode("utf-8"))

    with PixivDatabase(str(db_path)) as db:
        db.upsert_author("1", "作者甲")
        db.upsert_author("2", "作者乙")
        for aid, rel in rels.items():
            db.change_work_status(aid, WSt.DONE, title="作品" + aid, total_pages=1,
                                  author_id="1" if aid in ("201", "203") else "2",
                                  is_r18=0)
            db.mark_page_status(aid, 0, PSt.DONE, local_path=rel)
        db.set_artwork_tags("201", ["共同标签", "作品标签A"])
        db.set_artwork_tags("202", ["共同标签", "作品标签B"])
        db.set_artwork_tags("203", ["回收标签"])
        db.set_artwork_tags("204", ["手工标签"])
        db.conn.execute("UPDATE artworks SET trashed_at=datetime('now') WHERE artwork_id='203'")
        db.conn.commit()
        upsert_wall_file(db, wall, wall / "owned.jpg", "201", 0, "manual", 1.0)
        upsert_wall_file(db, wall, wall / "orphan.jpg", "", None, "manual", 0)
        upsert_wall_file(db, wall, wall / "trashed.jpg", "203", 0, "manual", 1.0)
        db.conn.execute(
            "UPDATE wallpaper_files SET labels_json=? WHERE file_name='orphan.jpg'",
            (json.dumps(["共同标签"], ensure_ascii=False),))
        db.conn.commit()
        for aid, rel in rels.items():
            db.record_wallpaper_usage(aid, 0, str(img / rel), "library")
        st = db.backfill_library_wallpaper_entries(img_root=img, wall_dir=wall)
        assert st["created"] == 4, st
        db.conn.execute(
            "UPDATE wallpaper_library_entries SET owner_mode='manual', "
            "owner_artwork_id='204', owner_page_num=0, revision=revision+1 "
            "WHERE source_artwork_id='202'")
        db.conn.execute(
            "UPDATE wallpaper_library_entries SET owner_mode='cleared', "
            "owner_artwork_id='', owner_page_num=NULL, revision=revision+1 "
            "WHERE source_artwork_id='203'")
        db.conn.commit()

    orig_ud, orig_dr = upaths.user_data, upaths.data_root
    orig_cd, orig_cf = ws.candidates_dir, ws._wallpaper_file
    upaths.user_data = lambda rel: tmp / str(rel)
    upaths.data_root = lambda: tmp
    ws.candidates_dir = lambda cur=None: wall
    ws._wallpaper_file = lambda: None
    try:
        client = ws.create_app().test_client()
        j = client.get("/api/wallpaper/files").get_json()
        assert j["ok"] is True, j
        items = {x["name"]: x for x in j["items"]}
        # 默认无参数保持旧契约: library_entries 含全部引用条目
        libs = {x["source_artwork_id"]: x for x in j["library_entries"]}
        assert set(items) == {"owned.jpg", "orphan.jpg", "trashed.jpg"}, sorted(items)
        assert set(libs) == {"201", "202", "203", "204"}, sorted(libs)

        owned = items["owned.jpg"]
        assert owned["author_id"] == "1" and owned["author_name"] == "作者甲", owned
        assert owned["artwork_tags"] == ["作品标签A", "共同标签"], owned
        orphan = items["orphan.jpg"]
        assert orphan["artwork_id"] == "" and orphan["author_id"] == "", orphan
        assert orphan["artwork_tags"] == [] and orphan["labels"] == ["共同标签"], orphan
        trashed = items["trashed.jpg"]
        assert trashed["artwork_id"] == "203", trashed
        assert trashed["author_id"] == "" and trashed["artwork_tags"] == [], trashed

        inherit = libs["201"]
        assert inherit["owner_mode"] == "inherit", inherit
        assert inherit["owner_author_id"] == "1", inherit
        assert inherit["owner_author_name"] == "作者甲", inherit
        assert inherit["artwork_tags"] == ["作品标签A", "共同标签"], inherit
        manual = libs["202"]
        assert manual["owner_mode"] == "manual" and manual["artwork_id"] == "204", manual
        assert manual["owner_author_name"] == "作者乙", manual
        assert manual["artwork_tags"] == ["手工标签"], manual
        cleared = libs["203"]
        assert cleared["artwork_id"] == "" and cleared["owner_mode"] == "cleared", cleared
        assert cleared["owner_author_name"] == "", cleared
        assert cleared["artwork_tags"] == [], cleared
        # 来源作者与作品标签分开: 解除归属后来源信息仍保留, 但不回退标签
        assert cleared["author_name"] == "作者甲", cleared
        assert "回收标签" not in cleared["artwork_tags"], cleared
        assert libs["204"]["artwork_tags"] == ["手工标签"], libs["204"]

        # 保存壁纸标签只改壁纸侧, 图库作品标签保持原值
        target = {"entry_id": owned["entry_id"], "kind": "file",
                  "name": owned["name"], "dir": owned["dir"],
                  "path": owned["path"], "size": owned["size"],
                  "mtime_ns": owned["mtime_ns"], "file_id": owned["file_id"],
                  "md5": owned["md5"]}
        r = client.post("/api/wallpaper/entries/labels", json={
            "entry_ids": ["file:owned.jpg"],
            "targets": [target], "wall_dir": str(wall),
            "mode": "replace", "labels": ["壁纸词"],
        }).get_json()
        assert r.get("ok") is True, r
        with PixivDatabase(str(db_path)) as db:
            assert _tags(db, "201") == ["作品标签A", "共同标签"]
        j2 = client.get("/api/wallpaper/files").get_json()
        assert {x["name"]: x for x in j2["items"]}["owned.jpg"]["labels"] == ["壁纸词"]

        # 作品/作者/标签变更后重新读取立即生效（无需重扫壁纸夹）
        with PixivDatabase(str(db_path)) as db:
            db.set_artwork_tags("201", ["最新标签"])
            db.upsert_author("1", "新作者名")
        j3 = client.get("/api/wallpaper/files").get_json()
        owned3 = {x["name"]: x for x in j3["items"]}["owned.jpg"]
        lib3 = {x["source_artwork_id"]: x for x in j3["library_entries"]}["201"]
        assert owned3["author_name"] == "新作者名", owned3
        assert owned3["artwork_tags"] == ["最新标签"], owned3
        assert lib3["owner_author_name"] == "新作者名", lib3
        assert lib3["artwork_tags"] == ["最新标签"], lib3

        # 修改壁纸归属后, 作者与作品标签随新归属重算
        with PixivDatabase(str(db_path)) as db:
            db.conn.execute(
                "UPDATE wallpaper_files SET artwork_id='202' WHERE file_name='owned.jpg'")
            db.conn.commit()
        j4 = client.get("/api/wallpaper/files").get_json()
        owned4 = {x["name"]: x for x in j4["items"]}["owned.jpg"]
        assert owned4["author_name"] == "作者乙", owned4
        assert owned4["artwork_tags"] == ["作品标签B", "共同标签"], owned4

        # 去重作品分块: >400 个 ID 仍能返回首尾标签
        with PixivDatabase(str(db_path)) as db:
            ids = [str(900000 + i) for i in range(410)]
            for aid in ids:
                db.change_work_status(aid, WSt.DONE, title="批量" + aid,
                                      total_pages=1, author_id="1")
            db.conn.execute("INSERT OR IGNORE INTO tags(tag_name) VALUES('分块甲')")
            db.conn.execute("INSERT OR IGNORE INTO tags(tag_name) VALUES('分块乙')")
            tids = {r[0]: r[1] for r in db.conn.execute(
                "SELECT tag_name, tag_id FROM tags WHERE tag_name IN ('分块甲','分块乙')")}
            db.conn.execute("INSERT OR IGNORE INTO artwork_tags(artwork_id,tag_id) VALUES(?,?)",
                            (ids[0], tids["分块甲"]))
            db.conn.execute("INSERT OR IGNORE INTO artwork_tags(artwork_id,tag_id) VALUES(?,?)",
                            (ids[-1], tids["分块乙"]))
            db.conn.commit()
            meta = ws._wall_artwork_meta(db.conn, ids)
            assert meta[ids[0]]["tags"] == ["分块甲"], meta[ids[0]]
            assert meta[ids[-1]]["tags"] == ["分块乙"], meta[ids[-1]]
            assert all(meta[aid]["author_id"] == "1" for aid in ids)
    finally:
        upaths.user_data, upaths.data_root = orig_ud, orig_dr
        ws.candidates_dir, ws._wallpaper_file = orig_cd, orig_cf

    print(json.dumps({"items": sorted(items), "library": sorted(libs)},
                     ensure_ascii=False))
    print("RESULT: ALL PASS")


if __name__ == "__main__":
    run()
