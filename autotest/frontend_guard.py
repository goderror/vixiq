"""检查页面入口和脚本边界。独立运行 python -B -m autotest.frontend_guard。"""
from __future__ import annotations

import json
import re
import subprocess
from html.parser import HTMLParser
from pathlib import Path

HERE = Path(__file__).resolve().parent
STATIC_DEFAULT = HERE.parent / "web" / "static"
NODE_SCRIPT = HERE / "ui" / "frontend_guard.cjs"
REQUIRED_SCRIPTS = ["common/common-utils.js", "common/common-request.js", "common/common-dialogs.js", "common/common-progress.js", "common/common-events.js", "library/library-catalog.js", "library/library-view.js", "library/library-selection.js", "common/work-cards.js", "library/library-edit.js", "library/library-batch.js", "library/library-pages.js", "library/library-trash.js", "library/library-sync.js", "library/library-import.js", "library/library-normalize.js", "library/library-jpg.js", "library/library-missing.js", "library/library-tidy.js", "library/library-check.js", "library/library-sources.js", "library/library-claims.js", "library/library-repair.js", "library/backup-center.js", "system/operation-log.js", "system/refresh-jobs.js", "system/smart-refresh.js", "authors/author-follow.js", "authors/author-reconcile.js", "authors/author-detail.js", "authors/author-management.js", "authors/author-works.js", "search/search-thumbs.js", "search/search-feed.js", "search/search-results.js", "search/online-search.js", "download/download-status.js", "download/download-progress.js", "download/download-tasks.js", "download/shopping-cart.js", "search/reverse-tasks.js", "search/reverse-upload.js", "search/reverse-adopt.js", "search/reverse-search.js", "library/source-sites.js", "library/tag-apply.js", "library/tag-manager.js", "settings/pixiv-account.js", "settings/login-auth.js", "settings/thumb-cache.js", "settings/system-settings.js", "settings/remote-access.js", "settings/storage-paths.js", "settings/temp-cleanup.js", "settings/ai-settings.js", "settings/onboarding.js", "system/activity-log.js", "system/offline-cache.js", "system/runtime-diagnostics.js", "system/app-events.js", "system/app-lifecycle.js", "wallpaper/wallpaper-desktop.js", "wallpaper/wallpaper-crop.js", "wallpaper/wallpaper-manager.js", "wallpaper/wallpaper-scan.js", "wallpaper/wallpaper-duplicates.js", "wallpaper/wallpaper-library.js", "library/library-similar.js", "library/statistics.js", "viewer/lightbox-zoom.js", "viewer/lightbox-local.js", "viewer/lightbox-remote.js", "common/card-density.js", "common/media-safety.js", "common/image-utils.js", "system/app-navigation.js", "wallpaper/wallpaper-filters.js", "wallpaper/wallpaper-toolbar.js", "wallpaper/wallpaper-catalog.js", "wallpaper/wallpaper-selection.js", "wallpaper/wallpaper-targets.js", "wallpaper/wallpaper-batch.js", "wallpaper/wallpaper-dialogs.js", "wallpaper/wallpaper-groups.js", "wallpaper/wallpaper-actions.js", "wallpaper/wallpaper-trash.js", "wallpaper/wallpaper-admin.js", "common/management-drawer-state.js", "common/management-toolbar.js", "app.js"]
REQUIRED_STYLES = ["style.css", "common/management-toolbar.css"]

# 与 sw.js 的预缓存路径保持一致。这里校验原始模板，T215 再验证服务端追加指纹的地址。
_SEGMENT = r"[a-z][a-z0-9]*(?:-[a-z0-9]+)*"
_ASSET_NAME = rf"(?:app\.js|style\.css|sw\.js|{_SEGMENT}/{_SEGMENT}\.(?:js|css))"
ASSET_URL = re.compile(rf"/static/({_ASSET_NAME})\?v=([A-Za-z0-9-]+)")


class _Page(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.errors: list[str] = []
        self.entries: dict[str, tuple[str, int]] = {}
        self.ids: dict[str, int] = {}

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        line = self.getpos()[0]

        def error(message: str) -> None:
            self.errors.append(f"index.html:{line} {message}")

        fields = {}
        for key, value in attrs:
            if key in fields:
                error(f"<{tag}> 重复属性 {key}")
                continue
            fields[key] = value or ""
            if key == "id" and value:
                if value in self.ids:
                    error(f"重复 id {value}，首次出现在第 {self.ids[value]} 行")
                self.ids.setdefault(value, line)
            if key.startswith("on"):
                error(f"禁止内联事件 {key}，请在所属模块绑定")

        if tag == "script":
            ref, ext = fields.get("src"), ".js"
            if not ref:
                error("禁止内联脚本，请使用独立文件")
                return
            if {"async", "defer", "nomodule"} & fields.keys() or fields.get("type", "").strip().lower() not in (
                "", "text/javascript", "application/javascript"
            ):
                error(f"{ref} 必须按页面顺序同步加载")
        elif tag == "link" and "stylesheet" in fields.get("rel", "").lower().split():
            ref, ext = fields.get("href", ""), ".css"
        else:
            return

        match = ASSET_URL.fullmatch(ref)
        if not match or not match[1].endswith(ext):
            error(f"入口 {ref!r} 应为 /static/ 下带 ?v=版本 的 {ext} 文件，除 app.js 和 style.css 外须放入一级业务目录")
            return
        name, version = match.groups()
        if name == "sw.js":
            error("sw.js 是独立 Worker，不能作为页面脚本加载")
        elif name in self.entries:
            error(f"重复引用 {name}，首次出现在第 {self.entries[name][1]} 行")
        else:
            self.entries[name] = version, line


def check_html(html: str, files: set[str], expected_version: str | None = None) -> list[str]:
    page = _Page()
    page.feed(html)
    page.close()
    entries, errors = page.entries, page.errors
    for required in (REQUIRED_SCRIPTS, REQUIRED_STYLES):
        missing = [name for name in required if name not in entries]
        if missing:
            errors.append(f"index.html 缺少必要入口 {', '.join(missing)}")
        elif [name for name in entries if name in required] != required:
            errors.append(f"index.html 必要入口相对顺序应为 {' → '.join(required)}")

    if expected_version is None and "app.js" in entries:
        expected_version = entries["app.js"][0]
    scripts = [name for name in entries if name.endswith(".js")]
    if "app.js" in scripts and scripts[-1] != "app.js":
        errors.append("index.html 的 app.js 必须在所有业务脚本之后加载")
    for name, (version, line) in entries.items():
        if name not in files:
            errors.append(f"index.html:{line} 找不到文件 {name}")
        if expected_version is not None and version != expected_version:
            errors.append(f"index.html:{line} {name} 版本 {version} 与预期 {expected_version} 不符")
    for name in sorted(files - entries.keys() - {"sw.js"}):
        errors.append(f"web/static/{name} 未被 index.html 引用")
    by_name: dict[str, str] = {}
    for name in sorted(files | entries.keys()):
        base = name.rsplit("/", 1)[-1].lower()
        if "/" in name and base in {"app.js", "sw.js", "style.css"}:
            errors.append(f"web/static/{name} 是保留入口，只能位于 web/static/ 根目录")
        previous = by_name.setdefault(base, name)
        if previous != name:
            errors.append(f"web/static/ 资源同名（忽略大小写） {previous} 和 {name}")
    return errors


def check_scripts(sources: dict[str, str]) -> list[str]:
    try:
        result = subprocess.run(
            ["node", "--expose-internals", str(NODE_SCRIPT)],
            input=json.dumps(sources, ensure_ascii=False), capture_output=True,
            text=True, encoding="utf-8", errors="replace", timeout=30,
        )
        if result.returncode:
            return [f"JS 结构检查退出码 {result.returncode}，{result.stderr.strip()}"]
        issues = json.loads(result.stdout)
    except (OSError, subprocess.TimeoutExpired, json.JSONDecodeError) as exc:
        return [f"无法完成 JS 结构检查，{exc}"]
    if not isinstance(issues, list) or not all(isinstance(item, str) for item in issues):
        return ["JS 结构检查结果格式错误"]
    return issues


def check_frontend(static_dir: Path = STATIC_DEFAULT, expected_version: str | None = None) -> list[str]:
    try:
        html = (static_dir / "index.html").read_text(encoding="utf-8")
        assets = {
            path.relative_to(static_dir).as_posix(): path
            for path in sorted(static_dir.rglob("*"))
            if path.is_file() and path.suffix.lower() in {".js", ".css"}
        }
        sources = {name: path.read_text(encoding="utf-8")
                   for name, path in assets.items() if name.lower().endswith(".js")}
    except (OSError, UnicodeError) as exc:
        return [f"读取前端资源失败，{exc}"]
    issues = check_html(html, set(assets), expected_version)
    if "sw.js" not in sources:
        issues.append("缺少独立 Worker web/static/sw.js")
    return issues + check_scripts(sources)


if __name__ == "__main__":
    problems = check_frontend()
    if problems:
        raise SystemExit("\n".join(problems))
    print("前端结构检查通过，页面入口、版本和脚本边界均符合规则。")
