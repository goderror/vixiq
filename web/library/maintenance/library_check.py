"""体检模块的 Web 层: 注册 /api/library/check* 与 /api/tasks/* 路由。

步骤实现、报告生成、状态与任务记录分别在 library_check_steps /
library_check_report / library_check_state 里, 这里只做装配与路由。
"""

from __future__ import annotations

import threading
import time
from pathlib import Path

from flask import jsonify, request

from utils import audit_log, paths

from web.library.maintenance.library_check_report import build_report
from web.library.maintenance.library_check_state import (
    _CHECK_DESC_OF,
    _CHECK_INSPECT_NAME,
    _CHECK_STEPS,
    _CHECK_STEP_NAMES,
    _check_resumable,
    _check_state,
    _check_title,
    _ck_status,
    _journal_ack,
    _journal_finish,
    _journal_pending,
    _journal_start,
    _journal_step_done,
    _journal_write,
    _now_str,
    _self_check_state,
)
from web.library.maintenance.library_check_steps import build_steps
from web.library.library_services import LibraryServices

def register(
    app,
    services: LibraryServices,
    *,
    _TIDY_IMG_EXT,
    _artwork_label,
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
    _tidy_dir_is_disposable,
    mark_dirty,
):
    def _ck_img_root() -> Path:
        return Path(paths.user_data(services.config()["paths"]["img_subdir"]))

    def _ck_progress(step: str, done: int, total: int, current: str = "") -> None:
        """上报进度: 内存给前端轮询, 同时写进任务记录 —— 用户要的「看得到详细进度」。"""
        prev = dict(_check_state.get("progress") or {})
        prog = {"step": step, "done": int(done), "total": int(total), "current": current,
                "started_at": (prev.get("started_at") if prev.get("step") == step
                               else time.time())}
        _check_state["progress"] = prog
        key = _check_state.get("journal_key")
        if key:
            try:
                _journal_write(key, "running", progress=prog)
            except Exception:
                pass

    reports = build_report(
        services,
        _ck_img_root=_ck_img_root,
        _TIDY_IMG_EXT=_TIDY_IMG_EXT,
        _artwork_label=_artwork_label,
        _reporter=_reporter,
        _tidy_build_plans=_tidy_build_plans,
        _tidy_dir_is_disposable=_tidy_dir_is_disposable,
    )
    _CK_FN = build_steps(
        services,
        reports,
        _ck_img_root=_ck_img_root,
        _ck_progress=_ck_progress,
        _TIDY_IMG_EXT=_TIDY_IMG_EXT,
        _cancel_event=_cancel_event,
        _cookies_path=_cookies_path,
        _get_search_client=_get_search_client,
        _is_quitting=_is_quitting,
        _load_account=_load_account,
        _meta_fill_state=_meta_fill_state,
        _organize_loose_images=_organize_loose_images,
        _readable_author_name=_readable_author_name,
        _refresh_author_names=_refresh_author_names,
        _reporter=_reporter,
        _tidy_build_plans=_tidy_build_plans,
    )
    def _ck_dirty_scopes(name: str) -> tuple:
        """体检某一步改动了哪些数据域 (非 HTTP 触发 → 显式登记, 走同一套事件驱动刷新)。"""
        return {"reconcile": ("artworks", "pages", "facets", "stats"),
                "inspect": ("check",),
                "offline": ("authors", "artworks", "pages", "facets", "stats", "sources"),
                "authors": ("authors", "facets", "stats"),
                "metadata": ("artworks", "authors", "facets", "stats"),
                "organize": ("artworks", "pages", "facets", "stats"),
                "report": ("check",)}.get(name, ())

    def _ck_run(names: "list[str]", ctx: "dict | None" = None,
                key: "str | None" = None) -> dict:
        """依次跑给定步骤。每步独立: 某步异常只记录该步失败, 不拖垮其余步骤
        (旧实现 once error 全盘皆输)。返回各步汇总出来的自动修复计数。"""
        rep = _reporter()
        ctx = ctx if ctx is not None else {}
        fixed: dict = {}
        errors: "list[str]" = []
        batch = len(names) > 1
        key = key or ("check:all" if batch else f"check:{names[0]}")
        _check_state["journal_key"] = key
        _journal_start(key,
                       "🔍 检查全部（只读）" if key == "check:inspect"
                       else ("🧹 体检（全部）" if batch
                             else f"🩺 体检 · {_check_title(names[0])}"),
                       resumable=all(_check_resumable(n) for n in names),
                       steps=list(names))
        ok_all = True
        for i, name in enumerate(names):
            title = _check_title(name)
            if name == "report" and ctx.get("skip_report"):
                # 图库根目录不可用: 跳过报告复核, 上一份可查看的报告原样保留
                rep.log(f"🩺 [体检] {title} 跳过：图库目录不可访问，保留上一份报告")
                _journal_step_done(key, name,
                                   names[i + 1] if i + 1 < len(names) else None)
                _journal_write(key, "running",
                               note=f"{title} 跳过：图库目录不可访问，保留上一份报告")
                continue
            _check_state.update(running=name)
            _ck_progress(name, 0, 0, "")
            rep.log(f"🩺 [体检] {title} …")
            try:
                res = _CK_FN[name](ctx)
                # 「本次复检过哪些来源」= 成功跑完的步骤。⑥ 复检报告靠它判断能不能把
                # 上一版的某条问题判为"已解决"; 失败/没跑的步骤绝不参与判定。
                ctx.setdefault("_ran", set()).add(name)
                summary = {k: v for k, v in res.items() if not k.startswith("_")}
                _check_state["steps"][name] = {
                    "ok": True, "at": _now_str(), "summary": summary, "error": ""}
                if name == "report":
                    _check_state["report"] = {
                        "time": _now_str(),
                        "suspicious": list(res.get("_suspicious") or []),
                        "todos": list(res.get("_todos") or []),
                        "ignored": res.get("ignored", 0),
                        "corrupt_verified": bool(res.get("_corrupt_verified", True)),
                        # 第 5 项: 报告区分「只读检查」与「修复流程」, 并如实记录图库是否可用
                        "mode": "inspect" if ctx.get("inspect") else "repair",
                        "root_available": bool(
                            getattr(ctx.get("rec"), "root_available", True)),
                        # 第 5 项返修: 本次运行是否完整成功 + 扫描范围 + 待补资料总数
                        "run_ok": bool(ok_all),
                        "scan_incomplete": bool(
                            getattr(ctx.get("rec"), "scan_incomplete", False)),
                        "unreadable_dirs": list(
                            getattr(ctx.get("rec"), "unreadable_dirs", []) or [])[:200],
                        "metadata_missing_total": int(
                            res.get("metadata_missing_total") or 0),
                        "metadata_missing_shown": int(
                            res.get("metadata_missing_shown") or 0),
                        # 复检结论 ("已解决的清掉、变了的更新" → 要让他看见结果)
                        "recheck": {
                            "at": _now_str(),
                            "steps_ran": list(res.get("_steps_ran") or []),
                            "resolved": int(res.get("resolved", 0)),
                            "changed": int(res.get("changed", 0)),
                            "added": int(res.get("added", 0)),
                            "unverified": int(res.get("unverified", 0)),
                            "resolved_items": list(res.get("_resolved") or [])[:200],
                            "changed_items": list(res.get("_changed") or [])[:200],
                        },
                    }
                    reports.save()
                else:
                    fixed.update({k: v for k, v in res.items()
                                  if isinstance(v, int) and not k.startswith("_")})
                rep.log(f"🩺 [体检] {title} 完成：{reports.summary(name, res)}")
                mark_dirty(*_ck_dirty_scopes(name))   # 每步完成各自登记数据域
                _journal_step_done(key, name, names[i + 1] if i + 1 < len(names) else None)
                _journal_write(key, "running",
                               note=f"{title} 完成（{reports.summary(name, res)}）")
            except Exception as e:
                ok_all = False
                err = str(e).splitlines()[0]
                errors.append(f"{title}：{err}")
                _check_state["steps"][name] = {
                    "ok": False, "at": _now_str(), "summary": {}, "error": err}
                rep.error(f"🩺 [体检] {title} 出错: {err}")
                _journal_step_done(key, name, names[i + 1] if i + 1 < len(names) else None)
                _journal_write(key, "running", note=f"{title} 出错：{err}")
        _check_state["last_run"] = {
            "steps": list(names), "at": _now_str(), "fixed": fixed,
            "ok": ok_all, "errors": errors,
            # 第 5 项复验 ①: 把本次任务的模式/根目录可用性/扫描范围一起存下来,
            # 状态接口不再在没有报告时默认 root_available=True / mode=""
            "mode": "inspect" if ctx.get("inspect") else "repair",
            "root_available": bool(getattr(ctx.get("rec"), "root_available", True)),
            "scan_incomplete": bool(getattr(ctx.get("rec"), "scan_incomplete", False)),
        }
        if ok_all:
            _check_state["last_success"] = {
                "at": _check_state["last_run"]["at"],
                "mode": "inspect" if ctx.get("inspect") else "repair"}
        _journal_finish(key, ok=ok_all,
                        note="体检完成" if ok_all
                             else "有步骤出错（其余步骤已完成，可单独重跑出错的那项）")
        # 保存本次尝试与最近一次成功: 重启后仍能如实显示「检查未完成」与上次完成时间
        try:
            reports.save()
        except Exception:
            pass
        # running 必须等任务记录也写完再清: 否则下一个任务/测试可能抢在前一个线程
        # 收尾前开始, 被它写到错误的 journal 里 (实测顺序跑测试时会偶发)
        _check_state.update(running=None)
        _check_state["progress"] = {}
        return fixed

    def _ck_start_bg(names: "list[str]", key: "str | None" = None,
                     thread_name: str = "check") -> None:
        def _task():
            try:
                _ck_run(names, key=key)
                if len(names) > 1:
                    rep = _check_state.get("report") or {}
                    _reporter().log(
                        f"🩺 体检完成：可疑 {len(rep.get('suspicious') or [])} 项 · "
                        f"待办 {len(rep.get('todos') or [])} 项"
                        f"（已忽略 {rep.get('ignored', 0)} 项）")
            except Exception as e:
                _reporter().error(f"体检异常: {str(e).splitlines()[0]}")
                _check_state.update(running=None, progress={})
        threading.Thread(target=_task, daemon=True, name=thread_name).start()

    # ---------- 体检接口 ----------
    @app.route("/api/library/check", methods=["POST"])
    def api_library_check():
        """体检入口 (第 5 项: 检查与修复分开)。

        body {"inspect": true} → 只读「检查全部」(不改库/不联网/不动文件);
        body {"step": reconcile|offline|authors|metadata|organize|report} 单跑修复步骤;
        body {"all": true} 依次跑全部修复步骤 (保留给修复/兼容调用, 不是默认入口)。"""
        if _check_state.get("running"):
            return jsonify({"status": "error",
                            "error": f"「{_check_title(_check_state['running'])}」正在运行，"
                                     f"请等它结束",
                            "running": _check_state["running"]}), 409
        data = request.get_json(silent=True) or {}
        inspect = bool(data.get("inspect"))
        if inspect:
            names = [_CHECK_INSPECT_NAME, "report"]
        elif data.get("all"):
            names = list(_CHECK_STEP_NAMES)
        else:
            step = str(data.get("step") or "").strip()
            if step not in _CK_FN:
                return jsonify({"status": "error",
                                "error": f"未知的体检项: {step or '(空)'}"}), 400
            names = [step]
        if not data.get("all") and not inspect:
            _check_state["steps"].pop(names[0], None)
        _ck_start_bg(names, key=("check:inspect" if inspect else None))
        return jsonify({"status": "started", "steps": names,
                        "mode": "inspect" if inspect else "repair"})

    @app.route("/api/library/check-status")
    def api_library_check_status():
        """体检面板状态: 每项最近结果 + 当前进度 + 报告计数 + 统一状态口径。"""
        if _check_state.get("report") is None:
            # 重启后先恢复报告/最近一次尝试, 否则会把「检查未完成」误判成「有待处理」
            reports.load()
        rep = _check_state.get("report") or {}
        return jsonify({
            "running": _check_state.get("running"),
            "progress": _check_state.get("progress") or {},
            "steps": _check_state.get("steps") or {},
            "outline": [{"name": n, "title": t, "desc": _CHECK_DESC_OF[n]}
                        for n, t, _d in _CHECK_STEPS],
            "last_run": _check_state.get("last_run"),
            "status": _ck_status(),
            "report_count": {"suspicious": len(rep.get("suspicious") or []),
                             "todos": len(rep.get("todos") or []),
                             "ignored": rep.get("ignored", 0),
                             "time": rep.get("time")},
        })

    @app.route("/api/library/check-items")
    def api_library_check_items():
        """按类型分页查看体检报告条目 (第 5 项返修 ③)。

        报告里条目较多时前端只展示前 60 条; 这里提供分页, 保证末尾条目也能查看。"""
        typ = str(request.args.get("type") or "").strip()
        try:
            offset = max(0, int(request.args.get("offset") or 0))
        except (TypeError, ValueError):
            offset = 0
        try:
            limit = min(200, max(1, int(request.args.get("limit") or 100)))
        except (TypeError, ValueError):
            limit = 100
        rep = _check_state.get("report")
        if rep is None:
            reports.load()
        rep = _check_state.get("report") or {}
        items = [x for x in (rep.get("suspicious") or []) + (rep.get("todos") or [])
                 if str(x.get("type") or "") == typ]
        return jsonify({"status": "ok", "type": typ, "total": len(items),
                        "offset": offset, "limit": limit,
                        "items": items[offset:offset + limit]})

    @app.route("/api/library/check-report")
    def api_library_check_report():
        """体检报告: 分「🔧 系统异常(可一键修)」与「✋ 缺信息(需人工补齐)」。

        返回前会做一次**本地轻量复核**(节流 60s): 缺作者/缺文件/空夹/散落图这些
        本地就能判定的条目, 已经解决了就顺手清掉 ——
        「处理完了还一直显示」, 不必为消掉一条去跑一整轮体检。
        """
        rep = _check_state.get("report")
        if rep is None:
            reports.load()
        reports.reverify()
        rep = _check_state.get("report")
        with services.db() as db:
            ignored = db.dismissed_issues()
        return jsonify({"status": "ok", "report": rep,
                        "ignored_items": ignored,
                        "check_status": _ck_status(),
                        "running": _check_state.get("running")})

    @app.route("/api/library/check-report/dismiss", methods=["POST"])
    def api_library_check_report_dismiss():
        """把图库顶部那条「🩺 上次体检：…」汇总收起来。

        只隐藏**这条汇总提示**(含「查看详情」按钮), 报告本身不删、体检面板照旧能看;
        下次真跑体检时会自动重新显示(新报告不带这个标记)。
        """
        rep = _check_state.get("report")
        if not isinstance(rep, dict):
            return jsonify({"status": "ok", "dismissed": False})
        from datetime import datetime as _dt
        rep["bar_dismissed"] = _dt.now().strftime("%Y-%m-%d %H:%M:%S")
        reports.save()
        return jsonify({"status": "ok", "dismissed": True,
                        "at": rep["bar_dismissed"]})

    @app.route("/api/library/check-ignore", methods=["POST"])
    def api_library_check_ignore():
        """忽略 / 恢复一条体检条目 (待办项能"不再提示")。
        body: {kind, ref, undo?: true}"""
        data = request.get_json(silent=True) or {}
        kind = str(data.get("kind") or "").strip()
        ref = str(data.get("ref") or "").strip()
        if not kind or not ref:
            return jsonify({"status": "error", "error": "缺少 kind / ref"}), 400
        undo = bool(data.get("undo"))
        with services.db() as db:
            if undo:
                n = db.restore_issue(kind, ref)
            else:
                db.dismiss_issue(kind, ref, str(data.get("note") or ""))
                n = 1
            ignored = db.dismissed_issues()
        # 同步从当前报告里摘掉 (前端不用等下次体检) —— 恢复时条目要等下次体检才重新列出,
        # 但「已忽略 N 项」这个计数当场就能校准, 否则用户看到恢复后数字没变会以为没生效
        rep = _check_state.get("report")
        if isinstance(rep, dict):
            if not undo:
                for bucket in ("suspicious", "todos"):
                    rep[bucket] = [x for x in (rep.get(bucket) or [])
                                   if not (x.get("type") == kind
                                           and str(x.get("ref")) == ref)]
                # 落盘那份也一起摘 (两个字段都摘) —— 否则重启读盘会把它合并回来
                reports.drop_legacy(kind, ref)
            rep["ignored"] = len(ignored)
        audit_log.record("update", "体检恢复忽略" if undo else "体检忽略",
                         f"{kind} · {ref}", n)
        return jsonify({"status": "ok", "affected": n, "ignored_count": len(ignored),
                        "ignored_items": ignored})

    @app.route("/api/library/check-ignored")
    def api_library_check_ignored():
        """已忽略的体检条目 (可在这里一键恢复显示)。"""
        with services.db() as db:
            return jsonify({"status": "ok", "items": db.dismissed_issues()})

    # ---------- 任务运行记录: 异常中断检测 / 续跑 ----------
    @app.route("/api/tasks/interrupted")
    def api_tasks_interrupted():
        """上次异常中断的任务 (进程被守护线程砍断留下的记录), 前端启动时提示是否继续。"""
        items = _journal_pending()
        return jsonify({"status": "ok", "items": items, "count": len(items)})

    @app.route("/api/tasks/resume", methods=["POST"])
    def api_tasks_resume():
        """继续上次中断的任务 (只重跑没跑完的步骤; 每步都幂等, 不会有副作用叠加)。"""
        data = request.get_json(silent=True) or {}
        key = str(data.get("key") or "").strip()
        t = {x["key"]: x for x in _journal_pending()}.get(key)
        if not t:
            return jsonify({"status": "error",
                            "error": "该任务已不在待处理列表（可能已被忽略或已跑完）"}), 400
        if not t.get("resumable"):
            return jsonify({"status": "error",
                            "error": f"「{t.get('title')}」不支持中途接续，请重新运行"}), 400
        if _check_state.get("running"):
            return jsonify({"status": "error", "error": "已有体检任务在跑，请等它结束"}), 409
        remain = [s for s in (t.get("remain") or []) if s in _CK_FN]
        if not remain:
            _journal_ack(key)
            return jsonify({"status": "error", "error": "没有可继续的步骤"}), 400
        _journal_ack(key)          # 先消掉待处理提示, 避免重复弹窗
        _ck_start_bg(remain, key=key, thread_name="check-resume")
        return jsonify({"status": "started", "steps": remain,
                        "title": t.get("title") or "体检"})

    @app.route("/api/tasks/ack", methods=["POST"])
    def api_tasks_ack():
        """用户选择"不继续" → 标记已确认, 不再提示。"""
        data = request.get_json(silent=True) or {}
        key = str(data.get("key") or "").strip()
        if not key:
            return jsonify({"status": "error", "error": "缺少 key"}), 400
        _journal_ack(key)
        return jsonify({"status": "ok", "items": _journal_pending()})

    # ---------- 兼容入口 (旧按钮/旧测试仍在用) ----------
    @app.route("/api/library/self-check", methods=["POST"])
    def api_library_self_check():
        """一键自检 (兼容入口): 第 5 项起等价于只读「检查全部」。

        旧行为会把联网补资料/写库修复/移动文件一起跑; 现在检查与修复分开:
        本入口只扫描与汇总, 修复由报告里的分组动作启动。"""
        if _check_state.get("running"):
            return jsonify({"status": "running", "step": _check_state["running"]})
        _check_state["steps"] = {}
        _ck_start_bg([_CHECK_INSPECT_NAME, "report"], key="check:inspect")
        return jsonify({"status": "started", "mode": "inspect"})

    @app.route("/api/library/self-check-status")
    def api_library_self_check_status():
        """兼容旧轮询: running + 报告 (旧前端靠 !running && result 判断结束)。"""
        return jsonify({"running": bool(_check_state.get("running")),
                        "step": _check_state.get("running"),
                        "progress": _check_state.get("progress") or {},
                        "result": _self_check_state.get("result")})

    @app.route("/api/library/self-check-last")
    def api_library_self_check_last():
        """最近一次体检报告 (含明细), 供随时回看。

        内存里有就用内存的 (最新); 否则读落盘的 self_check.json —— 页面刷新或
        服务重启后仍能看到上次结果。"""
        res = reports.read_legacy()
        return jsonify({"running": bool(_check_state.get("running")), "result": res})

    @app.route("/api/library/self-check-dismiss", methods=["POST"])
    def api_library_self_check_dismiss():
        """审批窗口: 逐条处理完「缺作者名」后, 把它从最近一次报告里去掉。

        等价于「忽略」的旧写法 (内存 + 落盘 self_check.json 同步), 保留兼容旧入口。
        2026-09-18 修: 落盘那份必须**两个字段都删** —— 老写法只删 suspicious, todos 里
        还留着一份, 重启读盘时又合并回来, 用户看到的就是"处理完了这条还在"。
        """
        data = request.get_json(silent=True) or {}
        aid = str(data.get("artwork_id") or "").strip()
        res = reports.read_legacy()
        if not res or not isinstance(res, dict):
            return jsonify({"status": "ok", "removed": 0, "result": res})
        removed = reports.drop_legacy("no_author", aid, artwork_id=aid) if aid else 0
        rep = _check_state.get("report")
        if isinstance(rep, dict) and aid:
            for bucket in ("suspicious", "todos"):
                rep[bucket] = [
                    x for x in (rep.get(bucket) or [])
                    if not (x.get("type") == "no_author"
                            and (str(x.get("artwork_id")) == aid
                                 or str(x.get("ref")) == aid))
                ]
        return jsonify({"status": "ok", "removed": removed,
                        "result": reports.read_legacy()})

    return reports.load
