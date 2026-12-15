(function () {
  'use strict';

  function create({
    $, getCached, getHideAi, doSearch, netThumbReset, netThumbAttach, netThumbSrc,
    esc, renderAuthorCard, aiHiddenHint, r18BlurCls, r18FlagHtml, cartActionHtml, authorWorks,
    splitAiWorks, renderWorksGrid, decorateCartButtons, hydrateFollowButtons, openRemoteLightbox,
  }) {
    // ===== 关键字搜索的「换一批」 =====
    // 以前后端 URL 里写死 `p=1` → 同一个词每次搜到的永远是同一批固定结果。
    // 现在按 24 条一步往后翻; 后端从 pixiv 分页(每页 60 条)里**连续**切片,
    // 所以既不重复也不跳过 —— 一直点「换一批」能把整站结果翻完。
    const KEYWORD_WORKS_PAGE = 24;

    // batchN = 后端本批返回的条数(**AI 过滤前**) —— 用户没勾隐藏 AI 时 == 可见张数
    function keywordPagerHtml(res, batchN, bottom = false) {
      const off = Math.max(0, parseInt((res || {}).works_offset || 0, 10) || 0);
      const hasPrev = off > 0;
      const hasNext = batchN >= KEYWORD_WORKS_PAGE;   // 满页 = 很可能还有下一批
      if (!hasPrev && !hasNext) return '';            // 只有一批 → 不摆两个常驻禁用按钮
      const info = batchN ? `本批第 ${off + 1}–${off + batchN} 件` : '本批没有更多了';
      return `<div class="works-pager${bottom ? ' wp-bottom' : ''}">
        <span class="wp-info">${info}</span>
        <span class="wp-btns">
          <button class="btn ghost" ${hasPrev ? '' : 'disabled'} data-search-page="-1">‹ 上一批</button>
          <button class="btn ghost" ${hasNext ? '' : 'disabled'} data-search-page="1">换一批 ›</button>
        </span>
      </div>`;
    }

    // 关键字翻批: 用**当初搜的那个词**重查 (offset 变化), 不是拿作品 ID/作者 ID
    async function keywordWorksPage(dir) {
      const cached = getCached() || {};
      const q = cached.q || $('#search-input').value.trim();
      if (!q) return;
      const off = Math.max(0, (parseInt((cached.res || {}).works_offset || 0, 10) || 0)
        + dir * KEYWORD_WORKS_PAGE);
      await doSearch(q, { offset: off, keep: true });
    }

    function renderSearch(box, res) {
      netThumbReset();
      if (res.status === 'not_found') {
        box.innerHTML = `<div class="hint">✖ ${esc(res.text || '未找到')}</div>`;
        return;
      }
      if (res.status === 'error') {
        box.innerHTML = `<div class="hint">✖ ${esc(res.text || '查询出错')}</div>`;
        return;
      }
      let html = '';
      const type = res.type;

      if (type === 'artwork') {
        // 作者卡 + 单作品大卡
        // withButton=true: 作品页的作者卡也要有「♡ 关注 / ➕ 全部作品加入清单」——
        // 这里以前漏传第二个参数(其它三条分支都传了), 导致作品查询结果里作者信息只有名字/粉丝数,
        // 没有可点的操作按钮。
        // withDetail=true: 按作品 ID 直查出来的作者卡也要能「📄 查看详情」看他的其它作品
        // 返回条会显示「作品 #xxx 的作者」。
        if (res.author) html += renderAuthorCard(res.author, true, true);
        if (res.artwork && getHideAi() && Number(res.artwork.ai_type || 0) === 2) {
          // 按作品ID 直查到的就是 AI 作品: 整张大卡收起, 只留一句说明(别让页面空得像查不到)
          html += aiHiddenHint(1);
        } else if (res.artwork) {
          const a = res.artwork;
          html += `<div class="panel"><div class="artwork-big">` +
            `<div class="artwork-thumb-wrap">` +
            `<img class="thumb${r18BlurCls(a)}" src="${esc(netThumbSrc(a))}" alt="" decoding="async" fetchpriority="high" data-search-cover>` +
            `${r18FlagHtml(a)}</div>` +
            `<div style="flex:1;min-width:240px"><h2>${esc(a.title)}</h2>` +
            `<div class="w-meta" style="margin:6px 0">ID: ${esc(a.artwork_id)} · 作者: ${esc(a.author_name || a.author_id)} · ${esc(a.page_count || 1)} 页${a.is_r18 ? ' · R18' : ''}</div>` +
            `<div class="w-tags" style="margin:6px 0">${(a.tags || []).slice(0, 10).map(t => `<span class="tag">${esc(t)}</span>`).join('')}</div>` +
            `<div class="btn-row">` +
            cartActionHtml(a) +
            `<button class="btn ghost" data-aw-action="jumpAuthor" data-id="${esc(a.author_id)}">👤 作者主页</button>` +
            `<a class="btn ghost" target="_blank" rel="noopener" href="${esc(a.pixiv_url)}">🔗 打开原图</a>` +
            `</div></div></div></div>`;
        }
      } else if (type === 'author') {
        html += authorWorks.renderAuthorWorks(res);
      } else if (type === 'keyword_works') {
        // 关键字 → 只在「搜索作品」页显示作品
        const all = res.works || [];
        const [works, hidden] = splitAiWorks(all);
        const off = Math.max(0, parseInt(res.works_offset || 0, 10) || 0);
        if (works.length) {
          html += '<h3 style="margin:4px 0 8px">作品</h3>' + keywordPagerHtml(res, all.length) +
            renderWorksGrid(works, false, true) + aiHiddenHint(hidden) + keywordPagerHtml(res, all.length, true);
        } else if (hidden > 0) {
          // 本批全是 AI 作品 → 不能只说"未找到", 否则用户以为这个词搜不出东西
          html += aiHiddenHint(hidden) + keywordPagerHtml(res, all.length, true);
        } else if (off > 0) {
          html += '<div class="hint">后面没有更多作品了。</div>' + keywordPagerHtml(res, 0, true);
        } else {
          html += '<div class="hint">未找到相关作品。</div>';
        }
      } else if (type === 'keyword_authors') {
        // 关键字 → 只在「搜索作者」页显示相关作者
        if (res.authors && res.authors.length) {
          html += '<h3 style="margin:4px 0 8px">相关作者</h3>' +
            res.authors.map(a => renderAuthorCard(a, true, true)).join('');
        } else {
          html += '<div class="hint">未找到相关作者。</div>';
        }
      } else {
        // keyword (兼容旧 auto)
        if (res.related_authors && res.related_authors.length) {
          html += '<h3 style="margin:10px 0 8px">相关作者</h3>' +
            res.related_authors.map(a => renderAuthorCard(a, true, true)).join('');
        }
        const [works, hidden] = splitAiWorks(res.works);
        if (works.length) {
          html += '<h3 style="margin:14px 0 8px">作品</h3>' + renderWorksGrid(works, false, true) + aiHiddenHint(hidden);
        } else if (hidden > 0) {
          html += aiHiddenHint(hidden);
        } else {
          html += '<div class="hint">未找到相关作品。</div>';
        }
      }
      box.innerHTML = html;
      // 首屏优先: 只给可见 + 下方一行附近的网络查询缩略图设真实地址
      netThumbAttach(box);
      // 结果里若有接口未带状态的按钮(如部分作者卡), 异步补齐一次
      decorateCartButtons(box);
      // 关注状态: 只有「确定到某一位作者」的结果才预取(1 次请求), 关键字作者列表不预取
      // (10 张卡会打 10 次), 那些按钮点一下时会先查状态再动作。
      // artwork 也算"确定到某一位"(作品页就一个作者), 预取后按钮能直接显示「♥ 已关注」。
      hydrateFollowButtons(box, type === 'author' || type === 'artwork');
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      // 搜索页作品卡点击 → 自研「远程大图」弹窗 (「双击图片打开大图」,
      // 不再直接跳 pixiv 原站)。原站入口保留为卡片上已有的「🔗 原网页」按钮 (它是 <a>, 由守卫放行)。
      // 保留 mousedown/mouseup 位移判定「拖选复制」→ 不打开弹窗; 推荐区 (.work-card) 同样处理。
      ['#search-result', '#search-feed-body'].forEach((sel) => {
        const sbox = $(sel);
        if (!sbox) return;
        let downX = 0, downY = 0, dragged = false;
        sbox.addEventListener('mousedown', (e) => { downX = e.clientX; downY = e.clientY; dragged = false; });
        sbox.addEventListener('mouseup', (e) => {
          if (Math.abs(e.clientX - downX) > 4 || Math.abs(e.clientY - downY) > 4) dragged = true;
        });
        sbox.addEventListener('click', (e) => {
          if (e.target.closest('a, button, input, select, textarea, .w-actions, .w-path, [data-aw-action]')) return;
          const card = e.target.closest('.work-card');
          if (!card || !card.dataset.aid) return;
          if (dragged) { dragged = false; return; }   // 拖选文字/图片, 不打开
          dragged = false;
          openRemoteLightbox(card);
        });
      });
      const box = $('#search-result');
      box.addEventListener('click', e => {
        const button = e.target.closest('[data-search-page]');
        if (button && !button.disabled) return keywordWorksPage(Number(button.dataset.searchPage));
      });
      box.addEventListener('error', e => {
        if (e.target.matches?.('[data-search-cover]')) e.target.style.visibility = 'hidden';
      }, true);
    }

    return { renderSearch, bind };
  }

  window.VixiqSearchResults = { create };
})();
