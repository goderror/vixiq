"""体检状态与任务日志的单一来源。

本模块集中保存「一键体检 / 自检」的运行状态、进度快照与任务日志 (journal)
的读写与中断标记，供 server 与 library_check 共用，避免多处各存一份状态。
"""

from __future__ import annotations

import json
import threading
import time
from pathlib import Path

from utils import paths

# 一键自检状态 (后台线程跑, 前端轮询) —— 兼容旧入口, 新实现见 _check_state
_self_check_state = {"running": False, "result": None}

# ---------------------------------------------------------------------------
# 🩺 体检 (原「一键自检」) —— 拆成 6 个可独立运行的步骤
#   旧实现把性质完全不同的 6 件事串进同一个后台线程: 深度磁盘对账(最重 I/O) →
#   离线清理 → 作者改名同步(每个作者一次 HTTP) → 联网补元数据(Selenium, 最慢) →
#   文件整理(动磁盘) → 汇总。于是: 耗时长、进度只有"第几步"、某步出错整体白跑、
#   中途关页面被守护线程退出就前功尽弃, 报告里还混着"需人工处理的待办"和
#   "拿非 pixiv 作品去问 pixiv"的必然失败噪声, 用户体感是"修了这么多 bug 清单也不见少"。
#   现在: 每步能单独跑/单独看结果/单独重跑; 报告分「可疑项」与「待办项」; 条目可忽略
#   不再提示; 每次运行的任务记录落盘, 下次启动能发现"上次异常中断"并提示是否继续。
# ---------------------------------------------------------------------------
_check_state = {
    "running": None,     # 正在跑的步骤名 (None = 空闲)
    "steps": {},         # {步骤名: {ok, at, summary, error}} —— 每步最近一次结果
    "progress": {},      # {step, done, total, current, started_at}
    "report": None,      # 最近一次报告 {time, suspicious[], todos[], ignored}
    "last_run": None,    # {steps, at, fixed, ok, errors} 最近一次运行 (失败也记)
    "last_success": None,  # {at, mode} 最近一次完整成功 (失败时保留它作"上次完成时间")
    "journal_key": None, # 当前任务在任务记录里的键 (check:all / check:<步骤>)
}
_CHECK_STEPS = [
    ("reconcile", "① 磁盘对账",
     "扫描磁盘↔数据库一致性，并校验图片能否正常打开（最重的磁盘 I/O，只读＋路径自愈）"),
    ("offline", "② 离线清理",
     "本地数据整理：补作者名、登记其他来源、清孤儿行、修无意义标题、纠正 merged 身份（毫秒级）"),
    ("authors", "③ 作者改名同步",
     "联网核对作者现用名与存续状态（每位作者一次请求，较慢）"),
    ("metadata", "④ 联网补元数据",
     "补标题/标签/封面/作者（需登录，最慢，被中断后可继续）"),
    ("organize", "⑤ 文件整理",
     "散落图归位、作者文件夹校正、历史文件名规范化（会移动磁盘文件）"),
    ("report", "⑥ 复检报告",
     "把上一版报告逐条重新核对：已解决的清掉、变了的更新、仍存在的保留；"
     "本次没跑到的来源如实标注「未复检」绝不误清（只读，秒级）"),
]
_CHECK_STEP_NAMES = [s[0] for s in _CHECK_STEPS]
_CHECK_TITLE_OF = {s[0]: s[1] for s in _CHECK_STEPS}
_CHECK_DESC_OF = {s[0]: s[2] for s in _CHECK_STEPS}


def _check_title(name: str) -> str:
    return _CHECK_TITLE_OF.get(name, name)


def _check_resumable(name: str) -> bool:
    """被中断后能否"接着跑": 体检的每一步都是幂等的 (重跑只会把已完成的部分跳过),
    所以都算可继续。留着这个判断, 是为了将来出现真正不可续跑的任务时能如实告诉用户
    "任务异常中断", 而不是给一个点了也没用的「继续」按钮。"""
    return name in _CHECK_TITLE_OF


# 第 5 项「体检」: 只读检查入口。它不写库、不联网、不动磁盘, 只负责扫描与汇总;
# 联网补资料 / 写库修复 / 移动文件仍由报告里的分组动作或各修复步骤单独启动。
_CHECK_INSPECT_NAME = "inspect"
_CHECK_TITLE_OF[_CHECK_INSPECT_NAME] = "🔍 检查全部（只读）"
_CHECK_DESC_OF[_CHECK_INSPECT_NAME] = (
    "扫描磁盘与数据库、校验损坏、统计待补资料与待整理目录；不改库、不联网、不动文件")


def _ck_status() -> dict:
    """体检状态 (图库健康条与设置页共用同一份口径)。

    state: never=尚未检查 / running=正在检查 / ok=未发现异常 /
           issues=有待处理项 / incomplete=检查未完成。
    失败或中断优先于「尚未检查」: 首次失败没有上次完成时间, 但必须显示未完成与原因;
    曾经成功过则保留最近一次成功完成时间, 当前失败另行显示。"""
    rep = _check_state.get("report") or {}
    running = _check_state.get("running")
    last = _check_state.get("last_run") or {}
    last_ok = last.get("ok")
    errors = [str(x) for x in (last.get("errors") or []) if str(x).strip()]
    interrupted = None
    if not running and last_ok is not False:
        try:
            interrupted = next(
                (x for x in _journal_pending()
                 if str(x.get("key") or "").startswith("check")), None)
        except Exception:
            interrupted = None
    if not interrupted and last_ok is False:
        pass
    sus = len(rep.get("suspicious") or [])
    todo = len(rep.get("todos") or [])
    if running:
        state, text = "running", f"正在检查：{_check_title(running)}"
    elif last_ok is False or interrupted:
        state, text = "incomplete", "检查未完成"
    elif not rep:
        state, text = "never", "尚未检查"
    elif sus + todo == 0:
        state, text = "ok", "未发现异常"
    else:
        state, text = "issues", f"有待处理项 {sus + todo}"
    failed_at = ""
    if last_ok is False:
        failed_at = str(last.get("at") or "")
    elif interrupted:
        failed_at = str(interrupted.get("updated_at") or "")
        if not errors:
            errors = [str(interrupted.get("note") or "上次检查被中断，可重新检查")]
    success = _check_state.get("last_success") or {}
    success_at = str(success.get("at") or "")
    if not success_at and rep and rep.get("run_ok", True) is not False:
        success_at = str(rep.get("time") or "")
    # 第 5 项复验 ①: 本次任务的模式/根目录可用性/扫描范围优先于报告默认值
    last_mode = str(last.get("mode") or "")
    mode = last_mode or str(rep.get("mode") or "")
    if "root_available" in last:
        root_available = bool(last.get("root_available"))
    else:
        root_available = bool(rep.get("root_available", True))
    if "scan_incomplete" in last:
        scan_incomplete = bool(last.get("scan_incomplete"))
    else:
        scan_incomplete = bool(rep.get("scan_incomplete", False))
    return {"state": state, "text": text,
            "suspicious": sus, "todos": todo,
            "last_checked_at": success_at,
            "failed_at": failed_at,
            "error": "；".join(errors)[:300],
            "interrupted": bool(interrupted),
            "running": running, "mode": mode,
            "root_available": root_available,
            "scan_incomplete": scan_incomplete}


# ---------- 任务运行记录 (落盘): 异常中断检测 + 下次启动提示是否继续 ----------
_TASK_JOURNAL_LOCK = threading.Lock()


def _now_str() -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S")


def _journal_path() -> Path:
    """长任务的运行记录。进程被守护线程拦腰砍断时, 记录会停在 running ——
    下次启动据此发现"上次异常中断"并提示是否继续。"""
    return Path(paths.data_root()) / "task_journal.json"


def _journal_read() -> dict:
    try:
        p = _journal_path()
        if p.is_file():
            d = json.loads(p.read_text(encoding="utf-8"))
            return d if isinstance(d, dict) else {}
    except Exception:
        pass
    return {}


def _journal_save(data: dict) -> None:
    try:
        p = _journal_path()
        tmp = p.with_name(p.name + ".tmp")   # 先写临时文件再替换, 断电不会留半截 JSON
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
        tmp.replace(p)
    except Exception:
        pass


def _journal_start(key: str, title: str, resumable: bool = True,
                   steps: "list[str] | None" = None) -> None:
    with _TASK_JOURNAL_LOCK:
        d = _journal_read()
        st = list(steps or [])
        d.setdefault("tasks", {})[key] = {
            "key": key, "title": title, "status": "running",
            "resumable": bool(resumable), "steps": st, "done_steps": [],
            "current": (st[0] if st else None),
            "started_at": _now_str(), "updated_at": _now_str(),
            "progress": {}, "note": "",
        }
        _journal_save(d)


def _journal_write(key: str, status: str, **fields) -> None:
    with _TASK_JOURNAL_LOCK:
        d = _journal_read()
        t = (d.get("tasks") or {}).get(key)
        if not isinstance(t, dict):
            return
        t.update(fields)
        t["status"] = status
        t["updated_at"] = _now_str()
        _journal_save(d)


def _journal_step_done(key: str, step: str, next_step: "str | None" = None) -> None:
    with _TASK_JOURNAL_LOCK:
        d = _journal_read()
        t = (d.get("tasks") or {}).get(key)
        if not isinstance(t, dict):
            return
        done = list(t.get("done_steps") or [])
        if step not in done:
            done.append(step)
        t.update(done_steps=done, current=next_step, updated_at=_now_str())
        _journal_save(d)


def _journal_finish(key: str, ok: bool, note: str = "") -> None:
    _journal_write(key, "done" if ok else "failed", note=str(note or ""),
                   finished_at=_now_str(), progress={})


def _journal_mark_interrupted() -> int:
    """服务启动时调用: 把上次残留的 running 记录标成 interrupted (进程被砍断的痕迹)。"""
    n = 0
    with _TASK_JOURNAL_LOCK:
        d = _journal_read()
        for t in (d.get("tasks") or {}).values():
            if isinstance(t, dict) and t.get("status") == "running":
                t.update(status="interrupted", updated_at=_now_str())
                n += 1
        if n:
            _journal_save(d)
    return n


def _journal_pending() -> "list[dict]":
    """需要用户处理的异常中断任务 (还没被"忽略"掉的), 最近中断的排在前面。"""
    d = _journal_read()
    out = []
    for t in (d.get("tasks") or {}).values():
        if not isinstance(t, dict) or t.get("status") != "interrupted":
            continue
        steps = list(t.get("steps") or [])
        done = list(t.get("done_steps") or [])
        remain = [s for s in steps if s not in done]
        if not remain:
            remain = steps[-1:]   # 中断在最后一步中途: 该步没跑完, 重跑它
        out.append({**t, "remain": remain})
    return sorted(out, key=lambda x: str(x.get("updated_at") or ""), reverse=True)


def _journal_ack(key: str) -> None:
    """用户选择"不继续" → 标记已确认, 不再提示。"""
    _journal_write(key, "acknowledged", note="用户已忽略本次中断")
