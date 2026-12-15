(function () {
  'use strict';

  function create({
    $, $$, api, esc, toast, isTabActive, switchTab, attachInputClear, netThumbReset,
    authorWorks, feed, renderSearch,
  }) {
    // ============ 搜索 (作品 / 作者 双子页) ============
    let searchSeq = 0;
    let searchScope = 'artwork';           // 当前激活子页: 'artwork' | 'author'
    const searchCache = {};                // { scope: { q, res } } 切页恢复, 避免重复查询
    // 🚫 隐藏 AI 作品 (「查询结果里排除 AI 作品卡片」, 默认开):
    // 判定一律用 pixiv 官方 aiType (ai_type===2); 0(没标记) 按非 AI 处理 —— 绝不误藏。
    let searchHideAi = true;
    try { searchHideAi = localStorage.getItem('vixiq.searchHideAi') !== '0'; } catch (e) {}

    // 把作品列表按「隐藏 AI」拆成 [保留的, 被藏起来的个数]
    function splitAiWorks(works) {
      const list = works || [];
      if (!searchHideAi) return [list, 0];
      const keep = list.filter(w => Number((w || {}).ai_type || 0) !== 2);
      return [keep, list.length - keep.length];
    }
    // 藏了东西必须说出来 —— 静默少几张卡用户会以为查询坏了
    function aiHiddenHint(n) {
      return n > 0 ? `<div class="hint ai-hidden-hint">🤖 已隐藏 ${n} 个 AI 作品（点右上「🚫 隐藏 AI 作品」可显示）</div>` : '';
    }

    function setScope(scope) {
      if (scope !== 'artwork' && scope !== 'author') return;
      searchSeq++;
      searchScope = scope;
      netThumbReset();
    }

    function redrawSearch() {
      const box = $('#search-result');
      const cached = searchCache[searchScope];
      if (cached && cached.res) {
        renderSearch(box, cached.res);
      } else {
        feed.repaint();
      }
    }

    function onTabChange(name) {
      if (name === 'search') {
        const main = document.querySelector('main');
        const top = main?.scrollTop || 0;
        redrawSearch();
        if (main) main.scrollTop = top;
      } else {
        netThumbReset();
      }
    }

    // 空输入 = 回到推荐 (以前只弹「请输入搜索内容」, 用户没有回到推荐的路)
    async function backToFeed() {
      netThumbReset();
      searchSeq++;
      const sbox = $('#search-result');
      if (sbox) sbox.innerHTML = fullHintHtml();
      delete searchCache[searchScope];
      await feed.loadFeed();
    }

    function setSearchScope(scope) {
      if (!scope || scope === searchScope) return;
      if (scope !== 'artwork' && scope !== 'author') return;
      authorWorks.clearBack();
      setScope(scope);
      $$('.sstab[data-scope]').forEach(b => b.classList.toggle('active', b.dataset.scope === scope));
      const box = $('#search-result');
      const cached = searchCache[scope];
      if (cached && cached.res) {
        feed.hideFeed();
        renderSearch(box, cached.res);
      } else {
        box.innerHTML = '<div class="hint">当前选择「' + (scope === 'author' ? '搜索作者' : '搜索作品') +
          '」。在顶栏输入内容后点 🔎 搜索或按回车发起查询。</div>';
        feed.repaint();
      }
    }

    function fullHintHtml() {
      return '<div class="hint">输入作品ID / 作者URL / 关键字后回车，或切换「搜索作品」/「搜索作者」。</div>';
    }

    async function doSearch(text, opts = {}) {
      const q = (text || '').trim();
      if (!q) {
        // 空输入 → 回到推荐。翻批(带 offset)时不该走这条, 那是异常调用
        if (opts.offset) { toast('请输入搜索内容', 'err'); return; }
        await backToFeed();
        return;
      }
      feed.hideFeed();                       // 开始真搜索 → 收起推荐区
      netThumbReset();                  // 换批/新查询: 断掉上一批的滚动补图观察
      const mySeq = ++searchSeq;
      const scope = searchScope;
      const box = $('#search-result');
      // offset: 作者结果里作品列表的「换一批」起点 (0 = 最新一批)
      const off = Math.max(0, parseInt(opts.offset || 0, 10) || 0);
      if (!opts.keep) delete searchCache[scope];
      if (!opts.keep) box.innerHTML = '<div class="hint">⏳ 正在查询…</div>';
      try {
        // scope: artwork/author 分开搜, 不做自动猜测/二次 fallback → 省一次查询
        const res = await api('/api/search?q=' + encodeURIComponent(q) + '&scope=' + scope
          + (off ? '&offset=' + off : ''));
        if (mySeq !== searchSeq || scope !== searchScope) return; // 过期/已切页结果丢弃
        renderSearch(box, res);
        // 只缓存原始结果，恢复时重新应用当前安全模式和 AI 筛选。
        searchCache[scope] = { q, res };
        // 换一批后回到结果顶部, 否则用户还停在上一批的底部
        if (off) box.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } catch (e) {
        if (mySeq !== searchSeq || scope !== searchScope) return;
        const msg = (e.message || '查询失败');
        box.innerHTML = `<div class="hint err-line">✖ ${esc(msg)}</div>`;
      }
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      // 顶栏搜索沿用当前子页。提交按钮只走表单 submit，避免一次点击发两次请求。
      const startSearchFromBar = () => {
        if (!isTabActive('search')) switchTab('search');
        // 顶栏发起的是**新搜索** → 撤掉「从关键词结果进作者详情」的返回点
        authorWorks.clearBack();
        // 尊重用户当前选中的类型子页(artwork/author), 不再强制重置为作品
        doSearch($('#search-input').value);
      };
      $('#search-form').addEventListener('submit', (e) => { e.preventDefault(); startSearchFromBar(); });
      // 显式监听 Enter: 保证焦点在输入框时按回车必触发搜索 (表单隐式提交在某些环境不可靠)
      $('#search-input').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); startSearchFromBar(); }
      });
      // 顶栏搜索框小叉叉: 清空文本 (不触发搜索, 让用户重新输入)
      attachInputClear($('#search-input'), null);

      // 「查询」页内 作品/作者 双子页切换 (点击切换才开始搜对应类型)
      // 只绑 [data-scope] 的: 推荐区的 .feed-kind 按钮也带 .sstab 样式, 不该走这条
      $$('.sstab[data-scope]').forEach(b => b.addEventListener('click', () => setSearchScope(b.dataset.scope)));

      const btn = $('#search-hide-ai');
      if (!btn) return;
      const paint = () => btn.classList.toggle('active', searchHideAi);
      paint();
      btn.addEventListener('click', () => {
        searchHideAi = !searchHideAi;
        try { localStorage.setItem('vixiq.searchHideAi', searchHideAi ? '1' : '0'); } catch (e) {}
        paint();
        toast(searchHideAi ? '🚫 已隐藏 AI 作品' : '👁 已显示 AI 作品', 'ok');
        if (feed.visible()) return feed.loadFeed();
        redrawSearch();
      });
    }

    return {
      bind, onTabChange, redrawSearch, doSearch, splitAiWorks, aiHiddenHint,
      getHideAi: () => searchHideAi, getScope: () => searchScope, setScope,
      getCached: () => searchCache[searchScope],
    };
  }

  window.VixiqOnlineSearch = { create };
})();
