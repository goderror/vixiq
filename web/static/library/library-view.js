(function () {
  'use strict';

  function create({
    $, $$, api, toast, esc, esq, sourceLabel, hiddenSourceSet, customSources, switchTab,
    attachInputClear, decorateCartButtons, clearSelection, loadLibrary, getPageInfo, renderLibraryInner,
  }) {
    let gfCollapseMoreFilters = null;
    let libView = 'grid';            // 图库视图模式: grid 网格 / list 列表
    let libDataView = 'artwork';     // 图库数据粒度: artwork 作品视图(一个作品一卡) / image 图片视图(一张图一卡)

    // 图库默认只显示非 R18 (r18='0'), 需看全部/仅 R18 时可手动切换下拉 (安全模式无关, 始终生效)
    // 默认排序 sort='updated' (按修改时间): 刚入库(pages 变动会 bump updated_at)或刚改动的作品都排最前
    let libFilters = { q: '', type: '', status: '', source: '', r18: '0', ai: '', author: '', authors: [], tag: '', tagCategory: '', missing: false, missingMode: '', sort: 'updated', order: 'desc' };

    // 「仅查看该作品」特殊筛选  精确 ID 过滤 + 图片视图平铺, 可整体撤销
    let libOnlyAid = null;           // 当前正在单独查看的作品 ID (null=未启用)
    let libOnlyPrev = null;          // 启用前的快照 (筛选/视图/页码/搜索词/滚动位置), 撤销时还原

    // 统计项点击 → 图库对应筛选。除目标条件外一律放空 (含 R18),
    // 保证图库结果与统计口径一致; 作者/标签同时同步到下拉候选框。
    function statsJumpToLibrary(kind, value) {
      if (libOnlyAid) { libOnlyAid = null; libOnlyPrev = null; renderOnlyBanner(); _paintLibViewToggles(); }
      libFilters = { q: '', type: '', status: '', source: '', r18: '', ai: '', author: '',
                     tag: '', tagCategory: '', missing: false, missingMode: '',
                     sort: 'updated', order: 'desc' };
      const search = $('#lib-search-input');
      if (search) search.value = '';
      ['#lib-f-type', '#lib-f-status', '#lib-f-source', '#lib-f-tagcat'].forEach(sel => {
        const el = $(sel); if (el) el.value = '';
      });
      const sortEl = $('#lib-f-sort'); if (sortEl) sortEl.value = 'updated';
      const r18El = $('#lib-f-r18'); if (r18El) r18El.value = '';
      const aiEl = $('#lib-f-ai'); if (aiEl) aiEl.value = '';
      const anomalyEl = $('#lib-f-anomaly'); if (anomalyEl) anomalyEl.value = '';
      if (comboAuthor) comboAuthor.clear();
      if (comboTag) comboTag.clear();
      syncLibOrderButton();
      if (gfCollapseMoreFilters) gfCollapseMoreFilters();

      if (kind === 'source') { libFilters.source = value; $('#lib-f-source').value = value; }
      else if (kind === 'status') { libFilters.status = value; $('#lib-f-status').value = value; }
      else if (kind === 'type') { libFilters.type = String(value); $('#lib-f-type').value = String(value); }
      else if (kind === 'r18') { libFilters.r18 = String(value); $('#lib-f-r18').value = String(value); }
      else if (kind === 'tag') {
        libFilters.tag = value;
        if (comboTag) comboTag.setByValue(value);
      } else if (kind === 'author') {
        libFilters.author = value;
        if (comboAuthor) comboAuthor.setByValue(value);
      } else {
        return;
      }
      switchTab('library');
    }

    // 📚 查看该作者库内的图片:
    //   以前点作者名是跳「查询」页去 pixiv 搜 —— 但常看的往往是自己库里存了什么。
    //   现在改成: 切到图库页 + 按该作者精确筛选, 并清掉会挡住其作品的筛选条件。
    //   第二参传元素(this, 读 data-name) 或直接传名字字符串 —— 名字里的引号走 data 属性, 不会破坏 onclick。
    function libFilterByAuthor(authorId, elOrName) {
      const aid = String(authorId || '').trim();
      if (!aid) return;
      const label = (typeof elOrName === 'string'
        ? elOrName.trim()
        : ((elOrName && elOrName.dataset && elOrName.dataset.name) || '').trim()) || aid;
      switchTab('library');
      libFilters.author = aid;
      libFilters.authors = [];
      libFilters.missing = false;
      libFilters.missingMode = '';
      libFilters.source = ''; libFilters.type = ''; libFilters.tag = ''; libFilters.ai = '';
      const anomalySel = $('#lib-f-anomaly');
      if (anomalySel) anomalySel.value = '';
      ['#lib-f-source', '#lib-f-type', '#lib-f-ai']
        .forEach(id => { const el2 = $(id); if (el2) el2.value = ''; });
      // 清空搜索框 + 标签框, 并把作者框回填成这位作者 —— 全部走 combo 自己的方法,
      // **不能派发假 input 事件**: input 事件是下拉面板的展开触发器, 会一并把
      // 作者/标签两个下拉框弹开 (「点作者名会自动跳出两个下拉框」)。
      if (comboTag) comboTag.clear();
      const tagEl = $('#lib-f-tag-input');
      if (tagEl) { tagEl.value = ''; if (tagEl._clearSync) tagEl._clearSync(); }
      const q = $('#lib-search-input');
      if (q) { q.value = ''; if (q._clearSync) q._clearSync(); }
      if (comboAuthor) comboAuthor.setByValue(aid, label);
      const ai = $('#lib-f-author-input');
      if (ai) { ai.value = label; if (ai._clearSync) ai._clearSync(); }
      libDataView = 'artwork';
      _paintLibViewToggles();
      clearSelection();
      loadLibrary({ resetPage: true }).then(() => {
        // 库里有作品才提示"筛出来了"; 没有则如实说没有
        const items = ($('#lib-result')._lastItems || []);
        if (items.length) toast(`已在图库筛选出「${label}」的作品 ${getPageInfo().total} 个`, 'ok');
        else toast(`库里没有「${label}」的作品`, 'info');
      });
    };

    // 多位作者的并集筛选: 作者管理批量「查看库内作品」用; 单作者入口保持不变。
    function libFilterByAuthors(authorIds, label) {
      const ids = Array.from(new Set((authorIds || []).map(x => String(x || '').trim())
        .filter(Boolean)));
      if (!ids.length) return;
      switchTab('library');
      libFilters.author = '';
      libFilters.authors = ids;
      libFilters.missing = false;
      libFilters.missingMode = '';
      libFilters.source = ''; libFilters.type = ''; libFilters.tag = ''; libFilters.ai = '';
      const anomalySel = $('#lib-f-anomaly');
      if (anomalySel) anomalySel.value = '';
      ['#lib-f-source', '#lib-f-type', '#lib-f-ai']
        .forEach(id => { const el2 = $(id); if (el2) el2.value = ''; });
      if (comboTag) comboTag.clear();
      const tagEl = $('#lib-f-tag-input');
      if (tagEl) { tagEl.value = ''; if (tagEl._clearSync) tagEl._clearSync(); }
      const q = $('#lib-search-input');
      if (q) { q.value = ''; if (q._clearSync) q._clearSync(); }
      if (comboAuthor) comboAuthor.clear();
      const ai = $('#lib-f-author-input');
      if (ai) {
        ai.value = label || `已选 ${ids.length} 位作者（并集）`;
        if (ai._clearSync) ai._clearSync();
      }
      libDataView = 'artwork';
      _paintLibViewToggles();
      clearSelection();
      loadLibrary({ resetPage: true }).then(() => {
        toast(`已按 ${ids.length} 位作者的作品并集筛选，共 ${getPageInfo().total} 个作品`, 'ok');
      });
    };

    function setLibView(view) {
      libView = view;
      $$('#lib-view-toggle .view-btn').forEach(b => b.classList.toggle('active', b.dataset.view === view));
      const items = $('#lib-result')._lastItems;
      if (items) {
        // 与 libDataView 联动的正确渲染 (图片视图也走 renderImageGrid/List, 不再误渲染成作品卡)
        $('#lib-result').innerHTML = renderLibraryInner(items);
        decorateCartButtons($('#lib-result'));
      }
    }

    // 作品/图片 数据粒度切换 (重新请求, 回第 1 页)
    function setLibDataView(view) {
      if (view === libDataView) return;
      libDataView = view;
      // 两视图选中粒度不同 (作品 vs 单张图片), 切换时清空, 避免主键语义串味导致误删
      clearSelection();
      $$('#lib-data-toggle .view-btn').forEach(b => b.classList.toggle('active', b.dataset.view === view));
      loadLibrary();
    }

    // 异常筛选 (缺元数据 / 缺失文件 / 已失效) 是互斥单选: 用一个下拉承载,
    // 与类型/状态/来源等条件叠加。点「全部」= 取消异常筛选。
    function setLibMissingMode(mode) {
      mode = mode || '';
      libFilters.missingMode = mode;
      libFilters.missing = mode === 'metadata';
      const sel = $('#lib-f-anomaly');
      if (sel && sel.value !== mode) sel.value = mode;
      loadLibrary();
    }

    // 从操作记录 / 自检可疑项点进来: 跳到图库并按该作品定位。
    // 会先清掉可能把目标筛掉的筛选(缺元数据/缺失文件/已删除/来源/类型/作者/标签), 保证一定看得到。
    // 注意 R18 筛选**不动**(那是安全默认): 目标若是 R18 又开着「仅非R18」, 如实提示而不是悄悄改筛选。
    async function libFocusArtwork(aid) {
      aid = String(aid || '').trim();
      if (!aid) return;
      switchTab('library');
      libFilters.missing = false;
      libFilters.missingMode = '';
      libFilters.source = ''; libFilters.type = ''; libFilters.author = ''; libFilters.tag = '';
      libFilters.authors = [];
      libFilters.tagCategory = '';
      ['#lib-f-source', '#lib-f-type', '#lib-f-anomaly', '#lib-f-tagcat'].forEach(id => { const el = $(id); if (el) el.value = ''; });
      ['#lib-f-author-input', '#lib-f-tag-input'].forEach(id => { const el = $(id); if (el) el.value = ''; });
      const q = $('#lib-search-input');
      if (q) q.value = aid;
      libDataView = 'artwork';
      await loadLibrary({ resetPage: true });
      const items = ($('#lib-result')._lastItems || []);
      if (items.some(x => String(x.artwork_id) === aid)) toast('已在图库定位 ' + aid, 'ok');
      else toast('没找到 ' + aid + '：可能被 R18 等筛选挡住，或作品已不在库中', 'err');
    };

    // ===== 👁️ 仅查看该作品 (特殊筛选, 2026-09-16) =====
    // 进入: 记录当前筛选/视图/页码/滚动位置快照 → 精确 ID 过滤 → 切图片视图网格平铺。
    // 撤销: 完整还原快照 → 回到作品视图 → 滚动定位到该作品并闪烁高亮。
    function _paintLibViewToggles() {
      $$('#lib-view-toggle .view-btn').forEach(b => b.classList.toggle('active', b.dataset.view === libView));
      $$('#lib-data-toggle .view-btn').forEach(b => b.classList.toggle('active', b.dataset.view === libDataView));
    }

    function renderOnlyBanner() {
      const el = $('#lib-only-banner');
      if (!el) return;
      if (!libOnlyAid) { el.hidden = true; el.innerHTML = ''; return; }
      el.hidden = false;
      el.innerHTML = `<span class="only-banner-txt">👁️ 特殊筛选：<b>仅查看作品 #${esc(libOnlyAid)}</b>
          　（图片视图平铺 · 已暂时忽略其他筛选条件）</span>
        <button class="btn ghost" data-only-clear title="撤销特殊筛选，回到作品视图并定位到该作品">↩ 撤销，返回全部作品</button>`;
    }

    async function libOnlyThisWork(aid) {
      aid = String(aid || '').trim();
      if (!aid) return;
      if (libOnlyAid === aid) { toast('已在仅查看该作品', 'ok'); return; }
      if (!libOnlyAid) {
        // 只在首次进入时记录快照 (重复点别的作品不覆盖, 保证撤销回最初状态)
        libOnlyPrev = {
          filters: Object.assign({}, libFilters),
          dataView: libDataView, view: libView, page: getPageInfo().page,
          search: $('#lib-search-input').value,
          scrollY: window.scrollY,
        };
      }
      libOnlyAid = aid;
      clearSelection();
      libDataView = 'image';   // 图片视图
      libView = 'grid';        // 网格平铺
      _paintLibViewToggles();
      renderOnlyBanner();
      await loadLibrary({ forceLoading: true });
      // 滚到横幅 (撤销按钮) 位置 —— 页面真实滚动容器是 main, window.scrollTo 无效
      const banner = $('#lib-only-banner');
      if (banner) banner.scrollIntoView({ block: 'start' });
    }

    async function libOnlyClear() {
      if (!libOnlyAid) return;
      const prev = libOnlyPrev || {};
      const aid = libOnlyAid;
      libOnlyAid = null; libOnlyPrev = null;
      // 还原筛选与视图 (快照缺失时退化为作品视图第 1 页)
      if (prev.filters) libFilters = Object.assign({}, prev.filters);
      if (typeof prev.search === 'string') $('#lib-search-input').value = prev.search;
      renderTagCatSelect();
      if (comboTag) comboTag.setByValue(libFilters.tag || '');
      libDataView = prev.dataView || 'artwork';
      libView = prev.view || 'grid';
      clearSelection();
      _paintLibViewToggles();
      renderOnlyBanner();
      await loadLibrary({ page: prev.page || 1 });
      flashLibCard(aid);
    }

    // 定位到指定作品卡/行并短暂闪烁高亮 (撤销特殊筛选后「回到刚才的位置」)
    function flashLibCard(aid) {
      const el = $(`#lib-result [data-key="${String(aid).replace(/"/g, '')}"]`);
      if (!el) return;
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.add('lib-flash');
      setTimeout(() => el.classList.remove('lib-flash'), 2400);
    }

    // ---- 可搜索下拉 (作者/标签筛选): 输入关键词过滤, 点击选中 ----
    const facetData = { authors: [], tags: [], sources: [], tagCats: [] };

    function makeCombo(input, list, { itemsRef, onPick, digitAsId }) {
      let pickedValue = '', pickedLabel = '';

      function render(forceShow) {
        const q = input.value.trim().toLowerCase();
        // 已选中时输入框显示的是标签名, 不把它当过滤词 (聚焦时才开始新过滤)
        let rows = itemsRef();
        if (q && document.activeElement === input) {
          // 过滤同时匹配主标签/曾用名(别名)/ID (作者改名后输入旧昵称能搜到, 输入作者ID也能筛)
          rows = rows.filter(r => {
            if (r.label.toLowerCase().includes(q)) return true;
            if (String(r.value).toLowerCase().includes(q)) return true;
            return Array.isArray(r.aliases) && r.aliases.some(x => String(x).toLowerCase().includes(q));
          });
        }
        let html = '';
        if (!q) html += `<div class="combo-item all" data-value=""><span>${input.placeholder ? '✕ 全部（清除筛选）' : '✕ 全部'}</span></div>`;
        // 作者筛选: 纯数字输入且没有 ID 完全匹配的作者 → 直接按作者ID精确筛选
        if (digitAsId && q && /^\d+$/.test(q) && !rows.some(r => String(r.value) === q)) {
          html += `<div class="combo-item" data-value="${q}" data-label="#${q}"><span class="c-label">#${q}（按作者ID精确筛选）</span></div>`;
        }
        const shown = rows.slice(0, 80);
        html += shown.map(r => {
          const sub = (r.aliases && r.aliases.length)
            ? `<div class="c-alias">曾用名：${r.aliases.map(esc).join('、')}</div>` : '';
          return `<div class="combo-item${r.value === pickedValue ? ' active' : ''}" data-value="${esc(r.value)}" data-label="${esc(r.label)}"><span class="c-label">${esc(r.label)}${sub}</span><span class="c-count">${r.count}</span></div>`;
        }).join('');
        if (rows.length > shown.length) html += `<div class="combo-empty">…继续输入关键词缩小范围 (共 ${rows.length} 条)</div>`;
        if (q && !rows.length) html = `<div class="combo-empty">无匹配「${esc(input.value.trim())}」</div>`;
        list.innerHTML = html;
        if (forceShow) list.classList.add('open');
      }

      function open() { render(true); }
      function close() { list.classList.remove('open'); }

      input.addEventListener('focus', () => { input.select(); open(); });
      input.addEventListener('click', open);
      input.addEventListener('input', () => render(true));
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { close(); input.blur(); }
        else if (e.key === 'Enter') {
          const first = list.querySelector('.combo-item:not(.all)') || list.querySelector('.combo-item');
          if (first) pick(first.dataset.value || '', first.dataset.label || '');
        }
      });
      input.addEventListener('blur', () => {
        setTimeout(close, 120);
        // 输入框被清空 → 取消筛选; 失焦时恢复显示已选项标签
        if (!input.value.trim() && pickedValue) { pickedValue = ''; pickedLabel = ''; onPick('', ''); }
        else if (pickedValue) input.value = pickedLabel;
      });
      // mousedown 早于 blur: 点选项先取值 (preventDefault 阻止输入框失焦);
      // click 兜底 (键盘/合成事件场景), 用标志防重复触发
      let mousedownPicked = false;
      list.addEventListener('mousedown', (e) => {
        const it = e.target.closest('.combo-item');
        if (!it) return;
        e.preventDefault();
        mousedownPicked = true;
        pick(it.dataset.value || '', it.dataset.label || '');
        setTimeout(() => { mousedownPicked = false; }, 0);
      });
      list.addEventListener('click', (e) => {
        const it = e.target.closest('.combo-item');
        if (!it || mousedownPicked) return;
        pick(it.dataset.value || '', it.dataset.label || '');
      });
      document.addEventListener('click', (e) => {
        if (!list.contains(e.target) && e.target !== input) close();
      });

      function pick(value, label) {
        pickedValue = value; pickedLabel = value ? label : '';
        input.value = pickedLabel;
        close(); input.blur();
        onPick(value, label);
      }

      return {
        /** 按值回填显示 (筛选状态恢复/外部设置时用)。fallbackLabel: 选项列表里查不到时显示什么 */
        setByValue(value, fallbackLabel) {
          const hit = itemsRef().find(r => String(r.value) === String(value));
          pickedValue = value || '';
          pickedLabel = hit ? hit.label : (value ? (fallbackLabel || '') : '');
          input.value = pickedLabel;
        },
        clear() { pickedValue = ''; pickedLabel = ''; input.value = ''; },
      };
    }

    let comboAuthor = null, comboTag = null;

    // 标签类别下拉: 选项来自工作台的 tag_categories; 当前值失效时回落到「全部」
    function renderTagCatSelect() {
      const sel = $('#lib-f-tagcat');
      if (!sel) return;
      const cats = (facetData && facetData.tagCats) || [];
      const cur = libFilters.tagCategory || '';
      sel.innerHTML = '<option value="">标签类别: 全部</option>' + cats.map(c =>
        `<option value="${esc(c.category_id)}">${esc(c.name)}</option>`).join('');
      const valid = cats.some(c => c.category_id === cur);
      sel.value = valid ? cur : '';
      if (!valid) libFilters.tagCategory = '';
    }

    function initCombos() {
      if (comboAuthor) return;
      comboAuthor = makeCombo($('#lib-f-author-input'), $('#lib-f-author-list'), {
        itemsRef: () => facetData.authors.map(a => ({ value: a.author_id, label: a.name, count: a.count, aliases: a.aliases || [] })),
        onPick: (v) => { libFilters.author = v; loadLibrary(); },
        digitAsId: true,  // 输入纯数字作者ID可直接精确筛选
      });
      comboTag = makeCombo($('#lib-f-tag-input'), $('#lib-f-tag-list'), {
        // 选了标签类别后，标签候选只显示该类别下的标签
        itemsRef: () => facetData.tags
          .filter(t => !libFilters.tagCategory
                    || (t.categories || []).includes(libFilters.tagCategory))
          .map(t => ({ value: t.tag_name, label: t.tag_name, count: t.count })),
        onPick: (v) => {
          libFilters.tag = v;
          // 选具体标签时联动类别: 当前类别已包含该标签就不动，否则切到它的第一个真实类别
          if (v) {
            const t = facetData.tags.find(x => x.tag_name === v);
            const cats = (t && t.categories) || [];
            if (!libFilters.tagCategory || !cats.includes(libFilters.tagCategory)) {
              const cid = cats.find(c => c !== 'uncategorized') || '';
              if (cid) { libFilters.tagCategory = cid; renderTagCatSelect(); }
            }
          }
          loadLibrary();
        },
      });
      // 输入框右侧清空小叉叉: 有内容时显示, 点击清空并取消对应筛选
      attachInputClear($('#lib-f-author-input'), () => { libFilters.author = ''; loadLibrary(); });
      attachInputClear($('#lib-f-tag-input'), () => { libFilters.tag = ''; loadLibrary(); });
      const catSel = $('#lib-f-tagcat');
      if (catSel) {
        catSel.addEventListener('change', (e) => {
          libFilters.tagCategory = e.target.value;
          libFilters.tag = '';
          if (comboTag) comboTag.clear();
          loadLibrary();
        });
      }
    }

    let facetSeq = 0;
    async function loadLibFacets() {
      const seq = ++facetSeq;
      try {
        const [f, c] = await Promise.all([
          api('/api/library/facets'),
          api('/api/tags/categories').catch(() => ({ items: [] })),
        ]);
        if (seq !== facetSeq) return;
        Object.assign(facetData, { authors: f.authors || [], tags: f.tags || [],
                      sources: f.sources || [],
                      tagCats: (c && c.items) || [] });
        rebuildSourceFilters(f.sources || []);
        initCombos();
        renderTagCatSelect();
        // 按当前筛选状态回填显示, 切页/刷新不丢已选作者/标签
        comboAuthor.setByValue(libFilters.author || '');
        comboTag.setByValue(libFilters.tag || '');
      } catch (e) { /* 静默 */ }
    }

    // 用 DB 实际来源(含自定义)重建图库+作者管理两个来源下拉; 保留当前选中值
    function rebuildSourceFilters(dbSources) {
      const merged = [];
      const seen = new Set();
      const add = (s) => { if (s && !seen.has(s)) { seen.add(s); merged.push(s); } };
      const hidden = hiddenSourceSet();
      // 预设(去 other, 可被「来源管理」隐藏) + DB 实际来源 + 自定义来源 → 最后固定追加「未知来源(other)」在底部
      [['pixiv','pixiv'],['danbooru','danbooru'],['twitter','X（推特）'],['bilibili','bilibili'],['ggac','GGAC']]
        .forEach(([v, t]) => { if (!hidden.has(v)) add(v); });
      (dbSources || []).forEach(d => { if (d.source !== 'other') add(d.source); });
      customSources().forEach(s => { if (s !== 'other') add(s); });
      add('other');
      const opts = merged.map(v => `<option value="${esq(v)}">${esc(sourceLabel(v))}</option>`).join('');
      ['#lib-f-source', '#authors-f-source'].forEach(selId => {
        const sel = $(selId);
        if (!sel) return;
        const cur = sel.value;
        sel.innerHTML = `<option value="">来源: 全部</option>` + opts;
        if (cur) sel.value = cur;
      });
    }

    async function searchLibrary() { loadLibrary(); }

    // 📋 重置筛选 = 恢复默认条件 (R18 回到「非 R18」)
    // 排序按钮的箭头/文字分开放: 窄屏只留箭头, 无障碍名称仍完整。
    function syncLibOrderButton() {
      const btn = $('#lib-f-order');
      if (!btn) return;
      const desc = libFilters.order !== 'asc';
      const arrow = btn.querySelector('.gf-arrow');
      const word = btn.querySelector('.gf-order-word');
      if (arrow) arrow.textContent = desc ? '↓' : '↑';
      if (word) word.textContent = desc ? '降序' : '升序';
      btn.setAttribute('aria-label',
        desc ? '当前为降序，切换为升序' : '当前为升序，切换为降序');
      btn.title = desc ? '当前为降序，点击切换为升序' : '当前为升序，点击切换为降序';
    }

    // 图库筛选栏: 桌面两行; 窄屏把标签类别和作品筛选收进「更多筛选」面板。
    function initGalleryFilterLayout() {
      const bar = $('#lib-filters');
      if (!bar || bar.dataset.gfLayout === '1') return;
      bar.dataset.gfLayout = '1';
      const more = $('#lib-more-filters');
      const panel = $('#lib-more-panel');
      const facets = $('#lib-facet-controls');
      const tagCat = $('#lib-f-tagcat');
      const tagQuery = bar.querySelector('.gf-tag-query');
      const facetBand = bar.querySelector('.gf-band-facets');
      if (!more || !panel || !facets || !tagCat || !tagQuery || !facetBand) return;
      const mq = window.matchMedia('(max-width: 980px)');
      let compact = false;

      function activeFilterCount() {
        const defaults = {
          '#lib-f-type': '', '#lib-f-status': '', '#lib-f-source': '',
          '#lib-f-anomaly': '', '#lib-f-r18': '0', '#lib-f-ai': '',
        };
        let n = 0;
        Object.keys(defaults).forEach(sel => {
          const el = $(sel);
          if (el && el.value !== defaults[sel]) n += 1;
        });
        if (tagCat.value) n += 1;
        return n;
      }

      function paintMore() {
        const n = activeFilterCount();
        const open = !panel.hidden;
        const base = open ? '收起筛选' : '更多筛选';
        more.textContent = base;
        more.dataset.active = n > 0 ? 'true' : 'false';
        more.setAttribute('aria-expanded', open ? 'true' : 'false');
        more.setAttribute('aria-label', n ? `${base}，已启用 ${n} 项` : base);
      }

      function applyLayout(nextCompact) {
        compact = nextCompact;
        panel.hidden = true;
        if (compact) {
          more.hidden = false;
          panel.append(tagCat, facets);
        } else {
          more.hidden = true;
          tagQuery.insertBefore(tagCat, tagQuery.firstChild);
          facetBand.append(facets);
        }
        paintMore();
      }

      more.addEventListener('click', () => {
        if (!compact) return;
        panel.hidden = !panel.hidden;
        paintMore();
        if (!panel.hidden) {
          const first = panel.querySelector('select, input, button');
          if (first) first.focus();
        }
      });
      panel.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        panel.hidden = true;
        paintMore();
        more.focus();
      });
      bar.addEventListener('change', paintMore);
      bar.addEventListener('input', paintMore);
      mq.addEventListener('change', (e) => applyLayout(e.matches));
      gfCollapseMoreFilters = () => {
        panel.hidden = true;
        paintMore();
      };
      applyLayout(mq.matches);
    }

    // 📋 全部作品 = 重置全部筛选 (关键字/类型/R18/作者/标签/缺元数据/排序) 回完整列表。
    // 之前只是重新 loadLibrary, libFilters 里残留的作者/标签筛选清不掉, 导致"选了作者后回不去"。
    async function loadLibraryRecent() {
      // 重置同时退出「仅查看该作品」特殊筛选 (否则列表仍被 only 过滤住)
      if (libOnlyAid) { libOnlyAid = null; libOnlyPrev = null; renderOnlyBanner(); _paintLibViewToggles(); }
      libFilters = { q: '', type: '', status: '', source: '', r18: '0', ai: '', author: '', tag: '', tagCategory: '', missing: false, missingMode: '', sort: 'updated', order: 'desc' };
      $('#lib-search-input').value = '';
      ['#lib-f-type', '#lib-f-status', '#lib-f-source', '#lib-f-tagcat'].forEach(sel => { $(sel).value = ''; });
      $('#lib-f-sort').value = 'updated';   // 默认排序: 按修改时间 (2026-09-16 默认)
      $('#lib-f-r18').value = '0';   // 默认非 R18
      $('#lib-f-ai').value = '';     // 默认 AI: 全部 (不隐藏任何作品)
      if (comboAuthor) comboAuthor.clear();
      if (comboTag) comboTag.clear();
      $('#lib-f-anomaly').value = '';
      syncLibOrderButton();
      if (gfCollapseMoreFilters) gfCollapseMoreFilters();
      loadLibrary();
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      $('#lib-only-banner').addEventListener('click', e => {
        if (e.target.closest('[data-only-clear]')) libOnlyClear();
      });
      $('#lib-search-btn').addEventListener('click', searchLibrary);
      $('#lib-search-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') searchLibrary(); });
      // 图库搜索框小叉叉: 清空文本并回到第 1 页 (等同全部作品)
      attachInputClear($('#lib-search-input'), () => loadLibrary());
      $('#lib-recent-btn').addEventListener('click', loadLibraryRecent);
      initGalleryFilterLayout();
      $$('#lib-view-toggle .view-btn').forEach(b => b.addEventListener('click', () => setLibView(b.dataset.view)));
      $$('#lib-data-toggle .view-btn').forEach(b => b.addEventListener('click', () => setLibDataView(b.dataset.view)));

      // 图库筛选 / 排序 / 批量操作
      ['#lib-f-type', '#lib-f-status', '#lib-f-source', '#lib-f-r18', '#lib-f-ai', '#lib-f-sort'].forEach(sel => {
        $(sel).addEventListener('change', (e) => {
          const map = { '#lib-f-type': 'type', '#lib-f-status': 'status', '#lib-f-source': 'source', '#lib-f-r18': 'r18', '#lib-f-ai': 'ai', '#lib-f-sort': 'sort' };
          libFilters[map[sel]] = e.target.value;
          loadLibrary();
        });
      });
      // 启动时把排序下拉同步为**真实状态** (HTML 里的 selected 只是初始显示;
      // 曾出现 HTML 默认项与 libFilters.sort 不一致 → 下拉显示「按入库」实际按「修改时间」查询)
      $('#lib-f-sort').value = libFilters.sort;
      syncLibOrderButton();
      $('#lib-f-order').addEventListener('click', () => {
        libFilters.order = libFilters.order === 'desc' ? 'asc' : 'desc';
        syncLibOrderButton();
        loadLibrary();
      });
      // 异常筛选: 下拉单选 (缺元数据 / 缺失文件 / 已失效), 可与其它条件叠加
      $('#lib-f-anomaly').addEventListener('change', (e) => {
        setLibMissingMode(e.target.value);
      });
    }

    return {
      bind, facetData, loadLibFacets, rebuildSourceFilters, statsJumpToLibrary,
      libFilterByAuthor, libFilterByAuthors, libFocusArtwork, libOnlyThisWork, libOnlyClear,
      getState: () => ({ libView, libDataView, libFilters, libOnlyAid }),
    };
  }

  window.VixiqLibraryView = { create };
})();
