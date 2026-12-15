(function () {
  'use strict';

  function create({
    shared, wfCloseMenus, wallFilesPaint, toast, esc,
  }) {
    const { WFA, WF_SEL, WF_LIB_SEL, WF_SCOPE_STATE } = shared;

    const WF_SORT_LABELS = { name: '文件名', new: '修改时间', size: '文件大小' };
    const WF_ORDER_WORDS = {
      name: { asc: '升序', desc: '降序' },
      new: { asc: '最早在前', desc: '最新在前' },
      size: { asc: '从小到大', desc: '从大到小' },
    };

    function wallLibraryEntries(d) {
      // 完整活动条目: 含来源缺失/根外的虚拟条目。2026-12-05 起 API 默认只回一份
      // library_items (即完整列表); library_entries 仅为旧调用方保留。
      return (d && (d.library_items || d.library_entries)) || [];
    }

    // 精确作品标签只认当前所属作品的只读标签; 与同名壁纸标签分开。
    function wallEntryHasArtworkTag(f, tag) {
      const want = String(tag || '');
      return !want || (f.artwork_tags || []).some(t => String(t) === want);
    }

    // 过滤: 范围 + 归属 + 作品 + 分组 + 仅收藏 + 仅同图版本 + 来源 + 关键词。
    // 归属、分组、仅收藏对实体和图库原图共同生效; 仅同图仍只针对壁纸夹文件。
    function wallFilterEntries(d, opt) {
      opt = opt || {};
      const scope = opt.scope === 'library' ? 'library' : 'wall';
      const legacy = opt.filter;
      const ownership = opt.ownership || (legacy === 'owned' || legacy === 'orphan' ? legacy : 'all');
      const source = opt.source === 'wall' || opt.source === 'library' ? opt.source : 'all';
      const favoriteOnly = !!(opt.favoriteOnly || legacy === 'favorite');
      const dupeOnly = !!(opt.dupeOnly || legacy === 'dupe');
      const work = String(opt.work || '');
      const group = String(opt.group || '');
      const artworkTag = String(opt.artworkTag || '');
      const own = ownership;
      const q = String(opt.q || '').trim().toLocaleLowerCase();
      const duplicateNames = opt.duplicateNames || new Set();
      const matchQ = f => !q || [f.name, f.title, f.source_title, f.owner_title,
        f.artwork_id, f.author_id, f.author_name, f.owner_author_id, f.owner_author_name,
        f.group_name, f.rel, f.match_label, ...(f.labels || []), ...(f.artwork_tags || [])]
        .join(' ').toLocaleLowerCase().includes(q);
      const matchOwn = f => (own === 'owned' ? !!f.artwork_id
                            : own === 'orphan' ? !f.artwork_id : true);
      const matchGroup = f => (group === 'none' ? f.group_id == null
                              : group ? String(f.group_id) === group : true);
      const matchArtworkTag = f => wallEntryHasArtworkTag(f, artworkTag);
      let list = (d.items || []).filter(f => {
        if (scope === 'library' && source === 'library') return false;
        if (!matchOwn(f)) return false;
        if (favoriteOnly && !f.favorite) return false;
        if (dupeOnly && !duplicateNames.has(f.name)) return false;
        if (work && f.artwork_id !== work) return false;
        if (!matchGroup(f)) return false;
        if (!matchArtworkTag(f)) return false;
        return matchQ(f);
      });
      if (scope === 'library' && source !== 'wall') {
        const lib = wallLibraryEntries(d).filter(f => {
          if (!matchOwn(f)) return false;
          if (favoriteOnly && !f.favorite) return false;
          // 同图组只含壁纸夹文件; 启用同图条件时不混排原图
          if (dupeOnly) return false;
          if (work && f.artwork_id !== work) return false;
          if (!matchGroup(f)) return false;
          if (!matchArtworkTag(f)) return false;
          return matchQ(f);
        });
        list = list.concat(lib);
      }
      return list;
    }

    // 排序: 文件名自然排序; 最近修改/大小按方向, 同值用文件名升序做稳定次级。
    function wallSortEntries(list, sort, order) {
      const dir = order === 'desc' ? -1 : 1;
      const nameOf = f => String(f.name || f.rel || '');
      const nameCmp = (a, b) => nameOf(a).localeCompare(nameOf(b), 'zh-CN', { numeric: true });
      return list.slice().sort((a, b) => {
        if (sort === 'name') return nameCmp(a, b) * dir;
        let v = 0;
        if (sort === 'new') v = (a.mtime || 0) - (b.mtime || 0);
        else if (sort === 'size') v = (a.size || 0) - (b.size || 0);
        if (v === 0) return nameCmp(a, b);
        return v * dir;
      });
    }

    // 首次改选字段: 文件名升序, 最近修改/文件大小降序; 同字段保持当前方向。
    function wallNextSort(field, currentSort, currentOrder) {
      const f = WF_SORT_LABELS[field] ? field : 'name';
      if (f === currentSort) return { sort: f, order: currentOrder };
      return { sort: f, order: f === 'name' ? 'asc' : 'desc' };
    }

    function wallFilterCount(opt) {
      opt = opt || {};
      const legacy = opt.filter;
      const ownership = opt.ownership || (legacy === 'owned' || legacy === 'orphan' ? legacy : 'all');
      const wallOnly = opt.scope !== 'library' || opt.source === 'wall';
      return (ownership !== 'all' ? 1 : 0) + (opt.work ? 1 : 0)
        + (opt.group ? 1 : 0)
        + (opt.artworkTag ? 1 : 0)
        + (opt.favoriteOnly || legacy === 'favorite' ? 1 : 0)
        + (wallOnly && opt.dupeOnly ? 1 : 0)
        + (opt.source && opt.source !== 'all' ? 1 : 0);
    }

    function wallSyncScopeUI() {
      document.querySelectorAll('#wf-scope [data-wf-scope]').forEach(b => {
        const on = b.dataset.wfScope === shared.WF_SCOPE;
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      const sel = document.getElementById('wf-scope-select');
      if (sel) sel.value = shared.WF_SCOPE;
      const source = document.getElementById('wf-source-filter');
      if (source) {
        source.value = shared.WF_SOURCE;
        const field = document.getElementById('wf-source-field') || source.closest('.wf-field');
        if (field) field.hidden = shared.WF_SCOPE !== 'library';
      }
      const group = document.getElementById('wf-group-filter');
      if (group) {
        // 分组对实体和图库原图共同生效, 不再按来源隐藏
        const field = document.getElementById('wf-group-field') || group.closest('.wf-field');
        if (field) field.hidden = false;
      }
    }

    function wallSaveScopeState() {
      const s = WF_SCOPE_STATE[shared.WF_SCOPE];
      s.sel = new Set(WF_SEL);
      s.libSel = new Set(WF_LIB_SEL);
      s.page = WFA.page;
      s.group = document.getElementById('wf-group-filter')?.value || '';
      s.favorite = shared.WF_FAV_ONLY;
      s.dupe = shared.WF_DUPE_ONLY;
      s.source = document.getElementById('wf-source-filter')?.value || 'all';
    }

    function wallRestoreScopeState(scope) {
      const s = WF_SCOPE_STATE[scope];
      WF_SEL.clear();
      s.sel.forEach(n => WF_SEL.add(n));
      WF_LIB_SEL.clear();
      (s.libSel || new Set()).forEach(n => WF_LIB_SEL.add(n));
      shared.WF_FAV_ONLY = !!s.favorite;
      shared.WF_DUPE_ONLY = !!s.dupe;
      shared.WF_SOURCE = s.source === 'wall' || s.source === 'library' ? s.source : 'all';
      // 关键词、排序、归属、作品、分组、收藏条件跨范围保留; 仅同图按来源暂停
      const group = document.getElementById('wf-group-filter');
      if (group) group.value = s.group || '';
      const source = document.getElementById('wf-source-filter');
      if (source) source.value = shared.WF_SOURCE;
      WFA.page = s.page || 1;
    }

    function wallSetScope(scope) {
      const next = scope === 'library' ? 'library' : 'wall';
      if (next === shared.WF_SCOPE) return;
      wallSaveScopeState();
      shared.WF_SCOPE = next;
      wallRestoreScopeState(next);
      wfCloseMenus();
      wallSyncScopeUI();
      wallSyncFiltersUI();
      wallSyncSortUI();
      wallFilesPaint();
    }

    // 仅同图版本仍只针对壁纸夹文件; 归属/收藏/分组对全部来源生效。
    function wallWallOnlyActive() {
      const source = shared.WF_SCOPE === 'library'
        ? (document.getElementById('wf-source-filter')?.value || 'all') : 'all';
      return shared.WF_SCOPE !== 'library' || source === 'wall';
    }

    function wallToggleFavorite() {
      shared.WF_FAV_ONLY = !shared.WF_FAV_ONLY;
      WFA.page = 1;
      wallSyncFiltersUI();
      wallFilesPaint();
    }
    function wallToggleDupe() {
      if (!wallWallOnlyActive()) {
        toast('仅同图版本只适用于壁纸夹文件，请先切到该来源', 'info');
        return;
      }
      shared.WF_DUPE_ONLY = !shared.WF_DUPE_ONLY;
      WFA.page = 1;
      wallSyncFiltersUI();
      wallFilesPaint();
    }
    function wallClearWorkFilter() {
      const el = document.getElementById('wf-work-filter');
      if (el) el.value = '';
      WFA.page = 1;
      wallSyncFiltersUI();
      wallFilesPaint();
    }
    function wallClearArtworkTagFilter() {
      const el = document.getElementById('wf-artwork-tag-filter');
      if (el) el.value = '';
      WFA.page = 1;
      wallSyncFiltersUI();
      wallFilesPaint();
    }
    function wallScanShortcut(which) {
      wfCloseMenus();
      // 从图库原图/混排点扫描摘要时, 先回到壁纸夹来源, 再载入可编辑视图;
      // 否则同图/未归属会被来源条件挡住或清掉。
      if (shared.WF_SCOPE === 'library') wallSetScope('wall');
      // 扫描直达优先展示扫描结果: 原关键词可能来自图库原图, 会挡住壁纸夹结果,
      // 用户主动点击时清空并明确告知, 普通来源切换仍保留关键词。
      const search = document.getElementById('wf-search');
      const hadQ = !!search && !!search.value.trim();
      if (search) search.value = '';
      const work = document.getElementById('wf-work-filter');
      if (work) work.value = '';
      const group = document.getElementById('wf-group-filter');
      if (group) group.value = '';
      const artworkTag = document.getElementById('wf-artwork-tag-filter');
      if (artworkTag) artworkTag.value = '';
      if (which === 'dupe') {
        shared.WF_DUPE_ONLY = true;
        shared.WF_FAV_ONLY = false;
        shared.WF_FILTER = 'all';
      } else {
        shared.WF_FILTER = 'orphan';
        shared.WF_FAV_ONLY = false;
        shared.WF_DUPE_ONLY = false;
      }
      WFA.page = 1;
      wallSyncScopeUI();
      wallSyncFiltersUI();
      wallFilesPaint();
      if (hadQ) toast('已切换到壁纸夹，查看本次扫描结果，原搜索暂不生效', 'info');
    }

    function wallClearFilters() {
      shared.WF_FILTER = 'all';
      shared.WF_FAV_ONLY = false;
      shared.WF_DUPE_ONLY = false;
      shared.WF_SOURCE = 'all';
      ['wf-work-filter', 'wf-group-filter', 'wf-artwork-tag-filter'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = '';
      });
      const source = document.getElementById('wf-source-filter');
      if (source) source.value = 'all';
      WFA.page = 1;
      wfCloseMenus();
      wallSyncFiltersUI();
      wallFilesPaint();
    }

    function wallSyncFiltersUI() {
      const workEl = document.getElementById('wf-work-filter');
      const groupEl = document.getElementById('wf-group-filter');
      const sourceEl = document.getElementById('wf-source-filter');
      const tagEl = document.getElementById('wf-artwork-tag-filter');
      const work = workEl?.value || '';
      const group = groupEl?.value || '';
      const artworkTag = tagEl?.value || '';
      const source = shared.WF_SCOPE === 'library' ? (sourceEl?.value || 'all') : 'all';
      // 仅同图版本仍是壁纸夹专用条件; 归属、收藏、分组、作品标签对全部来源生效
      const wallOnly = shared.WF_SCOPE !== 'library' || source === 'wall';
      const paused = !wallOnly && shared.WF_DUPE_ONLY;
      const n = wallFilterCount({ scope: shared.WF_SCOPE,
        ownership: shared.WF_FILTER, work,
        group, artworkTag,
        favoriteOnly: shared.WF_FAV_ONLY,
        dupeOnly: shared.WF_DUPE_ONLY,
        source });
      const ownership = document.getElementById('wf-ownership');
      if (ownership) {
        ownership.value = shared.WF_FILTER;
        ownership.disabled = false;
        ownership.classList.remove('is-paused');
      }
      const fav = document.getElementById('wf-favorite-only');
      if (fav) {
        fav.classList.toggle('is-on', shared.WF_FAV_ONLY);
        fav.classList.remove('is-paused');
        fav.setAttribute('aria-pressed', shared.WF_FAV_ONLY ? 'true' : 'false');
        fav.disabled = false;
        fav.title = '只看已收藏的壁纸条目';
      }
      const dup = document.getElementById('wf-dupe-only');
      if (dup) {
        dup.classList.toggle('is-on', shared.WF_DUPE_ONLY);
        dup.classList.toggle('is-paused', !wallOnly && shared.WF_DUPE_ONLY);
        dup.setAttribute('aria-pressed', shared.WF_DUPE_ONLY ? 'true' : 'false');
        dup.disabled = !wallOnly;
        dup.title = !wallOnly
          ? '仅同图版本只适用于壁纸夹文件；当前条件已暂停，切回该来源后恢复'
          : '只看与其它文件画面相同的版本';
      }
      if (groupEl) {
        groupEl.disabled = false;
        groupEl.classList.remove('is-paused');
      }
      const count = document.getElementById('wf-filter-count');
      if (count) {
        count.textContent = n ? ` ${n}` : '';
        count.hidden = n === 0;
      }
      const btn = document.getElementById('wf-filter-btn');
      if (btn) {
        btn.dataset.count = String(n);
        btn.setAttribute('aria-label', n ? `筛选，已启用 ${n} 项` : '筛选');
      }
      const clear = document.getElementById('wf-clear-filters');
      if (clear) clear.hidden = n === 0;
      // 闭合下拉限宽后长名称会省略: title 提供查看全名的方式
      ['wf-work-filter', 'wf-group-filter', 'wf-source-filter', 'wf-ownership',
       'wf-artwork-tag-filter'].forEach(id => {
        const el = document.getElementById(id);
        if (!el) return;
        el.title = el.selectedOptions?.[0]?.textContent || el.options?.[0]?.textContent || '';
      });
      const conflictWork = shared.WF_FILTER === 'orphan' && !!work;
      const conflictTag = shared.WF_FILTER === 'orphan' && !!artworkTag;
      const conflict = conflictWork || conflictTag;
      const tagLost = !!artworkTag && WFA.artworkTagLost;
      const hint = document.getElementById('wf-filter-hint');
      if (hint) {
        hint.hidden = !(conflict || paused || tagLost);
        if (conflict) {
          const names = [conflictWork ? '作品条件' : '',
                         conflictTag ? '作品标签条件' : ''].filter(Boolean).join('、');
          hint.innerHTML = `「未归属」与${names}互斥，当前不会命中结果。`
            + (conflictWork
              ? '<button type="button" data-wf-command="wallClearWorkFilter">解除作品条件</button>' : '')
            + (conflictTag
              ? '<button type="button" data-wf-command="wallClearArtworkTagFilter">解除作品标签条件</button>' : '');
        } else if (tagLost) {
          hint.innerHTML = `作品标签「${esc(artworkTag)}」当前 0 项；清除后才回到全部。`
            + '<button type="button" data-wf-command="wallClearArtworkTagFilter">清除作品标签</button>';
        } else if (paused) {
          hint.innerHTML = '当前来源不是「壁纸夹文件」，仅同图版本条件已暂停；'
            + '切回该来源后自动恢复，条件没有被清空。';
        }
      }
    }

    function wallSyncSortUI() {
      const field = WF_SORT_LABELS[WFA.sort] ? WFA.sort : 'name';
      const order = WFA.order === 'desc' ? 'desc' : 'asc';
      const words = WF_ORDER_WORDS[field] || WF_ORDER_WORDS.name;
      const btn = document.getElementById('wf-sort-btn');
      if (btn) {
        const fEl = btn.querySelector('.wf-sort-field');
        const wEl = btn.querySelector('.wf-sort-word');
        const aEl = btn.querySelector('.wf-sort-arrow');
        if (fEl) fEl.textContent = WF_SORT_LABELS[field];
        if (wEl) wEl.textContent = ' ' + words[order];
        if (aEl) aEl.textContent = order === 'asc' ? '↑' : '↓';
        btn.setAttribute('aria-label',
          `排序，${WF_SORT_LABELS[field]}，${words[order]}`);
      }
      const asc = document.getElementById('wf-order-asc');
      if (asc) asc.textContent = words.asc;
      const desc = document.getElementById('wf-order-desc');
      if (desc) desc.textContent = words.desc;
      const native = document.getElementById('wf-sort');
      if (native) native.value = field;
      document.querySelectorAll('#wf-sort-menu [data-wf-sort]').forEach(b => {
        const on = b.dataset.wfSort === field;
        b.classList.toggle('is-checked', on);
        b.setAttribute('aria-checked', on ? 'true' : 'false');
        const chk = b.querySelector('.wf-check');
        if (chk) chk.textContent = on ? '✓' : '';
      });
      document.querySelectorAll('#wf-sort-menu [data-wf-order]').forEach(b => {
        const on = b.dataset.wfOrder === order;
        b.classList.toggle('is-checked', on);
        b.setAttribute('aria-checked', on ? 'true' : 'false');
        const chk = b.querySelector('.wf-check');
        if (chk) chk.textContent = on ? '✓' : '';
      });
    }

    function wallSetSortField(field) {
      const next = wallNextSort(field, WFA.sort, WFA.order);
      const changed = next.sort !== WFA.sort || next.order !== WFA.order;
      WFA.sort = next.sort;
      WFA.order = next.order;
      wallSyncSortUI();
      if (!changed) return;
      WFA.page = 1;
      wallFilesPaint();
    }

    function wallSetSortOrder(order) {
      const next = order === 'desc' ? 'desc' : 'asc';
      if (next === WFA.order) return;
      WFA.order = next;
      WFA.page = 1;
      wallSyncSortUI();
      wallFilesPaint();
    }

    function wallPaintSearchClear() {
      const input = document.getElementById('wf-search');
      const btn = document.getElementById('wf-search-clear');
      if (input && btn) btn.hidden = !input.value;
    }

    function wallClearSearch() {
      const input = document.getElementById('wf-search');
      if (!input) return;
      input.value = '';
      WFA.page = 1;
      wallPaintSearchClear();
      wallFilesPaint();
      input.focus();
    }

    return {
      wallLibraryEntries, wallEntryHasArtworkTag, wallFilterEntries, wallSortEntries,
      wallNextSort, wallFilterCount, wallSyncScopeUI, wallSetScope, wallToggleFavorite,
      wallToggleDupe, wallClearWorkFilter, wallClearArtworkTagFilter, wallScanShortcut,
      wallClearFilters, wallSyncFiltersUI, wallSyncSortUI, wallSetSortField, wallSetSortOrder,
      wallPaintSearchClear, wallClearSearch,
    };
  }

  window.VixiqWallpaperFilters = { create };
})();
