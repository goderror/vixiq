(function () {
  'use strict';

  function create({
    $, $$, esc, imgSrc, getCached, getScope, setScope, switchTab, doSearch, addAuthorToCart,
    toggleFollowAuthor, authorStatusTag, libFilterByAuthor, splitAiWorks, aiHiddenHint, renderWorksGrid,
  }) {
    // ===== 作者结果里的作品列表: 共 N 件 + 上一批/下一批  =====
    // 以前后端写死只取最新 12 个、界面也没有翻页入口, 永远只看到最新 12 个。
    const AUTHOR_WORKS_PAGE = 60;

    function worksPagerHtml(res, bottom = false) {
      const a = (res || {}).author || null;
      if (!a) return '';
      const total = (a.works_total == null ? null : parseInt(a.works_total, 10));
      const hasTotal = (total != null && !isNaN(total));
      const off = Math.max(0, parseInt((res || {}).works_offset || 0, 10) || 0);
      const n = ((res || {}).works || []).length;
      const hasPrev = off > 0;
      // 拿不到总数(DOM 兜底)时: 本批满页就当还有更多
      const hasNext = hasTotal ? (off + AUTHOR_WORKS_PAGE < total) : (n >= AUTHOR_WORKS_PAGE);
      // 只有一批 → 不摆那两个常驻禁用的按钮, 只在顶部留一行作品数
      if (!hasPrev && !hasNext) {
        if (bottom) return '';
        return `<div class="works-pager wp-single"><span class="wp-info">${
          hasTotal ? `共 <b>${total}</b> 件作品` : `本批 ${n} 件作品`}</span></div>`;
      }
      let info;
      if (hasTotal) {
        const pages = Math.max(1, Math.ceil(total / AUTHOR_WORKS_PAGE));
        const cur = Math.floor(off / AUTHOR_WORKS_PAGE) + 1;
        info = `共 <b>${total}</b> 件作品 · 本批第 ${off + 1}–${off + n} 件（第 ${cur}/${pages} 批）`;
      } else {
        info = `本批 ${n} 件作品`;
      }
      return `<div class="works-pager${bottom ? ' wp-bottom' : ''}">
        <span class="wp-info">${info}</span>
        <span class="wp-btns">
          <button class="btn ghost" ${hasPrev ? '' : 'disabled'} data-aw-action="authorWorksPage" data-page="-1">‹ 上一批</button>
          <button class="btn ghost" ${hasNext ? '' : 'disabled'} data-aw-action="authorWorksPage" data-page="1">下一批 ›</button>
        </span>
      </div>`;
    }

    // 换一批: 用**作者 ID** 重查(后端按 offset 切片), 关键字的原始输入不再需要
    async function authorWorksPage(dir) {
      const cached = getCached() || {};
      const res = cached.res || {};
      const aid = ((res.author || {}).author_id) || '';
      if (!aid) return;
      const off = Math.max(0, (parseInt(res.works_offset || 0, 10) || 0)
        + (dir > 0 ? AUTHOR_WORKS_PAGE : -AUTHOR_WORKS_PAGE));
      await doSearch(String(aid), { offset: off, keep: true });
    }

    // withDetail=true: 再挂一个「📄 查看详情」——
    //   关键词查作者时一屏十几位画师, 以前只有「关注 / 加入清单」, 想看"这人画了什么"只能点卡片
    //   去 pixiv 外部页; 而直接输入作者 ID 却能进站内作者页(作者卡+作品列表+翻批)。
    //   现在关键词结果里每一位也能一键进同一个页面, 并留「‹ 返回关键词结果」。
    function renderAuthorCard(a, withButton = false, withDetail = false) {
      const avatar = a.avatar_url ? `<img class="avatar" src="${imgSrc(a.avatar_url)}" alt="" data-author-avatar>`
                                  : '<div class="avatar" style="display:flex;align-items:center;justify-content:center;background:#e3f0fd;color:var(--accent);font-weight:700">' + esc((a.name || '?')[0]) + '</div>';
      return `<div class="author-card" style="cursor:pointer" title="点击打开 pixiv 作者主页" data-aw-action="home" data-id="${esc(a.author_id)}">
        ${avatar}
        <div style="flex:1">
          <div class="a-name">${esc(a.name)} <span style="color:var(--muted);font-weight:400;font-size:12px">#${esc(a.author_id)}</span></div>
          <div class="a-meta">粉丝 ${esc(a.followers ?? '-')} · 关注 ${esc(a.following ?? '-')}${a.twitter ? ' · ' + esc(a.twitter) : ''}</div>
          ${a.bio ? `<div class="a-bio">${esc(a.bio)}</div>` : ''}
        </div>
        ${withButton ? `<div class="a-actions">
          ${withDetail ? `<button class="btn ghost" data-aw-action="openAuthorDetail" data-id="${esc(a.author_id)}" title="在站内看这位画师的作品列表（和直接输入作者 ID 一样）">📄 查看详情</button>` : ''}
          <button class="btn ghost" data-follow-aid="${esc(a.author_id)}" data-aw-action="toggleFollowAuthor" data-id="${esc(a.author_id)}" title="关注这位画师（pixiv 账号；已关注时点一下可取消）">♡ 关注</button>
          <button class="btn accent" data-cart-author="${esc(a.author_id)}" data-aw-action="cart" data-name="${esc(a.name)}">➕ 全部作品加入清单</button>
        </div>` : ''}
      </div>`;
    }

    // ===== 关键词/作品结果 → 某位作者的「详情」 =====
    // 详情页 = 与「直接输入作者 ID」完全同一条路 (scope=author + 作者 ID 查询 → type 'author'),
    // 所以作品列表/翻批/关注/加清单全都现成。这里只多记一个「返回点」。
    // 只记第一次: 在作者页里再点别的作者不该把返回点覆盖成作者页(否则回不去上一个结果页)。
    // kind: 'artwork' = 从「按作品 ID 直查」的作者卡进来; 'keyword' = 从关键词结果的作者卡进来。
    let authorDetailBack = null;   // { q, off, scope, kind } | null

    function openAuthorDetail(authorId) {
      const aid = String(authorId || '').trim();
      if (!aid) return;
      if (!authorDetailBack) {
        const cached = getCached() || {};
        const prevRes = cached.res || {};
        authorDetailBack = {
          q: cached.q || $('#search-input').value.trim(),
          off: Math.max(0, parseInt(prevRes.works_offset || 0, 10) || 0),
          scope: getScope(),
          // 上一次结果是「按作品 ID 直查」的话带 artwork 字段; 关键词查询是 works + 相关作者
          kind: prevRes.artwork ? 'artwork' : 'keyword',
        };
      }
      $('#search-input').value = aid;
      switchTab('search');
      setScope('author');
      $$('.sstab[data-scope]').forEach(b => b.classList.toggle('active', b.dataset.scope === 'author'));
      doSearch(aid);
    }

    async function backToKeywordResults() {
      const back = authorDetailBack;
      authorDetailBack = null;
      if (!back || !back.q) return;
      setScope(back.scope || 'author');
      $$('.sstab[data-scope]').forEach(b => b.classList.toggle('active', b.dataset.scope === getScope()));
      $('#search-input').value = back.q;
      await doSearch(back.q, { offset: back.off });
    }

    // 详情页顶部的返回条 (只在「从关键词/作品结果点进来」时才出现)
    function authorBackBarHtml() {
      if (!authorDetailBack) return '';
      const b = authorDetailBack;
      const isWork = b.kind === 'artwork';
      return `<div class="back-bar">
        <button class="btn ghost" data-aw-action="backToKeywordResults">${isWork ? '‹ 返回作品结果' : '‹ 返回关键词结果'}</button>
        <span class="hint">${isWork ? `作品 #${esc(b.q)} 的作者` : `关键词「${esc(b.q)}」的作者列表`}</span>
      </div>`;
    }

    // 作者显示: 图库卡片上单击 = 在库中筛选该作者; 查询页卡片上单击 = 搜 pixiv 作者
    // 双击 = 有 pixiv PID 时直接打开作者主页。260ms 延迟用于区分单击/双击。
    let _authorClickTimer = null;
    function authorLabel(w) { return w.author_name || w.author_id || '未知作者'; }
    function authorCellHtml(w, gallery) {
      const txt = esc(authorLabel(w));
      // 作者存续状态徽标 (图库卡片/列表): 活跃中 / 已注销 —— 来自 authors.status (自检/定向刷新时联网核对)。
      // 只在**核对过**时才挂: 未核对(NULL)与「未知」都不显示, 否则每张卡都多一个灰标签变噪声。
      const stTag = (gallery && (w.author_status === 'alive' || w.author_status === 'gone'))
        ? authorStatusTag(w.author_status) : '';
      if (!w.author_id) return `<div class="w-author" title="无作者信息">${txt}</div>`;
      const isPixiv = /^\d+$/.test(String(w.author_id));   // 纯数字 ID = pixiv 作者 PID
      const tip = gallery
        ? (isPixiv ? '单击：在图库中筛选该作者 · 双击：打开 pixiv 作者主页' : '单击：在图库中筛选该作者')
        : (isPixiv ? '单击：搜索该作者 · 双击：打开 pixiv 作者主页' : '单击：搜索该作者');
      return `<div class="w-author" data-name="${txt}" title="${tip}"
        data-aw-action="cell" data-gallery="${gallery ? 1 : 0}" data-id="${esc(w.author_id)}">${txt}${stTag}</div>`;
    }

    // 作者名单击 → 跳「搜索作者」并查询 (延迟以区分双击, 双击不触发搜索)
    function authorClick(authorId, e) {
      if (e) e.stopPropagation();
      if (_authorClickTimer) { clearTimeout(_authorClickTimer); _authorClickTimer = null; }
      _authorClickTimer = setTimeout(() => { _authorClickTimer = null; jumpAuthor(authorId); }, 260);
    }
    // 图库里的作者名单击 → 在图库中筛选该作者 (名字先取出来: 延时后 e.currentTarget 已失效)
    function authorClickLib(authorId, e, el) {
      if (e) e.stopPropagation();
      const nm = (el.dataset)
        ? (el.dataset.name || '') : '';
      if (_authorClickTimer) { clearTimeout(_authorClickTimer); _authorClickTimer = null; }
      _authorClickTimer = setTimeout(() => {
        _authorClickTimer = null;
        libFilterByAuthor(authorId, nm);
      }, 260);
    }
    // 作者名双击 → 直接打开 pixiv 作者主页 (仅当作者有 pixiv PID 时绑定此事件)
    function authorDblClick(authorId, e) {
      if (e) e.stopPropagation();
      if (_authorClickTimer) { clearTimeout(_authorClickTimer); _authorClickTimer = null; }
      window.open('https://www.pixiv.net/users/' + authorId, '_blank');
    }

    function jumpAuthor(authorId) {
      authorDetailBack = null;   // 从别处直接跳作者页 → 没有「关键词结果」可返回
      $('#search-input').value = authorId;
      // 跳到「搜索」主标签页 (否则在图库页点击只在隐藏的搜索页执行, 用户看不到反应)
      switchTab('search');
      // 跳到「搜索作者」子页并查该作者 (给出明确跳转动作, 强制重新查询)
      setScope('author');
      $$('.sstab[data-scope]').forEach(b => b.classList.toggle('active', b.dataset.scope === 'author'));
      doSearch(authorId);
    }

    function clearBack() { authorDetailBack = null; }

    function renderAuthorWorks(res) {
      let html = '';
      // 从关键词结果点「查看详情」进来的 → 顶部给一条返回条 (直接输 ID 查的没有这条)
      html += authorBackBarHtml();
      if (res.author) html += renderAuthorCard(res.author, true);
      const [works, hidden] = splitAiWorks(res.works);
      if (works.length) {
        html += worksPagerHtml(res);
        html += renderWorksGrid(works, false, true);
        html += aiHiddenHint(hidden);
        html += worksPagerHtml(res, true);
      } else if (hidden > 0) {
        // 本批全是 AI 作品 → 不能只说"暂无作品", 否则用户以为画师没作品
        html += aiHiddenHint(hidden) + worksPagerHtml(res, true);
      } else if ((parseInt(res.works_offset || 0, 10) || 0) > 0) {
        html += '<div class="hint">后面没有更多作品了。</div>' + worksPagerHtml(res, true);
      } else {
        html += '<div class="hint">该作者暂无作品。</div>';
      }
      return html;
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      document.addEventListener('error', e => {
        if (e.target.matches?.('[data-author-avatar]')) e.target.style.visibility = 'hidden';
      }, true);
      document.addEventListener('dblclick', e => {
        const cell = e.target.closest?.('[data-aw-action="cell"]');
        if (cell && /^\d+$/.test(cell.dataset.id)) authorDblClick(cell.dataset.id, e);
      });
      document.addEventListener('click', event => {
        const el = event.target.closest?.('[data-aw-action]');
        if (!el || el.disabled) return;
        const d = el.dataset;
        switch (d.awAction) {
          case 'home': return window.open('https://www.pixiv.net/users/' + encodeURIComponent(d.id), '_blank', 'noopener');
          case 'cart': return addAuthorToCart({ author_id: d.cartAuthor, name: d.name });
          case 'cell': return d.gallery === '1' ? authorClickLib(d.id, event, el) : authorClick(d.id, event);
          case 'jumpAuthor': return jumpAuthor(d.id);
          case 'authorWorksPage': return authorWorksPage(Number(d.page));
          case 'openAuthorDetail': return openAuthorDetail(d.id);
          case 'toggleFollowAuthor': return toggleFollowAuthor(d.id, el);
          case 'backToKeywordResults': return backToKeywordResults();
        }
      });
    }

    return { renderAuthorWorks, renderAuthorCard, authorCellHtml, jumpAuthor, clearBack, bind };
  }

  window.VixiqAuthorWorks = { create };
})();
