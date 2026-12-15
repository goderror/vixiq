(function () {
  'use strict';

  // 图库和壁纸共用密度设置。悬停详情固定在视口内，不影响卡片排版。
  function create({ $ }) {
    const CARDS_COLLAPSED_KEY = 'vixiq.cards.collapsed';
    const CARD_PEEK_DELAY = 500;
    let bound = false;
    let cardPeekEl = null, cardPeekSrc = null;
    let peekX = 0, peekY = 0;
    let peekRaf = null, peekTimer = null, peekCandidate = null;

    function cardsCollapsed() {
      return !!$('main')?.classList.contains('cards-collapsed');
    }

    // 切页、滚动或切换显示方式后，排队中的鼠标回调也不能再展开旧卡。
    function cardPeekHide() {
      if (peekRaf !== null) cancelAnimationFrame(peekRaf);
      if (peekTimer !== null) clearTimeout(peekTimer);
      peekRaf = peekTimer = peekCandidate = null;
      if (cardPeekEl) cardPeekEl.remove();
      cardPeekEl = cardPeekSrc = null;
    }

    function cardsSetCollapsed(on) {
      const main = $('main');
      if (!main) return;
      cardPeekHide();
      main.classList.toggle('cards-collapsed', on);
      const btn = $('#cards-density-btn');
      if (btn) {
        btn.setAttribute('aria-pressed', String(on));
        btn.title = on ? '展开卡片（恢复正常显示）' : '收起卡片（只显示标题，悬停展开）';
      }
      try { localStorage.setItem(CARDS_COLLAPSED_KEY, on ? '1' : '0'); } catch (e) {}
    }

    function cardsToggle() { cardsSetCollapsed(!cardsCollapsed()); }

    function cardPeekShow(card) {
      if (!cardsCollapsed()) return;
      if (!card.closest('#tab-library, #tab-wallpapers')) return;
      if (card === cardPeekSrc && cardPeekEl) return;
      const box = card.getBoundingClientRect();
      if (!box.width || box.bottom < 0 || box.top > window.innerHeight) return;
      const clone = card.cloneNode(true);
      clone.classList.add('card-peek');
      clone.removeAttribute('data-key');
      clone.removeAttribute('id');
      clone.removeAttribute('title');
      clone.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'));
      // 抽屉只保留详情正文: 去掉角标/图/标题/勾选框/按钮, 也不带原生 title 提示
      clone.querySelectorAll('[title]').forEach(el => el.removeAttribute('title'));
      clone.querySelectorAll('.thumb, .card-sel, .pages-badge, .wf-lib-badge, .wf-thumb, .wf-pick, .wf-card-actions, .wf-more, .wf-cur, .wf-name')
        .forEach(el => el.remove());
      if (clone.classList.contains('wf-lib-card')) {
        const meta = clone.querySelector('.wf-meta');
        if (meta) meta.insertAdjacentHTML('afterbegin', '<div class="wf-line">来源：图库原图</div>');
      }
      clone.style.left = box.left + 'px';
      clone.style.width = box.width + 'px';
      // 抽屉贴在卡片底边向下滑出; 卡片太靠底时改为贴视口底部, 保证能看到内容
      const below = window.innerHeight - box.bottom - 8;
      if (below >= 160) {
        clone.style.top = box.bottom + 'px';
        clone.style.maxHeight = below + 'px';
      } else {
        // 下方空间不够时向上贴底, 但**不许越过卡片自己的顶边** —— 否则抽屉会盖到
        // 标签栏/吸顶菜单上, 看起来像浮层没被遮住。
        clone.style.bottom = '8px';
        clone.style.maxHeight = Math.max(160, window.innerHeight - 8 - box.top) + 'px';
      }
      document.body.appendChild(clone);
      cardPeekEl = clone;
      cardPeekSrc = card;
    }

    function cardAtPoint(x, y) {
      // 用**实际命中元素**判断, 而不是只比卡片矩形:
      // 卡片滚到吸顶菜单/标签栏下面时, 它的标题条矩形仍在视口里, 只比矩形会让
      // 鼠标划过菜单栏也把抽屉弹出来 (2026-11-18 用户反馈)。
      const hit = document.elementFromPoint(x, y);
      if (!hit) return null;
      // 鼠标在抽屉里时保持当前展开 (抽屉可点击操作)
      if (cardPeekEl && cardPeekEl.contains(hit)) return cardPeekSrc;
      // 被顶栏 / 标签栏 / 吸顶菜单 / 底部导航 / 弹窗遮住 → 不响应
      if (hit.closest('.topbar, .tabs, .management-toolbar, .m-nav, '
                     + '.m-sheet, .modal-mask, #lightbox')) return null;
      const card = hit.closest('#tab-library .work-card, #tab-wallpapers .wf-card');
      if (!card) return null;
      // 只认标题条区域: 鼠标停在缩略图上不展开
      const label = card.classList.contains('wf-card')
        ? card.querySelector('.wf-meta') : card.querySelector('.w-body');
      if (!label) return null;
      const r = label.getBoundingClientRect();
      return (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) ? card : null;
    }

    function updatePeek() {
      peekRaf = null;
      const card = cardAtPoint(peekX, peekY);
      if (card && (card === cardPeekSrc || card === peekCandidate)) return;
      cardPeekHide();
      if (!card) return;
      peekCandidate = card;
      peekTimer = setTimeout(() => {
        peekTimer = peekCandidate = null;
        // 等待期间列表可能已重画，或菜单刚好盖住标题条。
        if (cardAtPoint(peekX, peekY) === card) cardPeekShow(card);
      }, CARD_PEEK_DELAY);
    }

    function bind() {
      const btn = $('#cards-density-btn');
      if (bound || !btn) return;
      bound = true;
      try { cardsSetCollapsed(localStorage.getItem(CARDS_COLLAPSED_KEY) === '1'); } catch (e) {}
      btn.addEventListener('click', cardsToggle);
      // 每帧按鼠标实际命中目标计算，避免浮层自身触发 mouseover/mouseout 闪烁。
      document.addEventListener('mousemove', e => {
        if (!cardsCollapsed()) return;
        peekX = e.clientX;
        peekY = e.clientY;
        if (peekRaf === null) peekRaf = requestAnimationFrame(updatePeek);
      }, { passive: true });
      $('main')?.addEventListener('scroll', cardPeekHide, { passive: true });
      document.addEventListener('vixiq:tab-change', cardPeekHide);
      document.addEventListener('mouseleave', cardPeekHide);
      window.addEventListener('vixiq:safemode', cardPeekHide);
      window.addEventListener('pagehide', cardPeekHide);
    }

    return { bind, cardsToggle };
  }

  window.VixiqCardDensity = { create };
})();
