"""体检步骤模块: 各步骤实现与 _CK_FN 映射 (从 server.py 迁出)。

本模块不反向导入 server; 依赖通过 build_steps 的参数注入。
"""
from __future__ import annotations

import json
import re
from pathlib import Path

from db.store import WSt, pixiv_natural_key
from utils.author_naming import author_folder_name as _author_folder_name

from web.library.maintenance.library_check_report import ReportActions
from web.library.maintenance.library_check_state import _check_state, _now_str
from web.library.library_services import LibraryServices


def build_steps(
    services: LibraryServices,
    reports: ReportActions,
    *,
    _ck_img_root,
    _ck_progress,
    _TIDY_IMG_EXT,
    _cancel_event,
    _cookies_path,
    _get_search_client,
    _is_quitting,
    _load_account,
    _meta_fill_state,
    _organize_loose_images,
    _readable_author_name,
    _refresh_author_names,
    _reporter,
    _tidy_build_plans,
) -> dict:
    """构建体检各步骤函数并返回原 _CK_FN 字典。"""

    # ---------- ① 磁盘对账 ----------
    def _ck_sync_corrupt_report(files: "list[str]") -> None:
        """把本步校验出的损坏文件**当场**写进报告 (报告里能直接看到是哪个文件)。

        为什么必须由 ① 自己写: 图片损坏只有这一步校验得了 (它真去 PIL 开图, 是最重的 I/O),
        而报告一直是「⑥ 复检报告」在生成 —— 于是**单跑 ①** 时用户只看到一个「损坏 1」的数字,
        翻遍报告也查不到是哪个文件。
        口径: 谁校验得了谁负责维护报告里的 corrupt 组 —— 先删掉报告里全部旧的 corrupt
        条目 (已经修好的自动消失, 不留清不掉的幽灵条目), 再写入这次的**真实**清单。
        """
        try:
            reports.load()          # 内存里没有就先从盘读回上一版
        except Exception:
            pass
        rep_d = _check_state.get("report")
        if not isinstance(rep_d, dict):
            rep_d = {"time": _now_str(), "suspicious": [], "todos": [], "ignored": 0}
            _check_state["report"] = rep_d
        # 相对路径 → 作品ID: 报告里那条「♻ 重下修复」要按作品重下 (与 ⑥ 同一套映射)
        aid_of_rel: "dict[str, str]" = {}
        try:
            with services.db() as db:
                for pr in db.conn.execute(
                        "SELECT artwork_id, local_path FROM pages "
                        "WHERE local_path IS NOT NULL AND local_path <> ''"):
                    aid_of_rel[str(pr[1]).replace("\\", "/")] = str(pr[0])
        except Exception:
            pass
        img_root = _ck_img_root()
        for bucket in ("suspicious", "todos"):
            rep_d[bucket] = [x for x in (rep_d.get(bucket) or [])
                             if str((x or {}).get("type") or "") != "corrupt"]
        for cf in files:
            path_s = str(cf)
            try:
                rel = Path(path_s).resolve().relative_to(Path(img_root).resolve()).as_posix()
            except Exception:
                rel = ""
            extra = {"path": path_s}
            aid = aid_of_rel.get(rel, "")
            if aid:
                extra["artwork_id"] = aid
            rep_d["suspicious"].append(dict(
                type="corrupt", ref=path_s,
                text=f"图片文件损坏，无法打开：{path_s}", **extra))
        # 本步真校验过损坏 → 报告里那句「这一次没有校验图片损坏」就不该再出现
        rep_d["corrupt_verified"] = True
        reports.save()

    def _ck_step_inspect(ctx: dict) -> dict:
        """第 5 项「检查全部」: 只读扫描磁盘/数据库并统计待办。

        不调用任何修复动作: 不回填指纹、不重指路径、不补登记、不联网、不移动文件。
        产出的 rec / 待补资料 / 整理计划交给 ⑥ 汇总成报告; 修复由报告上的分组动作启动。
        根目录不可访问或子目录读不了时, 任务以失败结束 (状态=检查未完成), 但已确认的
        发现与未扫范围仍写进报告, 原有登记保持不动。"""
        _ck_progress("inspect", 0, 2, "扫描磁盘与数据库…")
        img_root = _ck_img_root()
        with services.db() as db:
            rec = db.reconcile_output(img_root, verify_corrupt=True, write=False)
        ctx["rec"] = rec
        ctx["corrupt_keep"] = list(getattr(rec, "corrupt_files", None) or [])
        ctx["inspect"] = True
        ctx["scan_incomplete"] = bool(getattr(rec, "scan_incomplete", False))
        ctx["unreadable_dirs"] = list(getattr(rec, "unreadable_dirs", []) or [])
        root_ok = bool(getattr(rec, "root_available", True))
        scope_ok = root_ok and not ctx["scan_incomplete"]
        if scope_ok:
            # 只读对账完整覆盖「缺失/损坏/空夹/重复」→ ⑥ 才可据此判定已解决项
            ctx.setdefault("_ran", set()).add("reconcile")
        if not root_ok:
            ctx["skip_report"] = True   # 不跑报告复核, 上一份报告保留
            raise RuntimeError("图库不可用：磁盘未连接或图库目录无法访问")
        _ck_progress("inspect", 1, 2, "检查待补资料与待整理目录…")
        with services.db() as db:
            # 第 5 项返修: 列表与总数用同一口径; 列表不再截断到 500
            meta_ids = db.works_missing_metadata(limit=100000)
            meta_total = db.count_works_missing_metadata()
            plans = _tidy_build_plans(db, img_root)
        ctx["metadata_missing_ids"] = meta_ids
        ctx["metadata_missing_total"] = meta_total
        ctx["tidy_plans"] = plans
        _ck_progress("inspect", 2, 2, "")
        if not scope_ok:
            raise RuntimeError(
                f"有 {len(ctx['unreadable_dirs'])} 个目录/文件无法读取，检查范围不完整")
        return {"scanned": int(getattr(rec, "scanned_images", 0) or 0),
                "missing": len(rec.missing_ids or []),
                "corrupt": len(ctx["corrupt_keep"]),
                "new_files": int(getattr(rec, "new_pages_linked", 0) or 0),
                "relinked": int(getattr(rec, "pages_relinked", 0) or 0),
                "metadata_missing": meta_total, "tidy": len(plans)}

    def _ck_step_reconcile(ctx: dict) -> dict:
        """扫描磁盘↔数据库一致性, 并校验图片能否打开 (最重的磁盘 I/O, 只读＋路径自愈)。

        这一步只做"核对与自愈": 不整理文件、不联网, 所以随时可中断且无害。"""
        _ck_progress("reconcile", 0, 1, "读取磁盘与数据库…")
        img_root = _ck_img_root()
        with services.db() as db:
            rec = db.reconcile_output(img_root, verify_corrupt=True)
        ctx["rec"] = rec
        ctx["corrupt_keep"] = list(getattr(rec, "corrupt_files", None) or [])
        _ck_sync_corrupt_report(ctx["corrupt_keep"])
        _ck_progress("reconcile", 1, 1, "")
        return {"scanned": int(getattr(rec, "scanned_images", 0) or 0),
                "new_pages_linked": int(getattr(rec, "new_pages_linked", 0) or 0),
                "paths_relinked": int(getattr(rec, "pages_relinked", 0) or 0),
                "missing": len(rec.missing_ids or []),
                "corrupt": len(ctx["corrupt_keep"]),
                "empty_dirs": len(rec.empty_dirs or [])}

    # ---------- ② 离线清理 ----------
    def _ck_step_offline(ctx: dict) -> dict:
        """纯本地数据整理 (毫秒级, 不联网不动磁盘文件): 全是"改了就对"的事。

        旧实现把它夹在磁盘对账和联网之间, 一旦后面某步崩了, 这步的成果也一起没了。"""
        img_root = _ck_img_root()
        out: dict = {}
        phases = 7

        def _ph(i: int, txt: str) -> None:
            _ck_progress("offline", i, phases, txt)

        with services.db() as db:
            _ph(0, "补作者名…")
            out["authors_adopted"] = services.adopt_authors_from_folders(db, img_root)
            _ph(1, "登记其他来源文件…")
            disk_rels = [p.relative_to(img_root).as_posix() for p in img_root.rglob("*")
                         if p.is_file() and p.suffix.lower() in _TIDY_IMG_EXT]
            out["foreign_registered"] = db.register_foreign_files(
                db.foreign_unregistered_files(disk_rels), img_root=img_root)
            _ph(2, "来源细分…")
            out["sources_refined"] = db.refresh_foreign_sources()
            _ph(3, "清理孤儿数据…")
            orph = db.cleanup_orphans() or {}
            out["orphans_removed"] = sum(int(v) for v in orph.values())
            _ph(4, "修复无意义标题…")
            out["titles_repaired"] = db.repair_id_titles()
            _ph(5, "纠正合并产物身份 merged_ → ext_…")
            out["reidentified"] = len(db.reidentify_merged_external())
            _ph(6, "统一时间戳格式…")
            # 历史上几处写歪的 ISO 串(带 'T'/微秒)会让「按修改时间」排序错乱 ——
            # 带 'T' 的行字符串比较永远排最前 (几条旧记录一直顶在最前)
            out["timestamps_fixed"] = db.normalize_all_timestamps()
        _ck_progress("offline", phases, phases, "")
        return out

    # ---------- ③ 作者改名同步 ----------
    def _ck_step_authors(ctx: dict) -> dict:
        """联网核对作者现用名与存续状态 (每位作者一次 HTTP 请求)。

        旧实现把它塞在联网补元数据里, 于是"只是想补几个作品的标题"也要等几百位作者
        逐个核完 (每次还 sleep 0.5s)。现在拆开: 不想等就不跑这一步。"""
        out = {"checked": 0, "renamed": 0, "skipped": ""}
        try:
            from utils.sec import load_cookies_smart
            from core.search_client import build_pixiv_http_session
            ck = load_cookies_smart(str(_cookies_path()), upgrade=False)
            if not ck:
                out["skipped"] = "未检测到登录凭据，已跳过（到「设置」页登录后再跑这项）"
                return out
            _acc = _load_account()
            sess = build_pixiv_http_session(ck, str((_acc or {}).get("user_id") or ""))
        except Exception as e:
            out["skipped"] = f"登录态不可用，已跳过：{str(e).splitlines()[0]}"
            return out
        with services.db() as db:
            total = int(db.conn.execute(
                "SELECT COUNT(*) FROM authors WHERE author_id GLOB '[0-9]*'"
            ).fetchone()[0])
        out["checked"] = total
        if not total:
            out["skipped"] = "库里还没有 pixiv 作者"
            return out
        _ck_progress("authors", 0, total, "")
        with services.db() as db:
            out["renamed"] = _refresh_author_names(
                db, sess, _reporter(),
                progress_cb=lambda i, t, name: _ck_progress("authors", i, t, name))
        return out

    def _ck_metadata_ids() -> list[str]:
        """联网补全名单 = 缺元数据的 pixiv 作品 + authors 表缺行的 pixiv 作品
        + 图库根目录散落的 pixiv 命名图所属作品。

        **一律只保留纯数字 ID**  非 pixiv 作品(ext_/merged_)在 pixiv 上
        没有页面, 去问必然 404 —— 旧实现把它们也塞进来, 于是报告里永远挂着
        「元数据补全失败」这种补不回来的假问题。"""
        img_root = _ck_img_root()
        loose_aids: list[str] = []
        for p in img_root.iterdir():
            if p.is_file() and p.suffix.lower() in _TIDY_IMG_EXT:
                nkey = pixiv_natural_key(p.name)
                if nkey:
                    loose_aids.append(str(nkey[0]))
        with services.db() as db:
            missing = [str(x) for x in db.works_missing_metadata(limit=100)]
            need_author = [str(r["artwork_id"]) for r in db.conn.execute(
                """SELECT a.artwork_id FROM artworks a
                   LEFT JOIN authors au ON a.author_id=au.author_id
                   WHERE a.author_id IS NOT NULL AND a.author_id != ''
                     AND au.author_id IS NULL""")]
        return [a for a in dict.fromkeys(missing + need_author + loose_aids)
                if a.isdigit()]

    # ---------- ④ 联网补元数据 ----------
    def _ck_step_metadata(ctx: dict) -> dict:
        """逐个作品抓标题/标签/封面/作者 (最慢的一步), 带 x/y 详细进度。

        只处理 pixiv 作品; 未登录直接给出提示并跳过 (不傻跑几百个超时);
        连续失败 5 次熔断 (网络/登录异常时不再耗下去)。被中断后重跑本步即可接着补 ——
        已补全的作品不会再进名单。"""
        out = {"filled": 0, "failed": 0, "deleted_marked": 0, "skipped": ""}
        if _meta_fill_state.get("running"):
            out["skipped"] = "已有「补全元数据」任务在跑，等它结束再跑这项"
            return out
        ids = _ck_metadata_ids()
        if not ids:
            out["skipped"] = "没有需要联网补全的 pixiv 作品"
            return out
        sc = _get_search_client()
        try:
            sc.driver.set_page_load_timeout(20)
        except Exception:
            pass
        try:
            online = bool(sc.ensure_login() and sc.fetch_logged_in_user())
        except Exception:
            online = False
        if not online:
            out["skipped"] = "未检测到有效登录态，已跳过（到「设置」页登录后再跑这项）"
            ctx.setdefault("metadata_alerts", []).append(
                "未登录或登录态已失效：联网补元数据已跳过，登录后单独跑这项即可自动补全")
            return out
        _ck_progress("metadata", 0, len(ids), "")
        fail_streak = 0
        for i, aid in enumerate(ids, 1):
            if _is_quitting() or _cancel_event.is_set():
                out["skipped"] = f"被中断（已完成 {i - 1}/{len(ids)}，重跑本项即可接着补）"
                ctx.setdefault("metadata_alerts", []).append(out["skipped"])
                break
            _ck_progress("metadata", i - 1, len(ids), f"#{aid}")
            try:
                art = sc.fetch_artwork(aid, allow_dom_fallback=False)
                fail_streak = 0
                with services.db() as db:
                    db.change_work_status(
                        aid, WSt.NOT_YET, title=art.title,
                        author_id=art.author_id or None,
                        illust_type=art.illust_type.value,
                        tags=list(art.tags), publish_date=art.publish_date,
                        is_r18=art.is_r18,
                        thumb_url=(art.image_urls or [None])[0])
                    if art.author_id and art.author_name:
                        db.upsert_author(art.author_id,
                                         _readable_author_name(db, art.author_id,
                                                               art.author_name))
                out["filled"] += 1
            except Exception as e:
                msg = str(e).splitlines()[0]
                if ("不存在" in msg or "找不到" in msg or "已删除" in msg):
                    # 作品页确认失效 → 客观事实落字段 (自动退出补全队列, 不再当"可疑项"挂着)
                    try:
                        with services.db() as db:
                            db.mark_artwork_deleted(aid, True)
                        out["deleted_marked"] += 1
                    except Exception:
                        pass
                    continue
                out["failed"] += 1
                ctx.setdefault("metadata_failed_ids", []).append(str(aid))
                fail_streak += 1
                if fail_streak >= 5:
                    out["skipped"] = (f"连续失败 {fail_streak} 次（疑似网络/登录异常），"
                                      f"已提前结束（完成 {i}/{len(ids)}）")
                    ctx.setdefault("metadata_alerts", []).append(out["skipped"])
                    break
        _ck_progress("metadata", out["filled"] + out["failed"], len(ids), "")
        return out

    # ---------- ⑤ 文件整理 ----------
    def _ck_step_organize(ctx: dict) -> dict:
        """散落图归位 + 作者文件夹校正 + 历史文件名规范化 (唯一会移动磁盘文件的步骤)。

        所以它单独成项: 不放心的可以不跑; 跑之前/之后各步的结果都还在。"""
        import shutil as _shutil
        rep = _reporter()
        img_root = _ck_img_root()
        out = {"organized": 0, "legacy_renamed": 0, "relinked": 0}
        out["organized"] += _organize_loose_images(img_root)
        _ck_progress("organize", 0, 1, "校正作者文件夹…")

        # 5b 作者文件夹校正: 放错文件夹的图, 按 DB 里的作者移到正确文件夹
        with services.db() as db:
            rows = db.conn.execute(
                """SELECT a.artwork_id AS aid, a.author_id AS author_id, au.name AS name
                     FROM artworks a LEFT JOIN authors au ON a.author_id=au.author_id
                    WHERE a.author_id IS NOT NULL AND a.author_id != ''""").fetchall()
            author_map = {str(r["aid"]): (str(r["author_id"]), r["name"] or "")
                          for r in rows}
            # 规范夹名 (与一键整理同一套, 2026-09-21 治本): 在连接有效期内算好循环里直接用。
            # 以前这里用「删掉非法字符」拼夹名, 与一键整理的「非法字符→下划线」对不上,
            # 结果同一位作者被摆成两个夹 (实测: 作者甲/作者乙)。
            folder_of = {aid: _author_folder_name(db, aid, nm)
                         for aid, (_a, nm) in author_map.items() if nm}
        dirs = [d for d in sorted(list(img_root.iterdir())) if d.is_dir()]
        for _di, author_dir in enumerate(dirs, 1):
            _ck_progress("organize", _di, len(dirs) + 1, author_dir.name)
            parts = author_dir.name.rsplit("_", 1)
            if len(parts) != 2 or not parts[1].isdigit():
                continue                      # 非「名字_ID」标准命名, 不动
            folder_aid = parts[1]
            for img_file in sorted(list(author_dir.iterdir())):
                if not (img_file.is_file()
                        and img_file.suffix.lower() in _TIDY_IMG_EXT):
                    continue
                m = re.search(r'(\d+)_p\d+', img_file.name)
                if not m:
                    continue
                entry = author_map.get(m.group(1))
                if not entry or not entry[0] or not entry[1]:
                    continue                  # DB 也不知道作者是谁
                db_aid, db_name = entry
                if db_aid == folder_aid:
                    continue                  # 放对了
                target_dir = img_root / folder_of[db_aid]
                target_dir.mkdir(parents=True, exist_ok=True)
                target = target_dir / img_file.name
                if target.exists():
                    try:
                        if target.stat().st_size == img_file.stat().st_size:
                            img_file.unlink()
                            out["organized"] += 1
                    except OSError:
                        pass
                    continue
                _shutil.move(str(img_file), str(target))
                out["organized"] += 1
                rep.log(f"🩺 校正: {img_file.name} {author_dir.name} → {target_dir.name}")

        # 5c 历史文件名规范化: 剥掉旧版反搜加的 "(识别ID)" 前缀。
        #   旧 bug: 这里引用了未定义的 `_km`, 一旦命中就抛 NameError 把整个自检打断
        #   (同类的还有未导入的 `_shutil`); 现在用从文件名解析出的主体 ID 判作者是否已验证。
        _ck_progress("organize", len(dirs) + 1, len(dirs) + 1, "历史文件名规范化…")
        legacy_re = re.compile(r'^\((\d+)\)(.+\.(?:jpg|jpeg|png|webp|gif))$', re.IGNORECASE)
        for f in sorted(img_root.rglob('*')):
            if not (f.is_file() and f.suffix.lower() in _TIDY_IMG_EXT):
                continue
            lm = legacy_re.match(f.name)
            if not lm:
                continue
            bracket_id, rest_name = lm.group(1), lm.group(2)
            nkey = pixiv_natural_key(rest_name)
            if not nkey:
                continue
            try:
                with services.db() as db:
                    ok = db.conn.execute(
                        "SELECT 1 FROM artworks WHERE artwork_id=? "
                        "AND author_id IS NOT NULL AND author_id != '' LIMIT 1",
                        (str(nkey[0]),)).fetchone()
                if not ok:
                    # 主体作品作者未验证 → 改名有风险, 留给人工确认 (进报告)
                    ctx.setdefault("legacy_pending", []).append(
                        {"name": f.name, "bracket_id": bracket_id,
                         "subject": str(nkey[0])})
                    continue
                target = f.with_name(rest_name)
                if target.exists():
                    try:
                        if target.stat().st_size == f.stat().st_size:
                            f.unlink()        # 同内容副本
                    except OSError:
                        continue
                else:
                    try:
                        from utils.hashutil import md5_of as _md5_of
                        with services.db() as db:
                            db.reverse_search_put(
                                f.name, _md5_of(str(f)), 0.0, "LegacyFilename",
                                hit_artwork_id=bracket_id,
                                raw_json=json.dumps(
                                    {"canonical_artwork_id": str(nkey[0])},
                                    ensure_ascii=False))
                    except Exception:
                        pass
                    _shutil.move(str(f), str(target))
                out["legacy_renamed"] += 1
                rep.log(f"🩺 规范化历史文件名: {f.name} → {rest_name}")
            except Exception as oe:
                rep.warn(f"🩺 规范化 {f.name} 失败: {str(oe).splitlines()[0]}")

        # 挪/改名后再对账, 让 pages 路径凭 MD5 自愈到新位置
        if out["organized"] or out["legacy_renamed"]:
            with services.db() as db:
                rec = db.reconcile_output(img_root, verify_corrupt=False)
            out["relinked"] = int(getattr(rec, "pages_relinked", 0) or 0)
        return out

    _CK_FN = {"inspect": _ck_step_inspect,
              "reconcile": _ck_step_reconcile, "offline": _ck_step_offline,
              "authors": _ck_step_authors, "metadata": _ck_step_metadata,
              "organize": _ck_step_organize, "report": reports.step}

    return _CK_FN
