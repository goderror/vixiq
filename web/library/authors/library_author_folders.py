"""同步作者目录名和库内路径，复用整理计划归集指定作品。"""

from __future__ import annotations

from pathlib import Path

from utils import paths
from utils.author_naming import author_folder_name as _author_folder_name


def sync_author_folder(
    db, aid: str, new_name: str, old_id: "str | None" = None, *, config,
) -> int:
    """把磁盘作者文件夹与 DB 现用名对齐 (pixiv 作者: 「现用名（≤2精选别名）_ID」)。
    改名 (自检/网页编辑) 后调用, 并同步 pages.local_path, 保证网页路径显示与磁盘一致。
    返回 1=已改名 / 0=无需或失败 (文件夹缺失/已存在目标名/非数字ID 均安全跳过)。
    old_id: 身份刚换过时用 (本地作者 local_xxx 绑定成 pixiv ID → 磁盘夹名还带着旧 ID)。"""
    if not (str(aid).isdigit() and new_name and new_name.strip()):
        return 0
    probe = str(old_id or aid)          # 旧文件夹名里带的那个 ID (默认就是自己)
    new_dir = _author_folder_name(db, aid, new_name)
    img_root = Path(paths.user_data(config["paths"]["img_subdir"]))
    rows = db.conn.execute(
        "SELECT DISTINCT local_path FROM pages WHERE local_path LIKE ?",
        (f"%_{probe}/%",)).fetchall()
    done = set()
    for (lp,) in rows:
        if not lp:
            continue
        segs = [s for s in str(lp).split("/") if s]
        idx = next((i for i, s in enumerate(segs) if s.endswith(f"_{probe}")), None)
        if idx is None:
            continue
        old_rel = "/".join(segs[:idx + 1])
        if old_rel in done:
            continue
        done.add(old_rel)
        old_path = img_root / old_rel
        new_path = old_path.parent / new_dir  # 保持与旧文件夹同级 (如 X图/ 下), 不放回 img_root
        if not old_path.exists() or old_path == new_path or new_path.exists():
            continue
        old_path.rename(new_path)
        new_rel = "/".join(segs[:idx] + [new_dir])  # 完整相对前缀 (含父级 X图/), 不能只换基名
        db.rewrite_page_path_prefix(old_rel, new_rel)
        return 1
    return 0


def gather_works_into_author_folder(
    db,
    artwork_ids: "list[str]",
    *,
    config,
    build_plans,
    apply_plans,
) -> dict:
    """把指定作品的在库路径按「一键整理」规则归位 (复用 build_plans/apply_plans)。
    只用 build_plans 筛出与指定作品在库路径匹配的自动 move 计划, 按计划 ID 交给 apply_plans 执行;
    目录改名归 sync_author_folder。返回 {"moved", "failed" (含执行失败与过期项), "dests"}。"""
    ids = [str(x) for x in (artwork_ids or []) if str(x).strip()]
    if not ids:
        return {"moved": 0, "failed": [], "dests": []}
    img_root = Path(paths.user_data(config["paths"]["img_subdir"]))
    ph = ",".join("?" * len(ids))
    rels = {str(r[0]).replace("\\", "/") for r in db.conn.execute(
        f"SELECT DISTINCT local_path FROM pages WHERE artwork_id IN ({ph}) "
        f"  AND trashed_at IS NULL AND local_path IS NOT NULL AND local_path != ''",
        ids).fetchall()}
    if not rels:
        return {"moved": 0, "failed": [], "dests": []}
    plans = build_plans(db, img_root)
    want = [p["id"] for p in plans
            if p["type"] == "move" and p["auto"] and (set(p["files"]) & rels)]
    if not want:
        return {"moved": 0, "failed": [], "dests": []}
    rep = apply_plans(db, img_root, want)
    _want = set(want)
    dests = sorted({p["to"] for p in plans if p["id"] in _want})
    # 对调用方来说「目标已存在/源已变化」同样是没归拢成功 → 一并当失败如实报告
    failed = list(rep.get("failed") or []) + list(rep.get("stale") or [])
    return {"moved": int(rep.get("moved") or 0),
            "failed": failed,
            "dests": dests}
