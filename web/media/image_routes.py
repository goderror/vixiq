"""本机图片及 Pixiv 图片代理。分开注册，保持原有路由顺序。"""
from pathlib import Path
from urllib.request import Request

from flask import Response, request, send_file

from utils import paths
from utils.net import urlopen
from web.media import thumb_cache


def register_local(app, services: thumb_cache.ThumbServices, *, safemode_on, safe_media_response):
    """受保护的请求由安全模式核验后发图，不能直接读取历史缓存。"""
    @app.route("/api/local-img")
    def api_local_img() -> "Response | tuple[str, int]":
        """本地图片直读代理 (图库缩略图本地优先)。p 为相对 data/img 的路径, 含路径穿越防护。

        thumb=1: 返回 ~480px JPEG 缩略图 (data/thumbs/ 磁盘缓存, 首次生成后零成本);
        图库/反搜网格一律走缩略图, 不传 thumb 才给原图 (详情/打开文件夹场景)。"""
        p = request.args.get("p", "")
        root_key = request.args.get("root", "img")  # img=图库根(默认); input=反搜输入目录; trash=应用内回收站
        if not p:
            return "", 400
        if root_key == "input":
            root_abs = Path(paths.user_data(services.get_config()["paths"].get("input_subdir", "input"))).resolve()
        elif root_key == "trash":
            # 回收站里的图 (软删除已把文件搬过去) —— 回收站页要能显示缩略图,
            # 否则用户认不出自己删的是哪张。
            root_abs = services.trash_root().resolve()
        elif root_key == "wall":
            # 壁纸夹里的图 —— 当前壁纸面板与「壁纸管理」页显示缩略图用。
            # 根目录按**配置的壁纸夹优先** (没配才回退当前壁纸所在文件夹), 与
            # 「上一张/下一张」的取夹口径完全一致; 客户端只给夹内文件名 → 没有任意路径读取的口子
            # (路径穿越仍由下面的 parents 校验兜住)。2026-11-16: 壁纸管理页要遍历整个壁纸夹。
            wd = services.wallpaper_dir()
            if wd is None:
                return "", 404
            root_abs = wd.resolve()
        else:
            root_abs = Path(paths.user_data(services.get_config()["paths"]["img_subdir"])).resolve()
        f = (root_abs / p).resolve()
        if f != root_abs and root_abs not in f.parents:  # 防路径穿越
            return "", 403
        thumb_req = request.args.get("thumb", "") == "1"
        # 壁纸相关发图统一门禁: 墙/回收站本身, 或壁纸系统专用的 wp=1 标记
        # (图库原图、候选页、当前桌面直接来自图库时都带这个标记)。
        guarded = safemode_on() and (
            request.args.get("wp") == "1" or root_key in ("wall", "trash"))
        if not f.is_file():
            # 安全模式优先: 源文件缺失时任何历史缓存都不能直接发图 (无法证明分级),
            # 直接给无图片响应 (404), 与「文件不存在」的既有语义一致。
            if guarded:
                return "", 404
            # 源文件缺失: 若生成过「稳定缩略图」则回退返回 (用户能认出删掉的是哪张图)
            if thumb_req:
                st = thumb_cache._stable_thumb_path(root_key, p)
                if st.is_file():
                    return send_file(str(st), mimetype="image/jpeg",
                                     conditional=True, max_age=30 * 86400)
            return "", 404
        # 限缩略图常见图片类型
        if f.suffix.lower() not in thumb_cache._THUMB_EXTS:
            return "", 403
        # 安全模式: 壁纸相关图片必须按「本次实际读到的字节」判级再发, 旧地址、
        # 已换内容或正在写入时只回占位, 不能把新像素借旧普通分级放出去。
        if guarded:
            return safe_media_response(
                f, root_key, p, thumb_req,
                reveal=request.args.get("_reveal") == "1")
        if thumb_req:
            tc = thumb_cache._get_thumb(f, root_key, p)
            if tc is not None:
                # 键含 mtime+大小, 内容变了 URL 对应文件自然变 → 长缓存
                return send_file(str(tc), mimetype="image/jpeg",
                                 conditional=True, max_age=30 * 86400)
            # 生成失败则回退原图, 绝不留白
        try:
            if f.suffix.lower() in {".bmp", ".tif", ".tiff"}:
                from io import BytesIO
                from PIL import Image, ImageOps
                buffer = BytesIO()
                with Image.open(f) as image:
                    ImageOps.exif_transpose(image).convert('RGB').save(buffer, 'JPEG', quality=95)
                buffer.seek(0)
                return send_file(buffer, mimetype='image/jpeg', max_age=3600)
            return send_file(str(f), conditional=True, max_age=3600)
        except Exception:
            return "", 404


def register_proxy(app):
    @app.route("/api/img")
    def api_img():
        url = request.args.get("url", "")
        if not url or not url.startswith("http"):
            return "", 400
        try:
            req = Request(url, headers={
                "Referer": "https://www.pixiv.net/",
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
            })
            resp = urlopen(req, timeout=15)
        except Exception:
            return "", 502
        ctype = resp.headers.get("Content-Type", "image/jpeg")

        def _stream():
            # 流式转发: 首字节随读随发 —— 原来 `resp.read` 要先等 pixiv 把整张图下完再一次性
            # 回给浏览器, 「点开大图 → 出画面」的时间 = 整图下载耗时 (
            # 「只是打开低清的都要加载很久」的主因之一)。注意不能在 `with urlopen(...)` 里
            # return 生成器: 那会在 return 时就把连接关掉, 所以这里显式在生成器里 close。
            try:
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    yield chunk
            finally:
                resp.close()

        # 带缓存头: 同一 URL 24h 内浏览器直接复用, 不重复走 Flask→pixiv CDN 这条链路
        return Response(_stream(), content_type=ctype,
                        headers={"Cache-Control": "public, max-age=86400"})
