"""壁纸索引的文件身份升级和共享扫描状态查询。"""

from __future__ import annotations

import threading
import time
from contextlib import ExitStack
from pathlib import Path

from core.wallpaper_trace import file_change_token, file_md5
from utils.file_identity import content_check as _content_check
from utils.file_identity import content_guard as _content_guard

from web.wallpaper.wallpaper_state import (
    _WALL_FILES, _WALL_FILES_LOCK, _WALL_IDENTITY_ATTEMPTED,
    _WALL_IDENTITY_LOCK, _WALL_LIB_BACKFILL_LOCK, _WALL_LIB_BACKFILL_RUNNING,
)


def scan_active() -> bool:
    """用户启动的全量归属扫描是否正在进行 (不含后台身份核验)。"""
    with _WALL_FILES_LOCK:
        return (_WALL_FILES.get("status") == "scanning"
                and str(_WALL_FILES.get("mode") or "scan") != "identity")


def _wall_identity_key(wall_dir: Path, name: str) -> str:
    return str(Path(wall_dir).resolve()) + "\0" + str(name)


def identity_stamp(p: Path):
    try:
        st = p.stat()
        tok = file_change_token(p)
    except OSError:
        return None
    return (int(st.st_size), int(st.st_mtime_ns), str(tok or ""))


def identity_upgrade_task(wall_dir: Path, names: "list[str]",
    *,
    open_db,
    list_files,
    candidates_dir,
    file_change_token,
    content_check,
) -> None:
    """后台核验旧索引: 只补身份列 (md5/令牌/大小/时间), 不碰归属/分组/收藏/标签。

    可信令牌的写入条件: 当前文件哈希成功, 复核期间大小/时间/令牌未变, 且与旧 MD5 一致。
    文件已变、旧 MD5 缺失、令牌不可得或复核失败: 不写令牌, 保持未知/安全保护。
    写入前按任务开始时的行快照做条件更新: 目录/行身份/当前文件版本任一变化都丢弃旧结果,
    避免后台核验覆盖其它操作刚写入的新索引。
    """
    root = Path(wall_dir).resolve()
    upgraded = changed = failed = skipped = stale = late = 0
    hashed_count = 0
    hash_bytes = 0
    writes = []
    t0 = time.time()
    try:
        rows = {str(r.get("file_name") or ""): r for r in list_files(open_db)}
        for i, name in enumerate(names, 1):
            with _WALL_FILES_LOCK:
                _WALL_FILES.update({"stage": "verify", "done": i,
                                    "total": len(names), "current": name})
            fp = root / name
            # 逐条取当前行快照 (不在开始时缓存太久): 准备写入前再按快照复核。
            try:
                with open_db() as db:
                    raw = db.conn.execute(
                        "SELECT dir, mtime, size, md5, change_token FROM wallpaper_files "
                        "WHERE file_name=?", (name,)).fetchone()
                expected = dict(raw) if raw else None
            except Exception:
                expected = None
            try:
                if not expected:
                    raise OSError("row missing")
                if Path(str(expected.get("dir") or "")).resolve() != root:
                    raise OSError("row/dir mismatch")
                rp = fp.resolve()
                rp.relative_to(root)          # 链接越界不核验
                if not rp.is_file():
                    raise OSError("missing")
                st0 = rp.stat()
                tok0 = file_change_token(rp)
            except OSError:
                skipped += 1
                continue
            old_tok = str(expected.get("change_token") or "")
            # 列表在旧索引缺令牌时不读当前令牌, 这里的 attempted 也按空令牌记,
            # 否则同一文件会在每次进入时被重新排队核验。
            stamp = (int(st0.st_size), int(st0.st_mtime_ns),
                     str(tok0 or "") if old_tok else "")
            key = _wall_identity_key(root, name)
            if not tok0:
                failed += 1
                with _WALL_IDENTITY_LOCK:
                    _WALL_IDENTITY_ATTEMPTED[key] = stamp
                continue
            old_md5 = str(expected.get("md5") or "").strip().lower()
            try:
                md5 = file_md5(rp) or ""
                hash_bytes += int(st0.st_size)
                hashed_count += 1
            except Exception:
                md5 = ""
            st1 = None
            try:
                st1 = rp.stat()
                tok1 = file_change_token(rp)
            except OSError:
                tok1 = ""
            stable = bool(tok1 and tok1 == tok0 and st1 is not None
                          and int(st1.st_size) == int(st0.st_size)
                          and int(st1.st_mtime_ns) == int(st0.st_mtime_ns))
            if not (md5 and stable):
                failed += 1
                with _WALL_IDENTITY_LOCK:
                    _WALL_IDENTITY_ATTEMPTED[key] = stamp
                continue
            if not old_md5:
                failed += 1
                with _WALL_IDENTITY_LOCK:
                    _WALL_IDENTITY_ATTEMPTED[key] = stamp
                continue
            if md5 != old_md5:
                changed += 1            # 内容已变: 保留旧归属/历史, 等完整扫描重新判定
                with _WALL_IDENTITY_LOCK:
                    _WALL_IDENTITY_ATTEMPTED[key] = stamp
                continue
            # 准备写入前最后一次复核: 路径边界 + 拒绝写句柄上的令牌仍与判级时一致。
            # 只读令牌不读内容, 不在锁内做全文件哈希。
            try:
                rp2 = fp.resolve()
                rp2.relative_to(root)
                chk = content_check(rp2, token=tok0)
                release_ok = chk.get("status") == "ok"
            except Exception:
                release_ok = False
            if not release_ok:
                skipped += 1            # 准备后再变/被占用: 丢弃旧结果, 后续任务可重试
                with _WALL_IDENTITY_LOCK:
                    _WALL_IDENTITY_ATTEMPTED[key] = stamp
                continue
            writes.append((
                str(root), st0.st_mtime, int(st0.st_size), md5, tok0, name,
                str(expected.get("dir") or ""), expected.get("mtime"),
                int(expected.get("size") or 0),
                str(expected.get("md5") or "").strip().lower(), old_tok))
            with _WALL_IDENTITY_LOCK:
                _WALL_IDENTITY_ATTEMPTED[key] = stamp
        if writes:
            # 提交阶段: 小批打开「拒绝写共享」句柄并保持到事务提交结束, 关闭
            # 「检查后、提交前」被原地改写的时序窗口。完整哈希仍在段外。
            try:
                cur_dir = candidates_dir()
                cfg_ok = cur_dir is not None and Path(cur_dir).resolve() == root
            except Exception:
                cfg_ok = False
            pending_writes = writes
            for start in range(0, len(pending_writes), 16):
                batch = pending_writes[start:start + 16]
                stable = []
                with ExitStack() as stack:
                    for w in batch:
                        name, tok = w[5], w[4]
                        ok = bool(cfg_ok)
                        if ok:
                            try:
                                rp = (root / name).resolve()
                                rp.relative_to(root)
                                guard = _content_guard(rp, token=tok)
                                info = stack.enter_context(guard)
                                ok = info.get("status") == "ok"
                            except Exception:
                                ok = False
                        if ok:
                            stable.append((w, guard))
                        else:
                            late += 1
                            with _WALL_IDENTITY_LOCK:
                                _WALL_IDENTITY_ATTEMPTED.pop(
                                    _wall_identity_key(root, name), None)
                    # 句柄已持有: 提交前用同一句柄再读一次令牌, 句柄保持到事务结束。
                    final = []
                    for w, guard in stable:
                        name, tok = w[5], w[4]
                        if guard.current_token() == tok:
                            final.append(w)
                        else:
                            late += 1
                            with _WALL_IDENTITY_LOCK:
                                _WALL_IDENTITY_ATTEMPTED.pop(
                                    _wall_identity_key(root, name), None)
                    if final:
                        try:
                            with open_db() as db:
                                ok_rows = db.update_wallpaper_file_identities(final)
                            upgraded += ok_rows
                            stale += len(final) - ok_rows   # 行已被其它事务更新/删除
                        except Exception:
                            # 整批事务失败 = 没有任何令牌落库: 撤销尝试记录,
                            # 让后续正常列表访问按既有合并逻辑重新排队 (无需重启)。
                            failed += len(final)
                            with _WALL_IDENTITY_LOCK:
                                for w in final:
                                    _WALL_IDENTITY_ATTEMPTED.pop(
                                        _wall_identity_key(root, w[5]), None)
                # ExitStack 在这里关闭本批句柄: 提交已结束, 不长时间占用
        owned = sum(1 for r in rows.values() if str(r.get("artwork_id") or ""))
        result = {"mode": "identity", "total": len(rows), "owned": owned,
                  "orphan": len(rows) - owned, "dupes": 0,
                  "checked": len(names), "upgraded": upgraded,
                  "changed": changed, "failed": failed, "skipped": skipped,
                  "stale": stale, "late": late,
                  "hashed": hashed_count, "hash_bytes": hash_bytes,
                  "seconds": round(time.time() - t0, 3)}
        with _WALL_FILES_LOCK:
            _WALL_FILES.update({"status": "done", "at": time.time(),
                                "mode": "", "current": "", "result": result})
    except Exception as e:
        # 任务级失败同样撤销本批尝试记录, 后续正常进入可重新核验。
        with _WALL_IDENTITY_LOCK:
            for name in names:
                _WALL_IDENTITY_ATTEMPTED.pop(_wall_identity_key(root, name), None)
        with _WALL_FILES_LOCK:
            # 保留 mode=identity: 前端据此不自动重载, 避免故障时与核验任务快速循环。
            _WALL_FILES.update({"status": "error", "mode": "identity",
                                "error": f"{type(e).__name__}: {e}",
                                "current": ""})


def start_identity_upgrade(wall_dir: Path, candidates: "list[dict]", *, upgrade_task) -> bool:
    """按「目录合并、切页不重复」启动旧索引身份升级; 返回是否已有/已启动任务。"""
    root = Path(wall_dir).resolve()
    todo = []
    with _WALL_IDENTITY_LOCK:
        for c in candidates:
            key = _wall_identity_key(root, str(c.get("name") or ""))
            stamp = (int(c.get("size") or 0), int(c.get("mtime_ns") or 0),
                     str(c.get("token") or ""))
            if _WALL_IDENTITY_ATTEMPTED.get(key) == stamp:
                continue
            todo.append(str(c.get("name") or ""))
    if not todo:
        return False
    with _WALL_FILES_LOCK:
        if _WALL_FILES.get("status") == "scanning":
            # 用户的全量归属扫描优先占用进度控件; 等它结束后下次进入再补身份。
            return str(_WALL_FILES.get("mode") or "") == "identity"
        _WALL_FILES.update({"status": "scanning", "stage": "verify", "mode": "identity",
                            "done": 0, "total": len(todo), "current": "",
                            "error": "", "result": None})
    try:
        _job = threading.Timer(2.5, upgrade_task, args=(root, todo))
        _job.daemon = True
        _job.start()
    except Exception as e:
        # 计时器/线程创建失败: 只回滚本次启动的状态, 不覆盖其它扫描, 允许重试。
        with _WALL_FILES_LOCK:
            if (_WALL_FILES.get("status") == "scanning"
                    and str(_WALL_FILES.get("mode") or "") == "identity"
                    and _WALL_FILES.get("total") == len(todo)
                    and not _WALL_FILES.get("done")):
                _WALL_FILES.update({
                    "status": "error", "mode": "identity",
                    "error": f"身份核验启动失败: {type(e).__name__}",
                    "current": ""})
        return False
    return True


def lib_backfill_running() -> bool:
    """后台补登记是否仍在排队/执行; 前端据此在完成后自动合并当前列表。"""
    with _WALL_LIB_BACKFILL_LOCK:
        return bool(_WALL_LIB_BACKFILL_RUNNING)
