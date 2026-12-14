"""文件回收站辅助模块。"""
from __future__ import annotations

import os
import shutil
import uuid
from pathlib import Path


def recycle_verified_file(src: Path, expected_md5: str, expected_size, *, owned=None, recycle_files):
    """把「校验通过的那一份原件」从图库取走, 不碰后来换入的同路径文件。

    原子取件: 先用 ``os.replace(src, claim)`` 把原件移出正式路径 (同盘独占
    暂存名), 再对实际取得的 claim 校验指纹/大小。只有 claim 确属待回收原件
    才继续; 回收前后都用 owned 回调复核页归属。失败时把 claim/safety 退回
    原路径, 原路径已被新文件占用则保全在暂存路径并报告位置。

    不依赖硬链接或 inode, 文件系统不支持硬链接时同样可用。
    返回 (ok, note, changed)。
    """
    from utils.hashutil import md5_of
    from core.image_format import _publish_new_file
    src = Path(src)
    tag = uuid.uuid4().hex
    claim = src.with_name(f".vixiq-recycle-{tag}.tmp")
    safety = src.with_name(f".vixiq-recycle-keep-{tag}.tmp")

    def _drop(p) -> None:
        try:
            Path(p).unlink(missing_ok=True)
        except OSError:
            pass

    def _matches(p: Path) -> bool:
        try:
            if md5_of(str(p)) != expected_md5:
                return False
            return expected_size is None or p.stat().st_size == int(expected_size)
        except Exception:
            return False

    def _back(p: Path) -> str:
        """把暂存文件原子退回原路径; 原路径被占则保留并返回其位置。

        不能用 os.replace: 判定空闲与真正落位之间若有另一操作写入同路径,
        replace 会把后来文件覆盖掉。_publish_new_file 在目标已存在时拒绝。
        """
        p = Path(p)
        try:
            if not p.is_file():
                return ""
            _publish_new_file(p, src)
            return ""
        except FileExistsError:
            return str(p)
        except Exception:
            try:
                return str(p) if p.is_file() else ""
            except Exception:
                return ""

    def _recover(main: Path, spare: Path, why: str) -> "tuple[bool, str]":
        """失败收尾: 优先退回仍在且校验通过的一份, 另一份确认后才删。"""
        main_ok = main.is_file() and _matches(main)
        spare_ok = spare.is_file() and _matches(spare)
        pick = main if main_ok else (spare if spare_ok else None)
        if pick is None:
            return False, f"{why}；没有可恢复的副本，请检查回收站"
        keep = spare if pick == main else main
        where = _back(pick)
        if where:
            _drop(keep)
            return False, f"{why}；原路径已被占用，原件暂存于 {where}"
        _drop(keep)
        return False, f"{why}，原件已退回原路径"

    def _owned_check() -> "tuple[bool, str]":
        if owned is None:
            return True, ""
        try:
            r = owned()
        except Exception as e:
            return False, f"页归属复核失败：{str(e).splitlines()[0]}"
        if isinstance(r, (tuple, list)):
            return bool(r[0]), str((r[1] if len(r) > 1 else "") or "")
        return bool(r), ""

    try:
        if not src.is_file():
            # 原路径已经空了: 原件已不在图库, 不再重复回收
            return True, "原件已不在原路径，视为已处理", False
        # ① 原子取件: 从正式路径移出后再校验「实际取得的对象」
        try:
            os.replace(str(src), str(claim))
        except Exception as e:
            return False, (f"原件被占用，本次未回收，文件已保留"
                           f"（{str(e).splitlines()[0]}）"), False
        if not _matches(claim):
            where = _back(claim)
            note = "原件已被替换，本次未回收，新文件已保留"
            if where:
                note += f"；原路径已被占用，文件暂存于 {where}"
            return False, note, True
        # ② 取件后复核页归属 (另一连接可能刚把当前页切回原件)
        ok, why = _owned_check()
        if not ok:
            where = _back(claim)
            note = (why or "页归属已变化，本次未回收") + "，文件已保留"
            if where:
                note += f"；原路径已被占用，原件暂存于 {where}"
            return False, note, True
        # ③ 回收不可逆: 先留一份校验过的安全副本, 供归属/命令异常时退回
        try:
            shutil.copy2(str(claim), str(safety))
        except Exception as e:
            _drop(safety)
            where = _back(claim)
            note = f"原件安全副本创建失败，本次未回收（{str(e).splitlines()[0]}）"
            if where:
                note += f"；文件暂存于 {where}"
            return False, note, False
        if not _matches(safety):
            _drop(safety)
            where = _back(claim)
            note = "原件安全副本校验失败，本次未回收"
            if where:
                note += f"；文件暂存于 {where}"
            return False, note, False
        recycled, bad = recycle_files([str(claim)])
        if not bad and recycled > 0 and claim.is_file():
            # 助手报成功但暂存文件仍在: 不能当已取走, 保留状态并退回
            bad = [str(claim)]
        if bad or recycled <= 0:
            # 助手可能已取走 claim 又报错: 以手里实际还在、且校验通过的一份为准
            return (*_recover(claim, safety, "原件回收失败"), False)
        # ④ 回收后再次复核页归属: 期间被切回原件时把安全副本退回
        ok, why = _owned_check()
        if not ok:
            return (*_recover(safety, claim,
                              (why or "页归属已变化") + "，已取消回收"), True)
        _drop(safety)
        changed = src.exists()   # 回收后原路径出现的新文件, 留给后续流程
        return True, ("原件已回收，路径出现新文件，已保留" if changed else ""), changed
    except Exception as e:
        if src.is_file() and not claim.exists() and not safety.exists():
            return False, f"原件回收失败：{str(e).splitlines()[0]}；原件未动", False
        return (*_recover(claim, safety,
                          f"原件回收失败：{str(e).splitlines()[0]}"), False)
