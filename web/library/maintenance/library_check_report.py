"""体检报告模块: 复检上一版报告并落盘/读回 (从 server.py 迁出)。

本模块不反向导入 server; 依赖通过 build_report 的参数注入。
"""
from __future__ import annotations

import json
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from utils import paths

from web.library.maintenance.library_check_state import _check_state, _self_check_state
from web.library.library_services import LibraryServices


@dataclass(frozen=True, slots=True)
class ReportActions:
    """体检各步骤函数的句柄 (由 build_report 返回)。"""

    step: Callable
    save: Callable
    load: Callable
    drop_legacy: Callable
    read_legacy: Callable
    reverify: Callable
    summary: Callable


def build_report(
    services: LibraryServices,
    *,
    _ck_img_root,
    _TIDY_IMG_EXT,
    _artwork_label,
    _reporter,
    _tidy_build_plans,
    _tidy_dir_is_disposable,
) -> ReportActions:
    """构建复检报告相关函数, 返回 ReportActions 实例。"""
    # ---------- ⑥ 复检报告 ----------
    #   条目分类 (分开显示):
    #     可疑项 = 系统异常, 通常能自动/一键修 (文件损坏/丢失/重复/数据存疑/空夹);
    #     待办项 = 需人工决策的 (缺作者名要指定或反搜; 散落图要识别来源)。
    #   旧实现混在一起, 于是"待办"永远挂在"可疑"里, 数字看着永远不降。
    _CK_SUSPICIOUS = {"corrupt", "missing_file", "duplicate", "legacy_name",
                      "empty_dir", "sync_pending"}
    # 其余类型 (no_author / loose_image / metadata_failed …) 一律进「待办项」
    # 两个桶的判据 = **谁能修** (不是严重程度): 可疑项=系统异常、有现成的一键处理;
    # 待办项=缺信息、只能人工补。前端标题就按这个写。
    _ck_reverify_state = {"at": 0.0}      # GET 报告时顺手本地复核的节流时间戳

    # 本步 = **复检上一版报告** (, 原先是"顺带汇总"):
    #   "每个部分在检测到问题时不应该直接加入报告吗? 这个部分应该把现有的汇总报告重新检查一遍,
    #    看看问题是否还在, 已经解决了就清理掉, 或者看看问题是不是变化了。"
    # 于是: ① 从对账/DB/磁盘现场**重新推导**本次事实(=重新检查); ② 与上一版逐条 diff:
    #   已解决 → 清理(并列出让用户看见); 仍存在 → 保留但用最新事实刷新文案(变了就看得出来);
    #   新增 → 并入; ③ **本次没条件复检的**(对应来源步骤没跑) → 保留并标注, 绝不误清。
    # 为什么 ③ 必须有: 单跑本步时 ④ 的"联网补全失败"、⑤ 的"历史文件名存疑"都拿不到,
    #   若把它们当成"已解决"清掉, 用户会以为问题消失了 —— 那是骗人, 比不报更糟。
    _CK_FRESH_ALWAYS = {"loose_image", "no_author", "metadata_missing",
                        "tidy_plan", "sync_pending", "scan_incomplete"}
    _CK_FRESH_BY_STEP = {"reconcile": {"missing_file", "empty_dir", "duplicate"},
                         "organize": {"legacy_name"},
                         "metadata": {"metadata_failed"}}

    def _ck_item_digest(it: dict) -> str:
        """条目"问题内容"的指纹 (只看类型/标识/人读文案)。
        上下两版同一条目的指纹不同 → 说明"问题变了"(文案里的数量/路径/标签会跟着变)。"""
        return "|".join(str(it.get(k) or "") for k in ("type", "ref", "text"))

    def _ck_step_report(ctx: dict) -> dict:
        """复检上一版报告: 已解决清掉 / 变化的更新 / 仍存在的保留 / 未复检的如实标注。

        顺带把本次**所有步骤新发现**的问题并进报告 —— 所以"每个部分发现问题就直接进报告"
        这条本来就有 (本步从各步产物 + DB + 磁盘现场重新推导), 只是过去没跟上一版对账。
        """
        img_root = _ck_img_root()
        light = False
        rec = ctx.get("rec")
        if rec is None:
            # 单跑本步时没有对账结果 → 现场轻扫一次 (不校验损坏, 快)。
            # 损坏校验只属于「① 磁盘对账」, 所以这里要如实标注"没校验过损坏",
            # 否则用户会以为"可疑 0 项 = 一切正常"。
            with services.db() as db:
                rec = db.reconcile_output(img_root, verify_corrupt=False, write=False)
            ctx["rec"] = rec
            light = True
        keep_corrupt = ctx.get("corrupt_keep")
        verified_corrupt = keep_corrupt is not None      # ① 跑过了才算真校验过损坏
        if keep_corrupt is None:
            keep_corrupt = list(getattr(rec, "corrupt_files", None) or [])
        root_ok = bool(getattr(rec, "root_available", True))
        scan_incomplete = bool(getattr(rec, "scan_incomplete", False))
        scope_ok = root_ok and not scan_incomplete
        unreadable = list(getattr(rec, "unreadable_dirs", []) or [])
        if not root_ok:
            # 第 5 项复验 ①: 根目录不可用时不重算报告, 上一份可查看的报告原样保留
            raise RuntimeError("图库不可用：跳过报告复核，保留上一份报告")
        with services.db() as db:
            rows = db.list_recent_artworks(limit=100000)
            row_of = {str(r["artwork_id"]): r for r in rows}
            # 已失效作品不进「缺作者名」待办: 作品页都没了, 作者补不回来
            no_author = [r for r in rows
                         if not r.get("author_name") and not r.get("deleted_at")]
            na_ids = [str(r["artwork_id"]) for r in no_author[:50]]
            ids_with_local: "set[str]" = set()
            if na_ids:
                ph = ",".join("?" * len(na_ids))
                for pr in db.conn.execute(
                        f"SELECT DISTINCT artwork_id FROM pages WHERE artwork_id IN ({ph}) "
                        f"AND local_path IS NOT NULL AND local_path <> ''", na_ids):
                    ids_with_local.add(str(pr[0]))
            dismissed = db.dismissed_keys()
            # 「损坏文件」在报告里也要能一键「♻ 重下修复」→ 顺手建 相对路径→作品ID 的映射
            # (corrupt_files 是绝对路径; pages.local_path 是相对路径)
            aid_of_rel: "dict[str, str]" = {}
            try:
                for _pr in db.conn.execute(
                        "SELECT artwork_id, local_path FROM pages "
                        "WHERE local_path IS NOT NULL AND local_path <> ''"):
                    aid_of_rel[str(_pr[1]).replace("\\", "/")] = str(_pr[0])
            except Exception:
                pass

        items: list[dict] = []

        def _add(kind: str, ref: str, text: str, **extra):
            items.append(dict(type=kind, ref=str(ref), text=text, **extra))

        # 第 5 项返修 ②: 扫描范围不完整时明确标注, 不把「没扫到」当成「没有问题」
        if not root_ok:
            _add("scan_incomplete", "root",
                 "图库目录不可访问：本次未检查磁盘文件，已有登记保持不变",
                 unreadable_dirs=[])
        elif scan_incomplete:
            _add("scan_incomplete", f"dirs:{len(unreadable)}",
                 f"有 {len(unreadable)} 个目录/文件无法读取，本次检查范围不完整；"
                 f"这些范围保留原登记、暂不判定缺失",
                 unreadable_dirs=unreadable[:50])

        for aid in (rec.missing_ids or []):
            _add("missing_file", str(aid),
                 f"{_artwork_label(row_of.get(str(aid)), str(aid))}"
                 f" 数据库有记录，但磁盘上的图片文件已丢失", artwork_id=str(aid))
        for cf in keep_corrupt:
            # 尽量把损坏文件对回所属作品 → 报告里能直接「♻ 重下修复」(拿官方源覆盖坏的这张)
            _cfs = str(cf)
            _rel = ""
            try:
                _rel = Path(_cfs).resolve().relative_to(img_root.resolve()).as_posix()
            except Exception:
                _rel = ""
            _aid_c = aid_of_rel.get(_rel, "")
            _extra = {"path": _cfs}
            if _aid_c:
                _extra["artwork_id"] = _aid_c
            _add("corrupt", _cfs, f"图片文件损坏，无法打开：{_cfs}", **_extra)
        for ed in (rec.empty_dirs or []):
            _add("empty_dir", str(ed), f"空文件夹（可删）：{ed}", path=str(ed))
        for dup in (getattr(rec, "duplicates", None) or []):
            paths_ = dup.get("paths") or []
            aid = dup.get("artwork_id") or "?"
            page = dup.get("page")
            who = f"作品 {aid}" + (f" 第 {int(page)+1} 页" if page is not None else "")
            _add("duplicate", str(dup.get("md5") or (paths_[0] if paths_ else aid)),
                 f"{who} 有 {len(paths_)} 份重复副本：" + "；".join(paths_),
                 md5=dup.get("md5"), paths=paths_)
        if root_ok:
            for p in sorted(img_root.iterdir()):
                if p.is_file() and p.suffix.lower() in _TIDY_IMG_EXT:
                    _add("loose_image", p.name,
                         f"未整理图片「{p.name}」：无法确定作者（可到反搜页识别后自动归档）",
                         name=p.name)
        for lp in (ctx.get("legacy_pending") or []):
            _add("legacy_name", str(lp.get("name")),
                 f"历史反搜文件「{lp.get('name')}」带存疑前缀 ({lp.get('bracket_id')})，"
                 f"但主体作品 {lp.get('subject')} 尚未验证作者，暂不自动改名",
                 name=lp.get("name"))
        for r in no_author[:50]:
            _add("no_author", str(r["artwork_id"]),
                 f"{_artwork_label(r, str(r['artwork_id']))}"
                 f" 仍缺作者名（文件夹名里读不到，联网也补不到）",
                 artwork_id=str(r["artwork_id"]),
                 label=_artwork_label(r, str(r["artwork_id"])),
                 has_local=str(r["artwork_id"]) in ids_with_local)
        # 联网补全失败: 只可能是 pixiv 作品 (非 pixiv 已不进该队列)
        for mf in (ctx.get("metadata_failed_ids") or []):
            _add("metadata_failed", str(mf),
                 f"作品 {mf} 元数据补全失败（作品可能受限，或需重新登录后再试）",
                 artwork_id=str(mf))
        for i, alert in enumerate(ctx.get("metadata_alerts") or []):
            _add("metadata_failed", f"alert:{i}", str(alert))

        # 待补资料 (第 5 项): 缺标题/标签/封面/ai_type 的 pixiv 作品, 本地即可判定;
        # 真正联网补全由报告上的「补全资料」动作启动, 检查本身不联网。
        # 第 5 项返修 ③: 列表与总数用同一口径; 列表不再截断到 500, 保证末尾条目也能查看。
        meta_total = ctx.get("metadata_missing_total")
        meta_ids = ctx.get("metadata_missing_ids")
        if meta_ids is None or meta_total is None:
            with services.db() as db:
                meta_ids = db.works_missing_metadata(limit=100000)
                meta_total = db.count_works_missing_metadata()
        for aid in meta_ids:
            _add("metadata_missing", str(aid),
                 f"作品 {aid} 缺少标题/标签/封面等资料（可联网补全）",
                 artwork_id=str(aid))
        # 待整理目录: 复用一键整理的只读预览 (只算计划, 不移动任何文件)
        plans = ctx.get("tidy_plans")
        if plans is None and root_ok:
            with services.db() as db:
                plans = _tidy_build_plans(db, img_root)
        _plan_label = {"move": "移动", "rename": "文件夹改名", "filrename": "文件改名",
                       "categorize": "归类待确认", "rmdir": "清理空文件夹"}
        for pl in (plans or [])[:100]:
            ptype = str(pl.get("type") or "")
            files = list(pl.get("files") or [])
            _add("tidy_plan",
                 f"tidy:{ptype}:{pl.get('from')}:{pl.get('to')}",
                 f"{_plan_label.get(ptype, '整理')}：「{pl.get('from')}」"
                 f"→「{pl.get('to')}」（{len(files)} 个文件）",
                 plan_type=ptype, files=files[:50],
                 plan_from=pl.get("from") or "", plan_to=pl.get("to") or "",
                 reason=pl.get("reason") or "",
                 plan_conflict=bool(pl.get("conflict")))
        # 只读检查才会出现「磁盘新增/移动尚未写库」; 修复流程的 ① 已经当场写入。
        if ctx.get("inspect") and scope_ok:
            _new_n = int(getattr(rec, "new_pages_linked", 0) or 0)
            _rel_n = int(getattr(rec, "pages_relinked", 0) or 0)
            if _new_n or _rel_n:
                _add("sync_pending", f"sync:{_new_n}:{_rel_n}",
                     f"磁盘发现 {_new_n} 张新图片、{_rel_n} 个路径变化尚未写入索引",
                     new_files=_new_n, relinked=_rel_n)

        kept = [it for it in items if (it["type"], it["ref"]) not in dismissed]

        # ---- 复检: 与上一版报告逐条对账 ----
        # 本次"有条件复检"的类型: 现场重算的恒可; 依赖某步产物的, 看那步这次有没有跑成功。
        ran = set(ctx.get("_ran") or ())
        fresh = set(_CK_FRESH_ALWAYS)
        if scope_ok:
            for step, types in _CK_FRESH_BY_STEP.items():
                if step in ran:
                    fresh |= types
            if light:
                # 单跑本步时自己做了一次轻扫 → 这几类确实是"本次核对过"的
                fresh |= {"missing_file", "empty_dir", "duplicate"}
            if verified_corrupt:
                fresh.add("corrupt")
        else:
            # 第 5 项返修 ②: 范围不完整时, 磁盘相关类型一律不判"已解决",
            # 上一版条目原样保留; 只复核 DB 本地就能确认的缺作者/缺资料。
            fresh -= {"loose_image", "tidy_plan", "sync_pending"}
        prev = (list((_check_state.get("report") or {}).get("suspicious") or [])
                + list((_check_state.get("report") or {}).get("todos") or []))
        prev_map = {(str(x.get("type") or ""), str(x.get("ref") or "")): x for x in prev}
        new_map = {(it["type"], it["ref"]): it for it in kept}
        resolved, changed, unverified = [], [], []
        for key, p in prev_map.items():
            ptype = str(p.get("type") or "")
            if ptype not in fresh:
                unverified.append(p)          # 本次没条件复检 → 保留, 绝不算"已解决"
            elif key in new_map:
                if _ck_item_digest(p) != _ck_item_digest(new_map[key]):
                    changed.append({"type": ptype, "ref": key[1],
                                    "was": p.get("text") or "",
                                    "now": new_map[key].get("text") or ""})
            else:
                resolved.append({"type": ptype, "ref": key[1], "text": p.get("text") or ""})
        # 未复检的旧条目照原样留在报告里 (标注来源未跑), 不冒充本次结果
        for p in unverified:
            key = (str(p.get("type") or ""), str(p.get("ref") or ""))
            if key not in new_map and key not in dismissed:
                kept.append(p)
                new_map[key] = p
        added = len([k for k in new_map if k not in prev_map])

        suspicious = [it for it in kept if it["type"] in _CK_SUSPICIOUS]
        todos = [it for it in kept if it["type"] not in _CK_SUSPICIOUS]
        return {"suspicious": len(suspicious), "todos": len(todos),
                "ignored": len(dismissed),
                "resolved": len(resolved), "changed": len(changed),
                "added": added, "unverified": len(unverified),
                # 第 5 项返修 ③: 待补资料完整总数 + 本次实际列出数量
                "metadata_missing_total": int(meta_total or 0),
                "metadata_missing_shown": len(meta_ids or []),
                "_items": kept, "_suspicious": suspicious, "_todos": todos,
                "_resolved": resolved, "_changed": changed,
                # 本次真正复核过的**来源步骤** (不含 ⑥ 自己 —— 它是执行者不是来源)。
                # 由本步在执行时如实上报, 别在 _ck_run 里取 (那时 'report' 已被加进去了)。
                "_steps_ran": sorted(ran),
                "_corrupt_verified": bool(verified_corrupt and scope_ok)}
    def _check_summary_text(name: str, res: dict) -> str:
        keys = {"reconcile": ("scanned", "new_pages_linked", "paths_relinked",
                              "missing", "corrupt"),
                "offline": ("authors_adopted", "foreign_registered", "orphans_removed",
                            "titles_repaired", "reidentified", "timestamps_fixed"),
                "authors": ("checked", "renamed"),
                "metadata": ("filled", "failed", "deleted_marked"),
                "organize": ("organized", "legacy_renamed", "relinked"),
                "report": ("suspicious", "todos", "resolved", "changed",
                           "added", "unverified", "ignored")}.get(name, ())
        parts = [f"{k}={res.get(k)}" for k in keys if res.get(k)]
        return "，".join(parts) or "完成"

    def _save_self_check_compat() -> None:
        """把报告写成旧的 self_check.json 结构, 让老入口/审批窗口继续可用。

        2026-09-18 修正: `suspicious` **不再**把 todos 拼进来 —— 老写法里同一件作品
        会在 `suspicious` 与 `todos` 各存一份(重复), 用户看文件/报告时以为"同一条出现两次";
        而且只在 `suspicious` 里删掉的条目会被 `todos` 那份又合并回来(见 self-check-dismiss)。
        读回侧 (`_ck_load_report_from_disk`) 本就同时吃两个字段并按 (type,ref) 去重, 不受影响。
        """
        rep = _check_state.get("report") or {}
        last_fixed = (_check_state.get("last_run") or {}).get("fixed") or {}
        if not last_fixed:
            # 从盘里读回的报告没有 last_run → 保住文件里原本的 fixed, 别把这份摘要清空
            last_fixed = (_ck_read_legacy_result() or {}).get("fixed") or {}
        last = _check_state.get("last_run") or {}
        run_ok = bool(rep.get("run_ok", True)) if rep else bool(last.get("ok", True))
        root_avail = bool(rep.get("root_available", True)) if rep \
            else bool(last.get("root_available", True))
        scan_inc = bool(rep.get("scan_incomplete", False)) if rep \
            else bool(last.get("scan_incomplete", False))
        legacy = {"time": rep.get("time"),
                  "fixed": last_fixed,
                  "suspicious": list(rep.get("suspicious") or []),
                  "todos": list(rep.get("todos") or []),
                  "ignored": rep.get("ignored", 0),
                  # 复检结论也落盘: 重启后仍能看到"上次清掉了哪些已解决的"
                  "recheck": rep.get("recheck") or {},
                  "bar_dismissed": rep.get("bar_dismissed") or "",
                  # 第 5 项: 重启后仍能区分「成功/未完成」与未扫描范围、待补资料总数
                  "run_ok": run_ok,
                  "scan_incomplete": scan_inc,
                  "root_available": root_avail,
                  "unreadable_dirs": list(rep.get("unreadable_dirs") or [])[:200],
                  "metadata_missing_total": int(rep.get("metadata_missing_total") or 0),
                  # 第 5 项复验 ②: 最近一次尝试 (含失败原因/时间) 与最近一次完整成功
                  "last_run": dict(last) or None,
                  "last_success": (dict(_check_state.get("last_success") or {}) or None)}
        _self_check_state["result"] = legacy
        try:
            Path(paths.data_root()).joinpath("self_check.json").write_text(
                json.dumps(legacy, ensure_ascii=False, indent=1), encoding="utf-8")
        except Exception:
            pass

    def _ck_legacy_drop(kind: str, ref: str, *, artwork_id: str = "") -> int:
        """从落盘的旧结构报告里删掉一条 (内存 + 文件同步), 返回删了几处。

        **两个字段都要删** (`suspicious` 与 `todos`) ——
        「体检的条目处理完了还一直显示」, 根因就是老版只删了 `suspicious`: 老写法把
        todos 也拼进了 suspicious, 于是同一个条目在 `todos` 里还有一份, 重启读盘时
        (`_ck_load_report_from_disk` 合并两个字段) 又被合并回来, 看着就像"根本删不掉"。
        """
        res = _ck_read_legacy_result()
        if not isinstance(res, dict):
            return 0
        dropped = 0
        for key in ("suspicious", "todos"):
            arr = res.get(key)
            if not isinstance(arr, list):
                continue
            keep = [x for x in arr
                    if not (isinstance(x, dict)
                            and x.get("type") == kind
                            and (str(x.get("ref")) == ref
                                 or (artwork_id and str(x.get("artwork_id")) == artwork_id)))]
            dropped += len(arr) - len(keep)
            res[key] = keep
        _self_check_state["result"] = res
        try:
            Path(paths.data_root()).joinpath("self_check.json").write_text(
                json.dumps(res, ensure_ascii=False, indent=1), encoding="utf-8")
        except Exception:
            pass
        return dropped

    def _ck_reverify_local(force: bool = False) -> int:
        """打开体检相关界面时顺手做的**本地轻量复核**: 把已经解决的条目从报告里清掉。

        体检条目处理完了还一直显示: 报告是上次体检的快照, 只有再跑
        一次才刷新 —— 但「缺作者名 / 缺文件 / 空夹 / 散落图 / 损坏图(文件已删)」这几类
        **本地就能判定**, 没必要让用户为了消掉一条去跑一整轮体检。
        只判能现场判的类型; `legacy_name / metadata_failed` 需要重跑对应步骤,
        一律保持原样 —— **绝不误清**(宁可多留, 不可假报"已解决")。
        「损坏图」是 2026-09-21 加进来的, 且**只判文件存在性**: 见 `_ck_item_gone` 里那段注释。
        节流 60s: 这个函数挂在 GET 报告上, 不能每次轮询都全库扫。
        """
        rep = _check_state.get("report")
        if not isinstance(rep, dict) or not rep:
            return 0
        now = time.time()
        if not force and (now - float(_ck_reverify_state.get("at") or 0)) < 60.0:
            return 0
        _ck_reverify_state["at"] = now
        img_root = _ck_img_root()
        removed = 0
        try:
            with services.db() as db:
                for bucket in ("suspicious", "todos"):
                    keep = []
                    for it in (rep.get(bucket) or []):
                        if isinstance(it, dict) and _ck_item_gone(it, db, img_root):
                            removed += 1
                            continue
                        keep.append(it)
                    rep[bucket] = keep
        except Exception:
            return 0
        if removed:
            from datetime import datetime as _dt
            rk = dict(rep.get("recheck") or {})
            rk["auto_resolved"] = int(rk.get("auto_resolved") or 0) + removed
            rk["auto_at"] = _dt.now().strftime("%Y-%m-%d %H:%M:%S")
            rep["recheck"] = rk
            _save_self_check_compat()
            _reporter().log(f"🩺 体检报告顺手复核: 清掉 {removed} 条已解决的条目")
        return removed

    def _ck_item_gone(it: dict, db, img_root: Path) -> bool:
        """条目描述的问题**现在**是否已经不存在了 (True=可清掉)。

        判不了的类型一律 False (保持原样): 宁可在报告里多留一条, 也绝不假报"已解决"。"""
        t = str(it.get("type") or "")
        if t == "no_author":
            aid = str(it.get("artwork_id") or it.get("ref") or "")
            if not aid:
                return False
            row = db.conn.execute(
                """SELECT a.trashed_at, a.deleted_at, au.name AS author_name
                     FROM artworks a
                LEFT JOIN authors au ON a.author_id = au.author_id
                    WHERE a.artwork_id = ?""", (aid,)).fetchone()
            if row is None:
                return True                      # 作品记录都没了 → 这个问题不存在了
            if row["trashed_at"] or row["deleted_at"]:
                return True                      # 已删除/已失效的作品不该再占用待办
            return bool(str(row["author_name"] or "").strip())
        if t == "missing_file":
            aid = str(it.get("artwork_id") or it.get("ref") or "")
            rows = db.conn.execute(
                "SELECT local_path FROM pages WHERE artwork_id=? "
                "AND local_path IS NOT NULL AND local_path <> ''", (aid,)).fetchall()
            if not rows:
                return True                      # 页记录没了 → 没有"文件丢失"这回事
            return any((img_root / str(r[0])).is_file() for r in rows)   # 文件回来了
        if t == "empty_dir":
            d = Path(str(it.get("path") or it.get("ref") or ""))
            return not d.is_dir() or not _tidy_dir_is_disposable(d)      # 夹没了 / 里面已经有东西
        if t == "corrupt":
            # 「明明把那张损坏图删了, 报告里还在」。
            # **只判文件还在不在**, 不重新校验像素: 文件还在就原样保留 —— 哪怕它其实已经被
            # 修好了, 也不在没重跑①的情况下宣称"损坏已修复"(那才是真的丢信息, 见本函数
            # 顶部那段设计取舍)。文件没了(删掉/移走/进了回收夹) → 这条描述本身不成立 → 清掉。
            #
            # 只认 `path`, **不认 `ref`**: ①/⑥ 写出来的 corrupt 条目一定带 path(绝对路径),
            # 而老报告里那条没标识的 corrupt 在读回来时 ref 会被兜底成 "idx:0" 这种下标
            # 占位符 —— 拿它去 is_file() 必然 False, 会把"判不了"误当成"文件已删"清掉。
            p = str(it.get("path") or "").strip()
            if not p:
                return False                     # 没有真实路径 → 判不了 → 原样保留
            return not Path(p).is_file()
        if t == "loose_image":
            return not (img_root / str(it.get("name") or it.get("ref") or "")).is_file()
        return False

    def _ck_read_legacy_result() -> "dict | None":
        """读落盘的 self_check.json (旧结构)。内存里没有时用它兜底 ——
        页面刷新/服务重启 (以及测试直接塞文件) 时, 老入口仍能拿到上次结果。"""
        res = _self_check_state.get("result")
        if res:
            return res
        try:
            p = Path(paths.data_root()) / "self_check.json"
            if p.is_file():
                res = json.loads(p.read_text(encoding="utf-8"))
                _self_check_state["result"] = res
        except Exception:
            res = None
        return res

    def _ck_load_report_from_disk() -> None:
        """启动时把上次的报告读回内存: 页面刷新/服务重启后仍能看到上次结果并逐条忽略。

        必须同时读 `suspicious` **和** `todos` 两个字段 (按 (type, ref) 去重):
        落盘格式里两个键都可能承载条目 (老版本只写 suspicious; 手写/第三方写的报告
        常把待办放 todos)。2026-09-18 实测踩到: 只读 suspicious 时, 放在 todos 里的
        待办项在重启后凭空消失 —— 叠到"复检"上就更糟: 它会显得"问题自己没了"。
        """
        if _check_state.get("report"):
            return
        try:
            p = Path(paths.data_root()) / "self_check.json"
            if not p.is_file():
                return
            old = json.loads(p.read_text(encoding="utf-8"))
            # 第 5 项复验 ②: 最近一次尝试与最近一次成功也随报告恢复,
            # 否则重启后「检查未完成」会被误判成「有待处理项」。
            if isinstance(old.get("last_run"), dict) and not _check_state.get("last_run"):
                _check_state["last_run"] = old["last_run"]
            if isinstance(old.get("last_success"), dict) \
                    and not _check_state.get("last_success"):
                _check_state["last_success"] = old["last_success"]
            merged: "list[dict]" = []
            seen: "set[tuple]" = set()
            for src in (old.get("suspicious") or []), (old.get("todos") or []):
                for x in src:
                    if not isinstance(x, dict):
                        continue
                    # 先补标识再去重: 旧报告里同类型条目常常都没写 ref,
                    # 直接拿 (type, "") 去重会把第二条起全部当成重复丢掉。
                    if not x.get("ref"):
                        x["ref"] = str(x.get("artwork_id") or x.get("name")
                                       or x.get("path") or x.get("md5")
                                       or f"idx:{len(merged)}")
                    k = (str(x.get("type") or ""), str(x.get("ref") or ""))
                    if k in seen:
                        continue
                    seen.add(k)
                    merged.append(x)
            for i, it in enumerate(merged):
                # 兜底: 理论上上面已补齐, 这里只防手写报告里 ref 是空串
                if not it.get("ref"):
                    it["ref"] = f"idx:{i}"
            _check_state["report"] = {
                "time": old.get("time"),
                "suspicious": [x for x in merged if x.get("type") in _CK_SUSPICIOUS],
                "todos": [x for x in merged if x.get("type") not in _CK_SUSPICIOUS],
                "ignored": old.get("ignored", 0),
                "recheck": old.get("recheck") or {},
                # 用户点过「✕ 不再显示」→ 顶部那条汇总保持隐藏 (下次真跑体检才恢复)
                "bar_dismissed": old.get("bar_dismissed") or "",
                # 第 5 项: 失败/范围不完整/待补资料总数要跟着报告一起恢复
                "run_ok": bool(old.get("run_ok", True)),
                "scan_incomplete": bool(old.get("scan_incomplete", False)),
                "root_available": bool(old.get("root_available", True)),
                "unreadable_dirs": list(old.get("unreadable_dirs") or [])[:200],
                "metadata_missing_total": int(old.get("metadata_missing_total") or 0),
                "from_disk": True,
            }
            _self_check_state["result"] = old
            # 老文件的 layout 可能与内存里规范化后的不一致 —— 老写法把 todos 拼进了
            # suspicious(同一件作品在文件里存了两份)。读回来顺手按新 layout 回写一次,
            # 免得用户/其它读文件的地方看到重复条目 ("同一条出现两次")。
            _rep = _check_state["report"]
            if (list(old.get("suspicious") or []) != list(_rep.get("suspicious") or [])
                    or list(old.get("todos") or []) != list(_rep.get("todos") or [])
                    or "bar_dismissed" not in old):
                _save_self_check_compat()
        except Exception:
            pass

    return ReportActions(
        step=_ck_step_report,
        save=_save_self_check_compat,
        load=_ck_load_report_from_disk,
        drop_legacy=_ck_legacy_drop,
        read_legacy=_ck_read_legacy_result,
        reverify=_ck_reverify_local,
        summary=_check_summary_text,
    )
