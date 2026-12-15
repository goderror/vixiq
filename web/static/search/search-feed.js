(function () {
  'use strict';

  function create({
    $, $$, api, esc, getHideAi, splitAiWorks, aiHiddenHint, renderWorksGrid,
    netThumbReset, netThumbAttach,
  }) {
    // ===== 没输入内容时的推荐 (排行榜 / 为你推荐 可切换) =====
    // 两个来源的差别: 🏆 排行榜 = pixiv 日榜(内容确定, 但接口不给 AI 标记);
    //                ✨ 为你推荐 = 按你的浏览/收藏算(自带 AI 标记)。
    let feedSeq = 0;
    let feedKind = 'ranking';
    try { const k = localStorage.getItem('vixiq.feedKind'); if (k === 'ranking' || k === 'discovery') feedKind = k; } catch (e) {}
    const feedCache = {};      // { kind: res } —— 切来源/拨 AI 开关时就地重渲染, 不重新联网
    // 排行榜接口不给 AI 标记 → 只有**带 hide_ai=1 取过一次**才算"这批的 AI 标记已补齐"。
    // 不记这个 flag 的话, 拨开「隐藏 AI」时会拿一份全是"未知"的缓存去过滤 → 一张都藏不掉。
    const feedAiDone = {};

    function paintFeedKind() {
      $$('.feed-kind').forEach(b => b.classList.toggle('active', b.dataset.kind === feedKind));
    }
    function visible() {
      const el = $('#search-feed');
      return !!el && !el.hidden;
    }

    function hideFeed() {
      feedSeq++;
      const el = $('#search-feed');
      if (el) el.hidden = true;
      const body = $('#search-feed-body');
      if (body) body.innerHTML = '';
    }
    function showFeedBox() { const el = $('#search-feed'); if (el) el.hidden = false; }

    // 这批缓存里的 AI 标记够不够用来过滤? (discovery 自带; ranking 要专门取一次)
    function feedNeedsAi(kind) {
      return getHideAi() && kind === 'ranking' && !feedAiDone[kind];
    }

    async function loadFeed(force = false) {
      const box = $('#search-feed-body');
      if (!box) return;
      const seq = ++feedSeq;
      const hideAi = getHideAi();
      netThumbReset();
      showFeedBox();
      paintFeedKind();
      const kind = feedKind;
      if (!force && feedCache[kind] && !feedNeedsAi(kind)) {
        renderFeed(feedCache[kind]);
        return;
      }
      box.innerHTML = '<div class="hint">⏳ 正在取推荐…</div>';
      try {
        const res = await api('/api/search/feed?kind=' + kind
          + '&hide_ai=' + (hideAi ? '1' : '0'));
        if (seq !== feedSeq || kind !== feedKind) return;              // 用户已经切到另一个来源了
        feedCache[kind] = res;
        feedAiDone[kind] = hideAi;
        renderFeed(res);
      } catch (e) {
        if (seq !== feedSeq || kind !== feedKind) return;
        box.innerHTML = `<div class="hint err-line">✖ ${esc(e.message || '取推荐失败')}</div>`;
      }
    }

    function renderFeed(res) {
      const box = $('#search-feed-body');
      if (!box || !res) return;
      netThumbReset();
      const [works, hidden] = splitAiWorks(res.works);
      if (!works.length) {
        box.innerHTML = aiHiddenHint(hidden)
          + `<div class="hint">${hidden > 0 ? '这批推荐全是 AI 作品。' : '这批没取到内容。'}换个来源或点「↻ 刷新」试试。</div>`;
        return;
      }
      const note = res.kind === 'ranking'
        ? '🏆 pixiv 日榜 · 今天大家在看这些'
        : '✨ 按浏览 / 收藏记录推荐';
      box.innerHTML = `<div class="hint">${note}</div>`
        + renderWorksGrid(works, false, true) + aiHiddenHint(hidden);
      netThumbAttach(box);
    }

    async function setFeedKind(kind) {
      if (!['ranking', 'discovery'].includes(kind) || kind === feedKind) return;
      feedKind = kind;
      try { localStorage.setItem('vixiq.feedKind', kind); } catch (e) {}
      paintFeedKind();
      await loadFeed();
    }

    function repaint() {
      if (visible() && feedCache[feedKind] && !feedNeedsAi(feedKind)) renderFeed(feedCache[feedKind]);
    }

    function start() {
      if (!feedSeq) return loadFeed();
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      // 推荐区  来源切换 + 刷新
      $$('.feed-kind').forEach(b => b.addEventListener('click', () => setFeedKind(b.dataset.kind)));
      const feedRefresh = $('#search-feed-refresh');
      if (feedRefresh) feedRefresh.addEventListener('click', () => loadFeed(true));
    }

    return { bind, start, hideFeed, loadFeed, visible, repaint };
  }

  window.VixiqSearchFeed = { create };
})();
