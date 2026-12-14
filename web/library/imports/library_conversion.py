"""打开文件目录、查询转换记录及将选中图片转为 JPG。"""
from __future__ import annotations

import os
from pathlib import Path

from flask import jsonify, request

from utils import audit_log, paths, proc
from web.library.imports.library_conversion_files import conversion_owned
from web.library.library_services import LibraryServices


def register(
    app, services: LibraryServices, *,
    _encode_jpg, _image_actual_info, _jpg_convert_targets, _jpg_preview_issue,
    _jpg_preview_take, _recycle_verified_file,
):
    @app.route("/api/library/open-folder", methods=["POST"])
    def api_library_open_folder():
        """在资源管理器中打开图片所在文件夹并定位文件 (文件管理器式管理)。"""
        data = request.get_json(silent=True) or {}
        p = str(data.get("path") or "")
        if not p:
            return jsonify({"status": "error", "msg": "缺少 path"}), 400
        img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"])).resolve()
        f = Path(p)
        # 相对路径 (整理预览 from 等) → 按图库根解析; 含 .. 的会被 parents 校验拦下
        if not f.is_absolute():
            f = (img_root / f).resolve()
        # 安全校验: 只允许打开图库根目录内的文件
        if f != img_root and img_root not in f.parents:
            return jsonify({"status": "error", "msg": "路径不在图库目录内"}), 403
        if f.is_dir():
            target = f
        elif f.is_file():
            target = f
        else:
            # 文件已不存在(被手动删了): 退化为打开图库根目录
            target = img_root
        try:
            if target.is_file():
                # GUI 程序不能带 SW_HIDE, 否则资源管理器窗口会被一起藏起来
                # (接口返回成功但什么都没弹出)。逗号在引号外才是 /select 的正确语法。
                proc.popen(f'explorer /select,"{target}"', hide=False)
            else:
                os.startfile(str(target))
            return jsonify({"status": "ok"})
        except Exception as e:
            return jsonify({"status": "error", "msg": str(e)}), 500

    @app.route("/api/library/page-conversion")
    def api_library_page_conversion():
        """只读: 某页的入库格式与转换来源 (4B-1 验收/页详情用)。

        返回 current_format / file_size_bytes / source_format / source_file_size /
        source_md5 / converted_at / convert_note; 没有转换记录时 converted_at 为空。"""
        aid = str(request.args.get("artwork_id") or "").strip()
        if not aid:
            return jsonify({"status": "error", "error": "缺少作品 ID"}), 400
        try:
            page = int(request.args.get("page_num") or 0)
        except Exception:
            page = 0
        with services.db() as db:
            rec = db.get_page_conversion(aid, page)
        if not rec:
            return jsonify({"status": "error", "error": "页不存在"}), 404
        rec["status"] = "ok"
        rec["converted"] = bool(rec.get("converted_at"))
        img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"]))
        rel = str(rec.get("local_path") or "").replace("\\", "/")
        src = img_root / rel if rel else None
        if src is not None and src.is_file():
            rec.update(_image_actual_info(src))
        else:
            rec.update({"actual_format": None, "frames": 0, "animated": False,
                        "static_png": False, "readable": False,
                        "image_error": "当前文件不存在"})
        return jsonify(rec)

    @app.route("/api/library/convert-to-jpg/preview", methods=["POST"])
    def api_library_convert_to_jpg_preview():
        """按所选质量把当前 PNG 重新编码为 JPG, 只返回大小预览 (不落正式文件)。"""
        data = request.get_json(silent=True) or {}
        aid = str(data.get("artwork_id") or "").strip()
        if not aid:
            return jsonify({"status": "error", "error": "缺少作品 ID"}), 400
        try:
            page = int(data.get("page_num") or 0)
            quality = max(1, min(100, int(data.get("quality") or 85)))
        except Exception:
            return jsonify({"status": "error", "error": "参数无效"}), 400
        rec, src, target_rel, _target, err = _jpg_convert_targets(aid, page)
        if err:
            extra = err[2] if len(err) > 2 else {}
            return jsonify({
                "status": "error", "error": err[0], "stage": "precheck",
                "already_jpg": "已经是 JPG" in err[0],
                "target_conflict": "目标 JPG 已存在" in err[0],
                "pending_recycle": (rec or {}).get("pending_recycle"),
                **extra,
            }), err[1]
        try:
            ident1 = services.jpg_source_identity(src)
        except Exception as e:
            return jsonify({"status": "error",
                            "error": f"读取当前文件失败：{str(e).splitlines()[0]}",
                            "stage": "precheck"}), 500
        tmpdir = services.new_ingest_tmpdir()
        try:
            out = tmpdir / f"{src.stem}.jpg"
            info = _encode_jpg(src, quality, out)
            cur_size = ident1["source_size"]
            new_size = out.stat().st_size
            ident2 = services.jpg_source_identity(src)
            if ident1 != ident2:
                return jsonify({
                    "status": "error",
                    "error": "源文件在预览过程中发生变化，请重新预览",
                    "stage": "source_changed", "source_changed": True,
                }), 409
        except Exception as e:
            return jsonify({"status": "error",
                            "error": f"预览失败：{str(e).splitlines()[0]}",
                            "stage": "preview_failed"}), 500
        finally:
            services.cleanup_ingest_tmpdir(tmpdir)
        token = _jpg_preview_issue(rec, src, target_rel, quality, info, ident2)
        saved = cur_size - new_size
        return jsonify({
            "status": "ok", "quality": quality,
            "preview_id": token,
            "source_md5": ident2["source_md5"],
            "source_size": ident2["source_size"],
            "source_mtime_ns": ident2["source_mtime_ns"],
            "registered_md5": rec.get("md5"),
            "registered_size": rec.get("file_size_bytes"),
            "current_size": cur_size, "jpg_size": new_size,
            "saved_bytes": saved,
            "saved_pct": round(saved * 100.0 / cur_size, 1) if cur_size else 0,
            "width": info["width"], "height": info["height"],
            "has_alpha": info["has_alpha"], "background": info["background"],
            "actual_format": info.get("actual_format"),
            "frames": info.get("frames"),
            "static_png": True,
            "target_rel": target_rel,
            "disk_note": "图库切换后只保留一份 JPG；旧 PNG 会送进系统回收站，"
                         "磁盘空间要等回收站清空后才真正释放。",
            "pending_recycle": rec.get("pending_recycle"),
        })

    @app.route("/api/library/convert-to-jpg", methods=["POST"])
    def api_library_convert_to_jpg():
        """用户确认后把当前 PNG 换成 JPG: 校验新 JPG → 单事务登记 → 回收旧 PNG。"""
        import uuid
        from datetime import datetime
        from utils.hashutil import md5_of
        data = request.get_json(silent=True) or {}
        if not data.get("confirm"):
            return jsonify({"status": "error", "error": "需要用户确认后再切换",
                            "stage": "unconfirmed"}), 400
        aid = str(data.get("artwork_id") or "").strip()
        if not aid:
            return jsonify({"status": "error", "error": "缺少作品 ID"}), 400
        try:
            page = int(data.get("page_num") or 0)
            quality = max(1, min(100, int(data.get("quality") or 85)))
        except Exception:
            return jsonify({"status": "error", "error": "参数无效"}), 400
        rec, src, target_rel, target, err = _jpg_convert_targets(aid, page)
        if err:
            extra = err[2] if len(err) > 2 else {}
            return jsonify({
                "status": "error", "error": err[0], "stage": "precheck",
                "already_jpg": "已经是 JPG" in err[0],
                "target_conflict": "目标 JPG 已存在" in err[0],
                "pending_recycle": (rec or {}).get("pending_recycle"),
                **extra,
            }), err[1]
        # 确认必须以服务端签发、绑定当前页面/质量/源文件身份的预览为准
        token = _jpg_preview_take(str(data.get("preview_id") or ""))
        if not token:
            return jsonify({"status": "error", "stage": "stale_preview",
                            "stale_preview": True,
                            "error": "预览已失效，请重新预览后再确认"}), 409
        old_rel = str(rec.get("local_path") or "").replace("\\", "/")
        old_choice = str(rec.get("format_choice") or "").lower()
        if (token.get("aid") != aid or int(token.get("page") or 0) != page
                or int(token.get("quality") or 0) != quality):
            return jsonify({"status": "error", "stage": "stale_preview",
                            "stale_preview": True,
                            "error": "预览已失效，请重新预览后再确认"}), 409
        if (token.get("rel") != old_rel
                or token.get("target_rel") != target_rel
                or str(token.get("registered_md5") or "") != str(rec.get("md5") or "")
                or str(token.get("registered_size") or "") != str(rec.get("file_size_bytes") or "")
                or str(token.get("format_choice") or "") != old_choice):
            return jsonify({"status": "error", "stage": "registration_changed",
                            "registration_changed": True,
                            "error": "页记录在预览后发生变化，请重新预览"}), 409
        try:
            ident = services.jpg_source_identity(src)
        except Exception as e:
            return jsonify({"status": "error",
                            "error": f"读取当前文件失败：{str(e).splitlines()[0]}",
                            "stage": "precheck"}), 500
        if (ident["source_md5"] != token.get("source_md5")
                or ident["source_size"] != token.get("source_size")
                or ident["source_mtime_ns"] != token.get("source_mtime_ns")):
            return jsonify({"status": "error", "stage": "source_changed",
                            "source_changed": True,
                            "error": "源文件在预览后发生变化，请重新预览"}), 409
        old_size = int(ident["source_size"])
        old_md5 = str(ident["source_md5"])
        candidate = target.parent / f".vixiq-jpg-{uuid.uuid4().hex}.tmp"
        try:
            info = _encode_jpg(src, quality, candidate)
            new_md5 = md5_of(str(candidate))
            new_size = candidate.stat().st_size
            ident_after = services.jpg_source_identity(src)
            if ident_after != ident:
                raise RuntimeError("源文件在编码过程中发生变化")
        except Exception as e:
            try:
                candidate.unlink(missing_ok=True)
            except Exception:
                pass
            actual = _image_actual_info(src)
            if not actual.get("static_png"):
                return jsonify({
                    "status": "error",
                    "error": f"仅支持静态单帧 PNG：{str(e).splitlines()[0]}",
                    "stage": "precheck", "unsupported_format": True,
                    "actual_format": actual.get("actual_format"),
                    "frames": actual.get("frames"),
                }), 409
            stage = ("source_changed" if "发生变化" in str(e)
                     else "encode_failed")
            return jsonify({"status": "error",
                            "error": f"JPG 编码/校验失败：{str(e).splitlines()[0]}",
                            "stage": stage,
                            "source_changed": stage == "source_changed"}), 500
        # 发布本身必须拒绝覆盖: 目标可能在预检后才出现 (含另一同页确认请求)
        if target.exists():
            try:
                candidate.unlink(missing_ok=True)
            except Exception:
                pass
            return jsonify({"status": "error", "stage": "target_conflict",
                            "target_conflict": True,
                            "error": "目标 JPG 已存在，本次未覆盖，请重新预览"}), 409
        try:
            os.rename(str(candidate), str(target))   # Windows 目标存在会抛 FileExistsError
        except FileExistsError:
            try:
                candidate.unlink(missing_ok=True)
            except Exception:
                pass
            return jsonify({"status": "error", "stage": "target_conflict",
                            "target_conflict": True,
                            "error": "目标 JPG 已存在，本次未覆盖，请重新预览"}), 409
        except Exception as e:
            try:
                candidate.unlink(missing_ok=True)
            except Exception:
                pass
            return jsonify({"status": "error",
                            "error": f"发布 JPG 失败：{str(e).splitlines()[0]}",
                            "stage": "replace_failed"}), 500
        conv = {
            "source_format": "png", "source_file_size": old_size,
            "source_md5": old_md5,
            "converted_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            "current_format": "jpg", "note": None,
        }
        try:
            with services.db() as db:
                db.store_page_result(
                    aid, page, target_rel, new_md5, new_size,
                    conversion=conv, replace_conversion=True,
                    format_choice="jpg",
                    pending_recycle=old_rel,
                    pending_recycle_md5=old_md5,
                    pending_recycle_size=old_size)
        except Exception as e:
            # 只回退仍能确认由本次任务写入的目标; 被其他请求替换时保留现场
            removed = services.remove_if_identity(target, new_md5, new_size)
            kept = bool(target.is_file() and not removed)
            msg = f"登记失败，当前 PNG 未动：{str(e).splitlines()[0]}"
            if kept:
                msg += "；本次 JPG 未能确认身份，已保留在磁盘"
            return jsonify({"status": "error", "error": msg,
                            "stage": "register_failed",
                            "target_kept": kept}), 500
        # 首次回收也要核对内容身份: 登记后到回收前源路径可能已被另一张 PNG 覆盖
        try:
            now_md5 = md5_of(str(src))
            now_size = src.stat().st_size
        except Exception:
            now_md5, now_size = None, None
        if now_md5 != old_md5 or now_size != old_size:
            recycled, recycle_bad = 0, [f"{old_rel} 已被替换，未回收"]
            changed = True
        else:
            changed = False
            # 取件阶段再按实际取得的那一份校验, 并复核页归属
            try:
                ok, note, changed = _recycle_verified_file(
                    src, old_md5, old_size,
                    owned=lambda: conversion_owned(
                        services.db, aid, page, target, target_rel,
                        new_md5, new_size,
                        pending=old_rel, pending_md5=old_md5))
            except Exception as e:
                ok, note, changed = False, str(e), False
            if ok:
                # ok 且 changed 仅表示原路径出现新文件: 绝不触碰, 也不标记待重试
                recycled, recycle_bad = 1, []
            else:
                recycled, recycle_bad = 0, [note or "旧 PNG 回收失败"]
        if recycle_bad:
            audit_log.record("edit", "转为 JPG",
                             f"#{aid} p{page} 已换为 JPG（{old_size} → {new_size} 字节），"
                             f"旧 PNG 回收失败：{len(recycle_bad)} 个", 1, ids=[aid])
            return jsonify({
                "status": "ok", "new_rel": target_rel, "old_rel": old_rel,
                "current_size": old_size, "new_size": new_size,
                "saved_bytes": old_size - new_size, "quality": quality,
                "recycled": recycled, "recycle_failed": recycle_bad,
                "retry_recycle": True, "pending_recycle": old_rel,
                "pending_recycle_md5": old_md5,
                "disk_note": ("旧图回收失败，文件或页登记已变化，请核对原图和 JPG。"
                              if changed else
                              "新 JPG 已生效；旧 PNG 仍在磁盘，可在页详情重试回收。"),
            })
        disk_note = "图库已只保留一份 JPG；旧 PNG 在系统回收站，" \
                    "清空回收站后磁盘空间才真正释放。"
        if changed:
            disk_note = "旧 PNG 已回收，原路径出现的新文件已保留。"
        cleared = None
        try:
            with services.db() as db:
                cleared = db.clear_pending_recycle_if(
                    aid, page, old_rel, old_md5,
                    expected_local=target_rel)
        except Exception:
            cleared = None
        if cleared is None or cleared == 0:
            disk_note += "待回收标记未能确认清除，请刷新页详情核对。"
        audit_log.record("edit", "转为 JPG",
                         f"#{aid} p{page} 已换为 JPG（{old_size} → {new_size} 字节），"
                         f"旧 PNG 已送回收站", 1, ids=[aid])
        return jsonify({
            "status": "ok", "new_rel": target_rel, "old_rel": old_rel,
            "current_size": old_size, "new_size": new_size,
            "saved_bytes": old_size - new_size, "quality": quality,
            "recycled": recycled, "recycle_failed": [],
            "retry_recycle": False,
            "disk_note": disk_note,
        })

    @app.route("/api/library/convert-to-jpg/retry-recycle", methods=["POST"])
    def api_library_convert_to_jpg_retry_recycle():
        """重试把转 JPG 后遗留的旧 PNG 送进系统回收站。"""
        data = request.get_json(silent=True) or {}
        aid = str(data.get("artwork_id") or "").strip()
        try:
            page = int(data.get("page_num") or 0)
        except Exception:
            page = 0
        if not aid:
            return jsonify({"status": "error", "error": "缺少作品 ID"}), 400
        from utils.hashutil import md5_of
        with services.db() as db:
            rec = db.get_page_conversion(aid, page)
        if not rec:
            return jsonify({"status": "error", "error": "页不存在"}), 404
        pending = str(rec.get("pending_recycle") or "").replace("\\", "/")
        if not pending:
            return jsonify({"status": "ok", "retried": 0, "pending": False})
        img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"]))
        cur_rel = str(rec.get("local_path") or "").replace("\\", "/")

        def _clear_pending():
            """只清仍属于这条记录的待处理状态, 不误清后来任务。"""
            try:
                with services.db() as db2:
                    db2.clear_pending_recycle_if(
                        aid, page, pending,
                        str(rec.get("pending_recycle_md5") or ""),
                        expected_local=cur_rel)
            except Exception:
                pass

        # 同页当前文件任何情况下都不能进入回收重试
        if pending == cur_rel:
            _clear_pending()
            return jsonify({"status": "error", "stage": "current_is_pending",
                            "error": "旧 PNG 路径与当前文件相同，已取消回收",
                            "pending": False}), 409
        # 只处理仍是「用户已选择 JPG」的页; 当前 JPG 必须仍在
        fmt_choice = str(rec.get("format_choice") or "").lower()
        if fmt_choice != "jpg":
            # 「入库自动转 PNG」遗留的原件清理: 当前必须是仍匹配登记的 PNG
            from core.image_format import actual_format_info
            cur = img_root / cur_rel
            if not cur.is_file():
                return jsonify({"status": "error", "stage": "current_missing",
                                "error": "当前 PNG 缺失，先恢复后再回收原件",
                                "pending": True}), 409
            if str(actual_format_info(cur).get("actual_format") or "").lower() != "png":
                return jsonify({"status": "error", "stage": "page_state_changed",
                                "error": "当前文件已不是 PNG，未回收原件",
                                "pending": True}), 409
            exp_cur = str(rec.get("md5") or "")
            if exp_cur and md5_of(str(cur)) != exp_cur:
                return jsonify({"status": "error", "stage": "current_changed",
                                "error": "当前 PNG 已被替换，未回收原件",
                                "pending": True}), 409
            src = img_root / pending
            if not src.is_file():
                _clear_pending()
                return jsonify({"status": "ok", "retried": 0, "pending": False})
            expected_md5 = str(rec.get("pending_recycle_md5") or "")
            expected_size = rec.get("pending_recycle_size")
            if not expected_md5:
                _clear_pending()
                return jsonify({"status": "error", "stage": "pending_unknown",
                                "error": "缺少原件指纹，已取消自动回收",
                                "pending": False}), 409
            # 页归属与待处理状态绑定: 取件前、回收前、回收后都按最新读数复核
            def _owned_now() -> "tuple[bool, str]":
                try:
                    with services.db() as db2:
                        now = db2.get_page_conversion(aid, page)
                except Exception as e:
                    return False, f"页归属复核失败：{str(e).splitlines()[0]}"
                if (not now
                        or str(now.get("local_path") or "").replace("\\", "/") != cur_rel
                        or str(now.get("pending_recycle") or "").replace("\\", "/") != pending
                        or str(now.get("pending_recycle_md5") or "") != expected_md5):
                    return False, "页归属已变化，未回收原件"
                return True, ""

            ok, why = _owned_now()
            if not ok:
                return jsonify({"status": "error", "stage": "page_state_changed",
                                "error": why, "pending": True}), 409
            ok, note, changed = _recycle_verified_file(
                src, expected_md5, expected_size, owned=_owned_now)
            if not ok:
                stage = "page_state_changed" if "页归属" in note else "recycle_failed"
                return jsonify({"status": "error", "stage": stage,
                                "error": note,
                                "pending": True}), (409 if stage == "page_state_changed"
                                                    else 500)
            try:
                with services.db() as db2:
                    cleared = db2.clear_pending_recycle_if(
                        aid, page, pending, expected_md5,
                        expected_local=cur_rel)
            except Exception:
                cleared = 0
            if not cleared:
                return jsonify({"status": "error", "stage": "page_state_changed",
                                "error": "待处理状态已被其他任务更新，未清除",
                                "pending": True}), 409
            audit_log.record("edit", "重试回收入库原件",
                             f"#{aid} p{page} 原件已送回收站", 1, ids=[aid])
            return jsonify({"status": "ok", "retried": 1,
                            "pending": False, "changed": changed,
                            "note": note or None})
        cur_fmt = str(rec.get("current_format")
                      or Path(cur_rel).suffix.lstrip(".")).lower()
        if cur_fmt not in ("jpg", "jpeg") \
                or Path(cur_rel).suffix.lower() not in (".jpg", ".jpeg"):
            return jsonify({"status": "error", "stage": "page_state_changed",
                            "error": "页已不是 JPG 选择，未回收旧 PNG",
                            "pending": True}), 409
        cur = img_root / cur_rel
        if not cur.is_file():
            return jsonify({"status": "error", "stage": "current_missing",
                            "error": "当前 JPG 缺失，先恢复或重新同步后再回收旧 PNG",
                            "pending": True}), 409
        src = img_root / pending
        if not src.is_file():
            _clear_pending()
            return jsonify({"status": "ok", "retried": 0, "pending": False})
        expected_md5 = str(rec.get("pending_recycle_md5")
                           or rec.get("source_md5") or "")
        expected_size = rec.get("pending_recycle_size")
        if expected_size is None:
            expected_size = rec.get("source_file_size")
        if not expected_md5:
            _clear_pending()
            return jsonify({"status": "error", "stage": "pending_unknown",
                            "error": "缺少旧 PNG 指纹，已取消自动回收",
                            "pending": False}), 409
        actual_size = src.stat().st_size
        if md5_of(str(src)) != expected_md5 \
                or (expected_size is not None and actual_size != int(expected_size)):
            # 原路径被另一张 PNG 覆盖: 保留新文件并报告, 本次绝不回收
            _clear_pending()
            return jsonify({"status": "error", "stage": "content_changed",
                            "content_changed": True, "path": pending,
                            "error": "旧 PNG 已被替换，本次未回收，文件已保留",
                            "pending": False}), 409
        try:
            ok, note, changed = _recycle_verified_file(
                src, expected_md5, expected_size,
                owned=lambda: conversion_owned(
                    services.db, aid, page, img_root / cur_rel, cur_rel,
                    rec.get('md5'), rec.get('file_size_bytes'),
                    pending=pending,
                    pending_md5=rec.get('pending_recycle_md5')))
        except Exception as e:
            ok, note, changed = False, str(e), False
        if not ok:
            _note = note or "旧 PNG 回收失败"
            return jsonify({"status": "error", "stage": "recycle_failed",
                            "error": _note, "recycle_failed": [_note],
                            "pending": True}), 500
        # ok 且 changed 仅表示原路径出现新文件: 绝不触碰, 也不标记待重试
        _clear_pending()
        audit_log.record("edit", "重试回收旧 PNG",
                         f"#{aid} p{page} 旧 PNG 已送回收站", 1, ids=[aid])
        return jsonify({"status": "ok", "retried": 1, "pending": False})
