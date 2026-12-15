"""库整理：从文件夹采纳作者名并归置散落图片。"""
from __future__ import annotations

import logging
import re
from pathlib import Path

from db.store import folder_author_name_usable, pixiv_natural_key
from utils.file_identity import content_guard, file_identity, rename_no_overwrite, unlink_if_identity
from web.library.maintenance.library_moves import reparse_between


def _inside(root: Path, path: Path) -> bool:
    """path 是否在 root 之内且经过的组件无软链接/联接/重解析点 (按词法路径判定)。

    根在入口处已 resolve (img_root 统一长路径), 这里不再重复解析: 越界、`..`、
    每个已存在组件的重解析点与最终解析结果, 全部交给 reparse_between 按词法逐级判定。
    这样不会出现「先 resolve 子路径再检查」把联接/`..` 解析掉后漏判的情况。
    """
    try:
        if path.is_symlink() or (hasattr(path, "is_junction") and path.is_junction()):
            return False
        return not reparse_between(root, path)
    except OSError:
        return False


def _same_bytes_and_unlink(src: Path, target: Path, root: Path) -> bool:
    """同名重复: 仅当两文件真实逐字节一致且身份可靠时删源。返回是否真的删掉源。

    先比大小 (非空), 取源身份; 在目标 content_guard (拒绝写共享) 期间仅
    status=="ok" 才继续; 分块流式比较并 md5 已比较的源字节; 确认读满预期大小
    且内容全等后, 在目标句柄仍持有期间按源身份+md5 删除源, 只认 removed。
    """
    import hashlib
    try:
        if not (_inside(root, src) and _inside(root, target)):
            return False
        src_size = src.stat().st_size
        if src_size <= 0 or src_size != target.stat().st_size:
            return False
        identity = file_identity(src)
        if not identity or int(identity.get("size", -1)) != src_size:
            return False
        with content_guard(target) as info:
            if not info or info.get("status") != "ok":
                return False
            digest = hashlib.md5()
            read_total = 0
            with open(src, "rb") as fs, open(target, "rb") as ft:
                while True:
                    chunk = fs.read(1024 * 1024)
                    if not chunk:
                        break
                    if ft.read(len(chunk)) != chunk:
                        return False
                    digest.update(chunk)
                    read_total += len(chunk)
                if ft.read(1):
                    return False
            if read_total != src_size:
                return False
            status, _reason = unlink_if_identity(
                src, {**identity, "md5": digest.hexdigest()})
            return status == "removed"
    except OSError:
        return False


def adopt_authors_from_folders(db, img_root: Path) -> int:
    """离线补作者名: 图库文件夹规范为「作者名_作者ID」, 扫描后 upsert 到 authors 表。
    反搜归档/手动放图的作品 authors 表常缺行, 导致图库作者列显示裸 ID;
    文件夹名是本地已有信息, 不联网即可修复。返回新补/更新的作者数。
    顺带: 文件夹内的作品若 artworks.author_id 为空 (外置图片导入), 回填之。
    递归所有层级 —— 用户可能用「X图/作者名_ID/」这类分类子目录组织图库,
    只扫第一层会漏掉绝大多数作者文件夹。
    原则 (与 store._adopt_author_from_rel 一致): 文件夹名是下载/拖入时的旧昵称,
    可能已含「(twi@账号)」污染且已过时——只在作者【不存在或名字为空】时用它建档,
    绝不覆盖已有作者的权威名 (权威名以 pixiv 自检/下载元数据为准), 避免同步轮询
    反复把旧文件夹名写回数据库。"""
    import os as _os
    import re as _re
    pat = _re.compile(r'[（(]([^（）()]*@[^（）()]*)[）)]')
    n = 0
    # 先展开为长路径: 调用方可能传 8.3 短路径 (ADMINI~1), 不展开时
    # reparse_between 会把未展开子路径当越界, 全库扫描被误判
    try:
        img_root = Path(img_root).resolve()
    except OSError:
        return 0
    try:
        for dirpath, dirnames, _files in _os.walk(img_root, topdown=True,
                                                followlinks=False):
            # 原地剪枝: 符号链接/Windows 联接点及图库外一律不进入
            # (子项不预先 resolve, 否则重解析点会被跟随后漏检)
            dirnames[:] = [d for d in dirnames
                           if _inside(img_root, Path(dirpath) / d)]
            if Path(dirpath) == img_root:
                continue  # 图库根目录不参与作者识别，仍遍历已通过检查的子目录
            dname = _os.path.basename(dirpath)
            name, _, aid = dname.rpartition("_")
            name = (name or "").strip()
            if not (aid.isdigit() and name) or name.lower().endswith("_local"):
                continue  # 本地作者夹 (author_local) 不补建数字作者
            row = db.conn.execute(
                "SELECT name FROM authors WHERE author_id=?", (aid,)).fetchone()
            if row and (row[0] or "").strip():
                continue  # 已有权威名 → 文件夹旧昵称绝不覆盖
            # 新建时剥离「(来源@账号)」污染 (只在新建档时清理, 旧库名不动)
            if "@" in name:
                ms = list(pat.finditer(name))
                if ms:
                    clean = pat.sub('', name).replace('（', '').replace('）', '')\
                        .replace('(', '').replace(')', '').strip()
                    if clean:
                        name = clean
            # 单向闭环护栏 (2026-09-14 审计): 夹名那截不是可辨认的名字 (unknown/未署名/纯符号)
            # 就不建档、也不回填 —— 宁可留空由用户在「指定作者」里定, 别造垃圾作者行
            if not folder_author_name_usable(name):
                continue
            db.upsert_author(aid, name)
            n += 1
            # 该文件夹下 pages 对应的作品, author_id 缺失则回填 (不覆盖已知)
            rel_prefix = Path(dirpath).relative_to(img_root).as_posix()
            db.adopt_author_for_folder(aid, rel_prefix)
        db.conn.commit()
    except Exception:
        # 补作者名是尽力而为的修复: 失败只记日志 (含堆栈), 不把本地路径回显给用户
        logging.getLogger(__name__).exception("按图库文件夹补作者名失败")
    return n


# 图库图片扩展名 (模块级, 供 _organize_loose_images 等模块级函数使用)
_IMG_EXT = {".jpg", ".jpeg", ".png", ".webp", ".gif"}

def organize_loose_images(img_root: Path, *, open_db, author_folder_name) -> int:
    """根目录散落图按 DB 已知作者归进「作者名_作者ID/」文件夹。
    同名且逐字节一致、身份核实后才清理散图，内容不同或作者未知时保留。返回整理张数。

    夹名与落点 (2026-09-21 治本): 一律复用磁盘上**已有的**该作者夹 —— 作者夹可能被
    用户分类到 涩图/X图 等子目录, 也可能名字还是旧名/旧规则生成的; 复用它而不是按现用名
    另起一个, 否则同一位作者会被摆成两个夹。一个都没有时才按规范名建 (与下载器
    `_pick_author_dir` 同一策略)。此前这里用「删掉非法字符」拼夹名, 与一键整理的
    「非法字符→下划线」对不上, 是双夹的成因之一。"""
    try:
        img_root = Path(img_root).resolve()
    except (OSError, RuntimeError):
        return 0
    # 根目录列举失败 (权限/IO/链接) 时索引不完整: 不拿部分结果继续建目录/移动
    try:
        loose = [p for p in sorted(img_root.iterdir())
                 if p.is_file() and not p.is_symlink()
                 and p.suffix.lower() in _IMG_EXT and _inside(img_root, p)]
    except OSError:
        logging.getLogger(__name__).warning("列举图库根目录失败, 本次不整理散图")
        return 0
    if not loose:
        return 0
    # 作者夹索引 {作者ID: [夹路径]} —— 一次扫描供本批散件复用 (没散件时不扫, 零开销)
    existing: "dict[str, list[Path]]" = {}
    _os = __import__("os")

    def _walk_failed(err: OSError) -> None:
        # 遍历中任何目录读失败 → 迭代器本身抛错, 由下面 except 统一处理
        raise err

    try:
        for dirpath, dirnames, _files in _os.walk(img_root, topdown=True,
                                                  followlinks=False,
                                                  onerror=_walk_failed):
            dirnames[:] = [d for d in dirnames
                           if _inside(img_root, Path(dirpath) / d)]
            d = Path(dirpath)
            if d == img_root:
                continue
            # 作者 ID 后缀按原规则「数字」匹配, 不再假定 6-9 位 (旧夹如 OldName_12345 也要认)
            m = re.search(r'_(\d+)$', d.name)
            # 本地作者夹 (如 name_local_12345) 的数字尾码不是作者 ID
            if m and not d.name[:m.start()].lower().endswith("_local") \
                    and _inside(img_root, d):
                existing.setdefault(m.group(1), []).append(d)
    except OSError:
        # 索引不完整: 宁可本次不整理, 也不按残缺索引另建夹/搬图
        logging.getLogger(__name__).warning("扫描作者夹失败, 本次不整理散图")
        return 0
    organized = 0
    for p in loose:
        # 统一身份识别  旧宽松正则会把外来源顺序号当 pid 去查作者
        nkey = pixiv_natural_key(p.name)
        if not nkey:
            continue  # 连作品 ID 都没有, 留给反搜
        try:
            with open_db() as _db4:
                row = _db4.conn.execute(
                    """SELECT a.author_id AS aid, au.name AS name
                         FROM artworks a
                    LEFT JOIN authors au ON a.author_id=au.author_id
                        WHERE a.artwork_id=? LIMIT 1""",
                    (nkey[0],)).fetchone()
                if not row or not row["aid"] or not row["name"]:
                    continue  # 作者未知, 不动
                aid = str(row["aid"])
                # 规范夹名要查 DB 别名, 必须在连接有效期内算出来 (with 外连接已关)
                fallback = img_root / author_folder_name(_db4, aid, str(row["name"]))
            cands = existing.get(aid) or []
            # 优先挑已有同名文件的夹 (补缺页场景), 否则第一个; 一个都没有才用规范名新建
            target_dir = next((c for c in cands if (c / p.name).exists()),
                              cands[0] if cands else fallback)
            # 落盘前核对边界: 源与目标目录都必须在图库内且无链接/联接
            if not _inside(img_root, p) or not _inside(img_root, target_dir):
                continue
            if not target_dir.exists():
                target_dir.mkdir(parents=True, exist_ok=True)
            if not _inside(img_root, target_dir):
                continue  # 新建目录被链接劫持 → 不落盘
            existing.setdefault(aid, [target_dir])
            target = target_dir / p.name
            if target.exists():
                # 同名: 只有逐字节一致且身份可靠才删源, 否则两份都留
                if _same_bytes_and_unlink(p, target, img_root):
                    organized += 1
                continue
            source_now = file_identity(p)
            if not source_now:
                continue
            try:
                rename_no_overwrite(p, target)
            except (FileExistsError, OSError):
                continue  # 竞争占位/跨卷/错误: 源保留, 不计数
            if target.exists() and not p.exists():
                organized += 1
        except Exception:
            pass
    return organized
