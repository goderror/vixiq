"""图库整理、批量作者移动和标签分类共用的文件路径与回退工具（无状态）。"""
from __future__ import annotations

import hashlib
import os
from pathlib import Path

from utils.author_naming import (
    author_folder_name as _author_folder_name,
    is_unreadable_name as _is_unreadable_name,
    sanitize_dir as _sanitize_dir,
)

def expected_folder(db, meta, parent_prefix: str) -> "str | None":
    """算作品的期望作者文件夹 rel (与 parent_prefix 同级)。
    新结构  按作者聚合、作者内按来源分。
    - pixiv 作品 → 顶层夹「现用名_ID」(直接放顶层);
    - 外来源作品且作者已建档(数字 pixiv ID 或外来作者 local_xxx) → 顶层「作者名_ID」下的
      「站点@账号」子夹 (同一作者的 pixiv/twitter/bilibili 图都收进一个顶层, 不再散落);
      **单来源也一样建这层子夹** —— 否则夹名里看不出作品来自哪个站 ;
    - 外来源作品且**没有**作者 (未建档/未记录名字) → 平铺「站点@账号」(不臆造层级);
    - 账号为空 → 子夹/平铺用纯站点名 (如 bilibili);
    - 未知来源(other) / 无账号(未知作者) → 夹名加 `#...#` 包裹
      未知来源 → `#其他来源#`; 真实来源无账号 → `#站点#` (与普通「站点@账号」区分开);
      不用下划线前缀的原因: 部分作者名本身就以下划线开头/包含 (如 `_LM7_`), `_` 前缀区分度不够;
    - 定位不到作者返回 None (交人工确认)。"""
    if not meta:
        return None
    src = str(meta.get("source") or "").strip()
    if src and src != "pixiv":
        acc = str(meta.get("source_author") or "").strip()
        # 未知来源 (other/其他来源/未知来源) → 基底「其他来源」; 否则用站点名
        base = "其他来源" if src.lower() in ("other", "其他来源", "未知来源") \
            else _sanitize_dir(src)
        site_fname = _sanitize_dir(f"{base}@{acc}") if acc else f"#{_sanitize_dir(base)}#"
        aid = str(meta.get("author_id") or "")
        # 外来源作品: 作者是 pixiv 用户(数字 id, 6-9 位) → 聚合到其 pixiv 顶层下的「站点@账号」子夹
        if aid.isdigit():
            a = db.get_author(aid)
            if a and str(a.get("name") or "").strip():
                top = _author_folder_name(db, aid, str(a["name"]))
                return f"{parent_prefix}/{top}/{site_fname}" if parent_prefix \
                    else f"{top}/{site_fname}"
        # 外来作者 (local_xxx) 已记录可读名字 → 顶层按作者名命名, 内部按来源分子夹:
        # 「作者名_local_xxx/站点@账号」(单来源、多来源一视同仁 —— 保证来源始终可见)
        if aid.startswith("local_"):
            a = db.get_author(aid)
            nm = str(a.get("name") or "").strip() if a else ""
            if nm and not _is_unreadable_name(nm):
                top = _author_folder_name(db, aid, nm)
                # **单来源也保留「站点@账号」子夹**。
                # 原来单来源直接平铺「作者名_local_xxx」, 结果夹名里完全看不出作品来自哪个站
                # (实测: `bilibili@Colorful辉色` 被搬成 `Colorful辉色_local_629de578ab2d`,
                # 来源信息丢失, 用户"看文件夹名不知道是 bili 的作品")。
                # 现在统一「顶层作者 / 内部按来源分」, 与多来源、以及 pixiv 作者夹里放
                # 「twitter@账号」子夹的规则完全一致。
                return f"{parent_prefix}/{top}/{site_fname}" if parent_prefix \
                    else f"{top}/{site_fname}"
        # 未记录名字的外来作者 / 无作者 → 平铺「站点@账号」(无账号 → `#站点#`)
        return f"{parent_prefix}/{site_fname}" if parent_prefix else site_fname
    # pixiv 作品: 顶层夹「现用名_ID」
    aid = str(meta.get("author_id") or "")
    if not aid or not aid.isdigit():
        return None
    a = db.get_author(aid)
    if not a or not str(a.get("name") or "").strip():
        return None
    fname = _author_folder_name(db, aid, str(a["name"]))
    return f"{parent_prefix}/{fname}" if parent_prefix else fname


def path_key(raw) -> str:
    text = str(raw or "").strip()
    if not text:
        return ""
    try:
        text = str(Path(text).resolve())
    except OSError:
        pass
    return text.replace("\\", "/").lower()


def _is_reparse(path) -> bool:
    """软链接、目录联接或 Windows 其他重解析点。"""
    try:
        if path.is_symlink() or (hasattr(path, "is_junction") and path.is_junction()):
            return True
    except OSError:
        return False
    try:
        st = os.lstat(path)
        return bool(getattr(st, "st_file_attributes", 0) & 0x400)
    except OSError:
        return False


def reparse_between(root, path) -> bool:
    """root 到 path 的已有组件中是否有软链接/联接/重解析点。

    必须按**词法路径**逐级检查；Path.resolve() 会把联接替换成真实目标，
    从而漏掉联接本身。
    """
    root = Path(root).resolve()
    p = Path(path)
    if not p.is_absolute():
        p = root / p
    try:
        rel = p.relative_to(root)
    except ValueError:
        try:
            rel = Path(os.path.relpath(str(p), str(root)))
        except ValueError:
            return True
        if rel.parts and rel.parts[0] == "..":
            return True
    cur = root
    for part in rel.parts:
        if part in ("", "."):
            continue
        cur = cur / part
        if _is_reparse(cur):
            return True
        if not cur.exists():
            break
    try:
        rp = p.resolve()
    except OSError:
        return True
    return rp != root and root not in rp.parents


def resolve_file(img_root, raw):
    """图库内相对/绝对路径 → (绝对 Path, 相对路径)；越界、链接/联接一律拒绝。"""
    text = str(raw or "").strip()
    if not text:
        return None
    p = Path(text)
    if not p.is_absolute():
        p = Path(img_root) / text
    try:
        if p.is_symlink() or (hasattr(p, "is_junction") and p.is_junction()):
            return None
        rp = p.resolve()
    except OSError:
        return None
    root = Path(img_root).resolve()
    if rp == root or root not in rp.parents:
        return None
    if reparse_between(root, p):
        return None
    return rp, str(rp.relative_to(root)).replace("\\", "/")


def file_md5(path) -> str:
    h = hashlib.md5()
    try:
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(1024 * 1024), b""):
                h.update(chunk)
        return h.hexdigest()
    except OSError:
        return ""


def current_wallpaper_key(wallpaper_file) -> str:
    """真实当前桌面壁纸的路径 key；历史使用记录不在此列。"""
    try:
        cur = wallpaper_file()
        return path_key(cur) if cur else ""
    except Exception:
        return ""


def revert_files(img_root, done: list) -> dict:
    root = Path(img_root)
    failed = []
    for f, _src, dst in reversed(done):
        try:
            src = root / f["from"]
            if dst.exists() and not src.exists():
                src.parent.mkdir(parents=True, exist_ok=True)
                dst.rename(src)
            elif dst.exists() and src.exists():
                failed.append(f"{f['from']}: 回退时源与目标同时存在")
        except Exception as e:
            failed.append(f"{f['from']}: {str(e).splitlines()[0]}")
    return {"ok": not failed, "failed": failed}


def _is_author_folder(db, seg: str) -> bool:
    """seg 是不是「作者夹」`名字_作者ID`（该 ID 在 authors 表里存在，避免把普通目录误判）。
    作者 ID 可能是 `local_xxx`（本身就含下划线），所以从右往左试每一处 `_` 的右半段，
    而不是只看最后一个 `_`。"""
    if not seg:
        return False
    idx = len(seg)
    while True:
        idx = seg.rfind("_", 0, idx)
        if idx <= 0:
            return False
        if db.get_author(seg[idx + 1:]):
            return True


def _tidy_parent_prefix(db, parent: str) -> str:
    """取「期望作者文件夹」的同级前缀（与 `expected_folder` 配套）。

    parent 的最后一段若本身就是某位作者的作者夹 —— **不论它是作品自己的作者、还是别人的**
    —— 就把它剥掉，让期望夹与它同级；然后由 `expected_folder` 把作品**自己的**作者夹
    重新拼回来。不剥会算出两种自我套娃（真实图库都实测撞到过）:
      · 单来源 local_ 作者的文件已在 `作者夹/站点@账号` → `X图/作者夹/作者夹`；
      · 作品被放错到**别人**的夹里（merged 作品属于「ying yi」却躺在「qing0ying0」夹里）
        → `X图/qing0ying0夹/ying yi夹`（跨作者套娃）。
    单来源 → 平铺回作者夹本身（不建站点子夹）。"""
    if not parent:
        return parent
    seg = parent.split("/")[-1]
    if _is_author_folder(db, seg):
        return parent[:-(len(seg) + 1)] if "/" in parent else ""
    return parent
