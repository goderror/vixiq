"""数据刷新通知。后台任务和 HTTP 写入共用同一份版本及待刷新范围。"""
from __future__ import annotations

import threading
import time

from flask import jsonify, request


_DIRTY_SCOPES = ("artworks", "pages", "authors", "facets", "stats", "queue",
                 "check", "reverse", "sources", "search",
                 # 非图库数据的域: 设置页(安全模式/缩略图缓存)、登录态、备份、操作记录
                 "settings", "auth", "thumbs", "backups", "ops")
_dirty_state = {"rev": 0, "scopes": {}}   # {scope: {"rev": n, "ids": [...], "at": ts}}
_dirty_lock = threading.Lock()
_DIRTY_ID_CAP = 200                        # 单个 scope 记住的 id 数上限, 超了记 "*"=整体失效


def _affected_ids(ids) -> list[str]:
    """先去重再判断容量。首批超过上限也必须通知整个数据域刷新。"""
    unique = {}
    for value in ids or ():
        key = str(value)
        if key.strip():
            unique[key] = None
            if len(unique) > _DIRTY_ID_CAP:
                return ["*"]
    return list(unique)


def mark_dirty(*scopes, ids=None, publish) -> None:
    """登记「这些数据域变了」→ 自增版本 + SSE 广播, 让前端只重算那一块。

    ids 给的是"这次具体动了哪些实体"; 合并进该 scope 的待刷新集合 (前端可据此高亮/定位)。
    超过上限就退化成 "*"(整域失效, 全量重拉该视图) —— 避免集合无限膨胀。"""
    names = [s for s in dict.fromkeys(scopes or []) if s in _DIRTY_SCOPES]
    if not names:
        return
    id_list = _affected_ids(ids)
    with _dirty_lock:
        _dirty_state["rev"] += 1
        rev = _dirty_state["rev"]
        now = time.time()
        out = {}
        for n in names:
            cur = _dirty_state["scopes"].setdefault(n, {"rev": 0, "ids": [], "at": 0.0})
            cur["rev"] = rev
            cur["at"] = now
            if cur["ids"] != ["*"]:
                merged = list(dict.fromkeys(cur["ids"] + id_list))
                cur["ids"] = ["*"] if "*" in merged or len(merged) > _DIRTY_ID_CAP else merged
            out[n] = {"rev": cur["rev"], "ids": list(cur["ids"])}
        payload = {"type": "dirty", "rev": rev, "scopes": out}
    try:
        publish(payload)
    except Exception:
        pass


def _dirty_snapshot(since: int = 0) -> dict:
    """取 since 之后变脏的数据域 (since=0 = 全部当前状态)。前端断线补偿用。"""
    with _dirty_lock:
        rev = _dirty_state["rev"]
        scopes = {k: {"rev": v["rev"], "ids": list(v["ids"]), "at": v["at"]}
                  for k, v in _dirty_state["scopes"].items() if int(v["rev"]) > int(since)}
    return {"rev": rev, "scopes": scopes}


def _scopes_for_request(path: str, method: str, body: "dict | None",
                        query: "dict | None" = None) -> "tuple[tuple, list]":
    """一次写请求影响哪些数据域 (按 HTTP 语义映射, 不依赖各接口自觉申报)。

    只对写方法生效; 4xx/5xx 由调用方过滤 (失败请求不该让前端白刷一遍)。
    query 用来识别「只读轮询」这类写方法: 例如 /api/library/sync?periodic=1
    是前端 15s 定时调用的对账轮询, 它可能什么都不改 → 不登记, 免得空闲期版本空转。"""
    if str(method).upper() not in ("POST", "PUT", "PATCH", "DELETE"):
        return (), []
    if str((query or {}).get("periodic", "")) == "1":
        return (), []
    p = str(path or "")
    ids: "list[str]" = []
    if isinstance(body, dict):
        for k in ("artwork_id", "local_artwork_id", "target_artwork_id", "author_id",
                  "item_id", "rel", "name"):
            v = body.get(k)
            if isinstance(v, (str, int)) and str(v).strip():
                ids.append(str(v))
        for k in ("ids", "artwork_ids", "items"):
            v = body.get(k)
            if isinstance(v, list):
                for x in v:
                    if isinstance(x, dict):
                        if x.get("artwork_id"):
                            ids.append(str(x["artwork_id"]))
                    elif str(x).strip():
                        ids.append(str(x))
    if p.startswith("/api/heartbeat") or p.startswith("/api/bye") or p.startswith("/api/focus"):
        return (), ids
    if p.startswith("/api/safemode"):
        # R18 打码开关: 改的是渲染方式, 图库/搜索的图都要按新状态重画
        return ("settings", "artworks"), ids
    if p.startswith("/api/launcher"):
        # 启动器形态开关 (托盘/自动开浏览器/壁纸小控件): 只影响设置页那张卡
        return ("settings",), ids
    if p.startswith("/api/auth/"):
        return ("auth",), ids
    if p.startswith("/api/thumbs/"):
        return ("thumbs",), ids
    if p.startswith("/api/logs/operations/clear"):
        return ("ops",), ids
    if p.startswith("/api/cart") or p.startswith("/api/tasks"):
        # search: 查询页每张卡上的「已入库/已在下载列表/补缺失页」状态也是库数据, 顺带重算
        return ("queue", "artworks", "stats", "search", "ops"), ids
    if p.startswith("/api/reverse"):
        return ("reverse", "artworks", "facets", "stats"), ids
    if p.startswith("/api/library/check") or p.startswith("/api/library/self-check") \
            or p.startswith("/api/tasks/") or p.startswith("/api/library/complement") \
            or p.startswith("/api/library/metadata-fill"):
        return ("check", "artworks", "authors", "facets", "stats", "search", "ops"), ids
    if p.startswith("/api/library/db-backup/job"):
        # 任务启动/轮询本身不改数据; 完成时由任务线程按真实结果登记数据域
        return (), ids
    if p.startswith("/api/library/trash/restore/task"):
        # 全部恢复任务启动/轮询本身不改数据; 完成时由任务线程登记
        return (), ids
    if p.startswith("/api/library/similar"):
        # 以图搜图/建特征库是只读检索, 不改图库数据, 不触发全库刷新
        return (), ids
    if p.startswith("/api/library/clean-missing/task"):
        # 清理任务启动/轮询本身不改数据; 线程真正清理后由 _miss_run 登记数据域
        return (), ids
    if p.startswith("/api/library/backup") or p.startswith("/api/library/db-backup"):
        # 备份/恢复/删除只影响备份清单; 恢复是"用旧文件覆盖当前图" → 图库那几张也要重画
        if "/restore" in p:
            return ("backups", "artworks", "pages", "stats", "ops"), ids
        return ("backups", "ops"), ids
    if p.startswith("/api/logs"):
        return (), ids
    if p == "/api/library/update":
        # 单件编辑按实际改动显式登记; 未修改的完整表单不得触发数据刷新
        return (), ids
    if p.startswith("/api/library"):
        # 图库写操作: 作品/页/筛选项/统计一律可能变; 来源类再带上 sources
        scopes = ["artworks", "pages", "facets", "stats", "search"]
        if "/source" in p or "/claim" in p or "/import" in p:
            scopes.append("sources")
        if "/author" in p or "/set-author" in p:
            scopes.append("authors")
        # 改动都会落一条操作记录 (设置页那张表), 打开着就顺手刷新
        scopes.append("ops")
        return tuple(scopes), ids
    return (), ids


# 「同步/对账」接口的响应里, 这几个计数全为 0 = 这次一张图都没动 (幂等空转)
_SYNC_CHANGE_KEYS = ("new_pages_linked", "pages_relinked", "authors_adopted",
                     "orphans_removed", "foreign_registered", "sources_refined")


def _sync_changed(resp) -> bool:
    """写后校验: 图库同步到底改没改东西 (True=有改动, 需要通知前端刷新)。

    解析失败一律当作"有改动"——宁可多刷一次, 也不能因为读不懂响应而漏刷新。"""
    try:
        j = resp.get_json(silent=True)
        if not isinstance(j, dict):
            return True
        return any(int(j.get(k) or 0) for k in _SYNC_CHANGE_KEYS)
    except Exception:
        return True


def register_after_write(app, *, mark_dirty):
    """在活动日志之后注册，Flask 会先执行本钩子，再记录响应摘要。"""
    @app.after_request
    def _mark_dirty_after_write(resp):
        """事件驱动的入口: 每次**成功的写请求**自动登记它影响的数据域。

        放在 after_request 而不是逐个接口里手动调用 —— 这样新加的写接口自动被覆盖,
        不会因为"忘了通知前端"再出现"改了但界面没变"。失败(4xx/5xx)不登记。"""
        try:
            if (request.path.startswith("/api/") and request.method != "GET"
                    and int(getattr(resp, "status_code", 500)) < 400):
                body = request.get_json(silent=True)
                scopes, ids = _scopes_for_request(
                    request.path, request.method,
                    body if isinstance(body, dict) else None,
                    request.args.to_dict(flat=True))
                if scopes and not (request.path.startswith("/api/library/sync")
                                   and not _sync_changed(resp)):
                    # 「同步/对账」是幂等写: 200 也可能一张没变 (切到图库页就会调一次),
                    # 看响应里的改动计数再决定要不要通知前端 —— 写后校验, 免得空转刷新
                    mark_dirty(*scopes, ids=ids)
        except Exception:
            pass
        return resp


def register(app):
    @app.route("/api/dirty")
    def api_dirty():
        """事件驱动刷新的**补偿通道**: 返回各数据域当前版本与待刷新 id。

        正常路径是 SSE 推送 {"type":"dirty"}; 这个接口用于 ① 页面刚打开时对齐基线
        ② SSE 断线/被浏览器节流时的兜底轮询 (since=上次收到的 rev, 只回更新的域)。
        since=0 返回全部域当前状态。"""
        try:
            since = int(request.args.get("since") or 0)
        except (TypeError, ValueError):
            since = 0
        snap = _dirty_snapshot(since)
        return jsonify({"status": "ok", "since": since, **snap})
