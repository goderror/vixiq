"""壁纸文件操作相关路由（由 web/server.py 精确搬迁）。"""

from __future__ import annotations
import stat as _statmod
from pathlib import Path
from urllib.parse import quote

import json
import os
import threading
import time
from flask import jsonify, request
from utils import paths, audit_log
from core.wallpaper_trace import combine_ratings, md5_cached, md5_rating_map, page_rows_by_rel, flush_md5_cache
from core.wallpaper_index import MATCH_LABELS as _WALL_MATCH_LABELS, group_dupes as _wall_group_dupes, scan_wall_dir as _wall_scan_dir
from web.wallpaper.wallpaper_admin import exclusive as wall_admin_exclusive
from web.wallpaper.wallpaper_state import _WALL_OP_LOCK, _WALL_FILES, _WALL_FILES_LOCK, _WALL_LIB_BACKFILL_DONE, _WALL_LIB_BACKFILL_RUNNING, _WALL_LIB_BACKFILL_LOCK, _WALL_LIB, _WALL_LIB_LOCK
from web.wallpaper.wallpaper_services import WallpaperServices, _notify_widget


def register(app, services: WallpaperServices, *, _safemode_on, _media_release_ok):
    # ---------------- 🖼 壁纸管理: 归属索引 / 扫描 / 回收 (2026-11-16) ----------------
    def _ensure_wall_lib_backfill() -> None:
        """首次打开壁纸库时, 把 wallpaper_usage 里的原图引用补登记成虚拟条目。

        每个进程按 DB 路径只自动跑一次; backfill 方法本身幂等, 可再次手动执行。
        已有条目的库不再同步等待补登记 (旧库首次进入会因此慢数秒), 改为后台补齐;
        空库仍同步执行, 保证第一次打开就能看到历史原图引用。"""
        try:
            img_root = Path(paths.user_data(services.get_config()["paths"]["img_subdir"])).resolve()
            wall_dir = services.candidates_dir()
            with services.db() as db:
                key = str(db.db_path)
                with _WALL_LIB_BACKFILL_LOCK:
                    if key in _WALL_LIB_BACKFILL_DONE:
                        return
                has_rows = bool(db.conn.execute(
                    "SELECT 1 FROM wallpaper_library_entries LIMIT 1").fetchone())
                if not has_rows:
                    db.backfill_library_wallpaper_entries(
                        img_root=img_root, wall_dir=wall_dir)
                    with _WALL_LIB_BACKFILL_LOCK:
                        _WALL_LIB_BACKFILL_DONE.add(key)
                    return
            with _WALL_LIB_BACKFILL_LOCK:
                if key in _WALL_LIB_BACKFILL_RUNNING:
                    return
                _WALL_LIB_BACKFILL_RUNNING.add(key)

            def _task():
                try:
                    with services.db() as db2:
                        db2.backfill_library_wallpaper_entries(
                            img_root=img_root, wall_dir=wall_dir)
                    with _WALL_LIB_BACKFILL_LOCK:
                        _WALL_LIB_BACKFILL_DONE.add(key)
                except Exception:
                    pass
                finally:
                    with _WALL_LIB_BACKFILL_LOCK:
                        _WALL_LIB_BACKFILL_RUNNING.discard(key)

            _bf = services.timer(10.0, _task)
            _bf.daemon = True
            _bf.start()
        except Exception:
            pass

    def _wall_library_items(wall_dir: "Path | None",
                            timing: "dict | None" = None) -> "tuple[list, int, list]":
        """壁纸库里的「图库原图」虚拟条目。

        返回 (可浏览条目, 登记总数, 全部条目)。条目身份来自持久化虚拟表；
        文件缺失或不在图库根内时仍保留记录并标记状态，但不进可浏览列表。
        """
        _t0 = time.perf_counter()
        _ensure_wall_lib_backfill()
        # 安全模式明确关闭时, 列表不做全库内容复核 (逐条 MD5 + 分级映射会阻塞首屏);
        # 真实发图仍由 /api/local-img 等受保护入口核验。开启/未知时保持原完整复核。
        safe_on = _safemode_on()
        try:
            img_root = Path(paths.user_data(services.get_config()["paths"]["img_subdir"])).resolve()
        except Exception:
            return [], 0, []
        try:
            with services.db() as db:
                entries = db.list_library_wallpaper_entries()
                aids = sorted({str(e.get(k) or "")
                               for e in entries
                               for k in ("source_artwork_id", "owner_artwork_id")
                               if str(e.get(k) or "")})
                meta = services.artwork_meta(db.conn, aids) if aids else {}
                groups = {int(r["id"]): str(r["name"] or "")
                          for r in db.conn.execute("SELECT id,name FROM wallpaper_groups")}
        except Exception:
            return [], 0, []
        if timing is not None:
            timing["db_ms"] = round((time.perf_counter() - _t0) * 1000, 1)
            timing["entries"] = len(entries)
        cur_path = None
        try:
            cur = services.wallpaper_file()
            if cur is not None:
                cur_path = Path(cur).resolve()
        except Exception:
            cur_path = None
        browsable, all_items = [], []
        # 目录解析缓存: 同一父目录只解析一次, 复用「已验证祖先」判断根边界,
        # 避免 791 条原图逐条 resolve 拖慢首屏。
        _dir_cache: dict[str, "Path | None"] = {}

        def _dir_inside(d: Path):
            key = str(d)
            if key in _dir_cache:
                return _dir_cache[key]
            try:
                rd = d.resolve()
                rd.relative_to(img_root)
            except (OSError, ValueError):
                rd = None
            _dir_cache[key] = rd
            return rd

        def _path_key(p: Path) -> str:
            return os.path.normcase(os.path.abspath(str(p)))

        def _norm_rel(s) -> str:
            return str(s or "").replace("\\", "/").strip("/").lower()

        # 安全模式开启时逐条需要内容 MD5 复核。算 URL 版本令牌时已经拿过
        # stat/变更令牌, 这里顺带复用给 md5_cached, 避免同一文件重复打开句柄。
        md5_by_rel: "dict[str, str]" = {}
        _t_path = time.perf_counter()
        for e in entries:
            eid = f"lib:{int(e['id'])}"
            src_aid = str(e.get("source_artwork_id") or "")
            src_pn = e.get("source_page_num")
            mode = str(e.get("owner_mode") or "inherit")
            # 已解除归属不再回退到来源作品; 继承/人工才使用 owner 或来源
            owner_aid = "" if mode == "cleared" else (
                str(e.get("owner_artwork_id") or "") or src_aid)
            owner_pn = None if not owner_aid else e.get("owner_page_num")
            if owner_pn is None and owner_aid and owner_aid == src_aid:
                owner_pn = src_pn
            raw = str(e.get("source_path") or "")
            rel_hint = str(e.get("source_rel") or "").replace("\\", "/").strip("/")
            raw_p = Path(raw) if raw else None
            fp, st, outside = None, None, False
            raw_inside = False
            if raw_p is not None:
                try:
                    Path(os.path.abspath(str(raw_p))).relative_to(img_root)
                    raw_inside = True
                except ValueError:
                    raw_inside = False
            # source_rel 只用于快速定位当前登记文件: 必须与登记的绝对路径指向同一
            # 文件, 且实际解析结果仍在图库根内。根内恰好同名的新文件不能当成源。
            if raw_p is not None and rel_hint and raw_inside:
                cand = img_root / rel_hint
                if _path_key(cand) == _path_key(raw_p):
                    # 常见情况: source_rel 与登记路径是同一个写法。父目录已验证在根内、
                    # 文件本身不是链接时直接采用, 不做逐条完整 resolve。
                    pdir = _dir_inside(cand.parent)
                    if pdir is not None:
                        try:
                            cst = cand.stat()
                        except OSError:
                            cst = None
                        attrs = getattr(cst, "st_file_attributes", 0) if cst else 0
                        if (cst is not None and _statmod.S_ISREG(cst.st_mode)
                                and not (attrs & getattr(
                                    _statmod, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400))):
                            fp, st = pdir / cand.name, cst
                if fp is None:
                    # 写法不同或涉及链接: 解析后仍须指向同一登记文件且不越界。
                    try:
                        rp = cand.resolve()
                        rp.relative_to(img_root)      # 子目录链接改指根外 → 越界
                        cst = cand.stat()
                        if (_statmod.S_ISREG(cst.st_mode)
                                and raw_p.resolve() == rp):
                            fp, st = rp, cst
                    except (OSError, ValueError):
                        pass
            if fp is None and raw_p is not None:
                try:
                    rp = raw_p.resolve()
                    rst = rp.stat()
                    if _statmod.S_ISREG(rst.st_mode):
                        st = rst
                        try:
                            rp.relative_to(img_root)
                            fp = rp
                        except ValueError:
                            outside = True
                            fp = rp              # 保留缺失/根外记录, 但不进可浏览列表
                except OSError:
                    st = None
            rel = ""
            if fp is not None and not outside:
                try:
                    rel = fp.relative_to(img_root).as_posix()
                except ValueError:
                    rel = ""
                    outside = True
            exists = fp is not None
            # 同一路径只取一次版本令牌: 原图与缩略图 URL 共用, 不再各自 stat + 读变更令牌
            tok = ""
            ver = ""
            if st is not None and fp is not None:
                tok = services.file_change_token(fp)
                ver = f"{st.st_mtime_ns}-{st.st_size}-{tok}"
            status = "ok" if rel else ("outside" if outside else "missing")
            m = meta.get(src_aid) or {}
            om = meta.get(owner_aid) or {}
            # 只有未进回收站的作品才算有效当前归属; 已解除/无效时不回退来源标签
            owner_ok = bool(owner_aid and om.get("valid"))
            name = str(e.get("wallpaper_name") or "")
            if not name:
                name = fp.name if fp is not None else (Path(raw).name if raw else eid)
            try:
                labels = [str(x) for x in json.loads(e.get("labels_json") or "[]")]
            except Exception:
                labels = []
            gid = e.get("group_id")
            gname = ""
            try:
                if gid is not None:
                    gname = groups.get(int(gid), "")
            except (TypeError, ValueError):
                gname = ""
            item = {
                "kind": "library",
                "entry_id": eid,
                "entry_kind": "library",
                "storage": "library",
                "name": name,
                "rel": rel,
                "path": str(fp) if fp is not None else raw,
                "size": int(st.st_size) if st else 0,
                "mtime": int(st.st_mtime) if st else 0,
                "width": 0,
                "height": 0,
                "format": fp.suffix.lstrip(".").upper() if fp is not None else "",
                "artwork_id": owner_aid,
                "page_num": owner_pn,
                "owner_title": (om.get("title") or "") if owner_ok else "",
                "owner_author_id": (om.get("author_id") or "") if owner_ok else "",
                "owner_author_name": (om.get("author_name") or "") if owner_ok else "",
                "artwork_tags": list(om.get("tags") or []) if owner_ok else [],
                "source_artwork_id": src_aid,
                "source_page_num": src_pn,
                "source_title": m.get("title") or "",
                "source_author_name": m.get("author_name") or "",
                "revision": int(e.get("revision") or 0),
                "source_confirmed": str(e.get("source_key") or "").startswith("page:"),
                "source_status": status,
                "source_exists": bool(exists),
                "owner_mode": str(e.get("owner_mode") or "inherit"),
                "match_kind": "library",
                "match_label": "图库原图",
                "confidence": 0,
                "title": m.get("title") or "",
                "author_name": m.get("author_name") or "",
                "favorite": bool(e.get("favorite")),
                "labels": labels,
                "group_id": gid,
                "group_name": gname,
                "source": "library",
                "usage_source": "library",
                "used_at": str(e.get("last_used_at") or ""),
                "source_url": ("https://www.pixiv.net/artworks/" + src_aid
                               if src_aid.isdigit() else ""),
                "url": "",
                "thumb": "",
                "is_r18": None,
                "current": 1 if (fp is not None and cur_path is not None
                                 and fp == cur_path) else 0,
            }
            all_items.append(item)
            if rel:
                q = quote(rel, safe="")
                # wp=1: 壁纸系统的图库原图入口, 安全模式下同样走受保护发图
                item["url"] = ("/api/local-img?p=" + q + "&_img_v=" + ver
                               + "&wp=1")
                item["thumb"] = ("/api/local-img?p=" + q + "&thumb=1&_img_v="
                                 + ver + "&wp=1")
                browsable.append(item)
                if safe_on:
                    try:
                        md5_by_rel[_norm_rel(rel)] = md5_cached(fp, token=tok, st=st)
                    except Exception:
                        md5_by_rel[_norm_rel(rel)] = ""
        if timing is not None:
            timing["path_ms"] = round((time.perf_counter() - _t_path) * 1000, 1)
            timing["browsable"] = len(browsable)
        # 安全分级: 文件字节命中的所有图库页 + 本路径登记 + 来源作品 + 当前归属。
        # 任一 R18 → 遮挡; 任一条未知/冲突 → 保持未知; 只有全部可靠普通才放行。
        _t_md5 = time.perf_counter()
        if browsable and safe_on:
            try:
                with services.db() as db:
                    md5_map = md5_rating_map(db.conn, md5_by_rel.values())
                    rel_map = page_rows_by_rel(db.conn, md5_by_rel.keys())
            except Exception:
                md5_map, rel_map = {}, {}
            for e in browsable:
                key = _norm_rel(e["rel"])
                md5 = md5_by_rel.get(key) or ""
                regs = rel_map.get(key) or []
                usable = [x for x in regs if x.get("reliable")]
                conflict = len(usable) > 1       # 多个页指向同一路径 = 归属冲突
                has_r18 = any(x.get("rating") == 1 for x in usable)
                # 空 MD5 的旧路径登记只是线索: 必须用当前文件字节与可靠记录对上。
                matched = bool(usable) and not conflict and all(
                    x.get("md5") and x["md5"] == md5 for x in usable)
                md5_hits = list(md5_map.get(md5, [])) if md5 else []
                ratings = list(md5_hits)
                if conflict:
                    ratings = [None]          # 归属冲突: 不让任何单条命中放行
                elif has_r18:
                    ratings.append(1)         # 已确认受限来源: 身份未知也遮挡
                elif usable and not matched:
                    # 路径登记对不上时, 只有独立的字节命中能确认身份/普通
                    if not md5_hits:
                        ratings.append(None)
                elif matched:
                    ratings.extend(x["rating"] for x in usable)
                elif regs and not md5_hits:
                    ratings.append(None)      # 只有回收站/已失效登记
                src_aid = str(e.get("source_artwork_id") or "")
                if src_aid:
                    sm = meta.get(src_aid) or {}
                    if matched and sm.get("not_deleted"):
                        ratings.append(None if sm.get("r18") is None
                                      else int(sm["r18"]))
                    elif sm.get("r18") == 1:
                        ratings.append(1)      # 来源明确受限, 不因路径身份未知放行
                    elif not md5_hits:
                        ratings.append(None)  # 来源登记无法用当前文件核实
                owner_aid = str(e.get("artwork_id") or "")
                if owner_aid:
                    om2 = meta.get(owner_aid) or {}
                    if om2.get("r18") == 1:
                        ratings.append(1)
                    elif matched and om2.get("valid") and om2.get("not_deleted"):
                        ratings.append(None if om2.get("r18") is None
                                      else int(om2["r18"]))
                e["is_r18"] = combine_ratings(ratings)
        elif browsable:
            # 安全模式关闭: 不做逐条 MD5/路径复核, 只用已加载的作品元数据给显示级分级。
            # 这只是列表展示与筛选; 实际发图入口在关闭模式下本就不做安全放行判断。
            for e in browsable:
                src_aid = str(e.get("source_artwork_id") or "")
                owner_aid = str(e.get("artwork_id") or "")
                sm = meta.get(src_aid) or {}
                om2 = meta.get(owner_aid) or {}
                ratings = []
                if sm.get("r18") is not None:
                    ratings.append(int(sm["r18"]))
                if om2.get("r18") is not None:
                    ratings.append(int(om2["r18"]))
                e["is_r18"] = combine_ratings(ratings) if ratings else None
        if safe_on and browsable:
            # 本批 MD5 已算完: 同步落盘一次, 不另起后台定时器 (避免测试临时目录清理竞争)
            try:
                flush_md5_cache()
            except Exception:
                pass
        if timing is not None:
            timing["safe_on"] = bool(safe_on)
            timing["md5_ms"] = round((time.perf_counter() - _t_md5) * 1000, 1)
            timing["md5_files"] = len(browsable) if safe_on else 0
            timing["md5_bytes"] = (sum(int(e.get("size") or 0) for e in browsable)
                                   if safe_on else 0)
        return browsable, len(entries), all_items

    @app.route("/api/wallpaper/files")
    def api_wallpaper_files():
        """壁纸夹归属清单 + 图库原图引用 + 统计 + 重复组 (只读)。

        items = 壁纸夹里的实际文件; library_items = 直接引用图库原图的设置记录,
        两者合起来才是「壁纸库」。items 为空 = 还没扫过, 前端提示先点「扫描归属」。
        """
        d = services.candidates_dir()
        # 本次请求只读一次安全模式: 关闭时跳过列表级内容复核 (发图入口仍各自核验)
        safe_on = _safemode_on()
        _t0 = time.perf_counter()
        timing_on = str(request.args.get("timing") or "").lower() in ("1", "true", "yes")
        timings = {} if timing_on else None
        # 兼容契约 (2026-12-05 尾项):
        #   默认无参数 = 旧行为: library_items 只含可浏览项, library_entries 含全部引用;
        #   compact=1 = 新壁纸页精简响应: 只回一份完整 library_items, 不再重复序列化。
        compact = str(request.args.get("compact") or "").lower() in ("1", "true", "yes")
        want_legacy = str(request.args.get("library_entries") or "").lower() in ("1", "true", "yes")
        zero = {"total": 0, "bytes": 0, "owned": 0, "orphan": 0,
                "dupes": 0, "dupe_files": 0, "scanned_at": "", "library_refs": 0,
                "library_total": 0}
        if d is None:
            lib_items, lib_total, lib_entries = _wall_library_items(
                None, timings.get("library") if timings is not None else None)
            zero["library_refs"] = lib_total
            zero["library_total"] = lib_total
            payload = {"ok": True, "dir": "", "scanned": False,
                       "stats": zero, "items": [],
                       "library_items": lib_entries if compact else lib_items,
                       "identity_pending": 0, "identity_upgrade": False,
                       "library_backfill": services.backfill_running(),
                       "groups": []}
            if not compact or want_legacy:
                payload["library_entries"] = lib_entries
            if timings is not None:
                timings["total_ms"] = round((time.perf_counter() - _t0) * 1000, 1)
                payload["timings"] = timings
            return jsonify(payload)
        try:
            rows = services.list_files(services.db)
        except Exception as e:
            return jsonify({"ok": False, "error": f"{type(e).__name__}: {e}"}), 500
        _t_rows = time.perf_counter()
        cur = services.wallpaper_file()
        cur_name = ""
        try:
            if cur is not None and cur.parent.resolve() == d.resolve():
                cur_name = cur.name
        except Exception:
            pass
        # 归属作者、作品标签与来源分级按去重作品分块查询, 不在每张卡片上逐条 N+1
        artwork_meta = {}
        try:
            aids = sorted({str(r.get(k) or "") for r in rows
                           for k in ("artwork_id", "source_artwork_id")
                           if str(r.get(k) or "")})
            if aids:
                with services.db() as db:
                    artwork_meta = services.artwork_meta(db.conn, aids)
        except Exception:
            artwork_meta = {}
        # 先核文件身份: 索引的 mtime/size 与当前文件不一致 = 同名替换/内容已变,
        # 索引里的来源、归属和 md5 都不能再作为放行依据。
        # 2026-12-06: 这里**不再同步全文哈希**。旧索引缺令牌时标记 identity_pending,
        # 由后台身份升级任务核对并补令牌; 首屏请求永远不会读完整图片。
        file_rows = []
        pending_identity = []
        token_missing = token_stale = 0
        for r in rows:
            name = str(r.get("file_name") or "")
            fp = d / name
            if Path(str(r.get("dir") or "")).resolve() != d.resolve() or not fp.is_file():
                continue
            try:
                st = fp.stat()
            except OSError:
                continue
            cur_token = ""
            ident_ok = False
            old_token = str(r.get("change_token") or "")
            if old_token:
                cur_token = services.file_change_token(fp)
                ident_ok = (bool(cur_token) and cur_token == old_token
                            and int(r.get("size") or 0) == int(st.st_size)
                            and abs(float(r.get("mtime") or 0) - st.st_mtime) < 1.0)
            # 旧索引缺令牌: 不再为判断身份而读令牌/整文件, 直接交给后台升级
            if not ident_ok:
                if old_token:
                    token_stale += 1
                else:
                    token_missing += 1
                pending_identity.append({
                    "name": name, "size": int(st.st_size),
                    "mtime_ns": int(st.st_mtime_ns), "token": str(cur_token or ""),
                })
            md5 = str(r.get("md5") or "").strip().lower()   # 未核验时只是线索, 不作为放行依据
            file_rows.append((r, name, fp, st, ident_ok, md5, cur_token,
                              f"{st.st_mtime_ns}-{st.st_size}-{cur_token}",
                              not ident_ok))
        _t_identity = time.perf_counter()
        if timings is not None:
            timings["rows_ms"] = round((_t_rows - _t0) * 1000, 1)
            timings["identity_ms"] = round((_t_identity - _t_rows) * 1000, 1)
            timings["token_missing"] = token_missing
            timings["token_stale"] = token_stale
            timings["hashed"] = 0
            timings["hash_bytes"] = 0
        upgrade_started = False
        if pending_identity:
            upgrade_started = services.start_identity_upgrade(d, pending_identity)
        with _WALL_FILES_LOCK:
            upgrade_running = (_WALL_FILES.get("status") == "scanning"
                               and _WALL_FILES.get("mode") == "identity")
        md5_map = {}
        try:
            with services.db() as db:
                md5_map = md5_rating_map(db.conn, [x[5] for x in file_rows])
        except Exception:
            md5_map = {}
        _t_rating = time.perf_counter()
        if timings is not None:
            timings["rating_db_ms"] = round((_t_rating - _t_identity) * 1000, 1)
        items = []
        for r, name, fp, st, ident_ok, md5, cur_token, ver, needs_verify in file_rows:
            kind = str(r.get("match_kind") or "")
            aid = str(r.get("artwork_id") or "")
            wm = artwork_meta.get(aid) or {}
            owner_ok = bool(aid and wm.get("valid"))
            # 来源(文件字节命中的所有页) + 索引来源作品 + 当前归属, 任一受限都不放行。
            md5_hits = list(md5_map.get(md5, [])) if md5 else []
            ratings = list(md5_hits)
            src_aid = str(r.get("source_artwork_id") or "") if ident_ok else ""
            if src_aid:
                sm = artwork_meta.get(src_aid) or {}
                ratings.append(None if (not sm.get("not_deleted")
                                        or sm.get("r18") is None)
                              else int(sm["r18"]))
            elif ident_ok and kind in ("md5", "name", "visual"):
                ratings.append(None)       # 旧索引没有来源列, 按未知保护
            if owner_ok and wm.get("not_deleted"):
                if ident_ok:
                    if wm.get("r18") == 1:
                        ratings.append(1)
                    elif kind == "manual" and not src_aid and not md5_hits:
                        # 手工归属只说明「当前归属是谁」, 不能证明真实来源普通;
                        # 没有可核实来源/内容身份时保持未知 (安全模式继续遮挡)。
                        ratings.append(None)
                    else:
                        ratings.append(None if wm.get("r18") is None
                                      else int(wm["r18"]))
                elif wm.get("r18") == 1:
                    ratings.append(1)      # 文件已换但归属仍明确受限
                else:
                    ratings.append(None)   # 文件已换, 普通归属不能再作为放行依据
            elif wm.get("r18") == 1:
                ratings.append(1)          # 归属作品已失效但仍明确 R18: 继续遮挡
            safe_rating = combine_ratings(ratings)
            # 身份未核验 (旧索引缺令牌/文件已变): 安全模式一律按未知遮挡, 等后台核验写入令牌
            if needs_verify and safe_on:
                safe_rating = None
            # 要放行普通图时, 必须确认判级时的内容版本仍在: 令牌一致且能拿到
            # 「拒绝写共享」句柄 (没有任何写入者)。安全模式关闭时列表不需要这步;
            # 实际发图入口在关闭模式下也不做安全放行, 不会因此放出未核验字节。
            if safe_rating == 0 and safe_on and not _media_release_ok(fp, cur_token):
                safe_rating = None
            items.append({
                "name": name,
                "entry_id": "file:" + name,
                "entry_kind": "file",
                "storage": "wall",
                "dir": str(d),
                "path": str(fp),
                "mtime_ns": str(int(st.st_mtime_ns)),
                "file_id": services.file_id(st),
                "size": int(r.get("size") or 0),
                "md5": md5,
                "width": int(r.get("width") or 0),
                "height": int(r.get("height") or 0),
                "artwork_id": aid,
                "page_num": r.get("page_num"),
                "match_kind": kind,
                "match_label": _WALL_MATCH_LABELS.get(kind, "未归属"),
                "confidence": float(r.get("confidence") or 0),
                "identity_pending": bool(needs_verify),
                "title": r.get("title") or "",
                "author_id": (wm.get("author_id") or "") if owner_ok else "",
                "author_name": r.get("author_name") or "",
                "artwork_tags": list(wm.get("tags") or []) if owner_ok else [],
                "favorite": bool(r.get("favorite")),
                "labels": json.loads(r.get("labels_json") or "[]"),
                "group_id": r.get("group_id"),
                "group_name": r.get("group_name") or "",
                "mtime": r.get("mtime") or 0,
                "format": Path(name).suffix.lstrip('.').upper(),
                "source_url": r.get("source_url") or (
                    "https://www.pixiv.net/artworks/" + str(r.get("artwork_id"))
                    if r.get("source") == "pixiv" and str(r.get("artwork_id") or "").isdigit() else ""),
                "url": "/api/local-img?p=" + quote(name, safe="") + "&root=wall&_img_v=" + ver,
                # 安全模式: 0 才允许真实图; 1=受限, None=未知/冲突 (前端 fail-safe)
                "is_r18": safe_rating,
                "current": 1 if name == cur_name else 0,
                "thumb": "/api/local-img?p=" + quote(name, safe="") + "&root=wall&thumb=1&_img_v=" + ver,
            })
        _t_items = time.perf_counter()
        if timings is not None:
            timings["items_ms"] = round((_t_items - _t_rating) * 1000, 1)
            timings["items"] = len(items)
        groups = _wall_group_dupes(items)
        _t_groups = time.perf_counter()
        if timings is not None:
            timings["groups_ms"] = round((_t_groups - _t_items) * 1000, 1)
        stats = {
            "total": len(items),
            "bytes": sum(i["size"] for i in items),
            "owned": sum(1 for i in items if i["artwork_id"]),
            "orphan": sum(1 for i in items if not i["artwork_id"]),
            "dupes": len(groups),
            "dupe_files": sum(len(g["files"]) for g in groups),
            "scanned_at": max((str(r.get("scanned_at") or "") for r in rows), default=""),
        }
        # 壁纸库 ≠ 壁纸夹：直接引用图库原图的设置记录不复制文件，但也要能在壁纸库里浏览/搜索。
        # compact=1: 只序列化一份完整列表 (含缺失/根外条目), 壁纸页的展示/筛选/选择都基于它;
        # 默认: 保持旧契约 (library_items=可浏览, library_entries=全部)。
        lib_browsable, library_refs, library_entries = _wall_library_items(
            d, timings.setdefault("library", {}) if timings is not None else None)
        if timings is not None:
            timings["library_ms"] = round((time.perf_counter() - _t_groups) * 1000, 1)
        stats["library_refs"] = library_refs
        stats["library_total"] = len(items) + library_refs
        payload = {"ok": True, "dir": str(d), "scanned": bool(items),
                   "stats": stats, "items": items,
                   "library_items": library_entries if compact else lib_browsable,
                   "identity_pending": token_missing + token_stale,
                   "identity_upgrade": bool(upgrade_running),
                   "library_backfill": services.backfill_running(),
                   "groups": groups}
        if not compact or want_legacy:
            payload["library_entries"] = library_entries
        if timings is not None:
            timings["total_ms"] = round((time.perf_counter() - _t0) * 1000, 1)
            payload["timings"] = timings
            payload["timings"]["json_bytes"] = len(json.dumps(
                payload, ensure_ascii=False, separators=(",", ":")))
        return jsonify(payload)

    @app.route("/api/wallpaper/files/scan", methods=["POST"])
    @wall_admin_exclusive
    def api_wallpaper_files_scan():
        """扫壁纸夹建立归属索引 (后台线程, 立刻返回; 进度看 scan/status)。

        body ``{deep: false}`` 只跑快扫 (文件名/MD5), 跳过 ORB 慢扫。
        """
        body = request.get_json(silent=True) or {}
        deep = body.get("deep", True) is not False
        d = services.candidates_dir()
        if d is None:
            return jsonify({"ok": False,
                            "error": "还没指定壁纸文件夹（去设置页选一个）"}), 400
        with _WALL_FILES_LOCK:
            if _WALL_FILES["status"] == "scanning":
                return jsonify({"ok": True, "already": True})
            _WALL_FILES.update({"status": "scanning", "stage": "fast", "mode": "scan",
                                "done": 0, "total": 0, "current": "", "error": "",
                                "result": None})
        img_root = Path(paths.user_data(
            services.get_config()["paths"].get("img_subdir") or "img")).resolve()

        def _task():
            try:
                def _prog(stage, done, total, name):
                    with _WALL_FILES_LOCK:
                        _WALL_FILES.update({"stage": stage, "done": done,
                                            "total": total, "current": name})
                res = _wall_scan_dir(services.db, d, img_root=img_root,
                                     orb_fn=services.orb_candidates,
                                     progress_cb=_prog, deep=deep)
            except Exception as e:
                with _WALL_FILES_LOCK:
                    _WALL_FILES.update({"status": "error", "mode": "",
                                        "error": f"{type(e).__name__}: {e}",
                                        "current": ""})
                return
            with _WALL_FILES_LOCK:
                _WALL_FILES.update({"status": "done", "mode": "", "at": time.time(),
                                    "current": "", "result": res})

        threading.Thread(target=_task, daemon=True, name="wall-files-scan").start()
        return jsonify({"ok": True, "deep": deep})

    @app.route("/api/wallpaper/files/scan/status")
    def api_wallpaper_files_scan_status():
        """归属扫描进度 (只读)。status: idle / scanning / done / error。"""
        with _WALL_FILES_LOCK:
            payload = dict(_WALL_FILES)
        payload["library_backfill"] = services.backfill_running()
        return jsonify(payload)

    @app.route("/api/wallpaper/files/recycle", methods=["POST"])
    @wall_admin_exclusive
    def api_wallpaper_files_recycle():
        # 与换图共用保护: 确认后到实际回收完成前, 目标不能被设为当前壁纸
        with _WALL_OP_LOCK:
            return _wallpaper_files_recycle_body()

    def _wallpaper_files_recycle_body():
        """把勾选的壁纸文件送进 **Windows 回收站** (可还原), 并清掉索引记录。

        只动壁纸夹里勾中的那几个文件; 图库与图库数据库一律不碰。
        确认清单、实际提交与回执使用同一批稳定目标 (目录/路径/大小/时间/对象/内容)。
        """
        data = request.get_json(silent=True) or {}
        if not isinstance(data, dict):
            return jsonify({"status": "error", "msg": "请求必须为 JSON 对象"}), 400
        if services.scan_active():
            return jsonify({"status": "error", "msg": "归属扫描进行中，请结束后再删除"}), 409
        wall_dir, targets, invalid = services.stable_targets(data)
        if invalid:
            return jsonify({"status": "error", "invalid": invalid,
                            "msg": "目标已变化，请刷新列表后重试：" + "；".join(invalid[:5])}), 409
        if not targets:
            return jsonify({"status": "error", "msg": "没有勾选任何一项"}), 400
        current = services.wallpaper_file()
        if current and any(p.resolve() == Path(current).resolve() for _, p in targets):
            return jsonify({"status": "error", "msg": "包含当前桌面壁纸，请先切换桌面壁纸再删除"}), 400
        pre = {}
        for n, p in targets:
            try:
                pre[n] = p.stat().st_size
            except OSError:
                pre[n] = 0
        n_ok, bad = services.recycle_files([str(p) for _n, p in targets])
        bad_set = set(bad)
        gone = [n for n, p in targets if str(p) not in bad_set]
        index_warning = services.cleanup_recycled_index(gone)
        try:
            audit_log.record("delete", "删除壁纸文件",
                             f"把 {n_ok} 个壁纸文件送进电脑回收站（可还原）；"
                             f"释放 {sum(pre.get(n, 0) for n in gone) / 1048576:.1f} MB")
        except Exception:
            pass
        _notify_widget()
        return jsonify({"status": "ok", "recycled": n_ok,
                        "freed": sum(pre.get(n, 0) for n in gone),
                        "dir": str(wall_dir or ""),
                        "targets": gone,
                        "refused": [], "failed": bad,
                        "index_warning": index_warning})

    # ---------------- 🖼 壁纸库 (从图库生成, 2026-09-27) ----------------
    @app.route("/api/wallpaper/lib")
    def api_wallpaper_lib():
        """上一次「从图库生成壁纸」的状态与结果 (只读)。

        status: ``idle`` 还没跑过 / ``running`` 正在跑 / ``done`` / ``error``。
        跑的过程中 ``done/total/current`` 就是进度。
        """
        with _WALL_LIB_LOCK:
            return jsonify(dict(_WALL_LIB))

    @app.route("/api/wallpaper/lib/scan", methods=["POST"])
    def api_wallpaper_lib_scan():
        """扫图库 → 把够格当桌面的页复制进壁纸夹并登记 (后台跑, 立刻返回)。

        规则与「为什么是手动按钮」见 ``core/wallpaper_lib.py``。上千行判定 + 几百 MB 的复制
        放在请求里等不起, 进度与结果看 ``GET /api/wallpaper/lib``。

        **没配壁纸夹时先在这里挡住**: 生成的目标夹必须由用户明确指定 (设置页那颗「选择文件夹」),
        不能回退成「当前壁纸所在文件夹」—— 那等于把几百张图倒进用户的系统壁纸夹, 猜错了收不回来。
        """
        from core.wallpaper_trace import wallpaper_dir
        d = services.wallpaper_dir()
        if d is None:
            return jsonify({"ok": False,
                            "error": "还没指定壁纸夹（设置 → 桌面与壁纸 → 壁纸夹）"}), 400
        with _WALL_LIB_LOCK:
            if _WALL_LIB["status"] == "running":
                return jsonify({"ok": True, "already": True, "dir": str(d),
                                "task": dict(_WALL_LIB)})
            _WALL_LIB.update({"status": "running", "stage": "读取图库候选",
                              "done": 0, "total": 0, "current": "",
                              "error": "", "result": None})
            started = dict(_WALL_LIB)
        img_root = Path(paths.user_data(services.get_config()["paths"]["img_subdir"])).resolve()

        def _task():
            from core.wallpaper_lib import generate
            try:
                def _prog(done, total, name):
                    # 总数出现前是「读取图库候选」; 检查完最后一张到登记完成之间是
                    # 「登记壁纸」—— 界面据此在 100% 后继续说明还在登记
                    if int(total or 0) <= 0:
                        stage = "读取图库候选"
                    elif int(done or 0) >= int(total):
                        stage = "登记壁纸"
                    else:
                        stage = "检查图片"
                    with _WALL_LIB_LOCK:
                        _WALL_LIB.update({"stage": stage,
                                          "done": int(done or 0),
                                          "total": int(total or 0),
                                          "current": name or ""})

                db = services.db()
                try:
                    res = generate(db, wall_dir=d, img_root=img_root, progress_cb=_prog)
                finally:
                    db.close()
            except Exception as e:
                with _WALL_LIB_LOCK:
                    _WALL_LIB.update({"status": "error", "stage": "", "current": "",
                                      "error": f"{type(e).__name__}: {e}"})
                return
            with _WALL_LIB_LOCK:
                _WALL_LIB.update({"status": "done", "stage": "", "at": time.time(),
                                  "current": "", "result": res})
            try:
                audit_log.record("add", "生成壁纸",
                                 f"从图库生成 {res['added']} 张壁纸到 {res['wall_dir']}"
                                 f"（过门槛 {res['passed']} 张，已有 {res['skipped_exist']} 张）")
            except Exception:
                pass

        threading.Thread(target=_task, daemon=True, name="wall-lib").start()
        return jsonify({"ok": True, "dir": str(d), "task": started})
