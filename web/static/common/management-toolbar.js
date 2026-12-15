// management-toolbar.js
// 三管理页（library / authors / wallpapers）共享的吸顶菜单控制器。
// 持久模式：随滚动 / 保持展开；三页分别记忆。自动模式滚到顶自然展开，向下超过阈值收起。
// 标签栏全宽的浅延迟悬停只做临时预览，不改变持久模式。
(function () {
  'use strict';

  function create({ createState }) {
    var TABS = ['library', 'authors', 'wallpapers'];
    var INTENT_TTL = 1800;      // 用户意图有效期（ms）
    var MODE_KEY = 'vixiq.mgmt.mode.v1';
    var PEEK_DELAY = 160;       // 标签栏悬停的浅延迟
    var PEEK_CLOSE_DELAY = 220;
    var RESULT_IDS = { library: 'lib-result', authors: 'authors-result', wallpapers: 'wf-result' };
    var PULL_THRESHOLD = 200;   // 拉动累计达到该值后松手展开 (滚轮约 7 格 / 触屏约 7 次)
    var PULL_MAX = 64;          // 列表最大跟手位移
    var PULL_RATIO = 0.55;      // 累计 → 位移的阻尼
    var PULL_IDLE = 240;        // 滚轮停手后回弹等待
    var reduceMotion = false;
    try {
      reduceMotion = !!(window.matchMedia
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch (e) {}

    var main = document.querySelector('main');

    var state = createState({ high: 160, low: 80 });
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
    function activeResult() {
      if (!active) return null;
      var id = RESULT_IDS[active];
      return id ? document.getElementById(id) : null;
    }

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
      if (pullAccum > 0) settlePull(false);   // 重排/尺寸变化时清理临时位移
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
      resetPull(false);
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

    // ---- 顶部跟手拉动 / 阻尼回弹 ----
    var pullAccum = 0, pullIdleTimer = 0, pullGen = 0, pullHint = null, pullExpanding = false;

    function pullEligible() {
      if (!active || dragging) return false;
      try { return state.canPull(main.scrollTop); } catch (e) { return false; }
    }

    function ensurePullHint() {
      if (pullHint) return pullHint;
      pullHint = document.createElement('div');
      pullHint.className = 'mgmt-pull-hint';
      pullHint.setAttribute('aria-live', 'polite');
      document.body.appendChild(pullHint);
      return pullHint;
    }

    function hidePullHint() {
      if (pullHint) pullHint.classList.remove('show');
    }

    function cleanupPullStyle(el) {
      if (!el) return;
      el.classList.remove('mgmt-pull-target');
      el.style.transition = '';
      el.style.transform = '';
    }

    function paintPull() {
      var px = Math.min(PULL_MAX, pullAccum * PULL_RATIO);
      var el = activeResult();
      if (!el || px <= 0) { hidePullHint(); return; }
      pullGen++;
      el.classList.add('mgmt-pull-target');
      el.style.transition = 'none';
      el.style.transform = 'translate3d(0,' + px.toFixed(1) + 'px,0)';
      var hint = ensurePullHint();
      var t = activeToolbar();
      var top = 64;
      if (t && t.pager) {
        var rect = t.pager.getBoundingClientRect();
        if (rect.height) top = rect.bottom + 8;
      }
      hint.style.top = Math.round(top) + 'px';
      hint.textContent = pullAccum >= PULL_THRESHOLD ? '松开展开菜单' : '继续下拉展开菜单';
      hint.classList.add('show');
    }

    function settlePull(animate) {
      clearTimeout(pullIdleTimer);
      pullIdleTimer = 0;
      pullAccum = 0;
      hidePullHint();
      var el = activeResult();
      if (!el) return;
      var gen = ++pullGen;
      el.classList.add('mgmt-pull-target');
      el.style.transition = (animate && !reduceMotion)
        ? 'transform .18s cubic-bezier(.22,.61,.36,1)' : 'none';
      el.style.transform = 'translate3d(0,0,0)';
      if (animate && !reduceMotion) {
        setTimeout(function () {
          if (gen === pullGen) cleanupPullStyle(el);
        }, 220);
      } else {
        cleanupPullStyle(el);
      }
    }

    function resetPull(animate) {
      clearTimeout(pullIdleTimer);
      pullIdleTimer = 0;
      touchActive = false;
      if (pullAccum > 0) { settlePull(!!animate); return; }
      var el = activeResult();
      if (el) { pullGen++; cleanupPullStyle(el); }
      hidePullHint();
    }

    function schedulePullIdle() {
      clearTimeout(pullIdleTimer);
      pullIdleTimer = setTimeout(function () {
        pullIdleTimer = 0;
        if (pullAccum > 0 && pullAccum < PULL_THRESHOLD) settlePull(true);
      }, PULL_IDLE);
    }

    function addPull(distance, opts) {
      opts = opts || {};
      if (pullExpanding || !pullEligible()) return false;
      pullAccum += Math.max(0, Number(distance) || 0);
      if (opts.expandAtThreshold && pullAccum >= PULL_THRESHOLD) {
        // 滚轮达标: 先还原位移, 再接入正常展开过渡
        pullExpanding = true;
        settlePull(true);
        var changed = false;
        try { changed = state.expand(); } catch (e) {}
        if (changed) paint(false);
        pullExpanding = false;
        return true;
      }
      // 触屏达标也只显示「松开展开菜单」, 等手指抬起再展开
      paintPull();
      if (opts.idle) schedulePullIdle();
      return true;
    }

    function finishTouchPull() {
      var reached = pullAccum >= PULL_THRESHOLD;
      touchActive = false;
      if (pullAccum > 0) settlePull(true);
      else hidePullHint();
      if (reached) {
        var changed = false;
        try { changed = state.expand(); } catch (e) {}
        if (changed) paint(false);
      }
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
      if (dy > 0) resetPull(true);
      if (dy < 0 && pullEligible()) {
        // 已在顶部且菜单收起: 向上滚轮转为跟手拉动, 达到阈值再展开
        if (e.cancelable) e.preventDefault();
        decayIntent();
        state.intent = -1;
        intentAt = Date.now();
        addPull(Math.min(Math.abs(dy), 48) * 0.75, { expandAtThreshold: true, idle: true });
        return;
      }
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
      if (e.key === 'Escape') {
        if (pullAccum > 0) settlePull(true);   // 取消跟手: 立即回弹
        if (main.classList.contains('management-peek')) {
          // 只有焦点在临时菜单正文内才退回叠三角；页码/输入框/标签等保留原焦点
          var t = activeToolbar();
          var inMenu = !!(t && t.main && document.activeElement
                          && t.main.contains(document.activeElement));
          if (inMenu && peekBtn) peekBtn.focus();
          peekClose(true);
        }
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
      if (dir < 0) {
        // 键盘是明确动作: 顶部收起态直接展开, 不进入跟手阻尼
        var canPullNow = false;
        try { canPullNow = state.canPull(main.scrollTop); } catch (e2) {}
        if (canPullNow) {
          var chk = state.expand();
          if (chk) paint(false);
          return;
        }
      }
      var changed = setIntent(dir);
      if (!changed) {
        var fe = focusedExtra();
        try { changed = state.scroll(main.scrollTop, { focusedExtra: fe }); } catch (err) {}
        if (changed) paint(false);
      }
    }

    // ---- touch ----
    var touchStartY = 0;
    var touchStartX = 0;
    var touchActive = false;

    function onTouchStart(e) {
      if (!active) return;
      if (!e.touches || e.touches.length !== 1) { touchActive = false; return; }
      touchActive = true;
      touchStartY = e.touches[0].clientY;
      touchStartX = e.touches[0].clientX;
    }

    function onTouchMove(e) {
      if (!active || !touchActive) return;
      if (!e.touches || e.touches.length !== 1) return;
      if (inScrollableOverlay(e.target)) return;
      var dy = e.touches[0].clientY - touchStartY;
      var dx = e.touches[0].clientX - touchStartX;
      if (Math.abs(dy) <= 4) return;
      if (Math.abs(dx) > Math.abs(dy)) {   // 横向触摸不进入菜单手势
        touchActive = false;
        resetPull(true);
        return;
      }
      decayIntent();
      // 手指向下 = 内容上移 = 向上意图; 顶部收起态转为跟手拉动
      if (dy > 0 && pullEligible()) {
        if (e.cancelable) e.preventDefault();
        state.intent = -1;
        intentAt = Date.now();
        addPull(Math.min(dy, 32), { expandAtThreshold: false, idle: false });
        touchStartY = e.touches[0].clientY;
        touchStartX = e.touches[0].clientX;
        return;
      }
      if (dy < 0) resetPull(true);
      var changed = setIntent(dy > 0 ? -1 : 1);
      touchStartY = e.touches[0].clientY;
      touchStartX = e.touches[0].clientX;
      if (!changed) {
        var fe = focusedExtra();
        try { changed = state.scroll(main.scrollTop, { focusedExtra: fe }); } catch (err) {}
        if (changed) paint(false);
      }
    }

    function onTouchEnd() {
      if (!touchActive) return;
      finishTouchPull();
    }

    function onTouchCancel() {
      if (!touchActive) return;
      touchActive = false;
      if (pullAccum > 0) settlePull(true);
      else hidePullHint();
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
        if (pullAccum > 0) settlePull(true);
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
      resetPull(false);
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
        resetPull(false);
        active = name;
        peekClose(false);
        main.scrollTop = 0;
        try { state.reset(modes[name], 0); } catch (err) {}
        lastPaintCompact = null;
        applyCompactClass(false);
        paint(true);
        scheduleMeasure();
      } else {
        resetPull(false);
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

    // ---- 绑定（可重复调用，仅注册一次） ----
    var bound = false;
    function bind() {
      if (bound || !main) return;
      bound = true;
      loadModes();
      collect();
      if (!Object.keys(toolbars).length) { bound = false; return; }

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
      // 跟手拉动时需要 preventDefault 原生滚动/回弹, 因此这两项不能 passive
      main.addEventListener('wheel', onWheel, { passive: false });
      document.addEventListener('keydown', onKeydown);
      main.addEventListener('touchstart', onTouchStart, { passive: true });
      main.addEventListener('touchmove', onTouchMove, { passive: false });
      main.addEventListener('touchend', onTouchEnd, { passive: true });
      main.addEventListener('touchcancel', onTouchCancel, { passive: true });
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

      scheduleMeasure();
    }

    // 其他页面（如扫描入口）需要暂时展开时使用；不改变持久模式
    function managementMenuExpand() {
      if (!active) return false;
      resetPull(false);
      var changed = false;
      try { changed = state.expand(); } catch (e) {}
      if (changed) paint(false);
      return changed;
    }

    return { bind: bind, managementMenuExpand: managementMenuExpand };
  }

  window.VixiqManagementToolbar = { create: create };
})();
