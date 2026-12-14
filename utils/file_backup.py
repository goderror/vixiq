"""覆盖前 `.bak` 备份规则 (下载器 / 重下修复入口共用)。

普通成功任务沿用旧策略: 用当前在位文件刷新 `.bak`。
若上一轮登记失败且旧图尚未恢复, 正式路径是失败的新图, 而 `.bak` 才是
**登记中的原图** (用户回执里给过的可恢复副本)。这时重试绝不能拿失败新图
覆盖 `.bak`, 否则原图字节再无副本。判定只依赖登记指纹, 不新增标记文件:

  - 在位文件 == 登记文件: 正常状态, 按旧策略备份在位文件;
  - 在位文件 != 登记文件, 且 `.bak` == 登记文件: 沿用上一轮原图备份;
  - 在位文件 != 登记文件, 且 `.bak` 无法核验为登记文件: 拒绝覆盖, 交给人工;
  - `.bak` 与在位文件字节一致: 直接复用, 不重复复制。
"""
from __future__ import annotations

import os
import re
import shutil
import stat
import uuid
from pathlib import Path


def file_sig(path: "str | Path") -> "tuple[str | None, int | None]":
    try:
        from utils.hashutil import md5_of
        return md5_of(str(path)), os.path.getsize(str(path))
    except Exception:
        return None, None


def _probe(path: "Path") -> "tuple[str, object]":
    """仅用 lstat 判定状态: ('absent', None) / ('bad', 原因) / ('file', stat)。

    只有 FileNotFoundError 算缺失; 其它异常一律视为状态未知, 不能当缺失。
    """
    try:
        st = os.lstat(str(path))
    except FileNotFoundError:
        return "absent", None
    except Exception as e:
        return "bad", f"状态读取失败：{e}"
    if not stat.S_ISREG(st.st_mode):
        return "bad", "不是普通文件"
    return "file", st


def ensure_overwrite_backup(src_path: "str | Path", bak_path: "str | Path",
                            registered_md5: "str | None" = None,
                            registered_size: "int | None" = None) -> dict:
    """准备覆盖前的 `.bak`，返回
    {action: reuse|copy|refuse, reason, bak_md5, bak_size, created}。
    """
    src = Path(src_path)
    bak = Path(bak_path)
    src_state, src_st = _probe(src)
    bak_state, bak_st = _probe(bak)
    src_md5, src_size = file_sig(src) if src_state == "file" else (None, None)
    bak_md5, bak_size = file_sig(bak) if bak_state == "file" else (None, None)
    reg_md5 = str(registered_md5) if registered_md5 else None
    try:
        reg_size = int(registered_size) if registered_size is not None else None
    except (TypeError, ValueError):
        reg_size = None
    has_reg = bool(reg_md5 and reg_size is not None)
    src_is_reg = bool(has_reg and src_md5 == reg_md5 and src_size == reg_size)
    bak_is_reg = bool(has_reg and bak_md5 == reg_md5 and bak_size == reg_size)

    # 现有 .bak 只要存在, 其状态/指纹必须可核验; 异常不得当作缺失而覆盖。
    if bak_state == "bad":
        return {"action": "refuse",
                "reason": f"现有备份状态异常（{bak_st}），已停止覆盖",
                "bak_md5": None, "bak_size": None, "created": False}
    if bak_state == "file" and (bak_md5 is None or bak_size is None):
        return {"action": "refuse",
                "reason": "无法读取现有备份指纹，已停止覆盖",
                "bak_md5": None, "bak_size": None, "created": False}
    if src_md5 is None or src_size is None:
        reason = ("当前文件不是普通文件，已停止覆盖" if src_state == "bad" else
                  f"无法读取当前文件指纹（{src_st or '缺失'}），已停止覆盖")
        return {"action": "refuse", "reason": reason,
                "bak_md5": bak_md5, "bak_size": bak_size, "created": False}
    # 有可信登记指纹时, 在位图必须先与登记一致; 不符时只认与登记一致的旧备份。
    # 不能把错误在位图 (或与它相同的错误 .bak) 当成可恢复原图。
    if has_reg and not src_is_reg:
        if bak_state == "file" and bak_is_reg:
            return {"action": "reuse",
                    "reason": "沿用上一轮已报告的原图备份",
                    "bak_md5": bak_md5, "bak_size": bak_size, "created": False}
        return {"action": "refuse",
                "reason": "当前文件与登记不一致，且现有备份无法核验为原图，"
                          "已停止覆盖",
                "bak_md5": bak_md5, "bak_size": bak_size, "created": False}
    # 在位图匹配登记 (或无历史指纹): 允许复用同字节备份, 否则刷新 .bak
    if bak_state == "file" and bak_md5 == src_md5 and bak_size == src_size:
        return {"action": "reuse", "reason": "现有备份与当前文件字节一致",
                "bak_md5": bak_md5, "bak_size": bak_size, "created": False}

    # 普通覆盖 / 没有可用旧备份: 用当前在位文件刷新 .bak
    tmp = bak.with_name(bak.name + f".{uuid.uuid4().hex}.tmp")
    try:
        tmp.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(str(src), str(tmp))
        got_md5, got_size = file_sig(tmp)
        if got_md5 is None or got_md5 != src_md5 or got_size != src_size:
            raise OSError("备份文件指纹校验失败")
        os.replace(str(tmp), str(bak))
    except Exception as e:
        try:
            tmp.unlink(missing_ok=True)
        except Exception:
            pass
        return {"action": "refuse", "reason": f"备份文件写入失败：{e}",
                "bak_md5": None, "bak_size": None, "created": False}
    return {"action": "copy", "reason": "已备份当前在位文件",
            "bak_md5": src_md5, "bak_size": src_size, "created": True}


_MD5_RE = re.compile(r"[0-9a-f]{32}")


def validate_backup_result(plan: object, bak_path: "str | Path") -> dict:
    """校验 ensure_overwrite_backup 的返回值，通过则原样返回 plan，
    否则 raise OSError(具体中文原因)。预检与真正落盘链路共用。

    仅用 lstat 核对备份是否常规文件及大小，不再重算哈希。
    """
    if not isinstance(plan, dict):
        raise OSError(f"备份计划不是字典（{type(plan).__name__}）")
    action = plan.get("action")
    if action == "refuse":
        raise OSError(str(plan.get("reason") or "备份计划被拒绝"))
    if action not in ("copy", "reuse"):
        raise OSError(f"备份动作非法：{action!r}")
    bak_md5 = plan.get("bak_md5")
    if not isinstance(bak_md5, str) or not _MD5_RE.fullmatch(bak_md5):
        raise OSError(f"备份指纹不是完整32位十六进制字符串：{bak_md5!r}")
    bak_size = plan.get("bak_size")
    if not isinstance(bak_size, int) or isinstance(bak_size, bool):
        raise OSError(f"备份大小不是整数：{bak_size!r}")
    if bak_size < 0:
        raise OSError(f"备份大小不能为负：{bak_size}")
    try:
        st = Path(bak_path).lstat()
    except FileNotFoundError:
        raise OSError(f"备份文件缺失：{bak_path}")
    if not stat.S_ISREG(st.st_mode):
        raise OSError(f"备份不是常规文件：{bak_path}")
    if st.st_size != bak_size:
        raise OSError(
            f"备份大小不匹配：计划 {bak_size} 字节，实际 {st.st_size} 字节")
    return plan
