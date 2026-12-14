// 壁纸文件管理：作品归属与自定义分组独立，所有图片遵循安全模式。
const WFA = {
  groups: [], page: 1, per: 80, results: [], visible: [], loading: 0,
  works: [], workSeq: 0, busy: false, sort: 'name', order: 'asc', compact: false,
  groupSession: null, groupSeq: 0, artworkTagLost: false,
};

const WF_FILTER_LABELS = {
  all: '全部', owned: '已归属', orphan: '未归属', dupe: '重复图片', favorite: '收藏',
};
const WF_SORT_LABELS = { name: '文件名', new: '修改时间', size: '文件大小' };
const WF_ORDER_WORDS = {
  name: { asc: '升序', desc: '降序' },
  new: { asc: '最早在前', desc: '最新在前' },
  size: { asc: '从小到大', desc: '从大到小' },
};
const WF_MENUS = ['wf-sort-menu', 'wf-filters', 'wf-tools-menu', 'wf-batch-menu'];
let _wfMenuTrigger = null;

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

async function wallPost(url, data) {
  const r = await api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  if (!r || (r.ok !== true && r.status !== 'ok')) throw new Error(r?.msg || r?.error || '操作失败');
  return r;
}

// ---- 下拉菜单: 点外部/Esc 关闭, 焦点回入口 ----
function wfCloseMenus() {
  WF_MENUS.forEach(id => {
    const menu = document.getElementById(id);
    if (menu) menu.hidden = true;
  });
  _wfMenuTrigger?.setAttribute('aria-expanded', 'false');
  _wfMenuTrigger = null;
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
  const open = menu.hidden || _wfMenuTrigger !== btn;
  wfCloseMenus();
  menu.hidden = !open;
  btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  _wfMenuTrigger = open ? btn : null;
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

window.wallOpenBatchMenu = function () {
  if (!wallSelectedKeys().length) { toast('请先选择壁纸', 'info'); return; }
  const btn = document.getElementById('wf-selection-btn');
  if (btn) wfToggleMenu(btn, 'wf-batch-menu');
};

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
    const trigger = _wfMenuTrigger;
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

function wallSyncScopeUI() {
  document.querySelectorAll('#wf-scope [data-wf-scope]').forEach(b => {
    const on = b.dataset.wfScope === WF_SCOPE;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  const sel = document.getElementById('wf-scope-select');
  if (sel) sel.value = WF_SCOPE;
  const source = document.getElementById('wf-source-filter');
  if (source) {
    source.value = WF_SOURCE;
    const field = document.getElementById('wf-source-field') || source.closest('.wf-field');
    if (field) field.hidden = WF_SCOPE !== 'library';
  }
  const group = document.getElementById('wf-group-filter');
  if (group) {
    // 分组对实体和图库原图共同生效, 不再按来源隐藏
    const field = document.getElementById('wf-group-field') || group.closest('.wf-field');
    if (field) field.hidden = false;
  }
}

function wallSaveScopeState() {
  const s = WF_SCOPE_STATE[WF_SCOPE];
  s.sel = new Set(WF_SEL);
  s.libSel = new Set(WF_LIB_SEL);
  s.page = WFA.page;
  s.group = document.getElementById('wf-group-filter')?.value || '';
  s.favorite = WF_FAV_ONLY;
  s.dupe = WF_DUPE_ONLY;
  s.source = document.getElementById('wf-source-filter')?.value || 'all';
}

function wallRestoreScopeState(scope) {
  const s = WF_SCOPE_STATE[scope];
  WF_SEL.clear();
  s.sel.forEach(n => WF_SEL.add(n));
  WF_LIB_SEL.clear();
  (s.libSel || new Set()).forEach(n => WF_LIB_SEL.add(n));
  WF_FAV_ONLY = !!s.favorite;
  WF_DUPE_ONLY = !!s.dupe;
  WF_SOURCE = s.source === 'wall' || s.source === 'library' ? s.source : 'all';
  // 关键词、排序、归属、作品、分组、收藏条件跨范围保留; 仅同图按来源暂停
  const group = document.getElementById('wf-group-filter');
  if (group) group.value = s.group || '';
  const source = document.getElementById('wf-source-filter');
  if (source) source.value = WF_SOURCE;
  WFA.page = s.page || 1;
}

window.wallSetScope = function (scope) {
  const next = scope === 'library' ? 'library' : 'wall';
  if (next === WF_SCOPE) return;
  wallSaveScopeState();
  WF_SCOPE = next;
  wallRestoreScopeState(next);
  wfCloseMenus();
  wallSyncScopeUI();
  wallSyncFiltersUI();
  wallSyncSortUI();
  wallFilesPaint();
};

// 仅同图版本仍只针对壁纸夹文件; 归属/收藏/分组对全部来源生效。
function wallWallOnlyActive() {
  const source = WF_SCOPE === 'library'
    ? (document.getElementById('wf-source-filter')?.value || 'all') : 'all';
  return WF_SCOPE !== 'library' || source === 'wall';
}

function wallSetFilter(filter) {
  if (!WF_FILTER_LABELS[filter]) return;
  if (filter === 'dupe' && !wallWallOnlyActive()) {
    toast('仅同图版本只适用于壁纸夹文件，请先切到该来源', 'info');
    return;
  }
  const trigger = _wfMenuTrigger;
  if (filter === 'favorite') { WF_FAV_ONLY = true; WF_DUPE_ONLY = false; }
  else if (filter === 'dupe') { WF_DUPE_ONLY = true; WF_FAV_ONLY = false; }
  else { WF_FILTER = filter; }
  WFA.page = 1;
  wfCloseMenus();
  wallSyncFiltersUI();
  wallFilesPaint();
  if (trigger && trigger.getClientRects().length) trigger.focus();
}

window.wallSetOwnership = function (value) {
  WF_FILTER = ['owned', 'orphan'].includes(value) ? value : 'all';
  WFA.page = 1;
  wallSyncFiltersUI();
  wallFilesPaint();
};
window.wallToggleFavorite = function () {
  WF_FAV_ONLY = !WF_FAV_ONLY;
  WFA.page = 1;
  wallSyncFiltersUI();
  wallFilesPaint();
};
window.wallToggleDupe = function () {
  if (!wallWallOnlyActive()) {
    toast('仅同图版本只适用于壁纸夹文件，请先切到该来源', 'info');
    return;
  }
  WF_DUPE_ONLY = !WF_DUPE_ONLY;
  WFA.page = 1;
  wallSyncFiltersUI();
  wallFilesPaint();
};
window.wallClearWorkFilter = function () {
  const el = document.getElementById('wf-work-filter');
  if (el) el.value = '';
  WFA.page = 1;
  wallSyncFiltersUI();
  wallFilesPaint();
};
window.wallClearArtworkTagFilter = function () {
  const el = document.getElementById('wf-artwork-tag-filter');
  if (el) el.value = '';
  WFA.page = 1;
  wallSyncFiltersUI();
  wallFilesPaint();
};
window.wallScanShortcut = function (which) {
  wfCloseMenus();
  // 从图库原图/混排点扫描摘要时, 先回到壁纸夹来源, 再载入可编辑视图;
  // 否则同图/未归属会被来源条件挡住或清掉。
  if (WF_SCOPE === 'library') wallSetScope('wall');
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
    WF_DUPE_ONLY = true;
    WF_FAV_ONLY = false;
    WF_FILTER = 'all';
  } else {
    WF_FILTER = 'orphan';
    WF_FAV_ONLY = false;
    WF_DUPE_ONLY = false;
  }
  WFA.page = 1;
  wallSyncScopeUI();
  wallSyncFiltersUI();
  wallFilesPaint();
  if (hadQ) toast('已切换到壁纸夹，查看本次扫描结果，原搜索暂不生效', 'info');
};

window.wallClearFilters = function () {
  WF_FILTER = 'all';
  WF_FAV_ONLY = false;
  WF_DUPE_ONLY = false;
  WF_SOURCE = 'all';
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
};

function wallSyncFiltersUI() {
  const workEl = document.getElementById('wf-work-filter');
  const groupEl = document.getElementById('wf-group-filter');
  const sourceEl = document.getElementById('wf-source-filter');
  const tagEl = document.getElementById('wf-artwork-tag-filter');
  const work = workEl?.value || '';
  const group = groupEl?.value || '';
  const artworkTag = tagEl?.value || '';
  const source = WF_SCOPE === 'library' ? (sourceEl?.value || 'all') : 'all';
  // 仅同图版本仍是壁纸夹专用条件; 归属、收藏、分组、作品标签对全部来源生效
  const wallOnly = WF_SCOPE !== 'library' || source === 'wall';
  const paused = !wallOnly && WF_DUPE_ONLY;
  const n = wallFilterCount({ scope: WF_SCOPE,
    ownership: WF_FILTER, work,
    group, artworkTag,
    favoriteOnly: WF_FAV_ONLY,
    dupeOnly: WF_DUPE_ONLY,
    source });
  const ownership = document.getElementById('wf-ownership');
  if (ownership) {
    ownership.value = WF_FILTER;
    ownership.disabled = false;
    ownership.classList.remove('is-paused');
  }
  const fav = document.getElementById('wf-favorite-only');
  if (fav) {
    fav.classList.toggle('is-on', WF_FAV_ONLY);
    fav.classList.remove('is-paused');
    fav.setAttribute('aria-pressed', WF_FAV_ONLY ? 'true' : 'false');
    fav.disabled = false;
    fav.title = '只看已收藏的壁纸条目';
  }
  const dup = document.getElementById('wf-dupe-only');
  if (dup) {
    dup.classList.toggle('is-on', WF_DUPE_ONLY);
    dup.classList.toggle('is-paused', !wallOnly && WF_DUPE_ONLY);
    dup.setAttribute('aria-pressed', WF_DUPE_ONLY ? 'true' : 'false');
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
  const conflictWork = WF_FILTER === 'orphan' && !!work;
  const conflictTag = WF_FILTER === 'orphan' && !!artworkTag;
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
          ? '<button type="button" onclick="wallClearWorkFilter()">解除作品条件</button>' : '')
        + (conflictTag
          ? '<button type="button" onclick="wallClearArtworkTagFilter()">解除作品标签条件</button>' : '');
    } else if (tagLost) {
      hint.innerHTML = `作品标签「${esc(artworkTag)}」当前 0 项；清除后才回到全部。`
        + '<button type="button" onclick="wallClearArtworkTagFilter()">清除作品标签</button>';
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
      if (recycle && !recycle.disabled && _wfMenuTrigger) {
        const key = _wfMenuTrigger.dataset.wallDel;
        _wfMenuTrigger.focus({ preventScroll: true });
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
        const trigger = _wfMenuTrigger;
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
            && !_wfMenuTrigger?.dataset.wfBatchStart) {
          e.preventDefault();
          e.stopPropagation();
          wallBatchView(batchView.dataset.wfView === 'trash' ? 'more' : 'main');
          return;
        }
        const open = wfOpenMenuIds().length;
        if (open) {
          const trigger = _wfMenuTrigger;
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
        if (e.target.id === 'wf-ownership') WF_FILTER = e.target.value;
        if (e.target.id === 'wf-source-filter') WF_SOURCE = e.target.value;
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

function wallOptions(el, options) {
  const previous = el.value;
  el.innerHTML = options;
  el.value = previous;
  if (el.selectedIndex < 0) el.value = '';
}

async function wallFilesLoad() {
  const seq = ++WFA.loading;
  const modeAt = safemode;   // 切换安全模式后, 旧模式发起的回包一律丢弃
  try {
    // compact=1: 壁纸页只要一份完整列表 (含缺失/根外条目); 默认无参数仍保留旧的两字段契约
    const [d, groups] = await Promise.all([
      api('/api/wallpaper/files?compact=1'),
      api('/api/wallpaper/groups'),
    ]);
    if (seq !== WFA.loading || modeAt !== safemode) return;
    if (!d?.ok || !groups?.ok) throw new Error(d?.error || groups?.msg || '读取失败');
    WFD = d; WFA.groups = groups.items || [];
    const libEntries = wallLibraryEntries(d);
    const aliveFiles = new Set((d.items || []).map(x => x.name));
    [...WF_SEL].forEach(n => { if (!aliveFiles.has(n)) WF_SEL.delete(n); });
    const aliveLibs = new Set(libEntries.map(x => x.entry_id));
    [...WF_LIB_SEL].forEach(id => { if (!aliveLibs.has(id)) WF_LIB_SEL.delete(id); });
    const groupCount = id => [...(d.items || []), ...libEntries]
      .filter(x => x.group_id === id).length;
    const works = new Map();
    const addWork = x => {
      if (!x.artwork_id) return;
      const w = works.get(x.artwork_id) || {
        title: x.owner_title || x.title,
        author_name: x.owner_author_name || x.author_name || '',
        n: 0,
      };
      w.n++;
      works.set(x.artwork_id, w);
    };
    d.items.forEach(addWork);
    libEntries.forEach(addWork);
    const prevWork = $('#wf-work-filter').value;
    const prevGroup = $('#wf-group-filter').value;
    wallOptions($('#wf-work-filter'), '<option value="">全部</option>' + [...works].map(([id, w]) =>
      `<option value="${esc(id)}">${esc(w.title || id)} · #${esc(id)} · ${esc(w.author_name || '未知作者')} · ${w.n} 张</option>`).join(''));
    wallOptions($('#wf-group-filter'), '<option value="">全部</option><option value="none">未分组</option>' + WFA.groups.map(g =>
      `<option value="${g.id}">${esc(g.name)} · ${groupCount(g.id)} 项</option>`).join(''));
    if (prevWork && $('#wf-work-filter').value !== prevWork) {
      toast('作品筛选已失效，已恢复全部作品', 'info');
    }
    if (prevGroup && $('#wf-group-filter').value !== prevGroup) {
      toast('分组筛选已失效，已恢复全部分组', 'info');
    }
    wallFilesPaint();
    // 启用态的分级已经到手: 结束「先占位」过渡并恢复当前卡片/预览
    if (typeof safemodeSettlePending === 'function') safemodeSettlePending();
    // 旧索引身份令牌正在后台补齐: 复用现有扫描进度轮询, 完成后会自动重载列表
    if (d.identity_upgrade && WF_SCAN.status !== 'scanning') wallFilesPoll();
    // 图库原图后台补登记: 完成后自动合并同一版本列表, 不打断筛选/页码/滚动/选区
    if (d.library_backfill) wallLibBackfillPoll();
  } catch (e) { if (seq === WFA.loading) $('#wf-result').innerHTML = `<div class="hint err-text">${esc(e.message)}</div>`; }
}

// 轮询后台补登记状态 (轻量)。完成后不立即合并: 用户正在编辑或详情弹窗未关时
// 保持待合并, 直到弹窗关闭且操作空闲才更新列表, 保留筛选/页码/滚动/选区。
let _wfLibBackfillTimer = null;
let _wfLibMergePending = false;
let _wfLibMergeRetry = null;

function _wallModalVisible() {
  const m = $('#lib-modal');
  return !!m && m.style.display && m.style.display !== 'none';
}

function wallMergeAfterBackground() {
  _wfLibMergePending = true;
  wallLibMergeTick();
}

function wallLibMergeTick() {
  if (!_wfLibMergePending) return;
  if (WFA.busy || _wallModalVisible()) {
    if (!_wfLibMergeRetry) {
      _wfLibMergeRetry = setTimeout(() => {
        _wfLibMergeRetry = null;
        wallLibMergeTick();
      }, 700);
    }
    return;
  }
  _wfLibMergePending = false;
  wallFilesLoad();
}

function wallLibBackfillPoll() {
  if (_wfLibBackfillTimer) return;
  _wfLibBackfillTimer = setInterval(async () => {
    let s = null;
    try { s = await api('/api/wallpaper/files/scan/status'); } catch (e) { return; }
    if (!s || typeof s !== 'object' || s.library_backfill) return;
    clearInterval(_wfLibBackfillTimer); _wfLibBackfillTimer = null;
    wallMergeAfterBackground();
  }, 1500);
}

function wallFilesCard(f) {
  const key = 'file:' + f.name;
  const owner = f.artwork_id ? `${f.title || f.artwork_id}${f.page_num == null ? ' · 已关联作品 · 未指定具体图片' : ' · 第 ' + (f.page_num + 1) + ' 张'}` : '未归属';
  return `<article class="wf-card${f.current ? ' is-current' : ''}${WF_SEL.has(f.name) ? ' is-selected' : ''}" data-entry-id="${esc(key)}">
    <label class="wf-pick"><input type="checkbox" data-name="${esc(f.name)}" aria-label="选择 ${esc(f.name)}"${WF_SEL.has(f.name) ? ' checked' : ''}></label>
    <div class="wf-card-actions">
      <button type="button" class="wf-card-act wf-fav${f.favorite ? ' is-fav' : ''}"
              data-wall-fav="${esc(key)}" aria-pressed="${f.favorite ? 'true' : 'false'}"
              aria-label="${f.favorite ? '取消收藏' : '收藏'} ${esc(f.name)}"
              title="${f.favorite ? '取消收藏' : '收藏'}">${f.favorite ? '★' : '☆'}</button>
      <button type="button" class="wf-card-act wf-del" data-wall-del="${esc(key)}"
              data-wf-menu="wf-batch-menu" data-wf-batch-start="trash"
              aria-haspopup="menu" aria-controls="wf-batch-menu" aria-expanded="false"
              aria-label="为 ${esc(f.name)} 选择回收方式" title="选择回收方式">🗑️</button>
      <button class="wf-more" data-wall-more="${esc(key)}" aria-label="更多操作 ${esc(f.name)}">⋯</button>
    </div>
    <button class="wf-thumb" data-preview="${esc(f.name)}" aria-label="预览 ${esc(f.name)}">
      <img src="${esc(safeThumb(f.thumb, f))}" alt="" loading="lazy" onerror="this.style.opacity=.15">
      ${f.current ? '<span class="wf-cur">当前桌面</span>' : ''}</button>
    <div class="wf-meta"><div class="wf-name">${f.favorite ? '★ ' : ''}${esc(f.name)}</div>
      <div class="wf-line">${esc(owner)}</div>
      <div class="wf-line">${esc(f.author_name || '')} ${f.width}×${f.height} · ${fmtSize(f.size)} · ${esc(f.format)}</div>
      <div class="wf-badges"><span class="wf-tag ${f.artwork_id ? '' : 'orphan'}">${esc(f.group_name || '未分组')}</span>${f.identity_pending ? '<span class="wf-tag pending" title="索引身份待后台核验；安全模式下图片保持占位">待核验</span>' : ''}${(f.labels || []).map(t => `<span class="wf-tag">${esc(t)}</span>`).join('')}</div>
    </div></article>`;
}

function wallLibraryCard(f) {
  const key = f.entry_id;
  const owner = f.artwork_id ? `${f.owner_title || f.artwork_id}${f.page_num == null ? ' · 已关联作品 · 未指定具体图片' : ' · 第 ' + (f.page_num + 1) + ' 张'}` : '未归属';
  const authorLine = f.owner_author_name && f.owner_author_name !== f.author_name
    ? `归属 ${f.owner_author_name} · 来源 ${f.author_name || '未知'}`
    : (f.owner_author_name || f.author_name || '');
  const status = f.source_status === 'missing' ? '来源文件缺失'
    : f.source_status === 'outside' ? '来源不在图库根内' : '';
  const available = (f.source_status == null || f.source_status === 'ok') && !!f.thumb;
  const selected = WF_LIB_SEL.has(key);
  return `<article class="wf-card wf-lib-card${f.current ? ' is-current' : ''}${selected ? ' is-selected' : ''}" data-entry-id="${esc(key)}">
    <label class="wf-pick"><input type="checkbox" data-lib-id="${esc(key)}" aria-label="选择 ${esc(f.name)}"${selected ? ' checked' : ''}></label>
    <div class="wf-card-actions">
      <button type="button" class="wf-card-act wf-fav${f.favorite ? ' is-fav' : ''}"
              data-lib-fav="${esc(key)}" aria-pressed="${f.favorite ? 'true' : 'false'}"
              aria-label="${f.favorite ? '取消收藏' : '收藏'} ${esc(f.name)}"
              title="${f.favorite ? '取消收藏' : '收藏'}">${f.favorite ? '★' : '☆'}</button>
      <button type="button" class="wf-card-act wf-del" data-wall-del="${esc(key)}"
              data-wf-menu="wf-batch-menu" data-wf-batch-start="trash"
              aria-haspopup="menu" aria-controls="wf-batch-menu" aria-expanded="false"
              aria-label="为 ${esc(f.name)} 选择回收方式" title="选择回收方式">🗑️</button>
      <button class="wf-more" data-lib-more="${esc(key)}" aria-label="更多操作 ${esc(f.name)}">⋯</button>
    </div>
    <button class="wf-thumb" data-preview-lib="${esc(key)}" aria-label="预览 ${esc(f.name)}">
      ${available ? `<img src="${esc(safeThumb(f.thumb, f))}" alt="" loading="lazy" onerror="this.style.opacity=.15">`
        : `<span class="wf-thumb-unavailable">${esc(status || '来源不可用')}</span>`}
      ${f.current ? '<span class="wf-cur">当前桌面</span>' : ''}</button>
    <div class="wf-meta"><div class="wf-name">${f.favorite ? '★ ' : ''}${esc(f.name)}</div>
      <div class="wf-line">${esc(owner)}</div>
      <div class="wf-line">${esc(authorLine)} ${fmtSize(f.size)} · ${esc(f.format || '')}</div>
      <div class="wf-badges"><span class="wf-tag lib">图库原图</span><span class="wf-tag ${f.artwork_id ? '' : 'orphan'}">${esc(f.group_name || '未分组')}</span>${(f.labels || []).map(t => `<span class="wf-tag">${esc(t)}</span>`).join('')}${status ? `<span class="wf-tag missing">${esc(status)}</span>` : ''}</div>
    </div></article>`;
}

function wallLibraryPreview(entryId) {
  const f = (WFD?.library_items || []).find(x => x.entry_id === entryId)
    || (WFD?.library_entries || []).find(x => x.entry_id === entryId);
  if (!f) return;
  if (!f.url) { toast('来源文件不可用，无法预览；壁纸记录仍可编辑', 'info'); return; }
  openLightbox({ page_num: f.page_num || 0, url: f.url, width: f.width, height: f.height,
    file_size: f.size, title: f.name, author_name: f.author_name,
    is_r18: f.is_r18 == null ? 1 : f.is_r18, artwork_id: f.source_artwork_id || '' }, null, null);
}

async function wallCopyText(text, okText) {
  try {
    await navigator.clipboard.writeText(String(text || ''));
    toast(okText || '已复制', 'ok');
  } catch (e) {
    toast('复制失败，请手动选择路径', 'err');
  }
}

function wallLibraryDetails(entryId) {
  const f = wallEntryById(entryId);
  if (!f || f.kind !== 'library') return;
  const key = f.entry_id;
  const srcAid = f.source_artwork_id || '';
  const sourceUrl = /^https?:\/\//i.test(f.source_url || '') ? f.source_url : '';
  const srcOwner = srcAid
    ? `${f.source_title || f.title || srcAid}${f.source_page_num == null ? '' : ' · 第 ' + (f.source_page_num + 1) + ' 张'}`
    : '未知来源';
  const ownerTitle = f.owner_title || f.artwork_id;
  const owner = ownerTitle
    ? `${ownerTitle}${f.page_num == null ? ' · 已关联作品 · 未指定具体图片' : ' · 第 ' + (f.page_num + 1) + ' 张'}`
    : '未归属';
  const ownerMode = f.owner_mode === 'manual' ? '人工指定'
    : f.owner_mode === 'cleared' ? '已解除' : '继承来源';
  const status = f.source_status === 'missing' ? '源文件缺失（壁纸侧信息仍保留）'
    : f.source_status === 'outside' ? '源文件不在图库根内（仅壁纸记录）' : '正常';
  const available = (f.source_status == null || f.source_status === 'ok') && !!f.thumb;
  // 图库原图也能直接设为桌面壁纸 (走 /api/wallpaper/apply, 只认库内已下载页)
  const canDesktop = available && !!(f.source_artwork_id || f.artwork_id);
  const groups = [
    ['查看', [
      ['preview', '预览原图'],
      ...(srcAid ? [['work', '在图库中查看来源作品']] : []),
    ]],
    ...(canDesktop ? [['设置', [['desktop', '设为桌面壁纸']]]] : []),
    ['整理', [
      ['owner', '更改壁纸归属'],
      ['group', '移动到分组'],
      ['rename', '重命名'],
      [f.favorite ? 'unfavorite' : 'favorite', f.favorite ? '取消收藏' : '收藏'],
      ['labels', '壁纸标签…'],
    ]],
    ['移除', [['trash', '移出壁纸库…']]],
  ];
  wallModal('图库原图详情与操作', `<div class="wf-detail">${available
    ? `<img class="wf-detail-img" src="${esc(safeThumb(f.thumb, f))}" alt="图库原图预览">`
    : `<div class="wf-detail-img wf-detail-unavailable">来源不可用<br>${esc(status)}</div>`}<div>
    <strong>${esc(f.name)}</strong>
    <p>来源：图库原图 · 壁纸侧信息独立保存，不修改图库文件与作品元数据</p>
    <p>来源作品：${esc(srcOwner)}</p>
    <p>壁纸归属：${esc(owner)}（${esc(ownerMode)}）</p>
    <p>归属作者：${esc(f.owner_author_name || '无')}</p>
    <p>作品标签（只读）：${esc((f.artwork_tags || []).join('、') || '无')}</p>
    <p>自定义分组：${esc(f.group_name || '未分组')}</p>
    <p>壁纸标签：${esc((f.labels || []).join('、') || '无')}</p>
    <p>来源状态：${esc(status)}</p>
    <p class="wf-path-text">完整路径：${esc(f.path || f.rel || '')}</p>
    <button id="wf-lib-copy" type="button" class="btn ghost">复制完整路径</button>
    ${sourceUrl ? `<a class="btn" href="${esc(sourceUrl)}" target="_blank" rel="noopener noreferrer">查看来源链接 ↗</a>` : ''}
    </div></div>
    <div class="wf-detail-actions">${groups.map(([label, actions]) => `<div><h4>${label}</h4>${actions.map(([id, title]) => `<button class="btn${id === 'trash' ? ' danger' : ''}" data-wall-action="${id}" data-entry-id="${esc(key)}">${title}</button>`).join('')}</div>`).join('')}</div>`);
  const copyBtn = document.getElementById('wf-lib-copy');
  if (copyBtn) copyBtn.onclick = () => wallCopyText(f.path || f.rel, '已复制完整路径');
}

function wallFolderInfo() {
  const d = WFD || {}, stats = d.stats || {};
  const dir = d.dir || '';
  // 图库原图登记数(library_refs)与当前可浏览数分开: 登记项可能在图库根外或暂时读不到。
  // library_items 现在是一份完整列表, 可浏览数按 source_status 统计。
  const libBrowsable = (d.library_items || []).filter(
    x => x.source_status == null || x.source_status === 'ok').length;
  const libRefs = Number(stats.library_refs
    ?? Math.max(0, Number(stats.library_total || 0) - (d.items || []).length));
  const gap = Math.max(0, libRefs - libBrowsable);
  wallModal('壁纸夹信息', `<div class="wf-folder-info">
    <p><strong>壁纸夹目录</strong><br><span id="wf-folder-path" class="wf-path-text">${esc(dir || '尚未指定壁纸夹')}</span></p>
    <p>壁纸夹文件：${Number(stats.total) || 0} 张 · ${fmtSize(stats.bytes || 0)}</p>
    <p>已归属：${Number(stats.owned) || 0} 张 · 同图版本：${Number(stats.dupes) || 0} 组</p>
    <p>图库原图登记：${libRefs} 项 · 当前可浏览：${libBrowsable} 项</p>
    ${gap ? `<p class="muted">另有 ${gap} 项登记路径不在图库根内或当前读不到，只能在图库侧核对。</p>` : ''}
    <p>最近扫描：${esc(stats.scanned_at || '尚无扫描记录')}</p>
    <div class="modal-actions">
      <button id="wf-folder-copy" type="button" class="btn">复制路径</button>
      <button id="wf-folder-open" type="button" class="btn accent"${dir ? '' : ' disabled'}>打开文件夹</button>
    </div></div>`);
  $('#wf-folder-copy').onclick = () => wallCopyText(dir, '已复制壁纸夹路径');
  $('#wf-folder-open').onclick = async () => {
    const r = await api('/api/wallpaper/open-folder', { method: 'POST' });
    const e = apiErr(r);
    if (e) toast(e, 'err');
  };
}

// 工具栏短摘要: 总张数 + 最近扫描。目录未配置/未扫描用状态文案, 扫过但为空显示 0 张。
// 「ⓘ」仍复用 wallFolderInfo(), 完整路径与登记口径都在弹窗里。
function wallSyncFolderSummary(d) {
  const summary = document.getElementById('wf-folder-summary');
  if (!summary) return;
  const stats = (d && d.stats) || {};
  const dir = String((d && d.dir) || '');
  const total = Number(stats.total) || 0;
  const scannedAt = String(stats.scanned_at || '');
  let lastScan = null;
  try { lastScan = JSON.parse(localStorage.getItem('vixiq.wall.lastScan') || 'null'); } catch (e) {}
  // 扫过空目录时数据库没有记录行(scanned_at 为空), 靠上次扫描结果里的目录确认已扫过。
  const scannedEmpty = !scannedAt && !!lastScan
    && String(lastScan.dir || '') === dir;
  let state = '', meta = '';
  if (!dir) {
    state = '未配置';
  } else if (total > 0) {
    state = `${total} 张`;
    if (scannedAt) meta = ` · 上次扫描 ${scannedAt}`;
  } else if (scannedAt || scannedEmpty) {
    state = '0 张';
    if (scannedAt) meta = ` · 上次扫描 ${scannedAt}`;
  } else {
    state = '尚未扫描';
  }
  summary.hidden = false;
  summary.title = dir || '尚未指定壁纸夹';
  const stateEl = document.getElementById('wf-folder-summary-state');
  const metaEl = document.getElementById('wf-folder-scan-meta');
  if (stateEl) stateEl.textContent = state;
  if (metaEl) {
    metaEl.textContent = meta;
    metaEl.hidden = !meta;
  }
}

// 作品标签选项按当前范围/来源和其他筛选的命中项计数; 当前所选标签本身不参与计数。
// 选中标签在当前结果中消失时保留选项并显示 0 项, 由用户显式清除, 不自动扩大范围。
function wallSyncArtworkTagOptions(baseList) {
  const el = document.getElementById('wf-artwork-tag-filter');
  if (!el) return;
  const selected = el.value;
  const counts = new Map();
  (baseList || []).forEach(f => {
    new Set((f.artwork_tags || []).map(t => String(t).trim()).filter(Boolean))
      .forEach(t => counts.set(t, (counts.get(t) || 0) + 1));
  });
  const rows = [...counts].sort((a, b) => a[0].localeCompare(b[0], 'zh-CN'))
    .map(([t, n]) => `<option value="${esc(t)}">${esc(t)} · ${n} 项</option>`);
  const lost = !!selected && !counts.has(selected);
  if (lost) {
    rows.unshift(`<option value="${esc(selected)}">${esc(selected)} · 0 项</option>`);
  }
  const html = '<option value="">全部</option>' + rows.join('');
  if (el.dataset.wfTagOptions !== html) {
    el.innerHTML = html;
    el.dataset.wfTagOptions = html;
  }
  el.value = selected;
  WFA.artworkTagLost = lost;
}

function wallFilesPaint() {
  if (!WFD) return;
  const d = WFD;
  const q = $('#wf-search').value.trim();
  // 工具栏直接显示总张数与最近扫描; 完整路径与登记口径收进「壁纸夹信息」弹窗。
  wallSyncFolderSummary(d);
  const statusLine = $('#wf-scan-status-line');
  if (statusLine) {
    statusLine.textContent = WF_SCAN.status === 'scanning' ? '归属扫描进行中' : '';
    const row = statusLine.closest('.wf-info-row');
    if (row) row.hidden = !statusLine.textContent;
  }
  const duplicateNames = new Set((d.groups || []).flatMap(g => g.files));
  const wallOnlyActive = WF_SCOPE !== 'library'
    || (WF_SCOPE === 'library' && WF_SOURCE === 'wall');
  const tagSelect = document.getElementById('wf-artwork-tag-filter');
  const artworkTag = tagSelect ? tagSelect.value : '';
  // 标签计数忽略当前选中标签, 但应用范围、来源、搜索和其他筛选。
  const baseList = wallFilterEntries(d, {
    scope: WF_SCOPE, ownership: WF_FILTER,
    favoriteOnly: WF_FAV_ONLY, dupeOnly: WF_DUPE_ONLY,
    work: $('#wf-work-filter').value,
    group: $('#wf-group-filter').value,
    source: WF_SCOPE === 'library' ? WF_SOURCE : 'all',
    q, duplicateNames,
  });
  wallSyncArtworkTagOptions(baseList);
  const list = wallSortEntries(artworkTag
    ? baseList.filter(f => wallEntryHasArtworkTag(f, artworkTag))
    : baseList, WFA.sort, WFA.order);
  WFA.results = list;
  const pages = Math.max(1, Math.ceil(list.length / WFA.per));
  WFA.page = Math.max(1, Math.min(WFA.page, pages));
  WFA.visible = list.slice((WFA.page - 1) * WFA.per, WFA.page * WFA.per);
  let content = '';
  if (wallOnlyActive && WF_DUPE_ONLY) {
    const visible = new Set(WFA.visible.filter(x => x.kind !== 'library').map(x => x.name));
    content = (d.groups || []).map(g => {
      const files = list.filter(f => visible.has(f.name) && g.files.includes(f.name));
      if (!files.length) return '';
      const label = g.kind === 'page' ? `${g.title || g.artwork_id} · 第 ${Number(g.page_num) + 1} 张图片` : '同一张图片';
      return `<div class="wf-group"><div class="wf-group-head">${esc(label)} · 本页 ${files.length} / 全组 ${g.files.length} 个版本`
        + ` <button type="button" class="btn ghost wf-group-open" data-wf-group="${esc(files[0]?.name || '')}">查看全组</button></div>`
        + `<div class="wf-grid">${files.map(wallFilesCard).join('')}</div></div>`;
    }).join('');
  } else {
    content = `<div class="wf-grid">${WFA.visible.map(f =>
      f.kind === 'library' ? wallLibraryCard(f) : wallFilesCard(f)).join('')}</div>`;
  }
  if (!list.length) {
    const filterN = wallFilterCount({ scope: WF_SCOPE, ownership: WF_FILTER,
      work: $('#wf-work-filter').value,
      group: $('#wf-group-filter').value,
      artworkTag: $('#wf-artwork-tag-filter')?.value || '',
      favoriteOnly: WF_FAV_ONLY,
      dupeOnly: WF_DUPE_ONLY,
      source: WF_SCOPE === 'library' ? WF_SOURCE : 'all' });
    const actions = [];
    if (q) actions.push('<button type="button" class="btn ghost" onclick="wallClearSearch()">清空搜索</button>');
    if (filterN) actions.push('<button type="button" class="btn ghost" onclick="wallClearFilters()">清除筛选</button>');
    if (WF_SCOPE === 'wall') actions.push('<button type="button" class="btn ghost" onclick="wallSetScope(\'library\')">到壁纸库继续搜索</button>');
    const reason = q && filterN ? '没有同时符合搜索和筛选条件的壁纸。'
      : q ? '没有匹配搜索的壁纸。'
      : filterN ? '没有符合筛选条件的壁纸。'
      : '当前范围还没有可浏览的壁纸。';
    content = `<div class="hint wf-empty"><span class="wf-empty-reason">${esc(reason)}</span>${actions.join('')}</div>`;
  }
  $('#wf-result').innerHTML = content;
  // 与图库/作者同一套分页: 左侧总数, 右侧首页/上一页/页码输入/下一页/尾页
  const pagerNav = pages > 1 ? `
      <button class="btn ghost wf-page-edge" data-wall-page="1"${WFA.page === 1 ? ' disabled' : ''} title="首页">«</button>
      <button class="btn ghost" data-wall-page="${WFA.page - 1}"${WFA.page === 1 ? ' disabled' : ''} title="上一页">‹</button>
      <span class="pager-info">第
        <input class="lib-page-input" type="number" min="1" max="${pages}" value="${WFA.page}"
               data-wall-page-input aria-label="跳转页码"> / ${pages} 页
      </span>
      <button class="btn ghost" data-wall-page="${WFA.page + 1}"${WFA.page === pages ? ' disabled' : ''} title="下一页">›</button>
      <button class="btn ghost wf-page-edge" data-wall-page="${pages}"${WFA.page === pages ? ' disabled' : ''} title="尾页">»</button>` : '';
  const libCount = list.filter(f => f.kind === 'library').length;
  const wallCount = list.length - libCount;
  const fullTotal = WF_SCOPE === 'library'
    ? `壁纸库 · 匹配 ${list.length} 项`
      + (wallCount ? ` · 壁纸夹 ${wallCount}` : '')
      + (libCount ? ` · 图库原图 ${libCount}` : '')
    : `壁纸夹 · 匹配 ${list.length} 张`;
  const totalText = WFA.compact
    ? (WF_SCOPE === 'library' ? `壁纸库 ${list.length} 项` : `壁纸夹 ${list.length} 张`)
    : fullTotal;
  // 分页行右端的开合按钮在 .pager-inner 之外, 重建分页内容时不会被覆盖。
  const pager = $('#wf-pager');
  let pagerInner = pager ? pager.querySelector('.pager-inner') : null;
  if (pager && !pagerInner) {
    pagerInner = document.createElement('div');
    pagerInner.className = 'pager-inner';
    pager.prepend(pagerInner);
  }
  const pagerActive = document.activeElement;
  let pagerFocus = '';
  if (pagerInner && pagerActive && pagerInner.contains(pagerActive)) {
    if (pagerActive.id) pagerFocus = '#' + pagerActive.id;
    else pagerFocus = '[data-wall-page-input]';   // 页码/翻页按钮统一回到页码输入
  }
  if (pagerInner) {
    pagerInner.innerHTML = `<span class="pager-total" title="${esc(fullTotal)}">${totalText}</span><button id="wf-scan-chip" type="button" class="wf-scan-chip" onclick="wallScanShowTask()" hidden></button><button id="wf-collapsed-sel" type="button" class="wf-collapsed-sel" data-wf-menu="wf-batch-menu" aria-haspopup="menu" aria-controls="wf-batch-menu" aria-expanded="false" hidden></button>${pagerNav}`;
  }
  const filteredGroup = document.getElementById('wf-group-filtered');
  if (filteredGroup) {
    filteredGroup.disabled = !list.length;
    filteredGroup.setAttribute('aria-disabled', list.length ? 'false' : 'true');
    const filteredCount = document.getElementById('wf-group-filtered-count');
    if (filteredCount) {
      filteredCount.textContent = list.length
        ? `只处理当前筛选结果 ${list.length} 项`
        : '当前筛选没有可分组的壁纸';
    }
  }
  wallSyncSelectionUI();
  wallSyncFiltersUI();
  wallSyncSortUI();
  wallSyncScopeUI();
  wallPaintSearchClear();
  wallSyncScanChip();
  if (pagerFocus) {
    const el = document.querySelector('#wf-pager .pager-inner ' + pagerFocus);
    if (el && el.getClientRects().length) el.focus();
  }
}

// 翻页: 页码越界钳制到有效范围; 重新渲染后把焦点留在分页控件上。
function wallGoPage(n) {
  const pagerFocused = !!(document.activeElement
    && document.activeElement.closest
    && document.activeElement.closest('#wf-pager .pager-inner'));
  const pages = Math.max(1, Math.ceil(WFA.results.length / WFA.per));
  const next = Math.min(Math.max(1, n | 0), pages);
  if (next === WFA.page) {
    wallFilesPaint();
    if (pagerFocused) document.querySelector('#wf-pager [data-wall-page-input]')?.focus();
    return;
  }
  WFA.page = next;
  wallFilesPaint();
  if (pagerFocused) document.querySelector('#wf-pager [data-wall-page-input]')?.focus();
  $('#wf-result').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ---- 统一条目选择: 实体用 file:<文件名>, 图库原图用 lib:<id> ----
function wallEntryKey(f) {
  return f.kind === 'library' ? String(f.entry_id) : 'file:' + f.name;
}

function wallAllEntries() {
  return [...(WFD?.items || []), ...wallLibraryEntries(WFD)];
}

function wallEntryById(id) {
  const key = String(id || '');
  if (key.startsWith('file:')) {
    const name = key.slice(5);
    return (WFD?.items || []).find(f => f.name === name) || null;
  }
  if (key.startsWith('lib:')) {
    return (WFD?.library_items || []).find(f => f.entry_id === key)
      || (WFD?.library_entries || []).find(f => f.entry_id === key) || null;
  }
  return null;
}

// 大名单入口只建一次索引: 选中快照逐项 O(1) 解析, 不再对 5000 项做多次线性 find。
function wallEntryIndex() {
  const idx = new Map();
  (WFD?.items || []).forEach(f => idx.set('file:' + f.name, f));
  wallLibraryEntries(WFD).forEach(f => idx.set(wallEntryKey(f), f));
  (WFD?.library_items || []).forEach(f => {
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
    const f = (WFD?.items || []).find(x => x.name === name);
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

const WALL_TARGET_LIMIT = 5000;

// 确认、请求、回执共用的稳定目标: 实体含目录/路径/大小/时间/对象/内容; 虚拟含条目身份。
function wallStableTargets(files) {
  const dir = WFD?.dir || '';
  return (files || []).map(f => ({
    entry_id: 'file:' + f.name,
    kind: 'file',
    name: f.name,
    dir: f.dir || dir,
    path: f.path || '',
    size: f.size,
    mtime_ns: f.mtime_ns,
    file_id: f.file_id,
    md5: f.md5 || '',
  }));
}

function wallStableEntryTargets(entries) {
  const dir = WFD?.dir || '';
  return (entries || []).map(f => f.kind === 'library'
    ? {
      entry_id: f.entry_id, kind: 'library', name: f.name,
      source_key: f.source_key || '',
      source_artwork_id: f.source_artwork_id || '',
      source_page_num: f.source_page_num,
      revision: f.revision,
    }
    : wallStableTargets([f])[0] || { entry_id: 'file:' + f.name, kind: 'file', name: f.name, dir });
}

function wallTargetManifest(entries) {
  const stats = wallSelectionStats();
  const rows = (entries || []).map((f, i) => {
    const key = wallEntryKey(f);
    const tag = stats.visibleKeys.has(key) ? '本页'
      : stats.resultKeys.has(key) ? '其他页' : '筛选外';
    const kind = f.kind === 'library' ? '图库原图' : '壁纸夹文件';
    return `<div><span>${i + 1}. ${esc(f.name)}`
      + `${f.current ? ' · 当前桌面' : ''}</span>`
      + `<small>${kind} · ${tag} · ${fmtSize(f.size)}</small></div>`;
  }).join('');
  const outside = (entries || []).filter(f => !stats.visibleKeys.has(wallEntryKey(f))).length;
  const libs = (entries || []).filter(f => f.kind === 'library').length;
  return `<div class="wf-target-list" style="max-height:46vh;overflow:auto">${rows}</div>`
    + `<p class="hint">本次目标 ${(entries || []).length} 项`
    + (libs ? `，其中 ${libs} 项为图库原图（只改壁纸记录）` : '')
    + (outside ? `，其中 ${outside} 项在其他页或不符合当前筛选` : '')
    + '；以上为全部名单。</p>';
}

async function wallPrepareEntries(entries) {
  const base = wallStableEntryTargets(entries);
  const r = await wallPost('/api/wallpaper/entries/prepare', {
    wall_dir: WFD?.dir || '',
    entry_ids: (entries || []).map(wallEntryKey),
    targets: base,
  });
  return (r && r.targets) || base;
}

function wallConfirmTargets(files, title, okText) {
  return new Promise(resolve => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      try { closeLibModal(); } catch (e) {}
      resolve(v);
    };
    openLibModal(title,
      `<p class="hint">请核对全部目标；确认、提交和回执使用同一份清单。</p>`
      + wallTargetManifest(files)
      + `<div class="modal-actions">`
      + `<button class="btn ghost" id="wf-target-cancel">取消</button>`
      + `<button class="btn danger" id="wf-target-ok">${esc(okText)}</button></div>`,
      { lg: true });
    const ok = document.getElementById('wf-target-ok');
    if (ok) ok.onclick = () => finish(true);
    const cancel = document.getElementById('wf-target-cancel');
    if (cancel) cancel.onclick = () => finish(false);
    const mask = document.getElementById('lib-modal');
    if (mask && mask.style.display !== 'none') {
      const obs = new MutationObserver(() => {
        if (mask.style.display === 'none') {
          obs.disconnect();
          if (!done) { done = true; resolve(false); }
        }
      });
      obs.observe(mask, { attributes: true, attributeFilter: ['style'] });
    }
  });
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
  const cardKey = _wfMenuTrigger?.dataset.wallDel;
  const cardEntry = cardKey && _wfMenuTrigger.isConnected ? wallEntryById(cardKey) : null;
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
  if (!hasRecycleTarget && _wfMenuTrigger?.dataset.wfMenu === 'wf-batch-menu') {
    wfCloseMenus();
  }
}

function wallFilesSyncSel() { wallSyncSelectionUI(); }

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
window.wallSelectAllToggle = wallSelectAllToggle;

function wallSelectVisible() {
  WFA.visible.forEach(f => wallSelectEntry(wallEntryKey(f)));
  wallFilesPaint();
}

function wallKeepPageSelection() {
  const keep = new Set(WFA.visible.map(wallEntryKey));
  wallSelectedKeys().forEach(key => { if (!keep.has(key)) wallUnselectEntry(key); });
  wallFilesPaint();
}
window.wallKeepPageSelection = wallKeepPageSelection;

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
window.wallClearSelection = wallClearSelection;

function wallBatchResetView(target = 'main') {
  const menu = document.getElementById('wf-batch-menu');
  if (!menu) return;
  menu.querySelectorAll('.wf-batch-view').forEach(v => {
    v.hidden = v.dataset.wfView !== target;
  });
  const trashBack = menu.querySelector('[data-wf-view="trash"] [data-wf-back]');
  if (trashBack) trashBack.hidden = Boolean(_wfMenuTrigger?.dataset.wfBatchStart);
}

function wallBatchView(view) {
  const menu = document.getElementById('wf-batch-menu');
  if (!menu) return;
  const allowed = ['main', 'detail', 'favorite', 'more', 'trash'];
  const target = allowed.includes(view) ? view : 'main';
  wallBatchResetView(target);
  if (target === 'detail') wallSyncSelectionUI();
  const trigger = _wfMenuTrigger;
  if (trigger && !menu.hidden) wfPositionMenu(trigger, menu);
  const first = menu.querySelector(
    `.wf-batch-view[data-wf-view="${target}"] button:not([disabled])`);
  if (first) first.focus();
}
window.wallBatchView = wallBatchView;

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
    window.__wallFocusAfterModal = wallSelectedKeys().length ? 'wf-selection-btn' : 'wf-tools-btn';
    wallAction('group', requested);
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
    window.__wallFocusAfterModal = 'wf-selection-btn';
  }
  wallAction(action, entries.map(wallEntryKey));
}
window.wallBatchAction = wallBatchAction;

function wallBatchFavoriteSingle() {
  const key = wallSelectedKeys()[0];
  const f = key ? wallEntryById(key) : null;
  if (!f) { toast('所选壁纸条目已失效', 'info'); return; }
  wallBatchAction(f.favorite ? 'unfavorite' : 'favorite', [key]);
}
window.wallBatchFavoriteSingle = wallBatchFavoriteSingle;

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
window.wallQuickFavorite = wallQuickFavorite;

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
window.wallQuickFavoriteSelected = wallQuickFavoriteSelected;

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
window.wallBatchFavorite = wallBatchFavorite;
window.wallClearSearch = function () {
  const input = document.getElementById('wf-search');
  if (!input) return;
  input.value = '';
  WFA.page = 1;
  wallPaintSearchClear();
  wallFilesPaint();
  input.focus();
};

function wallSelectionInfo() {
  const entries = wallSelectedEntries();
  if (entries.length === 1) return wallEntryDetails(wallEntryKey(entries[0]));
  wallModal(`所选 ${entries.length} 项壁纸的信息`, entries.map(f => {
    const key = wallEntryKey(f);
    const kind = f.kind === 'library' ? '图库原图' : '壁纸夹文件';
    return `<div class="wf-info-row"><strong>${esc(f.name)}</strong><p>${kind} · ${f.width}×${f.height} · ${fmtSize(f.size)} · ${esc(f.format)} · ${esc(f.title || '未归属')}</p><button class="btn" data-wall-action="preview" data-entry-id="${esc(key)}">预览</button>${(f.artwork_id || f.source_artwork_id) ? `<button class="btn" data-wall-action="work" data-entry-id="${esc(key)}">在图库中查看作品</button>` : ''}${/^https?:\/\//i.test(f.source_url || '') ? `<a class="btn" href="${esc(f.source_url)}" target="_blank" rel="noopener noreferrer">来源链接 ↗</a>` : ''}</div>`;
  }).join(''));
}

function wallEntryDetails(key) {
  const f = wallEntryById(key);
  if (!f) { toast('该壁纸条目已失效，请刷新列表后重试', 'info'); return; }
  if (f.kind === 'library') wallLibraryDetails(f.entry_id);
  else wallDetails(f.name);
}

function wallGroupView(name) {
  const g = (WFD?.groups || []).find(x => (x.files || []).includes(name));
  if (!g) return;
  const files = (WFD?.items || []).filter(f => (g.files || []).includes(f.name));
  wallModal(`同图版本 · 全组 ${g.files.length} 个`, `<p class="hint">按相同作品图片页或相同文件内容归组；只查看，选文件后才会执行操作。</p>
    <div class="wf-group-list">${files.map(f => `<div class="wf-group-row">
      <span>${esc(f.name)}${f.current ? ' · 当前桌面' : ''}</span>
      <span>${f.width}×${f.height} · ${fmtSize(f.size)}</span>
      <button type="button" class="btn ghost" data-wall-action="preview" data-entry-id="file:${esc(f.name)}">预览</button>
    </div>`).join('')}</div>`);
}

function wallFilesPreview(name) {
  const f = WFD?.items.find(x => x.name === name);
  if (!f) return;
  openLightbox({ page_num: 0, url: f.url, width: f.width, height: f.height, file_size: f.size,
    title: f.name, author_name: f.author_name, is_r18: f.is_r18 == null ? 1 : f.is_r18, artwork_id: '' }, null, null);
}

function wallModal(title, html) {
  ++WFA.workSeq;
  // 记录打开弹窗前的入口, 关闭后恢复; 批量动作另走 id 版恢复。
  const ret = document.activeElement;
  window.__wallFocusAfterModal = null;
  window.__wallFocusAfterModalEl = ret && ret.closest && ret.closest('#tab-wallpapers') ? ret : null;
  openLibModal(title, `<div id="wf-modal-content"><div id="wf-modal-progress"></div>${html}</div><p id="wf-modal-error" class="err-text" role="alert"></p>`);
  const box = document.querySelector('#lib-modal .modal-box');
  if (box) {
    const first = box.querySelector(
      'button:not([disabled]), [href], input:not([disabled]), '
      + 'select:not([disabled]), textarea:not([disabled])');
    if (first) first.focus();
    else {
      box.setAttribute('tabindex', '-1');
      box.focus();
    }
  }
  $('#wf-modal-content').addEventListener('click', e => {
    const action = e.target.closest('[data-wall-action]');
    if (action) wallAction(action.dataset.wallAction, [action.dataset.entryId]);
  });
}
function wallError(e) { const el = $('#wf-modal-error'); if (el) el.textContent = e.message || String(e); else toast(String(e), 'err'); }
function wallCancel() { if (!WFA.busy) { ++WFA.workSeq; closeLibModal(); } }
function wallFooter(text = '保存') { return `<div class="modal-actions"><button class="btn ghost" onclick="wallCancel()">取消</button><button id="wf-save" class="btn accent">${text}</button></div>`; }
function wallBindSave(fn) {
  $('#wf-save').addEventListener('click', async () => {
    if (WFA.busy) return;
    WFA.busy = true; $('#lib-modal').dataset.wallBusy = '1'; $('#wf-save').disabled = true; $('#wf-modal-error').textContent = '';
    try { const result = await fn(); if (result === false) return; ++WFA.workSeq; delete $('#lib-modal').dataset.wallBusy; closeLibModal(); await wallFilesLoad(); loadTrashBadge(); }
    catch (e) { wallError(e); }
    finally { delete $('#lib-modal').dataset.wallBusy; WFA.busy = false; if ($('#wf-save')) $('#wf-save').disabled = false; }
  });
}
function wallDetails(name) {
  if (WFA.busy) return;
  const f = WFD?.items.find(x => x.name === name);
  if (!f) return;
  const source = /^https?:\/\//i.test(f.source_url || '') ? f.source_url : '';
  const owner = f.artwork_id
    ? `${f.title || f.artwork_id}${f.page_num == null ? ' · 已关联作品 · 未指定具体图片' : ' · 第 ' + (f.page_num + 1) + ' 张'}`
    : '未归属';
  wallModal('壁纸详情与操作', `<div class="wf-detail"><img class="wf-detail-img" src="${esc(safeThumb(f.thumb, f))}" alt="壁纸预览"><div>
    <strong>${esc(f.name)}</strong><p>${f.width} × ${f.height} · ${fmtSize(f.size)} · ${esc(f.format)}</p>
    <p>所属作品：${esc(owner)}</p>
    <p>作品作者：${esc(f.author_name || '无')}</p>
    <p>作品标签（只读）：${esc((f.artwork_tags || []).join('、') || '无')}</p>
    <p>自定义分组：${esc(f.group_name || '未分组')}</p><p>壁纸标签：${esc((f.labels || []).join('、') || '无')}</p>
    <p class="wf-path-text">完整路径：${esc(f.path || f.dir || '')}${f.path || f.dir ? '' : esc(f.name)}</p>
    <button id="wf-detail-copy" type="button" class="btn ghost">复制完整路径</button>
    ${source ? `<a class="btn" href="${esc(source)}" target="_blank" rel="noopener noreferrer">查看来源链接 ↗</a>` : '<span class="muted">尚无来源链接</span>'}</div></div>
    <div class="wf-detail-actions">${[
      ['查看', [['preview', '预览壁纸文件'], ...(f.artwork_id ? [['work', '在图库中查看作品']] : [])]],
      ['设置', [['desktop', '设为桌面壁纸']]],
      ['整理', [['owner', '更改所属作品'], ['group', '移动到分组'], ['rename', '重命名'], [f.favorite ? 'unfavorite' : 'favorite', f.favorite ? '取消收藏' : '收藏'], ['labels', '壁纸标签…']]],
      ['移除', [['trash', '移入应用回收站…'], ['delete', '送入 Windows 回收站…']]]
    ].map(([label, actions]) => `<div><h4>${label}</h4>${actions.map(([id, title]) => `<button class="btn${id === 'delete' ? ' danger' : ''}" data-wall-action="${id}" data-entry-id="file:${esc(name)}">${title}</button>`).join('')}</div>`).join('')}</div>`);
  const copyBtn = document.getElementById('wf-detail-copy');
  if (copyBtn) copyBtn.onclick = () => wallCopyText(f.path || f.dir || f.name, '已复制完整路径');
}

// ---- 批量分组: 同步会话锁 + 首击轻量表单 + 后台 prepare ----
// 会话号只认当前弹窗; 取消/离开或新会话会让迟到 prepare 回包失效。
function wallGroupDropIfClosed() {
  const s = WFA.groupSession;
  if (s && !s.cancelled && !opModalSame(s.modalSeq)) {
    s.cancelled = true;
    WFA.groupSession = null;
  }
}

function wallGroupSessionValid(session) {
  return !!(session && !session.cancelled && WFA.groupSession === session
    && opModalSame(session.modalSeq));
}

function wallGroupSetState(session, text, isError) {
  const el = document.getElementById('wf-group-state');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('err-text', !!isError);
  el.setAttribute('aria-busy', session.state === 'preparing' ? 'true' : 'false');
}

function wallGroupSyncSave(session) {
  const btn = document.getElementById('wf-save');
  if (!btn) return;
  const sel = document.getElementById('wf-edit-group');
  const valid = session.state === 'ready' && !!session.stable
    && sel && sel.value !== '__mixed__';
  btn.disabled = !valid;
  btn.textContent = session.state === 'saving' ? '写入中…' : '保存';
}

function wallGroupTargetStats(entries) {
  const resultKeys = new Set((WFA.results || []).map(wallEntryKey));
  const visibleKeys = new Set((WFA.visible || []).map(wallEntryKey));
  let inPage = 0, otherPage = 0, outFilter = 0;
  (entries || []).forEach(f => {
    const key = wallEntryKey(f);
    if (visibleKeys.has(key)) inPage++;
    else if (resultKeys.has(key)) otherPage++;
    else outFilter++;
  });
  return { inPage, otherPage, outFilter };
}

function wallGroupSummaryText(entries) {
  const stats = wallGroupTargetStats(entries);
  const total = (entries || []).length;
  const libs = (entries || []).filter(f => f.kind === 'library').length;
  return `本次 ${total} 项：壁纸夹文件 ${total - libs} 个 · 图库原图 ${libs} 个；`
    + `本页 ${stats.inPage} · 其他页 ${stats.otherPage} · 筛选外 ${stats.outFilter}`;
}

function wallGroupFormHtml(session, mixed, selected) {
  const total = session.entries.size;
  const entries = [...session.entries.values()];
  const stats = wallGroupTargetStats(entries);
  const opts = WFA.groups.map(g => `<option value="${g.id}"`
    + `${String(g.id) === selected ? ' selected' : ''}>${esc(g.name)}</option>`).join('');
  return `<div class="hint" id="wf-group-summary">${esc(wallGroupSummaryText(entries))}</div>
    <label class="wf-form-row">目标分组<select id="wf-edit-group" aria-label="目标分组">
      ${mixed ? '<option value="__mixed__" selected>多个分组，请选择</option>' : ''}
      <option value=""${selected === '' ? ' selected' : ''}>未分组</option>${opts}
    </select></label>
    <p id="wf-group-state" class="hint" aria-live="polite" aria-busy="true">正在核对 ${total} 项目标…</p>
    <div id="wf-group-targets" hidden></div>
    <div class="modal-actions" style="flex-wrap:wrap">
      <button type="button" class="btn ghost" onclick="wallGroupCancel()">取消</button>
      <button type="button" class="btn" id="wf-group-retry" hidden onclick="wallGroupRetry()">重试核对</button>
      ${stats.outFilter ? '<button type="button" class="btn ghost" id="wf-group-only-filtered" onclick="wallGroupOnlyFiltered()">仅处理当前筛选结果</button>' : ''}
      <button type="button" class="btn" id="wf-group-view" onclick="wallGroupToggleTargets()">查看全部目标</button>
      <button type="button" id="wf-save" class="btn accent" disabled>保存</button>
    </div>`;
}

async function wallGroupPrepare(session) {
  if (!wallGroupSessionValid(session)) return;
  const attempt = ++session.attempt;
  session.state = 'preparing';
  session.stable = null;
  session.error = '';
  const retry = document.getElementById('wf-group-retry');
  if (retry) retry.hidden = true;
  wallGroupSetState(session, `正在核对 ${session.entries.size} 项目标…`);
  wallGroupSyncSave(session);
  try {
    const stable = await wallPrepareEntries([...session.entries.values()]);
    if (!wallGroupSessionValid(session) || session.attempt !== attempt) return;
    session.stable = stable;
    session.state = 'ready';
    wallGroupSetState(session, `目标已核对：${stable.length} 项。保存时只写入一次。`);
  } catch (e) {
    if (!wallGroupSessionValid(session) || session.attempt !== attempt) return;
    session.state = 'error';
    session.error = e.message || String(e);
    wallGroupSetState(session,
      `核对失败：${session.error}；选择已保留，可重试核对。`, true);
    if (retry) retry.hidden = false;
  }
  wallGroupSyncSave(session);
}

function wallGroupRetry() {
  const s = WFA.groupSession;
  if (!s || s.state === 'saving' || WFA.busy) return;
  s.id = ++WFA.groupSeq;
  s.state = 'preparing';
  s.stable = null;
  wallGroupPrepare(s);
}

function wallGroupCancel() {
  const s = WFA.groupSession;
  if (s && (s.state === 'saving' || WFA.busy)) {
    toast('正在写入分组，请等待完成', 'info');
    return;
  }
  if (s) s.cancelled = true;
  WFA.groupSession = null;
  ++WFA.workSeq;
  closeLibModal();
}

function wallGroupTargetsPage(page) {
  const s = WFA.groupSession;
  const box = document.getElementById('wf-group-targets');
  if (!s || !box) return;
  const all = [...s.entries.values()];
  const per = 100;
  const pages = Math.max(1, Math.ceil(all.length / per));
  const p = Math.min(Math.max(1, page | 0), pages);
  const resultKeys = new Set((WFA.results || []).map(wallEntryKey));
  const visibleKeys = new Set((WFA.visible || []).map(wallEntryKey));
  const rows = all.slice((p - 1) * per, p * per).map((f, i) => {
    const key = wallEntryKey(f);
    const tag = visibleKeys.has(key) ? '本页'
      : resultKeys.has(key) ? '其他页' : '筛选外';
    const kind = f.kind === 'library' ? '图库原图' : '壁纸夹文件';
    return `<div><span>${(p - 1) * per + i + 1}. ${esc(f.name)}`
      + `${f.current ? ' · 当前桌面' : ''}</span>`
      + `<small>${kind} · ${tag} · ${fmtSize(f.size)}</small></div>`;
  }).join('');
  box.innerHTML = `<div class="wf-target-list">${rows}</div>
    <div class="hint" style="display:flex;gap:8px;align-items:center;justify-content:center">
      <button type="button" class="btn" onclick="wallGroupTargetsPage(${p - 1})"${p <= 1 ? ' disabled' : ''}>上一页</button>
      <span>第 ${p}/${pages} 页 · 共 ${all.length} 项</span>
      <button type="button" class="btn" onclick="wallGroupTargetsPage(${p + 1})"${p >= pages ? ' disabled' : ''}>下一页</button>
    </div>`;
}

function wallGroupToggleTargets() {
  const box = document.getElementById('wf-group-targets');
  const btn = document.getElementById('wf-group-view');
  if (!box) return;
  const show = box.hidden;
  box.hidden = !show;
  if (btn) btn.textContent = show ? '收起目标名单' : '查看全部目标';
  if (show) wallGroupTargetsPage(1);
}

async function wallGroupSave(session) {
  if (!wallGroupSessionValid(session) || WFA.busy || session.state === 'saving') return;
  if (session.state !== 'ready' || !session.stable) {
    wallError(new Error('目标尚未核对完成，请先重试核对'));
    return;
  }
  const sel = document.getElementById('wf-edit-group');
  if (!sel || sel.value === '__mixed__') {
    wallError(new Error('请选择目标分组'));
    return;
  }
  const gid = sel.value ? Number(sel.value) : null;
  const mask = document.getElementById('lib-modal');
  session.state = 'saving';
  wallGroupSetState(session, '准备完成，正在写入分组…');
  wallGroupSyncSave(session);
  WFA.busy = true;
  if (mask) mask.dataset.wallBusy = '1';
  try {
    const ctl = await window.runWithProgress({
      key: 'wall-group-save', host: '#wf-modal-progress',
      label: '移动壁纸分组', unit: '项',
      scanText: '正在写入分组…',
      request: {
        run: () => wallPost('/api/wallpaper/entries/edit', {
          entry_ids: session.keys, targets: session.stable,
          wall_dir: session.wallDir, group_id: gid }),
        timeout: 180000,
      },
      onDone: () => {},
      onError: () => {},
    });
    const r = ctl && ctl.result;
    if (!r) throw new Error((ctl && ctl.error) || '写入分组失败');
    session.cancelled = true;
    if (WFA.groupSession === session) WFA.groupSession = null;
    ++WFA.workSeq;
    if (mask) delete mask.dataset.wallBusy;
    WFA.busy = false;
    // 写入期间若用户已开别的弹窗, 只收尾本会话, 不关闭别人的弹窗
    if (opModalSame(session.modalSeq)) closeLibModal();
    await wallFilesLoad();
    loadTrashBadge();
    toast(`已移动 ${session.entries.size} 项壁纸到${gid ? '分组' : '未分组'}`, 'ok');
  } catch (e) {
    session.state = 'error';
    session.stable = null;
    if (opModalSame(session.modalSeq)) {
      wallGroupSetState(session, `写入失败：${e.message}；请重试核对后再保存。`, true);
      const retry = document.getElementById('wf-group-retry');
      if (retry) retry.hidden = false;
      wallError(e);
    } else {
      toast('壁纸分组写入失败: ' + (e.message || String(e)), 'err');
    }
  } finally {
    if (mask) delete mask.dataset.wallBusy;
    WFA.busy = false;
    if (WFA.groupSession === session && opModalSame(session.modalSeq)) {
      wallGroupSyncSave(session);
    }
  }
}

function wallGroupBatch(entries, keys) {
  wallGroupDropIfClosed();
  if (WFA.groupSession && !WFA.groupSession.cancelled) {
    const sel = document.getElementById('wf-edit-group');
    (sel || document.getElementById('wf-save'))?.focus();
    return;
  }
  const entriesMap = new Map();
  entries.forEach(f => entriesMap.set(wallEntryKey(f), f));
  const session = {
    id: ++WFA.groupSeq, keys: [...entriesMap.keys()], entries: entriesMap,
    wallDir: WFD?.dir || '', state: 'preparing', stable: null,
    modalSeq: 0, attempt: 0, cancelled: false, error: '',
  };
  WFA.groupSession = session;
  const groupIds = [...new Set([...entriesMap.values()]
    .map(f => f.group_id == null ? '' : String(f.group_id)))];
  const mixed = entriesMap.size > 1 && groupIds.length > 1;
  let selected = mixed ? '__mixed__' : (groupIds[0] || '');
  if (!mixed && selected && !WFA.groups.some(g => String(g.id) === selected)) {
    selected = '';
  }
  wallModal(`移动 ${entriesMap.size} 项壁纸到分组`,
    wallGroupFormHtml(session, mixed, selected));
  session.modalSeq = opModalSeq();
  const sel = document.getElementById('wf-edit-group');
  if (sel) {
    sel.value = selected;
    sel.addEventListener('change', () => wallGroupSyncSave(session));
  }
  wallGroupSyncSave(session);
  const save = document.getElementById('wf-save');
  if (save) save.onclick = () => wallGroupSave(session);
  wallGroupPrepare(session);
}

window.wallGroupCancel = wallGroupCancel;
window.wallGroupRetry = wallGroupRetry;
window.wallGroupToggleTargets = wallGroupToggleTargets;
window.wallGroupTargetsPage = wallGroupTargetsPage;

// 普通批量分组仍可处理跨页/筛选外选择; 这里只把会话目标收窄到当前筛选结果。
function wallGroupOnlyFiltered() {
  const s = WFA.groupSession;
  if (!s || s.cancelled || s.state === 'saving' || WFA.busy) return;
  const resultKeys = new Set((WFA.results || []).map(wallEntryKey));
  const kept = [...s.entries.entries()].filter(([k]) => resultKeys.has(k));
  if (kept.length === s.entries.size) {
    toast('当前目标都在筛选结果内', 'info');
    return;
  }
  if (!kept.length) {
    toast('当前筛选没有可处理的目标', 'info');
    return;
  }
  s.entries = new Map(kept);
  s.keys = kept.map(([k]) => k);
  // 取消在途核对: 旧回包按 attempt 丢弃, 再按新目标重新准备
  s.attempt++;
  s.stable = null;
  s.error = '';
  const onlyBtn = document.getElementById('wf-group-only-filtered');
  if (onlyBtn) onlyBtn.remove();
  const title = document.getElementById('lib-modal-title');
  if (title) title.textContent = `移动 ${s.entries.size} 项壁纸到分组`;
  const summary = document.getElementById('wf-group-summary');
  if (summary) summary.textContent = wallGroupSummaryText([...s.entries.values()]);
  const sel = document.getElementById('wf-edit-group');
  const groupIds = [...new Set([...s.entries.values()]
    .map(f => f.group_id == null ? '' : String(f.group_id)))];
  if (sel && sel.value === '__mixed__' && groupIds.length === 1
      && (!groupIds[0] || WFA.groups.some(g => String(g.id) === groupIds[0]))) {
    sel.value = groupIds[0];
  }
  const box = document.getElementById('wf-group-targets');
  if (box && !box.hidden) wallGroupTargetsPage(1);
  wallGroupPrepare(s);
}
window.wallGroupOnlyFiltered = wallGroupOnlyFiltered;

// 按当前筛选结果分组: 固定本次结果清单, 复用同一分组会话与确认/写入流程。
window.wallGroupFiltered = function () {
  if (WFA.busy) return;
  const entries = (WFA.results || []).slice();
  if (!entries.length) {
    toast('当前筛选没有可分组的壁纸', 'info');
    return;
  }
  wallBatchAction('group', entries.map(wallEntryKey));
};

// 离开壁纸页: 未提交的分组会话立即失效并关窗; 已提交写入保留归属, 由进度任务自行收尾。
document.addEventListener('vixiq:tab-change', e => {
  const s = WFA.groupSession;
  if (!s || s.cancelled) return;
  const name = e && e.detail && e.detail.name;
  if (name === 'wallpapers' || s.state === 'saving') return;
  s.cancelled = true;
  WFA.groupSession = null;
  ++WFA.workSeq;
  if (opModalSame(s.modalSeq)) closeLibModal();
});

async function wallAction(action, explicit) {
  if (WFA.busy) return;
  wallGroupDropIfClosed();
  const requested = explicit && explicit.length ? explicit : wallSelectedKeys();
  if (action === 'group') {
    if (WFA.groupSession && !WFA.groupSession.cancelled) {
      (document.getElementById('wf-edit-group')
        || document.getElementById('wf-save'))?.focus();
      return;
    }
    if (requested.length > WALL_TARGET_LIMIT) {
      toast(`一次最多处理 ${WALL_TARGET_LIMIT} 项，请减少选择`, 'err');
      return;
    }
    const index = wallEntryIndex();
    const groupEntries = [];
    const groupMissing = [];
    for (const key of requested) {
      const f = index.get(String(key));
      if (f) groupEntries.push(f); else groupMissing.push(key);
    }
    if (groupMissing.length) {
      toast(`有 ${groupMissing.length} 项壁纸条目已失效：${groupMissing.slice(0, 5).join('、')}`
        + '。请刷新列表后重试', 'err');
      return;
    }
    if (!groupEntries.length) return;
    wallGroupBatch(groupEntries, requested);
    return;
  }
  if (WFA.groupSession) {
    WFA.groupSession.cancelled = true;
    WFA.groupSession = null;
  }
  const keys = requested;
  const index = wallEntryIndex();
  const entries = [];
  const missing = [];
  for (const key of keys) {
    const f = index.get(String(key));
    if (f) entries.push(f); else missing.push(key);
  }
  if (!entries.length) return;
  if (missing.length) {
    toast(`有 ${missing.length} 项壁纸条目已失效：${missing.slice(0, 5).join('、')}`
      + '。请刷新列表后重试', 'err');
    return;
  }
  if (entries.length > WALL_TARGET_LIMIT) {
    toast(`一次最多处理 ${WALL_TARGET_LIMIT} 项，请减少选择`, 'err');
    return;
  }
  const wallDir = WFD?.dir || '';
  const first = entries[0];
  const files = entries.filter(f => f.kind !== 'library');
  const libs = entries.filter(f => f.kind === 'library');
  // 只读入口先分流: 预览按条目来源, 查看作品对原图用真实来源作品,
  // 都不读取壁纸内容, 也不发写入确认用的 prepare。
  if (action === 'preview') {
    closeLibModal();
    if (first.kind === 'library') wallLibraryPreview(first.entry_id);
    else wallFilesPreview(first.name);
    return;
  }
  if (action === 'work') {
    const aid = first.kind === 'library' ? first.source_artwork_id : first.artwork_id;
    if (!aid) { toast(first.kind === 'library' ? '该原图没有可确认的来源作品' : '该壁纸尚未归属作品', 'info'); return; }
    closeLibModal(); switchTab('library'); $('#lib-search-input').value = aid; loadLibrary(); return;
  }
  // 桌面设置: 实体壁纸走原版本选择器; 图库原图直接走库内页的裁剪/设壁纸流程
  if (action === 'desktop' && libs.length) {
    if (entries.length !== 1) {
      toast('设为桌面壁纸请只选择一张图库原图', 'info');
      return;
    }
    const f = libs[0];
    const aid = String(f.source_artwork_id || f.artwork_id || '');
    const pn = Number(f.source_page_num ?? f.page_num ?? 0);
    if (!aid) { toast('这张图库原图没有可用的作品页记录', 'err'); return; }
    if (!f.thumb) { toast('来源文件不可用，无法设为壁纸', 'err'); return; }
    closeLibModal();
    openWallCrop(aid, pn, wallFullUrl(f.thumb));
    return;
  }
  // Windows 回收仍只适用于实体壁纸文件
  if (action === 'delete' && libs.length) {
    toast('Windows 回收只适用于壁纸夹文件；图库原图请使用「移出壁纸库」', 'info');
    return;
  }
  let stable;
  try {
    stable = await wallPrepareEntries(entries);
  } catch (e) {
    toast(e.message, 'err');
    return;
  }
  const postEdit = payload => wallPost('/api/wallpaper/entries/edit', {
    entry_ids: keys, targets: stable, wall_dir: wallDir, ...payload });
  if (action === 'favorite' || action === 'unfavorite') {
    const stats = wallSelectionStats();
    const outside = keys.filter(key => !stats.visibleKeys.has(key));
    if (outside.length) {
      const ok = await wallConfirmTargets(entries,
        action === 'favorite' ? '确认收藏' : '确认取消收藏',
        action === 'favorite' ? '收藏这些壁纸' : '取消这些收藏');
      if (!ok) return;
    }
    try { await postEdit({ favorite: action === 'favorite' }); closeLibModal(); await wallFilesLoad(); toast(action === 'favorite' ? '已收藏' : '已取消收藏', 'ok'); }
    catch (e) { toast(e.message, 'err'); } return;
  }
  if (action === 'desktop') {
    wallModal('设为桌面壁纸', `<p>选择要使用的一个版本，确认后设置。</p>${wallTargetManifest(files)}
      <div class="wf-setting-grid">${files.map(f => `<label><input type="radio" name="wf-target" value="${esc(f.name)}"><img src="${esc(safeThumb(f.thumb, f))}" alt=""><span>${esc(f.name)}${f.current ? ' · 当前桌面' : ''}</span></label>`).join('')}</div>
      <button id="wf-setting-preview" class="btn">预览所选原图</button>${wallFooter('确认设置')}`);
    $('#wf-setting-preview').onclick = () => { const n = $('input[name="wf-target"]:checked')?.value; if (n) wallFilesPreview(n); };
    $('#wf-save').disabled = true;
    $$('input[name="wf-target"]').forEach(r => r.onchange = () => { $('#wf-save').disabled = false; });
    if (files.length === 1) { $('input[name="wf-target"]').checked = true; $('#wf-save').disabled = false; }
    wallBindSave(async () => {
      const name = $('input[name="wf-target"]:checked')?.value;
      if (!name) throw new Error('请选择一张壁纸');
      const chosen = stable.filter(t => t.name === name);
      if (!chosen.length) throw new Error('所选壁纸已失效，请重新选择');
      // 候选清单只用于选择; 提交只包含最终确认的这一张
      await wallPost('/api/wallpaper/use', {
        name, targets: chosen, wall_dir: wallDir });
      toast('已设为桌面壁纸', 'ok');
      wallKey = ''; wallRefresh();
    }); return;
  }
  if (action === 'owner') {
    wallModal(`更改 ${entries.length} 项壁纸的所属作品`, `<p>只指定作品时，图片保持未指定；选择具体图片会影响同图判重。选「解除作品归属」会清空作品和具体图片。</p><p class="hint">图库原图只更新壁纸归属，不改图库作品、源文件与原图归属。</p>${wallTargetManifest(entries)}
      <input id="wf-owner-query" type="search" placeholder="搜索作品名、ID 或作者" aria-label="搜索所属作品">
      <select id="wf-owner" size="6" aria-label="目标作品"></select>
      <label class="wf-form-row">作品中的图片<select id="wf-owner-page"><option value="">不指定具体图片</option></select></label>${wallFooter()}`);
    const input = $('#wf-owner-query');
    const search = async () => {
      if ($('#wf-owner-query') !== input || WFA.busy) return;
      const seq = ++WFA.workSeq;
      try {
        const r = await api('/api/wallpaper/works?q=' + encodeURIComponent(input.value));
        if (seq !== WFA.workSeq || !$('#wf-owner')) return;
        if (!r.ok) throw new Error(r.msg || '作品搜索失败');
        WFA.works = r.items;
        $('#wf-owner').innerHTML = '<option value="">解除作品归属</option>' + r.items.map(w => `<option value="${esc(w.artwork_id)}">${esc(w.title || w.artwork_id)} · #${esc(w.artwork_id)} · ${esc(w.author_name)} · ${w.wallpaper_count} 张壁纸</option>`).join('');
        $('#wf-owner').selectedIndex = -1;
        $('#wf-owner-page').innerHTML = '<option value="">不指定具体图片</option>';
        $('#wf-save').disabled = true;
      } catch (e) { if (seq === WFA.workSeq) wallError(e); }
    };
    let timer;
    $('#wf-owner-query').oninput = () => { ++WFA.workSeq; clearTimeout(timer); timer = setTimeout(search, 200); };
    $('#wf-owner').onchange = () => {
      $('#wf-save').disabled = false;
      const w = WFA.works.find(x => x.artwork_id === $('#wf-owner').value);
      $('#wf-owner-page').innerHTML = '<option value="">不指定具体图片</option>' + (w?.pages || []).map(p => `<option value="${p}">第 ${p + 1} 张图片</option>`).join('');
    };
    wallBindSave(() => { if ($('#wf-owner').selectedIndex < 0) throw new Error('请选择目标作品或解除归属'); return postEdit({ artwork_id: $('#wf-owner').value, page_num: $('#wf-owner-page').value === '' ? null : Number($('#wf-owner-page').value) }); });
    search(); return;
  }
  if (action === 'labels') {
    if (entries.length === 1) wallLabelsEditor(first, stable);
    else wallLabelsBatch(entries, stable);
    return;
  }
  if (action === 'rename') {
    const isLib = first.kind === 'library';
    wallModal(isLib ? '重命名壁纸条目' : '重命名壁纸文件', `<p>${isLib
      ? '只修改壁纸记录里的名称，源文件与图库作品不变。'
      : '保留原扩展名，同名文件不会覆盖。'}</p>${wallTargetManifest(entries)}<input id="wf-new-name" type="text" value="${esc(first.name)}">${wallFooter()}`);
    wallBindSave(async () => {
      const result = await wallPost('/api/wallpaper/entries/rename', {
        entry_ids: keys, targets: stable, wall_dir: wallDir,
        new_name: $('#wf-new-name').value });
      if (!isLib && WF_SEL.delete(first.name)) WF_SEL.add(result.name);
      return result;
    }); return;
  }
  if (action === 'trash' || action === 'delete') {
    const disk = action === 'delete';
    if (!disk) {
      // 统一移出: 实体进应用回收站, 原图引用只移除壁纸记录
      const fileCount = files.length;
      const libCount = libs.length;
      wallModal(`移出壁纸库（${entries.length} 项）`,
        `<p>本次 ${entries.length} 项：</p>
        <p>· 将移入应用回收站的文件 ${fileCount} 个${fileCount ? '（可在壁纸回收站恢复文件与归属信息）' : ''}。</p>
        <p>· 只移除壁纸记录的图库原图引用 ${libCount} 项${libCount ? '（图库源文件、作品数据和原图归属不变，可在壁纸回收站恢复记录）' : ''}。</p>
        ${files.some(f => f.current) ? '<p class="err-text">包含当前桌面壁纸：请先切换到另一张，再执行移除。</p>' : ''}
        ${wallTargetManifest(entries)}
        <p class="hint">取消不会改变任何文件或记录。</p>
        ${wallFooter('确认移出壁纸库')}`);
      wallBindSave(async () => {
        const ctl = await window.runWithProgress({
          key: 'wall-entries-remove', host: '#wf-modal-progress',
          label: '移出壁纸库', unit: '项',
          scanText: '正在移出壁纸库…',
          request: {
            run: () => wallPost('/api/wallpaper/entries/remove', {
              entry_ids: keys, targets: stable, wall_dir: wallDir }),
            timeout: 180000,
          },
          onDone: (r) => {
            toast(`已移出壁纸库：文件 ${r.moved ?? 0} 个，引用 ${r.removed ?? 0} 项`, 'ok');
          },
          onError: () => {},
        });
        const r = ctl && ctl.result;
        if (!r) throw new Error((ctl && ctl.error) || '操作失败');
        (r.targets || []).forEach(name => wallUnselectEntry('file:' + name));
        (r.library || []).forEach(eid => wallUnselectEntry(eid));
        if (r.failed?.length) {
          await wallFilesLoad();
          throw new Error(r.failed.join('；'));
        }
        return r;
      });
      return;
    }
    // Windows 回收只处理实体文件; 原图引用不参与
    wallModal(`送入 Windows 回收站（${files.length} 张）`,
      `<p>这些文件会送入 Windows 电脑回收站，可从系统回收站还原；应用内壁纸记录会同步移除。</p>
      ${files.some(f => f.current) ? '<p class="err-text">包含当前桌面壁纸：请先切换到另一张，再执行移除。</p>' : ''}
      ${wallTargetManifest(files)}
      <p class="hint">图库原图不参与；只处理上方列出的壁纸夹文件。</p>
      ${wallFooter('确认送入 Windows 回收站')}`);
    wallBindSave(async () => {
      const ctl = await window.runWithProgress({
        key: 'wall-files-delete', host: '#wf-modal-progress',
        label: '送入 Windows 回收站', unit: '张',
        scanText: '正在送入 Windows 回收站…',
        request: {
          run: () => wallPost('/api/wallpaper/files/recycle',
                              { names: files.map(f => f.name), targets: stable, wall_dir: wallDir }),
          timeout: 180000,
        },
        onDone: (r) => {
          const msg = `已送入 Windows 回收站 ${r.recycled ?? 0} 张`;
          const indexWarning = String(r?.index_warning ?? '').trim();
          toast(indexWarning ? `${msg}；${indexWarning}` : msg, indexWarning ? 'err' : 'ok');
        },
        onError: () => {},
      });
      const r = ctl && ctl.result;
      if (!r) throw new Error((ctl && ctl.error) || '操作失败');
      if (r.failed?.length || r.refused?.length) {
        await wallFilesLoad();
        throw new Error([...(r.failed || []), ...(r.refused || [])].join('；'));
      }
      return r;
    });
    return;
  }
}

function wallLabelTokens(raw) {
  return String(raw || '').split(/[,，、;；\n\r\t]+/)
    .map(x => x.trim()).filter(Boolean);
}

function wallLabelsEditor(f, stable) {
  const key = wallEntryKey(f);
  let labels = [...new Set((f.labels || []).map(x => String(x).trim()).filter(Boolean))];
  wallModal('壁纸标签', `<p class="hint">逐个移除，或输入后按 Enter 添加；粘贴多项会拆分并去重。</p>
    <div id="wf-label-chips" class="wf-label-chips"></div>
    <input id="wf-label-input" type="text" maxlength="200" placeholder="输入壁纸标签，按 Enter 添加">
    <div id="wf-label-hint" class="hint"></div>
    ${wallFooter('保存壁纸标签')}`);
  const chips = document.getElementById('wf-label-chips');
  const input = document.getElementById('wf-label-input');
  const hint = document.getElementById('wf-label-hint');
  const paint = () => {
    chips.innerHTML = labels.length
      ? labels.map((t, i) => `<span class="wf-label-chip">${esc(t)}<button type="button" data-label-remove="${i}" aria-label="移除壁纸标签 ${esc(t)}">×</button></span>`).join('')
      : '<span class="muted">暂无壁纸标签</span>';
    hint.textContent = labels.length ? `共 ${labels.length} 个，最多 20 个` : '';
  };
  const addRaw = (raw, showError) => {
    const parts = wallLabelTokens(raw);
    if (!parts.length) return true;
    const bad = parts.filter(t => t.length > 40);
    if (bad.length) {
      const msg = '单个壁纸标签最多 40 字，请修改后再保存';
      if (showError) wallError(new Error(msg)); else toast(msg, 'err');
      return false;
    }
    const merged = [...labels];
    parts.forEach(t => { if (!merged.includes(t)) merged.push(t); });
    if (merged.length > 20) {
      const msg = '每张壁纸最多 20 个壁纸标签，请先移除或修改';
      if (showError) wallError(new Error(msg)); else toast(msg, 'err');
      return false;
    }
    labels = merged;
    paint();
    input.value = '';
    return true;
  };
  chips.addEventListener('click', e => {
    const b = e.target.closest('[data-label-remove]');
    if (!b) return;
    labels.splice(Number(b.dataset.labelRemove), 1);
    paint();
    input.focus();
  });
  input.addEventListener('keydown', e => {
    // 输入法选词中的 Enter 留给输入法, 组合结束后再按 Enter 才添加
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    addRaw(input.value, false);
  });
  input.addEventListener('paste', e => {
    const text = (e.clipboardData || window.clipboardData)?.getData('text');
    if (text == null) return;
    e.preventDefault();
    if (!addRaw(text, false)) input.value = text;
  });
  paint();
  input.focus();
  wallBindSave(() => {
    // 直接点保存时, 把输入框里尚未按 Enter 的合法文字一并保存
    if (!addRaw(input.value, true)) return false;
    return wallPost('/api/wallpaper/entries/labels', {
      entry_ids: [key], targets: stable, wall_dir: WFD?.dir || '',
      mode: 'replace', labels });
  });
}

function wallLabelsBatch(entries, stable) {
  wallModal(`壁纸标签（${entries.length} 项）`, `<p class="hint">只添加或移除指定词，每张壁纸的其他标签保留。</p>
    ${wallTargetManifest(entries)}
    <div class="wf-label-mode" role="radiogroup" aria-label="壁纸标签操作">
      <label><input type="radio" name="wf-label-mode" value="add" checked> 添加标签</label>
      <label><input type="radio" name="wf-label-mode" value="remove"> 移除标签</label>
    </div>
    <input id="wf-label-batch-input" type="text" maxlength="400" placeholder="多个标签用逗号分隔，例如：待整理，已检查">
    <p class="hint">不会清空每张壁纸已有的其他标签。</p>
    ${wallFooter('应用壁纸标签')}`);
  wallBindSave(() => {
    const mode = document.querySelector('input[name="wf-label-mode"]:checked')?.value || 'add';
    const labels = wallLabelTokens(document.getElementById('wf-label-batch-input').value);
    if (!labels.length) {
      throw new Error(mode === 'add' ? '请输入要添加的壁纸标签' : '请输入要移除的壁纸标签');
    }
    return wallPost('/api/wallpaper/entries/labels', {
      entry_ids: entries.map(wallEntryKey), targets: stable,
      wall_dir: WFD?.dir || '', mode, labels });
  });
}

async function wallGroupsManage() {
  if (WFA.busy) return;
  wallModal('管理自定义分组', `<p>分组独立于所属作品；删除分组只解除分组关系。</p><div class="wf-group-editor">${WFA.groups.map(g =>
    `<div><input data-group-name="${g.id}" value="${esc(g.name)}" aria-label="分组名"><button class="btn" data-group-save="${g.id}">改名</button><button class="btn danger" data-group-delete="${g.id}">删除</button></div>`).join('')}</div>
    <div class="wf-group-create"><input id="wf-new-group" placeholder="新分组名称"><button class="btn accent" id="wf-create-group">新建分组</button></div>`);
  const save = async (url, data) => {
    if (WFA.busy) return;
    WFA.busy = true;
    try { await wallPost(url, data); await wallFilesLoad(); WFA.busy = false; wallGroupsManage(); } catch (e) { wallError(e); } finally { WFA.busy = false; }
  };
  $('#wf-create-group').onclick = () => save('/api/wallpaper/groups/save', { name: $('#wf-new-group').value });
  $('#wf-modal-content').addEventListener('click', e => {
    const s = e.target.closest('[data-group-save]'), d = e.target.closest('[data-group-delete]');
    if (s) save('/api/wallpaper/groups/save', { id: Number(s.dataset.groupSave), name: $(`input[data-group-name="${s.dataset.groupSave}"]`).value });
    if (d && confirm('删除该分组？组内壁纸改为未分组。')) save('/api/wallpaper/groups/delete', { id: Number(d.dataset.groupDelete) });
  });
}

let wallTrashItems = [];
let wallTrashLibItems = [];

function wallTrashLibHtml(f) {
  const status = f.source_status === 'missing' ? '来源缺失'
    : f.source_status === 'outside' ? '来源不在图库根内' : '';
  const detail = ['图库原图', String(f.removed_at || '').slice(0, 16), status]
    .filter(Boolean).join(' · ');
  const kept = [
    f.favorite ? '已收藏' : '未收藏',
    f.group_name || '未分组',
    (f.labels || []).length ? '壁纸标签：' + f.labels.join('、') : '',
  ].filter(Boolean).join(' · ');
  return `<article class="wf-trash-lib" data-lib-entry="${esc(f.entry_id)}">
    ${f.thumb ? `<img src="${esc(safeThumb(f.thumb, f))}" alt="">`
      : `<span class="wf-trash-noimg">${esc(status || '来源不可用')}</span>`}
    <div><strong>${esc(f.name)}</strong><p>${esc(detail)}</p><p class="muted">${esc(kept)}</p></div>
    <button class="btn" data-lib-restore="${esc(f.entry_id)}">恢复</button>
    <button class="btn danger" data-lib-purge="${esc(f.entry_id)}">移除记录</button>
  </article>`;
}

async function wallTrashLoad() {
  const cont = $('#trash-result');
  try {
    const r = await api('/api/wallpaper/trash');
    if (trashKind !== 'wallpaper') return;   // 期间已切到别的回收站视图, 丢弃迟到回包
    if (!r?.ok) throw new Error(r?.msg || '读取失败');
    wallTrashItems = r.items || [];
    wallTrashLibItems = r.library_items || [];
    const total = wallTrashItems.length + wallTrashLibItems.length;
    $('#trash-total').textContent = total
      ? `共 ${total} 项` + (wallTrashLibItems.length
        ? `（文件 ${wallTrashItems.length} · 原图引用 ${wallTrashLibItems.length}）` : '')
      : '';
    $('#trash-restore-all').disabled = $('#trash-purge-all').disabled = !total;
    const fileHtml = wallTrashItems.length
      ? '<div class="wf-trash-list">' + wallTrashItems.map(f => `<article><img src="${esc(safeThumb(f.thumb, f))}" alt=""><div><strong>${esc(f.name)}</strong><p>${fmtSize(f.size)} · ${esc(f.trashed_at)}</p></div><button class="btn" data-wall-restore="${f.id}">恢复</button><button class="btn danger" data-wall-purge="${f.id}">从磁盘删除</button></article>`).join('') + '</div>'
      : '';
    const libHtml = wallTrashLibItems.length
      ? '<div class="wf-trash-section-title">已移除的原图引用</div><div class="wf-trash-list">'
        + wallTrashLibItems.map(wallTrashLibHtml).join('') + '</div>'
      : '';
    cont.innerHTML = total ? fileHtml + libHtml : '<div class="hint">壁纸回收站是空的</div>';
    if (!cont._wallBound) {
      cont._wallBound = true;
      cont.addEventListener('click', e => {
        const fileBtn = e.target.closest('[data-wall-restore],[data-wall-purge]');
        if (fileBtn) {
          wallTrashAct(fileBtn.dataset.wallRestore ? 'restore' : 'purge',
            [fileBtn.dataset.wallRestore || fileBtn.dataset.wallPurge]);
          return;
        }
        const libBtn = e.target.closest('[data-lib-restore],[data-lib-purge]');
        if (libBtn) {
          wallTrashLibAct(libBtn.dataset.libRestore ? 'restore' : 'purge',
            [libBtn.dataset.libRestore || libBtn.dataset.libPurge]);
        }
      });
    }
    loadTrashBadge();
  } catch (e) {
    if (trashKind !== 'wallpaper') return;
    cont.innerHTML = `<div class="hint err-text">${esc(e.message)}</div>`;
  }
}
async function wallTrashAct(action, ids, skipConfirm) {
  if (WFA.busy) return;
  if (!skipConfirm && !confirm(action === 'restore'
    ? `恢复所选 ${ids.length} 张壁纸？同名冲突会跳过。`
    : `将所选 ${ids.length} 张壁纸送入 Windows 回收站？应用内记录会移除。`)) return;
  WFA.busy = true;
  try {
    await window.runWithProgress({
      key: 'wall-trash-act', host: '#op-progress-host',
      label: action === 'restore' ? '恢复壁纸' : '回收壁纸', unit: '张',
      scanText: action === 'restore' ? '正在恢复壁纸…' : '正在送入 Windows 回收站…',
      request: {
        run: () => wallPost('/api/wallpaper/trash/' + action, { ids }),
        timeout: 180000,
      },
      onDone: async (r) => {
        await wallTrashLoad(); await wallFilesLoad();
        if (r.failed?.length) {
          openLibModal('部分壁纸未处理',
            `<p>完成 ${r.done} 张，以下项目保留：</p><p>${r.failed.map(esc).join('<br>')}</p>`);
        } else {
          toast(`已${action === 'restore' ? '恢复' : '回收'} ${r.done} 张`, 'ok');
        }
      },
      onError: (e) => toast(e.message, 'err'),
    });
  } finally { WFA.busy = false; }
}
async function wallTrashLibAct(action, ids, skipConfirm) {
  if (WFA.busy) return;
  if (!skipConfirm && !confirm(action === 'restore'
    ? `恢复所选 ${ids.length} 项原图引用？收藏、分组、标签和归属会保留。`
    : `移除所选 ${ids.length} 项原图引用的壁纸记录？图库源文件不会删除。`)) return;
  WFA.busy = true;
  try {
    await window.runWithProgress({
      key: 'wall-trash-lib-act', host: '#op-progress-host',
      label: action === 'restore' ? '恢复原图引用' : '移除引用记录', unit: '项',
      scanText: action === 'restore' ? '正在恢复原图引用…' : '正在移除引用记录…',
      request: {
        run: () => wallPost('/api/wallpaper/trash/library/' + action,
                            { entry_ids: ids }),
        timeout: 180000,
      },
      onDone: async (r) => {
        await wallTrashLoad(); await wallFilesLoad();
        if (r.failed?.length) {
          openLibModal('部分原图引用未处理',
            `<p>完成 ${r.done} 项，以下项目保留：</p><p>${r.failed.map(esc).join('<br>')}</p>`);
        } else {
          toast(`已${action === 'restore' ? '恢复' : '移除'} ${r.done} 项原图引用`, 'ok');
        }
      },
      onError: (e) => toast(e.message, 'err'),
    });
  } finally { WFA.busy = false; }
}
let _wallTrashAllBusy = false;
async function wallTrashAll(action) {
  if (_wallTrashAllBusy) return;
  const files = wallTrashItems.length, libs = wallTrashLibItems.length;
  if (!files && !libs) return;
  if (!confirm(action === 'restore'
    ? `恢复全部 ${files} 个文件和 ${libs} 项原图引用？`
    : `将全部 ${files} 个文件送入 Windows 回收站，并移除 ${libs} 项原图引用的壁纸记录？图库源文件不会删除。`)) return;
  _wallTrashAllBusy = true;
  try {
    if (files) await wallTrashAct(action, wallTrashItems.map(x => x.id), true);
    if (libs) await wallTrashLibAct(action, wallTrashLibItems.map(x => x.entry_id), true);
  } finally { _wallTrashAllBusy = false; }
}
