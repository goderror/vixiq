"""反向搜图与收件箱管理。搜索引擎由 core 提供，采纳入库由 reverse_adopt 处理。"""
from __future__ import annotations

import json
import os
import threading
import time
import uuid
from pathlib import Path
from urllib.parse import quote

from flask import Flask, jsonify, request

from utils import audit_log, paths

# 反搜收件箱发布互斥: 同一进程内并发上传在这里重新选名并原子发布, 避免同名覆盖。
_REVERSE_UPLOAD_LOCK = threading.Lock()
# 反搜任务进度 (后台线程跑, 前端 1s 轮询 /api/reverse/status):
# phase ∈ idle/running/break/done/error; batch=当前批次号; rest_sec=批次休息剩余秒
_REVERSE_PROGRESS = {
    "running": False, "total": 0, "done": 0, "current": "",
    "phase": "idle", "rest_sec": 0, "batch": 0,
    "batch_size": 5, "batch_break_sec": 30,
    "started_at": None, "finished_at": None, "error": "",
}


def _rev_prune_results(input_root: Path) -> int:
    """清掉「最近一次反搜结果」里**已经不在收件箱**的过时条目 (成功归档的那批除外)。

    手动入库/丢弃之后, 任务表里那些「未识别」失败项**反复出现**,
    点清空也没用 —— 因为任务表是从 `reverse_results.json` 重建的, 而入库/丢弃/清空
    **谁都没动过这个文件**, 于是每次刷新又把那几条捞回来, 还反过来提示"文件仍在待反搜区"
    (实际收件箱早空了)。
    规则: `failed / conflict / skipped / in_library` 这几类本来都对应"文件还在收件箱里等处理",
    文件一旦不在里面了(入库/丢弃/清空/手工搬走), 这条记录就过时 → 删掉;
    `success`(已归档) 是历史记录, 它的文件本来就搬进图库了, 保留。
    返回清掉的条数 (只在真有变化时写盘)。
    """
    rp = Path(paths.data_root()) / "reverse_results.json"
    if not rp.is_file():
        return 0
    try:
        res = json.loads(rp.read_text(encoding="utf-8"))
    except Exception:
        return 0
    if not isinstance(res, dict):
        return 0
    dropped = 0
    for key in ("failed", "conflict", "skipped", "in_library"):
        arr = res.get(key)
        if not isinstance(arr, list):
            continue
        keep = []
        for x in arr:
            name = str(x.get("original_file") or x.get("file") or "") \
                if isinstance(x, dict) else str(x or "")
            if name and resolve_input(input_root, name) is None:
                dropped += 1
                continue
            keep.append(x)
        res[key] = keep
    if dropped:
        try:
            rp.write_text(json.dumps(res, ensure_ascii=False, indent=1),
                          encoding="utf-8")
        except Exception:
            pass
    return dropped

def resolve_input(input_root: Path, rel: str) -> "Path | None":
    """把前端给的"待反搜文件"解析成 input/ 下的真实文件, 含两道护栏:
    ① 只接受 input/ 内部的路径(防 ../ 穿越); ② 裸文件名也允许, 依次在顶层与 not_found/ 找。

    `input_root` 在这里**再 resolve 一次**: 候选路径下面会 resolve 后比 parents, 调用方传进来的
    若是未 resolve 的短名/异形路径, 两边形式不一致 → 全部被误判成"越界"。2026-09-18 实测
    `api_reverse_status` 就漏了 resolve, 把还在收件箱的文件判成"已不在", 剪掉了它的失败记录。
    """
    import os as _os
    try:
        input_root = Path(input_root).resolve()
    except Exception:
        pass
    rel = str(rel or "").replace("\\", "/").strip().lstrip("/")
    if not rel:
        return None
    cands = [rel] if "/" in rel else [rel, f"not_found/{rel}"]
    for c in cands:
        f = (input_root / c)
        try:
            f = f.resolve()
        except Exception:
            continue
        if f != input_root and input_root not in f.parents:
            continue                      # 穿过 input/ 边界 → 拒绝
        if f.is_file():
            return f
    return None


def register_status(app: Flask, *, get_config, source_search_state):
    """汇总收件箱、反搜进度和图库来源识别进度。"""
    @app.route("/api/reverse/status")
    def api_reverse_status():
        # 待反搜图片放在独立输入目录 (input/), 不和图库 img/ 混放
        # 必须 .resolve: `resolve_input` 会把候选路径 resolve() 后再判"是否在 input/ 内",
        # 两边形式不一致时(短名 8.3 路径 / 大小写)会被当成"越界"而全部拒绝 ——
        # 2026-09-18 实测就因此把还在收件箱的文件误判成"已不在", 连带把它的失败记录剪掉。
        input_root = Path(paths.user_data(
            get_config()["paths"].get("input_subdir", "input"))).resolve()
        input_root.mkdir(parents=True, exist_ok=True)
        img_root = Path(paths.user_data(get_config()["paths"]["img_subdir"])).resolve()
        IMG_EXT = {".jpg", ".jpeg", ".png", ".webp", ".gif"}
        pending = []
        # **递归**列: 之前只扫顶层, 而 SauceNAO 模式把未命中的图挪进了 input/not_found/ →
        # 那些图从待反搜区消失、再也勾不到, 用户以为"卡住了没法处理"。
        # 现在连子目录一起列, 并带 sub 标记, 前端显示成「未找到」并给「手动入库 / 丢弃」出口。
        for p in sorted(input_root.rglob("*")):
            if not (p.is_file() and p.suffix.lower() in IMG_EXT):
                continue
            rel = p.relative_to(input_root).as_posix()
            sub = rel.split("/")[0] if "/" in rel else ""
            pending.append({
                "name": p.name,
                "rel": rel,
                "sub": sub,                      # '' = 顶层; 'not_found' = 上次未识别被挪进来的
                "not_found": sub == "not_found",
                "url": f"/api/local-img?root=input&p={quote(rel)}&thumb=1",
            })
        # 最近一次反搜结果 (由 /api/reverse/run 完成后写入)
        # 先清掉"文件已不在收件箱"的过时条目: 否则入库/丢弃之后, 那些「未识别」失败项
        # 每次刷新又被重建出来, 用户点清空也没用
        _rev_prune_results(input_root)
        last_result = None
        rp = Path(paths.data_root()) / "reverse_results.json"
        if rp.is_file():
            try:
                last_result = json.loads(rp.read_text(encoding="utf-8"))
            except Exception:
                last_result = None
        return jsonify({
            "scan_dir": str(input_root),
            "image_files": len(pending),
            "pending": pending,
            "last_result": last_result,
            "progress": dict(_REVERSE_PROGRESS),
            "src_search": dict(source_search_state),
        })


def register_actions(
    app: Flask, *, get_config, get_db, reporter, recycle_files, cached_reconcile, mark_dirty,
    start_lock,
):
    """注册收件箱清理、反向搜图和上传入口。"""
    @app.route("/api/reverse/discard", methods=["POST"])
    def api_reverse_discard():
        """把待反搜区里选中的图**丢弃** —— 送进 Windows 电脑回收站(可还原), 不是硬删。

        body: {"files": [...]}  传 ["*"] 表示全部
        """
        data = request.get_json(silent=True) or {}
        rels = data.get("files")
        if not isinstance(rels, list) or not rels:
            return jsonify({"status": "error", "error": "缺少 files"}), 400
        input_root = Path(paths.user_data(
            get_config()["paths"].get("input_subdir", "input"))).resolve()
        IMG_EXT = {".jpg", ".jpeg", ".png", ".webp", ".gif"}
        targets: "list[Path]" = []
        CAP = 500
        over_limit = 0
        if rels == ["*"]:
            targets = [p for p in sorted(input_root.rglob("*"))
                       if p.is_file() and p.suffix.lower() in IMG_EXT]
        else:
            over_limit = max(0, len(rels) - CAP)
            for rel in rels[:CAP]:
                f = resolve_input(input_root, rel)
                if f is not None:
                    targets.append(f)
        if not targets:
            return jsonify({"status": "ok", "removed": 0, "recycled": 0, "over_limit": over_limit})
        recycled, bad = recycle_files([str(p) for p in targets])
        # 清掉搬空后的 not_found/ 之类空目录
        try:
            for d in sorted(input_root.rglob("*"), reverse=True):
                if d.is_dir() and not any(d.iterdir()):
                    d.rmdir()
        except Exception:
            pass
        if recycled:
            audit_log.record("delete", "丢弃待反搜图片（已送电脑回收站）",
                             f"丢弃 {recycled} 张待反搜图片："
                             + "；".join(p.name for p in targets[:5])
                             + ("…" if len(targets) > 5 else ""), recycled)
            mark_dirty("reverse")
        return jsonify({"status": "ok", "removed": len(targets), "recycled": recycled,
                        "over_limit": over_limit,
                        "failed": [p.name for p in targets][:5] if bad else []})


    @app.route("/api/reverse/clear", methods=["POST"])
    def api_reverse_clear():
        """清空待反搜区: 把 input/ 下所有图片 (含 not_found 子目录) 送进 **Windows 电脑回收站**。

        2026-09-18 改为走回收站 (原来是硬删 unlink): 用户定过规矩 —— 即使最深层的删除
        也只该到电脑回收站, 留一条退路; 这里删的是用户自己导入的图, 更不该例外。
        """
        input_root = Path(paths.user_data(
            get_config()["paths"].get("input_subdir", "input"))).resolve()
        IMG_EXT = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp"}
        targets: "list[Path]" = []
        if input_root.exists():
            targets = [p for p in sorted(input_root.rglob("*"))
                       if p.is_file() and p.suffix.lower() in IMG_EXT]
        recycled, _bad = recycle_files([str(p) for p in targets])
        try:
            for d in sorted(input_root.rglob("*"), reverse=True):
                if d.is_dir() and not any(d.iterdir()):
                    d.rmdir()
        except Exception:
            pass
        if recycled:
            audit_log.record("delete", "清空待反搜（已送电脑回收站）",
                             f"清空待反搜区 {recycled} 张图片", recycled)
        return jsonify({"ok": True, "removed": len(targets), "recycled": recycled})

    @app.route("/api/reverse/clear-result", methods=["POST"])
    def api_reverse_clear_result():
        """清空「最近一次反搜结果」面板 (删除 reverse_results.json)。"""
        rp = Path(paths.data_root()) / "reverse_results.json"
        try:
            if rp.exists():
                rp.unlink()
        except OSError:
            pass
        return jsonify({"ok": True})

    @app.route("/api/reverse/run", methods=["POST"])
    def api_reverse_run():
        data = request.get_json(silent=True) or {}
        # 单飞 (2026-09-15 审计): 反搜会移动 input 文件 + 落库, 并发两单会互相抢文件。
        if _REVERSE_PROGRESS.get("running"):
            return jsonify({"status": "error",
                            "error": "已有反搜任务进行中，请等待当前批次完成"}), 409
        mode = data.get("mode") or "id"  # 'id' 按文件名ID直查pixiv | 'saucenao' 以图搜源
        # 勾选的图片 (basename 白名单); 不传 = 全部
        files = data.get("files")
        if files is not None:
            import os as _os
            files = [_os.path.basename(str(f).replace("\\", "/")) for f in files]
            files = [f for f in files if f]
        img_root = Path(paths.user_data(get_config()["paths"]["img_subdir"]))
        input_root = Path(paths.user_data(get_config()["paths"].get("input_subdir", "input")))
        input_root.mkdir(parents=True, exist_ok=True)

        def _rel_to_imgroot(abs_path: str) -> str:
            """归档后文件绝对路径 → 相对 img_root 的路径 (供 /api/local-img 显示缩略图)。"""
            try:
                return str(Path(abs_path).resolve().relative_to(img_root.resolve())).replace("\\", "/")
            except Exception:
                return ""

        def _task():
            results = {"success": [], "failed": [],
                       "conflict": [], "in_library": [], "skipped": []}
            # 归档方式: True=自动归档(移动文件+落库) | False=仅识别(文件留在 input/, 结果面板展示)
            archive = bool(data.get("archive", True))
            # 归档时目标已有同名文件: copy=加副本 / skip=跳过 / overwrite=覆盖
            existing = data.get("existing") or "copy"
            if existing not in ("skip", "copy", "overwrite"):
                existing = "copy"
            # ---- 反搜进度 (前端 1s 轮询 /api/reverse/status 展示进度条+批次队列) ----
            rscfg = get_config().get("reverse_search", {})
            bs = max(1, int(data.get("batch_size") or 0)
                     or int(rscfg.get("batch_size") or 5))
            bbr = max(1, float(data.get("batch_break_sec") or 0)
                      or float(rscfg.get("batch_break_sec") or 30))
            prog = _REVERSE_PROGRESS
            prog.update(total=0, done=0, current="",
                        phase="running", rest_sec=0, batch=0, error="",
                        batch_size=bs, batch_break_sec=bbr,
                        started_at=time.time(), finished_at=None)

            def _on_progress(idx, total, name, status, rest_sec=None):
                prog["done"] = int(idx or 0)
                prog["total"] = int(total or 0)
                prog["current"] = str(name or "")
                prog["phase"] = status
                prog["rest_sec"] = int(rest_sec or 0)
                if prog["batch_size"]:
                    prog["batch"] = (int(idx or 0) // int(prog["batch_size"])) + 1

            try:
                if mode == "saucenao":
                    from core.reverse_search import ReverseSearch
                    with ReverseSearch(str(input_root), reporter=reporter(),
                                       config=get_config(), archive_path=str(img_root)) as rs:
                        results = rs.run(files=files, archive=archive,
                                         existing=existing, on_progress=_on_progress,
                                         batch_size=bs, batch_break_sec=bbr) or results
                else:
                    from core.reverse_source import ReverseSource
                    with ReverseSource(search_path=str(input_root), reporter=reporter(),
                                       config=get_config(), archive_path=str(img_root)) as rs:
                        results = rs.run(files=files, archive=archive,
                                         existing=existing, on_progress=_on_progress,
                                         batch_size=bs, batch_break_sec=bbr) or results
            except Exception as e:
                reporter().error(f"反搜任务异常: {str(e).splitlines()[0]}")
                # 异常不能静默吞掉: 把原因带给前端结果面板, 否则用户看到「归档0 未识别0」空面板
                # 以为结果没显示 (真实案例: saucenao 网络/驱动异常时 results 保持全空)
                err = f"反搜任务异常: {str(e).splitlines()[0]}"
                prog["phase"] = "error"
                prog["error"] = err
                if not any(results[k] for k in ("success", "failed", "conflict",
                                                "in_library", "skipped")):
                    results["failed"] = [{"file": "（任务异常）", "reason": err}]
            finally:
                # ① 归档文件入库: 反搜只移动文件, 靠 reconcile 补 pages/建 artworks, 图库立即可见
                #    「仅识别不归档」模式不移动文件, 跳过入库/落历史 (文件仍留在 input/)
                if archive:
                  try:
                    cached_reconcile(force=True)
                    with get_db() as db:
                        # 归档文件夹名规范为「作者名_作者ID」, 顺带补 authors 表,
                        # 图库作者列直接显示名称而不是裸 ID
                        from utils.hashutil import md5_of
                        src_label = "SauceNAO" if mode == "saucenao" else "PixivID"
                        # 信任级别 → confidence 数值 (仅展示/排序用, 1.0=字节级确定)
                        _trust_conf = {"hash": 1.0, "consistent": 0.8,
                                       "unverified": 0.4, "conflict": 0.0}
                        def _put_history(path, md5, hit_aid, hit_wid, trust, extra):
                            db.reverse_search_put(
                                path or "", md5, _trust_conf.get(trust, 0.0), src_label,
                                hit_author_id=hit_aid or None,
                                hit_artwork_id=hit_wid or None,
                                raw_json=json.dumps(
                                    {"trust": trust, **(extra or {})},
                                    ensure_ascii=False))
                        for s in results.get("success", []):
                            try:
                                folder = Path(s.get("dest") or "").parent.name
                                name, _, aid = folder.rpartition("_")
                                if aid.isdigit() and name:
                                    db.upsert_author(aid, name)
                                orig = s.get("original_file") or s.get("file") or ""
                                dest = s.get("dest") or ""
                                fmd5 = md5_of(dest) if dest else None
                                _put_history(orig, fmd5, aid, s.get("artwork_id"),
                                             s.get("trust") or "consistent",
                                             {"renamed": bool(s.get("renamed")),
                                              "archived_as": s.get("file"),
                                              "warning": "仅 SauceNAO 参考, 未人工确认"
                                                  if s.get("trust") == "unverified" else None})
                            except Exception:
                                pass
                        # 冲突项: 文件留在 input/ 不动, 双方主张都落库待人工裁决
                        for c in results.get("conflict", []):
                            try:
                                fmd5 = md5_of(str(input_root / c["file"]))
                                _put_history(c["file"], fmd5, None, c.get("saucenao_id"),
                                             "conflict",
                                             {"status": "conflict_unresolved",
                                              "filename_claim_id": c.get("filename_id"),
                                              "saucenao_id": c.get("saucenao_id"),
                                              "saucenao_author": c.get("saucenao_author")})
                            except Exception:
                                pass
                        # 指纹命中: 图库里已有同一张, 记录确定身份
                        for it in results.get("in_library", []):
                            try:
                                fmd5 = md5_of(str(input_root / it["file"]))
                                _put_history(it["file"], fmd5, None, it.get("artwork_id"),
                                             "hash", {"status": "already_in_library"})
                            except Exception:
                                pass
                        db.cleanup_orphans()
                  except Exception as e:
                      reporter().warn(f"反搜后对账失败: {str(e).splitlines()[0]}")
                # ② 结果落盘 (含缩略图相对路径), 供前端结果面板展示
                try:
                    from datetime import datetime
                    for s in results.get("success", []):
                        rel = _rel_to_imgroot(s.get("dest", ""))
                        if rel:
                            s["url"] = f"/api/local-img?p={quote(rel)}&thumb=1"
                        elif s.get("archived") is False and s.get("file"):
                            # 仅识别不归档: 文件仍在 input/, 用 input 缩略图
                            s["url"] = f"/api/local-img?root=input&p={quote(s['file'])}&thumb=1"
                        else:
                            s["url"] = ""
                    # 冲突/已跳过/已在图库的文件仍留在 input/, 用 input 缩略图
                    for it in (list(results.get("conflict", []))
                               + list(results.get("in_library", []))
                               + list(results.get("skipped", []))):
                        it["url"] = f"/api/local-img?root=input&p={quote(it['file'])}&thumb=1"
                    payload = {
                        "time": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                        "mode": mode,
                        "success": results.get("success", []),
                        "failed": results.get("failed", []),
                        "conflict": results.get("conflict", []),
                        "in_library": results.get("in_library", []),
                        "skipped": results.get("skipped", []),
                    }
                    rp = Path(paths.data_root()) / "reverse_results.json"
                    rp.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
                except Exception:
                    pass
        def _fail(prefix: str, e: BaseException):
            """统一错误收尾: 先取安全首行(空消息回退异常类名), 再记录 phase/error 与日志。"""
            msg = (str(e) or type(e).__name__).splitlines()[0]
            _REVERSE_PROGRESS["phase"] = "error"
            _REVERSE_PROGRESS["error"] = f"反搜任务异常: {msg}"
            try:
                reporter().error(f"{prefix}: {msg}")
            except Exception:
                pass

        def _worker():
            """包一层收尾: 无论初始化报错还是正常结束, 最后一步都清 running。"""
            prog = _REVERSE_PROGRESS
            try:
                _task()
            except Exception as e:
                _fail("反搜任务初始化异常", e)
            finally:
                # 进度收尾: 结果已写完, 统一置位; 前端轮询到 running=False 即停并刷新结果面板
                prog["finished_at"] = time.time()
                if prog["phase"] in ("running", "break", "ok"):
                    prog["phase"] = "done"
                prog["running"] = False

        # 单飞: 检查与置位在同一把锁内, 避免线程延迟起跑时重复启动;
        # 锁块置于 try 之外, 让 409 原样返回而不被启动异常的处理误清他人 running
        with start_lock:
            if _REVERSE_PROGRESS.get("running"):
                return jsonify({"status": "error",
                                "error": "已有反搜任务进行中，请等待当前批次完成"}), 409
            # 新批次置忙时清空上次的错误与完成状态; 批次参数由工作线程补全
            _REVERSE_PROGRESS.update(running=True, phase="running", error="",
                                     finished_at=None, done=0, total=0, current="",
                                     rest_sec=0, batch=0, started_at=time.time())
        try:
            threading.Thread(target=_worker, daemon=True).start()
        except Exception as e:
            # 起线程失败: 先写好错误态与完成时间, 最后才释放 running
            _fail("反搜任务启动异常", e)
            _REVERSE_PROGRESS["finished_at"] = time.time()
            _REVERSE_PROGRESS["running"] = False
            raise
        return jsonify({"status": "started"})

    @app.route("/api/reverse/upload", methods=["POST"])
    def api_reverse_upload():
        """➕ 添加待反搜图片: multipart 多文件 → 存入 input/ (重名自动加 (2))。"""
        import os as _os
        input_root = Path(paths.user_data(get_config()["paths"].get("input_subdir", "input")))
        input_root.mkdir(parents=True, exist_ok=True)
        IMG_EXT = {".jpg", ".jpeg", ".png", ".webp", ".gif"}
        saved, rejected = [], []
        rejected_details = []
        # 先写本请求独占的 .part 暂存, 再在发布锁内选最终名并原子链接/改名;
        # 失败只清理本请求的暂存, 不碰既有收件箱文件。.part 不会被待反搜清单列出。
        staging_dir = input_root / ".upload-tmp"
        staging_dir.mkdir(parents=True, exist_ok=True)
        for f in request.files.getlist("files") or request.files.getlist("images"):
            # 只取 basename, 防路径穿越
            base = _os.path.basename((f.filename or "").replace("\\", "/"))
            if not base or Path(base).suffix.lower() not in IMG_EXT:
                name = base or "(空文件名)"
                rejected.append(name)
                rejected_details.append({"name": name, "reason": "格式不支持"})
                continue
            tmp = staging_dir / f".{uuid.uuid4().hex}.part"
            try:
                f.save(str(tmp))
                with _REVERSE_UPLOAD_LOCK:
                    stem, suf = Path(base).stem, Path(base).suffix
                    i = 1
                    while True:
                        name = base if i == 1 else f"{stem} ({i}){suf}"
                        target = input_root / name
                        try:
                            if target.exists():
                                i += 1
                                continue
                            try:
                                # 硬链接不覆盖已存在目标; 目标在等待期间被占则换 (2)
                                os.link(str(tmp), str(target))
                            except FileExistsError:
                                i += 1
                                continue
                            except OSError:
                                if target.exists():
                                    i += 1
                                    continue
                                # 文件系统不支持硬链接: Windows 的 rename 同样不覆盖
                                os.rename(str(tmp), str(target))
                            try:
                                tmp.unlink()
                            except OSError:
                                pass
                            saved.append(target.name)
                            break
                        except OSError as e:
                            if target.exists():
                                i += 1
                                continue
                            raise e
            except Exception as e:
                try:
                    tmp.unlink()
                except OSError:
                    pass
                rejected.append(base)
                rejected_details.append({"name": base,
                                         "reason": f"写入失败：{e}"})
        # saved/rejected 保持原字段; rejected_details 是新前端用的逐项原因
        return jsonify({"status": "ok", "saved": saved, "rejected": rejected,
                        "rejected_details": rejected_details})
