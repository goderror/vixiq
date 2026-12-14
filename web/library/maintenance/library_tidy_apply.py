"""重新核对图库整理计划，执行文件操作并同步数据库路径。"""
from __future__ import annotations

import os
from pathlib import Path

from web.library.maintenance.library_tidy_plans import build_plans as _default_build_plans


def apply_plans(
    db,
    img_root: Path,
    plan_ids: "list[int] | None" = None,
    expected: "list[dict] | None" = None,
    progress_cb=None,
    *,
    build_plans=_default_build_plans,
) -> dict:
    """执行整理计划: 先文件夹改名, 再逐文件移动, 再文件名规范化, 最后清空夹;
    同步 pages.local_path。只执行 auto 计划 (categorize/待确认 永不自动执行)。

    expected: 前端预览时的计划快照 [{id,key,type,from,to,files,sources}]。
    传入时按稳定 key 匹配 (列表序号变化不影响), 并核对 files 与源文件 size/mtime_ns;
    计划已消失或内容/文件状态变化 → 记入 stale, 不执行该项, 提示用户重新预览。
    旧快照无 key/sources 时退回按 id/files 匹配 (兼容)。
    返回 {renamed, moved, filenamed, rmdirs, rmdir_kept, failed, stale, db_failed}。
    db_failed: 磁盘已移动/改名但写库失败 [{old,new,stage,error}], 供定向补写索引。"""
    plans = build_plans(db, img_root)
    stale = []
    if expected:
        by_key = {p.get("key"): p for p in plans}
        by_id = {int(p["id"]): p for p in plans}

        def _sources_same(exp: list, cur: list) -> bool:
            """源文件状态是否一致。旧快照没有 sources → 不拦 (兼容)。"""
            if not exp:
                return True
            if len(exp) != len(cur or []):
                return False
            _e = sorted(exp, key=lambda x: str(x.get("path") or ""))
            _c = sorted(cur or [], key=lambda x: str(x.get("path") or ""))
            return all(
                str(a.get("path")) == str(b.get("path"))
                and str(a.get("size")) == str(b.get("size"))
                and str(a.get("mtime_ns")) == str(b.get("mtime_ns"))
                for a, b in zip(_e, _c))

        matched = []
        for e in expected:
            if e.get("id") is None and not e.get("key"):
                continue
            p = (by_key.get(e.get("key")) if e.get("key")
                 else by_id.get(int(e["id"])))
            if not p:
                stale.append(f"{e.get('from') or '（根目录）'} → {e.get('to') or ''}: "
                             "预览中的计划已不存在")
                continue
            if (str(p["type"]) != str(e.get("type"))
                    or str(p["from"]) != str(e.get("from"))
                    or str(p["to"]) != str(e.get("to"))
                    or set(p["files"]) != set(e.get("files") or [])):
                stale.append(f"{e.get('from') or '（根目录）'} → {e.get('to') or ''}: "
                             "预览后状态已变化")
                continue
            if not _sources_same(e.get("sources") or [], p.get("sources") or []):
                stale.append(f"{e.get('from') or '（根目录）'} → {e.get('to') or ''}: "
                             "源文件在预览后已被替换或修改")
                continue
            matched.append(p)
        # expected 本身就是用户确认的范围; 不再按本次重新生成后的 id 过滤 (id 会因新计划后移)
        plans = matched
    elif plan_ids is not None:
        want = {int(x) for x in plan_ids}
        plans = [p for p in plans if p["id"] in want]
    # 安全: 只执行 auto 计划 (改/移有据可依); categorize(待确认) 只展示, 永不自动执行
    plans = [p for p in plans if p["auto"]]
    img_root = Path(img_root).resolve()
    exec_plans = [p for p in plans if p["type"] != "rmdir"]
    rmdir_plans = [p for p in plans if p["type"] == "rmdir"]
    exec_total = len(exec_plans)
    _exec_done = [0]

    def _emit(stage: str, done: int, total: int, rmdir: bool = False) -> None:
        """执行进度: 分母是本次确认且匹配到的计划数; 空目录阶段单独计数。"""
        if progress_cb is None:
            return
        try:
            progress_cb({"stage": stage, "done": done, "total": total,
                         "rmdir": bool(rmdir)})
        except Exception:
            pass

    def _tick() -> None:
        _exec_done[0] += 1
        _emit("执行整理", _exec_done[0], exec_total)

    _emit("执行整理", 0, exec_total)
    renamed = moved = filenamed = 0
    failed = []
    db_failed = []

    def _db_fail(old: str, new: str, stage: str, err: str = "") -> None:
        db_failed.append({"old": old, "new": new, "stage": stage,
                          "error": str(err).splitlines()[0] if err else ""})

    # ① 文件夹改名 (先做, 让后续移动路径不再变) + 记录改名映射 (move 源被改名后按映射重定位)
    rename_map = {}
    for p in plans:
        if p["type"] != "rename":
            continue
        try:
            src = img_root / p["from"]
            dst = img_root / p["to"]
            if not src.is_dir():
                stale.append(f"{p['from']} → {p['to']}: 源文件夹已不存在")
                continue
            if dst.exists():
                # NTFS 大小写不敏感: dst 与 src 仅大小写不同 = 同一个夹, 允许改名 (规范化大小写,
                # 如 GGAC@毒瘤 → ggac@毒瘤); 否则是真冲突, 跳过
                if os.path.normcase(str(dst)) != os.path.normcase(str(src)):
                    stale.append(f"{p['from']} → {p['to']}: 目标已存在，跳过")
                    continue
            try:
                dst.parent.mkdir(parents=True, exist_ok=True)
                src.rename(dst)
                renamed += 1
                rename_map[p["from"]] = p["to"]
            except Exception as e:
                failed.append(f"{p['from']} → {p['to']}: {str(e).splitlines()[0]}")
                continue
            # 磁盘已改名; 写库单独兜底, 失败记录旧路径/新路径/阶段, 便于定向补写
            try:
                db.rewrite_page_path_prefix(p["from"], p["to"])
            except Exception as e:
                _db_fail(p["from"], p["to"], "rewrite_page_path_prefix", str(e))
            try:
                db.refresh_ext_titles()  # 文件夹整体改名 → 外来作品标题里的路径同步刷新
            except Exception as e:
                _db_fail(p["from"], p["to"], "refresh_ext_titles", str(e))
        finally:
            _tick()
    # ② 逐文件移动
    for p in plans:
        if p["type"] != "move":
            continue
        for rel in p["files"]:
            src = img_root / rel
            if not src.is_file():
                # 文件所在文件夹已被整体改名 (如 twi@X → twitter@X) → 按改名映射重定位源
                alt = rel
                for _old, _new in rename_map.items():
                    if rel.startswith(_old + "/"):
                        alt = _new + rel[len(_old):]
                        break
                if alt != rel:
                    rel = alt
                    src = img_root / alt
            if not src.is_file():
                stale.append(f"{rel}: 源文件已不存在")
                continue
            dst = img_root / p["to"] / src.name
            if dst.exists():
                stale.append(f"{rel} → {p['to']}/{src.name}: 目标已存在，跳过")
                continue
            try:
                (img_root / p["to"]).mkdir(parents=True, exist_ok=True)
                src.rename(dst)
                moved += 1
            except Exception as e:
                failed.append(f"{rel}: {str(e).splitlines()[0]}")
                continue
            new_rel = f"{p['to']}/{src.name}"
            if rel != new_rel:
                try:
                    if not db.relink_page_path(rel, new_rel):
                        _db_fail(rel, new_rel, "relink_page_path",
                                 "数据库里没有匹配的旧路径")
                except Exception as e:
                    _db_fail(rel, new_rel, "relink_page_path", str(e))
        _tick()
    # ③ 文件名规范化 (已在正确文件夹内 → 原地改名 + 同步 DB 路径; 目标已存在则跳过, 绝不覆盖)
    for p in plans:
        if p["type"] != "filrename":
            continue
        for rel in p["files"]:
            src = img_root / rel
            if not src.is_file():
                stale.append(f"{rel}: 源文件已不存在")
                continue
            dst = img_root / p["to"]
            if dst.exists():
                stale.append(f"{rel} → {p['to']}: 目标已存在，跳过")
                continue
            try:
                dst.parent.mkdir(parents=True, exist_ok=True)
                src.rename(dst)
                filenamed += 1
            except Exception as e:
                failed.append(f"{rel}: {str(e).splitlines()[0]}")
                continue
            try:
                if not db.relink_page_path(rel, p["to"]):   # 内含 ext_ 标题刷新
                    _db_fail(rel, p["to"], "relink_page_path",
                             "数据库里没有匹配的旧路径")
            except Exception as e:
                _db_fail(rel, p["to"], "relink_page_path", str(e))
        _tick()
    # ④ 清理空夹: 由深到浅逐级 os.rmdir (绝不 rmtree); 有任意文件就保留
    rmdirs = 0
    rmdir_kept = 0
    rmdir_total = len(rmdir_plans)
    rmdir_done = 0
    if rmdir_total:
        _emit("清理空目录", 0, rmdir_total, rmdir=True)
    for _p in sorted(rmdir_plans, key=lambda x: -x["from"].count("/")):
        try:
            _d = img_root / _p["from"]
            if not _d.is_dir():
                continue
            _dirs = [_d] + [x for x in _d.rglob("*") if x.is_dir()]
            _dirs.sort(key=lambda x: len(x.parts), reverse=True)
            for _sub in _dirs:
                try:
                    os.rmdir(str(_sub))
                except OSError:
                    continue    # 非真空/被占用/已不存在 → 保留, 绝不强删
            if not _d.exists():
                rmdirs += 1
            else:
                rmdir_kept += 1
                stale.append(f"{_p['from']}: 目录已不再为空（或无法删除），已保留")
        finally:
            rmdir_done += 1
            _emit("清理空目录", rmdir_done, rmdir_total, rmdir=True)
    # ⑤ (已移除) 旧「作者更正」执行段: 曾用文件夹名解析出的作者**无条件覆盖** DB。
    # 数据只能「用户 → 数据库 → 磁盘」单向流动, 检测到磁盘与 DB 不一致时
    # 由 ①a 生成「待确认」项交给用户判断, 绝不自动改写数据库。
    return {"renamed": renamed, "moved": moved, "filenamed": filenamed,
            "rmdirs": rmdirs, "rmdir_kept": rmdir_kept,
            "failed": failed, "stale": stale, "db_failed": db_failed}
