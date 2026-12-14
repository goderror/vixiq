"""壁纸归属资料、快速与深度查重及已有副本的分级信息。"""

from __future__ import annotations

import re
from pathlib import Path
from urllib.parse import quote

from core.wallpaper_index import matching_wall_files as _wall_matching_files
from core.wallpaper_trace import combine_ratings, md5_cached, md5_rating_map
from utils import paths


def artwork_meta(conn, artwork_ids) -> "dict[str, dict]":
    """壁纸归属联表: 按去重作品批量取标题、作者与作品标签。

    大 IN 分块 (400) 避免 SQLite 变量上限和 N+1; 只有未进回收站的作品算有效
    当前归属, 已解除/回收时不回退标签。标签只读关联, 与图库搜索口径一致。
    """
    ids = sorted({str(a or "").strip() for a in (artwork_ids or [])
                  if str(a or "").strip()})
    out: "dict[str, dict]" = {}
    for i in range(0, len(ids), 400):
        chunk = ids[i:i + 400]
        ph = ",".join("?" * len(chunk))
        for r in conn.execute(
                f"SELECT a.artwork_id, a.title, a.author_id, a.is_r18, "
                f"       COALESCE(au.name, a.author_id, '') AS author_name, "
                f"       CASE WHEN a.trashed_at IS NULL THEN 1 ELSE 0 END AS valid, "
                f"       CASE WHEN a.deleted_at IS NULL THEN 1 ELSE 0 END AS not_deleted "
                f"  FROM artworks a LEFT JOIN authors au ON au.author_id=a.author_id "
                f" WHERE a.artwork_id IN ({ph})", chunk):
            out[str(r["artwork_id"])] = {
                "title": str(r["title"] or ""),
                "author_id": str(r["author_id"] or ""),
                "author_name": str(r["author_name"] or ""),
                "r18": (None if r["is_r18"] is None else int(r["is_r18"])),
                "valid": bool(r["valid"]),
                "not_deleted": bool(r["not_deleted"]),
                "tags": [],
            }
        for r in conn.execute(
                f"SELECT at.artwork_id, t.tag_name "
                f"  FROM artwork_tags at JOIN tags t ON t.tag_id=at.tag_id "
                f"  JOIN artworks a ON a.artwork_id=at.artwork_id "
                f" WHERE a.trashed_at IS NULL AND at.artwork_id IN ({ph}) "
                f" ORDER BY at.artwork_id, t.tag_name", chunk):
            m = out.get(str(r["artwork_id"]))
            name = str(r["tag_name"] or "").strip()
            if m is not None and name:
                m["tags"].append(name)
    return out


def dupes_for(aid: str, page_md5: str = "",
                    target_wh: "tuple[int, int] | None" = None,
                    deep: bool = True, page_num: "int | None" = None,
    *,
    open_db,
    get_config,
    candidates_dir,
    orb_candidates,
    existing_payload,
) -> "list[dict]":
    """壁纸夹里同一张图片的已有版本；仅同作品或仅同来源不构成重复。

    用户手动从图库裁剪、另存出来的壁纸通常**不带作品 ID、md5 也不同**, 只按文件名查会漏。
    所以归属要先由「壁纸管理」页扫一次落库 (core/wallpaper_index):
      ① 索引中同作品同页或内容一致 → 列出该图的已有版本（含裁剪版）；
      ② 整表为空 (= 从没扫过) 才退回现场反推 —— 文件名 / md5 必查, ORB 只在 deep 时跑。
    返回 [{name, path, size, kind, artwork_id, page_num, confidence}]
    """
    aid = str(aid or "").strip()
    if not aid and not page_md5:
        return []
    try:
        page_num = int(page_num) if page_num is not None else None
    except (TypeError, ValueError):
        page_num = None
    wall_dir = candidates_dir()
    if not wall_dir or not wall_dir.is_dir():
        return []
    try:
        with open_db() as db:
            all_rows = [dict(r) for r in db.conn.execute(
                "SELECT * FROM wallpaper_files ORDER BY size DESC").fetchall()]
            indexed = len(all_rows)
            valid_rows = []
            for row in all_rows:
                try:
                    f = wall_dir / str(row["file_name"])
                    st = f.stat()
                    if (Path(row["dir"]).resolve() == wall_dir.resolve()
                            and f.resolve().parent == wall_dir.resolve() and f.is_file()
                            and st.st_size == int(row["size"])
                            and abs(st.st_mtime - float(row["mtime"])) < 0.01):
                        valid_rows.append(row)
                except (OSError, TypeError, ValueError):
                    continue
            idx_rows = _wall_matching_files(valid_rows, aid, page_num, page_md5)
    except Exception:
        idx_rows, indexed = [], 0
    if indexed:
        hits = [{"name": str(r["file_name"]),
                 "path": str(wall_dir / str(r["file_name"])),
                 "size": int(r["size"] or 0),
                 "kind": str(r["match_kind"] or "name"),
                 "artwork_id": str(r["artwork_id"] or ""), "page_num": r["page_num"],
                 "confidence": float(r["confidence"] or 1.0)} for r in idx_rows]
        if hits:
            return existing_payload(hits)
        # 索引里没这个作品 → 再做一遍快扫 (文件名/MD5), 刚放进夹子的图不必等重扫;
        # 但不再跑 ORB —— 慢路交给壁纸管理页的扫描。
        deep = False
    try:
        from core.wallpaper_trace import (
            md5_cached, wallpaper_folder_images, wallpaper_size)
    except Exception:
        return []
    files = wallpaper_folder_images(wall_dir)
    hits: "list[dict]" = []
    pending: "list[tuple]" = []
    page_rx = re.compile(r"_p%d(?!\d)" % page_num, re.I) if page_num is not None else None
    for f in files:
        try:
            sz = f.stat().st_size
        except OSError:
            continue
        kind = ""
        if (aid and page_rx and page_rx.search(f.name)
                and re.search(r"(?<!\d)" + re.escape(aid) + r"(?!\d)", f.name)):
            kind = "name"
        elif page_md5:
            try:
                if md5_cached(f) == page_md5:
                    kind = "md5"
            except Exception:
                kind = ""
        if kind:
            hits.append({"name": f.name, "path": str(f), "size": sz,
                         "kind": kind, "artwork_id": aid, "page_num": page_num,
                         "confidence": 1.0})
        else:
            pending.append((f, sz))

    if deep and pending and page_num is not None:
        # 新文件优先: 用户刚裁剪/另存的图 mtime 最新, 最可能是要找的重复
        try:
            pending.sort(key=lambda it: it[0].stat().st_mtime, reverse=True)
        except Exception:
            pass
        img_root = Path(paths.user_data(
            get_config()["paths"].get("img_subdir") or "img")).resolve()
        budget = 15          # ORB 是慢路: 首次要加载整库特征, 只抽查有限几张
        for f, sz in pending:
            if budget <= 0:
                break
            # 裁剪可以大幅改变长宽比，不能用原图的画幅直接排除。
            budget -= 1
            try:
                cands = orb_candidates(f, img_root)
            except Exception:
                continue
            if not cands or cands[0].get("error"):
                continue
            top = cands[0]
            if float(top.get("orb") or 0) < 0.30:
                continue
            rel = str(top.get("rel") or "").replace("\\", "/")
            if not rel:
                continue
            try:
                with open_db() as db:
                    row = db.conn.execute(
                        "SELECT artwork_id, page_num FROM pages "
                        "WHERE REPLACE(local_path, '\\', '/') = ? LIMIT 1",
                        (rel,)).fetchone()
            except Exception:
                row = None
            if (not row or str(row["artwork_id"]) != aid
                    or row["page_num"] is None or int(row["page_num"]) != page_num):
                continue
            hits.append({"name": f.name, "path": str(f), "size": sz,
                         "kind": "visual", "artwork_id": aid,
                         "page_num": row["page_num"],
                         "confidence": float(top.get("orb") or 0)})

    seen, out = set(), []
    for h in hits:
        if h["path"] in seen:
            continue
        seen.add(h["path"])
        out.append(h)
    out.sort(key=lambda x: ({"name": 0, "md5": 1, "visual": 2}.get(x["kind"], 3),
                            -int(x.get("size") or 0)))
    return existing_payload(out)


def existing_payload(items: "list[dict]", *, open_db, wallpaper_file, img_v) -> "list[dict]":
    """已有版本选择器数据：精确标记当前文件，不按同图关系误标所有版本。"""
    if not items:
        return []
    aids = sorted({str(x.get("artwork_id") or "") for x in items} - {""})
    ratings = {}
    md5_by_path = {}
    for item in items:
        try:
            md5_by_path[str(item.get("path") or "")] = md5_cached(Path(item["path"]))
        except Exception:
            md5_by_path[str(item.get("path") or "")] = ""
    with open_db() as db:
        if aids:
            rows = db.conn.execute(
                "SELECT artwork_id, is_r18 FROM artworks WHERE artwork_id IN ("
                + ",".join("?" for _ in aids) + ")", aids).fetchall()
            ratings = {str(r["artwork_id"]): r["is_r18"] for r in rows}
        md5_map = md5_rating_map(db.conn, md5_by_path.values())
    current = wallpaper_file()
    try:
        current = Path(current).resolve() if current else None
    except (OSError, ValueError):
        current = None
    out = []
    for item in items:
        f = Path(item["path"])
        url = "/api/local-img?p=" + quote(item["name"], safe="") + "&root=wall&v=" + img_v(f)
        md5 = md5_by_path.get(str(item.get("path") or "")) or ""
        rating = ratings.get(str(item.get("artwork_id") or ""), None)
        # 候选同样按来源(字节命中的所有页) + 目标作品分级合成, 任一受限都遮挡。
        combined = list(md5_map.get(md5, [])) if md5 else []
        combined.append(None if rating is None else int(rating))
        out.append({**item, "current": bool(current and f.resolve() == current),
                    "is_r18": combine_ratings(combined),
                    "thumb": url + "&thumb=1", "url": url})
    return out
