(function () {
  'use strict';

  function create({
    $, $$, api, esc, toast, safeThumb, wallRefresh, isTabActive,
  }) {
    // ============ 🖼 设为桌面壁纸: 预览 + 裁剪 ============
    // 后端只认库内已下载的页, 不接受任意路径; 裁剪参数是相对原图的 0~1 比例。
    async function wallApply(aid, page, force, crop) {
      const body = { artwork_id: String(aid), page_num: Number(page) || 0,
                     force: !!force };
      if (crop) body.crop = crop;
      return (await api('/api/wallpaper/apply', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })) || {};
    }

    // 缩略图 URL → 原图 URL (去掉 thumb 参数): 裁剪要按原图算比例
    function wallFullUrl(u) {
      if (!u) return '';
      try {
        const x = new URL(u, location.origin);
        x.searchParams.delete('thumb');
        return x.pathname + (x.search || '');
      } catch (e) { return u; }
    }

    // 图片视图: 点卡片上的 🖼️ 直接进裁剪 (图片地址从卡片缩略图取)
    function setWallpaperAs(aid, page, btn) {
      let src = '';
      try {
        const card = btn && btn.closest ? btn.closest('.work-card') : null;
        const img = card && card.querySelector('img.thumb');
        src = img ? img.src : '';
      } catch (e) { /* 取不到就走下面的报错 */ }
      if (!src) { toast('图片还没加载出来，稍后再试', 'err'); return; }
      openWallCrop(aid, page, wallFullUrl(src));
    }

    // 作品卡片: 先选页 (只显示缩略图与页码, 不做尺寸评判)
    function wallPageThumb(p) {
      // 优先用本地缩略图接口: 部分作品的 pages.url 是 i.pximg.net 直链,
      // 浏览器直接请求会被防盗链 403 (显示成破图)
      // wp=1: 设为壁纸的候选页也走壁纸安全门禁
      if (p && p.rel) return '/api/local-img?p=' + encodeURIComponent(p.rel) + '&thumb=1&wp=1';
      return (p && (p.thumb || p.url)) || '';
    }

    function openWallPicker(aid) {
      const box = $('#lib-result');
      const raw = (box && box._rawItems) || [];
      const w = raw.find(x => String(x.artwork_id) === String(aid));
      const pages = ((w && w.pages) || []).slice()
        .sort((a, b) => (Number(a.page_num) || 0) - (Number(b.page_num) || 0));
      if (!pages.length) { toast('这个作品还没有已下载的页', 'err'); return; }
      const rows = pages.map(p => `<button class="wall-pick" data-crop-action="pick" data-id="${esc(aid)}" data-page="${Number(p.page_num) || 0}">
          <img src="${esc(wallPageThumb(p))}" alt="" loading="lazy" data-picker-thumb>
          <span class="wall-pick-tag">p${esc(p.page_num)}</span>
        </button>`).join('');
      let m = $('#wall-picker');
      if (!m) {
        m = document.createElement('div');
        m.id = 'wall-picker';
        m.className = 'wall-pick-mask hidden';
        m.innerHTML = '<div class="wall-pick-box"><div class="wall-pick-head"><b></b>'
          + '<button class="btn ghost" type="button" data-crop-action="close-picker">✕</button></div>'
          + '<div class="wall-pick-grid"></div></div>';
        document.body.appendChild(m);
        m.addEventListener('click', e => { if (e.target === m) closeWallPicker(); });
      }
      m.querySelector('.wall-pick-head b').textContent = '选择要设为壁纸的页';
      m.querySelector('.wall-pick-grid').innerHTML = rows;
      m.classList.remove('hidden');
    }

    function wallPickPage(aid, page, btn) {
      let src = '';
      try {
        const im = btn && btn.querySelector('img');
        src = im ? im.src : '';
      } catch (e) { /* 忽略 */ }
      closeWallPicker();
      openWallCrop(aid, page, wallFullUrl(src));
    }

    function closeWallPicker() {
      const m = $('#wall-picker');
      if (m) m.classList.add('hidden');
    }

    // ---- 裁剪界面 (原生 pointer 事件, 电脑拖拽 / 手机手指同一套) ----
    const WC = { aid: '', page: 0, ratio: 16 / 9,
                 box: { x: 0, y: 0, w: 0, h: 0 }, drag: null };

    function wallCropEls() {
      return { img: $('#crop-img'), stage: $('#crop-stage'), box: $('#crop-box') };
    }

    function wallCropEnsure() {
      let m = $('#wall-crop');
      if (m) return m;
      m = document.createElement('div');
      m.id = 'wall-crop';
      m.className = 'crop-mask hidden';
      m.innerHTML = `<div class="crop-wrap">
        <div class="crop-head">
          <b>裁剪预览</b>
          <span class="crop-tip">拖动四角或边框调整范围</span>
          <button class="crop-close" type="button" data-crop-action="cancel" aria-label="退出裁剪">✕</button>
        </div>
        <div class="crop-dupe hidden" id="crop-dupe"></div>
        <div class="crop-stage" id="crop-stage">
          <img id="crop-img" alt="">
          <div class="crop-box" id="crop-box">
            <i class="crop-h tl"></i><i class="crop-h tr"></i>
            <i class="crop-h bl"></i><i class="crop-h br"></i>
          </div>
        </div>
        <div class="crop-bar">
          <div class="crop-ratios">
            <button class="crop-r" data-r="1.777778" type="button">16:9</button>
            <button class="crop-r" data-r="1.6" type="button">16:10</button>
            <button class="crop-r active" data-r="0" type="button">自由</button>
          </div>
          <button class="btn ghost" type="button" data-crop-action="cancel">取消</button>
          <button class="btn accent" type="button" data-crop-action="apply">设为壁纸</button>
        </div>
      </div>`;
      document.body.appendChild(m);
      m.addEventListener('click', e => { if (e.target === m) closeWallCrop(); });
      m.querySelectorAll('.crop-r').forEach(b => {
        b.addEventListener('click', () => {
          m.querySelectorAll('.crop-r').forEach(x => x.classList.toggle('active', x === b));
          WC.ratio = parseFloat(b.dataset.r) || 0;
          wallCropInitBox();
        });
      });
      const box = m.querySelector('#crop-box');
      box.addEventListener('pointerdown', wallCropDown);
      box.addEventListener('pointermove', wallCropMove);
      box.addEventListener('pointerup', wallCropUp);
      box.addEventListener('pointercancel', wallCropUp);
      return m;
    }

    function wallCropInitBox() {
      if (loadedSeq !== cropSeq) return;
      const { img } = wallCropEls();
      if (!img || !img.clientWidth) return;
      const iw = img.clientWidth, ih = img.clientHeight;
      if (!WC.ratio) {          // 自由比例: 默认裁剪框撑满整张图 (等于不裁)
        wallCropSet(0, 0, iw, ih);
        return;
      }
      const ratio = WC.ratio;
      let bw, bh;
      if (iw / ih > ratio) { bh = ih * 0.9; bw = bh * ratio; }
      else { bw = iw * 0.9; bh = bw / ratio; }
      wallCropSet((iw - bw) / 2, (ih - bh) / 2, bw, bh);
    }

    function wallCropSet(x, y, w, h) {
      const { img, box } = wallCropEls();
      if (!box || !img) return;
      const iw = img.clientWidth, ih = img.clientHeight;
      w = Math.max(40, Math.min(w, iw));
      h = Math.max(40, Math.min(h, ih));
      x = Math.max(0, Math.min(x, iw - w));
      y = Math.max(0, Math.min(y, ih - h));
      WC.box = { x, y, w, h };
      box.style.left = x + 'px';
      box.style.top = y + 'px';
      box.style.width = w + 'px';
      box.style.height = h + 'px';
    }

    function wallCropDown(e) {
      if (loadedSeq !== cropSeq) return;
      const handle = (e.target.classList && e.target.classList.contains('crop-h'))
        ? e.target.classList[1] : '';
      WC.drag = { mode: handle || 'move', sx: e.clientX, sy: e.clientY,
                  box: { ...WC.box } };
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
      e.preventDefault();
    }

    function wallCropMove(e) {
      if (!WC.drag) return;
      const { img } = wallCropEls();
      if (!img) return;
      const b = WC.drag.box;
      const dx = e.clientX - WC.drag.sx, dy = e.clientY - WC.drag.sy;
      if (WC.drag.mode === 'move') { wallCropSet(b.x + dx, b.y + dy, b.w, b.h); return; }
      let x = b.x, y = b.y, w = b.w, h = b.h;
      if (WC.drag.mode.includes('l')) { x = b.x + dx; w = b.w - dx; }
      if (WC.drag.mode.includes('r')) { w = b.w + dx; }
      if (WC.drag.mode.includes('t')) { y = b.y + dy; h = b.h - dy; }
      if (WC.drag.mode.includes('b')) { h = b.h + dy; }
      if (WC.ratio) {
        h = w / WC.ratio;
        if (WC.drag.mode.includes('t')) y = b.y + b.h - h;
      }
      wallCropSet(x, y, w, h);
    }

    function wallCropUp(e) {
      WC.drag = null;
      try { e.currentTarget.releasePointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
    }

    function openWallCrop(aid, page, src) {
      if (WEC.busy) { toast('正在设置壁纸，请稍候', 'err'); return; }
      if (!src) { toast('图片地址无效', 'err'); return; }
      const seq = ++cropSeq;
      wallCropEnsure();
      WC.box = { x: 0, y: 0, w: 0, h: 0 };
      WC.drag = null;
      WALL_DUPE_HIT = null;
      WC.aid = String(aid);
      WC.page = Number(page) || 0;
      WC.ratio = 0;             // 默认自由比例: 裁剪框撑满整图
      const m = $('#wall-crop');
      m.querySelectorAll('.crop-r').forEach(x => x.classList.toggle(
        'active', x.dataset.r === '0'));
      m.classList.remove('hidden');
      const { img, box } = wallCropEls();
      if (box) { box.style.width = '0px'; box.style.height = '0px'; }
      loadedSeq = -1;
      img.onload = () => {
        if (seq !== cropSeq) return;
        loadedSeq = seq;
        wallCropInitBox();
      };
      img.onerror = () => {
        loadedSeq = -1;
        if (seq !== cropSeq) return;
        toast('图片加载失败', 'err');
      };
      // 裁剪预览是壁纸候选入口: 标记 wp=1 走壁纸安全门禁 (旧地址/换内容都会被拦下)
      if (typeof src === 'string' && src.indexOf('/api/') === 0) {
        const sep = src.indexOf('?') >= 0 ? '&' : '?';
        img.src = src + sep + 'wp=1';
      } else {
        img.src = src;
      }
      // 先做快的 (文件名/内容一致), 再延迟跑视觉相似 —— ORB 首次要加载整库特征,
      // 不能挡住裁剪界面打开
      wallCheckDupes(WC.aid, WC.page, false);
      window.setTimeout(() => {
        const box = $('#wall-crop');
        if (seq === cropSeq && box && !box.classList.contains('hidden')) {
          wallCheckDupes(WC.aid, WC.page, true);
        }
      }, 1200);
    }

    // 只读检测同一张图的已有版本（含裁剪版），作品归属本身不构成重复。
    const WALL_DUPE_KIND = { name: '文件名', md5: '内容一致', visual: '视觉相似', manual: '同图版本' };
    let wallDupeCheckSeq = 0;
    let cropSeq = 0;
    let loadedSeq = -1;
    let applying = false;
    let WALL_DUPE_HIT = null;
    const WEC = { items: [], selected: '', busy: false, seq: 0, opener: null };

    async function wallCheckDupes(aid, page, deep) {
      const seq = ++wallDupeCheckSeq;
      const tip = $('#crop-dupe');
      if (!aid) return;
      if (!deep && tip) { tip.textContent = ''; tip.classList.add('hidden'); }
      try {
        const r = await api('/api/wallpaper/dupes/check?artwork_id='
          + encodeURIComponent(aid) + '&page_num=' + (Number(page) || 0)
          + (deep ? '&deep=1' : ''));
        if (seq !== wallDupeCheckSeq || String(aid) !== WC.aid || (Number(page) || 0) !== WC.page) return;
        if (!r || !r.ok) return;
        if (!r.count) {
          WALL_DUPE_HIT = null;
          if (tip) { tip.textContent = ''; tip.classList.add('hidden'); }
          return;
        }
        WALL_DUPE_HIT = { aid: String(aid), page: Number(page) || 0, deep: !!deep, items: r.items || [] };
        const names = (r.items || []).slice(0, 3).map(x =>
          x.name + '（' + (WALL_DUPE_KIND[x.kind] || '同一张图') + '）').join('、');
        if (tip) {
          tip.innerHTML = '<span>壁纸夹已有这张图片的 ' + r.count + ' 个版本：' + esc(names)
            + (r.count > 3 ? ' 等' : '') + '。</span>'
            + '<button class="btn" type="button" data-crop-action="existing">用已有版本设为当前壁纸</button>';
          tip.classList.remove('hidden');
        }
      } catch (e) { /* 检测失败不影响设置 */ }
    }

    function wallExistingEnsure() {
      let mask = $('#wall-existing');
      if (mask) return mask;
      mask = document.createElement('div');
      mask.id = 'wall-existing';
      mask.className = 'wall-existing-mask hidden';
      mask.innerHTML = `<section class="wall-existing-dialog" role="dialog" aria-modal="true" aria-labelledby="wall-existing-title">
        <header class="wall-existing-head"><h2 id="wall-existing-title">选择已有壁纸</h2>
          <button type="button" class="btn ghost" data-close aria-label="关闭已有壁纸选择器">✕</button></header>
        <p class="wall-existing-hint">先选择缩略图查看大图，再确认设为当前壁纸。</p>
        <div id="wall-existing-error" role="alert"></div>
        <div class="wall-existing-content">
          <div id="wall-existing-grid" class="wall-existing-grid" aria-label="已有壁纸版本"></div>
          <div class="wall-existing-preview"><img id="wall-existing-image" alt="已有壁纸大图预览" hidden>
            <p id="wall-existing-name">尚未选择版本</p><span id="wall-existing-current" hidden>当前正在使用</span></div>
        </div>
        <footer class="wall-existing-footer"><button type="button" class="btn ghost" data-close>返回裁剪</button>
          <button type="button" id="wall-existing-confirm" class="btn accent" disabled>确认设为当前壁纸</button></footer>
      </section>`;
      document.body.appendChild(mask);
      mask.addEventListener('click', e => {
        if (e.target === mask || e.target.closest('[data-close]')) closeWallExisting();
        const b = e.target.closest('button[data-name]');
        if (b && !WEC.busy) wallExistingSelect(b.dataset.name);
      });
      $('#wall-existing-confirm').addEventListener('click', wallExistingConfirm);
      document.addEventListener('keydown', e => {
        if (mask.classList.contains('hidden')) return;
        if (e.key === 'Escape') {
          e.preventDefault(); e.stopImmediatePropagation(); closeWallExisting();
        } else if (e.key === 'Tab') {
          const controls = Array.from(mask.querySelectorAll('button:not(:disabled)')).filter(b => b.getClientRects().length);
          const first = controls[0], last = controls[controls.length - 1];
          if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
          else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
        }
      }, true);
      return mask;
    }

    async function wallDupeChoose() {
      if (applying || WEC.busy) return;
      const hit = WALL_DUPE_HIT;
      if (!hit || hit.aid !== WC.aid || hit.page !== WC.page) return;
      const mask = wallExistingEnsure();
      const seq = ++WEC.seq;
      WEC.items = []; WEC.selected = ''; WEC.busy = false; WEC.opener = document.activeElement;
      $('#wall-existing-confirm').disabled = true;
      $('#wall-existing-error').textContent = '';
      $('#wall-existing-grid').textContent = '正在读取已有版本…';
      $('#wall-existing-image').hidden = true;
      $('#wall-existing-image').removeAttribute('src');
      $('#wall-existing-name').textContent = '尚未选择版本';
      $('#wall-existing-current').hidden = true;
      mask.classList.remove('hidden');
      mask.querySelector('[data-close]').focus();
      try {
        const r = await api('/api/wallpaper/dupes/check?artwork_id=' + encodeURIComponent(hit.aid)
          + '&page_num=' + hit.page + (hit.deep ? '&deep=1' : ''));
        if (seq !== WEC.seq || mask.classList.contains('hidden')) return;
        if (!r || !r.ok) throw new Error((r && r.error) || '读取已有壁纸失败');
        WEC.items = r.items || [];
        $('#wall-existing-grid').innerHTML = WEC.items.map(it =>
          '<button class="wall-existing-item" type="button" data-name="' + esc(it.name) + '" aria-pressed="false">'
          + '<img src="' + esc(safeThumb(it.thumb, { is_r18: it.is_r18 })) + '" alt="" loading="lazy">'
          + (it.current ? '<span class="wall-existing-badge">当前使用</span>' : '')
          + '<span class="wall-existing-filename">' + esc(it.name) + '</span></button>'
        ).join('') || '<p class="hint">已有版本已不存在，可返回裁剪继续设置。</p>';
      } catch (e) {
        if (seq !== WEC.seq) return;
        $('#wall-existing-grid').textContent = '';
        $('#wall-existing-error').textContent = e.message || '读取失败，请返回后重试';
      }
    }

    function wallExistingSelect(name) {
      const it = WEC.items.find(x => x.name === name);
      if (!it) return;
      WEC.selected = name;
      $$('#wall-existing-grid button[data-name]').forEach(b => {
        const selected = b.dataset.name === name;
        b.classList.toggle('selected', selected); b.setAttribute('aria-pressed', String(selected));
      });
      const img = $('#wall-existing-image');
      img.hidden = false;
      $('#wall-existing-name').textContent = name;
      $('#wall-existing-current').hidden = !it.current;
      $('#wall-existing-error').textContent = '';
      $('#wall-existing-confirm').disabled = true;
      const seq = WEC.seq;
      img.onload = () => {
        if (seq === WEC.seq && name === WEC.selected && !WEC.busy) $('#wall-existing-confirm').disabled = false;
      };
      img.onerror = () => {
        if (seq !== WEC.seq || name !== WEC.selected) return;
        $('#wall-existing-error').textContent = '预览加载失败，请选择其他版本或返回后重试';
        $('#wall-existing-confirm').disabled = true;
      };
      img.src = safeThumb(it.url, { is_r18: it.is_r18 });
    }

    function closeWallExisting() {
      if (WEC.busy) return;
      ++WEC.seq;
      const mask = $('#wall-existing');
      if (mask) mask.classList.add('hidden');
      const img = $('#wall-existing-image');
      if (img) { img.onload = null; img.onerror = null; img.removeAttribute('src'); }
      if (WEC.opener && WEC.opener.isConnected) WEC.opener.focus();
    }

    async function wallExistingConfirm() {
      if (WEC.busy || !WEC.selected || $('#wall-existing-confirm').disabled) return;
      const selected = WEC.selected;
      WEC.busy = true;
      const buttons = $$('#wall-existing button');
      buttons.forEach(b => { b.disabled = true; });
      $('#wall-existing-error').textContent = '';
      let applied = false;
      try {
        const r = await api('/api/wallpaper/use', { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: selected }) });
        if (!r || r.status !== 'ok') throw new Error((r && (r.msg || r.error)) || '设置失败，请重试');
        applied = true;
        WEC.busy = false;
        closeWallExisting(); closeWallCrop(); closeWallPicker();
        toast('已将已有版本设为当前壁纸', 'ok');
        if (isTabActive('wallpapers')) wallRefresh({ deep: true });
      } catch (e) {
        $('#wall-existing-error').textContent = e.message || '设置失败，请重试';
      } finally {
        WEC.busy = false;
        buttons.forEach(b => { b.disabled = false; });
        $('#wall-existing-confirm').disabled = applied || !WEC.selected;
      }
    }

    function closeWallCrop() {
      ++cropSeq;
      closeWallExisting();
      ++wallDupeCheckSeq;
      const m = $('#wall-crop');
      if (m) m.classList.add('hidden');
      const { img } = wallCropEls();
      if (img) {
        // 先解绑再清 src: 否则清空 src 会触发 onerror, 点空白处退出时弹"图片加载失败"
        img.onload = null;
        img.onerror = null;
        img.removeAttribute('src');
      }
      WC.drag = null;
    }

    async function confirmWallCrop() {
      if (loadedSeq !== cropSeq) return;
      if (applying || WEC.busy) return;
      const seq = cropSeq;
      const { img } = wallCropEls();
      if (!img || !img.clientWidth) return;
      const iw = img.clientWidth, ih = img.clientHeight;
      const b = WC.box;
      if (!b.w || !b.h) { toast('请先选择裁剪范围', 'err'); return; }
      // 默认裁剪框就是整张图（用户没动）= 没裁剪，不要生成裁剪副本
      const full = Math.abs(b.x) <= 0.5 && Math.abs(b.y) <= 0.5
        && Math.abs(b.w - iw) <= 1 && Math.abs(b.h - ih) <= 1;
      const crop = full ? null : { x: b.x / iw, y: b.y / ih, w: b.w / iw, h: b.h / ih };
      try {
        applying = true;
        const r = await wallApply(WC.aid, WC.page, true, crop);
        if (r.status !== 'ok') {
          toast('设置壁纸失败: ' + (r.msg || '未知原因'), 'err');
          return;
        }
        toast(r.cropped ? '已设为桌面壁纸（已裁剪）' : '已设为桌面壁纸', 'ok');
        if (seq === cropSeq) {
          closeWallCrop();
          closeWallPicker();
        }
        // 先浅刷新让界面立刻反馈；深度溯源稍后再补，不挡「设置完成」
        if (isTabActive('wallpapers')) {
          wallRefresh();
          setTimeout(() => { if (isTabActive('wallpapers')) wallRefresh({ deep: true }); }, 1500);
        }
      } catch (e) {
        toast('设置壁纸失败: ' + (e.message || e), 'err');
      } finally { applying = false; }
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      document.addEventListener('click', event => {
        const btn = event.target.closest?.('[data-crop-action]');
        if (!btn || btn.disabled) return;
        switch (btn.dataset.cropAction) {
          case 'pick': return wallPickPage(btn.dataset.id, Number(btn.dataset.page), btn);
          case 'close-picker': return closeWallPicker();
          case 'cancel': return closeWallCrop();
          case 'apply': return confirmWallCrop();
          case 'existing': return wallDupeChoose();
        }
      });
      document.addEventListener('error', event => {
        if (event.target.matches?.('[data-picker-thumb]')) event.target.style.opacity = '.25';
      }, true);
    }

    return { bind, openWallPicker, openWallCrop, setWallpaperAs, wallFullUrl };
  }

  window.VixiqWallpaperCrop = { create };
})();
