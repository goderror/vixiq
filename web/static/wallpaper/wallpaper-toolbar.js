(function () {
  'use strict';

  function create({
    shared, wallBatchResetView, wallSyncSelectionUI, wallSelectedKeys,
    wallSyncScopeUI, wallSyncFiltersUI, wallSyncSortUI, wallPaintSearchClear, initBoxSelect,
    wallSelectEntry, wallUnselectEntry, wallEntryById, wallIsSelected, $, closeLibModal,
    wallSetScope, wallSetSortField, wallSetSortOrder, wallClearSelection,
    wallSelectAllToggle, wallFilesPaint, wallToggleFavorite, wallToggleDupe,
    wallQuickFavorite, wallQuickFavoriteSelected, wallBatchAction, wallEntryDetails,
    wallGroupView, wallBatchView, wallFilesPreview, wallLibraryPreview, wallGoPage,
    wallFilesToggle, wallLibToggle, wallPaintScanSummary, wallFilesLoad, wallScanResume,
  }) {
    const { WFA } = shared;

    const WF_MENUS = ['wf-sort-menu', 'wf-filters', 'wf-tools-menu', 'wf-batch-menu'];

    // ---- 下拉菜单: 点外部/Esc 关闭, 焦点回入口 ----
    function wfCloseMenus() {
      WF_MENUS.forEach(id => {
        const menu = document.getElementById(id);
        if (menu) menu.hidden = true;
      });
      shared.menuTrigger?.setAttribute('aria-expanded', 'false');
      shared.menuTrigger = null;
    }

    function wfMenuBottomGuard() {
      const nav = document.querySelector('.m-nav');
      return nav && getComputedStyle(nav).display !== 'none' ? 74 : 8;
    }

    // 所有壁纸弹层统一视口定位: 左侧按钮左对齐, 右侧靠右, 空间不足翻到上方.
    function wfPositionMenu(btn, menu) {
      if (!btn || !menu || menu.hidden) return;
      const margin = 8, gap = 6, vw = window.innerWidth, vh = window.innerHeight;
      menu.style.position = 'fixed';
      menu.style.right = 'auto';
      menu.style.left = '0px';
      menu.style.top = '0px';
      menu.style.width = '';
      menu.style.maxWidth = (vw - margin * 2) + 'px';
      menu.style.maxHeight = '';
      menu.style.overflowY = '';
      const br = btn.getBoundingClientRect();
      let mw = menu.offsetWidth;
      if (mw > vw - margin * 2) {
        menu.style.width = (vw - margin * 2) + 'px';
        mw = vw - margin * 2;
      }
      const mh = menu.offsetHeight;
      const bottomGuard = wfMenuBottomGuard();
      const left = Math.min(Math.max(margin, br.left), Math.max(margin, vw - mw - margin));
      let top = br.bottom + gap;
      let maxH = vh - bottomGuard - top;
      if (maxH < Math.min(mh, 180)) {
        const above = br.top - gap - margin;
        if (above > maxH) {
          maxH = above;
          top = above >= mh ? br.top - gap - mh : margin;
        }
      }
      menu.style.left = Math.round(left) + 'px';
      menu.style.top = Math.round(Math.max(margin, top)) + 'px';
      menu.style.maxHeight = Math.max(120, Math.floor(maxH)) + 'px';
      menu.style.overflowY = 'auto';
    }

    function wfOpenMenuIds() {
      return WF_MENUS.filter(id => {
        const m = document.getElementById(id);
        return m && !m.hidden;
      });
    }

    function wfToggleMenu(btn, menuId) {
      const menu = document.getElementById(menuId);
      if (!menu) return;
      const open = menu.hidden || shared.menuTrigger !== btn;
      wfCloseMenus();
      menu.hidden = !open;
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      shared.menuTrigger = open ? btn : null;
      if (open && menuId === 'wf-batch-menu') {
        wallBatchResetView(btn.dataset.wfBatchStart || 'main');
        wallSyncSelectionUI();
      }
      if (open) {
        wfPositionMenu(btn, menu);
        const scope = menuId === 'wf-batch-menu'
          ? menu.querySelector('.wf-batch-view:not([hidden])') : menu;
        const first = menuId === 'wf-batch-menu'
          ? scope?.querySelector('button[role="menuitem"]:not([disabled])')
          : scope?.querySelector('button:not([disabled])');
        if (first) first.focus();
      }
    }

    // ---- 工具栏布局: 桌面两行; 窄窗把范围/排序/筛选收成第二行 ----
    function initWallpaperToolbarLayout() {
      const bar = document.querySelector('#tab-wallpapers .management-toolbar');
      if (!bar || bar.dataset.wfLayout === '1') return;
      bar.dataset.wfLayout = '1';
      const primary = bar.querySelector('.management-primary');
      const searchBox = bar.querySelector('.wf-search-box');
      const toolsWrap = bar.querySelector('.wf-tools-wrap');
      const filtersRow = document.getElementById('wf-extra-tools');
      const scopeGroup = document.getElementById('wf-scope');
      const scopeSelect = document.getElementById('wf-scope-select');
      const sortWrap = bar.querySelector('.wf-sort-wrap');
      const selectAll = document.getElementById('wf-select-all');
      const clearSelection = document.getElementById('wf-clear-selection');
      const filterWrap = bar.querySelector('.wf-filter-wrap');
      const filterMenu = document.getElementById('wf-filters');
      const ownership = document.getElementById('wf-ownership');
      const work = document.getElementById('wf-work-filter');
      const group = document.getElementById('wf-group-filter');
      const artworkTag = document.getElementById('wf-artwork-tag-filter');
      const source = document.getElementById('wf-source-filter');
      const ownershipField = document.getElementById('wf-ownership-field')
        || ownership?.closest('.wf-field');
      const workField = document.getElementById('wf-work-field') || work?.closest('.wf-field');
      const groupField = document.getElementById('wf-group-field') || group?.closest('.wf-field');
      const artworkTagField = document.getElementById('wf-artwork-tag-field')
        || artworkTag?.closest('.wf-field');
      const sourceField = document.getElementById('wf-source-field') || source?.closest('.wf-field');
      const favorite = document.getElementById('wf-favorite-only');
      const dupe = document.getElementById('wf-dupe-only');
      const clearBtn = document.getElementById('wf-clear-filters');
      const spacer = bar.querySelector('.wf-filter-spacer');
      const selectionWrap = document.getElementById('wf-selection-wrap');
      const summary = document.getElementById('wf-folder-summary');
      if (!primary || !searchBox || !toolsWrap || !filtersRow || !scopeGroup || !scopeSelect
          || !sortWrap || !selectAll || !clearSelection || !filterWrap || !filterMenu
          || !ownership || !work || !group || !artworkTag || !source
          || !ownershipField || !workField
          || !groupField || !artworkTagField || !sourceField || !favorite || !dupe || !clearBtn
          || !spacer || !selectionWrap) return;
      // ownership 包装节点没有专用 id 时补一个, 便于移动
      if (!ownershipField.id) ownershipField.id = 'wf-ownership-field';

      // 多字段筛选以表单分组提供语义; display:contents 不影响两行布局。
      const filterGroup = document.createElement('span');
      filterGroup.className = 'wf-filter-group';
      filterGroup.setAttribute('role', 'group');
      filterGroup.setAttribute('aria-label', '筛选条件');
      filterGroup.append(ownershipField, workField, groupField, artworkTagField, sourceField,
        favorite, dupe, clearBtn);

      // 已选菜单移出会随收起态隐藏的 .management-main, 让分页行的「已选 N」
      // 在收起时也能打开同一面板; 菜单本身是 fixed 定位, DOM 位置不影响显示。
      const batchMenu = document.getElementById('wf-batch-menu');
      const tabRoot = document.getElementById('tab-wallpapers');
      if (batchMenu && tabRoot && batchMenu.parentElement !== tabRoot) tabRoot.appendChild(batchMenu);

      const mq = window.matchMedia('(max-width: 980px)');
      // ≤380: 壁纸夹摘要放进首行靠「工具」, 给第二行腾出全选/排序/快捷操作的位置。
      const mqNarrow = window.matchMedia('(max-width: 380px)');
      function layoutSummary() {
        if (!summary) return;
        const inPrimary = summary.parentElement === primary;
        if (mqNarrow.matches && !inPrimary) {
          primary.insertBefore(summary, toolsWrap);
          primary.classList.add('wf-summary-primary');
        } else if (!mqNarrow.matches && inPrimary) {
          filtersRow.insertBefore(summary, selectionWrap);
          primary.classList.remove('wf-summary-primary');
        }
      }
      mqNarrow.addEventListener('change', () => {
        const focusKey = wfFocusKey();
        layoutSummary();
        wfRestoreLayoutFocus(focusKey);
      });
      // 断点重排会移动或隐藏焦点控件; 重排后恢复到同一控件, 不可见时退到同类入口。
      // resize 时菜单可能先被收起, 焦点已落到 body —— 记住最后一次在壁纸页内的焦点作为兜底。
      let wfLastFocusKey = '';
      function wfKeyFor(ae) {
        if (!ae || !ae.closest || !ae.closest('#tab-wallpapers')) return '';
        if (ae.id) return '#' + ae.id;
        const scopeBtn = ae.closest('[data-wf-scope]');
        return scopeBtn ? `#wf-scope [data-wf-scope="${scopeBtn.dataset.wfScope}"]` : '';
      }
      if (tabRoot) {
        tabRoot.addEventListener('focusin', e => {
          const k = wfKeyFor(e.target);
          if (k) wfLastFocusKey = k;
        });
      }
      function wfRestoreLayoutFocus(key) {
        if (!key) return;
        let el = null;
        try { el = document.querySelector(key); } catch (e) { el = null; }
        if (el && el.getClientRects().length) { el.focus(); return; }
        const fallback = key.indexOf('#wf-scope') === 0
          ? document.getElementById('wf-scope-select')
          : (mq.matches ? document.getElementById('wf-filter-btn')
                        : document.getElementById('wf-work-filter'));
        if (fallback && fallback.getClientRects().length) fallback.focus();
      }
      function wfFocusKey() {
        return wfKeyFor(document.activeElement) || wfLastFocusKey;
      }
      function apply(compact, keepFocus) {
        const focusKey = keepFocus ? wfFocusKey() : '';
        WFA.compact = compact;
        wfCloseMenus();
        if (compact) {
          primary.insertBefore(scopeSelect, searchBox);
          filtersRow.insertBefore(sortWrap, filterWrap);
          filtersRow.insertBefore(clearSelection, spacer);
          filtersRow.insertBefore(selectAll, spacer);
          filterMenu.append(filterGroup);
          scopeGroup.hidden = true;
          scopeSelect.hidden = false;
        } else {
          primary.insertBefore(selectAll, toolsWrap);
          primary.insertBefore(clearSelection, selectAll);
          primary.insertBefore(sortWrap, clearSelection);
          primary.insertBefore(scopeSelect, scopeGroup.nextSibling);
          filterWrap.after(filterGroup);
          scopeGroup.hidden = false;
          scopeSelect.hidden = true;
        }
        wallSyncScopeUI();
        wallSyncFiltersUI();
        wallSyncSortUI();
        wallSyncSelectionUI();
        wallPaintSearchClear();
        layoutSummary();
        wfRestoreLayoutFocus(focusKey);
      }
      mq.addEventListener('change', e => apply(e.matches, true));
      apply(mq.matches, false);

      // 下拉触发按钮与菜单的对应关系 (HTML 只写按钮 ID, 这里统一接线)
      [['wf-sort-btn', 'wf-sort-menu'], ['wf-filter-btn', 'wf-filters'],
       ['wf-tools-btn', 'wf-tools-menu'], ['wf-selection-btn', 'wf-batch-menu']]
        .forEach(([btnId, menuId]) => {
          const b = document.getElementById(btnId);
          if (b) b.dataset.wfMenu = menuId;
        });
      document.addEventListener('click', e => {
        if (e.target.closest('[data-wf-menu]') || e.target.closest('.lib-menu')) return;
        const open = wfOpenMenuIds();
        if (!open.length) return;
        const trigger = shared.menuTrigger;
        wfCloseMenus();
        // 点空白处关闭时把焦点还给入口; 点到其他交互控件则保留用户的新焦点
        const focusable = e.target.closest(
          'input, select, textarea, button, a, [contenteditable="true"]');
        if (!focusable && trigger && trigger.getClientRects().length) trigger.focus();
      });
      // 跨断点/改窗口/页面滚动时可靠收起, 避免弹层悬在错误位置
      window.addEventListener('resize', () => { if (wfOpenMenuIds().length) wfCloseMenus(); });
      const main = document.querySelector('main');
      if (main) main.addEventListener('scroll', () => {
        if (wfOpenMenuIds().length) wfCloseMenus();
      }, { passive: true });
      if (main) {
        new MutationObserver(() => {
          wallSyncSelectionUI();
        }).observe(main, { attributes: true, attributeFilter: ['class'] });
      }
    }

    // 壁纸页框选: 复用图库的矩形/阈值/边缘滚动, 按卡片条目 ID 操作两套选择集合。
    // 普通拖拽追加, Ctrl/⌘ 拖拽取消框内; 只处理当前页实际显示的卡片, 其他页选择保留。
    function initWallBoxSelect() {
      const root = document.getElementById('tab-wallpapers');
      const container = document.getElementById('wf-result');
      if (!root || !container || container.dataset.wfBoxBound === '1') return;
      container.dataset.wfBoxBound = '1';
      initBoxSelect(container, {
        grid: '.wf-grid',
        card: '.wf-card',
        key: card => card.dataset.entryId || '',
        add: wallSelectEntry,
        remove: wallUnselectEntry,
        sync: wallSyncSelectionUI,
        syncChecks: () => {
          container.querySelectorAll('.wf-card').forEach(card => {
            const f = wallEntryById(card.dataset.entryId);
            const on = !!f && wallIsSelected(f);
            card.classList.toggle('is-selected', on);
            const cb = card.querySelector('input[data-name], input[data-lib-id]');
            if (cb) cb.checked = on;
          });
        },
        // 缩略图允许起拖; 超过阈值时由 flag 吞掉随后补发的点击, 单击仍走预览
        allow: '.wf-thumb',
        exclude: 'input, button, a, select, textarea, .wf-pick, .wf-card-actions, '
          + '.wf-name, .wf-line, .wf-badges, .wf-meta, .tag',
        flagHost: root,
        flagKey: 'wfBoxDragged',
        flagTtl: 400,
      });
    }

    function wallFilesEnter() {
      const root = $('#tab-wallpapers');
      if (!root._adminBound) {
        root._adminBound = true;
        initWallpaperToolbarLayout();
        initWallBoxSelect();
        // 壁纸详情弹窗: 打开时焦点进入弹窗, Tab 只在弹窗内循环, Esc 关闭并恢复原入口。
        const libModal = document.getElementById('lib-modal');
        if (libModal && !libModal.dataset.wfKeys) {
          libModal.dataset.wfKeys = '1';
          libModal.addEventListener('keydown', e => {
            if (libModal.style.display === 'none') return;
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              closeLibModal();
              return;
            }
            if (e.key !== 'Tab') return;
            const focusables = [...libModal.querySelectorAll(
              'button:not([disabled]), [href], input:not([disabled]), '
              + 'select:not([disabled]), textarea:not([disabled]), '
              + '[tabindex]:not([tabindex="-1"])')]
              .filter(el => el.getClientRects().length);
            if (!focusables.length) { e.preventDefault(); return; }
            const first = focusables[0], last = focusables[focusables.length - 1];
            const active = document.activeElement;
            if (e.shiftKey && (active === first || !libModal.contains(active))) {
              e.preventDefault();
              last.focus();
            } else if (!e.shiftKey && (active === last || !libModal.contains(active))) {
              e.preventDefault();
              first.focus();
            }
          });
        }
        root.addEventListener('click', e => {
          // 拖拽框选刚结束的这次 click 不再触发预览/勾选
          if (root.dataset.wfBoxDragged === '1') {
            delete root.dataset.wfBoxDragged;
            return;
          }
          const trigger = e.target.closest('[data-wf-menu]');
          if (trigger) {
            e.preventDefault();
            wfToggleMenu(trigger, trigger.dataset.wfMenu);
            return;
          }
          const scope = e.target.closest('[data-wf-scope]');
          if (scope) { wallSetScope(scope.dataset.wfScope); return; }
          const sortField = e.target.closest('[data-wf-sort]');
          if (sortField) { wallSetSortField(sortField.dataset.wfSort); return; }
          const sortOrder = e.target.closest('[data-wf-order]');
          if (sortOrder) { wallSetSortOrder(sortOrder.dataset.wfOrder); return; }
          if (e.target.closest('#wf-clear-selection')) { wallClearSelection(); return; }
          if (e.target.closest('#wf-select-all')) { wallSelectAllToggle(); return; }
          const unsel = e.target.closest('[data-wf-unselect]');
          if (unsel) {
            wallUnselectEntry(unsel.dataset.wfUnselect);
            wallFilesPaint();
            return;
          }
          if (e.target.closest('#wf-favorite-only')) { wallToggleFavorite(); return; }
          if (e.target.closest('#wf-dupe-only')) { wallToggleDupe(); return; }
          const favBtn = e.target.closest('[data-wall-fav]');
          if (favBtn) { e.preventDefault(); wallQuickFavorite(favBtn.dataset.wallFav); return; }
          const libFav = e.target.closest('[data-lib-fav]');
          if (libFav) { e.preventDefault(); wallQuickFavorite(libFav.dataset.libFav); return; }
          if (e.target.closest('#wf-quick-fav')) { wallQuickFavoriteSelected(); return; }
          const recycle = e.target.closest('[data-wf-recycle-action]');
          if (recycle && !recycle.disabled && shared.menuTrigger) {
            const key = shared.menuTrigger.dataset.wallDel;
            shared.menuTrigger.focus({ preventScroll: true });
            wallBatchAction(recycle.dataset.wfRecycleAction, key ? [key] : undefined);
            return;
          }
          const more = e.target.closest('[data-wall-more]');
          if (more) wallEntryDetails(more.dataset.wallMore);
          const libMore = e.target.closest('[data-lib-more]');
          if (libMore) wallEntryDetails(libMore.dataset.libMore);
          const groupOpen = e.target.closest('[data-wf-group]');
          if (groupOpen) wallGroupView(groupOpen.dataset.wfGroup);
          const batchDetail = e.target.closest('#wf-batch-detail');
          if (batchDetail) {
            const keys = wallSelectedKeys();
            if (keys.length === 1) {
              wfCloseMenus();
              wallEntryDetails(keys[0]);
            } else {
              wallBatchView('detail');
            }
            return;
          }
          const batchView = e.target.closest('[data-wf-batch-view]');
          if (batchView) {
            wallBatchView(batchView.dataset.wfBatchView);
            return;
          }
          const batchBack = e.target.closest('[data-wf-back]');
          if (batchBack) {
            wallBatchView(batchBack.dataset.wfBack || 'main');
            return;
          }
          const preview = e.target.closest('[data-preview]');
          if (preview) wallFilesPreview(preview.dataset.preview);
          const libPreview = e.target.closest('[data-preview-lib]');
          if (libPreview) wallLibraryPreview(libPreview.dataset.previewLib);
          const page = e.target.closest('[data-wall-page]');
          if (page) wallGoPage(Number(page.dataset.wallPage));
          if (e.target.closest('#wf-search-clear')) {
            const input = document.getElementById('wf-search');
            if (input) {
              input.value = '';
              WFA.page = 1;
              wallPaintSearchClear();
              wallFilesPaint();
              input.focus();
            }
          }
          // 菜单项执行完动作后收起; 没开新弹窗时把焦点还给入口
          if (e.target.closest('.lib-menu button')) {
            const trigger = shared.menuTrigger;
            const modal = document.getElementById('lib-modal');
            const modalOpen = modal && getComputedStyle(modal).display !== 'none';
            wfCloseMenus();
            if (!modalOpen && trigger && trigger.getClientRects().length) trigger.focus();
          }
        });
        root.addEventListener('keydown', e => {
          const openMenu = wfOpenMenuIds()[0];
          if (openMenu) {
            const menu = document.getElementById(openMenu);
            const active = document.activeElement;
            const scope = openMenu === 'wf-batch-menu'
              ? menu.querySelector('.wf-batch-view:not([hidden])') : menu;
            const items = [...(scope || menu).querySelectorAll('button:not([disabled])')]
              .filter(b => b.offsetParent !== null);
            const idx = items.indexOf(active);
            if (active && active.tagName === 'BUTTON' && menu.contains(active)
                && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
              e.preventDefault();
              const next = e.key === 'ArrowDown'
                ? (idx + 1 + items.length) % items.length
                : (idx - 1 + items.length) % items.length;
              items[next]?.focus();
              return;
            }
          }
          if (e.key === 'Escape') {
            const batch = document.getElementById('wf-batch-menu');
            const batchView = batch?.querySelector('.wf-batch-view:not([hidden])');
            if (batch && !batch.hidden && batchView && batchView.dataset.wfView !== 'main'
                && !shared.menuTrigger?.dataset.wfBatchStart) {
              e.preventDefault();
              e.stopPropagation();
              wallBatchView(batchView.dataset.wfView === 'trash' ? 'more' : 'main');
              return;
            }
            const open = wfOpenMenuIds().length;
            if (open) {
              const trigger = shared.menuTrigger;
              wfCloseMenus();
              if (trigger && trigger.getClientRects().length) trigger.focus();
              // 打开的壁纸下拉先消费这次 Esc, 不再冒泡去关闭外层简化工具栏
              e.stopPropagation();
              return;
            }
          }
          if (!e.target.matches('[data-wall-page-input]') || e.key !== 'Enter') return;
          const n = parseInt(e.target.value, 10);
          if (Number.isFinite(n)) wallGoPage(n);
          else e.target.value = WFA.page;
        });
        root.addEventListener('change', e => {
          if (e.target.matches('input[data-name]')) wallFilesToggle(e.target);
          if (e.target.matches('input[data-lib-id]')) wallLibToggle(e.target);
          if (['wf-work-filter', 'wf-group-filter', 'wf-artwork-tag-filter',
               'wf-source-filter', 'wf-ownership'].includes(e.target.id)) {
            if (e.target.id === 'wf-ownership') shared.WF_FILTER = e.target.value;
            if (e.target.id === 'wf-source-filter') shared.WF_SOURCE = e.target.value;
            WFA.page = 1;
            wallSyncFiltersUI();
            wallFilesPaint();
          }
          if (e.target.id === 'wf-scope-select') wallSetScope(e.target.value);
        });
        const search = document.getElementById('wf-search');
        if (search) {
          let composing = false;
          search.addEventListener('compositionstart', () => { composing = true; });
          search.addEventListener('compositionend', () => {
            composing = false;
            WFA.page = 1;
            wallPaintSearchClear();
            wallFilesPaint();
          });
          search.addEventListener('input', () => {
            if (composing) return;
            WFA.page = 1;
            wallPaintSearchClear();
            wallFilesPaint();
          });
          // 原生搜索框按 Esc / 系统清空时只发 search 事件, 也要立即刷新结果
          search.addEventListener('search', () => {
            WFA.page = 1;
            wallPaintSearchClear();
            wallFilesPaint();
          });
        }
      }
      try {
        const lastScan = JSON.parse(localStorage.getItem('vixiq.wall.lastScan') || 'null');
        // 与健康条一致: 只有仍有未归属时才跨页保留扫描摘要; 正常结果只亮一次
        if (lastScan && Number(lastScan.orphan) > 0) wallPaintScanSummary(lastScan);
        else if (lastScan) {
          try { localStorage.removeItem('vixiq.wall.lastScan'); } catch (e) {}
        }
      } catch (e) {}
      wallFilesLoad();
      wallScanResume();
    }

    return {
      wfCloseMenus, wfPositionMenu, wallFilesEnter,
    };
  }

  window.VixiqWallpaperToolbar = { create };
})();
