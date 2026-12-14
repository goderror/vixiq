"""购物车、下载控制与修复前备份。

保留原有路由顺序。应用在两组接口之间调用
library_catalog.register_download_status，注册图库的下载状态查询。
"""
from __future__ import annotations

import re
import stat
from pathlib import Path

from flask import Flask, jsonify, request

from core.models import DownloadStrategy
from db.store import WSt
from utils import audit_log, paths
from utils.file_backup import ensure_overwrite_backup, validate_backup_result


def _cart_add_item(db, data: dict) -> dict:
    """加一条购物车项: 入队 + 顺带把搜索已知的元数据写进 artworks/authors 表。
    供单个 /api/cart 与批量 /api/cart/batch-add 共用。

    pixez 式去重 , 返回 {reason, item_id?}:
      - 'in_queue'            : 同目标已有 pending/running 队列项 → 不重复插入;
      - 'already_downloaded'  : 作品已 DONE → 不开任务;
      - 'added'               : 正常入队。
    关键保护: 已在库且「已全部下载完成」(DONE) 的作品, 绝不重置状态/不覆盖元数据
    —— 否则 DONE 被降级成 NOT_YET, 状态显示错乱, 下载引擎也失去「整作品已下完」
    跳过能力 (2026-09-10 审计发现, 已记录)。

    force=True = 显式「重下修复」(2026-09-16 方案): 允许已 DONE 的作品入队并
    强制 overwrite 策略 (下载器把被覆盖的旧文件备份成 .bak)。**只有用户点了
    「♻ 重下修复」才会带 force** —— 「加入下载」(单个/批量) 永不传, 语义永远是
    "有则跳过、缺页补全", 所以批量场景不存在"该覆盖还是跳过"的猜测。"""
    force = bool(data.get("force"))
    item_type = data.get("item_type") or "artwork"
    aid = data.get("artwork_id")
    author_id = data.get("author_id")

    # ① 未完成队列里已有同目标 → 拒绝重复入队 (force 同理: 已在队列就等它跑)
    if db.queue_find_active(
            item_type,
            artwork_id=aid if item_type == "artwork" else None,
            author_id=author_id if item_type == "author_all" else None):
        return {"reason": "in_queue"}

    # ② 作品已下载完成 → 不开新任务 (partial/NOT_YET 允许入队补缺失页);
    #    显式强制重下 (force) 例外 —— 那正是"用官方源覆盖本地"的入口
    if item_type == "artwork" and aid and not force:
        info = db.get_work_info(str(aid))
        if info is not None and info.done:
            return {"reason": "already_downloaded"}

    item_id = db.queue_add(
        item_type=item_type,
        title=data.get("title"),
        author_id=author_id,
        author_name=data.get("author_name"),
        artwork_id=aid,
        page_count=data.get("page_count"),
        strategy=(DownloadStrategy.OVERWRITE.value if force
                  else (data.get("strategy") or DownloadStrategy.ONLY_NEW.value)),
        source_note=data.get("source_note") or "Web 加入清单",
        # 按页下载  只有作品项才认 pages; 不传 = 整部 (向后兼容)。
        # 注: page_count 始终是**远端总页数** (前端卡片带着), 绝不能改成选中页数 ——
        # 否则下面的 change_work_status(total_pages=...) 会把整部作品判成已下完。
        pages=(data.get("pages") if item_type == "artwork" else None),
    )
    if aid:
        if author_id and data.get("author_name"):
            db.upsert_author(str(author_id), str(data["author_name"]))
        raw_title = str(data.get("title") or "")
        m = re.match(r"^#\d+\s+(.*)$", raw_title)
        clean_title = m.group(1) if m else (raw_title or None)
        _info = db.get_artwork_metadata(str(aid))
        if _info is None or _info.get("status") != WSt.DONE:
            db.change_work_status(
                str(aid), WSt.NOT_YET,
                title=clean_title,
                author_id=str(author_id) if author_id else None,
                total_pages=data.get("page_count") or "hold",
            )
    return {"reason": "added", "item_id": item_id}


def _backup_work_files(db, img_root: Path, aid: str) -> dict:
    """按登记路径逐页备份，任一页无法核验就拒绝整件作品。

    手工整理后的原图可能和下载目标不在同一目录。与下载器共用备份规则，
    有可恢复的旧图时复用原 .bak，避免被上次下载的坏图覆盖。
    """
    out = {"count": 0, "created": 0, "reused": 0, "refused": []}

    def refuse(path, reason):
        out["refused"].append({"path": str(path), "reason": reason})
        return out

    try:
        rows = db.conn.execute(
            "SELECT local_path, md5, file_size_bytes FROM pages "
            "WHERE artwork_id=? AND local_path IS NOT NULL AND local_path <> ''",
            (str(aid),)).fetchall()
    except Exception as e:
        return refuse(aid, f"原图登记查询失败（{type(e).__name__}）")
    for r in rows:
        src = None
        try:
            raw_path = r[0]
            if not isinstance(raw_path, str) or not raw_path.strip():
                return refuse(aid, "原图登记路径无效")
            src = img_root / raw_path.replace("\\", "/")
            try:
                st = src.stat()
            except FileNotFoundError:
                # 只有在备份前确认缺图才允许直接补下载。
                continue
            except OSError as e:
                return refuse(src, f"无法读取原图信息（{type(e).__name__}）")
            if not stat.S_ISREG(st.st_mode):
                return refuse(src, "登记路径没有指向普通文件")
            bak = src.with_name(src.name + ".bak")
            plan = ensure_overwrite_backup(src, bak, r[1], r[2])
            try:
                validate_backup_result(plan, bak)
            except OSError as exc:
                return refuse(src, str(exc))
            action = plan["action"]
            out["count"] += 1
            if action == "reuse":
                out["reused"] += 1
            else:
                out["created"] += 1
        except Exception as e:
            return refuse(src or aid, f"备份失败（{type(e).__name__}）")
    return out


def register_items(app: Flask, *, get_db, launch):
    """注册清单查询、重试及单条和批量入队。"""
    @app.route("/api/cart", methods=["GET"])
    def api_cart_list():
        with get_db() as db:
            items = db.queue_list()
            thumbs = db.artwork_thumbs(it.get("artwork_id") for it in items)
        for it in items:
            it["thumb_url"] = thumbs.get(str(it.get("artwork_id"))) or ""
        return jsonify({"items": items})

    @app.route("/api/cart/retry-failed", methods=["POST"])
    def api_cart_retry_failed():
        """把所有失败任务重置为待下载并立即重跑, 返回被重置数量。"""
        with get_db() as db:
            n = db.queue_reset_failed()
        if n:
            launch()
        return jsonify({"status": "ok", "resetted": n})

    @app.route("/api/cart/<int:item_id>/retry", methods=["POST"])
    def api_cart_retry(item_id: int):
        """单条重试: 该条重置为 pending 并只重跑它自己。"""
        with get_db() as db:
            db.queue_update_status(item_id, "pending")
            # 确认存在, 否则报错
            exists = any(int(it["id"]) == item_id for it in db.queue_list())
        if not exists:
            return jsonify({"status": "error", "text": "任务不存在"}), 404
        launch([item_id])
        return jsonify({"status": "ok", "item_id": item_id})

    @app.route("/api/cart", methods=["POST"])
    def api_cart_add():
        data = request.get_json(silent=True) or {}
        with get_db() as db:
            res = _cart_add_item(db, data)
        # 已在队列/已下载: 409 语义 + reason, 前端据此给明确提示且不启动下载
        if res["reason"] != "added":
            return jsonify({"status": "ignored", **res}), 409
        return jsonify({"status": "ok", **res})

    @app.route("/api/cart/batch-add", methods=["POST"])
    def api_cart_batch_add():
        """图库批量加入清单: items=[{artwork_id,title,author_id,author_name,page_count},...]。
        前端已按作品去重 (图片视图选中多张自动归并到所属作品)。缺 ID 跳过计数;
        已在队列/已下载由 _cart_add_item 拦截并分类计数 (不重复开任务)。"""
        data = request.get_json(silent=True) or {}
        items = data.get("items") or []
        if not isinstance(items, list):
            return jsonify({"status": "error", "error": "items 必须是数组"}), 400
        counts = {"added": 0, "in_queue": 0, "already_downloaded": 0, "invalid": 0}
        with get_db() as db:
            for it in items:
                if not isinstance(it, dict) or not it.get("artwork_id"):
                    counts["invalid"] += 1
                    continue
                res = _cart_add_item(db, {
                    "artwork_id": str(it["artwork_id"]),
                    "title": it.get("title"),
                    "author_id": it.get("author_id"),
                    "author_name": it.get("author_name"),
                    "page_count": it.get("page_count"),
                })
                counts[res["reason"]] += 1
        return jsonify({"status": "ok", **counts,
                        "skipped": counts["in_queue"] + counts["already_downloaded"]
                                 + counts["invalid"]})


def register_actions(app: Flask, *, get_db, get_config, launch, is_busy, stop_tasks,
                     start_lock):
    """注册移除、清空、下载、修复和停止任务。

    start_lock: 应用共享的 RLock (由 server.py 注入), 不自行创建。
    重下修复用它串行化启动, 防止全队列抢先领取修复任务。"""
    def _repair_busy_response():
        """修复接口的忙时 409 响应 (抢锁失败与运行中检查共用同一份文案)。"""
        return jsonify({"status": "error",
                        "error": "已有下载任务在运行，等它结束再重下修复"
                                 "（避免两套下载策略混在一轮里）"}), 409

    @app.route("/api/cart/<int:item_id>", methods=["DELETE"])
    def api_cart_remove(item_id: int):
        with get_db() as db:
            db.queue_remove(item_id)
        return jsonify({"status": "ok"})

    @app.route("/api/cart/clear", methods=["POST"])
    def api_cart_clear():
        """清空下载队列。scope 与「下载任务」页四个筛选栏一一对应:
        all(全部, 默认) / running(未完成) / done(已完成) / failed(失败)。

        「清空一条进行中的任务」= 撤销该次下载
。所以清掉的行**真的不会被下载**, 兑现方式在引擎侧:
          - 每项开跑前先 queue_claim_item 认领, 认领不到 (行已被清掉) → 整项跳过;
          - 正在跑的那一项, 引擎注册的 abort 回调逐页回查 queue_item_alive,
            行没了 → 当前作品立刻中止 (已下好的页保留, 图库里如实显示成「缺页」)。
        本接口自己不需要动 _cancel_event —— 那会把元数据补全等无关后台循环也停掉。
        """
        data = request.get_json(silent=True) or {}
        scope = str(data.get("scope") or request.args.get("scope") or "all")
        with get_db() as db:
            n = db.queue_clear_scope(scope)
        return jsonify({"status": "ok", "removed": n, "scope": scope})

    @app.route("/api/cart/download", methods=["POST"])
    def api_cart_download():
        data = request.get_json(silent=True) or {}
        try:
            strategy = DownloadStrategy(data.get("strategy") or DownloadStrategy.ONLY_NEW.value)
        except Exception:
            strategy = DownloadStrategy.ONLY_NEW
        launch(strategy=strategy)
        return jsonify({"status": "started"})

    @app.route("/api/cart/repair", methods=["POST"])
    def api_cart_repair():
        """♻ 重下修复: 用官方源**覆盖重下**选中的作品 (旧文件自动备份为 .bak)。

        与「加入下载」的区别只在**意图是否显式声明** —— 这个接口永远是"覆盖重下",
        所以批量也无需任何隐式判定 (2026-09-16 方案):
          - 「加入下载」(单个/批量) = 有则跳过、缺页补全, 永不覆盖;
          - 「重下修复」= 永远覆盖, 必须由用户点这个按钮来表达。
        只接受纯数字 pixiv 作品 (外来源/合并产物没有可重下的官方源, 如实跳过并给出原因)。
        入队后只跑刚入队的这几条 (only_ids) 且固定 overwrite 策略,
        不会把队列里其他普通任务也一起变成"覆盖"。"""
        data = request.get_json(silent=True) or {}
        raw_ids = [str(x) for x in (data.get("ids") or []) if str(x).strip()]
        if not raw_ids:
            return jsonify({"status": "error", "error": "缺少作品 ids"}), 400
        # 从预检到启动共用一把锁，防止普通下载抢先领取修复任务。
        if not start_lock.acquire(blocking=False):
            return _repair_busy_response()
        try:
            if is_busy():
                return _repair_busy_response()
            return _repair_locked(list(dict.fromkeys(raw_ids)))
        finally:
            start_lock.release()

    def _repair_locked(ids):
        img_root = Path(paths.user_data(get_config()["paths"]["img_subdir"]))
        out = {"added": 0, "in_queue": 0, "skipped": [], "item_ids": [],
               "backed_up": 0, "backup_reused": 0}

        def skip_backup_failed(aid, path, detail):
            if "无法核验" not in detail:
                detail = f"{detail}，无法核验备份"
            out["skipped"].append({
                "artwork_id": aid,
                "code": "backup_failed",
                "reason": f"{detail}。已跳过 {path}"})

        with get_db() as db:
            for aid in ids:
                if not aid.isdigit():
                    out["skipped"].append({"artwork_id": aid,
                                           "reason": "非 pixiv 作品，没有官方源可重下"})
                    continue
                try:
                    meta = db.get_artwork_metadata(aid)
                except Exception as e:
                    skip_backup_failed(aid, aid, f"作品信息查询失败（{type(e).__name__}）")
                    continue
                if not meta:
                    out["skipped"].append({"artwork_id": aid, "reason": "不在库中"})
                    continue
                try:
                    backup = _backup_work_files(db, img_root, aid)
                except Exception as e:
                    skip_backup_failed(aid, aid, f"备份检查失败（{type(e).__name__}）")
                    continue
                if backup["refused"]:
                    first = backup["refused"][0]
                    skip_backup_failed(aid, first["path"], first["reason"])
                    continue
                res = _cart_add_item(db, {
                    "item_type": "artwork", "artwork_id": aid,
                    "title": meta.get("title"),
                    "author_id": meta.get("author_id"),
                    "author_name": meta.get("author_name"),
                    "page_count": meta.get("page_count") or meta.get("total_pages"),
                    "strategy": DownloadStrategy.OVERWRITE.value,
                    "force": True,
                    "source_note": "重下修复（覆盖本地）",
                })
                if res.get("reason") == "added":
                    # 入队成功 = 这一轮马上会覆盖本地 → 按 DB 里的真实路径逐张留 .bak
                    out["backed_up"] += backup["count"]
                    out["backup_reused"] += backup["reused"]
                    out["added"] += 1
                    out["item_ids"].append(res["item_id"])
                elif res.get("reason") == "in_queue":
                    out["in_queue"] += 1
                else:
                    out["skipped"].append({"artwork_id": aid,
                                           "reason": res.get("reason") or "未入队"})
        if out["added"]:
            audit_log.record("update", "重下修复（覆盖本地）",
                             f"{out['added']} 个作品将用官方源覆盖重下"
                             f"（旧文件备份为 .bak：{out['backed_up']} 张）",
                             out["added"], ids=ids)
            launch(only_ids=out["item_ids"], strategy=DownloadStrategy.OVERWRITE)
        return jsonify({"status": "ok", **out})

    @app.route("/api/tasks/stop", methods=["POST"])
    def api_tasks_stop():
        stop_tasks()
        return jsonify({"status": "stopping"})
