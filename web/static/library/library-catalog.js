(function () {
  'use strict';

  function create({
    $, api, toast, fmtSize, getState, renderWorksList, renderWorksGrid,
    renderImageList, renderImageGrid, decorateCartButtons, syncLibSelUI, pageSize = 60,
  }) {
    let statsSeq = 0;
    let libPage = 1;                 // 图库当前页码 (从 1 起)
    const LIB_PAGE_SIZE = pageSize;        // 每页固定张数 (网格/列表)
    let libCounts = { artworks: 0, images: 0 };

    let libTotal = 0, libPages = 0;  // 当前筛选下的总条数/总页数 (供分页栏)

    async function loadStats() {
      const seq = ++statsSeq;
      try {
        const s = await api('/api/library/stats');
        if (seq !== statsSeq) return;
        $('#lib-stats').innerHTML = `
          <div class="stat-card"><div class="num">${s.total_artworks ?? 0}</div><div class="lbl">作品</div></div>
          <div class="stat-card"><div class="num">${s.total_pages ?? 0}</div><div class="lbl">图片页</div></div>
          <div class="stat-card"><div class="num">${s.total_authors ?? 0}</div><div class="lbl">画师</div></div>
          <div class="stat-card"><div class="num">${fmtSize(s.disk_size_bytes)}</div><div class="lbl">磁盘占用</div></div>`;
        const miss = s.missing_metadata ?? 0;
        const hint = $('#lib-missing-hint');
        if (miss > 0) {
          hint.style.display = '';
          hint.textContent = `⚠ 有 ${miss} 个作品缺标题/标签/缩略图，点【🩺 一键自检】联网补齐（需已登录）。`;
        } else {
          hint.style.display = 'none';
        }
      } catch (e) {
        if (seq !== statsSeq) return;
        $('#lib-stats').innerHTML = '<div class="hint">统计读取失败。</div>';
      }
    }

    // 图片视图卡片用 _key=作品|页码 定位 (同一作品多张页也能精确点开对应大图)
    function _libMarkKeys(items) {
      const { libDataView } = getState();
      items.forEach(it => {
        it._key = libDataView === 'image'
          ? String(it.artwork_id) + '|' + (it.page_num == null ? 0 : it.page_num)
          : String(it.artwork_id);
      });
      return items;
    }

    function renderLibrary(items) {
      $('#lib-result')._lastItems = _libMarkKeys(items);
      // 设壁纸的选页弹窗要用原始 items (页清单/缩略图/尺寸都在里面)
      $('#lib-result')._rawItems = items;
      $('#lib-result').innerHTML = renderLibraryInner(items);
      decorateCartButtons($('#lib-result'));
    }

    function renderLibraryInner(items) {
      const { libDataView, libView } = getState();
      if (!items.length) return '<div class="hint">图库中没有匹配项。</div>';
      if (libDataView === 'image') {
        return libView === 'list' ? renderImageList(items) : renderImageGrid(items);
      }
      return libView === 'list' ? renderWorksList(items, true) : renderWorksGrid(items, true);
    }

    // 统一加载: 按当前筛选条件请求 /api/library/items
    // opts.resetPage=true (默认): 查询条件变化时回到第 1 页; 翻页调用传 {resetPage:false} 保留当前页
    let libReqSeq = 0;   // 请求竞态令牌: 快速连续搜索/筛选时旧响应不覆盖新结果
    async function loadLibrary(opts = {}) {
      const { libFilters, libOnlyAid, libDataView } = getState();
      if (opts.page != null) libPage = Math.max(1, opts.page | 0);
      else if (opts.resetPage !== false) libPage = 1;
      libFilters.q = $('#lib-search-input').value.trim();
      const mySeq = ++libReqSeq;
      const cont = $('#lib-result');
      // 静默刷新: 已有列表/网格内容时不清空(避免闪烁/跳滚动), 只在首次/空容器时显示「加载中」
      const hasList = !!(cont.querySelector('.lib-list, .cards, .card-grid, .table, .works-grid'));
      const silent = hasList && !opts.forceLoading;
      const prevScroll = window.scrollY;
      if (!silent) { cont.innerHTML = '<div class="hint">加载中…</div>'; cont._libSig = ''; }
      const p = new URLSearchParams();
      if (libOnlyAid) {
        // 特殊筛选「仅查看该作品」: 只按作品 ID 精确过滤, 其余条件(含 R18 默认隐藏)
        // 一律放空 —— 否则 R18 作品会被 r18='0' 挡掉, 达不到「只看这一个」的目的。
        p.set('only', libOnlyAid);
        p.set('r18', '');
      } else {
        p.set('q', libFilters.q);
        p.set('type', libFilters.type);
        p.set('status', libFilters.status || '');
        p.set('source', libFilters.source || '');
        p.set('r18', libFilters.r18);
        p.set('ai', libFilters.ai || '');   // AI 作品筛选: '' 全部 / '0' 非 AI / '2' 仅 AI
        p.set('author_id', libFilters.author);
        p.set('author_ids', (libFilters.authors || []).join(','));
        p.set('tag', libFilters.tag);
        p.set('tag_category', libFilters.tagCategory || '');
        p.set('missing', libFilters.missing ? '1' : '');
        p.set('file_missing', libFilters.missingMode === 'file' ? '1' : '');
        p.set('deleted', libFilters.missingMode === 'deleted' ? '1' : '');
        p.set('sort', libFilters.sort);
        p.set('order', libFilters.order);
      }
      p.set('view', libDataView);
      p.set('limit', LIB_PAGE_SIZE);
      try {
        let page = libPage;
        let r, pages;
        for (;;) {
          p.set('offset', (page - 1) * LIB_PAGE_SIZE);
          r = await api('/api/library/items?' + p.toString());
          if (mySeq !== libReqSeq) return;
          pages = Math.max(1, Math.ceil((r.total ?? 0) / LIB_PAGE_SIZE));
          if (page <= pages || !r.total) break;
          // 删除后末页可能消失。用相同筛选补查，每次只向前回退，期间不提交空页。
          page = pages;
        }
        const items = r.items || [];
        libTotal = r.total ?? 0;
        libPages = pages;
        libPage = Math.min(page, pages);
        libCounts = r.counts || { artworks: libDataView === 'artwork' ? libTotal : 0, images: libDataView === 'image' ? libTotal : 0 };
        renderLibPagers();
        // 重画判据 = **渲染指纹**(数据载荷 + 打码态 + 视图模式), 只要影响"画出来长什么样"的
        // 输入有一个变了就必须重画。
        // 的坑: 以前指纹里只有数据载荷, 关掉安全模式后数据一个字没变
        //   → 判定"没变" → 不重画 → 打码的图还是打码, 用户以为刷新按钮坏了, 得靠
        //   "清空筛选再选回来"硬把载荷刷变才生效。所以 safemode 必须进指纹。
        // 同时: 手动点刷新 / 切换打码等**显式动作**一律 force, 用户点了就该看见重画。
        const sig = _libRenderSig(items);
        if (opts.force || sig !== cont._libSig) {
          cont._libSig = sig;
          renderLibrary(items);
        } else {
          cont._lastItems = _libMarkKeys(items);   // 数据没变, 只换引用, 不动 DOM
        }
        syncLibSelUI();
        if (silent) window.scrollTo(0, prevScroll);
      } catch (e) {
        if (mySeq !== libReqSeq) return;
        if (!silent) cont.innerHTML = '<div class="hint">加载失败。</div>';
        else toast('刷新失败: ' + e.message, 'err');
      }
    }

    // 图库「渲染指纹」: 把**所有影响渲染的输入**拼成一个串。
    // ⚠ 以后新增任何"会改变卡片长什么样"的全局开关(打码态、视图模式、标签显示…),
    //    都要加进这里 —— 漏一个就会出现"数据没变 → 不重画 → 用户看到旧样子"的假 bug
    //    (2026-09-17 安全模式切换就是这么中招的)。冒烟 T101 盯着这条不变量。
    function _libRenderSig(items) {
      const { libDataView, libView, safemode } = getState();
      return (safemode ? 'sm1' : 'sm0') + '|' + libDataView + '|' + libView + '|'
             + JSON.stringify(items);
    }

    // ---- 图库分页栏 (顶部/底部同步渲染): 首页/上一页/页码输入/下一页/尾页 ----
    function renderLibPagers() {
      const inner = `<span class="pager-total">共 ${libCounts.artworks} 个作品 · ${libCounts.images} 张图片</span>
          <button class="btn ghost" data-lib-page="1" ${libPage <= 1 ? 'disabled' : ''} title="首页">«</button>
          <button class="btn ghost" data-lib-page="${libPage - 1}" ${libPage <= 1 ? 'disabled' : ''} title="上一页">‹</button>
          <span class="pager-info">第
            <input class="lib-page-input" type="number" min="1" max="${libPages}" value="${libPage}"> / ${libPages} 页
          </span>
          <button class="btn ghost" data-lib-page="${libPage + 1}" ${libPage >= libPages ? 'disabled' : ''} title="下一页">›</button>
          <button class="btn ghost" data-lib-page="${libPages}" ${libPage >= libPages ? 'disabled' : ''} title="尾页">»</button>`;
      // 顶部只更新分页内容容器, 右端菜单按钮保持同一个 DOM (不丢焦点)
      const top = $('#lib-pager-top .pager-inner');
      if (top) top.innerHTML = inner;
      else $('#lib-pager-top').innerHTML = `<div class="pager-inner">${inner}</div>`;
      $('#lib-pager-bottom').innerHTML = `<div class="pager-inner">${inner}</div>`;
    }

    function goLibPage(n) {
      n = Math.min(Math.max(1, n | 0), libPages || 1);
      if (n === libPage) return;
      libPage = n;
      loadLibrary({ resetPage: false });
      $('#lib-result').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    function goLibPageFromInput(input) {
      const n = parseInt(input.value, 10);
      if (Number.isFinite(n)) goLibPage(n);
      else input.value = libPage;
    }

    for (const pager of [$('#lib-pager-top'), $('#lib-pager-bottom')]) {
      pager.addEventListener('click', event => {
        const button = event.target.closest('[data-lib-page]');
        if (button && !button.disabled) goLibPage(Number(button.dataset.libPage));
      });
      pager.addEventListener('keydown', event => {
        if (event.key === 'Enter' && event.target.matches('.lib-page-input')) goLibPageFromInput(event.target);
      });
    }

    function getPageInfo() {
      return { page: libPage, pages: libPages, total: libTotal, counts: { ...libCounts } };
    }
    return { loadLibrary, loadStats, renderLibraryInner, getPageInfo };
  }

  window.VixiqLibraryCatalog = { create };
})();
