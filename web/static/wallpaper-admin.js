// 壁纸文件管理：作品归属与自定义分组独立，所有图片遵循安全模式。
const WFA = {
  groups: [], page: 1, per: 80, results: [], visible: [], loading: 0,
  works: [], workSeq: 0, busy: false, sort: 'name', order: 'asc', compact: false,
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

// 过滤: 范围 + 归属 + 作品 + 分组 + 仅收藏 + 仅同图版本 + 来源 + 关键词。
// 图库原图没有自定义分组/收藏, 专用条件只作用于壁纸夹文件。
function wallFilterEntries(d, opt) {
  opt = opt || {};
  const scope = opt.scope === 'library' ? 'library' : 'wall';
  const legacy = opt.filter;
  const ownership = opt.ownership || (legacy === 'owned' || legacy === 'orphan' ? legacy : 'all');
  const source = opt.source === 'wall' || opt.source === 'library' ? opt.source : 'all';
  // 归属、收藏、同图、自定义分组只对「壁纸夹文件」有意义; 混排/图库原图时暂停,
  // 但条件本身保留, 回到壁纸夹来源后恢复。作品与关键词仍是通用条件。
  const wallOnly = scope !== 'library' || source === 'wall';
  const favoriteOnly = wallOnly && !!(opt.favoriteOnly || legacy === 'favorite');
  const dupeOnly = wallOnly && !!(opt.dupeOnly || legacy === 'dupe');
  const work = String(opt.work || '');
  const group = wallOnly ? String(opt.group || '') : '';
  const own = wallOnly ? ownership : 'all';
  const q = String(opt.q || '').trim().toLocaleLowerCase();
  const duplicateNames = opt.duplicateNames || new Set();
  const matchQ = f => !q || [f.name, f.title, f.artwork_id, f.author_name,
    f.group_name, f.rel, f.match_label, ...(f.labels || [])]
    .join(' ').toLocaleLowerCase().includes(q);
  const matchOwn = f => (own === 'owned' ? !!f.artwork_id
                        : own === 'orphan' ? !f.artwork_id : true);
  let list = (d.items || []).filter(f => {
    if (scope === 'library' && source === 'library') return false;
    if (!matchOwn(f)) return false;
    if (favoriteOnly && !f.favorite) return false;
    if (dupeOnly && !duplicateNames.has(f.name)) return false;
    if (work && f.artwork_id !== work) return false;
    if (group === 'none' && f.group_id != null) return false;
    if (group && group !== 'none' && String(f.group_id) !== group) return false;
    return matchQ(f);
  });
  if (scope === 'library' && source !== 'wall') {
    const lib = (d.library_items || []).filter(f => {
      if (!matchOwn(f)) return false;
      // 原图没有收藏/同图版本/自定义分组, 专用条件生效时不混排
      if (favoriteOnly || dupeOnly || group) return false;
      if (work && f.artwork_id !== work) return false;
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
  const own = wallOnly ? ownership : 'all';
  const fav = wallOnly && !!(opt.favoriteOnly || legacy === 'favorite');
  const dup = wallOnly && !!(opt.dupeOnly || legacy === 'dupe');
  return (own !== 'all' ? 1 : 0) + (opt.work ? 1 : 0)
    + (wallOnly && opt.group ? 1 : 0)
    + (fav ? 1 : 0) + (dup ? 1 : 0)
    + (opt.source && opt.source !== 'all' ? 1 : 0);
}

async function wallPost(url, data) {
  const r = await api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  if (!r || (r.ok !== true && r.status !== 'ok')) throw new Error(r?.msg || r?.error || '操作失败');
  return r;
}

// ---- 下拉菜单: 点外部/Esc 关闭, 焦点回入口 ----
function wfCloseMenus(exceptId) {
  let closedTrigger = null;
  WF_MENUS.forEach(id => {
    if (id === exceptId) return;
    const menu = document.getElementById(id);
    if (!menu || menu.hidden) return;
    menu.hidden = true;
    // 同一菜单可能有多个入口(如收起态的「已选 N」), 全部复位 aria-expanded
    document.querySelectorAll(`[data-wf-menu="${id}"]`).forEach(b => {
      b.setAttribute('aria-expanded', 'false');
      if (!closedTrigger) closedTrigger = b;
    });
  });
  if (!exceptId) _wfMenuTrigger = null;
  return closedTrigger;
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
  const open = menu.hidden;
  wfCloseMenus(menuId);
  menu.hidden = !open;
  btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  _wfMenuTrigger = open ? btn : null;
  if (open && menuId === 'wf-tools-menu') wallPaintMoreToggle();
  if (open && menuId === 'wf-batch-menu') {
    wallBatchResetView();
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

function wallPaintMoreToggle() {
  const btn = document.getElementById('wf-more-toggle');
  if (!btn) return;
  const main = document.querySelector('main');
  btn.textContent = main && main.classList.contains('management-compact') ? '展开工具栏' : '收起工具栏';
}

window.wallMoreToggle = function () {
  wfCloseMenus();
  const btn = document.querySelector('#tab-wallpapers .management-primary .management-toggle');
  if (btn) btn.click();
};

window.wallOpenBatchMenu = function () {
  if (!WF_SEL.size) { toast('请先选择壁纸', 'info'); return; }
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
  const collapseBtn = bar.querySelector('.wf-collapse-btn');
  const filterWrap = bar.querySelector('.wf-filter-wrap');
  const filterMenu = document.getElementById('wf-filters');
  const ownership = document.getElementById('wf-ownership');
  const work = document.getElementById('wf-work-filter');
  const group = document.getElementById('wf-group-filter');
  const source = document.getElementById('wf-source-filter');
  const ownershipField = document.getElementById('wf-ownership-field')
    || ownership?.closest('.wf-field');
  const workField = document.getElementById('wf-work-field') || work?.closest('.wf-field');
  const groupField = document.getElementById('wf-group-field') || group?.closest('.wf-field');
  const sourceField = document.getElementById('wf-source-field') || source?.closest('.wf-field');
  const favorite = document.getElementById('wf-favorite-only');
  const dupe = document.getElementById('wf-dupe-only');
  const clearBtn = document.getElementById('wf-clear-filters');
  const spacer = bar.querySelector('.wf-filter-spacer');
  const selectionWrap = document.getElementById('wf-selection-wrap');
  if (!primary || !searchBox || !toolsWrap || !filtersRow || !scopeGroup || !scopeSelect
      || !sortWrap || !selectAll || !collapseBtn || !filterWrap || !filterMenu
      || !ownership || !work || !group || !source || !ownershipField || !workField
      || !groupField || !sourceField || !favorite || !dupe || !clearBtn
      || !spacer || !selectionWrap) return;
  // ownership 包装节点没有专用 id 时补一个, 便于移动
  if (!ownershipField.id) ownershipField.id = 'wf-ownership-field';

  // 多字段筛选以表单分组提供语义; display:contents 不影响两行布局。
  const filterGroup = document.createElement('span');
  filterGroup.className = 'wf-filter-group';
  filterGroup.setAttribute('role', 'group');
  filterGroup.setAttribute('aria-label', '筛选条件');
  filterGroup.append(ownershipField, workField, groupField, sourceField,
    favorite, dupe, clearBtn);

  // 已选菜单移出会随收起态隐藏的 .management-main, 让分页行的「已选 N」
  // 在收起时也能打开同一面板; 菜单本身是 fixed 定位, DOM 位置不影响显示。
  const batchMenu = document.getElementById('wf-batch-menu');
  const tabRoot = document.getElementById('tab-wallpapers');
  if (batchMenu && tabRoot && !tabRoot.contains(batchMenu)) tabRoot.appendChild(batchMenu);

  const mq = window.matchMedia('(max-width: 980px)');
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
      filtersRow.insertBefore(selectAll, spacer);
      filterMenu.append(filterGroup);
      scopeGroup.hidden = true;
      scopeSelect.hidden = false;
    } else {
      primary.insertBefore(selectAll, toolsWrap);
      primary.insertBefore(sortWrap, selectAll);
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
    new MutationObserver(() => wallSyncSelectionUI()).observe(
      main, { attributes: true, attributeFilter: ['class'] });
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
    const field = document.getElementById('wf-group-field') || group.closest('.wf-field');
    if (field) field.hidden = WF_SCOPE === 'library' && WF_SOURCE === 'library';
  }
}

function wallSaveScopeState() {
  const s = WF_SCOPE_STATE[WF_SCOPE];
  s.sel = new Set(WF_SEL);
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
  WF_FAV_ONLY = !!s.favorite;
  WF_DUPE_ONLY = !!s.dupe;
  WF_SOURCE = s.source === 'wall' || s.source === 'library' ? s.source : 'all';
  // 关键词、排序、归属和作品条件跨范围保留; 分组/收藏/同图是壁纸夹专用条件, 按范围暂停恢复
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

function wallWallOnlyActive() {
  const source = WF_SCOPE === 'library'
    ? (document.getElementById('wf-source-filter')?.value || 'all') : 'all';
  return WF_SCOPE !== 'library' || source === 'wall';
}

function wallSetFilter(filter) {
  if (!WF_FILTER_LABELS[filter]) return;
  if ((filter === 'favorite' || filter === 'dupe') && !wallWallOnlyActive()) {
    toast('仅收藏/仅同图只适用于壁纸夹文件，请先切到该来源', 'info');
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
  if (!wallWallOnlyActive()) {
    toast('仅收藏只适用于壁纸夹文件，请先切到该来源', 'info');
    return;
  }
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
  ['wf-work-filter', 'wf-group-filter'].forEach(id => {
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
  const work = workEl?.value || '';
  const group = groupEl?.value || '';
  const source = WF_SCOPE === 'library' ? (sourceEl?.value || 'all') : 'all';
  // 壁纸夹专用条件: 图库原图/混排时暂停, 但不丢状态; 回到壁纸夹来源恢复
  const wallOnly = WF_SCOPE !== 'library' || source === 'wall';
  const paused = !wallOnly
    && (WF_FILTER !== 'all' || WF_FAV_ONLY || WF_DUPE_ONLY || !!group);
  const n = wallFilterCount({ scope: WF_SCOPE,
    ownership: wallOnly ? WF_FILTER : 'all', work,
    group: wallOnly ? group : '',
    favoriteOnly: wallOnly ? WF_FAV_ONLY : false,
    dupeOnly: wallOnly ? WF_DUPE_ONLY : false,
    source });
  const ownership = document.getElementById('wf-ownership');
  if (ownership) {
    ownership.value = WF_FILTER;
    ownership.disabled = !wallOnly;
    ownership.classList.toggle('is-paused', !wallOnly && WF_FILTER !== 'all');
  }
  const fav = document.getElementById('wf-favorite-only');
  if (fav) {
    fav.classList.toggle('is-on', WF_FAV_ONLY);
    fav.classList.toggle('is-paused', !wallOnly && WF_FAV_ONLY);
    fav.setAttribute('aria-pressed', WF_FAV_ONLY ? 'true' : 'false');
    fav.disabled = !wallOnly;
    fav.title = !wallOnly
      ? '仅收藏只适用于壁纸夹文件；当前条件已暂停，切回该来源后恢复'
      : '只看已收藏的壁纸文件';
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
    groupEl.disabled = !wallOnly;
    groupEl.classList.toggle('is-paused', !wallOnly && !!group);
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
  ['wf-work-filter', 'wf-group-filter', 'wf-source-filter', 'wf-ownership'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    const label = el.selectedOptions?.[0]?.textContent || el.options?.[0]?.textContent || '';
    if (id === 'wf-group-filter') el.title = `${label}（仅作用于壁纸夹文件）`;
    else if (id === 'wf-ownership') {
      el.title = !wallOnly && WF_FILTER !== 'all'
        ? '归属筛选只适用于壁纸夹文件；当前条件已暂停，切回该来源后恢复'
        : `${label}（仅作用于壁纸夹文件）`;
    } else el.title = label;
  });
  const conflict = wallOnly && WF_FILTER === 'orphan' && !!work;
  const hint = document.getElementById('wf-filter-hint');
  if (hint) {
    hint.hidden = !(conflict || paused);
    if (conflict) {
      hint.innerHTML = '「未归属」与作品条件互斥，当前不会命中结果。'
        + '<button type="button" onclick="wallClearWorkFilter()">解除作品条件</button>';
    } else if (paused) {
      hint.innerHTML = '当前来源不是「壁纸夹文件」，归属、收藏、同图和分组条件已暂停；'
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

function wallFilesEnter() {
  const root = $('#tab-wallpapers');
  if (!root._adminBound) {
    root._adminBound = true;
    initWallpaperToolbarLayout();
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
      if (e.target.closest('#wf-select-all')) { wallSelectAllToggle(); return; }
      const unsel = e.target.closest('[data-wf-unselect]');
      if (unsel) {
        WF_SEL.delete(unsel.dataset.wfUnselect);
        wallFilesPaint();
        return;
      }
      if (e.target.closest('#wf-favorite-only')) { wallToggleFavorite(); return; }
      if (e.target.closest('#wf-dupe-only')) { wallToggleDupe(); return; }
      const more = e.target.closest('[data-wall-more]');
      if (more) wallDetails(more.dataset.wallMore);
      const libMore = e.target.closest('[data-lib-more]');
      if (libMore) wallLibraryDetails(libMore.dataset.libMore);
      const groupOpen = e.target.closest('[data-wf-group]');
      if (groupOpen) wallGroupView(groupOpen.dataset.wfGroup);
      const batchDetail = e.target.closest('#wf-batch-detail');
      if (batchDetail) {
        if (WF_SEL.size === 1) {
          const name = [...WF_SEL][0];
          wfCloseMenus();
          wallDetails(name);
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
        if (batch && !batch.hidden && batchView && batchView.dataset.wfView !== 'main') {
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
      if (['wf-work-filter', 'wf-group-filter', 'wf-source-filter', 'wf-ownership']
          .includes(e.target.id)) {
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
    if (lastScan) wallPaintScanSummary(lastScan);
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
  try {
    const [d, groups] = await Promise.all([
      api('/api/wallpaper/files'),
      api('/api/wallpaper/groups'),
    ]);
    if (seq !== WFA.loading) return;
    if (!d?.ok || !groups?.ok) throw new Error(d?.error || groups?.msg || '读取失败');
    WFD = d; WFA.groups = groups.items || [];
    const alive = new Set([...(d.items || []), ...(d.library_items || [])].map(x => x.name));
    [...WF_SEL].forEach(n => { if (!alive.has(n)) WF_SEL.delete(n); });
    const works = new Map();
    const addWork = x => {
      if (!x.artwork_id) return;
      const w = works.get(x.artwork_id) || { title: x.title, n: 0 };
      w.n++;
      works.set(x.artwork_id, w);
    };
    d.items.forEach(addWork);
    (d.library_items || []).forEach(addWork);
    const prevWork = $('#wf-work-filter').value;
    const prevGroup = $('#wf-group-filter').value;
    wallOptions($('#wf-work-filter'), '<option value="">全部</option>' + [...works].map(([id, w]) =>
      `<option value="${esc(id)}">${esc(w.title || id)} · #${esc(id)} · ${esc(w.author_name || '未知作者')} · ${w.n} 张</option>`).join(''));
    wallOptions($('#wf-group-filter'), '<option value="">全部</option><option value="none">未分组（仅壁纸夹）</option>' + WFA.groups.map(g =>
      `<option value="${g.id}">${esc(g.name)} · ${d.items.filter(x => x.group_id === g.id).length} 张</option>`).join(''));
    if (prevWork && $('#wf-work-filter').value !== prevWork) {
      toast('作品筛选已失效，已恢复全部作品', 'info');
    }
    if (prevGroup && $('#wf-group-filter').value !== prevGroup) {
      toast('分组筛选已失效，已恢复全部分组', 'info');
    }
    wallFilesPaint();
  } catch (e) { if (seq === WFA.loading) $('#wf-result').innerHTML = `<div class="hint err-text">${esc(e.message)}</div>`; }
}

function wallFilesCard(f) {
  const owner = f.artwork_id ? `${f.title || f.artwork_id}${f.page_num == null ? ' · 已关联作品 · 未指定具体图片' : ' · 第 ' + (f.page_num + 1) + ' 张'}` : '未归属';
  return `<article class="wf-card${f.current ? ' is-current' : ''}${WF_SEL.has(f.name) ? ' is-selected' : ''}">
    <label class="wf-pick"><input type="checkbox" data-name="${esc(f.name)}" aria-label="选择 ${esc(f.name)}"${WF_SEL.has(f.name) ? ' checked' : ''}></label>
    <button class="wf-more" data-wall-more="${esc(f.name)}" aria-label="更多操作 ${esc(f.name)}">⋯</button>
    <button class="wf-thumb" data-preview="${esc(f.name)}" aria-label="预览 ${esc(f.name)}">
      <img src="${esc(safeThumb(f.thumb, f))}" alt="" loading="lazy" onerror="this.style.opacity=.15">
      ${f.current ? '<span class="wf-cur">当前桌面</span>' : ''}</button>
    <div class="wf-meta"><div class="wf-name">${f.favorite ? '★ ' : ''}${esc(f.name)}</div>
      <div class="wf-line">${esc(owner)}</div>
      <div class="wf-line">${esc(f.author_name || '')} ${f.width}×${f.height} · ${fmtSize(f.size)} · ${esc(f.format)}</div>
      <div class="wf-badges"><span class="wf-tag ${f.artwork_id ? '' : 'orphan'}">${esc(f.group_name || '未分组')}</span>${(f.labels || []).map(t => `<span class="wf-tag">${esc(t)}</span>`).join('')}</div>
    </div></article>`;
}

function wallLibraryCard(f) {
  const owner = f.artwork_id ? `${f.title || f.artwork_id}${f.page_num == null ? ' · 已关联作品 · 未指定具体图片' : ' · 第 ' + (f.page_num + 1) + ' 张'}` : '未归属';
  return `<article class="wf-card wf-lib-card${f.current ? ' is-current' : ''}">
    <span class="wf-lib-badge">图库原图</span>
    <button class="wf-more" data-lib-more="${esc(f.rel)}" aria-label="原图详情 ${esc(f.name)}">⋯</button>
    <button class="wf-thumb" data-preview-lib="${esc(f.rel)}" aria-label="预览 ${esc(f.name)}">
      <img src="${esc(safeThumb(f.thumb, f))}" alt="" loading="lazy" onerror="this.style.opacity=.15">
      ${f.current ? '<span class="wf-cur">当前桌面</span>' : ''}</button>
    <div class="wf-meta"><div class="wf-name">${esc(f.name)}</div>
      <div class="wf-line">${esc(owner)}</div>
      <div class="wf-line">${esc(f.author_name || '')} ${fmtSize(f.size)} · ${esc(f.format || '')}</div>
      <div class="wf-badges">${f.used_at
        ? `<span class="wf-tag">${esc(String(f.used_at).slice(0, 10))}</span>` : ''}</div>
    </div></article>`;
}

function wallLibraryPreview(rel) {
  const f = (WFD?.library_items || []).find(x => x.rel === rel);
  if (!f) return;
  openLightbox({ page_num: f.page_num || 0, url: f.url, width: f.width, height: f.height,
    file_size: f.size, title: f.name, author_name: f.author_name,
    is_r18: f.is_r18 == null ? 1 : f.is_r18, artwork_id: f.artwork_id }, null, null);
}

async function wallCopyText(text, okText) {
  try {
    await navigator.clipboard.writeText(String(text || ''));
    toast(okText || '已复制', 'ok');
  } catch (e) {
    toast('复制失败，请手动选择路径', 'err');
  }
}

function wallLibraryDetails(rel) {
  const f = (WFD?.library_items || []).find(x => x.rel === rel);
  if (!f) return;
  const owner = f.artwork_id
    ? `${f.title || f.artwork_id}${f.page_num == null ? ' · 已关联作品 · 未指定具体图片' : ' · 第 ' + (f.page_num + 1) + ' 张'}`
    : '未归属';
  wallModal('图库原图详情', `<div class="wf-detail">
    <img class="wf-detail-img" src="${esc(safeThumb(f.thumb, f))}" alt="图库原图预览"><div>
    <strong>${esc(f.name)}</strong>
    <p>来源：图库原图（只读引用，不参与壁纸夹整理）</p>
    <p>所属作品：${esc(owner)}</p>
    <p>大小：${fmtSize(f.size)} · ${esc(f.format || '')}</p>
    <p class="wf-path-text">完整路径：${esc(f.path || f.rel)}</p>
    <div class="wf-detail-actions"><div><h4>查看</h4>
      <button id="wf-lib-preview" type="button" class="btn">预览原图</button>
      <button id="wf-lib-copy" type="button" class="btn">复制完整路径</button>
      ${f.artwork_id ? '<button id="wf-lib-work" type="button" class="btn">在图库中查看作品</button>' : ''}
    </div></div></div></div>`);
  $('#wf-lib-preview').onclick = () => { closeLibModal(); wallLibraryPreview(rel); };
  $('#wf-lib-copy').onclick = () => wallCopyText(f.path || f.rel, '已复制完整路径');
  const workBtn = $('#wf-lib-work');
  if (workBtn) workBtn.onclick = () => {
    closeLibModal();
    switchTab('library');
    $('#lib-search-input').value = f.artwork_id;
    loadLibrary();
  };
}

function wallFolderInfo() {
  const d = WFD || {}, stats = d.stats || {};
  const dir = d.dir || '';
  // 图库原图登记数(library_refs)与当前可浏览数分开: 登记项可能在图库根外或暂时读不到
  const libBrowsable = (d.library_items || []).length;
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

function wallFilesPaint() {
  if (!WFD) return;
  const d = WFD;
  const q = $('#wf-search').value.trim();
  // 主区只保留必要状态; 完整路径与统计收进「壁纸夹信息」弹窗。
  const statusLine = $('#wf-scan-status-line');
  if (statusLine) {
    statusLine.textContent = WF_SCAN.status === 'scanning'
      ? '归属扫描进行中'
      : (d.scanned ? '' : '尚未扫描归属；可从工具菜单开始扫描');
  }
  const duplicateNames = new Set((d.groups || []).flatMap(g => g.files));
  const wallOnlyActive = WF_SCOPE !== 'library'
    || (WF_SCOPE === 'library' && WF_SOURCE === 'wall');
  const list = wallSortEntries(wallFilterEntries(d, {
    scope: WF_SCOPE, ownership: WF_FILTER,
    favoriteOnly: WF_FAV_ONLY, dupeOnly: WF_DUPE_ONLY,
    work: $('#wf-work-filter').value,
    group: $('#wf-group-filter').value,
    source: WF_SCOPE === 'library' ? WF_SOURCE : 'all',
    q, duplicateNames,
  }), WFA.sort, WFA.order);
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
      group: wallOnlyActive ? $('#wf-group-filter').value : '',
      favoriteOnly: wallOnlyActive ? WF_FAV_ONLY : false,
      dupeOnly: wallOnlyActive ? WF_DUPE_ONLY : false,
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
  $('#wf-pager').innerHTML = `<div class="pager-inner"><span class="pager-total" title="${esc(fullTotal)}">${totalText}</span><button id="wf-scan-chip" type="button" class="wf-scan-chip" onclick="wallScanShowTask()" hidden></button><button id="wf-collapsed-sel" type="button" class="wf-collapsed-sel" data-wf-menu="wf-batch-menu" aria-haspopup="menu" aria-controls="wf-batch-menu" aria-expanded="false" hidden></button>${pagerNav}</div>`;
  wallSyncSelectionUI();
  wallSyncFiltersUI();
  wallSyncSortUI();
  wallSyncScopeUI();
  wallPaintSearchClear();
  wallSyncScanChip();
}

// 翻页: 页码越界钳制到有效范围; 重新渲染后把焦点留在分页控件上。
function wallGoPage(n) {
  const pagerFocused = !!(document.activeElement
    && document.activeElement.closest
    && document.activeElement.closest('#wf-pager'));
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

function wallFilesToggle(cb) {
  if (cb.checked) WF_SEL.add(cb.dataset.name); else WF_SEL.delete(cb.dataset.name);
  cb.closest('.wf-card')?.classList.toggle('is-selected', cb.checked);
  wallSyncSelectionUI();
}

function wallSelectionStats() {
  const scopeAll = WF_SCOPE === 'library'
    ? [...(WFD?.items || []), ...(WFD?.library_items || [])]
    : (WFD?.items || []);
  const allNames = new Set(scopeAll.map(f => f.name));
  const resultNames = new Set(WFA.results.filter(f => f.kind !== 'library').map(f => f.name));
  const visibleNames = new Set(WFA.visible.filter(f => f.kind !== 'library').map(f => f.name));
  const manageable = WFA.results.filter(f => f.kind !== 'library').map(f => f.name);
  let otherPage = 0, outFilter = 0, missing = 0;
  for (const name of WF_SEL) {
    if (!allNames.has(name)) missing++;
    else if (!resultNames.has(name)) outFilter++;
    else if (!visibleNames.has(name)) otherPage++;
  }
  return {
    total: WF_SEL.size, otherPage, outFilter, missing,
    outside: otherPage + outFilter + missing,
    inPage: WF_SEL.size - (otherPage + outFilter + missing),
    manageable, resultNames, visibleNames,
  };
}

const WALL_TARGET_LIMIT = 5000;

// 确认、请求、回执共用的稳定目标: 目录 + 路径 + 大小/时间/对象/内容。
function wallStableTargets(files) {
  const dir = WFD?.dir || '';
  return (files || []).map(f => ({
    name: f.name,
    dir: f.dir || dir,
    path: f.path || '',
    size: f.size,
    mtime_ns: f.mtime_ns,
    file_id: f.file_id,
    md5: f.md5 || '',
  }));
}

function wallTargetManifest(files) {
  const stats = wallSelectionStats();
  const rows = files.map((f, i) => {
    const tag = stats.visibleNames.has(f.name) ? '本页'
      : stats.resultNames.has(f.name) ? '其他页' : '筛选外';
    return `<div><span>${i + 1}. ${esc(f.name)}`
      + `${f.current ? ' · 当前桌面' : ''}</span>`
      + `<small>${tag} · ${fmtSize(f.size)}</small></div>`;
  }).join('');
  const outside = files.filter(f => !stats.visibleNames.has(f.name)).length;
  return `<div class="wf-target-list" style="max-height:46vh;overflow:auto">${rows}</div>`
    + `<p class="hint">本次目标 ${files.length} 张`
    + (outside ? `，其中 ${outside} 张在其他页或不符合当前筛选` : '')
    + '；以上为全部名单。</p>';
}

async function wallPrepareTargets(files) {
  const base = wallStableTargets(files);
  const r = await wallPost('/api/wallpaper/files/prepare', {
    wall_dir: WFD?.dir || '',
    names: base.map(t => t.name),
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
  const files = [...WF_SEL].map(name => WFD?.items?.find(f => f.name === name))
    .filter(Boolean);
  const favCount = files.filter(f => f.favorite).length;
  const unfavCount = files.length - favCount;
  const single = n === 1;
  const only = files[0];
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
        + (open ? '<div class="wf-sel-items">' + [...WF_SEL].map(name =>
          `<button type="button" data-wf-unselect="${esc(name)}" title="取消选择 ${esc(name)}">`
          + `✕ <span>${esc(name)}</span></button>`).join('') + '</div>' : '');
    }
  }
  const detailLabel = document.getElementById('wf-batch-detail-label');
  if (detailLabel) detailLabel.textContent = single ? '查看壁纸详情' : '查看所选…';
  const desktopSingle = document.getElementById('wf-batch-desktop-single');
  if (desktopSingle) desktopSingle.hidden = !single;
  const desktopMultiWrap = document.getElementById('wf-batch-desktop-multi-wrap');
  if (desktopMultiWrap) desktopMultiWrap.hidden = single;
  const groupBtn = document.getElementById('wf-batch-group');
  if (groupBtn) groupBtn.hidden = single;
  const moreGroup = document.getElementById('wf-batch-more-group');
  if (moreGroup) moreGroup.hidden = !single;
  const favSingle = document.getElementById('wf-batch-fav-single');
  if (favSingle) {
    favSingle.hidden = !single;
    favSingle.textContent = only && only.favorite ? '取消收藏' : '收藏';
  }
  const allFav = n > 0 && files.length === n && favCount === n;
  const allUnfav = n > 0 && files.length === n && favCount === 0;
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
  const rename = document.getElementById('wf-rename');
  if (rename) {
    rename.hidden = n !== 1;
    rename.disabled = n !== 1;
  }
  const keepWrap = document.getElementById('wf-batch-keep-page-wrap');
  if (keepWrap) keepWrap.hidden = stats.outside === 0;
  const selectPage = document.getElementById('wf-batch-select-page');
  if (selectPage) {
    selectPage.hidden = !WFA.visible.some(f => f.kind !== 'library' && !WF_SEL.has(f.name));
  }
  const collapsedSel = document.getElementById('wf-collapsed-sel');
  if (collapsedSel) {
    collapsedSel.hidden = !n;
    collapsedSel.textContent = n ? `已选 ${n} 张` : '';
    collapsedSel.setAttribute('aria-label',
      n ? `已选 ${n} 张，打开所选壁纸操作` : '已选壁纸');
  }
  const plan = wallSelectAllPlan(stats.manageable, WF_SEL);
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
      : some ? `已选择部分结果，点击全选当前结果 ${stats.manageable.length} 张`
      : stats.manageable.length ? `全选当前结果 ${stats.manageable.length} 张`
      : '当前结果没有可管理的壁纸文件';
    btn.title = hint;
    btn.setAttribute('aria-label', hint);
  }
  const recycle = document.getElementById('wf-recycle');
  if (recycle) recycle.disabled = !n;
  if (!n) {
    const menu = document.getElementById('wf-batch-menu');
    if (menu && !menu.hidden) {
      menu.hidden = true;
      document.getElementById('wf-selection-btn')?.setAttribute('aria-expanded', 'false');
    }
  }
}

function wallFilesSyncSel() { wallSyncSelectionUI(); }

function wallSelectAllToggle() {
  const stats = wallSelectionStats();
  if (!stats.manageable.length) {
    toast('当前结果没有可管理的壁纸文件', 'info');
    return;
  }
  const plan = wallSelectAllPlan(stats.manageable, WF_SEL);
  if (plan.all) WF_SEL.clear();
  else plan.list.forEach(name => WF_SEL.add(name));
  wallFilesPaint();
}
window.wallSelectAllToggle = wallSelectAllToggle;

function wallSelectVisible() {
  WFA.visible.filter(f => f.kind !== 'library').forEach(f => WF_SEL.add(f.name));
  wallFilesPaint();
}

function wallKeepPageSelection() {
  const keep = new Set(WFA.visible.filter(f => f.kind !== 'library').map(f => f.name));
  [...WF_SEL].forEach(name => { if (!keep.has(name)) WF_SEL.delete(name); });
  wallFilesPaint();
}
window.wallKeepPageSelection = wallKeepPageSelection;

function wallClearSelection() {
  WF_SEL.clear();
  wallFilesPaint();
  const btn = document.getElementById('wf-select-all');
  if (btn && btn.getClientRects().length) btn.focus();
}
window.wallClearSelection = wallClearSelection;

function wallBatchResetView() {
  const menu = document.getElementById('wf-batch-menu');
  if (!menu) return;
  menu.querySelectorAll('.wf-batch-view').forEach(v => {
    v.hidden = v.dataset.wfView !== 'main';
  });
}

function wallBatchView(view) {
  const menu = document.getElementById('wf-batch-menu');
  if (!menu) return;
  const allowed = ['main', 'detail', 'favorite', 'more', 'trash'];
  const target = allowed.includes(view) ? view : 'main';
  menu.querySelectorAll('.wf-batch-view').forEach(v => {
    v.hidden = v.dataset.wfView !== target;
  });
  if (target === 'detail') wallSyncSelectionUI();
  const trigger = document.getElementById('wf-selection-btn');
  if (trigger && !menu.hidden) wfPositionMenu(trigger, menu);
  const first = menu.querySelector(
    `.wf-batch-view[data-wf-view="${target}"] button:not([disabled])`);
  if (first) first.focus();
}
window.wallBatchView = wallBatchView;

function wallBatchAction(action, names) {
  const requested = names && names.length ? names : [...WF_SEL];
  if (requested.length > WALL_TARGET_LIMIT) {
    toast(`一次最多处理 ${WALL_TARGET_LIMIT} 张，请减少选择`, 'err');
    return;
  }
  const all = WFD?.items || [];
  const files = requested.map(name => all.find(f => f.name === name)).filter(Boolean);
  const missing = requested.filter(name => !files.some(f => f.name === name));
  if (missing.length) {
    toast(`有 ${missing.length} 张壁纸已失效：${missing.slice(0, 5).join('、')}`
      + '。请取消这些选择后重试', 'err');
    return;
  }
  if (!files.length) {
    toast('所选壁纸已失效，请重新选择', 'info');
    return;
  }
  if (files.length > WALL_TARGET_LIMIT) {
    toast(`一次最多处理 ${WALL_TARGET_LIMIT} 张，请减少选择`, 'err');
    return;
  }
  wfCloseMenus();
  window.__wallFocusAfterModal = 'wf-selection-btn';
  wallAction(action, files.map(f => f.name));
}
window.wallBatchAction = wallBatchAction;

function wallBatchFavoriteSingle() {
  const name = [...WF_SEL][0];
  const f = (WFD?.items || []).find(x => x.name === name);
  if (!f) { toast('所选壁纸已失效', 'info'); return; }
  wallBatchAction(f.favorite ? 'unfavorite' : 'favorite', [f.name]);
}
window.wallBatchFavoriteSingle = wallBatchFavoriteSingle;

function wallBatchFavorite(mode) {
  const want = mode === 'unfavorite' ? 'unfavorite' : 'favorite';
  const targets = [...WF_SEL].map(name => (WFD?.items || []).find(f => f.name === name))
    .filter(f => f && (want === 'favorite' ? !f.favorite : f.favorite))
    .map(f => f.name);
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
  const files = (WFD?.items || []).filter(f => WF_SEL.has(f.name));
  if (files.length === 1) return wallDetails(files[0].name);
  wallModal(`所选 ${files.length} 张壁纸的信息`, files.map(f => `<div class="wf-info-row"><strong>${esc(f.name)}</strong><p>${f.width}×${f.height} · ${fmtSize(f.size)} · ${esc(f.format)} · ${esc(f.title || '未归属')}</p><button class="btn" data-wall-action="preview" data-name="${esc(f.name)}">预览壁纸文件</button>${f.artwork_id ? `<button class="btn" data-wall-action="work" data-name="${esc(f.name)}">在图库中查看作品</button>` : ''}${/^https?:\/\//i.test(f.source_url || '') ? `<a class="btn" href="${esc(f.source_url)}" target="_blank" rel="noopener noreferrer">来源链接 ↗</a>` : ''}</div>`).join(''));
}

function wallGroupView(name) {
  const g = (WFD?.groups || []).find(x => (x.files || []).includes(name));
  if (!g) return;
  const files = (WFD?.items || []).filter(f => (g.files || []).includes(f.name));
  wallModal(`同图版本 · 全组 ${g.files.length} 个`, `<p class="hint">按相同作品图片页或相同文件内容归组；只查看，选文件后才会执行操作。</p>
    <div class="wf-group-list">${files.map(f => `<div class="wf-group-row">
      <span>${esc(f.name)}${f.current ? ' · 当前桌面' : ''}</span>
      <span>${f.width}×${f.height} · ${fmtSize(f.size)}</span>
      <button type="button" class="btn ghost" data-wall-action="preview" data-name="${esc(f.name)}">预览</button>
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
    if (action) wallAction(action.dataset.wallAction, [action.dataset.name]);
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
    <p>自定义分组：${esc(f.group_name || '未分组')}</p><p>标记：${esc((f.labels || []).join('、') || '无')}</p>
    <p class="wf-path-text">完整路径：${esc(f.path || f.dir || '')}${f.path || f.dir ? '' : esc(f.name)}</p>
    <button id="wf-detail-copy" type="button" class="btn ghost">复制完整路径</button>
    ${source ? `<a class="btn" href="${esc(source)}" target="_blank" rel="noopener noreferrer">查看来源链接 ↗</a>` : '<span class="muted">尚无来源链接</span>'}</div></div>
    <div class="wf-detail-actions">${[
      ['查看', [['preview', '预览壁纸文件'], ...(f.artwork_id ? [['work', '在图库中查看作品']] : [])]],
      ['设置', [['desktop', '设为桌面壁纸']]],
      ['整理', [['owner', '更改所属作品'], ['group', '移动到分组'], ['rename', '重命名'], [f.favorite ? 'unfavorite' : 'favorite', f.favorite ? '取消收藏' : '收藏'], ['labels', '替换标记']]],
      ['移除', [['trash', '移入应用回收站…'], ['delete', '送入 Windows 回收站…']]]
    ].map(([label, actions]) => `<div><h4>${label}</h4>${actions.map(([id, title]) => `<button class="btn${id === 'delete' ? ' danger' : ''}" data-wall-action="${id}" data-name="${esc(name)}">${title}</button>`).join('')}</div>`).join('')}</div>`);
  const copyBtn = document.getElementById('wf-detail-copy');
  if (copyBtn) copyBtn.onclick = () => wallCopyText(f.path || f.dir || f.name, '已复制完整路径');
}

async function wallAction(action, explicit) {
  if (WFA.busy) return;
  const names = explicit || [...WF_SEL], files = (WFD?.items || []).filter(f => names.includes(f.name));
  if (!files.length) return;
  const missing = names.filter(name => !files.some(f => f.name === name));
  if (missing.length) {
    toast(`有 ${missing.length} 张壁纸已失效：${missing.slice(0, 5).join('、')}`
      + '。请刷新列表后重试', 'err');
    return;
  }
  if (files.length > WALL_TARGET_LIMIT) {
    toast(`一次最多处理 ${WALL_TARGET_LIMIT} 张，请减少选择`, 'err');
    return;
  }
  const wallDir = WFD?.dir || '';
  const first = files[0];
  // 只读入口先分流: 预览走原预览链路, 查看作品用列表已加载的归属,
  // 都不读取壁纸内容, 也不发写入确认用的 prepare。
  if (action === 'preview') { closeLibModal(); wallFilesPreview(first.name); return; }
  if (action === 'work') {
    if (!first.artwork_id) { toast('该壁纸尚未归属作品', 'info'); return; }
    closeLibModal(); switchTab('library'); $('#lib-search-input').value = first.artwork_id; loadLibrary(); return;
  }
  let stable;
  try {
    stable = await wallPrepareTargets(files);
  } catch (e) {
    toast(e.message, 'err');
    return;
  }
  const postEdit = payload => wallPost('/api/wallpaper/files/edit', {
    names, targets: stable, wall_dir: wallDir, ...payload });
  if (action === 'favorite' || action === 'unfavorite') {
    const stats = wallSelectionStats();
    const outside = files.filter(f => !stats.visibleNames.has(f.name));
    if (outside.length) {
      const ok = await wallConfirmTargets(files,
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
    wallModal(`更改 ${files.length} 张壁纸的所属作品`, `<p>只指定作品时，图片保持未指定；选择具体图片会影响同图判重。选「解除作品归属」会清空作品和具体图片。</p>${wallTargetManifest(files)}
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
  if (action === 'group') {
    const groupIds = new Set(files.map(f => f.group_id == null ? '' : String(f.group_id)));
    const mixed = files.length > 1 && groupIds.size > 1;
    wallModal(`移动 ${files.length} 张壁纸到分组`, `${wallTargetManifest(files)}<label class="wf-form-row">目标分组<select id="wf-edit-group">${mixed ? '<option value="__mixed__" selected>多个分组，请选择</option>' : ''}<option value="">未分组</option>${WFA.groups.map(g => `<option value="${g.id}">${esc(g.name)}</option>`).join('')}</select></label><p class="hint">分组调整不改变所属作品。</p>${wallFooter()}`);
    if (!mixed && files.length === 1) $('#wf-edit-group').value = first.group_id || '';
    wallBindSave(() => {
      const v = $('#wf-edit-group').value;
      if (v === '__mixed__') throw new Error('请选择目标分组');
      return postEdit({ group_id: v ? Number(v) : null });
    }); return;
  }
  if (action === 'labels') {
    wallModal(`替换 ${files.length} 张壁纸的标记`, `<p>用逗号分隔标记，保存后<strong>替换</strong>所选壁纸的全部标记；留空会清空标记。</p>${wallTargetManifest(files)}${files.length > 1 ? '<p class="hint">这是替换操作，不是追加；空输入会清空所选壁纸的标记。</p>' : ''}<input id="wf-labels" type="text" value="${esc(files.length === 1 ? (first.labels || []).join('，') : '')}" placeholder="例如：待整理，已检查">${wallFooter()}`);
    wallBindSave(() => {
      const raw = $('#wf-labels').value;
      if (files.length > 1 && !raw.trim() && !confirm(`清空所选 ${files.length} 张壁纸的全部标记？`)) return false;
      return postEdit({ labels: raw.split(/[,，]/).map(x => x.trim()).filter(Boolean) });
    }); return;
  }
  if (action === 'rename') {
    wallModal('重命名壁纸文件', `<p>保留原扩展名，同名文件不会覆盖。</p>${wallTargetManifest(files)}<input id="wf-new-name" type="text" value="${esc(first.name)}">${wallFooter()}`);
    wallBindSave(async () => {
      const result = await wallPost('/api/wallpaper/files/rename', {
        names: [first.name], targets: stable, wall_dir: wallDir,
        new_name: $('#wf-new-name').value });
      if (WF_SEL.delete(first.name)) WF_SEL.add(result.name);
      return result;
    }); return;
  }
  if (action === 'trash' || action === 'delete') {
    const disk = action === 'delete';
    wallModal(disk ? `送入 Windows 回收站（${files.length} 张）`
                   : `移入应用回收站（${files.length} 张）`,
      `<p>${disk
        ? '这些文件会送入 Windows 电脑回收站，可从系统回收站还原；应用内壁纸记录会同步移除。'
        : '这些壁纸会移入应用回收站，可在壁纸回收站恢复文件和归属信息。'}</p>
      ${files.some(f => f.current) ? '<p class="err-text">包含当前桌面壁纸：请先切换到另一张，再执行移除。</p>' : ''}
      ${wallTargetManifest(files)}
      <p class="hint">图库原图不参与；只处理上方列出的壁纸夹文件。</p>
      ${wallFooter(disk ? '确认送入 Windows 回收站' : '确认移入应用回收站')}`);
    wallBindSave(async () => {
      const ctl = await window.runWithProgress({
        key: 'wall-files-delete', host: '#wf-modal-progress',
        label: disk ? '送入 Windows 回收站' : '移入应用回收站', unit: '张',
        scanText: disk ? '正在送入 Windows 回收站…' : '正在移入应用回收站…',
        request: {
          run: () => wallPost(disk ? '/api/wallpaper/files/recycle'
                                   : '/api/wallpaper/files/trash',
                              { names, targets: stable, wall_dir: wallDir }),
          timeout: 180000,
        },
        onDone: (r) => {
          toast(disk ? `已送入 Windows 回收站 ${r.recycled ?? 0} 张`
                     : `已移入应用回收站 ${r.moved ?? 0} 张`, 'ok');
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
  }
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
async function wallTrashLoad() {
  const cont = $('#trash-result');
  try {
    const r = await api('/api/wallpaper/trash');
    if (!r?.ok) throw new Error(r?.msg || '读取失败');
    wallTrashItems = r.items || [];
    $('#trash-total').textContent = `共 ${wallTrashItems.length} 张壁纸`;
    $('#trash-restore-all').disabled = $('#trash-purge-all').disabled = !wallTrashItems.length;
    cont.innerHTML = wallTrashItems.length ? '<div class="wf-trash-list">' + wallTrashItems.map(f => `<article><img src="${esc(safeThumb(f.thumb, f))}" alt=""><div><strong>${esc(f.name)}</strong><p>${fmtSize(f.size)} · ${esc(f.trashed_at)}</p></div><button class="btn" data-wall-restore="${f.id}">恢复</button><button class="btn danger" data-wall-purge="${f.id}">从磁盘删除</button></article>`).join('') + '</div>' : '<div class="hint">壁纸回收站是空的</div>';
    if (!cont._wallBound) {
      cont._wallBound = true;
      cont.addEventListener('click', e => {
        const b = e.target.closest('[data-wall-restore],[data-wall-purge]');
        if (b) wallTrashAct(b.dataset.wallRestore ? 'restore' : 'purge', [b.dataset.wallRestore || b.dataset.wallPurge]);
      });
    }
    loadTrashBadge();
  } catch (e) { cont.innerHTML = `<div class="hint err-text">${esc(e.message)}</div>`; }
}
async function wallTrashAct(action, ids) {
  if (WFA.busy) return;
  if (!confirm(action === 'restore' ? `恢复所选 ${ids.length} 张壁纸？同名冲突会跳过。` : `将所选 ${ids.length} 张壁纸送入 Windows 回收站？应用内记录会移除。`)) return;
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
function wallTrashAll(action) { if (wallTrashItems.length) return wallTrashAct(action, wallTrashItems.map(x => x.id)); }
