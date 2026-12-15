// 桌面标签、手机导航和程序内跳转共用一个切页入口。
(function () {
  'use strict';

  function create({ $, $$, onTabChange, actPush, onEnter }) {
    const mMore = $('.m-more');
    const mSheet = $('#m-more-sheet');
    const clearActions = new WeakMap();
    let bound = false;

    function isTabActive(name) {
      const page = $('#tab-' + name);
      return !!(page && page.classList.contains('active'));
    }

    function setMoreOpen(open) {
      if (mSheet) mSheet.classList.toggle('hidden', !open);
      if (mMore) mMore.setAttribute('aria-expanded', String(open));
    }

    function switchTab(name) {
      $$('.tab').forEach(x => x.classList.toggle('active', x.dataset.tab === name));
      $$('.m-tab').forEach(x => x.classList.toggle('active', x.dataset.mtab === name));
      setMoreOpen(false);
      $$('.tabpage').forEach(p => p.classList.toggle('active', p.id === 'tab-' + name));
      onTabChange(name);
      document.dispatchEvent(new CustomEvent('vixiq:tab-change', { detail: { name } }));
      actPush('NAV', '切换页面 → ' + name, {});
      onEnter[name]?.();
    }

    function attachInputClear(input, onClear) {
      const wrap = input.closest('.search-box, .combo');
      const btn = wrap && wrap.querySelector('.input-clear');
      if (!btn) return;
      if (clearActions.has(input)) {
        clearActions.set(input, onClear);
        input._clearSync();
        return;
      }
      clearActions.set(input, onClear);
      // 改筛选值后只同步清空按钮。派发 input 事件会意外展开作者或标签下拉框。
      const sync = () => { btn.hidden = !input.value.trim(); };
      input._clearSync = sync;
      input.addEventListener('input', sync);
      input.addEventListener('keyup', sync);
      btn.addEventListener('click', () => {
        input.value = '';
        sync();
        input.focus();
        clearActions.get(input)?.();
      });
      sync();
    }

    function initMobileFilterSheet() {
      const btn = $('#lib-filter-btn');
      const sheet = $('#lib-filters');
      if (!btn || !sheet) return;
      const done = $('#lib-filter-done');
      let focusTimer = null;
      const setOpen = open => {
        // 用户可能在抽屉动画结束前切页，取消排队的焦点切换。
        if (focusTimer !== null) clearTimeout(focusTimer);
        focusTimer = null;
        sheet.classList.toggle('m-open', open);
        document.body.classList.toggle('lib-filter-open', open);
        btn.setAttribute('aria-expanded', String(open));
        if (!open) return;
        const first = sheet.querySelector('input, select, button');
        if (first) focusTimer = setTimeout(() => {
          focusTimer = null;
          first.focus({ preventScroll: true });
        }, 60);
      };
      // 显式关闭时先把焦点还给触发按钮，避免焦点留在已隐藏的抽屉按钮上。
      const close = (restoreFocus = false) => {
        setOpen(false);
        if (restoreFocus) btn.focus({ preventScroll: true });
      };
      btn.addEventListener('click', () => setOpen(!sheet.classList.contains('m-open')));
      if (done) done.addEventListener('click', () => close(true));
      document.addEventListener('click', e => {
        if (!document.body.classList.contains('lib-filter-open')) return;
        if (!e.target.closest('#lib-filters, #lib-filter-btn')) close();
      });
      document.addEventListener('keydown', e => {
        if (e.key === 'Escape' && document.body.classList.contains('lib-filter-open')) close(true);
      });
      document.addEventListener('vixiq:tab-change', () => close());
      window.addEventListener('pagehide', () => close());
    }

    function initBackToTop() {
      const btn = $('#to-top');
      const scroller = $('main') || document.scrollingElement;
      if (!btn || !scroller) return;
      const onScroll = () => btn.classList.toggle('show', scroller.scrollTop > 400);
      scroller.addEventListener('scroll', onScroll, { passive: true });
      onScroll();
      btn.addEventListener('click', () => scroller.scrollTo({ top: 0, behavior: 'smooth' }));
      // 公开发布包可能不含立绘。按首页相对路径探测，缺图时显示纯色箭头。
      const probe = new Image();
      probe.onerror = () => btn.classList.add('no-img');
      probe.src = 'static/to-top.png';
    }

    function bind() {
      if (bound) return;
      bound = true;
      // 管理抽屉的 #mgmt-peek 和手机的「更多」也有标签样式，但不是页面入口。
      $$('.tab[data-tab]').forEach(t => t.addEventListener('click', () => switchTab(t.dataset.tab)));
      $$('.m-tab[data-mtab]').forEach(btn => btn.addEventListener('click', () => switchTab(btn.dataset.mtab)));
      if (mMore && mSheet) {
        mMore.addEventListener('click', ev => {
          ev.stopPropagation();
          setMoreOpen(mSheet.classList.contains('hidden'));
        });
        mSheet.addEventListener('click', ev => {
          const button = ev.target.closest('button[data-mtab]');
          if (button) switchTab(button.dataset.mtab);
          else if (ev.target.closest('.m-sheet-close')) setMoreOpen(false);
        });
      }
      initMobileFilterSheet();
      initBackToTop();
    }

    return { isTabActive, switchTab, attachInputClear, bind };
  }

  window.VixiqAppNavigation = { create };
})();
