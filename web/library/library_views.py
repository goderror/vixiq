"""组装图库列表、分页数据、下载标记和作品标签。"""

from __future__ import annotations

from pathlib import Path

from utils import paths

from web.media import thumb_cache

_ABS_PATH_CACHE: "dict[tuple[Path, str], Path]" = {}
_ABS_PATH_CACHE_MAX = 40000


def _abs_path(img_root: Path, rel: str) -> Path:
    """(img_root / rel).resolve() 结果缓存: 图库一次响应要 resolve 200+ 次,
    Windows realpath(GetFinalPathName) 单次 ~0.2ms, 缓存后按 (img_root, rel) 命中零成本。
    key 必须含 img_root: 同一 rel 在两个图库根下是不同文件, 只按 rel 会串根;
    resolve 只是路径规范化, 同 (img_root, rel) 结果不变即不重复计算。"""
    key = (img_root, rel)
    v = _ABS_PATH_CACHE.get(key)
    if v is None:
        v = (img_root / rel).resolve()
        if len(_ABS_PATH_CACHE) > _ABS_PATH_CACHE_MAX:
            _ABS_PATH_CACHE.clear()
        _ABS_PATH_CACHE[key] = v
    return v


def with_dl_state(db, items: list[dict]) -> list[dict]:
    """给图库条目补 dl_state (与搜索结果 _attach_local_status 同一套语义)。

    为什么非有不可 (「删一个作品, 整个列表的按钮都闪一下」):
    图库条目不带 dl_state 时, 卡片上的「加入下载」按钮一律按默认样式渲染, 再由前端
    decorateCartButtons 异步请求改成「✔ 已下载 / ⏳ 已在下载列表」—— 于是每次列表重画
    都会闪一遍(而删除会让列表连刷两次, 所以特别明显)。带上 dl_state 后首屏就是终态。
    """
    ids = sorted({str(x.get("artwork_id")) for x in items if x.get("artwork_id")})
    if not ids:
        return items
    try:
        states = db.artwork_download_states(ids)
    except Exception:
        return items                 # 状态查询失败不影响列表本身
    for x in items:
        x["dl_state"] = states.get(str(x.get("artwork_id")), "none")
    return items


def lib_items(rows: list[dict], local_map: "dict[str, str] | None" = None,
               missing_set: "set[str] | None" = None,
               name_fallback: "dict[str, str] | None" = None,
               page_info: "dict[str, dict] | None" = None,
               db=None,
               page_list: "dict[str, list[dict]] | None" = None,
    *,
    get_config,
    local_img_url,
) -> list[dict]:
    """DB 行 → 前端网格需要的字段。

    - 缩略图「本地优先」: 作品有本地已下载文件就用 /api/local-img 直读本地,
      秒开且不受 pixiv 防盗链影响; 无本地文件才回退远端 thumb_url。
    - 附带 file_missing: 该作品在磁盘上已无任何文件(曾下载但被手动删了)。
    - 附带 local_path / local_dir: 首图绝对路径与所在文件夹(文件管理器式展示,
      前端可点击在资源管理器中定位)。
    - 附带 file_size / width / height: 首图文件字节数与原始宽高(卡片/大图显示用)。
      优先用 pages 表记录, 缺失时惰性读原图 header 并回填 DB (db 提供时)。
    - 附带 pages: 该作品库内页清单 (作品视图显示「原 N 页/库内哪几张」+ Lightbox 翻页)。
    - name_fallback: author_id→author_name 兜底(反搜归档作品 authors 表可能无名)。
    """
    img_root = Path(paths.user_data(get_config()["paths"]["img_subdir"]))
    local_map = local_map or {}
    missing_set = missing_set or set()
    page_info = page_info or {}
    pending_dim: "list[tuple[str, int, int, int]]" = []   # 缺尺寸 → 回填 DB
    out = []
    for d in rows:
        d = dict(d)
        aid = str(d["artwork_id"])
        d["pixiv_url"] = f"https://www.pixiv.net/artworks/{aid}"
        d["file_missing"] = aid in missing_set
        d["tags"] = d.get("tags") or []
        # 来源: DB 空值视为 pixiv; 其他来源 (ext_* 占位) 前端显示标记且不给 pixiv 链接
        d["source"] = d.get("source") or "pixiv"
        d["source_url"] = d.get("source_url") or ""
        # 「作品页已失效」这个客观事实来自 deleted_at 字段 (不是靠标题文案猜)
        d["deleted"] = bool(d.get("deleted_at"))
        if d["source"] != "pixiv" or aid.startswith("ext_"):
            d["pixiv_url"] = ""
        if not d.get("author_name") and name_fallback:
            d["author_name"] = name_fallback.get(str(d.get("author_id"))) or d.get("author_name")
        if not d.get("author_name"):
            # 空作者显示兜底: 外来源有账号 → 显示账号; 作品级无任何作者 → 「未知作者」
            # (保证未署名作品不会被当成"没有作者"而显示空白, 与状态筛选「未知作者」口径一致)
            if d.get("source_author"):
                d["author_name"] = str(d["source_author"])
            elif not d.get("author_id"):
                d["author_name"] = "未知作者"
        # 首图大小/尺寸 (无本地文件或读不到时保持 None, 前端不显示)
        d["file_size"] = None
        d["width"] = None
        d["height"] = None
        lp = local_map.get(aid)
        if lp and (img_root / lp).is_file():
            # 本地文件优先做缩略图(秒开, 不受防盗链影响); thumb=1 走 ~480px 缓存图, 不直出原图
            d["image_urls"] = [local_img_url(lp, img_root)]
            d["has_local"] = True
            d["file_missing"] = False
            abs_p = _abs_path(img_root, lp)
            d["local_path"] = str(abs_p)
            d["local_dir"] = str(abs_p.parent)
            pi = page_info.get(aid) or {}
            d["file_size"] = pi.get("file_size_bytes")
            if pi.get("width") and pi.get("height"):
                d["width"], d["height"] = int(pi["width"]), int(pi["height"])
            else:
                wh = thumb_cache._read_image_size(abs_p)
                if wh:
                    d["width"], d["height"] = wh
                    if pi.get("page_num") is not None:
                        pending_dim.append((aid, int(pi["page_num"]), wh[0], wh[1]))
            if not d["file_size"]:
                try:
                    d["file_size"] = abs_p.stat().st_size
                except OSError:
                    pass
        elif lp:
            # 本地文件已被删(手动/意外), 但 DB 仍记录该路径: 缩略图仍走 /api/local-img,
            # 后端 api_local_img 在源文件缺失时回退 stable 稳定缩略图 → 能认出删掉的是哪张图;
            # 连稳定缩略图也没有时才 404 → 前端 onerror 灰「缺失」占位。
            d["image_urls"] = [local_img_url(lp, None)]
            d["has_local"] = False
            d["file_missing"] = True
            abs_p = _abs_path(img_root, lp)
            d["local_path"] = str(abs_p)
            d["local_dir"] = str(abs_p.parent)
            pi = page_info.get(aid) or {}
            d["file_size"] = pi.get("file_size_bytes")
        else:
            # 从未下载过本地文件(只补了元数据/远端图) → 回退远端 thumb_url
            d["has_local"] = False
            d["local_path"] = None
            d["local_dir"] = None
            thumb = d.get("thumb_url") or ""
            d["image_urls"] = [thumb] if thumb else []
        # 库内页清单 (作品视图「原 N 页 / 库内哪几张」+ Lightbox 翻页)
        d["pages"] = [{
            "page_num": int(p["page_num"]),
            "local_path": p["local_path"],
            "url": local_img_url(p["local_path"], img_root),
            "file_size": p.get("file_size_bytes"),
            "width": p.get("width"),
            "height": p.get("height"),
            "origin": p.get("origin") or "web",   # web=原网页 / merged=合并附加页
        } for p in (page_list or {}).get(aid, [])]
        out.append(d)
    if pending_dim and db is not None:
        try:
            db.fill_page_dimensions(pending_dim)
        except Exception:
            pass  # 回填失败不影响本次返回
    return out


def lib_pages(rows: list[dict], name_fallback: "dict[str, str] | None" = None,
    *,
    get_config,
    local_img_url,
) -> list[dict]:
    """图片视图: 每「页」一张卡。行来自 store.list_images (pages 有 local_path 的页)。

    每行附带: url(本地缩略图) / file_missing(磁盘是否还在) / 所属作品/作者信息。
    前端双击该卡 → Lightbox 单张预览; 加清单/开文件夹按所属作品走。
    """
    img_root = Path(paths.user_data(get_config()["paths"]["img_subdir"]))
    out = []
    for d in rows:
        d = dict(d)
        aid = str(d["artwork_id"])
        rel = d.get("local_path") or ""
        abs_p = _abs_path(img_root, rel) if rel else None
        exists = bool(abs_p and abs_p.is_file())
        d["file_missing"] = not exists
        d["has_local"] = exists
        d["local_path"] = str(abs_p) if exists and abs_p else None
        d["local_dir"] = str(abs_p.parent) if exists and abs_p else None
        d["url"] = local_img_url(rel, img_root) if rel else ""
        d["image_urls"] = [d["url"]] if d["url"] else []
        d["tags"] = []
        d["pixiv_url"] = f"https://www.pixiv.net/artworks/{aid}"
        d["source"] = d.get("source") or "pixiv"
        d["source_url"] = d.get("source_url") or ""
        d["deleted"] = bool(d.get("deleted_at"))   # 客观字段: 作品页已确认失效
        if d["source"] != "pixiv" or aid.startswith("ext_"):
            d["pixiv_url"] = ""
        if not d.get("author_name") and name_fallback:
            d["author_name"] = name_fallback.get(str(d.get("author_id"))) or d.get("author_name")
        if not d.get("author_name"):
            # 空作者显示兜底 (与 _lib_items 一致): 外来源有账号 → 账号; 无任何作者 → 未知作者
            if d.get("source_author"):
                d["author_name"] = str(d["source_author"])
            elif not d.get("author_id"):
                d["author_name"] = "未知作者"
        out.append(d)
    return out


def artwork_label(brief: "dict | None", aid: str) -> str:
    """《标题》· 作者 X · 来源 Y —— 缺项自动省略。
    标题无意义时(空值 / 等于作品ID)显示「（无标题）」; 已确认失效的作品(deleted_at 非空)
    显示「（原作品已删除）」—— 这个事实来自数据库字段, 与标题怎么改无关。"""
    t = brief or {}
    title = str(t.get("title") or "").strip()
    if t.get("deleted_at"):
        label = "（原作品已删除）"
    elif title and title != str(aid):
        label = f"《{title}》"
    else:
        label = "（无标题）"
    who = str(t.get("author_name") or "").strip() or str(t.get("source_author") or "").strip()
    src = str(t.get("source") or "").strip() or "pixiv"   # source 空值 = pixiv (与图库来源筛选一致)
    parts = [label]
    if who:
        parts.append(f"作者 {who}")
    parts.append(f"来源 {src}")
    return " · ".join(parts)


def labels(ids, *, open_db, artwork_label) -> "dict[str, str]":
    """批量 {作品ID: 人读标签}; 查库失败/无记录时退回「作品 <ID>」, 绝不因标签查不到而报错。"""
    want = [str(x) for x in (ids or []) if str(x)]
    if not want:
        return {}
    try:
        with open_db() as db:
            briefs = db.artwork_briefs(want)
    except Exception:
        briefs = {}
    return {i: artwork_label(briefs.get(i) or {}, i) for i in want}


def labels_inline(ids, maxn: int = 3, *, labels) -> str:
    """审计文案用简写: 「《A》· 来源 X；《B》· 来源 Y；…等 N 个」"""
    want = [str(x) for x in (ids or []) if str(x)]
    if not want:
        return ""
    m = labels(want)
    head = "；".join(m[i] for i in want[:maxn])
    if len(want) > maxn:
        head += f"；…等 {len(want)} 个"
    return head
