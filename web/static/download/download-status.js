(function () {
  'use strict';

  function create({
    esc, api,
  }) {
    // 是否可在 pixiv 原站补下: 非 pixiv 来源(ext_/merged_/其他来源)点了加入清单也是
    // 必然失败(pixiv 无此作品, crawler 检测 404 后标 ERROR), 直接不给「加入清单」入口。
    // 双保险: ① 非数字 ID (ext_/merged_) 一律排除; ② 有 source 且非 pixiv 的排除;
    // ③ 作品页已确认失效(404, deleted_at) 的也排除 —— 原站再也拿不到, 只能去别处找来源
    //    (这类作品既不该显示「已入库」也不该显示「补全页数」)。
    function canRedownload(w) {
      if (!w) return false;
      if (/^(ext|merged)_/.test(String(w.artwork_id || ''))) return false;
      if (w.deleted) return false;
      return !w.source || w.source === 'pixiv';
    }

    // ============ pixez 式下载状态回显 ============
    // 作品: downloaded(已完成,按钮禁用) / in_queue(下载列表中,禁用) /
    //       partial(在库但缺页,文案变「补全页数」仍可点) /
    //       expired(原站已失效404,改成可点的「搜索来源」) / none(保持加入清单)
    // 作者: 仅 in_queue 一种拦截态。
    // 文案与图标集中一份, 初始渲染(cartActionHtml)与异步回显(_applyWorkCartState)共用,
    // 避免两处各写一份导致状态切换时文字/图标跳变 (图标更美观)。
    const CART_BTN = {
      downloaded: { text: '✅ 已入库', title: '该作品已完整入库，无需重复下载' },
      in_queue: { text: '⏳ 已在下载列表', title: '已在下载任务列表中，请勿重复添加' },
      partial: { text: '🧩 补全页数', title: '本地有该作品但不完整，加入清单只补缺失的页' },
      none: { text: '➕ 加入清单', title: '加入下载清单并开始下载' },
      source: { text: '🔎 搜索来源', title: '有 URL 直接归类站点；无 URL 自动反搜（本地图走 SauceNAO）' },
      expired: { text: '🔎 搜索来源', title: '该作品在原站已失效（404），无法再补下；可搜索其他来源' },
    };

    function _setCartBtnDisabled(btn, text, title) {
      btn.disabled = true;
      btn.textContent = text;
      if (title) btn.title = title;
      btn.classList.remove('accent');
      btn.classList.add('ghost');
    }

    function _applyWorkCartState(btn, state) {
      const cfg = CART_BTN[state];
      if (!cfg) return;
      if (state === 'expired') {
        // 已失效: 就地换成可点的「🔎 搜索来源」, 与 cartActionHtml 的 canRedownload=false 分支一致
        const aid = btn.dataset.cartAid || '';
        btn.removeAttribute('data-cart-aid');   // 摘掉标记, 避免后续再被装饰回下载态
        btn.disabled = false;
        btn.textContent = cfg.text;
        btn.title = cfg.title;
        btn.classList.remove('accent');
        btn.classList.add('ghost');
        delete btn.dataset.workAction;
        delete btn.dataset.workItem;
        btn.dataset.sourcesAction = 'sourceSearch';
        btn.dataset.value = aid;
        return;
      }
      if (state === 'downloaded' || state === 'in_queue') {
        _setCartBtnDisabled(btn, cfg.text, cfg.title);
      } else {
        btn.disabled = false;
        btn.classList.remove('ghost');
        btn.classList.add('accent');
        btn.textContent = cfg.text;
        btn.title = cfg.title;
      }
    }

    // 作品卡「加入清单」按钮的初始渲染 (搜索页/图库网格共用)。
    // 搜索接口会带上 dl_state, 所以首屏就能显示正确状态, 不依赖异步装饰。
    // cart-main = 卡片主操作按钮的样式钩子 (加粗加大 + 胶囊圆角, 见 style.css)。
    function cartActionHtml(w) {
      if (!canRedownload(w)) {
        const cfg = (w && w.deleted) ? CART_BTN.expired : CART_BTN.source;
        return `<button class="btn ghost cart-main" title="${cfg.title}" data-sources-action="sourceSearch" data-value="${esc(w.artwork_id)}">${cfg.text}</button>`;
      }
      const aid = esc(w.artwork_id);
      const state = w.dl_state || 'none';
      const cfg = CART_BTN[state] || CART_BTN.none;
      const disabled = state === 'downloaded' || state === 'in_queue';
      const { artwork_id, author_id, author_name, title, page_count, total_pages } = w;
      const item = { artwork_id, author_id, author_name, title, page_count, total_pages };
      return `<button class="btn ${disabled ? 'ghost' : 'accent'} cart-main" data-cart-aid="${aid}"
        data-work-action="cart" data-work-item="${esc(JSON.stringify(item))}"
        ${disabled ? 'disabled' : ''} title="${cfg.title}">${cfg.text}</button>`;
    }

    const requests = new WeakMap();
    function setAuthorState(btn, state) {
      if (state === 'in_queue') {
        _setCartBtnDisabled(btn, '⏳ 已在下载列表', '该作者的「全部作品」任务已在下载列表中');
      } else if (state === 'none') {
        btn.disabled = false;
        btn.textContent = '➕ 全部作品加入清单';
        btn.title = '';
        btn.classList.remove('ghost');
        btn.classList.add('accent');
      }
    }

    // 扫描容器内带 data-cart-aid / data-cart-author 且尚未装饰的按钮, 一次批量请求回显
    async function decorateCartButtons(root, force = false) {
      root = root || document;
      const suffix = force ? '' : ':not([data-dec])';
      const wBtns = [...root.querySelectorAll('button[data-cart-aid]' + suffix)];
      const aBtns = [...root.querySelectorAll('button[data-cart-author]' + suffix)];
      if (!wBtns.length && !aBtns.length) return;
      const token = {};
      const buttons = [...wBtns, ...aBtns];
      buttons.forEach(b => { requests.set(b, token); b.dataset.dec = '1'; });
      const current = b => requests.get(b) === token;
      const wids = [...new Set(wBtns.map(b => b.dataset.cartAid))];
      const aids = [...new Set(aBtns.map(b => b.dataset.cartAuthor))];
      let st = null;
      try {
        st = await api('/api/library/download-status?ids=' + encodeURIComponent(wids.join(','))
          + '&author_ids=' + encodeURIComponent(aids.join(',')));
        if (!st?.works || !st?.authors) throw new Error('状态不可用');
      } catch (e) {
        buttons.forEach(b => { if (current(b)) delete b.dataset.dec; });
        return;
      }
      wBtns.forEach(b => { if (current(b)) _applyWorkCartState(b, st.works[b.dataset.cartAid]); });
      aBtns.forEach(b => { if (current(b)) setAuthorState(b, st.authors[b.dataset.cartAuthor]); });
    }

    // 入队成功后作废按钮尚未返回的状态查询。
    function markQueued(id, author = false, state = 'in_queue') {
      const selector = author ? 'button[data-cart-author]' : 'button[data-cart-aid]';
      document.querySelectorAll(selector).forEach(b => {
        if ((author ? b.dataset.cartAuthor : b.dataset.cartAid) !== String(id)) return;
        requests.delete(b);
        if (author) setAuthorState(b, state);
        else _applyWorkCartState(b, state);
      });
    }

    return { cartActionHtml, canRedownload, decorateCartButtons, markQueued };
  }

  window.VixiqDownloadStatus = { create };
})();
