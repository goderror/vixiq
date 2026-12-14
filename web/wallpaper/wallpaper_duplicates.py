"""壁纸重复检测相关路由（由 web/server.py 精确搬迁）。"""

from __future__ import annotations
from pathlib import Path

import threading
import time
import uuid
from flask import jsonify, request
from utils import paths, audit_log
from web.wallpaper.wallpaper_state import _WALL_DUPES, _WALL_DUPES_LOCK, _WALL_OP_LOCK
from web.wallpaper.wallpaper_services import WallpaperServices, register_library_entry_for


def register(app, services: WallpaperServices):
    # ---------------- 🧹 壁纸副本清理 (「省空间」) ----------------
    @app.route("/api/wallpaper/dupes")
    def api_wallpaper_dupes():
        """上一次「扫副本」的状态与结果 (只读)。

        status: ``idle`` 还没扫过 / ``scanning`` 正在扫 / ``done`` / ``error``。
        ``stage``: 核对壁纸夹与图库索引 → 扫描壁纸; ``done/total/current`` 就是进度。
        """
        with _WALL_DUPES_LOCK:
            return jsonify(dict(_WALL_DUPES))

    @app.route("/api/wallpaper/dupes/scan", methods=["POST"])
    def api_wallpaper_dupes_scan():
        """扫壁纸夹里与库内页 MD5 一致的副本 (后台跑, 立刻返回)。

        7.4 GB 全量算指纹要几十秒, 放在请求里等不起 —— 进度与结果看 ``GET /api/wallpaper/dupes``。
        第二次点会直接复用 (同一时间只跑一个扫描)。
        """
        cur = services.wallpaper_file()
        if cur is None:
            return jsonify({"status": "error", "msg": "读不到当前壁纸路径"}), 400
        scan_id = uuid.uuid4().hex
        with _WALL_DUPES_LOCK:
            if _WALL_DUPES["status"] == "scanning":
                return jsonify({"status": "ok", "already": True,
                                "task": dict(_WALL_DUPES)})
            _WALL_DUPES.update({"status": "scanning",
                                "stage": "核对壁纸夹与图库索引",
                                "done": 0, "total": 0, "current": "",
                                "error": "", "scan_id": scan_id, "result": None})
            started = dict(_WALL_DUPES)
        wall_dir = services.candidates_dir(cur)      # 用户指定的壁纸夹优先, 没配才是当前壁纸所在文件夹

        def _task():
            try:
                def _prog(done, total, name):
                    # 候选数出来前是「核对壁纸夹与图库索引」, 之后按文件推进
                    stage = ("扫描壁纸" if int(total or 0) > 0
                             else "核对壁纸夹与图库索引")
                    with _WALL_DUPES_LOCK:
                        _WALL_DUPES.update({"stage": stage,
                                            "done": int(done or 0),
                                            "total": int(total or 0),
                                            "current": name or ""})

                res = services.find_dupes(wall_dir, services.db, progress_cb=_prog)
            except Exception as e:
                with _WALL_DUPES_LOCK:
                    _WALL_DUPES.update({"status": "error", "stage": "",
                                        "error": str(e), "current": ""})
                return
            res["scan_id"] = scan_id
            with _WALL_DUPES_LOCK:
                _WALL_DUPES.update({"status": "done", "stage": "",
                                    "at": time.time(), "current": "",
                                    "scan_id": scan_id, "result": res})

        try:
            threading.Thread(target=_task, daemon=True, name="wall-dupes").start()
        except Exception as e:
            # 线程都没起来 (资源耗尽/被安全软件拦): 不能把状态留在 scanning,
            # 否则下一次 POST 会一直返回 already, 用户永远无法重试。
            msg = f"无法启动扫描线程：{type(e).__name__}: {e}"
            with _WALL_DUPES_LOCK:
                _WALL_DUPES.update({"status": "error", "stage": "",
                                    "error": msg, "current": ""})
            return jsonify({"status": "error", "msg": msg}), 500
        return jsonify({"status": "ok", "task": started})

    @app.route("/api/wallpaper/dupes/recycle", methods=["POST"])
    def api_wallpaper_dupes_recycle():
        # 与设为壁纸共用保护: 回收进入系统操作后, 换图入口不能把目标设成当前壁纸
        with _WALL_OP_LOCK:
            return _wallpaper_dupes_recycle_body()

    def _wallpaper_dupes_recycle_body():
        """把扫描确认过的副本送进 **Windows 电脑回收站** (可还原)。

        扫描只产生候选; 真正回收前逐项复核 (2026-11-29 P0-2):
          ① 扫描目录仍等于当前壁纸夹, 换过目录就整体拒绝;
          ② 只接受**本次扫描结果里的相对文件名**, 解析后仍落在当前壁纸夹内;
          ③ 文件大小和内容 MD5 必须仍与扫描记录一致 (防同名替换);
          ④ 对应的保留原图必须仍存在; 当前桌面壁纸一律拒绝;
          ⑤ 未通过项逐项说明, 只回收通过项 (允许部分成功)。
        """
        data = request.get_json(silent=True) or {}
        names = list(dict.fromkeys(
            str(n) for n in (data.get("names") or []) if str(n or "").strip()))
        if not names:
            return jsonify({"status": "error", "msg": "没有勾选任何一项"}), 400
        # 确认必须绑定具体扫描批次与**本次显示**的候选身份 (2026-11-29 P0-2):
        # 只发文件名时, 另一轮扫描产生的同名新条目会被旧确认误处理。
        scan_id = str(data.get("scan_id") or "").strip()
        if not scan_id:
            return jsonify({"status": "error", "stale": True,
                            "msg": "确认已过期，请重新扫描并核对候选"}), 409
        req_items = {}
        for raw in (data.get("items") or []):
            if isinstance(raw, dict):
                nm = str(raw.get("name") or "").strip()
                if nm:
                    req_items[nm] = raw
        if not req_items:
            return jsonify({"status": "error", "stale": True,
                            "msg": "确认信息缺少候选身份，请重新核对"}), 409
        with _WALL_DUPES_LOCK:
            snap = dict(_WALL_DUPES)
        if snap.get("status") == "scanning":
            return jsonify({"status": "error",
                            "msg": "副本扫描进行中，请结束后再清理"}), 409
        res = snap.get("result")
        if not isinstance(res, dict) or not res.get("items"):
            return jsonify({"status": "error",
                            "msg": "还没有可清理的扫描结果，请先扫描副本"}), 400
        if str(snap.get("scan_id") or res.get("scan_id") or "") != scan_id:
            return jsonify({"status": "error", "stale": True,
                            "msg": "扫描结果已更新，请重新核对候选后再清理"}), 409
        cur = services.wallpaper_file()
        if cur is None:
            return jsonify({"status": "error",
                            "msg": "读不到当前桌面壁纸状态，无法确认保护，未回收任何文件"}), 409
        try:
            current = Path(cur).resolve()
        except OSError:
            return jsonify({"status": "error",
                            "msg": "当前桌面壁纸路径无法解析，无法确认保护，未回收任何文件"}), 409
        wall_dir = services.candidates_dir(cur)
        if wall_dir is None:
            return jsonify({"status": "error", "msg": "读不到壁纸夹，不能清理副本"}), 400
        wall_dir = wall_dir.resolve()
        try:
            scan_dir = Path(str(res.get("dir") or "")).resolve()
        except OSError:
            scan_dir = None
        if not scan_dir or scan_dir != wall_dir:
            return jsonify({"status": "error",
                            "msg": "壁纸夹在扫描后发生变化，请重新扫描副本"}), 409
        img_root = Path(paths.user_data(services.get_config()["paths"].get("img_subdir") or "img")).resolve()
        by_name = {}
        for it in res.get("items") or []:
            nm = str(it.get("name") or "")
            if nm:
                by_name[nm] = it
        from core.wallpaper_trace import file_md5 as _file_md5
        targets, refused, refused_names = [], [], []

        def _deny(name: str, reason: str) -> None:
            refused.append(f"{name}：{reason}")
            refused_names.append(name)

        for n in names:
            req = req_items.get(n)
            if req is None:
                _deny(n, "确认信息缺少该候选身份，请重新核对")
                continue
            it = by_name.get(n)
            if it is None:
                _deny(n, "不在本次扫描结果里，请重新扫描")
                continue
            # 用户确认的是界面上那一份候选; 扫描条目的身份变了就不再处理
            try:
                req_size = int(req.get("size"))
            except (TypeError, ValueError):
                req_size = -1
            if (req_size != int(it.get("size") or 0)
                    or str(req.get("md5") or "") != str(it.get("md5") or "")):
                _deny(n, "候选身份与当前扫描不一致，请重新核对")
                continue
            p = Path(n)
            if p.is_absolute() or p.drive or len(p.parts) != 1:
                _deny(n, "只接受壁纸夹里的文件名")
                continue
            try:
                abs_f = (wall_dir / p).resolve()
            except Exception:
                _deny(n, "路径解析失败")
                continue
            if abs_f.parent != wall_dir:
                _deny(n, "不在当前壁纸夹内")
                continue
            if abs_f == img_root or img_root in abs_f.parents:
                _deny(n, "这是图库里的文件，请在图库里删除")
                continue
            if abs_f == current:
                _deny(n, "是当前桌面壁纸，请先切换后再清理")
                continue
            try:
                if not abs_f.is_file():
                    _deny(n, "文件已不在")
                    continue
                size_now = int(abs_f.stat().st_size)
            except OSError:
                _deny(n, "文件已读不到")
                continue
            want_size = int(it.get("size") or 0)
            want_md5 = str(it.get("md5") or "")
            if want_size and size_now != want_size:
                _deny(n, "扫描后文件大小已变化")
                continue
            if not want_md5:
                _deny(n, "扫描记录缺少指纹，无法复核")
                continue
            if _file_md5(abs_f) != want_md5:
                _deny(n, "扫描后文件内容已变化")
                continue
            rel = str(it.get("rel") or "").replace("\\", "/")
            if not rel:
                _deny(n, "扫描记录缺少保留的图库原图")
                continue
            try:
                orig = (img_root / rel).resolve()
            except OSError:
                orig = None
            if orig is None or not orig.is_file():
                _deny(n, "对应的图库原图已不在，未回收")
                continue
            try:
                orig_size = int(orig.stat().st_size)
            except OSError:
                _deny(n, "对应的图库原图已读不到，未回收")
                continue
            if orig_size != want_size or _file_md5(orig) != want_md5:
                _deny(n, "对应的图库原图已变化，未回收")
                continue
            # 候选与保留原图作为同一条记录进入最终保护与实际提交
            targets.append((n, abs_f, it, size_now, orig, orig_size))
        if not targets:
            return jsonify({"status": "error",
                            "msg": "没有一项可以清理：" + "；".join(refused[:5]),
                            "refused": refused, "refused_names": refused_names}), 400
        # 执行临界点再核对一次当前桌面与候选身份: 计算指纹期间可能刚好把某个候选
        # 设成桌面壁纸, 或在验证通过后被同名替换。读不到当前状态时整体不回收。
        try:
            cur2 = services.wallpaper_file()
        except Exception:
            cur2 = None
        if cur2 is None:
            return jsonify({"status": "error", "refused": refused,
                            "refused_names": refused_names,
                            "msg": "读不到当前桌面壁纸状态，无法确认保护，未回收任何文件"}), 409
        try:
            current2 = Path(cur2).resolve()
        except OSError:
            return jsonify({"status": "error", "refused": refused,
                            "refused_names": refused_names,
                            "msg": "当前桌面壁纸路径无法解析，无法确认保护，未回收任何文件"}), 409
        final_targets = []
        for n, abs_f, it, size_now, orig, orig_size in targets:
            if abs_f == current2:
                _deny(n, "复核期间成为当前桌面壁纸，已跳过")
                continue
            try:
                if not abs_f.is_file():
                    _deny(n, "复核期间文件已不在，已跳过")
                    continue
                if int(abs_f.stat().st_size) != int(it.get("size") or 0):
                    _deny(n, "复核期间文件大小已变化，已跳过")
                    continue
            except OSError:
                _deny(n, "复核期间文件已读不到，已跳过")
                continue
            if _file_md5(abs_f) != str(it.get("md5") or ""):
                _deny(n, "复核期间文件内容已变化，已跳过")
                continue
            # 保留原图也必须仍是已核验的同一版本, 不能用「还在」代替
            try:
                if not orig.is_file():
                    _deny(n, "复核期间图库原图已不在，已跳过")
                    continue
                if int(orig.stat().st_size) != orig_size:
                    _deny(n, "复核期间图库原图大小已变化，已跳过")
                    continue
            except OSError:
                _deny(n, "复核期间图库原图已读不到，已跳过")
                continue
            if _file_md5(orig) != str(it.get("md5") or ""):
                _deny(n, "复核期间图库原图内容已变化，已跳过")
                continue
            final_targets.append((n, abs_f, it, size_now, orig, orig_size))
        if not final_targets:
            return jsonify({"status": "error", "refused": refused,
                            "refused_names": refused_names,
                            "msg": "没有一项可以清理：" + "；".join(refused[:5])}), 409
        # 完成所有耗时校验后、真正提交回收前再读一次当前壁纸:
        # 最后一轮 MD5 期间可能刚好把某个候选切成桌面壁纸。
        try:
            cur3 = services.wallpaper_file()
        except Exception:
            cur3 = None
        if cur3 is None:
            return jsonify({"status": "error", "refused": refused,
                            "refused_names": refused_names,
                            "msg": "读不到当前桌面壁纸状态，无法确认保护，未回收任何文件"}), 409
        try:
            current3 = Path(cur3).resolve()
        except OSError:
            return jsonify({"status": "error", "refused": refused,
                            "refused_names": refused_names,
                            "msg": "当前桌面壁纸路径无法解析，无法确认保护，未回收任何文件"}), 409
        dispatch_targets = []
        for rec in final_targets:
            if rec[1] == current3:
                _deny(rec[0], "最终提交前成为当前桌面壁纸，已跳过")
                continue
            dispatch_targets.append(rec)
        if not dispatch_targets:
            return jsonify({"status": "error", "refused": refused,
                            "refused_names": refused_names,
                            "msg": "没有一项可以清理：" + "；".join(refused[:5])}), 409
        targets = dispatch_targets
        n_ok, bad = services.recycle_files([str(r[1]) for r in targets])
        bad_set = set(bad)
        gone = [(r[0], r[2], r[3]) for r in targets if str(r[1]) not in bad_set]
        freed = sum(sz for _n, _it, sz in gone)
        gone_names = {n for n, _it, _sz in gone}
        # 只更新本次实际处理的那一轮扫描; 期间完成了新一轮就让它保持原样
        with _WALL_DUPES_LOCK:
            res_now = _WALL_DUPES.get("result")
            if (res_now is res
                    and str(_WALL_DUPES.get("scan_id") or "") == scan_id
                    and isinstance(res_now, dict) and res_now.get("items")):
                keep = [it for it in res_now["items"] if it.get("name") not in gone_names]
                res_now["bytes"] = sum(int(it.get("size") or 0) for it in keep)
                res_now["count"] = len(keep)
                res_now["items"] = keep
        # 删掉的是「与图库字节一致的副本」→ 图库原图仍在, 作为壁纸库条目补登记
        # (backfilled=1: 只参与壁纸库统计, 不进「最近设置」)。
        try:
            img_root_db = Path(paths.user_data(services.get_config()["paths"].get("img_subdir") or "img"))
            with services.db() as _db3:
                for _n, it, _sz in gone:
                    aid = str(it.get("artwork_id") or "")
                    rel = str(it.get("rel") or "").replace("\\", "/")
                    if not aid or not rel:
                        continue
                    fp = img_root_db / rel
                    try:
                        if not fp.is_file():
                            continue
                    except OSError:
                        continue
                    _db3.record_wallpaper_usage(aid, it.get("page_num"), str(fp),
                                                "library", backfilled=True)
                    register_library_entry_for(services, _db3, aid, it.get("page_num"), fp)
        except Exception:
            pass
        try:
            audit_log.record("delete", "清理壁纸副本",
                             f"把 {n_ok} 个与图库字节一致的壁纸副本送进电脑回收站"
                             f"（可还原）；释放 {freed / 1048576:.1f} MB")
        except Exception:
            pass
        failed_names = [r[0] for r in targets if str(r[1]) in bad_set]
        return jsonify({"status": "ok", "recycled": n_ok, "freed": freed,
                        "refused": refused, "refused_names": refused_names,
                        "failed": bad, "failed_names": failed_names})
