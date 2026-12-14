"""图库相似检索及壁纸溯源共用的本地图片索引。"""
from __future__ import annotations

import os
import tempfile
import threading
import time
import uuid
from pathlib import Path
from urllib.parse import quote

from flask import jsonify, request

from utils import paths
from web.library.library_services import LibraryServices


# 本地以图搜图 (ORB+颜色) 单例: 首次构建特征库较慢, 之后常驻秒回
_ls_lock = threading.Lock()
_ls_searcher = None

# 🔍 图库以图搜图: 建库/加载/检索全程后台任务; 同一时间只保留最新一条任务状态。
# 结果只能凭任务 id 读取 (不提供列表), 临时查询图只留在后端、任务结束即删。
_SIM_TASK_LOCK = threading.Lock()
_SIM_TASK = {
    "id": "", "status": "idle", "stage": "", "done": 0, "total": 0,
    "extracted": 0, "skipped": 0, "failed": 0, "errors": [],
    "current": "", "error": "", "query_name": "", "created_at": 0.0,
    "finished_at": 0.0, "result": None,
}
_SIM_ERROR_LIMIT = 20


def _save_query_image(upload) -> str:
    """把上传的查询图落到 user_data/tmp, 返回临时文件路径。

    文件名由 NamedTemporaryFile(delete=False) 原子分配 (同名并发不会互相覆盖);
    扩展名取原文件后缀并统一小写, 仅当其点后为 1-8 位 ASCII 字母数字
    (含点总长不超过 9) 时保留, 否则回退 .png; 写入完成后由调用方负责删除。
    写入中途失败则关闭并尝试删除本次文件, 再原样抛出异常。
    """
    tmpdir = str(paths.user_data("tmp"))
    os.makedirs(tmpdir, exist_ok=True)
    ext = os.path.splitext(upload.filename or "")[1].lower()
    body = ext[1:]
    if not (1 <= len(body) <= 8 and len(ext) <= 9
            and body.isascii() and body.isalnum()):
        ext = ".png"
    stream = tempfile.NamedTemporaryFile(
        mode="wb", dir=tmpdir, prefix="sim_query_", suffix=ext, delete=False)
    try:
        with stream:
            upload.save(stream)
    except BaseException:
        try:
            os.remove(stream.name)
        except OSError:
            pass
        raise
    return stream.name


def _ls_md5_map(get_db) -> "dict[str, str]":
    """图库登记的可信内容指纹 (rel → md5)。

    以图搜图/壁纸溯源共用: 同一路径被替换但大小、修改时间都没变时, 靠它识别
    内容已变化; 图库没有登记 md5 的文件才由检索器按需现场核验。
    """
    try:
        with get_db() as db:
            rows = db.conn.execute(
                "SELECT local_path, md5 FROM pages "
                "WHERE local_path IS NOT NULL AND local_path<>'' "
                "AND md5 IS NOT NULL AND md5<>''").fetchall()
        return {str(r["local_path"]).replace("\\", "/"):
                str(r["md5"]).strip().lower() for r in rows}
    except Exception:
        return {}


def wall_orb_candidates(f: Path, img_root: Path, *, get_db, get_config) -> "list[dict]":
    """ORB+颜色融合兜底溯源 (慢路): 用整库检索器找出最像的几页。
    检索器与 /api/library/similar 共用同一个单例 (首次要加载整库特征, 之后秒回)。"""
    global _ls_searcher
    try:
        with _ls_lock:
            if _ls_searcher is None:
                from core.local_search import ImageSearcher
                from utils.reporter import PrintReporter
                _ls_searcher = ImageSearcher(library_path=str(img_root),
                                             reporter=PrintReporter(), config=get_config(),
                                             content_md5=_ls_md5_map(get_db))
            hits = _ls_searcher.search(str(f), top_k=5)
    except Exception as e:
        return [{"error": str(e).splitlines()[0]}]
    out = []
    for h in hits or []:
        name = h.get("name") or ""
        if not isinstance(name, str):
            name = name.decode("utf-8", "replace") if isinstance(name, bytes) else str(name)
        out.append({"rel": name.replace("\\", "/"),
                    "fusion": round(float(h.get("fusion_score") or 0), 3),
                    "orb": round(float(h.get("orb_score") or 0), 3)})
    return out


def _sim_items(results: "list[dict]", get_db) -> "list[dict]":
    """检索器结果 → 前端卡片字段 (同步接口与后台任务共用同一套映射)。"""
    with get_db() as db:
        items = []
        for r in results or []:
            rel = r.get("name") or ""
            if not isinstance(rel, str):  # 防御: npz 加载路径可能带 numpy 类型
                rel = rel.decode('utf-8', 'replace') if isinstance(rel, bytes) else str(rel)
            rel = rel.replace("\\", "/")
            if not rel:
                continue
            row = db.conn.execute(
                "SELECT artwork_id FROM pages WHERE local_path=? LIMIT 1", (rel,)).fetchone()
            title = author = ""
            if row:
                art = db.conn.execute(
                    "SELECT a.title, COALESCE(au.name, a.author_id) AS author_name "
                    "FROM artworks a LEFT JOIN authors au ON au.author_id = a.author_id "
                    "WHERE a.artwork_id=?", (str(row["artwork_id"]),)).fetchone()
                if art:
                    title = art["title"] or ""
                    author = art["author_name"] or ""
            items.append({
                "rel": rel,
                "fusion_score": round(float(r.get("fusion_score") or 0), 4),
                "orb_score": round(float(r.get("orb_score") or 0), 4),
                "color_score": round(float(r.get("color_score") or 0), 4),
                "artwork_id": str(row["artwork_id"]) if row else None,
                "thumb": f"/api/local-img?p={quote(rel)}&thumb=1",
                "title": title,
                "author": author,
            })
    return items


def _sim_run(task_id: str, query_path: str, services: LibraryServices) -> None:
    """后台跑「准备特征库 → 检索」; 所有状态更新都先核对仍是当前任务。"""
    from core.local_search import QueryImageError

    build_total = [0]

    def _upd(**kw):
        with _SIM_TASK_LOCK:
            if _SIM_TASK["id"] == task_id:
                _SIM_TASK.update(kw)

    def _cb(stage, done=0, total=0, outcome="", detail=""):
        with _SIM_TASK_LOCK:
            if _SIM_TASK["id"] != task_id:
                return
            if stage == "extract_plan":
                build_total[0] = int(total or 0)
                if total:
                    _SIM_TASK.update({"stage": "extracting", "done": 0,
                                      "total": int(total)})
            elif stage == "extract":
                if outcome == "ok":
                    _SIM_TASK["extracted"] += 1
                elif outcome == "skip":
                    _SIM_TASK["skipped"] += 1
                else:
                    _SIM_TASK["failed"] += 1
                    if len(_SIM_TASK["errors"]) < _SIM_ERROR_LIMIT:
                        _SIM_TASK["errors"].append(detail or "特征提取失败")
                _SIM_TASK.update({"stage": "extracting",
                                  "done": int(done or 0),
                                  "total": int(total or 0)})
            elif stage in ("load_start", "load_plan", "load"):
                _SIM_TASK.update({"stage": "loading", "done": 0, "total": 0})
            elif stage == "search_start" or stage == "search":
                _SIM_TASK.update({"stage": "searching", "done": 0, "total": 0})

    global _ls_searcher
    _upd(stage="checking", done=0, total=0, current="", error="",
         finished_at=0.0)
    # 壁纸深扫/别的检索可能正占着同一份特征库 → 这里只显示「正在检查图库特征」
    with _ls_lock:
        searcher = _ls_searcher
        md5_map = _ls_md5_map(services.db)
        if searcher is None:
            try:
                from core.local_search import ImageSearcher
                from utils.reporter import PrintReporter
                img_root = str(Path(paths.user_data(services.config()["paths"]["img_subdir"])))
                searcher = ImageSearcher(library_path=img_root,
                                         reporter=PrintReporter(),
                                         config=services.config(), content_md5=md5_map,
                                         progress_cb=_cb)
                _ls_searcher = searcher
            except Exception as e:
                _upd(status="error", stage="", finished_at=time.time(),
                     error=f"构建特征库失败：{type(e).__name__}: {e}")
                return
        else:
            # 已经加载的检索器也要先按图库增量更新: 新入库/同路径换图
            # 必须进入本次结果, 不能让旧内存索引继续冒充当前图库。
            try:
                searcher.refresh(progress_cb=_cb, content_md5=md5_map)
            except Exception as e:
                _upd(status="error", stage="", finished_at=time.time(),
                     error=f"构建特征库失败：{type(e).__name__}: {e}")
                return
        _upd(stage="searching", done=0, total=0)
        try:
            results = searcher.search(query_path, top_k=12,
                                      progress_cb=_cb, strict_query=True)
        except QueryImageError as e:
            _upd(status="error", stage="", finished_at=time.time(),
                 error=str(e))
            return
        except Exception as e:
            _upd(status="error", stage="", finished_at=time.time(),
                 error=f"检索失败：{type(e).__name__}: {e}")
            return

    with _SIM_TASK_LOCK:
        if _SIM_TASK["id"] != task_id:
            return                      # 已被新选择取代: 旧结果不许覆盖新任务
        build = {"total": build_total[0],
                 "extracted": _SIM_TASK["extracted"],
                 "skipped": _SIM_TASK["skipped"],
                 "failed": _SIM_TASK["failed"],
                 "errors": list(_SIM_TASK["errors"]),
                 "index_size": len(searcher.db_names)}
    items = _sim_items(results, services.db)
    with _SIM_TASK_LOCK:
        if _SIM_TASK["id"] != task_id:
            return
        _SIM_TASK.update({"status": "done", "stage": "", "done": 0, "total": 0,
                          "finished_at": time.time(),
                          "result": {"items": items, "build": build}})


def register(app, services: LibraryServices):
    @app.route("/api/library/similar/task", methods=["POST"])
    def api_library_similar_task_start():
        """启动一次后台以图搜图 (准备特征库 + 检索), 返回任务快照。

        只保留最新一条任务; 结果只能凭任务 id 读取。临时查询图由任务线程在
        正常/异常路径统一删除。
        """
        f = request.files.get("image")
        if not f or not f.filename:
            return jsonify({"status": "error", "message": "缺少图片"}), 400
        try:
            tmp = _save_query_image(f)
        except Exception as e:
            return jsonify({"status": "error",
                            "message": f"保存查询图失败：{e}"}), 500
        tid = uuid.uuid4().hex
        with _SIM_TASK_LOCK:
            _SIM_TASK.update({
                "id": tid, "status": "running", "stage": "checking",
                "done": 0, "total": 0, "extracted": 0, "skipped": 0,
                "failed": 0, "errors": [], "current": "", "error": "",
                "query_name": f.filename, "created_at": time.time(),
                "finished_at": 0.0, "result": None})
            started = {k: (list(v) if isinstance(v, list) else v)
                       for k, v in _SIM_TASK.items()}

        def _task():
            try:
                _sim_run(tid, tmp, services)
            except Exception as e:
                with _SIM_TASK_LOCK:
                    if _SIM_TASK["id"] == tid:
                        _SIM_TASK.update({
                            "status": "error", "stage": "",
                            "finished_at": time.time(),
                            "error": f"任务异常：{type(e).__name__}: {e}"})
            finally:
                try:
                    os.remove(tmp)
                except OSError:
                    pass

        try:
            threading.Thread(target=_task, daemon=True,
                             name="library-similar").start()
        except Exception as e:
            msg = f"无法启动检索线程：{type(e).__name__}: {e}"
            with _SIM_TASK_LOCK:
                if _SIM_TASK["id"] == tid:
                    _SIM_TASK.update({"status": "error", "stage": "",
                                      "finished_at": time.time(),
                                      "error": msg})
            try:
                os.remove(tmp)
            except OSError:
                pass
            return jsonify({"status": "error", "message": msg}), 500
        return jsonify({"status": "ok", "task": started})

    @app.route("/api/library/similar/task", methods=["GET"])
    def api_library_similar_task_status():
        """读当前检索任务; 不带 id 或 id 过期一律不返回结果。"""
        tid = str(request.args.get("id") or "").strip()
        if not tid:
            return jsonify({"status": "idle", "task": None}), 404
        with _SIM_TASK_LOCK:
            if _SIM_TASK["id"] != tid:
                return jsonify({"status": "idle", "task": None}), 404
            task = {k: (list(v) if isinstance(v, list) else v)
                    for k, v in _SIM_TASK.items()}
        return jsonify({"status": "ok", "task": task})

    @app.route("/api/library/similar", methods=["POST"])
    def api_library_similar():
        """本地以图搜图 (同步旧接口): 上传一张图 → ORB+颜色融合 → 最相似的 N 张。
        首次调用会先构建特征库 (可能几分钟), 之后秒回; 新前端走 /similar/task。"""
        f = request.files.get("image")
        if not f or not f.filename:
            return jsonify({"status": "error", "message": "缺少图片"}), 400
        try:
            tmp = _save_query_image(f)
        except Exception as e:
            return jsonify({"status": "error",
                            "message": f"保存查询图失败：{e}"}), 500
        try:
            global _ls_searcher
            with _ls_lock:
                md5_map = _ls_md5_map(services.db)
                if _ls_searcher is None:
                    from core.local_search import ImageSearcher
                    from utils.reporter import PrintReporter
                    img_root = str(Path(paths.user_data(services.config()["paths"]["img_subdir"])))
                    _ls_searcher = ImageSearcher(library_path=img_root,
                                                 reporter=PrintReporter(), config=services.config(),
                                                 content_md5=md5_map)
                else:
                    # 旧同步入口同样先增量更新, 与后台任务共用同一份内存索引
                    _ls_searcher.refresh(content_md5=md5_map)
                results = _ls_searcher.search(tmp, top_k=12)
        except Exception as e:
            return jsonify({"status": "error",
                            "message": f"检索失败: {str(e).splitlines()[0]}"}), 500
        finally:
            try:
                os.remove(tmp)
            except Exception:
                pass
        return jsonify({"status": "ok", "items": _sim_items(results, services.db)})
