"""图库统计、检索、列表、磁盘同步、筛选，以及作品下载与作者队列状态查询。"""
from __future__ import annotations

import sqlite3
from pathlib import Path

from flask import jsonify, request

from utils import paths
from web.library.maintenance import library_reconcile
from web.library.library_services import LibraryServices


def register_stats(app, services: LibraryServices):
    @app.route("/api/library/stats")
    def api_library_stats():
        with services.db() as db:
            stats = db.stats_overview()
            stats["missing_metadata"] = db.count_missing_metadata()
            return jsonify(stats)

    @app.route("/api/library/breakdown")
    def api_library_breakdown():
        """统计页分布数据: 作品来源/作者状态/作品类型/R18 各维度聚合(按作品数)。"""
        with services.db() as db:
            return jsonify(db.stats_breakdown())


def register_search(app, services: LibraryServices, *, _lib_items):
    @app.route("/api/library/recent")
    def api_library_recent():
        limit = int(request.args.get("limit", 200))
        with services.db() as db:
            return jsonify({"items": _lib_items(
                db.list_recent_artworks(limit=limit),
                name_fallback=db.queue_author_names())})

    @app.route("/api/library/search")
    def api_library_search():
        q = request.args.get("q", "").strip()
        with services.db() as db:
            return jsonify({"items": _lib_items(
                db.search_artworks(q, limit=200),
                name_fallback=db.queue_author_names())})

    @app.route("/api/library/missing")
    def api_library_missing():
        with services.db() as db:
            return jsonify({"count": db.count_missing_metadata()})


def register_listing(
    app, services: LibraryServices, *,
    _auto_png_convert_new_disk_files, _lib_items, _lib_pages, _reconcile_to_json,
    _with_dl_state,
):
    @app.route("/api/library/items")
    def api_library_items():
        """图库通用查询: 筛选(q/类型/R18/作者/标签/缺元数据/缺文件) + 排序 + 分页。

        view=artwork (默认): 一个作品一行, 附带 pages(库内页清单);
        view=image: 一张图片一行 (pages 有本地文件的页), 图片视图用。"""
        args = request.args
        only_missing_file = args.get("file_missing", "") == "1"
        view = args.get("view", "artwork")
        # 「缺失文件」筛选时强制重扫对账, 保证结果即时准确
        missing_set = set(services.cached_reconcile(
            force=only_missing_file, write=False).missing_ids or [])
        file_missing_ids = missing_set if only_missing_file else None
        common = dict(
            q=args.get("q", ""),
            illust_type=args.get("type", ""),
            is_r18=args.get("r18", ""),
            # 「AI 作品」筛选  '2' 只看 AI / '0' 只看非 AI / 空 = 全部
            ai=args.get("ai", ""),
            author_id=args.get("author_id", "") or None,
            author_ids=[x.strip() for x in (args.get("author_ids", "") or "").split(",")
                        if x.strip()] or None,
            tag=args.get("tag", "") or None,
            tag_category=args.get("tag_category", "") or None,
            missing=args.get("missing", "") == "1",
            deleted=args.get("deleted", "") == "1",
            author_status=args.get("status", "") or None,
            source=args.get("source", "") or None,
            # 「仅查看该作品」 精确 ID 硬过滤, 覆盖其他条件
            only_aid=args.get("only", "") or None,
        )
        with services.db() as db:
            if view == "image":
                items = db.list_images(
                    **common, file_missing_ids=file_missing_ids, sort=args.get("sort", "date"),
                    order=args.get("order", "desc"),
                    limit=int(args.get("limit", 200)),
                    offset=int(args.get("offset", 0)),
                )
                name_fallback = db.queue_author_names()
                counts = db.count_images_filtered(**common, file_missing_ids=file_missing_ids, summary=True)
                total = counts["images"]
                return jsonify({
                    "items": _with_dl_state(db, _lib_pages(items, name_fallback)),
                    "total": total, "counts": counts, "view": "image",
                })
            items = db.list_artworks(
                **common, sort=args.get("sort", "date"),
                order=args.get("order", "desc"),
                limit=int(args.get("limit", 200)),
                offset=int(args.get("offset", 0)),
                file_missing_ids=file_missing_ids,
            )
            ids = [str(r["artwork_id"]) for r in items]
            local_map = db.get_first_local_paths(ids)
            page_info = db.get_first_page_info(ids)
            page_list = db.get_artwork_page_list(ids)
            name_fallback = db.queue_author_names()
            counts = db.count_artworks_filtered(
                **common, file_missing_ids=file_missing_ids, summary=True,
            )
            total = counts["artworks"]
            return jsonify({
                "items": _with_dl_state(db, _lib_items(
                    items, local_map, missing_set, name_fallback,
                    page_info, db, page_list)),
                "total": total, "counts": counts, "view": "artwork",
            })

    @app.route("/api/library/sync", methods=["POST"])
    def api_library_sync():
        """图库 ↔ 磁盘实时对账 (前端进图库/刷新/手动同步/导入时调用)。

        以磁盘为准扫描: 识别手动删文件后残留的「缺失作品」、空目录、并补入磁盘新文件。
        对账完成后顺带清孤儿对象 (tags/authors/pages 残留), 保证顶部「作者」统计数字
        与实际作品一致——否则手动删完一个作者下全部作品后, authors 表残留行会让
        用户看到"明明没文件了还显示 3 个作者"的幻觉。

        periodic=1: 15s 定时轮询用, TTL 内不强制重扫磁盘 (图库大时全扫一次
        要遍历上千文件, 周期强扫会和图片加载抢磁盘 IO); 扫描不全时也跳过全库维护;
        手动点同步/导入后仍 force 即时对账。
        """
        periodic = request.args.get("periodic", "") == "1"
        img_root = Path(paths.user_data(services.config()["paths"]["img_subdir"]))
        # 手动同步前: 按「入库时自动转为 PNG」只转换尚未登记的新静态图。
        # periodic 轮询与只读扫描不改写文件。
        auto_png_converted = auto_png_failed = 0
        auto_png_errors: "list[dict]" = []
        auto_png_blocked: "list[str]" = []
        if not periodic and img_root.is_dir():
            auto_png_converted, auto_png_failed, auto_png_errors, auto_png_blocked = \
                _auto_png_convert_new_disk_files(img_root)
        rep = (services.cached_reconcile(force=False, write=False) if periodic
               else services.cached_reconcile(force=True, skip_rels=auto_png_blocked))
        # 图库根目录不可访问: 明确告诉前端「图库不可用」, 本轮不产生缺失判定、不写库
        if not getattr(rep, "root_available", True):
            return jsonify({
                "status": "error",
                "error": "图库不可用：磁盘未连接或图库目录无法访问",
                "root_available": False,
                "missing_ids": [], "empty_dirs": [], "corrupt_files": [],
                "scanned_images": 0, "new_pages_linked": 0, "pages_relinked": 0,
                "duplicates": [], "conflicts": [], "pending": [],
                "normalize_pending": [],
                "auto_png_converted": auto_png_converted,
                "auto_png_failed": auto_png_failed,
                "auto_png_errors": auto_png_errors,
                "scan_incomplete": False, "unreadable_dirs": [],
            }), 503
        resp = _reconcile_to_json(rep)
        resp["auto_png_converted"] = auto_png_converted
        resp["auto_png_failed"] = auto_png_failed
        resp["auto_png_errors"] = auto_png_errors
        # 同页多份未登记文件: 自动转换只报告不动文件, 也要出现在冲突列表里
        _seen_conf = set()
        for _e in auto_png_errors:
            _k = _e.get("key")
            if not _k or _k in _seen_conf:
                continue
            _seen_conf.add(_k)
            resp.setdefault("conflicts", []).append({
                "artwork_id": _k[0], "page": _k[1], "registered": "",
                "path": _e.get("name") or "", "reason": _e.get("reason") or "",
            })
        if periodic or not library_reconcile.scan_complete(rep):
            # 15s 定时轮询**只读**: 以前这里每轮都写库 (补作者表 + 清孤儿), 与自检/元数据
            # 补全这类长任务抢写锁 —— SQLite 单写者, 长任务持锁时轮询就报
            # `OperationalError: database is locked` (日志连报 4 次)。
            # 定时轮询本来只为「磁盘↔图库」状态显示, 写操作留给手动同步/导入/自检, 省 IO。
            resp["authors_adopted"] = 0
            resp["orphans_removed"] = 0
            return jsonify(resp)
        try:
            with services.db() as db:
                # 文件夹名「作者名_ID」离线补 authors 表, 图库作者列直接显示名称
                resp["authors_adopted"] = services.adopt_authors_from_folders(db, img_root)
                orph = db.cleanup_orphans() or {}
            resp["orphans_removed"] = sum(int(v) for v in orph.values())
        except sqlite3.OperationalError as e:
            # 后台长任务 (自检/批量下载/元数据补全) 正持写锁时, 手动同步也不该 500:
            # 对账结果照常返回, 只是这轮没写库, 提示用户稍后再点一次即可
            resp["authors_adopted"] = 0
            resp["orphans_removed"] = 0
            resp["write_skipped"] = str(e).splitlines()[0]
        # 磁盘上无 pixiv ID 的其他来源文件 (danbooru/推特/GGAC/贴吧等) 登记入库,
        # 纳入图库统一管理 (title=文件夹/文件名, source 启发式识别)。
        # periodic 轮询不做 (省 IO), 手动同步/导入/对账发现新文件时登记。
        if not periodic and library_reconcile.scan_complete(rep):
            try:
                IMG_EXT = {".jpg", ".jpeg", ".png", ".webp", ".gif",
                           ".bmp", ".tif", ".tiff"}
                _blocked = set(auto_png_blocked)
                disk_rels = [p.relative_to(img_root).as_posix()
                             for p in img_root.rglob("*")
                             if p.is_file() and p.suffix.lower() in IMG_EXT
                             and p.relative_to(img_root).as_posix() not in _blocked]
                with services.db() as db:
                    resp["foreign_registered"] = db.register_foreign_files(
                        db.foreign_unregistered_files(disk_rels),
                        img_root=img_root)
                    # 按文件夹命名 (bili@/twi@/GGAC@ 等) 把「其他来源」细分到具体站点
                    resp["sources_refined"] = db.refresh_foreign_sources()
            except Exception:
                resp["foreign_registered"] = 0
        # 对账发现新入库图片 → 后台联网补标题/标签/作者 (导入即完整, 不等自检)
        if rep.new_pages_linked > 0 or auto_png_converted > 0:
            services.kick_metadata_fill()
        return jsonify(resp)

    @app.route("/api/library/health")
    def api_library_health():
        """深度健康检查: 在普通对账基础上, 额外对每个图片做 PIL 打开校验, 识别损坏文件。"""
        img_root = paths.user_data(services.config()["paths"]["img_subdir"])
        with services.db() as db:
            rep = db.reconcile_output(img_root, verify_corrupt=True, write=False)
        if not getattr(rep, "root_available", True):
            return jsonify({
                "status": "error",
                "error": "图库不可用：磁盘未连接或图库目录无法访问",
                "root_available": False,
            }), 503
        return jsonify(_reconcile_to_json(rep))


def register_facets(app, services: LibraryServices):
    @app.route("/api/library/facets")
    def api_library_facets():
        """分类数据: 全部标签 + 全部作者 + 实际来源 (下拉筛选/分类浏览用)。"""
        with services.db() as db:
            return jsonify({
                "tags": db.list_all_tags(),
                "authors": db.list_authors(),
                "sources": db.list_sources(),
            })


def register_download_status(app, services: LibraryServices):
    @app.route("/api/library/download-status", methods=["GET"])
    def api_library_download_status():
        """批量查作品/作者下载态, 供搜索结果按钮 pixez 式回显:
        ?ids=<作品ID逗号分隔>&author_ids=<作者UID逗号分隔>"""
        ids = [x for x in str(request.args.get("ids") or "").split(",") if x.strip()]
        author_ids = [x for x in str(request.args.get("author_ids") or "").split(",")
                      if x.strip()]
        with services.db() as db:
            return jsonify({
                "works": db.artwork_download_states(ids),
                "authors": db.author_queue_state(author_ids),
            })
