(function () {
  'use strict';

  function create({
    setupZoom, getSafemode, R18_MASK_SVG, fmtSize, pageIsExtra, esc, api, toast,
    libraryJpg, cancelJpgConvert, openJpgConvert, retryJpgRecycle, closeLibModal,
    openWallCrop, wallFullUrl,
  }) {
    // 父容器尺寸由 JS 按图片自然比例显式设定(叠层 absolute 不撑开父容器), 缩略图/原图
    // 同画幅 → 换层只有透明度过渡, 无布局跳变、无闪烁; 可见层绝不中途改 src。
    function openLightbox(w, pageList, nav) {
      cancelJpgConvert();    // 上一张的转换弹窗/预览不应跨作品残留
      const old = document.getElementById('lightbox');
      if (old) old.dispatchEvent(new Event('vixiq:close'));

      // pageList: 作品视图传该作品的库内页清单 (每页 {page_num,url,...}), 可翻页;
      // 图片视图/搜索页不传 → 只有当前这一张
      // nav: {items, index} = 图库当前这一页的卡片清单 + 本卡序号。给了它就在右下角多一个
      //      「下个作品 / 下一张」按钮: 作品视图切到下一个作品, 图片视图切到下一张图片
      //      (左右键只在作品内翻页, 跨卡片另给入口)。
      let cur = w;
      let pages = (Array.isArray(pageList) && pageList.length) ? pageList : [w];
      const navItems = (nav && Array.isArray(nav.items) && nav.items.length) ? nav.items : null;
      let navIdx = (nav && Number.isInteger(nav.index) && nav.index >= 0) ? nav.index : -1;
      let idx = 0, seq = 0, vis = 0, curNw = 0, curNh = 0, curPg = null;
      // 打开期间切到安全模式: 这份查看器不再信任旧分级, 在本窗口内一律占位 (重开才按新分级)。
      let sfForcedMask = false;
      // 页数组与图库共享，单图解锁只在本次查看期间生效。
      let revealed = new WeakSet();

      const lb = document.createElement('div');
      lb.id = 'lightbox';
      lb.className = 'lightbox';
      lb.innerHTML = '<div class="lightbox-bg"></div>'
        + '<div class="lightbox-wrap">'
        + '<button class="lightbox-close" title="关闭 (Esc)">✕</button>'
        // 右下角跨卡片按钮组 (上个/下个); 无 navItems(搜索页) 时不建
        + (navItems ? '<div class="lightbox-nav-items">'
          + '<button class="lightbox-prev-item" type="button"></button>'
          + '<button class="lightbox-next-item" type="button"></button></div>' : '')
        // 左右翻页按钮**总是**建出来 (只有多页作品才显示): 跨卡片切换时当前卡可能是单张,
        // 若按需增删元素就得在建/删之间来回折腾, 交给 showPage 按 pages.length 切显隐更省事
        + '<button class="lightbox-prev" title="上一张 (←)">‹</button>'
        + '<button class="lightbox-next" title="下一张 (→)">›</button>'
        + '<div class="lightbox-img-wrap">'
        + '<div class="lb-spinner"></div>'
        + '<img class="lightbox-img lb-layer" alt="">'
        + '<img class="lightbox-img lb-layer" alt="">'
        + '<button class="lightbox-reveal hidden" title="查看原图">🔒 显示</button>'
        + '<span class="lb-zoom-hint"></span>'
        + '</div>'
        + '<div class="lightbox-info">'
        + '<span class="lb-title"></span>'
        + '<span class="lb-meta"></span>'
        + '<span class="lb-file"></span>'
        + '<span class="lb-format"></span>'
        + '<span class="lb-nav"></span>'
        + '<button class="lb-reorder-btn" type="button" title="调整这个作品内的页序">↔ 调整页序</button>'
        + '<button class="lb-jpg-btn hidden" type="button" title="把当前 PNG 重新编码为 JPG">🗜️ 转为 JPG</button>'
        + '<button class="lb-recycle-btn hidden" type="button" title="重试把旧 PNG 送进系统回收站">♻ 重试回收旧 PNG</button>'
        + '</div>'
        + '<div class="lb-strip hidden">'
        + '<div class="lb-strip-hint">点 ◀ ▶ 调整页序（第 N 张即浏览顺序），改完点「完成」；文件会同步重命名</div>'
        + '<div class="lb-strip-list"></div>'
        + '<button class="lb-strip-done" type="button">完成</button>'
        + '</div>'
        // 「设为壁纸」与 ‹ › 同一套圆形浮按钮 (不挤在信息行里, 也不跟页序按钮抢位置);
        // 点它先关掉查看器再进裁剪, 否则裁剪弹窗底下还压着大图, 看着像没关掉。
        + '<button class="lightbox-wall hidden" type="button" title="把当前这张设为桌面壁纸">🖼️</button>'
        + '</div>';
      document.body.appendChild(lb);

      const wrap = lb.querySelector('.lightbox-img-wrap');
      const lay = lb.querySelectorAll('.lightbox-img.lb-layer');
      const spinner = lb.querySelector('.lb-spinner');
      const revealBtn = lb.querySelector('.lightbox-reveal');
      const lbTitle = lb.querySelector('.lb-title');
      const lbMeta = lb.querySelector('.lb-meta');
      const lbFile = lb.querySelector('.lb-file');
      const lbFormat = lb.querySelector('.lb-format');
      const jpgBtn = lb.querySelector('.lb-jpg-btn');
      const recycleBtn = lb.querySelector('.lb-recycle-btn');
      const lbInfo = lb.querySelector('.lightbox-info');   // 量信息行实测高度, 好把放大态竖屏额度算准
      const lbNav = lb.querySelector('.lb-nav');
      const wallBtn = lb.querySelector('.lightbox-wall');
      const btnPrev = lb.querySelector('.lightbox-prev');
      const btnNext = lb.querySelector('.lightbox-next');
      const prevItemBtn = lb.querySelector('.lightbox-prev-item');
      const nextItemBtn = lb.querySelector('.lightbox-next-item');

      // 右下角跨卡片按钮的文案/提示: 图片视图(主键带「|」)= 上一张/下一张图,
      // 作品视图 = 上个/下个作品。每次换卡片都要重画 —— 标题与「第 N / 共 M 个」都得跟着走。
      const refreshNavBtn = () => {
        if (!nextItemBtn) return;
        const isImageCard = String(cur._key || '').indexOf('|') >= 0;
        const pos = '（当前第 ' + (navIdx + 1) + ' / ' + navItems.length + ' 个，到头会绕回另一端）';
        nextItemBtn.textContent = isImageCard ? '下一张 ▸' : '下个作品 ▸';
        nextItemBtn.title = '切到下一个卡片' + pos + ' · 快捷键 PageDown';
        if (prevItemBtn) {
          prevItemBtn.textContent = isImageCard ? '◂ 上一张' : '◂ 上个作品';
          prevItemBtn.title = '切到上一个卡片' + pos + ' · 快捷键 PageUp';
        }
      };
      // 「↔ 调整页序」是否可用: 只对本地库内、多页、页码齐全且唯一的卡片开放 (远端搜索结果/单张不开放)。
      // 写成函数而非一次性常量 —— 跨卡片切换后页清单与作品 ID 都变了, 每次显示都要重算。
      const canReorderNow = () => {
        const s = new Set(pages.map(p => p.page_num));
        return pages.length >= 2
          && pages.every(p => p.page_num != null && s.size === pages.length
            && String(p.url || '').startsWith('/api/'))
          && !!cur.artwork_id;
      };

      // 该页的缩略图 URL(默认已带 thumb=1, 浏览器缓存/480px 秒开) 与 原图 URL
      // 安全模式 + R18: **不返回真实地址**, 一律给占位图 —— 浏览器从不请求 R18 像素;
      // 用户在弹窗里点「 显示」才把该张标记为已解锁 (pg._reveal), 此时才去加载原图。
      const urlsOf = (pg) => {
        if (getSafemode() && (sfForcedMask || pg.is_r18
            || (pages[0] && pages[0].is_r18 || cur.is_r18)) && !pg._reveal)
          return { t: R18_MASK_SVG, f: R18_MASK_SVG };
        const raw0 = (pg.url || (pg.image_urls || [])[0] || '').trim();
        if (!raw0) return { t: '', f: '' };
        // 用户在大图里点过「🔒 显示」: 显式解锁这一张。壁纸/回收站等入口
        // 后端默认仍按安全模式拦截, 这里带标记只让本次大图请求读真实字节;
        // 卡片与列表 URL 不带该标记, 安全模式照旧遮挡。
        let raw = raw0;
        if (pg._reveal && raw.startsWith('/api/')) {
          raw += (raw.indexOf('?') >= 0 ? '&' : '?') + '_reveal=1';
        }
        if (raw.startsWith('/api/')) {
          const f = raw.replace(/[?&]thumb=1/g, '');
          const t = (f.indexOf('?') >= 0 ? f + '&' : f + '?') + 'thumb=1';
          return { t, f };
        }
        return { t: raw, f: raw };   // 远端图: 没有本地缩略图, 原图即缩略图
      };

      // 原图就绪 → 更新「宽×高 · 大小」信息行。
      // 两点讲究 (「左右切换时那些文字会闪烁」):
      //   ① 只算一次字符串、**值没变不碰 DOM** —— 解码回调算出的尺寸常与库内已记录的一致,
      //      旧写法每次都先清空再重填, 于是每翻一页这行字都闪一下;
      //   ② 只取本页已知的字段拼装: 库内**没有**宽高的页(全库 318 页, 多为非首页)以前会先
      //      清成空白、等原图解码后再冒出尺寸 —— 现在传进 pg 就能立刻显示已知的大小,
      //      不再有「先消失再出现」的空窗。
      const updateDim = (w_, h_, pg) => {
        let txt = (w_ && h_) ? w_ + '×' + h_ : '';
        if (pg && pg.file_size) txt += (txt ? ' · ' : '') + fmtSize(pg.file_size);
        if (txt !== lbFile.textContent) lbFile.textContent = txt;
      };

      // 按图片自然比例把父容器设定为「适配视口后的像素尺寸」→ 换层时容器零变化
      let z = null;   // setupZoom 的句柄 (在下面装上): 只有它知道当前是不是放大态
      const sizeWrap = (nw, nh) => {
        if (!nw || !nh) return;
        const zin = !!(z && z.isZoom());
        const capNorm = window.innerHeight * 0.85;
        const capZoom = Math.max(capNorm, window.innerHeight * 0.94
          - (lbInfo ? lbInfo.offsetHeight : 0) - lb.querySelector('.lb-strip').offsetHeight - 10);
        if (zin) {
          // 放大态: wrap 只是**取景窗** (图片元素自身已是自然尺寸, 溢出由 overflow:hidden 裁掉),
          // 所以不再跟图片比例走 —— 直接铺满可用区域 (2026-10-20: 取景窗此前
          // 只是按比例向外撑, 现改为直接铺满屏幕)。竖向扣掉信息行与页序条的**实测**
          // 高度, 下方那两行与 ✕ / ‹ › 才不会被顶出视野。
          wrap.style.width = Math.max(1, Math.round(window.innerWidth * 0.98)) + 'px';
          wrap.style.height = Math.max(1, Math.round(capZoom)) + 'px';
        } else {
          // 常态: 按图片比例「适配」进视口 (contain) 且不放大超过原尺寸 —— 换层时容器零变化
          const r = Math.min(window.innerWidth * 0.92 / nw, capNorm / nh, 1);
          wrap.style.width = Math.max(1, Math.round(nw * r)) + 'px';
          wrap.style.height = Math.max(1, Math.round(nh * r)) + 'px';
        }
        curNw = nw; curNh = nh;
      };
      // 窗口尺寸变化: 重排 + (放大态) 按新视口重新夹一遍平移量
      const onWinResize = () => { if (curNw && curNh) z.resync(); };
      window.addEventListener('resize', onWinResize);
      // 🔍 点图 1:1 放大 + 拖动平移 (与远程大图弹窗共用同一支; 下沉到本地图库)
      z = setupZoom(lb, wrap, lay, () => sizeWrap(curNw, curNh), () => [curNw, curNh], {
        // 手机: 未放大时左右滑翻页 (桌面鼠标不触发)
        onPrev: () => { if (pages.length > 1) showPage(idx - 1); },
        onNext: () => { if (pages.length > 1) showPage(idx + 1); },
      });

      // 关闭查看器: 点背景 / 关闭按钮 / Esc / 设为壁纸 都走这一处 ——
      // 不摘 window 监听的话, 关窗后 resize 与方向键还会继续响应。
      const closeLb = () => {
        seq++;
        window.removeEventListener('resize', onWinResize);
        window.removeEventListener('vixiq:safemode', onSafeMode);
        if (z) z.teardown();
        document.removeEventListener('keydown', onKey);
        if (libraryJpg.isOpen()) closeLibModal();
        cancelPending();   // 关窗时把没下完的图也停掉 (手机流量/连接都省下来)
        lb.remove();
      };
      lb.addEventListener('vixiq:close', closeLb, { once: true });

      // 打开大图后开启安全模式: 立刻收回已解锁状态并按新分级重画, 不再保留真实像素。
      const onSafeMode = (ev) => {
        if (!(ev && ev.detail && ev.detail.enabled)) return;
        sfForcedMask = true;
        revealed = new WeakSet();

        // 立即撤下当前可见像素, 再按占位重画 (不等任何网络回包)
        lay.forEach(el => el.classList.remove('show'));
        showPage(idx);
      };
      window.addEventListener('vixiq:safemode', onSafeMode);

      if (jpgBtn) {
        jpgBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const pg = curPg || {};
          if (!pg.artwork_id) { toast('这张图没有可用的作品页记录', 'err'); return; }
          openJpgConvert(pg.artwork_id, Number(pg.page_num) || 0, pg.title || '');
        });
      }

      if (recycleBtn) {
        recycleBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const pg = curPg || {};
          if (!pg.artwork_id) return;
          retryJpgRecycle(pg.artwork_id, Number(pg.page_num) || 0);
        });
      }

      // 大图里直接设为壁纸: 取当前显示层, 交给裁剪界面
      if (wallBtn) {
        wallBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const pg = curPg || {};
          const im = lay[vis];
          const src = (im && im.getAttribute('src')) || pg.url || pg.local_path || '';
          if (!pg.artwork_id || !src) { toast('这张图还没有本地文件', 'err'); return; }
          closeLb();      // 先退出大图: 裁剪是独立弹窗, 底下不该还压着查看器
          openWallCrop(pg.artwork_id, Number(pg.page_num) || 0, wallFullUrl(src));
        });
      }

      // 正在预载的原图/缩略图。翻页时**必须取消**上一页没下完的请求:
      // 手机经隧道看图时一张原图 5~15MB, 连点几页会同时占满 6 条连接, 新页只能排在后面,
      // 表现就是「页码变了, 图还是第一张」(2026-11-17 手机端实测)。
      const pending = new Set();
      const cancelPending = () => {
        pending.forEach((p) => {
          p.onload = null;
          p.onerror = null;
          try { p.src = ''; } catch (e) { /* 取消失败不影响显示 */ }
        });
        pending.clear();
      };

      // 把 url 放到「当前隐藏层」, 后台 Image 加载+decode 完成后才在隐藏层落 src,
      // 再淡入新层、淡出旧层 —— 可见层从不中途改 src, 全程无空白帧。
      // st: showPage 每次调用独立的 {fullShown} 状态; isFull: 是否为原图(缩略图晚到则丢弃)。
      const swapLayer = (url, token, st, isFull, done) => {
        if (!url) { if (done) done(null); return; }
        const pre = new Image();
        pending.add(pre);
        const render = () => {
          pending.delete(pre);
          if (token !== seq) return;
          const hid = 1 - vis;   // 渲染时再取「当前隐藏层」
          const im = lay[hid];
          if (im.getAttribute('src') !== url) im.src = url;   // 解码缓存命中, 隐藏层瞬间有内容
          const showIt = () => {
            if (token !== seq || im.getAttribute('src') !== url) return;
            if (isFull) st.fullShown = true;
            else if (st.fullShown) return;      // 缩略图后到但原图已显示 → 丢弃, 防模糊覆盖清晰
            im.classList.add('show');
            lay[vis].classList.remove('show');
            vis = hid;
            spinner.style.display = 'none';
            if (done) done(im);
            window.setTimeout(() => {
              if (token === seq && !lay[1 - vis].classList.contains('show')
                  && lay[1 - vis].getAttribute('src')) lay[1 - vis].removeAttribute('src');
            }, 300);
          };
          if (im.complete) showIt();
          else { im.onload = showIt; im.onerror = () => { if (token === seq) showIt(); }; }
        };
        pre.onload = () => {
          if (token !== seq) return;
          Promise.resolve(pre.decode ? pre.decode() : undefined).catch(() => {}).then(render);
        };
        pre.onerror = render;   // 加载失败也尽力渲染, 绝不留白
        pre.src = url;
      };

      function showPage(i) {
        const prevIdx = idx;
        idx = (i + pages.length) % pages.length;
        const token = ++seq;
        cancelPending();      // 上一页还没下完的图先停掉, 别跟这一页抢连接
        const pg = Object.assign({}, cur, pages[idx], { _reveal: revealed.has(pages[idx]) });   // 页面字段覆盖作品字段
        curPg = pg;
        lb.dataset.artworkId = pg.artwork_id || '';
        lb.dataset.pageNum = String(Number(pg.page_num) || 0);
        libraryJpg.closeIfDifferent(pg);
        const st = { fullShown: false };
        // 安全模式提示跟随当前开关状态实时变化 (已解锁的那张不再打码)
        const needBlur = !!(getSafemode() && pg.is_r18 && !pg._reveal);
        lay.forEach(el => el.classList.toggle('blur-r18', needBlur));
        revealBtn.classList.toggle('hidden', !needBlur);
        z.setBlocked(needBlur);   // 打码页不给放大 (占位图 1:1 放大只会露出一块小矩形)
        lbTitle.textContent = pg.title || '（无标题）';
        lbMeta.textContent = (pg.author_name || pg.author_id || '未知作者')
          + (pg.artwork_id ? ' · #' + pg.artwork_id : '')   // 壁纸夹里的历史文件可能没有归属
          + (pg.is_r18 ? (getSafemode() ? ' · R18（安全模式已打码）' : ' · R18') : '');
        lbNav.textContent = pages.length > 1 ? (idx + 1) + ' / ' + pages.length : '';
        if (btnPrev) btnPrev.style.display = pages.length > 1 ? '' : 'none';
        if (btnNext) btnNext.style.display = pages.length > 1 ? '' : 'none';
        // 「↔ 调整页序」与右下角「下个作品/下一张」都随当前卡片重算: 换卡片后页清单、
        // 作品 ID 都变了, 一次算好显示态, 免得点了按钮操作到上一张卡片的页
        if (reorderBtn) reorderBtn.classList.toggle('hidden', !canReorderNow());
        if (wallBtn) wallBtn.classList.toggle('hidden', !pg.artwork_id);
        libraryJpg.updateViewer(lb, pg, jpgBtn, recycleBtn, lbFormat, () => token === seq);
        refreshNavBtn();
        updateDim(pg.width, pg.height, pg);
        if (pg.width && pg.height) sizeWrap(pg.width, pg.height);

        const { t, f } = urlsOf(pg);
        const fitFrom = (im) => { if (im && im.naturalWidth) sizeWrap(im.naturalWidth, im.naturalHeight); };
        spinner.style.display = '';      // 换页先给反馈: 旧图还在, 但要让用户知道正在取新页
        // 缩略图(缓存秒开)先淡入垫底; 原图解码后在隐藏层就绪再淡入 → 全程无空白
        swapLayer(t, token, st, false, fitFrom);
        // 原图**晚 220ms**再请求: 先让缩略图占住屏; 快速连翻时这一页已被换掉就直接跳过,
        // 不会出现「每页都排着一张大图」把手机连接占满 (页码变了图不变的主因)。
        window.setTimeout(() => {
          if (token !== seq) return;
          swapLayer(f, token, st, true, (im) => {
            fitFrom(im);
            updateDim(im ? im.naturalWidth : pg.width, im ? im.naturalHeight : pg.height, pg);
          });
        }, 220);
        // 这里**不再**预取相邻页原图。
        // 原写法一次翻页就悄悄下两张 img-original (各 1~9MB), 既费流量, 又跟当前这张抢同一
        // 域名的 6 条并发连接 —— 看起来就是「连低清都要等很久」。
        // 换页才收缩放; 同一页里的「缩略图 ↔ 原图」切换保留放大状态 —— 那正是要 1:1 看细节的场合
        if (z.isZoom() && idx !== prevIdx) z.zoomTo(false);
      }

      // 安全模式: 点「🔒 显示」解锁**当前这一张** (仅本次, 不取消安全模式)
      // 解锁 = 允许去加载这张的真实原图 (在此之前浏览器从未请求过它的像素)
      revealBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (pages[idx]) revealed.add(pages[idx]);
        showPage(idx);
      });

      if (btnPrev) btnPrev.addEventListener('click', (ev) => { ev.stopPropagation(); showPage(idx - 1); });
      if (btnNext) btnNext.addEventListener('click', (ev) => { ev.stopPropagation(); showPage(idx + 1); });

      // ---- ↔ 页序调整 (2026-09-17 需求: 手动认领/自动溯源可能把页挂反, 要能事后调) ----
      // 可用性判据见 canReorderNow (跨卡片切换时由 showPage 重算显隐), 这里只管取元素。
      const reorderBtn = lb.querySelector('.lb-reorder-btn');
      const strip = lb.querySelector('.lb-strip');
      const stripList = lb.querySelector('.lb-strip-list');
      const stripDone = lb.querySelector('.lb-strip-done');
      // 页码空洞 = 「原网页该有的页(0..total_pages-1)」里本地缺的那些 (删过页/认领后留洞)。
      // 有洞时服务端会拒绝整体调序 order(那会把洞悄悄压实、完整性跟着变), 所以:
      //   · ◀▶ 改发 assign(只交换这两页的页号, 洞与其它页一个都不动);
      //   · 附加页多一个「↳ 填 pN」按钮, 把空位真正补上 (后新增)。
      const holesOf = () => {
        const have = new Set(pages.map(p => Number(p.page_num)));
        const tp = Number(cur.total_pages) || 0;   // 按当前卡片算, 换卡片后页数可能不同
        let hi = tp > 0 ? tp : 0;
        if (!hi) have.forEach(n => { hi = Math.max(hi, n + 1); });
        const out = [];
        for (let n = 0; n < hi; n++) if (!have.has(n)) out.push(n);
        return out;
      };
      let reorderBusy = false;
      const renderStrip = () => {
        // R18 打码与大图同一规则: 安全模式开启时页序条里也是占位图 (走 urlsOf, 不请求真实像素)
        const stripBlur = getSafemode() && cur.is_r18 ? ' blur-r18' : '';
        const hole = holesOf()[0];
        stripList.innerHTML = pages.map((pg, i) => {
          const isExtra = pageIsExtra(cur, pg);
          const extra = isExtra ? '<span class="lb-strip-tag">附加</span>' : '';
          // 只有「附加页」(页号超出原网页页数) 能填洞 —— 原网页那几页不该被改号,
          // 否则等于伪造 pixiv 的页序。判据与卡片一致: 看**位置**, 不看当初的记录。
          const fill = (hole != null && isExtra)
            ? `<button type="button" data-act="fill" title="把这张附加页改成空出来的第 p${hole} 页（其余页号不动）">↳ 填 p${hole}</button>`
            : '';
          return `<div class="lb-strip-item${i === idx ? ' cur' : ''}" data-i="${i}" data-pn="${esc(pg.page_num)}">`
            + `<img class="lb-strip-thumb${stripBlur}" src="${esc(urlsOf(pg).t)}" alt="" loading="lazy" decoding="async">`
            + `<div class="lb-strip-meta">第 ${i + 1} 张 · p${pg.page_num}${extra}</div>`
            + '<div class="lb-strip-ops">'
            + `<button type="button" data-act="prev" title="前移一位"${i === 0 ? ' disabled' : ''}>◀</button>`
            + `<button type="button" data-act="next" title="后移一位"${i === pages.length - 1 ? ' disabled' : ''}>▶</button>`
            + fill
            + '</div></div>';
        }).join('')
          // 有洞时把「洞」也显式列出来, 用户才知道「填 pN」到底在填哪儿
          + (hole != null
            ? `<div class="lb-strip-gap" title="原网页第 p${hole} 页本地缺失（被删了 / 还没补）">`
              + `🕳 空位 · p${hole}${holesOf().length > 1 ? ` （另有 ${holesOf().length - 1} 个）` : ''}`
              + '</div>'
            : '');
      };
      // 重排成功后**从服务端重取该作品的页清单**再重建页序。
      // 不用前端猜文件名: 文件名不变、内容互换是页序调整的常态(第 N 张 = p{N}),
      // 而服务端 URL 带内容版本令牌 (?,v=...), 只有它才能保证浏览器不吃 30 天旧缓存
      // —— 这就是"调了却没调 / 封面还是那样"的根因。
      const refetchPages = async () => {
        const rr = await api('/api/library/items?q=&only='
          + encodeURIComponent(String(cur.artwork_id))
          + '&r18=&view=artwork&limit=1&offset=0');
        const it = (rr.items || [])[0];
        if (!it || !Array.isArray(it.pages) || !it.pages.length) {
          throw new Error('服务端没有返回该作品的页清单');
        }
        pages.splice(0, pages.length, ...it.pages);
      };
      {
        reorderBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          strip.classList.toggle('hidden');
          // 调整页序时收起右下角「上个作品 / 下个作品」: 它俩 fixed 在视口右下角, 展开页序条后
          // 正好压住「完成」按钮。退出调整页序时恢复 (见下三处)。
          lb.classList.toggle('is-reordering', !strip.classList.contains('hidden'));
          if (!strip.classList.contains('hidden')) renderStrip();
        });
        stripDone.addEventListener('click', (ev) => {
          ev.stopPropagation();
          strip.classList.add('hidden');
          lb.classList.remove('is-reordering');
        });
        strip.addEventListener('click', (ev) => ev.stopPropagation());
        stripList.addEventListener('click', async (ev) => {
          const btn = ev.target.closest('button[data-act]');
          if (!btn || btn.disabled || reorderBusy) return;
          const act = btn.dataset.act;
          const i = Number(btn.closest('.lb-strip-item').dataset.i);
          const holes = holesOf();
          const numOf = pages.map(p => Number(p.page_num));
          // 该走哪条路? **只有"页码正好是 0..n-1"才允许整体排列 order**(服务端就是这么要求的),
          // 否则(有洞 / 带超出原页数的附加页 → 页号像 p0,p1,p4)一律用点对点改号 assign。
          // 以前是用"tp 范围内有没有洞"判断的 → 「带附加页但没有洞」的作品被判成能走 order,
          // 服务端一句"页号有空缺"就 400, 用户点了像没反应 ("其他作品也有问题")。
          const consecutive = numOf.every((n, k) => n === k);
          const newNum = new Map(numOf.map(n => [n, n]));   // 旧页号 → 新页号 (只记被改动的)
          let body, tip = '✅ 页序已调整';
          let flashPns = [];                 // 换完要闪一下的页 (让"换了哪几格"看得见)
          if (act === 'fill') {
            // 把这张附加页改号去填空位 (只动这一页; 其它页号与其它洞都不受影响)
            const target = holes[0];
            if (target == null) return;
            newNum.set(numOf[i], target);
            body = { assign: [{ old: numOf[i], new: target }] };
            tip = `✅ 已把附加页 p${numOf[i]} 填进空位 p${target}`;
            flashPns = [target];
          } else {
            const j = i + (act === 'prev' ? -1 : 1);
            if (j < 0 || j >= pages.length) return;
            newNum.set(numOf[i], numOf[j]);
            newNum.set(numOf[j], numOf[i]);
            if (!consecutive) {
              // 页码不是 0..n-1 (有洞 / 有超出原页数的附加页): 只能点对点改号,
              // 只交换这两页的页号, 洞与其它页号一个都不动
              body = { assign: [{ old: numOf[i], new: numOf[j] },
                                { old: numOf[j], new: numOf[i] }] };
              tip = `✅ 已把 p${numOf[i]} 和 p${numOf[j]} 互换页号`;
            } else {
              body = { order: numOf.slice() };
              body.order[i] = numOf[j];
              body.order[j] = numOf[i];
              // 页序条上的「第 N 张 · pM」是**按位置**生成的 (换序后页码又被压实成 0..n-1),
              // 所以光看文字永远看不出"换过" —— 必须点名"第几张换到第几张", 并闪一下这两格,
              // 否则这个按钮用起来就像"左右翻页"。
              tip = `✅ 已把「第 ${i + 1} 张」和「第 ${j + 1} 张」互换位置`;
            }
            flashPns = [numOf[i], numOf[j]];
          }
          // 让"当前正在看的那张"跟到它的新位置 (画面不跳): 记住它的新页号, 重取后按页号定位
          const followPn = newNum.get(numOf[idx]);
          reorderBusy = true;
          stripList.classList.add('busy');
          try {
            const r = await api('/api/library/reorder-pages', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ artwork_id: String(cur.artwork_id), ...body }),
            });
            await refetchPages();
            const k = pages.findIndex(p => Number(p.page_num) === followPn);
            idx = k >= 0 ? k : Math.max(0, Math.min(idx, pages.length - 1));
            renderStrip();
            // 闪一下刚动过的格子 —— 不闪的话"换过了"完全看不出来(标签是按位置生成的)
            flashPns.forEach(pn => {
              const el = stripList.querySelector(`.lb-strip-item[data-pn="${pn}"]`);
              if (!el) return;
              el.classList.add('flash');
              setTimeout(() => el.classList.remove('flash'), 1300);
            });
            showPage(idx);
            toast(tip + (r.files_renamed ? `，已同步重命名 ${r.files_renamed} 个文件` : ''));
          } catch (e) {
            toast('调整页序失败：' + e.message, 'err');
          } finally {
            reorderBusy = false;
            stripList.classList.remove('busy');
          }
        });
      }

      // ---- 跨卡片浏览: 不关弹窗、不重建 DOM, 直接换掉当前卡片。
      // 作品视图 = 切下一个作品(从它的第 1 页看起); 图片视图 = 切下一张图。
      // 走同一个 Lightbox 实例(而非重新 openLightbox): 双叠层换图机制能直接复用, 不会闪一下黑底。
      const loadCard = (i) => {
        if (!navItems) return;
        navIdx = ((i % navItems.length) + navItems.length) % navItems.length;
        cur = navItems[navIdx];
        pages = (cur.pages && cur.pages.length) ? cur.pages : [cur];
        strip.classList.add('hidden');   // 页序条属于上一张卡片, 换卡时收起
        lb.classList.remove('is-reordering');   // 同时恢复右下角两颗按钮 (见 reorderBtn 处)
        showPage(0);
      };
      if (nextItemBtn) {
        nextItemBtn.addEventListener('click', (ev) => { ev.stopPropagation(); loadCard(navIdx + 1); });
      }
      if (prevItemBtn) {
        prevItemBtn.addEventListener('click', (ev) => { ev.stopPropagation(); loadCard(navIdx - 1); });
      }

      // 点击背景或关闭按钮关闭
      lb.addEventListener('click', (e) => {
        if (e.target === lb || e.target.closest('.lightbox-close') || e.target.closest('.lightbox-bg')) {
          closeLb();
        }
      });
      // ESC 关闭, ←/→ 在**当前作品内**翻页; PageDown/PageUp 跨卡片 (与浏览器翻页习惯一致)
      const onKey = (e) => {
        if (e.key === 'Escape') {
          closeLb();
        } else if (e.key === 'ArrowLeft') showPage(idx - 1);
        else if (e.key === 'ArrowRight') showPage(idx + 1);
        else if (e.key === 'PageDown') { e.preventDefault(); loadCard(navIdx + 1); }
        else if (e.key === 'PageUp') { e.preventDefault(); loadCard(navIdx - 1); }
      };
      document.addEventListener('keydown', onKey);
      showPage(0);
    }

    return { openLightbox };
  }

  window.VixiqLightboxLocal = { create };
})();
