(function () {
  'use strict';

  function create({
    $, api, apiErr, esc, imgSrc, sourceLabel, toast, openLibModal, closeLibModal, openSrcModal,
    closeSrcModal, setLastAction, loadLibrary, loadStats, loadLibFacets, loadAuthors,
  }) {
    // ===== 🗂️ 作者对账台 (同日追加: 多选 + 两种批量认领) =====
    //   场景: 一批外来源图挂着本地 ID (ext_xxx)、作者已指定成 pixiv 画师, 但作品不是正式 pixiv 卡片。
    //   全站以图搜图太慢、逐张翻 pixiv 太贵 → 把候选集限定在**这个作者**:
    //   左列"我库里来源未定的图", 右列"TA 在 pixiv 主页的作品", 点一下就认领转正。
    //   多选(两种认领方式都要):
    //     ① 合并认领: 左选 N 张 + 右点 1 个 → 依次挂到该作品的连续页
    //        (适用于"一组散图其实来自同一个 pixiv 多页作品")
    //     ② 顺序配对: 开「⇄ 顺序配对」后左右各选 N 个 → 按**点击顺序** 1:1 配对
    //        (适用于"一批散图各属于不同作品"; 顺序错了会张冠李戴, 所以选中项带 ①②③ 角标, 顺序看得见)
    //   点选只切换选中态(不重建 DOM), 滚动条不会跳回顶部。
    let _rcState = { authorId: '', locals: [], pixiv: [], selLocals: [], selPixivs: [],
                     pairMode: false, pairPage: 0, last: null, lastResult: null };

    const _rcIndex = (arr, id) => arr.indexOf(String(id));

    async function openReconcile(authorId) {
      const aid = String(authorId || '').trim();
      if (!aid) return;
      _rcState = { authorId: aid, locals: [], pixiv: [], selLocals: [], selPixivs: [],
                   pairMode: false, pairPage: 0, last: null, lastResult: null };
      openLibModal('🗂️ 作者对账台',
        '<div id="rc-body" class="hint">正在加载作者作品…（首次约几秒）</div>', { lg: true });
      await reloadReconcile();
    }

    let requestSeq = 0;
    async function reloadReconcile() {
      const seq = ++requestSeq;
      const current = () => seq === requestSeq && box === $('#rc-body');
      const box = $('#rc-body');
      if (!box) return;
      box.innerHTML = '<div class="hint">正在加载作者作品…（HTTP 直连，不开浏览器）</div>';
      let r;
      try {
        r = await api('/api/library/author-reconcile', { method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ author_id: _rcState.authorId }) });
      } catch (e) {
        if (!current()) return;
        box.innerHTML = `<div class="err-text">加载失败：${esc(e.message)}</div>`; return;
      }
      if (!current()) return;
      const err = apiErr(r);
      if (err) { box.innerHTML = `<div class="err-text">${esc(err)}</div>`; return; }
      _rcState.locals = r.locals || [];
      _rcState.pixiv = r.pixiv || [];
      _rcState.last = r;
      paintReconcile();
    }

    // 弹窗是整块 innerHTML 重画的 → 重建 DOM 会让两个网格的滚动条归零。
    //  只是点选一张图, 左右两边都跳回顶部。两手处理:
    //   ① 点选只切换 .on 类, 根本不重建 DOM  → paintReconcileSelection();
    //   ② 真要整块重画时(重新拉取/认领后), 按"第几个网格"记住并还原滚动位置。
    function _rcGrids(box) { return Array.from(box.querySelectorAll('.rc-grid')); }
    function _rcScrollSnapshot(box) { return _rcGrids(box).map(g => g.scrollTop); }
    function _rcRestoreScroll(box, tops) {
      _rcGrids(box).forEach((g, i) => { if (tops[i] != null) g.scrollTop = tops[i]; });
    }

    // 只改选中态与底部操作条 (不碰网格 DOM) —— 点选时用它, 滚动条纹丝不动
    function paintReconcileSelection() {
      const box = $('#rc-body');
      if (!box) return;
      // 序号角标 = 认领顺序 (顺序配对靠它核对, 不靠记忆)
      box.querySelectorAll('[data-rc-local]').forEach(el => {
        const i = _rcIndex(_rcState.selLocals, el.dataset.rcLocal);
        el.classList.toggle('on', i >= 0);
        if (i >= 0) el.dataset.ord = String(i + 1); else delete el.dataset.ord;
      });
      box.querySelectorAll('[data-rc-pixiv]').forEach(el => {
        const i = _rcIndex(_rcState.selPixivs, el.dataset.rcPixiv);
        el.classList.toggle('on', i >= 0);
        if (i >= 0) el.dataset.ord = String(i + 1); else delete el.dataset.ord;
      });
      paintReconcileBar();   // 计数与按钮可用性一起在操作条里重画
    }

    // 底部操作条: 选择计数 + 配对模式开关 + 批量认领按钮 + 上次结果
    function paintReconcileBar() {
      const bar = $('#rc-bar');
      if (!bar) return;
      const nL = _rcState.selLocals.length, nR = _rcState.selPixivs.length;
      const pair = _rcState.pairMode;
      const btns = [];
      btns.push(`<button class="btn ghost${pair ? ' accent' : ''}" data-rc-action="rcTogglePair"
        title="顺序配对模式：左右各选相同数量的条目，按选中顺序一一匹配">⇄ 顺序配对${pair ? '（已开）' : ''}</button>`);
      if (pair) {
        // 每对挂到目标的第几页: 只给到"选中的目标里最小的页数", 保证每一对都合法
        const counts = _rcState.selPixivs.map(id => {
          const w = _rcState.pixiv.find(x => x.artwork_id === id) || {};
          return Math.max(1, parseInt(w.page_count || 1, 10));
        });
        const maxPage = counts.length ? Math.max(1, Math.min(...counts)) : 1;
        const opts = Array.from({ length: maxPage },
          (_, i) => `<option value="${i}"${i === _rcState.pairPage ? ' selected' : ''}>第 ${i + 1} 页</option>`).join('');
        btns.push(`<span class="hint">每对挂到目标的 <select id="rc-pair-page" data-rc-pair>${opts}</select></span>`);
        const ok = nL > 0 && nL === nR;
        btns.push(`<button class="btn accent" ${ok ? '' : 'disabled'} data-rc-action="rcDoClaimPairs"
          title="${ok ? '按选中顺序一一匹配' : '左右选中的条目数量要相同（且不为 0）'}">✅ 执行配对加入（${Math.min(nL, nR)} 对）</button>`);
      }
      if (nL || nR || pair) {
        btns.push(`<button class="btn ghost" data-rc-action="rcClearSelection">清除选择</button>`);
      }
      const res = _rcState.lastResult;
      let resHtml = '';
      if (res) {
        const failLines = (res.fail || []).slice(0, 3)
          .map(f => `<div class="hint">✖ ${esc(f.label || f.lid)} → #${esc(f.tid)}：${esc(f.error)}</div>`).join('');
        const more = (res.fail || []).length > 3
          ? `<div class="hint">…还有 ${res.fail.length - 3} 条失败</div>` : '';
        const nEx = (res.ok || []).filter(x => x.extra).length;
        resHtml = `<div class="rc-result">
          <b>上次加入：成功 ${(res.ok || []).length} 张${nEx ? `（其中 ${nEx} 张附加页）` : ''}${(res.fail || []).length ? `，失败 ${res.fail.length} 张` : '，全部成功 ✓'}</b>
          ${failLines}${more}</div>`;
      }
      bar.innerHTML = `<span class="hint" id="rc-sel-info">已选：左 ${nL} 张 ｜ 右 ${nR} 个</span>
        <span class="hint">${pair
          ? '左右各选相同数量的条目，按选中顺序一一匹配。'
          : '先选左侧图片，再选右侧作品。选中多张时，按顺序加入该作品的连续页。'}</span>
        ${btns.join('')}${resHtml}`;
    }

    function rcTogglePair() {
      _rcState.pairMode = !_rcState.pairMode;
      _rcState.selPixivs = [];          // 切模式时清掉右侧选择, 免得"选着选着不知道自己在哪个模式"
      paintReconcileSelection();
    }
    function rcSetPairPage(v) { _rcState.pairPage = parseInt(v || '0', 10) || 0; };
    function rcClearSelection() {
      _rcState.selLocals = []; _rcState.selPixivs = [];
      paintReconcileSelection();
    }

    function paintReconcile() {
      const box = $('#rc-body');
      if (!box) return;
      const keep = _rcScrollSnapshot(box);   // 重画前记下两个网格滚到哪了
      const r = _rcState.last || {};
      const L = _rcState.locals, P = _rcState.pixiv;
      const author = r.author || {};
      const localCard = (x) => {
        const on = _rcIndex(_rcState.selLocals, x.artwork_id) >= 0;
        const thumb = x.local_path
          ? `/api/local-img?p=${encodeURIComponent(x.local_path)}&thumb=1` : '';
        return `<div class="rc-item${on ? ' on' : ''}" data-rc-local="${esc(x.artwork_id)}"
            data-rc-action="rcPickLocal" data-id="${esc(x.artwork_id)}"
            title="${esc(x.local_path || '无本地文件')}">
          ${thumb ? `<img src="${esc(imgSrc(thumb, x))}" loading="lazy" alt="">` : '<div class="rc-noimg">无图</div>'}
          <div class="rc-meta"><b>${esc(x.title || x.artwork_id)}</b>
            <span class="hint">${esc(x.artwork_id)} · 库内 ${x.pages || 0} 页${x.source ? ' · ' + esc(sourceLabel(x.source)) : ''}</span></div>
        </div>`;
      };
      const pixivCard = (w) => `
        <div class="rc-item${w.in_library ? ' inlib' : ''}${_rcIndex(_rcState.selPixivs, w.artwork_id) >= 0 ? ' on' : ''}"
          data-rc-pixiv="${esc(w.artwork_id)}"
          data-rc-action="rcPickPixiv" data-id="${esc(w.artwork_id)}"
          title="${esc(w.title)}${w.in_library ? '（已在库）' : ''}">
          <img src="${esc(imgSrc(w.thumb_url, w))}" loading="lazy" alt="">
          <div class="rc-meta"><b>#${esc(w.artwork_id)}</b>
            <span class="hint">${w.page_count} 页 · ${esc(w.title)}</span>
            ${w.in_library ? '<span class="tag ok">已在库</span>' : ''}</div>
        </div>`;
      box.innerHTML = `
        <div class="rc-head">
          <span>作者 <b>${esc(author.name || _rcState.authorId)}</b>（${esc(_rcState.authorId)}）</span>
          <span class="hint">左：库内待确认来源的图片 ${L.length} 张 ｜ 右：该作者的 Pixiv 作品 ${P.length} 个</span>
          <button class="btn ghost" data-rc-action="reloadReconcile">🔄 重新加载作品</button>
        </div>
        ${r.note ? `<div class="hint warn-text">${esc(r.note)}</div>` : ''}
        <div class="rc-bar" id="rc-bar"></div>
        <div class="rc-cols">
          <div class="rc-col">
            <div class="rc-col-title">🗂️ 库内待确认来源的图片（${L.length}）</div>
            <div class="rc-grid">${L.map(localCard).join('') || '<div class="hint">没有待确认来源的图片 ✓</div>'}</div>
          </div>
          <div class="rc-col">
            <div class="rc-col-title">🎨 该作者的 Pixiv 作品（${P.length}）
              <span class="hint">（缩略图按新→旧；未开配对模式时点一下即加入左侧选择）</span></div>
            <div class="rc-grid">${P.map(pixivCard).join('') || '<div class="hint">没有加载到作品列表（见上方提示）</div>'}</div>
          </div>
        </div>
        <div class="btn-row"><button class="btn ghost" data-rc-action="closeLibModal">关闭</button></div>`;
      _rcRestoreScroll(box, keep);   // 还原两个网格的滚动位置 (不再跳回顶部)
      paintReconcileSelection();     // 画选中态角标 + 底部操作条
    }

    // 点左边的图: 多选开关 (选中顺序 = 认领顺序)
    function rcPickLocal(aid) {
      const i = _rcIndex(_rcState.selLocals, aid);
      if (i >= 0) _rcState.selLocals.splice(i, 1); else _rcState.selLocals.push(String(aid));
      paintReconcileSelection();   // 只切选中态: 不重建 DOM → 滚动条不动
    }

    // 点右边的作品: 配对模式下=选中; 否则=把左边选中的图认领过去
    function rcPickPixiv(tid) {
      tid = String(tid);
      if (_rcState.pairMode) {
        const i = _rcIndex(_rcState.selPixivs, tid);
        if (i >= 0) _rcState.selPixivs.splice(i, 1); else _rcState.selPixivs.push(tid);
        paintReconcileSelection();
        return;
      }
      const L = _rcState.selLocals;
      if (!L.length) { toast('请先选左侧图片，再选右侧作品', 'err'); return; }
      const w = _rcState.pixiv.find(x => x.artwork_id === tid) || {};
      const total = Math.max(1, parseInt(w.page_count || 1, 10));
      if (L.length === 1) {
        // 单张: 选页确认。除了固定的"第 N 页", 必须再给一条**自动追加**的路 ——
        // 目标若是「已入库」的作品(前 total 页全占着), 只给固定页号的话: 选第 N 页会撞已有文件,
        // 选"附加页"那张塞到第 2 张时又会撞上刚加的附加页 → 满屏 409 失败, 看着就像"错乱"
        // 「自动」= 交给服务端挑第一个空位, 没有空位就往后追加为附加页。
        const opts = Array.from({ length: total },
          (_, i) => `<option value="${i}">第 ${i + 1} 页</option>`).join('')
          + `<option value="${total}">附加页（超出原 ${total} 页）</option>`
          + '<option value="">自动：下一个空位（没有空位就往后追加为附加页）</option>';
        openSrcModal('✅ 加入作品', `
          <div class="hint">把左边这张图挂到 <b>#${esc(tid)}</b> 的哪一页？<br>
            文件会改名为 <code>${esc(tid)}_pN.扩展名</code> 并移入该作者目录；
            本地占位作品被搬空后会自动删除。目标那一页若已有文件会明确拒绝，绝不覆盖。<br>
            该作品在 pixiv 上共 <b>${total} 页</b>；<b>选「自动」</b>适合"已入库、还想再追加几张"
            的情况（程序挑下一个空位，超出原页数的自动标成附加页，以后可再拆出去）。</div>
          <div class="modal-field"><label>目标页</label><select id="rc-page">${opts}</select></div>
          <div class="modal-actions">
            <button class="btn accent" data-rc-action="rcDoClaim" data-id="${esc(tid)}">✅ 加入该作品</button>
            <button class="btn ghost" data-rc-action="closeSrcModal">取消</button>
          </div>`);
        return;
      }
      // 多张: 合并认领 —— 依次挂到连续页; 超出该作品原页数的部分自动成为「附加页」。
      // 起始页除了原页, 还给「从附加页开始」和「自动」两条路: 目标是已入库作品时,
      // 从第 1 页开始会一路撞已有文件 → 一片 409 失败 (表现为"错乱")。
      const n = L.length;
      const startOpts = Array.from({ length: Math.max(1, total) },
        (_, i) => `<option value="${i}">从第 ${i + 1} 页开始</option>`).join('')
        + `<option value="${total}">从附加页开始（第 ${total + 1} 张起）</option>`
        + '<option value="">自动：从下一个空位开始依次排</option>';
      openSrcModal(`🔗 合并加入 ${n} 张 → #${esc(tid)}`, `
        <div class="hint">把左边选中的 <b>${n} 张</b>依次挂到 <b>#${esc(tid)}</b> 的连续页上
          （适合：这一组散图其实是同一个 pixiv 多页作品）。<br>
          文件会改名为 <code>${esc(tid)}_pN.扩展名</code> 并移入该作者目录；某一页已被占用会单独报出，绝不覆盖。<br>
          该作品在 pixiv 上共 <b>${total} 页</b>，<b>超出原页数的会自动作为附加页</b>（标 origin=merged，以后可再拆出去）。
          该作品已入库、只想把这几张追加进去时，起始页请选<b>「附加页开始」或「自动」</b>。</div>
        <div class="modal-field"><label>起始页</label>
          <select id="rc-start-page" data-rc-preview="${esc(tid)}">${startOpts}</select></div>
        <div class="rc-preview" id="rc-preview"></div>
        <div class="modal-actions">
          <button class="btn accent" data-rc-action="rcDoClaimMulti" data-id="${esc(tid)}">🔗 合并加入</button>
          <button class="btn ghost" data-rc-action="closeSrcModal">取消</button>
        </div>`);
      rcPaintMergePreview(tid);
    }

    // 合并认领的映射预览: 随「起始页」实时重画, 并把超出的那几张标成附加页
    function rcPaintMergePreview(tid) {
      const box = $('#rc-preview');
      if (!box) return;
      const w = _rcState.pixiv.find(x => String(x.artwork_id) === String(tid)) || {};
      const total = Math.max(1, parseInt(w.page_count || 1, 10));
      const sel = $('#rc-start-page');
      const auto = !!sel && sel.value === '';      // 「自动」: 页号由服务端挑, 前端画不出定数
      const start = auto ? 0 : (sel ? parseInt(sel.value || '0', 10) || 0 : 0);
      box.innerHTML = _rcState.selLocals.map((lid, i) => {
        const x = _rcState.locals.find(v => v.artwork_id === lid) || {};
        const label = `${i + 1}. ${esc((x.title || lid).slice(0, 30))}`;
        if (auto) {
          return `<div class="hint">${label} → <b>自动</b>`
            + '（挑下一个空位；没有空位就往后追加为附加页）</div>';
        }
        const p = start + i;
        return `<div class="hint">${label} → <b>p${p}</b>`
          + (p >= total ? ' <span class="tag">附加页</span>' : '') + '</div>';
      }).join('');
    }

    // 认领多个 (逐张串行: 单飞更容易看清"第几张失败"), 失败不中断, 最后汇总
    async function _rcClaimSeq(pairs) {
      const owner = _rcState;
      const ok = [], fail = [];
      for (const p of pairs) {
        try {
          const r = await api('/api/library/claim-image', { method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ local_artwork_id: p.lid, target_artwork_id: p.tid, page: p.page }) });
          const err = apiErr(r);
          if (err) throw new Error(err);
          // r.is_extra: 后端判定这张超出了 pixiv 原页数, 已作为 origin='merged' 的附加页落库
          ok.push({ ...p, page: (r.page != null ? r.page : p.page), extra: !!r.is_extra });
        } catch (e) {
          fail.push({ ...p, error: e.message || String(e) });
        }
      }
      return { owner, ok, fail };
    }

    // 认领成功后统一收尾: 清选择 + 记录结果 + 按域刷新 + 留着结果给用户核对
    async function _rcAfterClaims(res) {
      if (res.owner !== _rcState) {
        loadLibrary(); loadStats(); loadLibFacets(); loadAuthors({ resetPage: false });
        return;
      }
      _rcState.selLocals = []; _rcState.selPixivs = [];
      _rcState.lastResult = {
        ok: res.ok,
        fail: res.fail.map(f => ({
          ...f, label: ((_rcState.locals.find(v => v.artwork_id === f.lid) || {}).title || f.lid),
        })),
      };
      closeSrcModal();
      const nOk = res.ok.length, nFail = res.fail.length;
      const nExtra = res.ok.filter(x => x.extra).length;
      const extraTxt = nExtra ? `（其中 ${nExtra} 张作为附加页）` : '';
      toast(nFail ? `加入完成：成功 ${nOk} 张${extraTxt}，失败 ${nFail} 张（明细见对账台底部）`
                  : `加入完成：${nOk} 张全部成功 ✓${extraTxt}`, nFail ? 'info' : 'ok');
      if (nOk) setLastAction('work', res.ok.map(p => p.tid), `刚加入的 ${nOk} 个作品`);
      await reloadReconcile();
      loadLibrary(); loadStats(); loadLibFacets();
      loadAuthors({ resetPage: false });
    }

    async function rcDoClaim(tid) {
      const lid = _rcState.selLocals[0];
      if (!lid) return;
      const sel = $('#rc-page');
      const raw = sel ? sel.value : '0';
      // 空值 = 「自动」→ 不传 page, 由服务端挑下一个空位 (绝不能当 0: 已入库作品的第 1 页会被撞)
      const page = raw === '' ? undefined : (parseInt(raw, 10) || 0);
      const res = await _rcClaimSeq([{ lid, tid: String(tid), page }]);
      await _rcAfterClaims(res);
    }

    // 合并认领: 选中的 N 张 → 目标作品的连续页
    async function rcDoClaimMulti(tid) {
      const L = _rcState.selLocals.slice();
      if (!L.length) return;
      const sel = $('#rc-start-page');
      const raw = sel ? sel.value : '0';
      const auto = raw === '';
      const start = auto ? 0 : (parseInt(raw, 10) || 0);
      // 「自动」时每张都不传 page → 服务端逐张挑下一个空位, 天然连续, 不会撞已有文件
      const pairs = L.map((lid, i) => ({ lid, tid: String(tid),
                                        page: auto ? undefined : start + i }));
      await _rcAfterClaims(await _rcClaimSeq(pairs));
    }

    // 顺序配对: 左右各 N 个, 按点击顺序 1:1
    async function rcDoClaimPairs() {
      const L = _rcState.selLocals.slice(), P = _rcState.selPixivs.slice();
      if (!L.length || L.length !== P.length) {
        toast('左右各选相同数量的条目（且不为 0）', 'err'); return;
      }
      const page = parseInt(_rcState.pairPage || 0, 10) || 0;
      const pairs = L.map((lid, i) => ({ lid, tid: P[i], page }));
      await _rcAfterClaims(await _rcClaimSeq(pairs));
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      document.addEventListener('change', e => {
        if (e.target.matches?.('[data-rc-pair]')) rcSetPairPage(e.target.value);
        if (e.target.matches?.('[data-rc-preview]')) rcPaintMergePreview(e.target.dataset.rcPreview);
      });
      document.addEventListener('click', event => {
        const el = event.target.closest?.('[data-rc-action]');
        if (!el || el.disabled) return;
        const d = el.dataset;
        switch (d.rcAction) {
          case 'rcTogglePair': return rcTogglePair();
          case 'rcDoClaimPairs': return rcDoClaimPairs();
          case 'rcClearSelection': return rcClearSelection();
          case 'rcPickLocal': return rcPickLocal(d.id);
          case 'rcPickPixiv': return rcPickPixiv(d.id);
          case 'reloadReconcile': return reloadReconcile();
          case 'closeLibModal': return closeLibModal();
          case 'rcDoClaim': return rcDoClaim(d.id);
          case 'closeSrcModal': return closeSrcModal();
          case 'rcDoClaimMulti': return rcDoClaimMulti(d.id);
        }
      });
    }

    return { openReconcile, bind };
  }

  window.VixiqAuthorReconcile = { create };
})();
