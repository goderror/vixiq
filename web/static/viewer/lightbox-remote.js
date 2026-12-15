(function () {
  'use strict';

  function create({
    setupZoom, getSafemode, R18_MASK_SVG, esc, imgSrc, shoppingCart, toast, api,
  }) {
    // ---- 远程大图预览 (查询页卡片: 单击/双击都开它) ----
    // 刻意**不复用** openLightbox —— 它的 canReorderNow / holesOf / 页序调序全绑「库内作品」,
    // 塞进远程模式会把那个函数撑爆、动摇既有断言。这里单写一支, 数据只来自
    // /api/artwork/<id>/pages: 大图默认低清 (regular), 点「显示原图」才叠 original;
    // 大图按钮组 = 「显示原图 · 下载该页 · 🔗 原网页」(没有「上个作品/下个作品」);
    // 下方一条缩略图多选条 = 勾几页下几页, 已入库的页标 ✓ 并灰掉。
    // 缩略图多选条折叠态: 跨打开沿用上次选择, 默认收起 —— 打开大图的主目的是看图,
    // 竖向空间先还给大图
    let lbStripFolded = true;
    async function openRemoteLightbox(card) {
      const aid = String((card && card.dataset && card.dataset.aid) || '').trim();
      if (!aid) return;
      const origUrl = (card && card.dataset && card.dataset.url)
        || ('https://www.pixiv.net/artworks/' + aid);
      const old = document.getElementById('lightbox');
      if (old) old.dispatchEvent(new Event('vixiq:close'));

      const lb = document.createElement('div');
      lb.id = 'lightbox';
      lb.className = 'lightbox';   // 与本地图库查看器同一套样式 (放大/平移由 setupZoom 共同装上;
      lb.innerHTML = '<div class="lightbox-bg"></div>'
        + '<div class="lightbox-wrap">'
        + '<button class="lightbox-close" title="关闭 (Esc)">✕</button>'
        + '<button class="lightbox-prev hidden" title="上一页 (←)">‹</button>'
        + '<button class="lightbox-next hidden" title="下一页 (→)">›</button>'
        + '<div class="lightbox-img-wrap">'
        + '<div class="lb-loading">'
        + '<div class="lb-spinner"></div>'
        + '<span class="lb-loading-text"></span>'
        + '<button class="lb-retry" type="button" title="重新加载当前页">重试</button>'
        + '</div>'
        + '<img class="lightbox-img lb-layer" alt="">'
        + '<img class="lightbox-img lb-layer" alt="">'
        + '<button class="lightbox-reveal hidden" title="查看原图">🔒 显示</button>'
        + '<span class="lb-zoom-hint"></span>'
        + '</div>'
        + '<div class="lightbox-info">'
        + '<span class="lb-title"></span>'
        + '<span class="lb-meta"></span>'
        + '<span class="lb-file"></span>'
        + '<span class="lb-nav"></span>'
        + '<span class="lb-remote-ops">'
        + '<button class="lb-remote-hi" type="button" title="切换原图（默认低清）">🖼️ 显示原图</button>'
        + '<button class="lb-remote-dl" type="button" title="只下载当前这一页">⬇ 下载该页</button>'
        + '<a class="lb-remote-src" href="' + esc(origUrl) + '" target="_blank" rel="noopener" title="打开作品原网页">🔗 原网页</a>'
        + '</span>'
        + '</div>'
        + '<div class="lb-remote-strip lb-strip hidden"></div>'
        + '</div>';
      document.body.appendChild(lb);

      const wrap = lb.querySelector('.lightbox-img-wrap');
      const lay = lb.querySelectorAll('.lightbox-img.lb-layer');
      const loadingBox = lb.querySelector('.lb-loading');
      const loadingText = lb.querySelector('.lb-loading-text');
      const retryBtn = lb.querySelector('.lb-retry');
      const revealBtn = lb.querySelector('.lightbox-reveal');
      const lbTitle = lb.querySelector('.lb-title');
      const lbMeta = lb.querySelector('.lb-meta');
      const lbFile = lb.querySelector('.lb-file');
      const lbInfo = lb.querySelector('.lightbox-info');   // 量它的实测高度, 好把额度算准
      const lbNav = lb.querySelector('.lb-nav');
      const btnPrev = lb.querySelector('.lightbox-prev');
      const btnNext = lb.querySelector('.lightbox-next');
      const hiBtn = lb.querySelector('.lb-remote-hi');
      const dlBtn = lb.querySelector('.lb-remote-dl');
      const strip = lb.querySelector('.lb-remote-strip');
      let stripList = null;

      let pages = [], art = null, isR18 = false;
      let idx = 0, seq = 0, vis = 0, curNw = 0, curNh = 0;
      let hiOn = false;                 // 「显示原图」开关: 默认关 (先给低清, 省流量)
      let folded = lbStripFolded;       // 缩略图多选条是否收起
      const picked = new Set();         // 多选条里勾中的页号
      const blocked = (p) => p.status === 1 || p.status === 'in_queue';

      let z = null;   // setupZoom 的句柄 (在下面装上): 只有它知道当前是不是放大态
      const sizeWrap = (nw, nh) => {
        if (!nw || !nh) return;
        const zin = !!(z && z.isZoom());
        // 大图能吃多少: 展开多选条时下方还有信息行 + 工具行 + 缩略图 (~250px), 常态只能给 0.56 ——
        // 按本地那套会把多选条顶出视口 (弹窗整体不滚动, .lightbox-wrap 只 max-height 不 overflow);
        // 折叠后把省下的高度还给大图。
        const infoH = lbInfo ? lbInfo.offsetHeight : 0;
        const stripH = strip.offsetHeight;          // 收起的条 / 未加载时为 0
        const capNorm = window.innerHeight * (folded ? 0.72 : 0.56);
        const capZoom = Math.max(capNorm, window.innerHeight * 0.94 - infoH - stripH - 10);
        if (zin) {
          // 放大态: wrap 只是**取景窗** (图片元素自身已是自然尺寸, 溢出由 overflow:hidden 裁掉),
          // 所以不再跟图片比例走 —— 直接铺满可用区域 (2026-10-20: 取景窗此前
          // 只是按比例向外撑, 现改为直接铺满屏幕)。竖向扣掉信息行与工具行的**实测**高度
          // (弹窗不滚动, 多给就会把下方那行顶出视口), 下方那两行与 ✕ / ‹ › 才不会被顶出视野。
          wrap.style.width = Math.max(1, Math.round(window.innerWidth * 0.98)) + 'px';
          wrap.style.height = Math.max(1, Math.round(capZoom)) + 'px';
        } else {
          // 常态: 按图片比例「适配」进视口 (contain) 且不放大超过原尺寸
          const r = Math.min(window.innerWidth * 0.92 / nw, capNorm / nh, 1);
          wrap.style.width = Math.max(1, Math.round(nw * r)) + 'px';
          wrap.style.height = Math.max(1, Math.round(nh * r)) + 'px';
        }
        curNw = nw; curNh = nh;
      };
      // 窗口尺寸变化: 重排 + (放大态) 按新视口重新夹一遍平移量
      const onResize = () => { if (curNw && curNh) z.resync(); };
      window.addEventListener('resize', onResize);

      // 🔍 点图 1:1 放大 + 拖动平移 (与本地图库查看器共用同一支 setupZoom; 它按 isZoom() 取额度)。
      // 为什么需要: 弹窗里大图是按容器缩放的, master1200(低清) 与 img-original(原图) 在这个尺寸
      // 下都远超容器, 肉眼完全一样 —— 只有 1:1 看才比得出细节(以及 master1200 重编码的痕迹)。
      // 放大只重排**已经加载的**那一张, 不会顺手去取原图 (原图仍只在点「🖼️ 显示原图」时才请求)。
      z = setupZoom(lb, wrap, lay, () => sizeWrap(curNw, curNh), () => [curNw, curNh], {
        // 手机: 未放大时左右滑翻页 (远端多页作品同样适用)
        onPrev: () => showPage(idx - 1),
        onNext: () => showPage(idx + 1),
      });

      // 当前页加载状态: 每次 showPage 换 token, 旧回包 (成功/失败) 一律作废。
      // 关闭弹窗也递增 token, 迟到的图片回调不得再改界面或重新显示。
      let closed = false;

      // 加载完成指示: 转圈 + 「正在加载第 N 页」；失败时换成错误文案 + 重试按钮
      const setLoading = (text) => {
        loadingBox.hidden = false;
        loadingBox.classList.remove('is-error');
        loadingText.textContent = text || '';
      };
      const hideLoading = () => { loadingBox.hidden = true; };
      const showLoadError = (text) => {
        loadingBox.hidden = false;
        loadingBox.classList.add('is-error');
        loadingText.textContent = text;
      };

      // 把 url 放隐藏层; 必须解码成功且自然尺寸有效才算可用, 失败回调 false。
      // 新图就绪前不会撤下当前可见层, 由调用方按「换页/同页切原图」决定是否先隐藏。
      const loadIntoLayer = (url, token, view, isFull, done) => new Promise((resolve) => {
        if (!url) { resolve(false); return; }
        const pre = new Image();
        let settled = false;
        const finish = (ok) => { if (settled) return; settled = true; resolve(ok); };
        const stale = () => closed || token !== seq;
        const render = () => {
          if (stale()) { finish(false); return; }
          if (!(pre.naturalWidth > 0 && pre.naturalHeight > 0)) { finish(false); return; }
          const hid = 1 - vis;
          const im = lay[hid];
          const reveal = () => {
            if (stale()) { finish(false); return; }
            if (!(im.naturalWidth > 0 && im.naturalHeight > 0)) { finish(false); return; }
            if (isFull) view.fullShown = true;
            else if (view.fullShown) { finish(false); return; }
            im.classList.add('show');
            lay[vis].classList.remove('show');
            vis = hid;
            if (done) done(im);
            finish(true);
          };
          if (im.getAttribute('src') !== url) im.src = url;
          if (im.complete) reveal();
          else {
            im.onload = reveal;
            im.onerror = () => { if (stale()) { finish(false); return; } finish(false); };
          }
        };
        pre.onload = () => {
          if (stale()) { finish(false); return; }
          Promise.resolve(pre.decode ? pre.decode() : undefined).catch(() => {}).then(render);
        };
        pre.onerror = () => finish(false);
        pre.src = url;
      });

      // 远端图一律走 /api/img 防盗链代理 (i.pximg.net 不带 Referer 会 403)
      const proxied = (u) => u ? imgSrc(u, {}) : '';
      // 安全模式 + R18: 未解锁当前页时**不返回真实地址**, 一律占位 (浏览器从不请求 R18 像素)
      const urlsOf = (pg) => (getSafemode() && isR18 && !pg._reveal)
        ? { t: R18_MASK_SVG, f: R18_MASK_SVG }
        : { t: proxied(pg.low || pg.high), f: proxied(pg.high || pg.low) };
      const thumbOf = (pg) => (getSafemode() && isR18 && !pg._reveal)
        ? R18_MASK_SVG : proxied(pg.thumb || pg.small || pg.low);

      function syncStripCur() {
        if (!stripList) return;
        stripList.querySelectorAll('.lb-strip-item').forEach((el) => {
          el.classList.toggle('cur', Number(el.dataset.i) === idx);
        });
      }

      function showPage(i) {
        if (!pages.length) return;
        const prevIdx = idx;
        idx = (i + pages.length) % pages.length;
        const token = ++seq;
        const pg = pages[idx];
        const pgNo = idx + 1;
        // 同页切「低清 ↔ 原图」: 保留当前可见版本, 只显示加载反馈; 换页则立即撤下上一张
        const keepVisible = idx === prevIdx && !!lay[vis].classList.contains('show');
        const view = { fullShown: false };
        const needBlur = !!(getSafemode() && isR18 && !pg._reveal);
        lay.forEach((el) => el.classList.toggle('blur-r18', needBlur));
        revealBtn.classList.toggle('hidden', !needBlur);
        z.setBlocked(needBlur);   // 打码页不给放大 (占位图 1:1 放大只会露出一块小矩形)
        lbTitle.textContent = (art && art.title) || '（无标题）';
        lbMeta.textContent = ((art && (art.author_name || art.author_id)) || '未知作者')
          + ' · #' + aid + (isR18 ? (getSafemode() ? ' · R18（安全模式已打码）' : ' · R18') : '');
        lbNav.textContent = pages.length > 1 ? (idx + 1) + ' / ' + pages.length : '';
        btnPrev.classList.toggle('hidden', pages.length <= 1);
        btnNext.classList.toggle('hidden', pages.length <= 1);
        lbFile.textContent = (pg.width && pg.height) ? pg.width + '×' + pg.height : '';
        if (pg.width && pg.height) sizeWrap(pg.width, pg.height);
        if (!keepVisible) lay.forEach((el) => el.classList.remove('show'));
        const { t, f } = urlsOf(pg);
        const hiDifferent = !!(f && f !== t);
        const fitFrom = (im) => { if (im && im.naturalWidth) sizeWrap(im.naturalWidth, im.naturalHeight); };
        setLoading('正在加载第 ' + pgNo + ' 页');
        // 一次只加载一个层, 避免低清/原图同时写同一个隐藏层互相覆盖。
        // 显式开了「显示原图」就优先原图; 默认低清; 首选版本失败再试另一个版本。
        const firstIsFull = !!(hiOn && hiDifferent);
        const firstUrl = firstIsFull ? f : t;
        const secondUrl = hiDifferent ? (firstIsFull ? t : f) : '';
        const firstP = loadIntoLayer(firstUrl, token, view, firstIsFull, (im) => {
          fitFrom(im);
          if (firstIsFull && im && im.naturalWidth) {
            lbFile.textContent = im.naturalWidth + '×' + im.naturalHeight;
          }
        });
        (async () => {
          const firstOk = await firstP;
          if (closed || token !== seq) return;
          if (firstOk) { hideLoading(); return; }
          if (secondUrl) {
            const secondOk = await loadIntoLayer(secondUrl, token, view, false, fitFrom);
            if (closed || token !== seq) return;
            if (secondOk) { hideLoading(); return; }
          }
          if (keepVisible) { hideLoading(); return; }   // 同页切原图失败: 保留普通版
          showLoadError('第 ' + pgNo + ' 页加载失败');
        })();
        // 换页才收缩放; 同一页切「低清 ↔ 原图」保留放大状态 —— 那正是要 1:1 比清晰度的场合
        if (z.isZoom() && idx !== prevIdx) z.zoomTo(false);
        syncStripCur();
      }

      // 折叠/展开多选条: 收起只留一条工具行, 把竖向空间还给大图 (并同步重排大图尺寸)
      const applyFold = () => {
        if (!stripList) return;
        strip.classList.toggle('folded', folded);
        const b = strip.querySelector('.lb-remote-fold');
        if (b) b.textContent = folded ? '▸ 展开缩略图' : '▾ 收起缩略图';
        lbStripFolded = folded;                  // 记住本次选择, 下次打开沿用
        if (curNw && curNh) sizeWrap(curNw, curNh);
      };

      // 缩略图多选条: 勾几页 → 「下载选中页」; 点格子本身 = 切到那一页
      const renderStrip = () => {
        const cand = pages.filter((p) => !blocked(p));
        const allSel = cand.length > 0 && cand.every((p) => picked.has(p.page_num));
        const list = pages.map((pg, i) => {
          const done = pg.status === 1, queued = pg.status === 'in_queue';
          const locked = done || queued;
          return '<div class="lb-strip-item' + (i === idx ? ' cur' : '') + (locked ? ' is-done' : '')
            + '" data-i="' + i + '" data-pn="' + esc(pg.page_num) + '">'
            + '<img class="lb-strip-thumb" src="' + esc(thumbOf(pg)) + '" alt="" loading="lazy" decoding="async">'
            + '<div class="lb-strip-meta">第 ' + (i + 1) + ' 页 · p' + esc(pg.page_num)
            + (pg.is_extra ? '<span class="lb-strip-tag">附加</span>' : '') + '</div>'
            + '<label class="lb-remote-pick"><input type="checkbox" data-pn="' + esc(pg.page_num) + '"'
            + (locked ? ' disabled' : (picked.has(pg.page_num) ? ' checked' : '')) + '>'
            + '<span>' + (done ? '✓ 已入库' : (queued ? '⏳ 已加入' : '下载')) + '</span></label>'
            + '</div>';
        }).join('');
        strip.innerHTML = '<div class="lb-strip-hint">勾选要下载的页 → 「下载选中页」；已入库的页标 ✓ 并灰掉</div>'
          + '<div class="lb-remote-strip-bar">'
          + '<button class="lb-remote-fold" type="button"></button>'
          + '<label class="lb-remote-all"><input type="checkbox"' + (allSel ? ' checked' : '')
          + '><span>全选</span></label>'
          + '<span class="lb-remote-count">已选 ' + picked.size + ' 页 · 共 ' + pages.length
          + ' 页 · 未下载 ' + cand.length + ' 页</span>'
          + '<button class="lb-remote-dlsel" type="button">⬇ 下载选中页</button>'
          + '</div>'
          + '<div class="lb-strip-list">' + list + '</div>';
        strip.classList.remove('hidden');
        stripList = strip.querySelector('.lb-strip-list');
        applyFold();
      };

      const doDownload = pns => shoppingCart.addPages({
        pns, pages, blocked, aid, art, picked, renderStrip,
      });

      const onSafeMode = ev => {
        if (!ev.detail?.enabled || !isR18 || !pages.length) return;
        pages.forEach(pg => { pg._reveal = false; });
        lay.forEach(el => el.classList.remove('show'));
        showPage(idx);
        renderStrip();
      };
      window.addEventListener('vixiq:safemode', onSafeMode);
      const closeLb = () => {
        window.removeEventListener('vixiq:safemode', onSafeMode);
        closed = true;
        seq++;              // 关闭后迟到的加载成功/失败不得再更新界面
        window.removeEventListener('resize', onResize);
        z.teardown();       // 摘掉放大/平移那几个 window 监听 (不摘会在关窗后继续响应鼠标)
        document.removeEventListener('keydown', onKey);
        lb.remove();
      };
      lb.addEventListener('vixiq:close', closeLb, { once: true });
      const onKey = (e) => {
        if (e.key === 'Escape') closeLb();
        else if (e.key === 'ArrowLeft') showPage(idx - 1);
        else if (e.key === 'ArrowRight') showPage(idx + 1);
      };
      document.addEventListener('keydown', onKey);
      lb.addEventListener('click', (e) => {
        if (e.target === lb || e.target.closest('.lightbox-close') || e.target.closest('.lightbox-bg')) closeLb();
      });
      revealBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (pages[idx]) pages[idx]._reveal = true;
        showPage(idx);
        renderStrip();
      });
      retryBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        showPage(idx);      // 只重试当前页; token 机制会作废这次之前的迟到回包
      });
      btnPrev.addEventListener('click', (ev) => { ev.stopPropagation(); showPage(idx - 1); });
      btnNext.addEventListener('click', (ev) => { ev.stopPropagation(); showPage(idx + 1); });
      hiBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const pg = pages[idx];
        if (getSafemode() && isR18 && pg && !pg._reveal) {
          toast('安全模式下需先点「🔒 显示」解锁本页', 'info'); return;
        }
        if (!hiOn && !(pg && pg.high) ) {   // 没有原图地址就别空转一趟
          toast('这个作品没有提供原图地址', 'info'); return;
        }
        hiOn = !hiOn;
        hiBtn.textContent = hiOn ? '🖼️ 显示低清' : '🖼️ 显示原图';
        showPage(idx);
      });
      dlBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (pages[idx]) doDownload([pages[idx].page_num]);
      });
      strip.addEventListener('click', (ev) => {
        if (ev.target.closest('.lb-remote-fold')) { folded = !folded; applyFold(); return; }
        if (ev.target.closest('.lb-remote-all')) {
          ev.preventDefault();     // 自己算全选态, 不吃原生 label 的切换
          const cand = pages.filter((p) => !blocked(p));
          const allSel = cand.length > 0 && cand.every((p) => picked.has(p.page_num));
          cand.forEach((p) => { if (allSel) picked.delete(p.page_num); else picked.add(p.page_num); });
          renderStrip();
          return;
        }
        if (ev.target.closest('.lb-remote-dlsel')) { doDownload([...picked]); return; }
        const pick = ev.target.closest('.lb-remote-pick');
        if (pick) {
          const box = pick.querySelector('input[type="checkbox"]');
          if (!box || box.disabled) return;
          // 不让 label/checkbox 自己改状态, 一律由 picked 集合驱动 —— 否则勾选态与计数文案
          // 会各走各的 (原生的 checked 改了, 我们的 Set 没改)。
          ev.preventDefault();
          const n = Number(box.dataset.pn);
          if (picked.has(n)) picked.delete(n); else picked.add(n);
          renderStrip();
          return;
        }
        const item = ev.target.closest('.lb-strip-item');
        if (item) showPage(Number(item.dataset.i));
      });

      let data = null;
      try {
        data = await api('/api/artwork/' + encodeURIComponent(aid) + '/pages');
        if (closed) return;
      } catch (e) {
        if (closed) return;
        hideLoading();
        hiBtn.classList.add('hidden');
        dlBtn.classList.add('hidden');
        z.setBlocked(true);   // 没图可放, 别留一句「点击图片放大」
        lbFile.textContent = '加载失败：' + e.message;
        return;
      }
      // 没登录: 明确说清原因 + 只留「🔗 原网页」(不要一个空白弹窗)
      if (!data || data.status === 'need_login') {
        hideLoading();
        hiBtn.classList.add('hidden');
        dlBtn.classList.add('hidden');
        z.setBlocked(true);
        lbFile.textContent = (data && data.text)
          || '需要先在设置页登录 pixiv 才能查看原图 / 下载';
        return;
      }
      if (data.status !== 'ok' || !Array.isArray(data.pages) || !data.pages.length) {
        hideLoading();
        hiBtn.classList.add('hidden');
        dlBtn.classList.add('hidden');
        z.setBlocked(true);
        lbFile.textContent = (data && data.text) || '没有取到该作品的页列表';
        return;
      }
      art = data.artwork || {};
      isR18 = !!art.is_r18;
      pages = data.pages.map((p) => ({ ...p }));
      showPage(0);
      renderStrip();
    }

    return { openRemoteLightbox };
  }

  window.VixiqLightboxRemote = { create };
})();
