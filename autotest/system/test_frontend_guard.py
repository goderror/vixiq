"""用合成页面和脚本验证前端结构检查，避免修改产品文件。"""
import unittest

from autotest.frontend_guard import check_frontend, check_html, check_scripts

VERSION = "20261214d"
SCRIPTS = (
    "common/common-utils.js", "common/common-request.js", "common/common-dialogs.js",
    "common/common-progress.js", "common/common-events.js",
    "library/library-catalog.js", "library/library-view.js", "library/library-selection.js", "common/work-cards.js",
    "library/library-edit.js", "library/library-batch.js", "library/library-pages.js", "library/library-trash.js",
    "library/library-sync.js", "library/library-import.js", "library/library-normalize.js", "library/library-jpg.js",
    "library/library-missing.js", "library/library-tidy.js",
    "library/library-check.js", "library/library-sources.js", "library/library-claims.js", "library/library-repair.js",
    "library/backup-center.js", "system/operation-log.js", "system/refresh-jobs.js", "system/smart-refresh.js",
    "authors/author-follow.js", "authors/author-reconcile.js", "authors/author-detail.js",
    "authors/author-management.js", "authors/author-works.js",
    "search/search-thumbs.js", "search/search-feed.js", "search/search-results.js", "search/online-search.js",
    "download/download-status.js", "download/download-progress.js", "download/download-tasks.js", "download/shopping-cart.js",
    "search/reverse-tasks.js", "search/reverse-upload.js", "search/reverse-adopt.js", "search/reverse-search.js",
    "library/source-sites.js", "library/tag-apply.js", "library/tag-manager.js",
    "settings/pixiv-account.js", "settings/login-auth.js", "settings/thumb-cache.js",
    "settings/system-settings.js", "settings/remote-access.js", "settings/storage-paths.js",
    "settings/temp-cleanup.js", "settings/ai-settings.js", "settings/onboarding.js",
    "system/activity-log.js", "system/offline-cache.js", "system/runtime-diagnostics.js",
    "system/app-events.js", "system/app-lifecycle.js",
    "wallpaper/wallpaper-desktop.js", "wallpaper/wallpaper-crop.js", "wallpaper/wallpaper-manager.js",
    "wallpaper/wallpaper-scan.js", "wallpaper/wallpaper-duplicates.js", "wallpaper/wallpaper-library.js",
    "library/library-similar.js", "library/statistics.js", "viewer/lightbox-zoom.js", "viewer/lightbox-local.js", "viewer/lightbox-remote.js",
    "common/card-density.js", "common/media-safety.js", "common/image-utils.js", "system/app-navigation.js",
    "wallpaper/wallpaper-filters.js", "wallpaper/wallpaper-toolbar.js", "wallpaper/wallpaper-catalog.js",
    "wallpaper/wallpaper-selection.js", "wallpaper/wallpaper-targets.js", "wallpaper/wallpaper-batch.js",
    "wallpaper/wallpaper-dialogs.js", "wallpaper/wallpaper-groups.js", "wallpaper/wallpaper-actions.js",
    "wallpaper/wallpaper-trash.js", "wallpaper/wallpaper-admin.js",
    "common/management-drawer-state.js", "common/management-toolbar.js", "app.js",
)
STYLES = ("style.css", "common/management-toolbar.css")
FILES = {*SCRIPTS, *STYLES, "sw.js"}


def script(name):
    return f'<script src="/static/{name}?v={VERSION}"></script>'


def stylesheet(name):
    return f'<link rel="stylesheet" href="/static/{name}?v={VERSION}">'


def page(scripts=SCRIPTS, styles=STYLES, extra=""):
    head = "".join(map(stylesheet, styles))
    body = "".join(map(script, scripts))
    return f'<html><head>{head}</head><body><div id="app"></div>{body}{extra}</body></html>'


def demo(body=""):
    return "(function(){ " + body + " window.VixiqDemo = {}; })();"


class TestFrontendGuard(unittest.TestCase):
    def test_repo_guard_clean(self):
        self.assertEqual(check_frontend(), [])

    def test_valid_page(self):
        self.assertEqual(check_html(page(), FILES, VERSION), [])
        added = page((*SCRIPTS[:-1], "new-feature/demo.js", "app.js"),
                     (*STYLES, "new-feature/demo.css"), f"<!-- {script('app.js')} -->")
        self.assertEqual(check_html(added, FILES | {"new-feature/demo.js", "new-feature/demo.css"}, VERSION), [])

    def test_relative_paths(self):
        for path in ("demo.js", "../demo.js", "sub/../demo.js", "a/b/c.js", "sub//demo.js",
                     "sub%2Fdemo.js", "sub\\demo.js", "Demo/foo.js", "sub/abc--def.js",
                     "sub/app.js", "sub/sw.js", "sub/style.css"):
            with self.subTest(path=path):
                tag = stylesheet if path.endswith(".css") else script
                html = page().replace(script("app.js"), tag(path) + script("app.js"))
                self.assertTrue(check_html(html, FILES | {path}, VERSION))
        for name in (SCRIPTS[0], STYLES[1]):
            duplicate = "other-dir/" + name.rsplit("/", 1)[-1]
            tag = stylesheet if name.endswith(".css") else script
            html = page().replace(tag(name), tag(name) + tag(duplicate))
            errors = check_html(html, FILES | {duplicate}, VERSION)
            self.assertTrue(any("同名" in error and duplicate in error and name in error for error in errors))
        errors = check_html(page(), FILES | {"extra/demo.js", "extra/demo.css"}, VERSION)
        for asset in ("extra/demo.js", "extra/demo.css"):
            self.assertTrue(any(asset in error and "未被" in error for error in errors))

    def test_loading_order(self):
        for i, name in enumerate(SCRIPTS[:-1]):
            with self.subTest(swap=(name, SCRIPTS[i + 1])):
                order = list(SCRIPTS)
                order[i], order[i + 1] = order[i + 1], order[i]
                self.assertTrue(check_html(page(order), FILES, VERSION))
            with self.subTest(after_app=name):
                order = (*SCRIPTS[:i], *SCRIPTS[i + 1:], name)
                self.assertTrue(check_html(page(order), FILES, VERSION))
        self.assertTrue(check_html(page(("app.js", *SCRIPTS[:-1])), FILES, VERSION))
        self.assertTrue(check_html(page(styles=STYLES[::-1]), FILES, VERSION))

    def test_invalid_pages(self):
        base = page()
        demo_html = script("extra/demo.js")
        dup_src = base.replace("<script ", f'<script src="/static/app.js?v={VERSION}" ', 1)
        cases = [
            ("missing_file", base, FILES - {"app.js"}),
            ("new_module_after_app", page(extra=demo_html), FILES | {"extra/demo.js"}),
            ("duplicate_script", page(extra=script("app.js")), FILES),
            ("async", base.replace("<script ", "<script async ", 1), FILES),
            ("defer", base.replace("<script ", "<script defer ", 1), FILES),
            ("orphan_script", base, FILES | {"orphan.js"}),
            ("orphan_style", base, FILES | {"orphan.css"}),
            ("single_wrong_version", base.replace(VERSION, "20261214a", 1), FILES),
            ("all_versions_mismatch", base.replace(VERSION, "20261214a"), FILES),
            ("duplicate_id", page(extra='<p id="app"></p>'), FILES),
            ("inline_handlers", page(extra='<button onclick="f()"></button>' * 65), FILES),
            ("single_onclick", page(extra='<button onclick="f()"></button>'), FILES),
            ("single_onmousedown", page(extra='<button onmousedown="f()"></button>'), FILES),
            ("inline_script", page(extra="<script>f()</script>"), FILES),
            ("duplicate_new_script", page(extra=demo_html * 2), FILES | {"extra/demo.js"}),
            ("duplicate_src", dup_src, FILES),
            ("commented_demo", page(extra=f"<!-- {demo_html} -->"), FILES | {"extra/demo.js"}),
        ]
        for name, html, files in cases:
            with self.subTest(name):
                self.assertTrue(check_html(html, files, VERSION))

    def test_private_symbols_and_comments(self):
        private = "/* window.leak = 1 */\n" + demo(
            "function local(){} const sample = \"window.foo = fetch('/x')\";"
        )
        sources = {"app.js": "function local(){}", "demo.js": private}
        self.assertEqual(check_scripts(sources), [])

    def test_legacy_window_writes(self):
        # 同名赋值只计一个导出，同一脚本可以显式导出自己的函数。
        self.assertEqual(check_scripts({
            "app.js": "function localOnly(){}" + "window.localOnly = localOnly;" * 236,
            "demo.js": demo("function localOnly(){}"),
        }), [])
        for prop in ("__wallFocusAfterModal", "__wallFocusAfterModalEl"):
            with self.subTest(prop):
                write = f"window.{prop} = null;"
                errors = check_scripts({"app.js": write, "common/management-toolbar.js": write})
                self.assertTrue(any("冲突" in error and prop in error for error in errors))

        duplicate = check_scripts({"common/management-toolbar.js": "function fmtSize(){}" * 2})
        self.assertTrue(any("冲突" in error and "fmtSize" in error for error in duplicate))
        self.assertTrue(check_scripts({"app.js": "function fmtSize(){}"}))

    def test_management_modules_no_longer_exempt(self):
        drawer = demo().replace("VixiqDemo", "VixiqManagementDrawerState")
        toolbar = demo().replace("VixiqDemo", "VixiqManagementToolbar")
        self.assertEqual(check_scripts({
            "common/management-drawer-state.js": drawer,
            "common/management-toolbar.js": toolbar,
        }), [])
        for path in ("common/management-drawer-state.js", "common/management-toolbar.js"):
            with self.subTest(module=path):
                self.assertTrue(check_scripts({path: demo("fetch('/x');")}))
                self.assertTrue(check_scripts({path: "function openDrawer(){}"}))
                self.assertTrue(check_scripts({path: demo("window.VixiqLeaked = {};")}))
                errors = check_scripts({"app.js": "function VixiqDemo(){}", path: demo()})
                self.assertTrue(any("冲突" in error and "VixiqDemo" in error for error in errors))

    def test_invalid_scripts(self):
        fn = "function shared(){}"
        listener = "window.addEventListener('click', () => {});"
        cases = {
            "duplicate": {"app.js": fn, "common/management-toolbar.js": fn},
            "unwrapped_function": {"demo.js": fn},
            "unwrapped_let": {"demo.js": "let leaked = 1;"},
            "window_leaked": {"demo.js": demo("window.leaked = 1;")},
            "fetch": {"demo.js": demo("fetch('/x');")},
            "cross_global": {"app.js": fn, "common/management-toolbar.js": "window.shared = 42;"},
            "two_exports": {"demo.js": demo("window.VixiqOther = {};")},
            "window_fetch": {"demo.js": demo("window.fetch('/x');")},
            "too_many_listeners": {"app.js": "function bind(){" + listener * 122 + "}"},
            "syntax_error": {"app.js": "function broken( { }"},
            "dynamic_window": {"demo.js": demo("const k = 'leak'; window[k] = 1;")},
            "api_redefined_single_file": {"app.js": "function api(){}"},
            "same_symbol_attr_dup": {"app.js": "window.VixiqDemo = {};", "demo.js": demo()},
            # 以下防止迁出功能返写 app.js：单个调用/定义在 app.js 中也必须判错
            "app_add_event_listener": {"app.js": "window.addEventListener('click', handler);"},
            "app_set_interval": {"app.js": "setInterval(tick, 1000);"},
            "app_set_timeout": {"app.js": "setTimeout(tick, 1000);"},
            "app_request_animation_frame": {"app.js": "requestAnimationFrame(frame);"},
            "app_refresh_all_thumb_views": {"app.js": "function refreshAllThumbViews(){}"},
            "app_card_peek_show": {"app.js": "function cardPeekShow(){}"},
            "app_switch_tab": {"app.js": "function switchTab(){}"},
            "app_page_is_extra": {"app.js": "function pageIsExtra(){}"},
        }
        for name, sources in cases.items():
            with self.subTest(name):
                self.assertTrue(check_scripts(sources))

    def test_wallpaper_modules(self):
        admin = demo().replace("VixiqDemo", "VixiqWallpaperAdmin")
        filters = demo().replace("VixiqDemo", "VixiqWallpaperFilters")
        self.assertEqual(check_scripts({
            "wallpaper/wallpaper-admin.js": admin,
            "wallpaper/wallpaper-filters.js": filters,
        }), [])
        self.assertTrue(check_scripts({
            "wallpaper/wallpaper-admin.js": admin,
            "wallpaper/wallpaper-filters.js": admin,
        }))
        self.assertTrue(check_scripts({
            "wallpaper/wallpaper-admin.js": "function restoredWallGlobal(){}",
        }))
        self.assertTrue(check_scripts({
            "wallpaper/wallpaper-admin.js": demo("window.VixiqOther = {};"),
        }))
