(function () {
  'use strict';

  function create({
    $, $$, api, apiErr, esc, toast, runWithProgress, sourceLabel, authorStatusTag,
    openLibModal, closeLibModal, libFilterByAuthor, libFilterByAuthors, loadLibFacets, loadLibrary,
    attachInputClear, authorHomeUrl, showAuthorDetail, editAuthor, refreshAuthor, bindAuthorPixiv,
    openReconcile, authorFollowHtml, hydrateAuthorFollowStates, authorsBatchFollow, authorsRefreshAllFollow,
  }) {
    // ============ 👤 作者管理页 ============
    let duplicateGroups = [];
    const AUTHORS_PAGE_SIZE = 50;
    let authorsPage = 1, authorsPages = 1, authorsTotal = 0, authorsSort = 'count', authorsOrder = 'desc';
    // 作者管理: 跨页勾选 + 关注状态缓存 (按 pixiv 账号在服务端持久化)
    const AUTHORS_SEL = new Set();
    // Shift 范围多选: 起点只在普通点击/无有效起点时更新; 翻页/筛选/排序/清空时重置。
    let AUTHORS_SHIFT_ANCHOR = '';
    let _authorsShiftSpace = false;

    const AUTHORS_BY_ID = new Map();      // 当前列表可见作者, 供批量提示/并集查看

    const AUTHORS_STATUS_FAILED = new Set();

    let _authorStatusBusy = false;
    const AUTHORS_SORT_LABELS = { name: '画师', id: '作者 ID', count: '作品数', last_updated: '最后更新' };
    const AUTHORS_SORT_DEFAULT_ORDER = { name: 'asc', id: 'asc', count: 'desc', last_updated: 'desc' };

    // 首次改选字段: 画师/ID 升序, 作品数/最后更新降序; 同字段保持当前方向。
    function authorsNextSort(field, currentSort, currentOrder) {
      const f = AUTHORS_SORT_LABELS[field] ? field : 'count';
      if (f === currentSort) return { sort: f, order: currentOrder };
      return { sort: f, order: AUTHORS_SORT_DEFAULT_ORDER[f] };
    }

    function authorsFilterCount(status, source) {
      return (status ? 1 : 0) + (source ? 1 : 0);
    }

    let authorsReqSeq = 0;
    async function loadAuthors(opts = {}) {
      const mySeq = ++authorsReqSeq;
      if (opts.resetPage !== false) authorsPage = 1;
      authorsSyncSortUI();
      authorsSyncFiltersUI();
      const q = $('#authors-search-input').value.trim();
      const status = $('#authors-f-status').value;
      const source = $('#authors-f-source').value;
      const cont = $('#authors-result');
      // 静默刷新: 已有表格内容时不清空(避免闪烁/跳滚动), 只在首次/空容器时显示「加载中」
      const hasList = !!(cont.querySelector('.table, .cards, .card-grid, .lib-list'));
      const silent = hasList && !opts.forceLoading;
      const prevScroll = window.scrollY;
      if (!silent) cont.innerHTML = '<div class="hint">加载中…</div>';
      const p = new URLSearchParams();
      p.set('q', q); p.set('status', status || ''); p.set('source', source || '');
      p.set('sort', authorsSort); p.set('order', authorsOrder);
      p.set('limit', AUTHORS_PAGE_SIZE); p.set('offset', (authorsPage - 1) * AUTHORS_PAGE_SIZE);
      try {
        const r = await api('/api/library/authors?' + p.toString());
        if (mySeq !== authorsReqSeq) return;
        const items = r.items || [];
        authorsTotal = r.total ?? 0;
        authorsPages = Math.max(1, Math.ceil(authorsTotal / AUTHORS_PAGE_SIZE));
        if (authorsPage > authorsPages) authorsPage = authorsPages;
        renderAuthorsPagers();
        renderAuthors(items);
        if (silent) window.scrollTo(0, prevScroll);
      } catch (e) {
        if (mySeq !== authorsReqSeq) return;
        if (!silent) cont.innerHTML = '<div class="hint">加载失败。</div>';
        else toast('刷新失败: ' + e.message, 'err');
      }
    }

    function renderAuthorsPagers() {
      // 左侧总数、右侧页码 (与图库/壁纸同一套); 分页行在吸顶区内, 收起菜单仍可见
      const totalTxt = `共 ${authorsTotal} 位`;
      const nav = authorsTotal > AUTHORS_PAGE_SIZE ? `
          <button class="btn ghost" data-au-action="goAuthorsPage" data-page="1" ${authorsPage <= 1 ? 'disabled' : ''} title="首页">«</button>
          <button class="btn ghost" data-au-action="goAuthorsPage" data-page="${authorsPage - 1}" ${authorsPage <= 1 ? 'disabled' : ''} title="上一页">‹</button>
          <span class="pager-info">第
            <input class="lib-page-input" type="number" min="1" max="${authorsPages}" value="${authorsPage}"
                   data-au-page-input> / ${authorsPages} 页
          </span>
          <button class="btn ghost" data-au-action="goAuthorsPage" data-page="${authorsPage + 1}" ${authorsPage >= authorsPages ? 'disabled' : ''} title="下一页">›</button>
          <button class="btn ghost" data-au-action="goAuthorsPage" data-page="${authorsPages}" ${authorsPage >= authorsPages ? 'disabled' : ''} title="尾页">»</button>
      ` : '';
      const inner = `<span class="pager-total">${totalTxt}</span>${nav}`;
      // 顶部只更新分页内容容器, 右端菜单按钮保持同一个 DOM (不丢焦点)
      const top = document.querySelector('#authors-pager-top .pager-inner');
      if (top) top.innerHTML = inner;
      else $('#authors-pager-top').innerHTML = `<div class="pager-inner">${inner}</div>`;
      $('#authors-pager-bottom').innerHTML = `<div class="pager-inner">${inner}</div>`;
    }

    function goAuthorsPage(n) {
      n = Math.min(Math.max(1, n | 0), authorsPages || 1);
      if (n === authorsPage) return;
      authorsPage = n;
      authorsResetShiftAnchor();
      loadAuthors({ resetPage: false });
      $('#authors-result').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    function goAuthorsPageFromInput(input) {
      const n = parseInt(input.value, 10);
      if (Number.isFinite(n)) goAuthorsPage(n);
      else input.value = authorsPage;
    }

    function sortAuthors(sort) {
      // 表头与工具栏共用同一套状态: 同字段切方向, 新字段用该字段默认方向
      if (!AUTHORS_SORT_LABELS[sort]) return;
      if (authorsSort === sort) authorsOrder = authorsOrder === 'asc' ? 'desc' : 'asc';
      else { authorsSort = sort; authorsOrder = AUTHORS_SORT_DEFAULT_ORDER[sort] || 'desc'; }
      authorsPage = 1;
      authorsResetShiftAnchor();
      authorsSyncSortUI();
      loadAuthors();
    }

    function authorsSortArrow(key) {
      if (authorsSort !== key) return '';
      return authorsOrder === 'asc' ? ' ↑' : ' ↓';
    }

    function authorsSyncSortUI() {
      const field = AUTHORS_SORT_LABELS[authorsSort] ? authorsSort : 'count';
      const order = authorsOrder === 'asc' ? 'asc' : 'desc';
      const btn = $('#authors-sort-btn');
      if (btn) {
        const fEl = $('#authors-sort-field');
        const wEl = $('#authors-sort-word');
        const aEl = btn.querySelector('.au-sort-arrow');
        if (fEl) fEl.textContent = AUTHORS_SORT_LABELS[field];
        if (wEl) wEl.textContent = ' ' + (order === 'asc' ? '升序' : '降序');
        if (aEl) aEl.textContent = order === 'asc' ? '↑' : '↓';
        btn.setAttribute('aria-label',
          `排序，${AUTHORS_SORT_LABELS[field]}，${order === 'asc' ? '升序' : '降序'}`);
      }
      $$('#authors-sort-menu [data-au-sort]').forEach(b => {
        const on = b.dataset.auSort === field;
        b.classList.toggle('is-checked', on);
        b.setAttribute('aria-checked', on ? 'true' : 'false');
        const chk = b.querySelector('.wf-check');
        if (chk) chk.textContent = on ? '✓' : '';
      });
      $$('#authors-sort-menu [data-au-order]').forEach(b => {
        const on = b.dataset.auOrder === order;
        b.classList.toggle('is-checked', on);
        b.setAttribute('aria-checked', on ? 'true' : 'false');
        const chk = b.querySelector('.wf-check');
        if (chk) chk.textContent = on ? '✓' : '';
      });
    }

    function authorsSetSortField(field) {
      const next = authorsNextSort(field, authorsSort, authorsOrder);
      const trigger = _auMenuTrigger;
      authorsSort = next.sort;
      authorsOrder = next.order;
      authorsPage = 1;
      authorsResetShiftAnchor();
      auCloseMenus();
      authorsSyncSortUI();
      loadAuthors();
      if (trigger && trigger.getClientRects().length) trigger.focus();
    }

    function authorsSetSortOrder(order) {
      const trigger = _auMenuTrigger;
      authorsOrder = order === 'asc' ? 'asc' : 'desc';
      authorsPage = 1;
      authorsResetShiftAnchor();
      auCloseMenus();
      authorsSyncSortUI();
      loadAuthors();
      if (trigger && trigger.getClientRects().length) trigger.focus();
    }

    function authorsSyncFiltersUI() {
      const status = $('#authors-f-status')?.value || '';
      const source = $('#authors-f-source')?.value || '';
      const n = authorsFilterCount(status, source);
      const clear = $('#authors-clear-filters');
      if (clear) clear.hidden = n === 0;
      const btn = $('#authors-filter-btn');
      if (btn) {
        btn.dataset.count = String(n);
        btn.setAttribute('aria-label', n ? `筛选，已启用 ${n} 项` : '筛选');
      }
      const count = $('#authors-filter-count');
      if (count) {
        count.textContent = n ? ` ${n}` : '';
        count.hidden = n === 0;
      }
    }

    function authorsClearFilters() {
      const status = $('#authors-f-status');
      const source = $('#authors-f-source');
      if (status) status.value = '';
      if (source) source.value = '';
      authorsPage = 1;
      authorsResetShiftAnchor();
      auCloseMenus();
      authorsSyncFiltersUI();
      loadAuthors();
    }

    // ---- 作者页下拉: 与壁纸同一套交互 (点外部/Esc 关闭, 焦点回入口) ----
    const AU_MENUS = ['authors-sort-menu', 'authors-filter-menu'];
    let _auMenuTrigger = null;

    function auCloseMenus(exceptId) {
      let closedTrigger = null;
      AU_MENUS.forEach(id => {
        if (id === exceptId) return;
        const menu = document.getElementById(id);
        if (!menu || menu.hidden) return;
        menu.hidden = true;
        const btn = document.querySelector(`[data-au-menu="${id}"]`);
        if (btn) {
          btn.setAttribute('aria-expanded', 'false');
          if (!closedTrigger) closedTrigger = btn;
        }
      });
      if (!exceptId) _auMenuTrigger = null;
      return closedTrigger;
    }

    function auToggleMenu(btn, menuId) {
      const menu = document.getElementById(menuId);
      if (!menu) return;
      const open = menu.hidden;
      auCloseMenus(menuId);
      menu.hidden = !open;
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      _auMenuTrigger = open ? btn : null;
      if (open) {
        const first = menu.querySelector('button:not([disabled])');
        if (first) first.focus();
      }
    }

    function initAuthorsToolbarLayout() {
      const bar = document.querySelector('#tab-authors .management-toolbar');
      if (!bar || bar.dataset.auLayout === '1') return;
      bar.dataset.auLayout = '1';
      const primary = bar.querySelector('.management-primary');
      const filters = document.getElementById('authors-filters');
      const sortWrap = bar.querySelector('.au-sort-wrap');
      const filterBtn = document.getElementById('authors-filter-btn');
      const filterMenu = document.getElementById('authors-filter-menu');
      const filterWrap = bar.querySelector('.au-filter-wrap');
      const spacer = bar.querySelector('.au-filter-spacer');
      const status = document.getElementById('authors-f-status');
      const source = document.getElementById('authors-f-source');
      const clearBtn = document.getElementById('authors-clear-filters');
      if (!primary || !filters || !sortWrap
          || !filterBtn || !filterMenu || !filterWrap || !spacer || !status || !source
          || !clearBtn) return;

      const mq = window.matchMedia('(max-width: 980px)');
      function apply(compact) {
        auCloseMenus();
        if (compact) {
          // 窄屏: 第一行只留搜索 + 排序 + 筛选入口; 状态/来源住进筛选菜单
          filterMenu.append(status, source, clearBtn);
          filters.insertBefore(sortWrap, filters.firstChild);
          filterBtn.hidden = false;
          filterWrap.hidden = false;
          spacer.hidden = true;
        } else {
          // 桌面: 状态/来源/清除筛选回到第一行, 排序在它们右侧
          filters.insertBefore(status, spacer);
          filters.insertBefore(source, spacer);
          filters.insertBefore(clearBtn, spacer);
          filters.insertBefore(sortWrap, filterWrap);
          filterBtn.hidden = true;
          filterWrap.hidden = true;
          spacer.hidden = false;
        }
        authorsSyncSortUI();
        authorsSyncFiltersUI();
      }
      mq.addEventListener('change', e => apply(e.matches));
      apply(mq.matches);

      [['authors-sort-btn', 'authors-sort-menu'],
       ['authors-filter-btn', 'authors-filter-menu']].forEach(([btnId, menuId]) => {
        const b = document.getElementById(btnId);
        if (b) b.dataset.auMenu = menuId;
      });

      const root = document.getElementById('tab-authors');
      root.addEventListener('click', e => {
        const trigger = e.target.closest('[data-au-menu]');
        if (trigger) {
          e.preventDefault();
          auToggleMenu(trigger, trigger.dataset.auMenu);
          return;
        }
        const action = e.target.closest('[data-au-act]');
        if (action) {
          e.preventDefault();
          authorsRunAction(action.dataset.auAct, action);
          return;
        }
        const sortField = e.target.closest('[data-au-sort]');
        if (sortField) { authorsSetSortField(sortField.dataset.auSort); return; }
        const sortOrder = e.target.closest('[data-au-order]');
        if (sortOrder) { authorsSetSortOrder(sortOrder.dataset.auOrder); return; }
        if (e.target.closest('.lib-menu button')) auCloseMenus();
      });
      root.addEventListener('keydown', e => {
        if (e.key !== 'Escape') return;
        const open = AU_MENUS.some(id => {
          const m = document.getElementById(id);
          return m && !m.hidden;
        });
        if (!open) return;
        const trigger = _auMenuTrigger;
        auCloseMenus();
        if (trigger && trigger.getClientRects().length) trigger.focus();
        e.stopPropagation();
      });
      document.addEventListener('click', e => {
        if (e.target.closest('[data-au-menu]') || e.target.closest('.lib-menu')) return;
        const open = AU_MENUS.some(id => {
          const m = document.getElementById(id);
          return m && !m.hidden;
        });
        if (!open) return;
        const trigger = _auMenuTrigger;
        auCloseMenus();
        const focusable = e.target.closest(
          'input, select, textarea, button, a, [contenteditable="true"]');
        if (!focusable && trigger && trigger.getClientRects().length) trigger.focus();
      });
    }

    function authorsToggleSel(aid, on) {
      const id = String(aid || '');
      if (!id) return;
      if (on) AUTHORS_SEL.add(id); else AUTHORS_SEL.delete(id);
      syncAuthorsSelectionUI();
    }

    function authorsResetShiftAnchor() {
      AUTHORS_SHIFT_ANCHOR = '';
    }

    function authorsVisibleIds() {
      return $$('#authors-result [data-author-key]')
        .map(cb => String(cb.dataset.authorKey || '')).filter(Boolean);
    }

    // 统一点击处理: 普通点击切换并设起点; Shift 点击按当前页可见顺序选中区间。
    function authorsPickClick(e) {
      const cb = e.target.closest && e.target.closest('input.au-pick[data-author-key]');
      if (!cb || !cb.closest('#authors-result')) return;
      const id = String(cb.dataset.authorKey || '');
      if (!id) return;
      const shift = !!e.shiftKey || _authorsShiftSpace;
      _authorsShiftSpace = false;
      if (shift) {
        const ids = authorsVisibleIds();
        const a = ids.indexOf(AUTHORS_SHIFT_ANCHOR);
        const b = ids.indexOf(id);
        if (a >= 0 && b >= 0) {
          const lo = Math.min(a, b), hi = Math.max(a, b);
          for (let i = lo; i <= hi; i++) AUTHORS_SEL.add(ids[i]);
        } else {
          // 没有有效起点 (首次 Shift/翻页筛选后): 只选当前一位, 并把它作为新起点
          AUTHORS_SEL.add(id);
          AUTHORS_SHIFT_ANCHOR = id;
        }
      } else {
        // 使用复选框的最终状态: 鼠标与键盘 Space 都走这里, 只同步一次。
        if (cb.checked) AUTHORS_SEL.add(id); else AUTHORS_SEL.delete(id);
        AUTHORS_SHIFT_ANCHOR = id;
      }
      syncAuthorsSelectionUI();
    }

    function authorsPickKeydown(e) {
      if (e.target.matches && e.target.matches('input.au-pick[data-author-key]')
          && e.key === ' ' && e.shiftKey) {
        // 键盘激活的 click 可能在 keyup 后才到: 留一个短窗口给 Space+Shift。
        _authorsShiftSpace = true;
        setTimeout(() => { _authorsShiftSpace = false; }, 800);
      }
    }

    function authorsToggleVisible(on) {
      $$('#authors-result [data-author-key]').forEach(cb => {
        const id = String(cb.dataset.authorKey || '');
        if (!id) return;
        cb.checked = !!on;
        if (on) AUTHORS_SEL.add(id); else AUTHORS_SEL.delete(id);
      });
      if (!on && AUTHORS_SEL.size === 0) authorsResetShiftAnchor();
      syncAuthorsSelectionUI();
    }

    function syncAuthorsSelectionUI() {
      const visible = $$('#authors-result [data-author-key]');
      const checked = visible.filter(cb => AUTHORS_SEL.has(String(cb.dataset.authorKey)));
      const all = document.getElementById('authors-check-all');
      if (all) {
        all.checked = visible.length > 0 && checked.length === visible.length;
        all.indeterminate = checked.length > 0 && checked.length < visible.length;
      }
      visible.forEach(cb => {
        const on = AUTHORS_SEL.has(String(cb.dataset.authorKey));
        cb.checked = on;
        const row = cb.closest('tr');
        if (row) row.classList.toggle('is-selected', on);
      });
      const info = document.getElementById('authors-sel-info');
      if (info) info.hidden = AUTHORS_SEL.size === 0;
      const cnt = document.getElementById('authors-sel-count');
      if (cnt) cnt.textContent = String(AUTHORS_SEL.size);
      // 批量按钮常驻可见, 未选时禁用; 窄屏据此在「全库动作 / 批量动作」间切换
      const actions = document.getElementById('authors-actions');
      if (actions) actions.classList.toggle('au-has-sel', AUTHORS_SEL.size > 0);
      $$('#authors-actions [data-au-need-selection]').forEach(b => {
        b.disabled = AUTHORS_SEL.size === 0;
      });
    }

    function authorsClearSelection() {
      AUTHORS_SEL.clear();
      authorsResetShiftAnchor();
      syncAuthorsSelectionUI();
    }

    function renderAuthors(items) {
      AUTHORS_BY_ID.clear();
      (items || []).forEach(x => AUTHORS_BY_ID.set(String(x.author_id), x));
      const rows = items.map(x => {
        const aid = String(x.author_id);
        const aliases = (x.aliases || []).length ? `<div class="c-alias">曾用名：${x.aliases.map(esc).join('、')}</div>` : '';
        const workSrc = (x.sources || []);
        const linkSites = [...new Set((x.urls || []).map(u => u.site).filter(Boolean))];
        const onlyLink = linkSites.filter(s => !workSrc.includes(s));
        const srcBadges = workSrc.map(s => `<span class="tag src-tag">${esc(sourceLabel(s))}</span>`).join(' ')
          + onlyLink.map(s => `<span class="tag src-tag link-src" title="来自「编辑作者」里记的主页链接">${esc(sourceLabel(s))}*</span>`).join(' ');
        const lastUpd = x.last_updated ? x.last_updated.replace('T', ' ').slice(0, 19) : '—';
        const disp = esc(x.name || aid);
        const aidEsc = esc(aid);
        const nameCell = `<span class="w-author" data-name="${disp}" title="点击：在图库中只看该作者的作品"` +
          ` data-au-action="libFilterByAuthor" data-id="${aidEsc}">${disp}</span>`;
        const same = x.same_name_pixiv;
        const sameWarn = same ? `<div class="c-warn">⚠ 与 pixiv 作者《${esc(same.name)}》同名（${same.count ?? 0} 作品）` +
          `<button class="btn ghost" data-au-action="bindAuthorPixiv" data-id="${aidEsc}" data-target="${esc(same.author_id)}"` +
          ` title="本地作者与 pixiv 作者是两种身份，同名不代表同一人；确认是同一人可一键绑定">🔗 若为同一人，一键绑定</button></div>` : '';
        const home = authorHomeUrl(x);
        const homeBtn = home
          ? `<a class="btn ghost icon-btn" href="${esc(home)}" target="_blank" rel="noopener" title="打开作者主页">🌐</a>`
          : '';
        return `<tr data-author-id="${aidEsc}" class="${AUTHORS_SEL.has(aid) ? 'is-selected' : ''}">
          <td class="au-sel-cell"><input type="checkbox" class="au-pick" data-author-key="${aidEsc}"
            aria-label="选择作者 ${disp}" ${AUTHORS_SEL.has(aid) ? 'checked' : ''}></td>
          <td class="au-name-cell">${nameCell}${aliases}${sameWarn}</td>
          <td class="mono" data-label="ID">${esc(aid)}</td>
          <td class="num" data-label="作品数">${x.count ?? 0}</td>
          <td data-label="状态">${authorStatusTag(x.status)}</td>
          <td data-label="来源">${srcBadges || '—'}</td>
          <td class="cell-path none" data-label="最后更新" style="white-space:nowrap">${esc(lastUpd)}</td>
          <td class="au-ops-cell">${authorFollowHtml(aid)}<button class="btn ghost icon-btn" data-name="${disp}" data-au-action="libFilterByAuthor" data-id="${aidEsc}" title="查看库内该作者的图片">📚</button><button class="btn ghost icon-btn" data-au-action="openReconcile" data-id="${aidEsc}" title="作者对账台">🗂️</button><button class="btn ghost icon-btn" data-au-action="refreshAuthor" data-id="${aidEsc}" title="刷新作者状态">🔄</button>${homeBtn}<button class="btn ghost icon-btn" data-au-action="showAuthorDetail" data-id="${aidEsc}" title="作者详情">📇</button><button class="btn ghost icon-btn" data-au-action="editAuthor" data-id="${aidEsc}" title="编辑作者">✏️</button></td>
        </tr>`;
      }).join('');
      $('#authors-result').innerHTML = `<table class="table lib-list au-table">
        <thead><tr>
          <th class="au-sel-cell"><input type="checkbox" id="authors-check-all"
            aria-label="全选本页作者" data-au-all></th>
          <th class="sortable" data-au-action="sortAuthors" data-id="name">画师（曾用名）${authorsSortArrow('name')}</th>
          <th class="sortable" data-au-action="sortAuthors" data-id="id">ID${authorsSortArrow('id')}</th>
          <th class="sortable" data-au-action="sortAuthors" data-id="count">作品数${authorsSortArrow('count')}</th>
          <th title="状态按 pixiv 账号存续判定：作者有 pixiv 账号则看该账号是否注销；非 pixiv 作者（无 pixiv 账号）恒为未知">状态</th><th title="来源 = 名下作品的来源 ∪ 作者管理里登记的主页链接站点；带 * 的是仅来自主页链接（名下作品暂无该来源）">来源</th>
          <th class="sortable" data-au-action="sortAuthors" data-id="last_updated">最后更新${authorsSortArrow('last_updated')}</th>
          <th>操作</th>
        </tr></thead>
        <tbody>${rows}</tbody></table>`;
      syncAuthorsSelectionUI();
      hydrateAuthorFollowStates();
    }

    // ---- 作者批量操作: 关注/取关、并集查看、删除保护、全库状态刷新、添加作者 ----
    function authorsSelectedIds() {
      return Array.from(AUTHORS_SEL);
    }

    async function authorsDeleteSelected() {
      const ids = authorsSelectedIds();
      if (!ids.length) { toast('请先勾选作者', 'info'); return; }
      const names = ids.map(id => {
        const a = AUTHORS_BY_ID.get(id);
        return a ? `${a.name || id}（${id}）` : id;
      });
      const outside = ids.filter(id => !AUTHORS_BY_ID.has(id));
      if (!confirm(`删除 ${ids.length} 位作者记录？\n\n${names.slice(0, 12).join('、')}`
        + (names.length > 12 ? ` 等 ${names.length} 位` : '')
        + (outside.length ? `\n其中 ${outside.length} 位不在当前页/筛选结果内：${outside.slice(0, 8).join('、')}${outside.length > 8 ? ' 等' : ''}` : '')
        + '\n\n只删除作者记录，不删除图片、不移动文件、不联动 Pixiv 取关。'
        + '\n有作品、回收站记录或壁纸引用依赖的作者会被跳过。')) return;
      try {
        const r = await api('/api/library/author-delete', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ author_ids: ids }),
        });
        if (!r || r.ok === false) throw new Error((r && r.error) || '删除失败');
        (r.deleted || []).forEach(id => AUTHORS_SEL.delete(id));
        const skipped = r.skipped || [];
        toast(`已删除 ${(r.deleted || []).length} 位`
          + (skipped.length ? `，跳过 ${skipped.length} 位：`
            + skipped.map(x => `${x.author_id}（${x.reason}）`).join('；') : ''),
          skipped.length ? 'info' : 'ok');
        loadAuthors({ resetPage: false });
      } catch (e) { toast('删除作者失败: ' + e.message, 'err'); }
    }

    async function authorsRefreshAllStatus(onlyIds) {
      if (_authorStatusBusy) { toast('作者状态刷新任务已在进行', 'info'); return; }
      const retryMode = Array.isArray(onlyIds) && onlyIds.length > 0;
      let items = [];
      if (retryMode) {
        items = onlyIds.map(id => ({ author_id: String(id), pixiv: /^\d+$/.test(String(id)) }));
      } else {
        try {
          const t = await api('/api/library/author-status-targets');
          items = (t && t.items) || [];
        } catch (e) {
          toast('读取全库作者失败: ' + e.message, 'err');
          return;
        }
      }
      const pixiv = items.filter(x => x.pixiv);
      const local = items.length - pixiv.length;
      if (!pixiv.length) {
        toast(retryMode ? '没有可重试的 Pixiv 作者' : '全库没有可联网核对的 Pixiv 作者', 'info');
        return;
      }
      if (!retryMode && !confirm(
        `将核对全库 ${pixiv.length} 位 Pixiv 作者的存续状态（含当前筛选外作者）。\n`
        + `本地作者 ${local} 位将跳过。\n\n`
        + '只更新存续状态；不改作者名、不移动文件夹、不改关注状态。')) return;
      _authorStatusBusy = true;
      try {
        await runWithProgress({
          key: 'author-status-refresh-all', host: '#op-progress-host',
          label: retryMode ? '重试失败作者状态' : '刷新全部作者状态', unit: '位',
          scanText: `正在核对 ${pixiv.length} 位作者…`,
          request: {
            run: async ({ report }) => {
              let ok = 0, skip = local, fail = 0, alive = 0, gone = 0;
              const failIds = [];
              for (let i = 0; i < pixiv.length; i += 1) {
                const id = String(pixiv[i].author_id);
                report({ stage: '正在核对', done: i, total: pixiv.length, current: id });
                try {
                  const r = await api('/api/library/author-status-refresh', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ author_id: id }),
                  });
                  if (r && r.status === 'ok') {
                    ok += 1;
                    if (r.author_status === 'alive') alive += 1;
                    else if (r.author_status === 'gone') gone += 1;
                  } else if (r && r.status === 'skipped') {
                    skip += 1;
                  } else {
                    fail += 1; failIds.push(id);
                  }
                } catch (e) { fail += 1; failIds.push(id); }
                report({ done: i + 1, total: pixiv.length, current: id });
              }
              return { ok, skip, fail, alive, gone, failIds, total: pixiv.length };
            },
            timeout: 900000,
          },
          onDone: (res) => {
            AUTHORS_STATUS_FAILED.clear();
            res.failIds.forEach(id => AUTHORS_STATUS_FAILED.add(id));
            const retry = document.getElementById('authors-refresh-status-failed');
            if (retry) {
              retry.hidden = !res.failIds.length;
              // 保留长短两套文案, 窄屏只显示短标签且带上失败数
              const n = res.failIds.length;
              // 窄屏只显示「重试(1)」: 全角括号+长文案会把 320px 一行撑溢出视口
              retry.innerHTML = `<span class="au-long">重试失败作者状态（${n}）</span>`
                + `<span class="au-short">重试(${n})</span>`;
              retry.setAttribute('aria-label', `重试失败作者状态（${n}）`);
              retry.title = `重试失败作者状态（${n}）`;
            }
            loadAuthors({ resetPage: false });
            authorsSyncFiltersUI();
            toast(`成功 ${res.ok} 位（活跃 ${res.alive} / 已注销 ${res.gone}），`
              + `跳过 ${res.skip} 位，失败 ${res.fail} 位`, res.fail ? 'err' : 'ok');
          },
          onError: (e) => toast('刷新全部作者状态失败: ' + e.message, 'err'),
        });
      } finally { _authorStatusBusy = false; }
    }

    function authorsOpenAdd() {
      openLibModal('添加作者', `
        <div class="lib-edit-form">
          <label>Pixiv 作者 ID、主页链接或本地作者名
            <input id="authors-add-input" type="text" spellcheck="false"
                   placeholder="例如 12345678、https://www.pixiv.net/en/users/12345678 或 本地画师名">
          </label>
          <div class="hint">Pixiv ID 会先规范十进制再去重；只接受 pixiv.net 的用户主页。本地作者可同名独立建档。</div>
          <div class="btn-row">
            <button class="btn accent" type="button" data-au-action="authorsSubmitAdd">添加</button>
            <button class="btn ghost" type="button" data-au-action="closeLibModal">取消</button>
          </div>
        </div>`);
    }

    async function authorsSubmitAdd() {
      const input = document.getElementById('authors-add-input');
      const raw = String((input && input.value) || '').trim();
      if (!raw) { toast('请输入作者 ID 或主页链接', 'err'); return; }
      const body = /^https?:\/\//i.test(raw) ? { url: raw } : { author_id: raw };
      try {
        const r = await api('/api/library/author-add', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (r && r.ok === false) throw new Error(r.error || '添加失败');
        const err = apiErr(r);
        if (err) throw new Error(err);
        toast(`已添加作者 ${r.author && r.author.name || raw}`, 'ok');
        closeLibModal();
        loadAuthors();
      } catch (e) { toast('添加作者失败: ' + e.message, 'err'); }
    }

    function authorsRunAction(act, trigger) {
      auCloseMenus();
      if (act === 'follow') { authorsBatchFollow(true); return; }
      if (act === 'unfollow') { authorsBatchFollow(false); return; }
      if (act === 'view-library') {
        const ids = authorsSelectedIds();
        if (!ids.length) { toast('请先勾选作者', 'info'); return; }
        libFilterByAuthors(ids, `已选 ${ids.length} 位作者（并集）`);
        return;
      }
      if (act === 'delete') { authorsDeleteSelected(); return; }
      if (act === 'refresh-all') { authorsRefreshAllStatus(); return; }
      if (act === 'refresh-all-follow') { authorsRefreshAllFollow(); return; }
      if (act === 'refresh-status-failed') {
        authorsRefreshAllStatus(Array.from(AUTHORS_STATUS_FAILED));
        return;
      }
      if (act === 'add') { authorsOpenAdd(); return; }
      if (act === 'dupes') { openAuthorDuplicates(); return; }
    }

    // 🔍 重复作者: 按规范化名字/曾用名分组，列出同名但不同 ID 的作者，逐组确认合并。
    // 只负责发现和引导；同名不等于同一人，绝不自动合并。
    async function openAuthorDuplicates() {
      await runWithProgress({
        key: 'author-duplicates', host: '#op-progress-host', label: '查找重复作者',
        scanText: '正在查找重复作者…',
        request: { run: () => api('/api/library/author-duplicates'), timeout: 30000 },
        onDone: (r) => {
          const groups = (r && r.groups) || [];
          duplicateGroups = groups;
          if (!groups.length) { toast('没有发现重复作者', 'ok'); return; }
          const body = groups.map((g, gi) => {
            const rows = g.items.map((it, i) => `<tr>
            <td>${esc(it.name)}</td>
            <td class="mono">${esc(it.author_id)}</td>
            <td>${it.is_pixiv ? 'pixiv' : '自定义'}</td>
            <td class="num">${it.count ?? 0}</td>
            <td>${(it.sources || []).map(s => `<span class="tag src-tag">${esc(sourceLabel(s))}</span>`).join(' ') || '—'}</td>
            <td><button class="btn ghost" data-au-action="mergeAuthorGroup" data-group="${gi}" data-index="${i}">合并到这位</button></td>
          </tr>`).join('');
            return `<div class="author-dup-group">
            <div class="author-dup-name">同名：${esc(g.name)}</div>
            <div class="table-wrap"><table class="table lib-list"><thead><tr>
              <th>作者名</th><th>ID</th><th>类型</th><th>作品数</th><th>来源</th><th>操作</th>
            </tr></thead><tbody>${rows}</tbody></table></div>
          </div>`;
          }).join('');
          openLibModal('🔍 重复作者（' + groups.length + ' 组）', `
          <div class="hint">同名/同别名不等于同一人。确认是同一人后，选一个目标，把组内其他条目合并过去；
            合并会迁移作品、曾用名和链接，并同步文件夹。</div>
          ${body}`, { lg: true });
        },
        onError: (e) => toast('读取重复作者失败: ' + e.message, 'err'),
      });
    }

    async function mergeAuthorGroup(gi, ti) {
      const g = (duplicateGroups || [])[gi];
      if (!g) return;
      const dst = g.items[ti];
      const srcs = g.items.filter(x => String(x.author_id) !== String(dst.author_id));
      if (!srcs.length) return;
      if (!confirm(`把这组里的其他 ${srcs.length} 条作者合并到「${dst.name}（${dst.author_id}）」？\n\n`
        + '同名不代表同一人，请确认。合并后源作者记录会删除，作品/曾用名/链接迁到目标。')) return;
      await runWithProgress({
        key: 'author-merge', host: '#op-progress-host', label: '合并作者', unit: '位',
        scanText: '正在合并作者…',
        request: {
          run: async ({ report }) => {
            let moved = 0, files = 0;
            for (let i = 0; i < srcs.length; i += 1) {
              const s = srcs[i];
              report({ stage: `正在合并到「${dst.name}」`, done: i,
                       total: srcs.length, current: s.name });
              const r = await api('/api/library/author-merge', { method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ src_id: s.author_id, dst_id: dst.author_id }) });
              const err = apiErr(r); if (err) throw new Error(err);
              moved += Number(r.artworks || 0);
              files += Number(r.files_gathered || 0);
              report({ done: i + 1, total: srcs.length, current: s.name });
            }
            return { moved, files, n: srcs.length };
          },
          timeout: 180000,
        },
        onDone: (res) => {
          toast(`已合并 ${res.n} 条作者，迁移 ${res.moved} 个作品`
            + (res.files ? `，${res.files} 个文件已归位` : ''), 'ok');
          closeLibModal();
          loadAuthors(); loadLibFacets(); loadLibrary();
        },
        onError: (e) => toast('合并失败: ' + e.message, 'err'),
      });
    }

    function selectFailed(ids) {
      AUTHORS_SEL.clear();
      ids.forEach(id => AUTHORS_SEL.add(id));
      authorsResetShiftAnchor();
      syncAuthorsSelectionUI();
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      // 作者管理页
      initAuthorsToolbarLayout();
      $('#authors-search-btn').addEventListener('click', () => {
        authorsResetShiftAnchor(); loadAuthors();
      });
      $('#authors-search-input').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { authorsResetShiftAnchor(); loadAuthors(); }
      });
      // 作者搜索框小叉叉: 清空文本后重新加载 (状态/来源筛选保留)
      attachInputClear($('#authors-search-input'), () => {
        authorsResetShiftAnchor(); loadAuthors();
      });
      ['#authors-f-status', '#authors-f-source'].forEach(sel => {
        $(sel).addEventListener('change', () => {
          authorsResetShiftAnchor(); loadAuthors();
        });
      });
      // 统一点击处理: 普通/Shift/键盘 Space 都走同一套勾选逻辑
      const authorsResult = $('#authors-result');
      if (authorsResult) {
        authorsResult.addEventListener('click', authorsPickClick);
        authorsResult.addEventListener('keydown', authorsPickKeydown);
      }
      document.addEventListener('change', e => {
        if (e.target.matches?.('[data-au-all]')) authorsToggleVisible(e.target.checked);
      });
      document.addEventListener('keydown', e => {
        if (e.key === 'Enter' && e.target.matches?.('[data-au-page-input]')) goAuthorsPageFromInput(e.target);
      });
      document.addEventListener('click', event => {
        const el = event.target.closest?.('[data-au-action]');
        if (!el || el.disabled) return;
        const d = el.dataset;
        switch (d.auAction) {
          case 'authorsClearFilters': return authorsClearFilters();
          case 'authorsClearSelection': return authorsClearSelection();
          case 'openAuthorDuplicates': return openAuthorDuplicates();
          case 'goAuthorsPage': return goAuthorsPage(Number(d.page));
          case 'libFilterByAuthor': return libFilterByAuthor(d.id, el);
          case 'bindAuthorPixiv': return bindAuthorPixiv(d.id, d.target);
          case 'openReconcile': return openReconcile(d.id);
          case 'refreshAuthor': return refreshAuthor(d.id);
          case 'showAuthorDetail': return showAuthorDetail(d.id);
          case 'editAuthor': return editAuthor(d.id);
          case 'sortAuthors': return sortAuthors(d.id);
          case 'authorsSubmitAdd': return authorsSubmitAdd();
          case 'closeLibModal': return closeLibModal();
          case 'mergeAuthorGroup': return mergeAuthorGroup(Number(d.group), Number(d.index));
        }
      });
    }

    return { loadAuthors, authorsSelectedIds, selectFailed, bind };
  }

  window.VixiqAuthorManagement = { create };
})();
