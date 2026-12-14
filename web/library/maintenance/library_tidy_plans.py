"""生成图库整理预览，供用户确认和执行前重新核对。"""
from __future__ import annotations

import os
import re
from pathlib import Path

from db.store import parse_foreign_account, pixiv_natural_key
from utils.author_naming import (
    author_folder_name as _author_folder_name,
    collect_author_dir_parents as _collect_author_dir_parents,
    collect_section_dirs as _collect_section_dirs,
    pick_default_section as _pick_default_section,
    pick_section_parent as _pick_section_parent,
    sanitize_dir as _sanitize_dir,
)

from web.library import tags
from web.library.maintenance.library_moves import _tidy_parent_prefix, expected_folder as _tidy_expected_folder


# 「无信息文件名」: 纯数字顺序号 (00000001) / 纯哈希串 (贴吧 32 位、Ehentai -7a93b54c836a829)。
# 一键整理只规范这一类 —— 名字本身可读的 (含中日文/英文单词/人名) 一律保留, 不把好名改差。
_MEANINGLESS_SEQ_RE = re.compile(r'^\d{6,}$')
# 允许以 - 开头 (Ehentai 的 -7a93b54c836a829 就是这种), 后面是 11+ 位十六进制/-/_
_MEANINGLESS_HEX_RE = re.compile(r'^[0-9a-fA-F\-][0-9a-fA-F\-_]{11,}$')


# 含中日韩文字 = 人读信息, 一律不当「无信息」
_CJK_RE = re.compile(r'[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]')


def _is_meaningless_filename(stem: str) -> bool:
    """文件名主体是否「无信息」(纯顺序号 / 纯哈希串 / 单双字符碎片): 只有这类才值得规范化。

    中文/日文/韩文名字哪怕只有两个字(如「视奸」「雨」)也是人读信息, 绝不能当垃圾改名。
    """
    s = (stem or "").strip()
    if not s:
        return True
    if _CJK_RE.search(s):
        return False
    if _MEANINGLESS_SEQ_RE.match(s) or s.isdigit():
        return True
    if _MEANINGLESS_HEX_RE.match(s) and re.fullmatch(r'[0-9a-fA-F\-_]+', s):
        return True
    if len(s) <= 2:
        return True
    return False


# ── waifu2x 放大版: 文件名里的放大标记是「这是放大版」的唯一线索, 绝不能当乱码抹掉 ──
#  作为文件名规范化的**特殊格式**处理: 保留标记, 只把写法拉齐成
# `_waifu2x[_noiseN][_scaleNx]` —— 固定顺序、去掉多余/尾随下划线、畸形参数归一
# (`scale2x1`→`scale2x`、danbooru 的缩写 `w2x2x`→`waifu2x_scale2x`)。
# 只认「标记 + 已知参数」结尾, 后面还有别的词(如 `_waifu2x_final`)一律不动, 避免误吞信息。
_WAIFU_TAIL_RE = re.compile(
    r'[_\-]*(?:w2x|waifu2?x)'
    r'(?:[_\-]*(?:noise\d+|scale\d+x?\d*|\d+x?))*'
    r'[_\-]*$', re.IGNORECASE)


def _normalize_waifu_tail(tail: str) -> str:
    """把放大标记统一成 `_waifu2x[_noiseN][_scaleNx]`。"""
    t = (tail or "").lower().strip("_-")
    m_noise = re.search(r'noise[_\-]?(\d+)', t)
    noise = m_noise.group(1) if m_noise else None
    rest = t
    if m_noise:
        rest = (t[:m_noise.start()] + t[m_noise.end():]).strip("_-")
    m_scale = re.search(r'scale[_\-]?(\d+)', rest)
    if m_scale:
        scale = m_scale.group(1)
    elif rest.startswith("w2x"):
        # `w2x2x` 这类缩写: 标记后直接跟倍率数字 (只在缩写形式下找, 否则会把
        # `waifu2x` 里的 2 误当成倍率)
        m_bare = re.search(r'(\d+)', rest[len("w2x"):])
        scale = m_bare.group(1) if m_bare else None
    else:
        scale = None
    out = "waifu2x"
    if noise:
        out += f"_noise{noise}"
    if scale:
        out += f"_scale{scale}x"
    return "_" + out


# ==================================================================
# 一键整理: 全库规范化 (预览后执行)。职责 = 磁盘摆放规范 (移动/改名/归类),
# 与「同步」(账实一致) 正交: 同步管 DB 记录与磁盘一致, 整理管磁盘摆放规范。
#   计划类型:
#     rename    作者文件夹名不规范 (旧名/污染/未标站点) → 规范名
#     move      作品页放在错误/未归类文件夹 → 归位到期望作者文件夹
#     filrename 文件名是无信息乱码 → 规范化
#     rmdir     空夹 (整棵子树除系统杂物外没有任何文件) → 删除
#     categorize 根目录散件/未知作者文件夹/作者归属存疑 → 需人工确认 (auto=False)
# ==================================================================
_TIDY_IMG_EXT = {".jpg", ".jpeg", ".png", ".webp", ".gif"}


def _tidy_dir_is_disposable(d: Path) -> bool:
    """整棵子树里**没有任何文件** → 这个夹可以逐级 rmdir 收尾。

    只认真正为空: .psd / .txt / 隐藏文件 / Thumbs.db 等**任意文件**都算占位, 一律保留。
    执行阶段用 ``os.rmdir`` 由深到浅删除, 绝不 ``rmtree`` 递归强删。"""
    for f in d.rglob("*"):
        if f.is_file():
            return False
    return True


def build_plans(db, img_root: Path) -> list:
    """扫描图库生成规范化计划 (纯计算, 不移动任何文件)。
    返回 [{id, type, from, to, reason, files: [相对路径], auto}]。"""
    img_root = Path(img_root).resolve()
    plans = []
    _seq = [0]
    frozen = set()   # 作者归属有争议的文件夹: 冻结, 只出「待确认」, 等用户定完再动

    # 作者夹分类索引 (2026-11-18): 用户会把作者夹手工分到 X图 / 涩图 等子目录。
    # 同一作者已有分类夹时, 根目录里的同名作者夹必须跟着搬过去, 否则同一个人
    # 会在根目录和分类下各留一个夹 (实测就是这么分裂的)。
    _author_ids = {str(r[0]) for r in db.conn.execute("SELECT author_id FROM authors")}
    _author_parents = _collect_author_dir_parents(img_root, _author_ids)
    _section_dirs = _collect_section_dirs(img_root, _author_ids)
    _sections = {str(s["section_id"]): s for s in db.list_sections()}
    # 标签类别绑定目录只能走专用「预览应用目录」+ 勾选确认；普通整理不得把它们当成
    # 自动目标。把它们从作者夹/旧分类推断中排除，避免保存绑定或改排序后普通整理偷跑。
    try:
        _tag_bound_dirs = {
            str(c.get("dir_name") or "").replace("\\", "/").strip("/")
            for c in db.list_tag_categories() if c.get("dir_name")}
    except Exception:
        _tag_bound_dirs = set()
    _tag_bound_dirs |= tags.partition_dirs()

    def _is_tag_bound_dir(rel) -> bool:
        rel = str(rel or "").replace("\\", "/").strip("/")
        return any(rel == d or rel.startswith(d + "/")
                   for d in _tag_bound_dirs if d)

    def _section_prefix(meta, fallback: str = "") -> str:
        """作品已有分类 → 用分类目录；否则跟随作者已有分类夹；再否则按规则/默认分类。"""
        aid = str((meta or {}).get("author_id") or "")
        sid = str((meta or {}).get("section_id") or "")
        if sid:
            sec = _sections.get(sid)
            if (sec and sec.get("dir_name")
                    and not _is_tag_bound_dir(sec["dir_name"])):
                return str(sec["dir_name"])
        r18 = (meta or {}).get("is_r18")
        picked = _pick_section_parent(_author_parents.get(aid, ()), r18) if aid else None
        if picked and not _is_tag_bound_dir(picked):
            return picked
        default = ""
        try:
            _d = db.section_dir_for_r18(r18)
            # 分类目录已存在才按默认分类搬；临时/空图库没有 X图/涩图 时保持根目录旧行为
            if _d and not _is_tag_bound_dir(_d) and (img_root / _d).is_dir():
                default = _d
        except Exception:
            default = ""
        default = default or _pick_default_section(_section_dirs, r18)
        if _is_tag_bound_dir(default):
            default = ""
        return default or fallback

    def _add(ptype, frm, to, reason, files, auto, **extra):
        # 同 (type, from, to) 合并 files (一夹多作品/多文件)
        for pl in plans:
            if (pl["type"], pl["from"], pl["to"]) == (ptype, frm, to):
                for f in files:
                    if f not in pl["files"]:
                        pl["files"].append(f)
                pl["auto"] = pl["auto"] and auto
                return
        _seq[0] += 1
        item = {"id": _seq[0], "type": ptype, "from": frm, "to": to,
                "reason": reason, "files": list(files), "auto": auto}
        item.update(extra)   # 供前端做逐项处理用的附加信息 (如作者争议的两边证据)
        plans.append(item)

    # ---- ① DB 页驱动: 按 (所在文件夹) 检查归属 ----
    from collections import defaultdict
    rows = db.conn.execute(
        "SELECT artwork_id, local_path FROM pages "
        "WHERE local_path IS NOT NULL AND local_path != '' "
        "  AND trashed_at IS NULL").fetchall()
    fgrp = defaultdict(lambda: defaultdict(list))  # {folder: {artwork: [rel]}}
    covered_files = set()
    for r in rows:
        rel = str(r["local_path"]).replace("\\", "/").strip("/")
        if not rel:
            continue
        folder = "/".join(rel.split("/")[:-1])
        fgrp[folder][str(r["artwork_id"])].append(rel)
        covered_files.add(rel)
    covered_folders = set(fgrp.keys())

    for folder, arts in fgrp.items():
        segs = [s for s in folder.split("/") if s]
        parent = "/".join(segs[:-1])
        base = segs[-1] if segs else ""
        # ①a 作者归属争议 → 「待确认」(单向闭环 用户→数据库→磁盘)。
        # 文件夹名里解析出的作者与 DB 记录不一致时**绝不自动改写数据库** —— 那是让数据库听
        # 磁盘的, 方向反了。只把两边证据摆出来交给用户判断; 用户定完作者(写入 DB)后, 下一次
        # 整理才由 DB 驱动去改磁盘。争议未决期间**整夹冻结**(不产生改名/归位/命名规范计划),
        # 否则先按 DB 改了磁盘、又反过来"印证"DB, 证据就没了。
        # 注意: 剥的是「结尾最后一个 _6-9位数字」, kase_22_43460823 → 名 kase_22 / pid 43460823,
        # 作者名里的 _22(2位) 绝不会被当成 pid。
        fm = re.search(r'_(\d{6,9})$', base) if base else None
        if fm:
            f_aid = fm.group(1)
            f_name = _sanitize_dir(base[:fm.start()])
            disputed = set()
            for art_id in sorted(arts):
                meta = db.get_artwork_metadata(art_id)
                if not meta:
                    continue
                m_aid = str(meta.get("author_id") or "")
                if m_aid == f_aid:
                    continue
                oa = db.get_author(m_aid) if m_aid else None
                db_nm = str(oa.get("name") or "").strip() if oa else ""
                # to 带上作品 ID: 一夹多件争议时各自成行 (不合并), 前端才好逐条处理
                _add("categorize", folder, f"(待确认) 作品 {art_id}",
                     f"作者归属存疑: 文件夹名显示「{f_name}」({f_aid}), "
                     f"数据库记录「{db_nm or '无'}」({m_aid or '无'}) —— "
                     f"请确认以哪边为准, 定好后再整理一次",
                     list(arts[art_id]), False,
                     artwork_id=art_id, claim_aid=f_aid, claim_name=f_name,
                     db_aid=m_aid, db_name=db_nm)
                disputed.add(art_id)
            if disputed:
                frozen.add(folder)
                continue
        active = dict(arts)
        if not active:
            continue
        # 单作者旧名/裸ID夹, 或单账号别名夹 (bili@→bilibili@、twi@→twitter@、GGAC@→ggac@)
        # → 整体改名 (规范名)。别名夹即使含同账号多来源 (如 twi@X 里混了 danbooru 文件)
        # 也整体改名, 跨来源文件随后由 move 计划按改名映射重定位搬出。
        author_ids = set()
        acct_set = set()
        for art_id in active:
            meta = db.get_artwork_metadata(art_id)
            if meta:
                aid = str(meta.get("author_id") or "")
                if aid:
                    author_ids.add(aid)
                if str(meta.get("source_author") or "").strip():
                    acct_set.add(str(meta["source_author"]).strip())
        meta0 = db.get_artwork_metadata(next(iter(active)))
        exp = None
        renameable = False
        if len(author_ids) == 1:
            aid0 = str(meta0.get("author_id") or "")
            # 根目录作者夹: 该作者在其他分类下已有夹 → 期望夹跨到分类下,
            # 这样下面的「同级改名」条件不成立, 改由逐作品归位搬过去。
            _e = _tidy_expected_folder(db, meta0, parent or _section_prefix(meta0, parent))
            # 只允许同级改名 (exp 的父级 == 当前夹父级)。pixiv 顶层夹里混外来源作品时
            # exp 是「夹/子夹」, 绝不能把顶层夹整体改名成子夹, 交给逐作品归位处理。
            if (_e and _e != folder
                    and "/".join(_e.split("/")[:-1]) == parent
                    and (base == aid0 or base.endswith(f"_{aid0}"))):
                exp, renameable = _e, True
        if not renameable and len(acct_set) == 1:
            _fa = parse_foreign_account(base)
            if _fa and next(iter(acct_set)) == _fa[1]:
                _exp_f = f"{_sanitize_dir(_fa[0])}@{_sanitize_dir(_fa[1])}"
                _e = f"{parent}/{_exp_f}" if parent else _exp_f
                if _e != folder:
                    exp, renameable = _e, True
        if renameable and exp:
            files = [f for fs in active.values() for f in fs]
            _add("rename", folder, exp,
                 f"作者文件夹名不规范: {base} → {exp.split('/')[-1]}",
                 files, True)
            continue
        # 逐作品归位 (已更正作者的作品跳过: 文件夹即正确)
        for art_id, files in active.items():
            meta = db.get_artwork_metadata(art_id)
            exp = None
            if meta:
                # 期望夹 prefix: parent 自己若是作者夹 (不论是本作品的作者、还是别人),
                # 先剥掉再拼本作品的作者夹 —— 否则会算出 `作者夹/作者夹` 的自我套娃
                _base = _tidy_parent_prefix(db, parent)
                # 根目录(或从根目录作者夹剥出来)的作者夹: 跟随该作者已有的分类夹
                if not _base:
                    _base = _section_prefix(meta, _base)
                exp = _tidy_expected_folder(db, meta, _base)
            if exp and exp != folder:
                _add("move", folder, exp,
                     f"作品 {art_id} 未放在作者文件夹 {exp.split('/')[-1]} 中, 归位",
                     files, True)
            elif not exp and folder == "":
                _add("categorize", "", "(待确认)",
                     f"根目录散件 (作品 {art_id}): 无作者信息, 无法自动归类, 需人工确认",
                     files, False)

    # ---- ② 磁盘驱动: DB 未登记页的文件夹/散件 ----
    rename_folders = {p["from"] for p in plans if p["type"] == "rename"}
    # ②a 未知文件夹: 形如 作者_数字 且 DB 有该作者 → 规范改名 (文件夹内无登记页)
    for d in sorted(img_root.rglob("*")):
        if not d.is_dir():
            continue
        rel = str(d.relative_to(img_root)).replace("\\", "/")
        if rel in covered_folders or rel in rename_folders:
            continue
        segs = [s for s in rel.split("/") if s]
        base = segs[-1]
        m = re.search(r'_(\d{6,9})$', base)
        if not m:
            continue
        aid = m.group(1)
        a = db.get_author(aid)
        if not a or not str(a.get("name") or "").strip():
            continue
        parent = "/".join(segs[:-1])
        fname = _author_folder_name(db, aid, str(a["name"]))
        if base != fname:
            _add("rename", rel, f"{parent}/{fname}" if parent else fname,
                 f"作者文件夹名不规范 (库内无登记页, 仅改名): {base} → {fname}",
                 [], True)
    # ②b 散落文件: 没被 ① 覆盖、且不在待改名文件夹里的
    unknown = defaultdict(list)  # {folder: [rel]}
    for p in sorted(img_root.rglob("*")):
        if not p.is_file() or p.suffix.lower() not in _TIDY_IMG_EXT:
            continue
        rel = str(p.relative_to(img_root)).replace("\\", "/")
        if rel in covered_files:
            continue
        segs = [s for s in rel.split("/") if s]
        folder = "/".join(segs[:-1])
        base = segs[-1]
        if folder in rename_folders or folder in frozen:
            continue  # 随文件夹改名一起, 或作者争议冻结中, 不单独计划
        nat = pixiv_natural_key(base)
        if nat:
            meta = db.get_artwork_metadata(nat[0])
            # 期望夹 = 「文件所在文件夹的父级」+ 作者夹名; 已在作者夹内(exp==folder)则不动
            parent_prefix = "/".join(segs[:-2])
            # 根目录散件: 跟随该作者已有的分类夹, 别在根目录另建一个
            if not parent_prefix:
                parent_prefix = _section_prefix(meta, parent_prefix) if meta else parent_prefix
            exp = _tidy_expected_folder(db, meta, parent_prefix) if meta else None
            if exp:
                if exp != folder:
                    _add("move", folder, exp,
                         f"文件 {base} 属于作品 {nat[0]}, 归位到作者文件夹",
                         [rel], True)
                continue  # pixiv 散件处理完 (含已在正确夹), 不再进 unknown
        fa = parse_foreign_account(base)
        if fa:
            fname = _sanitize_dir(f"{fa[0]}@{fa[1]}")
            parent_prefix = "/".join(segs[:-2])
            exp = f"{parent_prefix}/{fname}" if parent_prefix else fname
            if exp != folder:
                _add("move", folder, exp,
                     f"外来源文件 {base} 归类到 {fname}",
                     [rel], True)
            continue
        unknown[folder].append(rel)
    for folder, files in unknown.items():
        if folder == "":
            _add("categorize", "", "(待确认)",
                 "根目录散件: 无法自动定位归属, 需人工确认", files, False)
        else:
            _add("categorize", folder, "(待确认)",
                 f"文件夹 {folder} 无匹配作者/作品记录, 需人工确认", files, False)

    # ---- ③ 文件名规范化: 「乱码名」→ 统一可读名 ----
    # 原则: 图片名归用户/来源, 系统只在名字**毫无信息**时才动手,
    # 且必须出现在预览表里 (旧名 → 新名 + 理由), 看过再执行, 绝不静悄悄改。
    #   · pixiv 作品 → `{pid}_p{页码}.ext`（与下载命名一致, 也是对账的第一身份）
    #   · 非 pixiv 且原名是无信息串 → `{站点@账号}_{序号:03d}.ext`（不写作者名/不写假页码）
    #   · 名字本身可读（含中日文/英文单词/人名）→ 一律保留, 不把好名字改成差名字
    # 只处理已在正确文件夹内的登记页: 要搬的交给 move、要改夹名的随夹一起, 避免路径交叉。
    move_files = {f for pl in plans if pl["type"] == "move" for f in pl["files"]}
    names_by_folder = defaultdict(set)
    for rr in db.conn.execute(
            "SELECT local_path FROM pages WHERE local_path IS NOT NULL "
            "  AND local_path != '' AND trashed_at IS NULL"):
        rel0 = str(rr[0]).replace("\\", "/")
        names_by_folder["/".join(rel0.split("/")[:-1])].add(rel0.split("/")[-1].lower())

    def _free(folder: str, name: str) -> str:
        """同夹内不撞名: 撞了就加 (2)(3)，与合并的命名策略一致, 绝不覆盖已有文件。"""
        if name.lower() not in names_by_folder[folder]:
            names_by_folder[folder].add(name.lower())
            return name
        _st, _su = Path(name).stem, Path(name).suffix
        k = 2
        while f"{_st} ({k}){_su}".lower() in names_by_folder[folder]:
            k += 1
        cand = f"{_st} ({k}){_su}"
        names_by_folder[folder].add(cand.lower())
        return cand

    _seq_of = defaultdict(int)
    for r in db.conn.execute(
            "SELECT p.artwork_id, p.page_num, p.local_path, a.source, a.source_author "
            "  FROM pages p JOIN artworks a ON a.artwork_id = p.artwork_id "
            " WHERE p.local_path IS NOT NULL AND p.local_path != '' "
            "   AND p.trashed_at IS NULL "
            " ORDER BY p.artwork_id, p.page_num"):
        rel = str(r["local_path"]).replace("\\", "/")
        if rel in move_files:
            continue
        folder = "/".join(rel.split("/")[:-1])
        if folder in rename_folders or folder in frozen:
            continue
        base = rel.split("/")[-1]
        aid = str(r["artwork_id"])
        try:
            page = int(r["page_num"])
        except (TypeError, ValueError):
            page = 0
        ext = Path(base).suffix.lower() or ".jpg"
        stem0 = Path(base).stem
        # ① 放大版特殊格式 (waifu2x / w2x): 放大标记必须保留, 只把写法拉齐;
        #    这一支优先于 pixiv 自然键判断 —— 否则带自然键的放大版会被当成"已有自然键"跳过。
        _wm = _WAIFU_TAIL_RE.search(stem0)
        if _wm and _wm.start() > 0:
            want = f"{stem0[:_wm.start()]}{_normalize_waifu_tail(stem0[_wm.start():])}{ext}"
        elif aid.isdigit():
            # 名字里已经带该作品的自然键 (含裸 ID / 带 `_waifu2x...` 之类后缀) → 不动:
            # 后缀本身是信息(放大工具/倍率), 名字也不算乱码, 没必要churn一堆文件。
            _nat = pixiv_natural_key(base)
            if _nat and _nat[0] == aid:
                continue
            want = f"{aid}_p{page}{ext}"
        elif _is_meaningless_filename(stem0):
            # 非 pixiv 乱码名 → `{站点@账号}_{序号}.ext` (2026-09-14 定案):
            # **不写作者名** —— 作者名归数据库管; 一旦写进文件名就会被"可读名一律不动"永久
            # 固化, 之后作者改名/更正都纠正不回来。也不写 `_p{页码}`: 非 pixiv 没有页序, 恒为假 p0。
            # 序号按作品 ID 排序生成(与遍历顺序一致), 可重现、不随扫描抖动。
            _seq_of[folder] += 1
            _src = str(r["source"] or "").strip()
            acc = str(r["source_author"] or "").strip()
            site = "其他来源" if _src.lower() in ("other", "其他来源", "未知来源") \
                else (_src or "未署名")
            who = _sanitize_dir(f"{site}@{acc}") if acc else _sanitize_dir(site)
            want = f"{who}_{_seq_of[folder]:03d}{ext}"
        else:
            continue
        if want == base:
            continue
        want = _free(folder, want)
        _add("filrename", rel, f"{folder}/{want}" if folder else want,
             f"文件名不规范: {base} → {want}", [rel], True)

    # ---- ④ 清理空夹: 真·空目录 + 本轮移动后预计搬空的源目录 ----
    # 两个来源都在同一次整理里收尾, 用户不用再点第二次:
    #   a) 当前就已经真正空的目录 (任何文件都不含);
    #   b) 本轮 move 把文件全部搬走后才会空的源目录 (预览标「预计搬空」)。
    # 只列**最上层**那一处; 执行阶段由深到浅逐个 os.rmdir (绝不 rmtree),
    # 目录里只要有任意文件 (含 PSD/TXT/隐藏文件/Thumbs.db/失败残留) 就保留。
    # ⚠ 安全: 本次整理会 move 进去的目标夹及其上级**绝不能**列成待清理目录 ——
    # 否则「先移入、后清空夹」会把刚移进去的文件删掉 (2026-11-18 事故)。
    _move_targets = {str(p.get("to") or "") for p in plans
                     if p["type"] == "move" and p.get("to")}

    def _will_receive_files(rel: str) -> bool:
        return any(rel == t or t.startswith(rel + "/") for t in _move_targets)

    def _candidate_ok(rel: str) -> bool:
        return bool(rel) and rel not in frozen and not _will_receive_files(rel)

    # a) 当前真·空目录 (只下探仍含文件的夹, 空的整棵交给执行阶段逐级 rmdir)
    _empty_top = []
    _todo = [img_root]
    while _todo:
        _d = _todo.pop()
        try:
            _subs = sorted([x for x in _d.iterdir() if x.is_dir()])
        except OSError:
            continue
        for _s in _subs:
            _rel = str(_s.relative_to(img_root)).replace("\\", "/")
            if not _candidate_ok(_rel):
                continue        # 冻结夹 / move 目标夹(含上级) 一个指头都不碰
            if _tidy_dir_is_disposable(_s):
                _empty_top.append(_rel)
            else:
                _todo.append(_s)

    # b) 本轮 move 之后会搬空的源目录 (含各级上级)
    _move_src_files = {f for p in plans if p["type"] == "move" for f in p["files"]}

    def _will_empty_after_move(rel: str) -> bool:
        """rel 目录(含子树)里的每个文件都在本轮 move 的源文件里 → 搬完就空。
        只按文件判断; 空子目录不影响 (执行阶段由深到浅 rmdir)。"""
        d = img_root / rel
        if not d.is_dir():
            return False
        for f in d.rglob("*"):
            if not f.is_file():
                continue
            fr = str(f.relative_to(img_root)).replace("\\", "/")
            if fr not in _move_src_files:
                return False
        return True

    _move_src_dirs = set()
    for p in plans:
        if p["type"] != "move":
            continue
        frm = str(p.get("from") or "")
        if not frm:
            continue
        segs = frm.split("/")
        for i in range(1, len(segs) + 1):
            rel = "/".join(segs[:i])
            if _candidate_ok(rel):
                _move_src_dirs.add(rel)
    _planned_empty = {rel for rel in _move_src_dirs if _will_empty_after_move(rel)}

    # 只留最上层: 上级会被清掉时, 子目录随它一起由深到浅收尾
    _tops = []
    for rel in sorted(set(_empty_top) | _planned_empty,
                      key=lambda x: (x.count("/"), x)):
        if any(rel == t or rel.startswith(t + "/") for t in _tops):
            continue
        _tops.append(rel)
    for rel in _tops:
        if rel in _planned_empty and rel not in _empty_top:
            _add("rmdir", rel, "(删除)",
                 f"本轮移动后预计搬空: {rel}（执行时确认真正为空才删）",
                 [], True, planned=True)
        else:
            _add("rmdir", rel, "(删除)",
                 f"空文件夹: {rel}（没有任何文件）", [], True)

    # ---- ⑤ 目标冲突: 预览时就标出来, 执行时跳过并要求重新预览 ----
    for p in plans:
        try:
            if p["type"] == "move":
                dsts = [img_root / p["to"] / Path(f).name for f in p["files"]]
            elif p["type"] == "filrename":
                dsts = [img_root / p["to"]]
            elif p["type"] == "rename":
                src = img_root / p["from"]
                dst = img_root / p["to"]
                if (dst.exists()
                        and os.path.normcase(str(dst)) != os.path.normcase(str(src))):
                    p["conflict"] = 1
                    p["reason"] += "（⚠ 目标已存在，执行时会跳过）"
                continue
            else:
                continue
            _hit = [d for d in dsts if d.exists()]
            if _hit:
                p["conflict"] = len(_hit)
                p["reason"] += f"（⚠ 目标已存在 {len(_hit)} 个，执行时会跳过）"
        except OSError:
            continue

    # ---- ⑥ 稳定标识 + 源文件状态快照 ----
    # id 只是本次列表序号: 新增一个无关计划会让后面所有 id 后移, 不能用它匹配用户确认项。
    # key 由内容决定 (type|from|to, 同键计划本就会被 _add 合并), 列表变化不影响。
    # sources 记录每个源文件的 size/mtime_ns: 预览后同路径替换 (即使同名同大小) 也能识别。
    # 两个值都以字符串跨 JSON: mtime_ns 是纳秒级大整数 (超过 JS 2^53), 数字会被浏览器
    # JSON.parse 变成双精度, 未变化的文件也会被误判成「已被修改」; size 一并字符串化,
    # 让快照字段类型稳定、比较只做字符串相等。
    for p in plans:
        p["key"] = f"{p['type']}|{p['from']}|{p['to']}"
        _stats = []
        for _f in p["files"]:
            try:
                _st = (img_root / _f).stat()
                _stats.append({"path": _f, "size": str(int(_st.st_size)),
                               "mtime_ns": str(int(_st.st_mtime_ns))})
            except OSError:
                _stats.append({"path": _f, "size": None, "mtime_ns": None})
        p["sources"] = _stats
    return plans
