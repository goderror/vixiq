"""调度购物车下载和补跑任务，记录入库审计，并按设置自动收藏已下载的作品。"""
from __future__ import annotations

import threading
import time
from collections import deque

from core.download_engine import run_cart
from core.models import DownloadStrategy
from core.search_client import PixivWebActionError, web_bookmark_add, web_bookmark_state
from utils import audit_log

# 队列只存等待执行的请求。两个事件供状态检查使用，均受同一把锁保护。
_cart_busy = threading.Event()
_cart_rerun = threading.Event()
_cart_requests: deque[tuple[tuple[int, ...] | None, DownloadStrategy | None]] = deque()


def auto_bookmark_after_download(queued_ids: "set[int]", *, get_db, reporter, get_session, load_config) -> None:
    """下载成功后自动收藏到 pixiv (原网页点 ♡ 红心)。

    四条边界（都是有意的，别放宽）：
      · 只处理本批**跑成功**的「单个作品」任务 —— 画师批量下载不碰（一次收藏上千张不是想要的效果）；
      · 已收藏的作品**一律跳过**（只读状态判断，绝不覆盖/改动原本的公开-非公开设置）；
      · 没登录/没 cookies → 如实打一行日志后跳过，不报错、不影响下载结果。
      · **R18 作品强制非公开收藏**：公开收藏里挂着成人向作品
        是能被别人看到的，这类一律 private，与设置里的公开/非公开无关。
    """
    try:
        cfg = (load_config().get("pixiv_actions") or {})
    except Exception:
        return
    if not cfg.get("auto_bookmark"):
        return
    targets: "list[tuple[str, bool]]" = []      # (作品ID, 是否 R18)
    try:
        seen: "set[str]" = set()
        with get_db() as db:
            for it in db.queue_list():
                if (int(it.get("id") or 0) not in queued_ids
                        or str(it.get("status") or "") != "done"
                        or str(it.get("item_type") or "") != "artwork"):
                    continue
                aid = str(it.get("artwork_id") or "")
                if not aid.isdigit() or aid in seen:
                    continue
                seen.add(aid)
                meta = db.get_artwork_metadata(aid) or {}
                targets.append((aid, bool(meta.get("is_r18"))))
    except Exception as e:
        reporter().warn(f"自动收藏: 读下载队列失败 {str(e).splitlines()[0]}")
        return
    if not targets:
        return
    sess = get_session()
    if sess is None:
        reporter().warn(f"自动收藏: 未登录 pixiv, 已跳过 {len(targets)} 个作品"
                         f"（到设置页登录后即可自动收藏）")
        return
    dflt_private = bool(cfg.get("bookmark_private"))
    ok, skipped, failed, r18_private = 0, 0, [], 0
    for aid, is_r18 in targets:
        private = dflt_private or is_r18
        try:
            if web_bookmark_state(sess, aid).get("bookmarked"):
                skipped += 1
                continue
            web_bookmark_add(sess, aid, private=private)
            ok += 1
            if private and is_r18:
                r18_private += 1
        except PixivWebActionError as e:
            failed.append(f"{aid}: {e}")
        except Exception as e:
            failed.append(f"{aid}: {str(e).splitlines()[0]}")
        time.sleep(0.4)      # 连着打写接口容易被 pixiv 限流, 缓一下
    if ok or skipped:
        tail = f"，{skipped} 个早已收藏跳过" if skipped else ""
        r18_tail = f"，其中 {r18_private} 个 R18 作品按非公开收藏" if r18_private else ""
        reporter().log(f"♡ 已自动收藏 {ok} 个作品到 pixiv"
                        f"（默认{'非公开' if dflt_private else '公开'}）{r18_tail}{tail}")
        if ok:
            audit_log.record("update", "自动收藏到 pixiv",
                             f"{ok} 个作品（默认{'非公开' if dflt_private else '公开'}）"
                             f"{r18_tail}{tail}", ok)
    if failed:
        reporter().warn(f"自动收藏失败 {len(failed)} 个: " + "；".join(failed[:3]))


def _run_download_round(ids, strategy, *, get_db, get_config, reporter, auto_bookmark):
    """只为本轮范围内下载成功的队列项触发自动收藏。"""
    try:
        with get_db() as db:
            before = db.count_artworks_filtered()
            pending_ids = {int(it["id"]) for it in db.queue_list(status="pending")}
        if ids is not None:
            pending_ids.intersection_update(ids)
    except Exception:
        before = None
        pending_ids = set()

    try:
        only_ids = list(ids) if ids is not None else None
        if strategy is None:
            run_cart(reporter(), config=get_config(), only_ids=only_ids)
        else:
            run_cart(reporter(), config=get_config(), only_ids=only_ids, strategy=strategy)
    except Exception as exc:
        reason = (str(exc) or type(exc).__name__).splitlines()[0]
        reporter().error(f"下载任务异常: {reason}")
    else:
        # 以图库净增量记入审计，避免把已存在的作品计为新增。
        try:
            with get_db() as db:
                after = db.count_artworks_filtered()
            if before is not None and after > before:
                audit_log.record("add", "下载入库", f"下载完成, 图库新增 {after - before} 个作品",
                                 after - before)
        except Exception:
            pass
    try:
        auto_bookmark(pending_ids)
    except Exception as exc:
        reason = (str(exc) or type(exc).__name__).splitlines()[0]
        reporter().warn(f"自动收藏异常: {reason}")


def _finish_cart_locked():
    """调用方持有临时目录使用锁，同时结束调度并释放忙标记。"""
    _cart_requests.clear()
    _cart_rerun.clear()
    _cart_busy.clear()


def launch_run_cart(only_ids: "list[int] | None" = None,
                    strategy: "DownloadStrategy | None" = None, *,
                    get_db, get_config, reporter, mark_dirty, auto_bookmark,
                    cancel_event, temp_use_lock) -> None:
    """单线程按请求顺序执行。每个补跑请求保留自己的范围和覆盖策略。"""
    initial = (tuple(only_ids) if only_ids is not None else None, strategy)

    def _task():
        current = initial
        try:
            mark_dirty("queue")
            while True:
                if not cancel_event.is_set():
                    _run_download_round(*current, get_db=get_db, get_config=get_config,
                                        reporter=reporter, auto_bookmark=auto_bookmark)
                mark_dirty("queue", "artworks", "pages", "stats", "facets")

                # 决定补跑或交还执行权必须在同一临界区，不能漏掉收尾时的新请求。
                with temp_use_lock:
                    if cancel_event.is_set() or not _cart_requests:
                        _finish_cart_locked()
                        return
                    current = _cart_requests.popleft()
                    if not _cart_requests:
                        _cart_rerun.clear()
                reporter().log("排队任务开始补跑…")
        except BaseException:
            with temp_use_lock:
                _finish_cart_locked()
            raise

    start_error = None
    with temp_use_lock:
        if not _cart_busy.is_set():
            # 停止信号属于上一轮工作。忙时到达的请求不能撤销正在进行的停止。
            cancel_event.clear()
            _cart_busy.set()
            try:
                threading.Thread(target=_task, daemon=True).start()
                return
            except Exception as exc:
                _finish_cart_locked()
                start_error = exc
        elif cancel_event.is_set():
            message = "正在停止下载，请在停止后重新启动"
        else:
            # 合并相邻且完全相同的等待请求。正在执行的请求不参与合并。
            if not _cart_requests or _cart_requests[-1] != initial:
                _cart_requests.append(initial)
            _cart_rerun.set()
            message = "已有下载任务正在执行，已排队，完成后自动继续…"
    try:
        if start_error is not None:
            reporter().error(f"下载线程启动失败: {start_error}")
        else:
            reporter().warn(message)
    except Exception:
        pass
