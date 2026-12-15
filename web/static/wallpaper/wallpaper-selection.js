(function () {
  'use strict';

  function create({
    shared, wallLibraryEntries, esc, wfCloseMenus, toast, wallFilesPaint,
  }) {
    const { WFA, WF_SEL, WF_LIB_SEL } = shared;

    // ---- 统一条目选择: 实体用 file:<文件名>, 图库原图用 lib:<id> ----
    function wallEntryKey(f) {
      return f.kind === 'library' ? String(f.entry_id) : 'file:' + f.name;
    }

    function wallAllEntries() {
      return [...(shared.WFD?.items || []), ...wallLibraryEntries(shared.WFD)];
    }

    function wallEntryById(id) {
      const key = String(id || '');
      if (key.startsWith('file:')) {
        const name = key.slice(5);
        return (shared.WFD?.items || []).find(f => f.name === name) || null;
      }
      if (key.startsWith('lib:')) {
        return (shared.WFD?.library_items || []).find(f => f.entry_id === key)
          || (shared.WFD?.library_entries || []).find(f => f.entry_id === key) || null;
      }
      return null;
    }

    // 大名单入口只建一次索引: 选中快照逐项 O(1) 解析, 不再对 5000 项做多次线性 find。
    function wallEntryIndex() {
      const idx = new Map();
      (shared.WFD?.items || []).forEach(f => idx.set('file:' + f.name, f));
      wallLibraryEntries(shared.WFD).forEach(f => idx.set(wallEntryKey(f), f));
      (shared.WFD?.library_items || []).forEach(f => {
        const key = wallEntryKey(f);
        if (!idx.has(key)) idx.set(key, f);
      });
      return idx;
    }

    function wallSelectedKeys() {
      return [...[...WF_SEL].map(n => 'file:' + n), ...WF_LIB_SEL];
    }

    function wallSelectedEntries() {
      const out = [];
      WF_SEL.forEach(name => {
        const f = (shared.WFD?.items || []).find(x => x.name === name);
        if (f) out.push(f);
      });
      WF_LIB_SEL.forEach(id => {
        const f = wallEntryById(id);
        if (f) out.push(f);
      });
      return out;
    }

    function wallIsSelected(f) {
      return f.kind === 'library' ? WF_LIB_SEL.has(f.entry_id) : WF_SEL.has(f.name);
    }

    function wallSelectEntry(key) {
      if (key.startsWith('file:')) WF_SEL.add(key.slice(5));
      else if (key.startsWith('lib:')) WF_LIB_SEL.add(key);
    }

    function wallUnselectEntry(key) {
      if (key.startsWith('file:')) WF_SEL.delete(key.slice(5));
      else if (key.startsWith('lib:')) WF_LIB_SEL.delete(key);
    }

    function wallClearAllSelection() {
      WF_SEL.clear();
      WF_LIB_SEL.clear();
    }

    function wallFilesToggle(cb) {
      if (cb.checked) WF_SEL.add(cb.dataset.name); else WF_SEL.delete(cb.dataset.name);
      cb.closest('.wf-card')?.classList.toggle('is-selected', cb.checked);
      wallSyncSelectionUI();
    }

    function wallLibToggle(cb) {
      if (cb.checked) WF_LIB_SEL.add(cb.dataset.libId); else WF_LIB_SEL.delete(cb.dataset.libId);
      cb.closest('.wf-card')?.classList.toggle('is-selected', cb.checked);
      wallSyncSelectionUI();
    }

    function wallSelectionStats() {
      const allKeys = new Set(wallAllEntries().map(wallEntryKey));
      const resultKeys = new Set(WFA.results.map(wallEntryKey));
      const visibleKeys = new Set(WFA.visible.map(wallEntryKey));
      const manageable = WFA.results.map(wallEntryKey);
      const selected = wallSelectedKeys();
      let otherPage = 0, outFilter = 0, missing = 0;
      for (const key of selected) {
        if (!allKeys.has(key)) missing++;
        else if (!resultKeys.has(key)) outFilter++;
        else if (!visibleKeys.has(key)) otherPage++;
      }
      return {
        total: selected.length, otherPage, outFilter, missing,
        outside: otherPage + outFilter + missing,
        inPage: selected.length - (otherPage + outFilter + missing),
        manageable, resultKeys, visibleKeys,
      };
    }

    function wallSelectAllPlan(names, selected) {
      const list = [...new Set(names || [])];
      const set = selected instanceof Set ? selected : new Set(selected || []);
      const all = list.length > 0 && list.every(name => set.has(name));
      const some = !all && list.some(name => set.has(name));
      return { list, all, some };
    }

    function wallSyncSelectionUI() {
      const stats = wallSelectionStats();
      const n = stats.total;
      const wrap = document.getElementById('wf-selection-wrap');
      if (wrap) wrap.hidden = n === 0;
      const label = document.getElementById('wf-sel-label');
      if (label) {
        label.textContent = WFA.compact
          ? `已选 ${n}`
          : `已选 ${n} 张` + (stats.outside ? ` · 页外 ${stats.outside}` : '');
      }
      const summary = document.getElementById('wf-sel-summary-label');
      if (summary) {
        summary.textContent = n
          ? `已选 ${n} 张` + (stats.outside ? ` · 页外 ${stats.outside}` : '')
          : '未选择';
      }
      const entries = wallSelectedEntries();
      const favCount = entries.filter(f => f.favorite).length;
      const unfavCount = entries.length - favCount;
      const single = n === 1;
      const only = entries[0];
      const hasLib = entries.some(f => f.kind === 'library');
      const fileOnlyHint = '桌面设置只适用于壁纸夹文件；移出壁纸库可混合处理';
      const detail = document.getElementById('wf-sel-detail');
      if (detail) {
        const menu = document.getElementById('wf-batch-menu');
        const view = menu?.querySelector('.wf-batch-view[data-wf-view="detail"]');
        const open = menu && !menu.hidden && view && !view.hidden;
        if (!n) detail.innerHTML = '';
        else {
          detail.innerHTML = `<div class="wf-sel-counts">本页 ${stats.inPage} · 其他页 ${stats.otherPage}`
            + ` · 不符合筛选 ${stats.outFilter}`
            + (stats.missing ? ` · 已失效 ${stats.missing}` : '') + '</div>'
            + (open ? '<div class="wf-sel-items">' + wallSelectedKeys().map(key => {
              const f = wallEntryById(key);
              return `<button type="button" data-wf-unselect="${esc(key)}" title="取消选择 ${esc(f ? f.name : key)}">`
                + `✕ <span>${esc(f ? f.name : key)}</span></button>`;
            }).join('') + '</div>' : '');
        }
      }
      const detailLabel = document.getElementById('wf-batch-detail-label');
      if (detailLabel) detailLabel.textContent = single ? '查看壁纸详情' : '查看所选…';
      // 单选图库原图也能直接设为壁纸; 无可用来源页的原图仍隐藏入口 (详情里同样隐藏)
      const libCanDesktop = !!(only && only.kind === 'library' && only.thumb
        && (only.source_status == null || only.source_status === 'ok')
        && !!(only.source_artwork_id || only.artwork_id));
      const desktopSingle = document.getElementById('wf-batch-desktop-single');
      if (desktopSingle) desktopSingle.hidden = !single || (hasLib && !libCanDesktop);
      const desktopMultiWrap = document.getElementById('wf-batch-desktop-multi-wrap');
      if (desktopMultiWrap) desktopMultiWrap.hidden = single || hasLib;
      const desktopMulti = document.getElementById('wf-batch-desktop-multi');
      if (desktopMulti) {
        desktopMulti.disabled = hasLib;
        desktopMulti.title = hasLib ? fileOnlyHint : '';
      }
      const groupBtn = document.getElementById('wf-batch-group');
      if (groupBtn) groupBtn.hidden = single;
      const moreGroup = document.getElementById('wf-batch-more-group');
      if (moreGroup) moreGroup.hidden = !single;
      const favSingle = document.getElementById('wf-batch-fav-single');
      if (favSingle) {
        favSingle.hidden = !single;
        favSingle.textContent = only && only.favorite ? '取消收藏' : '收藏';
      }
      const allFav = n > 0 && entries.length === n && favCount === n;
      const allUnfav = n > 0 && entries.length === n && favCount === 0;
      const favAll = document.getElementById('wf-batch-fav-all');
      if (favAll) favAll.hidden = single || !allUnfav;
      const unfavAll = document.getElementById('wf-batch-unfav-all');
      if (unfavAll) unfavAll.hidden = single || !allFav;
      const favMixed = document.getElementById('wf-batch-fav-mixed');
      if (favMixed) favMixed.hidden = single || allFav || allUnfav || !n;
      const favUnfav = document.getElementById('wf-batch-fav-unfav');
      if (favUnfav) {
        favUnfav.textContent = `收藏未收藏的 ${unfavCount} 张`;
        favUnfav.disabled = unfavCount === 0;
      }
      const favUnfavCancel = document.getElementById('wf-batch-fav-unfav-cancel');
      if (favUnfavCancel) {
        favUnfavCancel.textContent = `取消已收藏的 ${favCount} 张`;
        favUnfavCancel.disabled = favCount === 0;
      }
      // 「已选 N 张」旁的同组快捷操作: 星标与回收, 口径与批量菜单一致
      const quickFav = document.getElementById('wf-quick-fav');
      if (quickFav) {
        const allSelFav = n > 0 && entries.length === n && favCount === n;
        const someSelFav = favCount > 0;
        quickFav.classList.toggle('is-fav', allSelFav);
        quickFav.textContent = allSelFav ? '★' : '☆';
        quickFav.setAttribute('aria-pressed',
          allSelFav ? 'true' : someSelFav ? 'mixed' : 'false');
        const label = single
          ? (only && only.favorite ? '取消收藏' : '收藏')
          : (allSelFav ? `取消收藏所选 ${n} 张` : `收藏未收藏的 ${unfavCount} 张`);
        quickFav.title = label;
        quickFav.setAttribute('aria-label', label);
        quickFav.disabled = !n;
      }
      const quickTrash = document.getElementById('wf-quick-trash');
      if (quickTrash) {
        const label = n ? `选择回收方式（所选 ${n} 项）` : '选择回收方式';
        quickTrash.title = label;
        quickTrash.setAttribute('aria-label', label);
        quickTrash.disabled = !n;
      }
      const rename = document.getElementById('wf-rename');
      if (rename) {
        rename.hidden = n !== 1;
        rename.disabled = n !== 1;
      }
      const keepWrap = document.getElementById('wf-batch-keep-page-wrap');
      if (keepWrap) keepWrap.hidden = stats.outside === 0;
      const selectPage = document.getElementById('wf-batch-select-page');
      if (selectPage) {
        selectPage.hidden = !WFA.visible.some(f => !wallIsSelected(f));
      }
      const collapsedSel = document.getElementById('wf-collapsed-sel');
      if (collapsedSel) {
        collapsedSel.hidden = !n;
        collapsedSel.textContent = n ? `已选 ${n} 张` : '';
        collapsedSel.setAttribute('aria-label',
          n ? `已选 ${n} 张，打开所选壁纸操作` : '已选壁纸');
      }
      const plan = wallSelectAllPlan(stats.manageable, wallSelectedKeys());
      const all = plan.all;
      const some = plan.some;
      const btn = document.getElementById('wf-select-all');
      if (btn) {
        btn.disabled = stats.manageable.length === 0;
        btn.setAttribute('aria-pressed', all ? 'true' : some ? 'mixed' : 'false');
        btn.classList.toggle('is-partial', some);
        const text = btn.querySelector('.wf-select-text');
        if (text) text.textContent = all ? (WFA.compact ? '取消' : '取消全选') : '全选';
        const hint = all ? `取消全选（已选 ${n} 张）`
          : some ? `已选择部分结果，点击全选当前结果 ${stats.manageable.length} 项`
          : stats.manageable.length ? `全选当前结果 ${stats.manageable.length} 项`
          : '当前结果没有可管理的壁纸条目';
        btn.title = hint;
        btn.setAttribute('aria-label', hint);
      }
      // 「取消选择」只在有选择时出现在全选左侧; 清空后隐藏, 不保留置灰位置。
      const clearBtn = document.getElementById('wf-clear-selection');
      if (clearBtn) {
        clearBtn.hidden = n === 0;
        const hint = n ? `取消选择（已选 ${n} 项）` : '取消选择';
        clearBtn.title = hint;
        clearBtn.setAttribute('aria-label', hint);
      }
      const cardKey = shared.menuTrigger?.dataset.wallDel;
      const cardEntry = cardKey && shared.menuTrigger.isConnected ? wallEntryById(cardKey) : null;
      const hasRecycleTarget = cardKey ? Boolean(cardEntry) : n > 0;
      const recycleHasLib = cardKey ? cardEntry?.kind === 'library' : hasLib;
      const trashApp = document.getElementById('wf-batch-trash-app');
      if (trashApp) {
        trashApp.disabled = !hasRecycleTarget;
      }
      const recycle = document.getElementById('wf-recycle');
      if (recycle) {
        recycle.disabled = !hasRecycleTarget || recycleHasLib;
      }
      const recycleReason = document.getElementById('wf-recycle-reason');
      if (recycleReason) recycleReason.hidden = !recycleHasLib;
      if (!hasRecycleTarget && shared.menuTrigger?.dataset.wfMenu === 'wf-batch-menu') {
        wfCloseMenus();
      }
    }

    function wallSelectAllToggle() {
      const stats = wallSelectionStats();
      if (!stats.manageable.length) {
        toast('当前结果没有可管理的壁纸条目', 'info');
        return;
      }
      const plan = wallSelectAllPlan(stats.manageable, wallSelectedKeys());
      if (plan.all) wallClearAllSelection();
      else plan.list.forEach(wallSelectEntry);
      wallFilesPaint();
    }

    function wallSelectVisible() {
      WFA.visible.forEach(f => wallSelectEntry(wallEntryKey(f)));
      wallFilesPaint();
    }

    function wallKeepPageSelection() {
      const keep = new Set(WFA.visible.map(wallEntryKey));
      wallSelectedKeys().forEach(key => { if (!keep.has(key)) wallUnselectEntry(key); });
      wallFilesPaint();
    }

    function wallClearSelection() {
      wallClearAllSelection();
      wallFilesPaint();
      const btn = document.getElementById('wf-select-all');
      // 恢复焦点不能顺手滚动列表: 固定展开时全选在粘顶区域, 默认 focus 会把
      // 第 2 页中段的位置拉回列表顶部。两个分支都只移焦点。
      if (btn && btn.getClientRects().length && !btn.disabled) {
        btn.focus({ preventScroll: true });
        return;
      }
      // 当前筛选没有可管理结果时全选不可用, 焦点退到同一区域的筛选入口。
      if (btn && btn.getClientRects().length) {
        const fallback = WFA.compact ? document.getElementById('wf-filter-btn')
          : document.getElementById('wf-work-filter');
        if (fallback && fallback.getClientRects().length) {
          fallback.focus({ preventScroll: true });
        }
      }
    }

    return {
      wallEntryKey, wallEntryById, wallEntryIndex, wallSelectedKeys, wallSelectedEntries,
      wallIsSelected, wallSelectEntry, wallUnselectEntry, wallFilesToggle, wallLibToggle,
      wallSelectionStats, wallSelectAllPlan, wallSyncSelectionUI, wallSelectAllToggle,
      wallSelectVisible, wallKeepPageSelection, wallClearSelection,
    };
  }

  window.VixiqWallpaperSelection = { create };
})();
