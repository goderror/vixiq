"""Static sanity checks for the management toolbar markup and assets."""
from __future__ import annotations

import shutil
import unittest
from collections import Counter
from html.parser import HTMLParser
from pathlib import Path

from utils.proc import run

PROJECT_ROOT = Path(__file__).resolve().parents[2]
INDEX_HTML = PROJECT_ROOT / "web" / "static" / "index.html"

VOID_TAGS = {
    "area", "base", "br", "col", "embed", "hr", "img", "input",
    "link", "meta", "param", "source", "track", "wbr",
}


class _Element:
    __slots__ = ("tag", "attrs", "ancestors", "children", "parent")

    def __init__(self, tag, attrs, ancestors):
        self.tag = tag
        self.attrs = attrs
        self.ancestors = ancestors
        self.children = []
        self.parent = ancestors[-1] if ancestors else None

    def get(self, name, default=None):
        return self.attrs.get(name, default)

    def classes(self):
        return (self.attrs.get("class") or "").split()

    def has_class(self, cls):
        return cls in self.classes()

    def ancestors_with_class(self, cls):
        return [a for a in self.ancestors if cls in a.classes()]

    def ancestors_with_tag(self, tag):
        return [a for a in self.ancestors if a.tag == tag]

    def has_ancestor_class(self, cls):
        return bool(self.ancestors_with_class(cls))

    def find_descendants(self, predicate):
        out = []
        for child in self.children:
            if predicate(child):
                out.append(child)
            out.extend(child.find_descendants(predicate))
        return out

    def find_by_id(self, ident):
        if self.attrs.get("id") == ident:
            return self
        for child in self.children:
            found = child.find_by_id(ident)
            if found is not None:
                return found
        return None

    def __repr__(self):
        return "<{} id={!r} class={!r}>".format(
            self.tag, self.attrs.get("id"), self.attrs.get("class")
        )


class _CollectingParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.root = _Element("__root__", {}, [])
        self.stack = [self.root]
        self.elements = []
        self.id_counts = Counter()

    def handle_starttag(self, tag, attrs):
        attr_map = {}
        for key, value in attrs:
            if value is None:
                value = ""
            attr_map[key] = value
        element = _Element(tag, attr_map, list(self.stack))
        self.stack[-1].children.append(element)
        self.elements.append(element)
        ident = attr_map.get("id")
        if ident:
            self.id_counts[ident] += 1
        if tag not in VOID_TAGS:
            self.stack.append(element)

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in VOID_TAGS:
            self.stack.pop()

    def handle_endtag(self, tag):
        if tag in VOID_TAGS:
            return
        for idx in range(len(self.stack) - 1, 0, -1):
            if self.stack[idx].tag == tag:
                del self.stack[idx:]
                return


class _Document:
    def __init__(self, html_text):
        parser = _CollectingParser()
        parser.feed(html_text)
        parser.close()
        self.root = parser.root
        self.elements = parser.elements
        self.id_counts = parser.id_counts

    def find_by_id(self, ident):
        return self.root.find_by_id(ident)

    def elements_with_class(self, cls):
        return [e for e in self.elements if e.has_class(cls)]

    def elements_with_tag(self, tag):
        return [e for e in self.elements if e.tag == tag]


_MANAGEMENT_DRAWER_STATE = "common/management-drawer-state.js"
_MANAGEMENT_TOOLBAR = "common/management-toolbar.js"
_APP_JS = "app.js"
_CONTROLLER_JS = "common/management-toolbar.js"


class ManagementToolbarTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.html = INDEX_HTML.read_text(encoding="utf-8")
        cls.doc = _Document(cls.html)

    # ------------------------------------------------------------------ #
    def _toolbar_for(self, name):
        matches = [
            e for e in self.doc.elements
            if e.get("data-management") == name
            and e.has_class("management-toolbar")
        ]
        self.assertEqual(len(matches), 1, "expected one toolbar %r" % name)
        return matches[0]

    def _assert_unique_ids(self):
        dups = {k: v for k, v in self.doc.id_counts.items() if v > 1}
        self.assertEqual(dups, {}, "duplicate ids: %r" % dups)

    def _assert_inside(self, element, ancestor_class, message):
        self.assertTrue(
            element.has_ancestor_class(ancestor_class),
            "%r must be inside .%s (%s)" % (element, ancestor_class, message),
        )

    # ------------------------------------------------------------------ #
    def test_toolbars_and_unique_ids(self):
        self._assert_unique_ids()

        toolbars = [
            e for e in self.doc.elements
            if e.has_class("management-toolbar")
            and e.get("data-management") is not None
        ]
        self.assertEqual(
            sorted(t.get("data-management") for t in toolbars),
            ["authors", "library", "wallpapers"],
        )

        for name in ("library", "authors", "wallpapers"):
            toolbar = self._toolbar_for(name)
            tab = self.doc.find_by_id("tab-" + name)
            self.assertIsNotNone(tab, "missing #tab-%s" % name)
            self.assertTrue(
                any(a is tab for a in toolbar.ancestors),
                "toolbar %r must live inside #tab-%s" % (name, name),
            )
            toggles = toolbar.find_descendants(
                lambda e: e.has_class("management-toggle")
            )
            self.assertEqual(
                len(toggles), 1, "toolbar %r needs one .management-toggle" % name
            )
            toggle = toggles[0]
            self.assertEqual(toggle.get("aria-expanded"), "true")
            self.assertEqual(toggle.get("type"), "button")

    # ------------------------------------------------------------------ #
    def test_search_inputs_and_primary(self):
        self._assert_unique_ids()
        mappings = {
            "lib-search-input": "library",
            "wf-search": "wallpapers",
            "authors-search-input": "authors",
        }
        for ident, name in mappings.items():
            element = self.doc.find_by_id(ident)
            self.assertIsNotNone(element, "missing #%s" % ident)
            toolbar = self._toolbar_for(name)
            self.assertTrue(
                any(a is toolbar for a in element.ancestors),
                "#%s must be inside %s toolbar" % (ident, name),
            )
            self._assert_inside(
                element, "management-primary",
                "#%s needs .management-primary" % ident,
            )
            self.assertEqual(
                self.doc.id_counts[ident], 1, "#%s must be unique" % ident
            )

    # ------------------------------------------------------------------ #
    def test_library_and_wallpaper_selections(self):
        self._assert_unique_ids()

        library = self._toolbar_for("library")
        library_selection = [
            e for e in library.find_descendants(
                lambda el: el.has_class("management-selection")
            )
        ]
        self.assertEqual(len(library_selection), 1)
        library_selection = library_selection[0]

        lib_ids = [
            "lib-batch-edit", "lib-batch-addcart", "lib-batch-repair",
            "lib-batch-merge", "lib-batch-split", "lib-batch-srcsearch",
            "lib-batch-del", "lib-selection-info", "lib-total",
        ]
        for ident in lib_ids:
            element = self.doc.find_by_id(ident)
            self.assertIsNotNone(element, "missing #%s" % ident)
            self.assertTrue(
                any(a is library_selection for a in element.ancestors),
                "#%s must be inside library .management-selection" % ident,
            )
        menu = self.doc.find_by_id("lib-redownload-menu")
        self.assertIsNotNone(menu, "missing #lib-redownload-menu")
        self.assertTrue(
            menu.has_class("lib-redownload-menu"),
            "#lib-redownload-menu must be .lib-redownload-menu",
        )
        for ident in ("lib-batch-addcart", "lib-batch-repair"):
            element = self.doc.find_by_id(ident)
            self._assert_inside(
                element, "lib-redownload-menu",
                "#%s must be inside .lib-redownload-menu" % ident,
            )
            self._assert_inside(
                element, "management-selection",
                "#%s must be inside .management-selection" % ident,
            )

        wallpapers = self._toolbar_for("wallpapers")
        wf_selection = self.doc.find_by_id("wf-selection-wrap")
        self.assertIsNotNone(wf_selection, "missing #wf-selection-wrap")
        self.assertTrue(
            wf_selection.has_class("wf-selection-wrap"),
            "#wf-selection-wrap must be .wf-selection-wrap",
        )
        self.assertTrue(
            any(a is wallpapers for a in wf_selection.ancestors),
            "#wf-selection-wrap must be inside wallpapers toolbar",
        )
        for ident in ("wf-selection-btn", "wf-batch-menu", "wf-recycle", "wf-sel-label"):
            element = self.doc.find_by_id(ident)
            self.assertIsNotNone(element, "missing #%s" % ident)
            self.assertTrue(
                any(a is wf_selection for a in element.ancestors),
                "#%s must be inside #wf-selection-wrap" % ident,
            )

    # ------------------------------------------------------------------ #
    def test_extra_cards_and_results_not_absorbed(self):
        self._assert_unique_ids()

        # 统计卡 / 当前壁纸卡片已改为随列表滚走 (2026-11-17): 不再吸在顶部,
        # 否则展开态会永久占掉一大块可视高度。
        outside = {
            "library": ["wall-card", "lib-stats"],
            "wallpapers": ["wf-stats"],
        }
        for name, idents in outside.items():
            for ident in idents:
                element = self.doc.find_by_id(ident)
                self.assertIsNotNone(element, "missing #%s" % ident)
                self.assertFalse(
                    element.has_ancestor_class("management-toolbar"),
                    "#%s 应随列表滚走, 不能吸在 %s 工具栏里" % (ident, name),
                )

        # 2026-12-05: 作者「状态/来源」筛选上移到第一行 (仍是吸顶工具栏的一部分,
        # 只是不再藏进可收起的 .management-extra); 仍不得被结果表格吸收。
        toolbar = self._toolbar_for("authors")
        extra = toolbar.find_descendants(
            lambda el: el.has_class("management-extra")
        )
        self.assertTrue(extra, "authors toolbar needs .management-extra")
        for ident in ("authors-f-status", "authors-f-source"):
            element = self.doc.find_by_id(ident)
            self.assertIsNotNone(element, "missing #%s" % ident)
            self.assertTrue(
                any(a is toolbar for a in element.ancestors),
                "#%s must be inside authors toolbar" % ident,
            )

        for ident in ("lib-result", "authors-result", "wf-result",
                      "lib-pager-bottom", "authors-pager-bottom"):
            element = self.doc.find_by_id(ident)
            self.assertIsNotNone(element, "missing #%s" % ident)
            self.assertFalse(
                element.has_ancestor_class("management-toolbar"),
                "#%s must not be inside .management-toolbar" % ident,
            )

        # 顶部总数+页码必须留在吸顶工具栏里: 收起菜单后仍能看到并翻页 (2026-11-17)
        for ident in ("lib-pager-top", "authors-pager-top", "wf-pager"):
            element = self.doc.find_by_id(ident)
            self.assertIsNotNone(element, "missing #%s" % ident)
            self.assertTrue(
                element.has_ancestor_class("management-toolbar"),
                "#%s must stay inside .management-toolbar" % ident,
            )

    # ------------------------------------------------------------------ #
    def test_peek_trigger_and_collapsed_menu(self):
        """收起态只留总数与页码; 标签栏叠三角悬停滑出简化菜单。"""
        peek = self.doc.find_by_id("mgmt-peek")
        self.assertIsNotNone(peek, "missing #mgmt-peek")
        self.assertTrue(peek.has_ancestor_class("tabs"), "#mgmt-peek must live in .tabs")
        self.assertIsNotNone(peek.get("hidden"), "#mgmt-peek 默认隐藏")

        css = (PROJECT_ROOT / "web" / "static" / "common/management-toolbar.css").read_text(encoding="utf-8")
        self.assertIn("main.management-compact .management-main", css)
        self.assertIn("main.management-compact.management-peek .management-main", css)

        js = (PROJECT_ROOT / "web" / "static" / "common/management-toolbar.js").read_text(encoding="utf-8")
        for token in ("function peekOpen", "function peekClose", "function paintPeek",
                      "function peekNoAnim"):
            self.assertIn(token, js, token)
        self.assertIn("management-peek-noanim", css, "叠三角开合要临时禁用高度过渡")

        for name in ("library", "authors", "wallpapers"):
            toolbar = self._toolbar_for(name)
            mains = toolbar.find_descendants(
                lambda e: e.has_class("management-main")
            )
            self.assertEqual(
                len(mains), 1, "toolbar %r needs one .management-main" % name
            )

    # ------------------------------------------------------------------ #
    def test_cards_density_toggle(self):
        """顶栏卡片密度按钮: 收起只留缩略图与标题, 悬停浮层展开。"""
        btn = self.doc.find_by_id("cards-density-btn")
        self.assertIsNotNone(btn, "missing #cards-density-btn")
        self.assertTrue(btn.has_ancestor_class("account-wrap"))
        self.assertIsNone(btn.get("onclick"), "#cards-density-btn 由 card-density.js 绑定, 不应有 onclick")

        css = (PROJECT_ROOT / "web" / "static" / "style.css").read_text(encoding="utf-8")
        appjs = (PROJECT_ROOT / "web" / "static" / "app.js").read_text(encoding="utf-8")
        density_js = (PROJECT_ROOT / "web" / "static" / "common/card-density.js").read_text(encoding="utf-8")
        self.assertIn("main.cards-collapsed #tab-library .work-card .w-body", css)
        self.assertIn("main.cards-collapsed #tab-wallpapers .wf-card .wf-meta", css)
        self.assertIn(".card-peek {", css)
        # 2026-11-18: 抽屉必须低于标签栏/吸顶菜单, 且命中判定要用 elementFromPoint,
        # 否则卡片滚到菜单下面后鼠标划过菜单也会弹抽屉; 悬停还要停留半秒。
        self.assertIn("position: fixed; z-index: 19;", css)
        self.assertIn("z-index: 60;", css)
        self.assertIn("z-index: 50;", css)
        self.assertNotIn("main.cards-collapsed #tab-library .work-card .pages-badge", css)

        self.assertEqual(
            appjs.count("window.VixiqCardDensity.create("), 1,
            "app.js 需恰好一次 window.VixiqCardDensity.create(",
        )
        self.assertEqual(
            appjs.count("cardDensity.bind();"), 1,
            "app.js 需恰好一次 cardDensity.bind();",
        )

        self.assertIn("elementFromPoint", density_js)
        self.assertIn("CARD_PEEK_DELAY = 500", density_js)
        for token in ("function cardsToggle", "function cardPeekShow", "function cardPeekHide"):
            self.assertIn(token, density_js, token)
        self.assertIn("#cards-density-btn", density_js)
        self.assertIn("addEventListener('click', cardsToggle)", density_js)

    # ------------------------------------------------------------------ #
    def test_asset_versions_and_script_order(self):
        assets = self.doc.elements_with_tag("script") + self.doc.elements_with_tag("link")
        versioned = []
        for asset in assets:
            src = asset.get("src") or asset.get("href") or ""
            if asset.tag == "script" and not src:
                continue
            if asset.tag == "link" and (asset.get("rel") or "") != "stylesheet":
                continue
            if "?" not in src:
                continue
            versioned.append((asset, src))

        self.assertTrue(versioned, "expected versioned static assets")
        versions = Counter()
        for _asset, src in versioned:
            query = src.split("?", 1)[1]
            for chunk in query.split("&"):
                if chunk.startswith("v="):
                    versions[chunk[2:]] += 1
                    break
        self.assertEqual(
            len(versions), 1, "all static assets must share one ?v= value, got %r" % versions
        )

        script_srcs = [
            e.get("src") for e in self.doc.elements_with_tag("script")
            if (e.get("src") or "").endswith(".js")
            or ".js?v=" in (e.get("src") or "")
        ]
        script_srcs = [
            s for s in script_srcs
            if s and (s.endswith(".js") or ".js?" in s)
        ]

        def index_of(name):
            for i, src in enumerate(script_srcs):
                base = src.split("?", 1)[0].removeprefix("/static/")
                if base == name:
                    return i
            self.fail("script %r not found" % name)

        self.assertLess(
            index_of(_MANAGEMENT_DRAWER_STATE),
            index_of(_MANAGEMENT_TOOLBAR),
            "management-drawer-state.js must load before management-toolbar.js",
        )
        self.assertLess(
            index_of(_MANAGEMENT_TOOLBAR),
            index_of(_APP_JS),
            "management-toolbar.js must load before app.js",
        )

    # ------------------------------------------------------------------ #
    def test_drawer_modes_and_pager_order(self):
        """2026-12-01: 随滚动正常回顶展开；三页分页行右端统一菜单按钮。"""
        state_js = (PROJECT_ROOT / "web" / "static" / _MANAGEMENT_DRAWER_STATE).read_text(encoding="utf-8")
        for token in ("setMode(mode, top = 0)", "this.mode", "collapsedAtTop",
                      "input(direction, top)", "scroll(top", "canPull(top"):
            self.assertIn(token, state_js, token)
        self.assertNotIn("pull(distance, threshold)", state_js)

        toolbar_js = (PROJECT_ROOT / "web" / "static" / _MANAGEMENT_TOOLBAR).read_text(encoding="utf-8")
        for token in ("vixiq.mgmt.mode.v1",
                      "function peekSchedule", "nav.addEventListener('mousemove'",
                      "function onTabChange", "managementMenuExpand",
                      "mgmt-pull-hint", "PULL_THRESHOLD", "function addPull",
                      "function settlePull", "canPull(main.scrollTop)"):
            self.assertIn(token, toolbar_js, token)
        for old in ("PULL_WHEEL_NEED", "consumePull("):
            self.assertNotIn(old, toolbar_js, old)
        self.assertNotIn("window.managementMenuExpand", toolbar_js)
        self.assertNotIn("window.ManagementDrawerState", toolbar_js)
        self.assertIn("window.VixiqManagementToolbar", toolbar_js)
        self.assertIn("window.VixiqManagementDrawerState", state_js)
        self.assertNotIn("module.exports", state_js)

        appjs = (PROJECT_ROOT / "web" / "static" / _APP_JS).read_text(encoding="utf-8")
        self.assertEqual(
            appjs.count("window.VixiqManagementToolbar.create("), 1,
            "app.js 需恰好一次 window.VixiqManagementToolbar.create(",
        )
        self.assertEqual(
            appjs.count("managementToolbar.bind();"), 1,
            "app.js 需恰好一次 managementToolbar.bind();",
        )
        self.assertEqual(
            appjs.count("window.VixiqManagementDrawerState.create"), 1,
            "app.js 需恰好一次 window.VixiqManagementDrawerState.create",
        )
        self.assertIn(
            "managementMenuExpand: () => managementToolbar.managementMenuExpand()",
            appjs,
        )

        # 分页行必须是工具栏的第一个块，分页内容与右端菜单按钮分离
        for name in ("library", "authors", "wallpapers"):
            bar = self._toolbar_for(name)
            kinds = []
            for child in bar.children:
                if child.has_class("management-pager"):
                    kinds.append("pager")
                elif child.has_class("management-main"):
                    kinds.append("main")
            self.assertIn("pager", kinds, "%s 工具栏缺分页行" % name)
            self.assertIn("main", kinds, "%s 工具栏缺菜单主体" % name)
            self.assertLess(kinds.index("pager"), kinds.index("main"),
                            "%s: 分页行要排在菜单主体之前" % name)
            pager = next(c for c in bar.children if c.has_class("management-pager"))
            inner = [c for c in pager.children if c.has_class("pager-inner")]
            toggles = [c for c in pager.children if c.has_class("management-toggle")]
            self.assertEqual(len(inner), 1, "%s 分页行需要 .pager-inner" % name)
            self.assertEqual(len(toggles), 1, "%s 分页行右端需要一个菜单按钮" % name)
            toggle = toggles[0]
            main_el = next(c for c in bar.children if c.has_class("management-main"))
            self.assertEqual(toggle.get("aria-controls"), main_el.get("id"),
                             "%s: aria-controls 要指向菜单主体" % name)
            self.assertIn("mgmt-menu-toggle", toggle.classes())

        # main / 面板顶部留白归零: 展开态与收起态的分页行都贴住标签栏
        css = (PROJECT_ROOT / "web" / "static" / "common/management-toolbar.css").read_text(encoding="utf-8")
        self.assertIn("main.management-page { padding-top: 0; }", css)
        self.assertIn("main.management-page .management-panel { padding-top: 0; }", css)
        self.assertIn(".management-toolbar > .management-pager:first-child", css)
        self.assertIn(".mgmt-menu-toggle.is-pinned", css)
        self.assertIn("@media (max-width: 390px)", css)
        for token in ("classList.add('management-panel')",
                      "classList.toggle('management-page'", "padding-top: 4px"):
            self.assertIn(token, toolbar_js if token.startswith("classList") else css, token)

    # ------------------------------------------------------------------ #
    def test_smart_refresh_is_visible(self):
        """刷新按钮要够显眼 (2026-11-17 反馈"不够显眼"): 加大 + 加粗描边 + 淡边框底。"""
        btn = self.doc.find_by_id("smart-refresh")
        self.assertIsNotNone(btn, "missing #smart-refresh")
        svg = btn.find_descendants(lambda e: e.tag == "svg")[0]
        self.assertEqual(svg.get("stroke-width"), "2.3")
        css = (PROJECT_ROOT / "web" / "static" / "style.css").read_text(encoding="utf-8")
        self.assertIn("width: 38px; height: 38px", css)
        self.assertIn("background: rgba(255,255,255,.92)", css)

    # ------------------------------------------------------------------ #
    @unittest.skipUnless(shutil.which("node"), "node is not available")
    def test_node_management_drawer_state(self):
        script = PROJECT_ROOT / "autotest" / "ui" / "test_management_drawer_state.cjs"
        completed = run(
            ["node", str(script)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=15,
        )
        details = "rc=%s\nstdout:\n%s\nstderr:\n%s" % (
            completed.returncode,
            completed.stdout or "",
            completed.stderr or "",
        )
        self.assertEqual(completed.returncode, 0, details)


if __name__ == "__main__":
    unittest.main()
