// management-toolbar.js
// 三管理页（library / authors / wallpapers）共享的吸顶菜单控制器。
// 持久模式：随滚动 / 保持展开；三页分别记忆。自动模式滚到顶自然展开，向下超过阈值收起。
// 标签栏全宽的浅延迟悬停只做临时预览，不改变持久模式。
(function () {
  'use strict';

  var STATE = window.ManagementDrawerState;
  if (!STATE) return;

  var TABS = ['library', 'authors', 'wallpapers'];
  var INTENT_TTL = 1800;      // 用户意图有效期（ms）
  var MODE_KEY = 'vixiq.mgmt.mode.v1';
  var PEEK_DELAY = 160;       // 标签栏悬停的浅延迟
  var PEEK_CLOSE_DELAY = 220;

  var main = document.querySelector('main');
  if (!main) return;

  var state = new STATE({ high: 160, low: 80 });
  var toolbars = {};   // name -> {bar, extra, toggle, main}
  var sections = {};   // name -> section
  var active = null;
  var modes = { library: 'auto', authors: 'auto', wallpapers: 'auto' };

  function $(sel, ctx) { return (ctx || document).querySelector(sel); }
  function $all(sel, ctx) { return Array.prototype.slice.call((ctx || document).querySelectorAll(sel)); }

  function loadModes() {
    try {
      var raw = JSON.parse(localStorage.getItem(MODE_KEY) || '{}');
      TABS.forEach(function (n) { if (raw && raw[n] === 'pinned') modes[n] = 'pinned'; });
    } catch (e) {}
  }

  function saveMode(name, mode) {
    modes[name] = mode === 'pinned' ? 'pinned' : 'auto';
    try { localStorage.setItem(MODE_KEY, JSON.stringify(modes)); } catch (e) {}
  }

  function collect() {
    $all('.management-toolbar[data-management]').forEach(function (bar) {
      var name = bar.getAttribute('data-management');
      if (TABS.indexOf(name) === -1) return;
      toolbars[name] = {
        bar: bar,
        extra: $('.management-extra', bar),
        main: $('.management-main', bar),
        pager: $('.management-pager', bar),
        toggle: $('.management-toggle', bar)
      };
      var sec = bar.closest('#tab-' + name) || bar.parentElement;
      sections[name] = sec;
      if (bar.parentElement && bar.parentElement.classList) {
        bar.parentElement.classList.add('management-panel');
      }
    });
    var tab = $('.tabpage.active');
    if (tab && tab.id && tab.id.indexOf('tab-') === 0) {
      var nm = tab.id.slice(4);
      if (TABS.indexOf(nm) !== -1) active = nm;
    }
  }

  function isActive(name) { return name === active; }
  function activeToolbar() { return active ? toolbars[active] : null; }

  function focusedExtra() {
    var t = activeToolbar();
    if (!t || !t.extra) return false;
    var ae = document.activeElement;
    return !!(ae && t.extra.contains(ae));
  }

  // ---- 统一按钮状态 ----
  var lastPaintCompact = null;

  function toggleCopy(compact, mode) {
    if (mode === 'pinned') {
      return { label: '收起菜单', icon: '📌', title: '保持展开，点击收起菜单' };
    }
    if (compact) {
      return { label: '展开菜单', icon: '▴', title: '随滚动；点击展开并保持' };
    }
    return { label: '固定展开', icon: '▾', title: '随滚动；点击固定展开' };
  }

  function paintToggles() {
    TABS.forEach(function (n) {
      var t = toolbars[n];
      if (!t || !t.toggle) return;
      var on = n === active;
      var compact = on ? !!state.compact : false;
      var mode = on ? state.mode : modes[n];
      var copy = toggleCopy(compact, mode);
      var btn = t.toggle;
      var text = $('.mgmt-toggle-text, .wf-pager-toggle-text', btn);
      var icon = $('.mgmt-toggle-icon, .wf-pager-toggle-icon', btn);
      if (text && text.textContent !== copy.label) text.textContent = copy.label;
      if (icon && icon.textContent !== copy.icon) icon.textContent = copy.icon;
      if (btn.getAttribute('aria-expanded') !== (compact ? 'false' : 'true')) {
        btn.setAttribute('aria-expanded', compact ? 'false' : 'true');
      }
      if (btn.title !== copy.title) btn.title = copy.title;
      if (btn.getAttribute('aria-label') !== copy.label) btn.setAttribute('aria-label', copy.label);
      if (btn.getAttribute('data-mode') !== (mode === 'pinned' ? 'pinned' : 'auto')) {
        btn.setAttribute('data-mode', mode === 'pinned' ? 'pinned' : 'auto');
      }
      btn.classList.toggle('is-pinned', mode === 'pinned');
    });
  }

  function applyCompactClass(compact) {
    main.classList.toggle('management-compact', !!compact);
  }

  // ---- 布局保护 + settle 世代 ----
  var settleGen = 0;

  function paint(force) {
    if (!active) { paintPeek(); return; }
    var compact = !!state.compact;
    var changed = force || compact !== lastPaintCompact;
    lastPaintCompact = compact;
    if (changed) {
      // 开合本身会回流；布局锁避免回流被当成用户滚动再次开合
      try { state.beginLayout(); } catch (e) {}
      applyCompactClass(compact);
      if (!compact) peekClose();
      try { window.closeLibRedownload && window.closeLibRedownload(); } catch (e) {}
      var gen = ++settleGen;
      requestAnimationFrame(function () {
        requestAnimationFrame(function () {
          if (gen !== settleGen) return;
          try { state.settle(main.scrollTop); } catch (e) {}
          measure();
        });
      });
    }
    paintToggles();
    paintPeek();
  }

  // ---- 测量：结果定位避开吸顶高度 ----
  var measureRaf = 0;
  var lastMargins = {};
  var lastMainMargin = null;

  function measure() {
    if (!active) return;
    var t = activeToolbar();
    if (!t || !t.bar) return;
    if (!isActive(active)) return;
    var bar = t.bar;
    var rect = bar.getBoundingClientRect();
    if (rect.height === 0 && rect.width === 0) return;
    var barH = rect.height;
    var sec = sections[active];
    if (sec) {
      var mg = String(Math.round(barH + 12)) + 'px';
      if (lastMargins[active] !== mg) {
        lastMargins[active] = mg;
        sec.style.setProperty('--management-scroll-margin', mg);
      }
      if (lastMainMargin !== mg) {
        lastMainMargin = mg;
        main.style.setProperty('--management-scroll-margin', mg);
      }
    }
  }

  function scheduleMeasure() {
    if (measureRaf) return;
    measureRaf = requestAnimationFrame(function () {
      measureRaf = 0;
      measure();
    });
  }

  // ---- 标签栏浮层：整条 nav.tabs 都能触发，只做临时预览 ----
  var nav = document.querySelector('nav.tabs');
  var peekBtn = document.getElementById('mgmt-peek');
  var peekTimer = 0;
  var peekSuppress = false;

  function peekEligible() {
    return !!active && state.mode === 'auto' && state.compact;
  }

  function peekNoAnim() {
    main.classList.add('management-peek-noanim');
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        main.classList.remove('management-peek-noanim');
      });
    });
  }

  function peekOpen() {
    if (!peekEligible() || peekSuppress) return;
    clearTimeout(peekTimer);
    if (!main.classList.contains('management-peek')) {
      peekNoAnim();
      main.classList.add('management-peek');
    }
    if (peekBtn) peekBtn.setAttribute('aria-expanded', 'true');
  }

  function peekClose(suppress) {
    clearTimeout(peekTimer);
    if (main.classList.contains('management-peek')) peekNoAnim();
    main.classList.remove('management-peek');
    if (peekBtn) peekBtn.setAttribute('aria-expanded', 'false');
    if (suppress !== false) peekSuppress = true;
  }

  function peekFocused() {
    var t = activeToolbar();
    if (!t || !t.bar || !document.activeElement) return false;
    if (peekBtn && peekBtn.contains(document.activeElement)) return false;
    return t.bar.contains(document.activeElement);
  }

  function peekSchedule() {
    if (!peekEligible() || peekSuppress) return;
    if (main.classList.contains('management-peek')) return;
    clearTimeout(peekTimer);
    peekTimer = setTimeout(peekOpen, PEEK_DELAY);
  }

  function peekCloseSoon() {
    clearTimeout(peekTimer);
    peekTimer = setTimeout(function () {
      if (peekFocused()) return;
      peekClose(true);
    }, PEEK_CLOSE_DELAY);
  }

  function paintPeek() {
    if (!peekBtn) return;
    if (peekEligible()) {
      peekBtn.removeAttribute('hidden');
    } else {
      peekBtn.setAttribute('hidden', '');
      peekClose(false);
    }
  }

  // ---- 意图方向记录（带 TTL） ----
  var intentAt = 0;

  function setIntent(dir) {
    if (!active) return false;
    if (dir === 0) { state.intent = 0; intentAt = 0; return false; }
    intentAt = Date.now();
    var changed = state.input(dir, main.scrollTop);
    if (changed) paint(false);
    return changed;
  }

  function decayIntent() {
    if (intentAt && Date.now() - intentAt > INTENT_TTL) {
      state.intent = 0;
      intentAt = 0;
    }
  }

  // ---- 滚动 ----
  var scrollRaf = 0;
  var dragging = false;
  var dragStartTop = 0;

  function onScroll() {
    if (!active) return;
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(function () {
      scrollRaf = 0;
      if (!active) return;
      decayIntent();
      var top = main.scrollTop;
      if (main.classList.contains('management-peek') && !peekFocused()) peekClose(true);

      if (dragging) {
        var diff = top - dragStartTop;
        if (Math.abs(diff) >= 2) {
          setIntent(diff > 0 ? 1 : -1);
          dragStartTop = top;
        }
      }

      var fe = focusedExtra();
      var changed = false;
      try { changed = state.scroll(top, { focusedExtra: fe }); } catch (e) {}
      if (changed) paint(false);
    });
  }

  // ---- wheel ----
  function inScrollableOverlay(el) {
    return !!(el && el.closest && el.closest('.combo-list, .lib-menu, .lib-redownload-menu, .dropdown-menu'));
  }

  function onWheel(e) {
    if (!active) return;
    if (inScrollableOverlay(e.target)) return;
    var dy = e.deltaY;
    if (!dy) return;
    decayIntent();
    var changed = setIntent(dy > 0 ? 1 : -1);
    if (!changed) {
      var fe = focusedExtra();
      try { changed = state.scroll(main.scrollTop, { focusedExtra: fe }); } catch (err) {}
      if (changed) paint(false);
    }
  }

  // ---- keydown ----
  function isEditable(el) {
    if (!el) return false;
    var tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (el.isContentEditable) return true;
    return false;
  }

  function onKeydown(e) {
    if (!active) return;
    if (e.key === 'Escape' && main.classList.contains('management-peek')) {
      // 只有焦点在临时菜单正文内才退回叠三角；页码/输入框/标签等保留原焦点
      var t = activeToolbar();
      var inMenu = !!(t && t.main && document.activeElement
                      && t.main.contains(document.activeElement));
      if (inMenu && peekBtn) peekBtn.focus();
      peekClose(true);
      return;
    }
    if (isEditable(document.activeElement)) return;
    var k = e.key;
    if (k === 'Home') {
      decayIntent();
      setIntent(-1);
      var ch = state.expand();
      if (ch) paint(false);
      return;
    }
    var dir = 0;
    if (k === 'ArrowDown' || k === 'PageDown' || k === ' ' || k === 'Spacebar' || k === 'End') dir = 1;
    else if (k === 'ArrowUp' || k === 'PageUp') dir = -1;
    if (!dir) return;
    decayIntent();
    var changed = setIntent(dir);
    if (!changed) {
      var fe = focusedExtra();
      try { changed = state.scroll(main.scrollTop, { focusedExtra: fe }); } catch (err) {}
      if (changed) paint(false);
    }
  }

  // ---- touch ----
  var touchStartY = 0;
  var touchActive = false;

  function onTouchStart(e) {
    if (!active) return;
    if (!e.touches || e.touches.length !== 1) { touchActive = false; return; }
    touchActive = true;
    touchStartY = e.touches[0].clientY;
  }

  function onTouchMove(e) {
    if (!active || !touchActive) return;
    if (!e.touches || e.touches.length !== 1) return;
    if (inScrollableOverlay(e.target)) return;
    var dy = e.touches[0].clientY - touchStartY;
    if (Math.abs(dy) <= 4) return;
    decayIntent();
    // 手指向下 = 内容上移 = 向上意图
    var changed = setIntent(dy > 0 ? -1 : 1);
    touchStartY = e.touches[0].clientY;
    if (!changed) {
      var fe = focusedExtra();
      try { changed = state.scroll(main.scrollTop, { focusedExtra: fe }); } catch (err) {}
      if (changed) paint(false);
    }
  }

  function onTouchEnd() {
    touchActive = false;
  }

  // ---- pointer：清意图 + 滚动条拖动 ----
  var dragStartRegistered = false;

  function onPointerDown(e) {
    if (!active) return;
    var rect = main.getBoundingClientRect();
    var x = e.clientX;
    var isScrollbar = (x >= rect.right - 22);
    if (isScrollbar) {
      dragging = true;
      dragStartTop = main.scrollTop;
      if (!dragStartRegistered) {
        dragStartRegistered = true;
        document.addEventListener('pointerup', onPointerUp, true);
      }
    } else {
      state.intent = 0;
      intentAt = 0;
    }
  }

  function onPointerUp() {
    dragging = false;
  }

  // ---- 按钮 ----
  function onToolbarClick(e) {
    if (!active) return;
    var t = activeToolbar();
    if (!t) return;
    var toggle = e.target.closest && e.target.closest('.management-toggle');
    if (!toggle || !t.toggle || !t.bar.contains(toggle)) return;
    e.preventDefault();
    var before = state.mode;
    try { state.toggle(main.scrollTop); } catch (err) {}
    if (state.mode !== before) saveMode(active, state.mode);
    paint(true);
  }

  function onToTopClick(e) {
    if (!active) return;
    var btn = e.target.closest && e.target.closest('#to-top');
    if (!btn) return;
    decayIntent();
    var changed = false;
    try { changed = state.expand(); } catch (err) {}
    if (changed) paint(false);
  }

  // ---- tab change ----
  var lastTabName = null;

  function onTabChange(e) {
    var name = e && e.detail && e.detail.name;
    if (!name) return;
    if (name === lastTabName) return;
    lastTabName = name;
    var isMgmt = TABS.indexOf(name) !== -1;
    main.classList.toggle('management-page', isMgmt);
    if (isMgmt) {
      ++settleGen;
      active = name;
      peekClose(false);
      main.scrollTop = 0;
      try { state.reset(modes[name], 0); } catch (err) {}
      lastPaintCompact = null;
      applyCompactClass(false);
      paint(true);
      scheduleMeasure();
    } else {
      active = null;
      ++settleGen;
      main.classList.remove('management-compact');
      lastPaintCompact = null;
      peekClose(true);
      paintPeek();
      main.style.setProperty('--management-scroll-margin', '0px');
      lastMainMargin = '0px';
    }
  }

  // ---- 初始化 ----
  function init() {
    if (!window.ManagementDrawerState) return;
    loadModes();
    collect();
    if (!Object.keys(toolbars).length) return;

    lastTabName = active;
    main.tabIndex = 0;

    main.classList.toggle('management-page', !!active);
    if (active) {
      try { state.reset(modes[active], main.scrollTop); } catch (e) {}
      applyCompactClass(false);
      lastPaintCompact = false;
      paintToggles();
    }
    paintPeek();

    main.addEventListener('scroll', onScroll, { passive: true });
    main.addEventListener('wheel', onWheel, { passive: true });
    document.addEventListener('keydown', onKeydown);
    main.addEventListener('touchstart', onTouchStart, { passive: true });
    main.addEventListener('touchmove', onTouchMove, { passive: true });
    main.addEventListener('touchend', onTouchEnd, { passive: true });
    main.addEventListener('pointerdown', onPointerDown, { passive: true });
    main.addEventListener('click', onToolbarClick);
    document.addEventListener('click', onToTopClick, true);
    document.addEventListener('vixiq:tab-change', onTabChange);

    // 整条标签栏都是悬停触发区；实际标签点击不受影响，没有透明遮罩
    if (nav) {
      nav.addEventListener('mouseenter', function () {
        peekSuppress = false;
        peekSchedule();
      });
      nav.addEventListener('mousemove', function () {
        if (!peekSuppress) peekSchedule();
      });
      nav.addEventListener('mouseleave', peekCloseSoon);
    }

    // 叠三角保留点击与键盘入口
    if (peekBtn) {
      peekBtn.addEventListener('mouseenter', function () { clearTimeout(peekTimer); peekSuppress = false; peekOpen(); });
      peekBtn.addEventListener('mouseleave', peekCloseSoon);
      peekBtn.addEventListener('focus', function () { peekSuppress = false; peekOpen(); });
      peekBtn.addEventListener('blur', peekCloseSoon);
      peekBtn.addEventListener('click', function (e) {
        e.preventDefault();
        if (main.classList.contains('management-peek')) peekClose(true);
        else { peekSuppress = false; peekOpen(); }
      });
    }

    // 光标进入浮出的菜单可继续操作
    TABS.forEach(function (n) {
      var t = toolbars[n];
      if (!t || !t.bar) return;
      t.bar.addEventListener('mouseenter', function () {
        if (main.classList.contains('management-peek')) clearTimeout(peekTimer);
      });
      t.bar.addEventListener('mouseleave', function () {
        if (main.classList.contains('management-peek')) peekCloseSoon();
      });
    });

    if (typeof ResizeObserver === 'function') {
      var ro = new ResizeObserver(function () { scheduleMeasure(); });
      ro.observe(main);
      TABS.forEach(function (n) {
        if (toolbars[n] && toolbars[n].bar) ro.observe(toolbars[n].bar);
      });
    }
    window.addEventListener('resize', scheduleMeasure, { passive: true });

    // 其他页面（如扫描入口）需要暂时展开时使用；不改变持久模式
    window.managementMenuExpand = function () {
      if (!active) return false;
      var changed = false;
      try { changed = state.expand(); } catch (e) {}
      if (changed) paint(false);
      return changed;
    };

    scheduleMeasure();
  }

  init();
})();
