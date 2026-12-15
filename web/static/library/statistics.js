(function () {
  'use strict';

  function create({
    $, esc, api, fmtSize, SOURCE_LABELS, statsJumpToLibrary,
  }) {
    // ============ 📊 统计页 ============
    const SOURCE_COLORS = { pixiv: '#26a69a', danbooru: '#8e44ad', twitter: '#1da1f2', bilibili: '#fb7299', ggac: '#e67e22', other: '#95a5a6' };
    const STATUS_LABELS = { alive: '活跃中', gone: '已注销', unknown: '未知' };
    const STATS_TYPE_LABELS = { 0: '插画', 1: '漫画', 2: '动图' };
    const STATS_TYPE_COLORS = { 0: '#3498db', 1: '#9b59b6', 2: '#e74c3c' };
    const STATS_TAGS_PREVIEW = 24;
    let statsTagItems = [];
    let statsTagsExpanded = false;
    let statsRequestId = 0;

    function statsBars(data, { key, countKey, colors, labels, kind, skipValues }) {
      const total = data.reduce((s, d) => s + (d[countKey] || 0), 0) || 1;
      return `<div class="bars-list">` + data.map(d => {
        const v = d[countKey] || 0;
        const pct = (v / total * 100).toFixed(1);
        const k = String(d[key]);
        const c = (colors && colors[k]) || '#95a5a6';
        const lb = (labels && labels[k]) || k;
        const inner = `<span class="bar-label"><i class="bar-dot" style="background:${c}"></i>` +
          `<span>${esc(lb)}</span></span>` +
          `<div class="bar-track"><div class="bar-fill" style="width:${pct}%;background:${c}"></div></div>` +
          `<span class="bar-num">${v}（${pct}%）</span>`;
        // skipValues: 该项与图库筛选口径对不上时不做成按钮, 避免点了跳空列表
        if (!kind || (skipValues && skipValues.includes(k))) {
          return `<div class="bar-row is-static">${inner}</div>`;
        }
        return `<button type="button" class="bar-row is-clickable" data-stats-kind="${esc(kind)}"`
          + ` data-stats-value="${esc(k)}" title="在图库中筛选「${esc(lb)}」">${inner}</button>`;
      }).join('') + `</div>`;
    }

    // 近 12 个月入库柱状图: 后端只回有数据的月份, 这里补零保持横轴稳定
    function renderStatsMonthly(list) {
      const map = new Map((list || []).map(x => [x.month, Number(x.count) || 0]));
      const now = new Date();
      const months = [];
      for (let i = 11; i >= 0; i -= 1) {
        const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
        months.push({ key, label: `${d.getMonth() + 1}月`, count: map.get(key) || 0 });
      }
      const max = Math.max(1, ...months.map(m => m.count));
      const total = months.reduce((s, m) => s + m.count, 0);
      const note = $('#stats-trend-note');
      if (note) note.textContent = `共 ${total} 部`;
      const box = $('#stats-monthly');
      if (!box) return;
      box.innerHTML = months.map(m => `<div class="st-col" title="${m.key}：${m.count} 部">
          <span class="st-num">${m.count || ''}</span>
          <div class="st-track"><div class="st-bar" style="height:${Math.max(2, m.count / max * 100)}%"></div></div>
          <span class="st-lbl">${m.label}</span>
        </div>`).join('');
    }

    function renderStatsTopAuthors(list) {
      const box = $('#stats-top-authors');
      if (!box) return;
      if (!list.length) { box.innerHTML = '<div class="hint">暂无数据</div>'; return; }
      box.innerHTML = '<div class="stats-rank-list">' + list.map((a, i) => {
        const name = esc(a.name || '未署名');
        const aid = a.author_id == null ? '' : String(a.author_id);
        const inner = `<span class="rank-no${i < 3 ? ' top' : ''}">${i + 1}</span>` +
          `<span class="rank-name">${name}</span><span class="rank-count">${a.count}</span>`;
        // 没有 author_id 的「未署名」条目无法按作者筛选, 不做成按钮以免点了没反应
        if (!aid) return `<div class="stats-rank-row is-static">${inner}</div>`;
        return `<button type="button" class="stats-rank-row" data-stats-kind="author"
                data-stats-value="${esc(aid)}" title="在图库中查看「${name}」的作品">${inner}</button>`;
      }).join('') + '</div>';
    }

    // 标签云: 按出现次数分三档字号/底色, 默认展示前 24 个
    function renderStatsTags(list, expanded) {
      statsTagItems = list || [];
      const box = $('#stats-tags');
      if (!box) return;
      if (!statsTagItems.length) {
        statsTagsExpanded = false;
        box.innerHTML = '<div class="hint">暂无标签</div>';
        const emptyBtn = $('#stats-tags-toggle');
        if (emptyBtn) {
          emptyBtn.hidden = true;
          emptyBtn.setAttribute('aria-expanded', 'false');
        }
        return;
      }
      const show = expanded ? statsTagItems : statsTagItems.slice(0, STATS_TAGS_PREVIEW);
      const max = Math.max(1, ...statsTagItems.map(t => t.count));
      box.innerHTML = show.map(t => {
        const rate = t.count / max;
        const tier = rate >= 0.66 ? 3 : rate >= 0.33 ? 2 : 1;
        return `<button type="button" class="stats-tag-chip" data-w="${tier}"
          data-stats-kind="tag" data-stats-value="${esc(t.tag)}"
          title="在图库中筛选标签「${esc(t.tag)}」">
          <span>${esc(t.tag)}</span><small>${t.count}</small></button>`;
      }).join('');
      const btn = $('#stats-tags-toggle');
      if (btn) {
        btn.hidden = statsTagItems.length <= STATS_TAGS_PREVIEW;
        btn.textContent = expanded ? '收起' : `展开全部（${statsTagItems.length}）`;
        btn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      }
    }

    // 统计项点击统一用事件委托: 分布条/画师榜/标签云都是动态重绘的,
    // 逐次绑定会漏（首版就漏了四个分布条）或重复绑定。
    function initStatsJumps() {
      const page = $('#tab-stats');
      if (!page || page.dataset.statsJumps === '1') return;
      page.dataset.statsJumps = '1';
      page.addEventListener('click', (e) => {
        const el = e.target.closest('[data-stats-kind]');
        if (!el || !page.contains(el)) return;
        statsJumpToLibrary(el.dataset.statsKind, el.dataset.statsValue);
      });
    }

    function authorStatusTag(st) {
      const s = st || 'unknown';
      const cls = s === 'alive' ? 'alive' : (s === 'gone' ? 'gone' : '');
      const tip = s === 'alive'
        ? 'pixiv 账号存在 → 活跃中（作品来源可能来自 bilibili/X/GGAC 等其他站点，但作者本体是 pixiv 画师）'
        : (s === 'gone' ? 'pixiv 账号已注销/不存在 → 已注销' : '未联网核对过 pixiv 账号；非 pixiv 作者（无 pixiv 账号）恒为未知');
      return `<span class="tag auth-status ${cls}" title="${tip}">${esc(STATUS_LABELS[s] || s)}</span>`;
    }

    async function loadStatsPage() {
      const reqId = ++statsRequestId;
      const cards = $('#stats-cards');
      try {
        const [s, a] = await Promise.all([
          api('/api/library/stats'),
          api('/api/library/breakdown'),
        ]);
        if (reqId !== statsRequestId) return;
        const n = (v) => Number(v || 0).toLocaleString('zh-CN');
        cards.innerHTML = `
          <div class="stat-card stat-works"><span class="stat-ico">🖼️</span>
            <div class="num">${n(s.total_artworks)}</div><div class="lbl">作品</div><div class="stat-sub">已入库</div></div>
          <div class="stat-card stat-pages"><span class="stat-ico">📄</span>
            <div class="num">${n(s.total_pages)}</div><div class="lbl">图片页</div><div class="stat-sub">库内可浏览</div></div>
          <div class="stat-card stat-authors"><span class="stat-ico">👤</span>
            <div class="num">${n(s.total_authors)}</div><div class="lbl">画师</div><div class="stat-sub">有作品的作者</div></div>
          <div class="stat-card stat-disk"><span class="stat-ico">💾</span>
            <div class="num">${fmtSize(s.disk_size_bytes)}</div><div class="lbl">磁盘占用</div><div class="stat-sub">已入库文件</div></div>`;
        renderStatsMonthly(a.monthly_dist || []);
        renderStatsTopAuthors(s.top_authors || []);
        $('#stats-source').innerHTML = statsBars(a.source_dist || [], {
          key: 'source', countKey: 'count', colors: SOURCE_COLORS,
          labels: SOURCE_LABELS, kind: 'source',
        });
        $('#stats-status').innerHTML = statsBars(a.status_dist || [], {
          key: 'status', countKey: 'count', labels: STATUS_LABELS, kind: 'status',
          colors: { alive: '#2ecc71', gone: '#95a5a6', unknown: '#f39c12' },
          // 图库的「未知作者」筛的是作品无作者, 与这里「有作者但状态未核对」不是一回事
          skipValues: ['unknown'],
        });
        $('#stats-type').innerHTML = statsBars(a.type_dist || [], {
          key: 'type', countKey: 'count', labels: STATS_TYPE_LABELS,
          colors: STATS_TYPE_COLORS, kind: 'type',
        });
        $('#stats-r18').innerHTML = statsBars(a.r18_dist || [], {
          key: 'r18', countKey: 'count', kind: 'r18',
          labels: { 0: '非 R18', 1: 'R18' },
          colors: { 0: '#2ecc71', 1: '#e74c3c' },
        });
        $('#stats-page-count').innerHTML = statsBars(a.page_count_dist || [], {
          key: 'label', countKey: 'count',
          colors: { '1 页': '#3498db', '2-3 页': '#26a69a', '4-10 页': '#8e44ad',
                    '11-20 页': '#e67e22', '20 页以上': '#e74c3c', '页数未知': '#95a5a6' },
        });
        $('#stats-size').innerHTML = statsBars(a.size_dist || [], {
          key: 'label', countKey: 'count',
          colors: { '无本地文件': '#95a5a6', '小于 1 MB': '#2ecc71', '1-5 MB': '#3498db',
                    '5-20 MB': '#9b59b6', '20 MB 以上': '#e74c3c' },
        });
        $('#stats-author-works').innerHTML = statsBars(a.author_works_dist || [], {
          key: 'label', countKey: 'count',
          colors: { '1 张': '#3498db', '2-5 张': '#2ecc71', '6-20 张': '#9b59b6',
                    '21-100 张': '#e67e22', '>100 张': '#e74c3c' },
        });
        $('#stats-bookmark').innerHTML = statsBars(a.bookmark_dist || [], {
          key: 'label', countKey: 'count',
          colors: { 0: '#95a5a6', '1-99': '#3498db', '100-999': '#2ecc71',
                    '1000-9999': '#9b59b6', '10000 以上': '#e67e22' },
        });
        renderStatsTags(a.tag_dist || [], statsTagsExpanded);
        const trashed = Number(s.trashed_artworks || 0);
        $('#stats-refresh-line').textContent =
          `共 ${s.total_authors ?? 0} 位有作品的画师` + (trashed ? ` · 回收站 ${trashed} 部` : '');
      } catch (e) {
        if (reqId !== statsRequestId) return;
        cards.innerHTML = '<div class="stat-card"><div class="lbl">统计读取失败</div></div>';
        $('#stats-refresh-line').textContent = '';
      }
    }

    // ---- 统计页标签云展开/收起 ----
    function initStatsTagToggle() {
      const btn = $('#stats-tags-toggle');
      if (!btn) return;
      btn.addEventListener('click', () => {
        statsTagsExpanded = !statsTagsExpanded;
        renderStatsTags(statsTagItems, statsTagsExpanded);
      });
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      initStatsTagToggle();
      initStatsJumps();
    }

    return { bind, authorStatusTag, loadStatsPage };
  }

  window.VixiqStatistics = { create };
})();
