"""图库导入的文件快照、目标规划和执行。任务和预览仍由 library_imports 管理。"""
from __future__ import annotations

import hashlib
import os
from pathlib import Path

from db.store import pixiv_natural_key
from utils import audit_log, paths

from web.library.maintenance.library_reconcile import finish_import
from web.library.library_services import LibraryServices


# ---------------- 📁 从本地文件夹/选中图片导入 (外部源文件保持原位) ----------------
_IMPORT_IMG_EXT = {".jpg", ".jpeg", ".png", ".webp", ".gif"}


def snapshot(plan) -> "list[tuple[str, int, int]]":
    """预览清单的文件身份快照: 路径 + 大小 + mtime(ns), 执行前据此核对没有变化。"""
    out = []
    for fp, _dest, _kind in plan:
        try:
            st = os.stat(str(fp))
            out.append((str(fp), int(st.st_size), int(st.st_mtime_ns)))
        except OSError:
            out.append((str(fp), -1, -1))
    return out


def check_snapshot(snapshot) -> "list[dict]":
    """核对预览清单: 返回已消失/已变化的文件 (空 = 清单仍与确认页一致)。"""
    changed = []
    for p, size, mtime in snapshot or []:
        try:
            st = os.stat(p)
        except OSError:
            changed.append({"name": Path(p).name, "reason": "文件已消失"})
            continue
        if int(st.st_size) != int(size) or int(st.st_mtime_ns) != int(mtime):
            changed.append({"name": Path(p).name, "reason": "文件已变化"})
    return changed


def replan(plan, make_custom: bool, img_root: Path, input_root: Path, *, custom_src_dir):
    """按用户确认的「无 ID 图片处理方式」重新落目标 (预览默认按转反搜估算)。"""
    out = []
    for fp, _dest, kind in plan:
        if kind == "pixiv":
            out.append((fp, img_root, "pixiv"))
        elif make_custom:
            out.append((fp, img_root / custom_src_dir, "custom"))
        else:
            out.append((fp, input_root, "reverse"))
    return out


def source_key(data: dict) -> str:
    """同一批导入的身份 (无预览令牌时): 来源路径集合的哈希, 用于识别同批重试。"""
    raw = str(data.get("path") or "").strip().strip('"')
    raw_list = data.get("paths")
    if isinstance(raw_list, list) and raw_list:
        items = []
        for x in raw_list:
            s = str(x or "").strip().strip('"')
            try:
                items.append(str(Path(s).resolve()))
            except Exception:
                items.append(s)
        return "files:" + hashlib.sha1(
            "\n".join(sorted(items)).encode("utf-8")).hexdigest()
    try:
        p = str(Path(raw).resolve()) if raw else ""
    except Exception:
        p = raw
    return "dir:" + hashlib.sha1(p.encode("utf-8")).hexdigest()


def build_plan(data: dict, *, config, custom_src_dir):
    """校验导入来源并生成导入计划 (dry-run 与正式执行共用)。

    plan = [(源文件绝对路径, 目标根目录, "pixiv"|"custom"|"reverse")]
    返回 (plan, src_label, err)；err = (说明, HTTP 状态) 或 None。
    """
    raw = str(data.get("path") or "").strip().strip('"')
    raw_list = data.get("paths")
    make_custom = bool(data.get("make_custom_artworks"))
    if not raw and not (isinstance(raw_list, list) and raw_list):
        return None, "", ("缺少 path（文件夹）或 paths（多张图片）", 400)

    img_root = Path(paths.user_data(config["paths"]["img_subdir"])).resolve()
    input_root = Path(paths.user_data(
        config["paths"].get("input_subdir", "input"))).resolve()
    guarded = ((img_root, "图库图片目录"), (input_root, "反搜收件箱"))

    files: "list[Path]" = []          # 待导入的源图片 (绝对路径)
    src_label = ""                    # 预览里回显的"来源"
    if isinstance(raw_list, list) and raw_list:
        # 多选图片: 每个都要单独校验 (文件必须存在, 且不在图库/收件箱内部)
        picked = []
        for x in raw_list[:2000]:
            fp = Path(str(x or "").strip().strip('"'))
            if not fp.is_file():
                return None, "", (f"文件不存在：{fp}", 400)
            res = fp.resolve()
            if res.suffix.lower() not in _IMPORT_IMG_EXT:
                continue          # 与文件夹模式一致: 非图片静默跳过
            for g, label in guarded:
                if res.is_relative_to(g):
                    return None, "", (f"不能从{label}内部导入", 400)
            picked.append(res)
        files = picked
        src_label = f"选中的 {len(files)} 张图片"
    else:
        src = Path(raw)
        if not src.is_dir():
            return None, "", (f"不是有效文件夹：{raw}", 400)
        src_res = src.resolve()
        # 安全闸: 既不能选图库自身/其内部(会自我搬运), 也不能选它的上级(会把整棵树搬走)
        for g, label in guarded:
            if (src_res == g or src_res.is_relative_to(g)
                    or g.is_relative_to(src_res)):
                return None, "", (f"不能选择{label}本身、其内部或其上级目录", 400)
        if src_res.parent == src_res:
            return None, "", ("不能直接选择整个磁盘根目录", 400)
        src_label = str(src_res)
        MAX_SCAN = 50000
        seen = 0
        for root_dir, _dirs, names in os.walk(src_res):
            for nm in names:
                seen += 1
                if seen > MAX_SCAN:
                    return None, "", (
                        "该目录文件过多（>5 万），请选择更具体的文件夹", 400)
                fp = Path(root_dir) / nm
                if fp.suffix.lower() in _IMPORT_IMG_EXT:
                    files.append(fp)

    # 三种去向 ("导入前先判定"):
    #   pixiv  → 标准 P 站作品, 直接入库 img/ (对账登记 + 后台补元数据);
    #   custom → 不是标准 P 站作品, 且用户选了「建自定义作品」→ 入 img/#其他来源#/ 建 ext_ 壳;
    #   reverse→ 不是标准 P 站作品, 用户选「转反搜」(默认) → 入 input/ 收件箱。
    plan = []
    for fp in files:
        if pixiv_natural_key(fp.name):
            plan.append((fp, img_root, "pixiv"))
        elif make_custom:
            plan.append((fp, img_root / custom_src_dir, "custom"))
        else:
            plan.append((fp, input_root, "reverse"))
    return plan, src_label, None


def execute_plan(
    plan, img_root: Path, src_label: str, progress_cb=None, expected=None, *,
    services: LibraryServices, ingest_image_file, record_ingested_conversions,
    organize_loose_images,
) -> dict:
    """执行导入计划; 每张得出结果后回调 ``progress_cb(done, total)``。

    成功、复用、待确认、复制/入库失败、转换失败、源文件变化都算「已处理」——
    分母固定为本次确认的计划张数, 计数不会因结果类型变化。单张意外异常只记失败,
    不中断整批。``expected`` 是预览清单快照 [(路径, 大小, mtime_ns)]: 逐张复制前
    与复制后都会核对身份, 源文件被替换/消失时该项不导入、留在原处, 记入
    ``source_changed``, 其他图片继续。
    返回字段与 /api/library/import-from-path 原同步响应一致。
    """
    import shutil as _sh
    imported, redirected, skipped, failed = [], [], [], []
    reused, pending, convert_failed = [], [], []
    source_changed: "list[dict]" = []
    ingest_records: "list[dict]" = []
    custom_files: "list[Path]" = []      # 待登记的「自定义作品」文件 (入库成功才登记)
    total = len(plan)
    done = 0
    expect = {}
    for _p, _size, _mtime in (expected or []):
        expect[str(_p)] = (int(_size), int(_mtime))

    def _src_state(fp) -> "tuple[int, int] | None":
        try:
            st = os.stat(str(fp))
            return int(st.st_size), int(st.st_mtime_ns)
        except OSError:
            return None

    tmpdir = services.new_ingest_tmpdir()
    try:
        for fp, dest_root, kind in plan:
            try:
                want = expect.get(str(fp))
                state = _src_state(fp)
                if want is not None and state != want:
                    # 等待处理期间被替换/删除: 不导入, 留在原处, 仍计入已处理
                    source_changed.append({
                        "name": fp.name,
                        "reason": "源文件已消失" if state is None else "源文件已变化",
                    })
                    continue
                # 外部源文件只读: 先复制到应用临时副本, 转换失败也不动原文件
                tmp_src = tmpdir / fp.name
                if tmp_src.exists():
                    stem, suf = tmp_src.stem, tmp_src.suffix
                    i = 2
                    while (tmpdir / f"{stem} ({i}){suf}").exists():
                        i += 1
                    tmp_src = tmpdir / f"{stem} ({i}){suf}"
                copied = False
                try:
                    _sh.copy2(str(fp), str(tmp_src))
                    copied = True
                except Exception:
                    failed.append(fp.name)
                if copied and want is not None and _src_state(fp) != want:
                    # 复制期间源文件被替换: 丢弃本次副本, 不登记变化后的内容
                    try:
                        tmp_src.unlink(missing_ok=True)
                    except Exception:
                        pass
                    copied = False
                    source_changed.append({"name": fp.name, "reason": "源文件已变化"})
                if copied:
                    r = ingest_image_file(tmp_src, dest_root, img_root)
                    ingest_records.append(r)
                    if r["kind"] == "imported":
                        if kind == "pixiv":
                            imported.append(r["name"])
                        elif kind == "custom":
                            custom_files.append(Path(r["target"]))
                        else:
                            redirected.append(r["name"])
                    elif r["kind"] == "reused":
                        reused.append(fp.name)
                    elif r["kind"] == "pending":
                        pending.append({"name": fp.name, "reason": r["note"]})
                        skipped.append(fp.name)      # 保留现有登记, 源文件留在原处
                    else:
                        failed.append(fp.name)
                    if not r["ok"] and r.get("record_conversion"):
                        convert_failed.append({"name": fp.name, "reason": r["note"]})
            except Exception:
                failed.append(fp.name)
            finally:
                done += 1
                if progress_cb:
                    try:
                        progress_cb(done, total)
                    except Exception:
                        pass
    finally:
        services.cleanup_ingest_tmpdir(tmpdir)

    # 「建自定义作品」: 把复制进 #其他来源#/ 的文件登记成 ext_ 壳作品 (标题=文件名)
    custom_created = []
    if custom_files:
        with services.db() as db:
            for t in custom_files:
                rel = str(t.relative_to(img_root)).replace("\\", "/")
                try:
                    if db.register_foreign_file(rel):
                        custom_created.append(rel)
                except Exception:
                    pass

    # 落盘即对账 + 作者归位 + 后台补全 (与上传导入同一套收尾)
    rep = finish_import(
        services, img_root, ingest_records,
        record_ingested_conversions=record_ingested_conversions,
        organize_loose_images=organize_loose_images,
    )
    n = len(imported) + len(redirected) + len(custom_created)
    if n or skipped or failed or custom_created or reused or convert_failed \
            or source_changed:
        audit_log.record("add", "导入图片(源文件原位)",
                         f"从 {src_label} 入库 {len(imported)} 张，"
                         f"转反搜收件箱 {len(redirected)} 张"
                         + (f"，建自定义作品 {len(custom_created)} 个" if custom_created else "")
                         + (f"，重复复用 {len(reused)} 张" if reused else "")
                         + (f"，待确认 {len(pending)} 张" if pending else "")
                         + (f"，转换失败保留原格式 {len(convert_failed)} 张" if convert_failed else "")
                         + (f"，源文件变化跳过 {len(source_changed)} 张" if source_changed else "")
                         + (f"，跳过 {len(skipped)} 张" if skipped else "")
                         + (f"，复制失败 {len(failed)} 张" if failed else "")
                         + "（外部源文件保持原位）",
                         n)
    return {"imported": imported, "redirected": redirected,
            "custom_created": custom_created, "skipped": skipped,
            "reused": reused, "pending": pending,
            "convert_failed": convert_failed, "failed": failed,
            "source_changed": source_changed,
            "new_pages": rep.new_pages_linked,
            "conflicts": getattr(rep, "conflicts", []) or []}
