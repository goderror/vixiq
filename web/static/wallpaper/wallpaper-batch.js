(function () {
  'use strict';

  function create({
    shared, wallSyncSelectionUI, wfPositionMenu, wallGroupDropIfClosed, wallSelectedKeys,
    wfCloseMenus, rememberModalFocus, wallAction, WALL_TARGET_LIMIT, toast, wallEntryIndex,
    wallEntryKey, wallEntryById, wallSelectedEntries, wallModal, esc, fmtSize,
    wallLibraryDetails, wallDetails,
  }) {
    const { WFA } = shared;

    function wallBatchResetView(target = 'main') {
      const menu = document.getElementById('wf-batch-menu');
      if (!menu) return;
      menu.querySelectorAll('.wf-batch-view').forEach(v => {
        v.hidden = v.dataset.wfView !== target;
      });
      const trashBack = menu.querySelector('[data-wf-view="trash"] [data-wf-back]');
      if (trashBack) trashBack.hidden = Boolean(shared.menuTrigger?.dataset.wfBatchStart);
    }

    function wallBatchView(view) {
      const menu = document.getElementById('wf-batch-menu');
      if (!menu) return;
      const allowed = ['main', 'detail', 'favorite', 'more', 'trash'];
      const target = allowed.includes(view) ? view : 'main';
      wallBatchResetView(target);
      if (target === 'detail') wallSyncSelectionUI();
      const trigger = shared.menuTrigger;
      if (trigger && !menu.hidden) wfPositionMenu(trigger, menu);
      const first = menu.querySelector(
        `.wf-batch-view[data-wf-view="${target}"] button:not([disabled])`);
      if (first) first.focus();
    }

    function wallBatchAction(action, keys) {
      if (WFA.busy) return;
      if (action === 'group') {
        wallGroupDropIfClosed();
        const requested = keys && keys.length ? keys.slice() : wallSelectedKeys();
        if (WFA.groupSession && !WFA.groupSession.cancelled) {
          (document.getElementById('wf-edit-group')
            || document.getElementById('wf-save'))?.focus();
          return;
        }
        wfCloseMenus();
        wallAction('group', requested, keys ? 'wf-tools-btn' : 'wf-selection-btn');
        return;
      }
      const requested = keys && keys.length ? keys : wallSelectedKeys();
      if (requested.length > WALL_TARGET_LIMIT) {
        toast(`一次最多处理 ${WALL_TARGET_LIMIT} 项，请减少选择`, 'err');
        return;
      }
      const index = wallEntryIndex();
      const entries = [];
      const missing = [];
      for (const key of requested) {
        const f = index.get(String(key));
        if (f) entries.push(f); else missing.push(key);
      }
      if (missing.length) {
        toast(`有 ${missing.length} 项壁纸条目已失效：${missing.slice(0, 5).join('、')}`
          + '。请取消这些选择后重试', 'err');
        return;
      }
      if (!entries.length) {
        toast('所选壁纸条目已失效，请重新选择', 'info');
        return;
      }
      wfCloseMenus();
      if (action !== 'trash' && action !== 'delete') {
        rememberModalFocus(null, 'wf-selection-btn');
      }
      wallAction(action, entries.map(wallEntryKey));
    }

    function wallBatchFavoriteSingle() {
      const key = wallSelectedKeys()[0];
      const f = key ? wallEntryById(key) : null;
      if (!f) { toast('所选壁纸条目已失效', 'info'); return; }
      wallBatchAction(f.favorite ? 'unfavorite' : 'favorite', [key]);
    }

    // 卡片星标: 只切换本卡收藏; 刷新后把焦点还给同一张卡的星标
    async function wallQuickFavorite(key) {
      if (WFA.busy) return;
      const f = wallEntryById(key);
      if (!f) { toast('该壁纸条目已失效，请刷新列表后重试', 'info'); return; }
      await wallAction(f.favorite ? 'unfavorite' : 'favorite', [key]);
      const btn = document.querySelector(
        `[data-wall-fav="${CSS.escape(key)}"], [data-lib-fav="${CSS.escape(key)}"]`);
      if (btn && btn.getClientRects().length) btn.focus();
    }

    // 「已选 N 张」旁的星标: 单选切换; 多选全收藏则取消, 否则只补齐未收藏的。
    function wallQuickFavoriteSelected() {
      const entries = wallSelectedEntries();
      if (!entries.length) return;
      const keys = entries.map(wallEntryKey);
      if (entries.length === 1) {
        wallBatchAction(entries[0].favorite ? 'unfavorite' : 'favorite', keys);
        return;
      }
      const allFav = entries.length === wallSelectedKeys().length && entries.every(f => f.favorite);
      if (allFav) { wallBatchAction('unfavorite', keys); return; }
      const targets = entries.filter(f => !f.favorite).map(wallEntryKey);
      if (!targets.length) { toast('所选壁纸都已收藏', 'info'); return; }
      wallBatchAction('favorite', targets);
    }

    function wallBatchFavorite(mode) {
      const want = mode === 'unfavorite' ? 'unfavorite' : 'favorite';
      const targets = wallSelectedEntries()
        .filter(f => (want === 'favorite' ? !f.favorite : f.favorite))
        .map(wallEntryKey);
      if (!targets.length) {
        toast(want === 'favorite' ? '所选壁纸都已收藏' : '所选壁纸都没有收藏', 'info');
        return;
      }
      wallBatchAction(want, targets);
    }

    function wallEntryDetails(key) {
      const f = wallEntryById(key);
      if (!f) { toast('该壁纸条目已失效，请刷新列表后重试', 'info'); return; }
      if (f.kind === 'library') wallLibraryDetails(f.entry_id);
      else wallDetails(f.name);
    }

    function wallGroupView(name) {
      const g = (shared.WFD?.groups || []).find(x => (x.files || []).includes(name));
      if (!g) return;
      const files = (shared.WFD?.items || []).filter(f => (g.files || []).includes(f.name));
      wallModal(`同图版本 · 全组 ${g.files.length} 个`, `<p class="hint">按相同作品图片页或相同文件内容归组；只查看，选文件后才会执行操作。</p>
        <div class="wf-group-list">${files.map(f => `<div class="wf-group-row">
          <span>${esc(f.name)}${f.current ? ' · 当前桌面' : ''}</span>
          <span>${f.width}×${f.height} · ${fmtSize(f.size)}</span>
          <button type="button" class="btn ghost" data-wall-action="preview" data-entry-id="file:${esc(f.name)}">预览</button>
        </div>`).join('')}</div>`);
    }

    // 按当前筛选结果分组: 固定本次结果清单, 复用同一分组会话与确认/写入流程。
    function wallGroupFiltered() {
      if (WFA.busy) return;
      const entries = (WFA.results || []).slice();
      if (!entries.length) {
        toast('当前筛选没有可分组的壁纸', 'info');
        return;
      }
      wallBatchAction('group', entries.map(wallEntryKey));
    }

    return {
      wallBatchResetView, wallBatchView, wallBatchAction, wallBatchFavoriteSingle,
      wallQuickFavorite, wallQuickFavoriteSelected, wallBatchFavorite, wallEntryDetails,
      wallGroupView, wallGroupFiltered,
    };
  }

  window.VixiqWallpaperBatch = { create };
})();
