"""图库元数据补全、启动修整与作者资料刷新。"""

from __future__ import annotations

import re
import threading
import time
from pathlib import Path

from utils import paths
from utils.author_naming import (
    POLLUTE_PAREN as _POLLUTE_PAREN,
    is_unreadable_name as _is_unreadable_name,
    search_promo as _search_promo,
)

from web.library.maintenance import library_reconcile
from web.system import lifecycle

# 后台联网补元数据状态 (sync/导入发现新图时触发; 自检是全量保险, 这是增量即时补)
_meta_fill_state = {"running": False}

_page_count_fill_state = {"running": False}

# 只保护上面两个状态字典的占位/释放; 任务本身与线程启动都不在锁内
_FILL_STATE_LOCK = threading.Lock()


def _start_fill(state, task):
    """原子占位后启动 daemon 线程; 同类任务已在跑返回 None。

    仅占位/释放受锁保护; 启动线程与任务执行都在锁外。
    在线程内 run 包装 task, finally 唯一释放 running, 覆盖早退/初始化异常;
    构造/启动线程异常时清 running 并原样抛出。"""
    with _FILL_STATE_LOCK:
        if state["running"]:
            return None
        state["running"] = True

    def _run():
        try:
            task()
        finally:
            with _FILL_STATE_LOCK:
                state["running"] = False

    try:
        th = threading.Thread(target=_run, daemon=True)
        th.start()
    except Exception:
        with _FILL_STATE_LOCK:
            state["running"] = False
        raise
    return th


def kick_metadata_fill(limit: int = 100,
    *,
    open_db,
    get_config,
    reporter,
    pixiv_http_session,
    get_search_client,
    cancel_event,
    cached_reconcile,
    organize_loose_images,
    mark_dirty,
):
    """发现新入库图片后, 后台分批联网补全标题/标签/作者/封面, 直到队列清空。

    优先 HTTP 直连 ajax (requests + cookies.bin, 不启浏览器, 每秒数张);
    无 cookies 才回退 Selenium 共享浏览器 (慢但兜底)。连续失败熔断不拖垮
    主流程; 已删除作品不占连续失败; 每批零成功即停 (防已删作品空转)。
    自检是全量保险, 这是增量即时补。"""
    def _upsert_meta(db, aid: str, art) -> None:
        db.upsert_artwork_metadata(
            aid, title=art.title,
            author_id=art.author_id or None,
            author_name=art.author_name,
            illust_type=art.illust_type.value,
            tags=list(art.tags),
            publish_date=art.publish_date,
            is_r18=art.is_r18,
            thumb_url=(art.image_urls or [None])[0],
            page_count=art.page_count,
            bookmark_count=int(getattr(art, "bookmark_count", 0) or 0),
            ai_type=getattr(art, "ai_type", 0))

    def _task():
        ok = 0                        # finally 里按"真补到了几个"决定是否登记脏域
        rep = None
        try:
            rep = reporter()
            # ① 优先 HTTP: 用加密 cookies 直接打 ajax, 不启动浏览器
            from core.search_client import http_fetch_illust
            http_sess = pixiv_http_session()

            sc = None
            if http_sess is not None:
                mode, sleep_each, streak_limit = "HTTP 直连", 1.0, 8
            else:
                # ② 回退: Selenium 共享浏览器 (自检/登录路径同款)
                try:
                    sc = get_search_client()
                    try:
                        sc.driver.set_page_load_timeout(20)
                    except Exception:
                        pass
                    online = False
                    try:
                        online = bool(sc.ensure_login() and sc.fetch_logged_in_user())
                    except Exception:
                        online = False
                    if not online:
                        rep.log("📥 检测到新入库图片，但当前未登录，标题/标签等元数据待登录后自检补全")
                        return
                except Exception:
                    rep.warn("📥 元数据补全跳过: 无登录态且浏览器不可用（自检可后续补）")
                    return
                mode, sleep_each, streak_limit = "浏览器", 0.0, 5

            rep.log(f"📥 开始后台补全新入库作品元数据（{mode}，分批进行）…")
            fail = done = streak = backoffs = 0
            stop = False
            while not stop and not cancel_event.is_set():
                with open_db() as db:
                    missing = db.works_missing_metadata(limit=limit)
                if not missing:
                    break
                ok_before_batch = ok
                for aid in missing:
                    aid = str(aid)
                    try:
                        if http_sess is not None:
                            art = http_fetch_illust(http_sess, aid)
                        else:
                            art = sc.fetch_artwork(aid, allow_dom_fallback=False)
                        with open_db() as db:
                            _upsert_meta(db, aid, art)
                            # AI 判定必须**无条件落值**(含接口没给的 0), 否则
                            # ai_type IS NULL 的作品永远卡在补全队列头部每轮重问一遍
                            #
                            db.set_artwork_ai_type(aid, getattr(art, "ai_type", 0))
                        ok += 1
                        streak = 0
                    except Exception as e:
                        fail += 1
                        msg = str(e).splitlines()[0]
                        gone = ("不存在" in msg or "找不到" in msg
                                or "已被删除" in msg or "已删除" in msg)
                        if gone:
                            # 确认失效的 pixiv 作品 → 记进 deleted_at 字段 (客观事实落库,
                            # 不再写「（作品已删除 xxx）」标题占位文案):
                            # ① 它自动退出「缺元数据」队列, 不必每轮 404 空转;
                            # ② 与标题解耦 —— 用户改标题再也不会改变「是否已删除」的判定。
                            # 非 pixiv 作品(ext_/merged_)没有 pixiv 作品页, 不标记。
                            try:
                                with open_db() as db:
                                    db.mark_artwork_deleted(aid, True)
                            except Exception:
                                pass
                        else:
                            streak += 1
                            # HTTP 直连被 pixiv 限速 (连续 403) 时退避等待, 不急着放弃整批
                            if http_sess is not None and streak >= 4 and backoffs < 3:
                                wait = 30 * (backoffs + 1)
                                rep.warn(f"📥 连续失败 {streak} 次（疑似限速），等待 {wait}s 后继续…")
                                time.sleep(wait)
                                backoffs += 1
                                streak = 0
                            elif streak >= streak_limit:
                                rep.warn("📥 新图元数据补全连续失败，提前结束（自检可后续补）")
                                stop = True
                                break
                        # 作品已删/不可见不算连续失败
                    done += 1
                    if sleep_each:
                        time.sleep(sleep_each)
                    if done % 20 == 0:
                        rep.log(f"📥 元数据补全中: 已处理 {done}，成功 {ok}，失败 {fail}")
                if ok == ok_before_batch:
                    break  # 整批零成功 (多为已删作品/接口全挂已熔断), 不空转, 留给下次自检
            # 补完强制对账 + 散落图归位, 作者校正即时生效
            try:
                report = cached_reconcile(force=True)
                # 扫描不完整/图库不可用时不动文件, 免得按残缺结果搬散图
                if library_reconcile.scan_complete(report):
                    img_root = Path(paths.user_data(get_config()["paths"]["img_subdir"]))
                    moved = organize_loose_images(img_root)
                    if moved:
                        cached_reconcile(force=True)
                        rep.log(f"📥 新图已自动归入作者文件夹 {moved} 张")
            except Exception:
                pass
            rep.log(f"📥 新图元数据补全结束: 成功 {ok}，失败 {fail}")
        except Exception as e:
            if rep is not None:
                rep.warn(f"📥 元数据后台补全异常: {str(e).splitlines()[0]}")
            else:
                raise
        finally:
            # 非 HTTP 触发的写入 → 显式登记, 打开着的图库/作者页自发刷新 (事件驱动);
            # 一个都没补成功(未登录/全失败)就不登记, 免得白刷一遍
            if ok:
                mark_dirty("artworks", "authors", "facets", "stats")

    _start_fill(_meta_fill_state, _task)


def normalize_timestamps_at_startup(*, open_db, reporter):
    """启动时把历史上写歪的时间戳纠正成库内统一格式 (本地操作, 毫秒级)。

    不修的话「按修改时间」排序会一直错乱: 带 'T' 的行 (老代码几处用 isoformat() 写的)
    字符串比较永远排在所有正常时间戳前面 —— 那几条记录会一直顶在最前面。
    同一件事在体检「② 离线清理」里也做一遍 (幂等)。
    """
    try:
        with open_db() as db:
            n = db.normalize_all_timestamps()
        if n:
            reporter().log(f"🕒 已统一 {n} 处时间戳格式（修复「按修改时间」排序）")
        return n
    except Exception as e:
        try:
            reporter().warn(f"时间戳格式统一失败: {str(e).splitlines()[0]}")
        except Exception:
            pass
        return 0


def backfill_page_counts(*, open_db, reporter, cookies_path, mark_dirty):
    """作品视图「原 N 页」历史数据补齐: 后台逐条 HTTP 抓作品总页数回填 total_pages。

    只处理 total_pages 为空的已有作品 (新下载/反搜归档的已由当场落库覆盖);
    0.6s/个 + 连续失败退避, daemon 线程不阻塞启动; 未登录自动跳过。
    顺带回填 bookmark_count (收藏排序用), COALESCE 语义绝不覆盖已有值。
    """
    def _task():
        done = 0                      # finally 里要按"真补到了几个"决定是否登记脏域
        rep = None
        try:
            rep = reporter()
            from utils.sec import load_cookies_smart
            from core.search_client import (build_pixiv_http_session,
                                            http_fetch_illust, ArtworkNotFoundError)
            cookies = load_cookies_smart(str(cookies_path()), upgrade=False)
            session = build_pixiv_http_session(cookies)
            if not session:
                rep.warn("未登录, 跳过作品页数回填 (登录后重启或自检可补)")
                return
            with open_db() as db:
                ids = [str(r["artwork_id"]) for r in db.conn.execute(
                    "SELECT artwork_id FROM artworks WHERE total_pages IS NULL").fetchall()]
            if not ids:
                return
            rep.log(f"🔄 页数回填: {len(ids)} 个作品缺总页数, 后台逐条补齐…")
            streak, backoffs, skip_deleted = 0, 0, 0
            for aid in ids:
                if lifecycle.is_quitting():
                    return
                try:
                    art = http_fetch_illust(session, aid)
                    with open_db() as db:
                        db.upsert_artwork_metadata(
                            aid, page_count=art.page_count,
                            bookmark_count=int(getattr(art, "bookmark_count", 0) or 0),
                            ai_type=getattr(art, "ai_type", 0))
                    streak = 0
                    done += 1
                    if done % 100 == 0:
                        rep.log(f"🔄 页数回填进度 {done}/{len(ids)}")
                except ArtworkNotFoundError:
                    skip_deleted += 1  # 已删作品页数无意义, 不占失败计数
                except PermissionError:
                    rep.warn("登录态失效, 停止页数回填")
                    return
                except Exception:
                    streak += 1
                    if streak >= 4 and backoffs < 3:
                        time.sleep(30 * (backoffs + 1))
                        backoffs += 1
                        streak = 0
                    if streak >= 12:
                        rep.warn("页数回填连续失败, 提前结束 (可稍后自检再补)")
                        return
                time.sleep(0.6)
            rep.log(f"✅ 页数回填完成: {done} 个已补, {skip_deleted} 个已删跳过")
        except Exception as e:
            if rep is not None:
                rep.warn(f"🔄 页数回填异常: {str(e).splitlines()[0]}")
            else:
                raise
        finally:
            if done:   # 真补到了才登记; 未登录/无待补/全失败的启动空转不该产生刷新噪声
                mark_dirty("artworks", "stats")   # 「原 N 页」/收藏数变了 → 图库与统计自发刷新

    _start_fill(_page_count_fill_state, _task)


def readable_author_name(db, aid: str, weird: str) -> str:
    """现用名不可辨认 (空白符号/纯符号) 时回退到最近可辨认名, 让界面/文件夹可读可搜。
    优先当前 DB 主名 (它往往就是「上一次的可读名」, 首次改名时还没进曾用名),
    其次曾用名; 全部不可辨认才保留原值 (作者所有名字都奇形怪状)。"""
    try:
        a = db.get_author(aid)
        cur = str(a.get("name") or "").strip() if a else ""
        aliases = list(a.get("aliases") or []) if a else []
    except Exception:
        cur, aliases = "", []
    if cur and cur != weird and not _is_unreadable_name(cur):
        return cur
    for x in aliases:
        xx = _POLLUTE_PAREN.sub('', x or '').strip()
        xx = re.sub(r'_\d{6,9}$', '', xx).strip()
        if xx and not _is_unreadable_name(xx) and not _search_promo(xx) and len(xx) <= 30:
            return xx
    return weird


def fill_author_name_by_id(db, author_id: str,
    *,
    pixiv_http_session,
    readable_author_name,
) -> str:
    """按 pixiv 作者 ID 联网取现用名并入库 —— 用户只填了纯数字作者 ID 时用。

    以前填了 ID 保存后库里作者名是空的, 图库显示裸 ID, 用户会以为"没填上/变成自定义作者"。
    已有可读名 / 没登录 / 网络失败 → 原样返回, 绝不覆盖已有权威名 (体检「作者改名同步」也能补)。"""
    cur = ""
    try:
        row = db.conn.execute("SELECT name FROM authors WHERE author_id=?",
                              (author_id,)).fetchone()
        cur = str(row[0]).strip() if row and row[0] else ""
        if cur and not _is_unreadable_name(cur):
            return cur
        sess = pixiv_http_session()
        if sess is None:
            return cur
        from core.search_client import http_fetch_user_name
        nm = str(http_fetch_user_name(sess, author_id) or "").strip()
        if nm:
            db.upsert_author(author_id, readable_author_name(db, author_id, nm))
            return nm
    except Exception:
        pass
    return cur


def refresh_author_names(db, session, rep, progress_cb=None,
    *,
    readable_author_name,
    sync_author_folder,
) -> int:
    """作者改名同步: pixiv 作者常改名, HTTP 直连逐个核对 authors 表昵称, 变了就更新。
    (upsert_author 覆盖旧名; 体检随后的文件夹校正步骤会按新名归位文件夹)
    现用名为空白符号 (作者故意改不改名) 时, 主名称回退到最近的曾用名, 避免界面显示空名。
    返回改名个数。网络失败跳过不熔断; 作者注销 (None) 保留旧名不动。
    progress_cb(i, total, 当前作者) 可选: 体检面板据此显示 x/y 详细进度。"""
    from core.search_client import http_fetch_user_name
    rows = db.conn.execute(
        "SELECT author_id, name FROM authors WHERE author_id GLOB '[0-9]*'"
    ).fetchall()
    renamed = checked = 0
    for _i, r in enumerate(rows, 1):
        if progress_cb:
            try:
                progress_cb(_i, len(rows), str(r["name"] or r["author_id"]))
            except Exception:
                pass
        aid, old = str(r["author_id"]), r["name"]
        try:
            new = http_fetch_user_name(session, aid)
        except Exception:
            continue  # 网络/限速: 跳过, 下次自检再试
        checked += 1
        if new:  # 作者存在: 顺手把存续状态入库 (图库「状态」筛选数据源)
            if _is_unreadable_name(new):
                # 空白/纯符号现用名 → 回退到最近可辨认名 (当前主名或曾用名),
                # 绝不把搜不出的名字当主名称写进数据库
                new = readable_author_name(db, aid, new)
            if new != old:
                db.upsert_author(aid, new)
                rep.log(f"🩺 [改名] 作者 {old} → {new} ({aid})")
                renamed += 1
                sync_author_folder(db, aid, new)  # 磁盘文件夹跟随现用名 (净名_ID)
            db.set_author_status(aid, "alive")
        else:  # 用户不存在/已注销: 状态记 gone, 名字保留
            db.set_author_status(aid, "gone")
        time.sleep(0.5)
    rep.log(f"🩺 [改名] 核对 {checked}/{len(rows)} 位作者, 更新 {renamed} 个改名")
    return renamed
