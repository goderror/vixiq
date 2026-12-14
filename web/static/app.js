/* Vixiq · Web 版前端逻辑 (原生 JS, 零依赖) */
'use strict';

// ============ 工具 ============
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));
// 某个 Tab 页当前是不是显示着 (事件驱动刷新用: 没人看的页面不必去拉数据)
const isTabActive = (name) => {
  const p = $('#tab-' + name);
  return !!(p && p.classList.contains('active'));
};

// 切换顶部 Tab (search/tasks/reverse/library/trash/authors/stats/settings), 进入时刷新该页数据
window.switchTab = function (name) {
  $$('.tab').forEach(x => x.classList.toggle('active', x.dataset.tab === name));
  // 手机底部导航与顶部 tabs 是同一套路由: 两边都同步高亮
  $$('.m-tab').forEach(x => x.classList.toggle('active', x.dataset.mtab === name));
  const mSheet = $('#m-more-sheet');
  if (mSheet) mSheet.classList.add('hidden');
  $$('.tabpage').forEach(p => p.classList.toggle('active', p.id === 'tab-' + name));
  // 网络查询缩略图观察器只服务于搜索页; 切走时断开。
  // 回来时若缓存里仍有原始响应 → 重画一份新 DOM/新版本号, 旧图的迟到回调自然失效;
  // 只有没有原始响应的旧缓存才按现有 DOM 重新挂载。
  if (name === 'search') {
    const box = $('#search-result');
    const cached = searchCache[searchScope];
    if (cached && cached.res && box && box.innerHTML.trim()) {
      const main = document.querySelector('main');
      const top = main ? main.scrollTop : 0;
      renderSearch(box, cached.res);
      cached.html = box.innerHTML;
      if (main) main.scrollTop = top;
      netThumbAttach(box);
    } else {
      netThumbAttach(box);
    }
  } else {
    netThumbReset();
  }
  document.dispatchEvent(new CustomEvent('vixiq:tab-change', { detail: { name } }));
  actPush('NAV', '切换页面 → ' + name, {});   // 活动日志: 记下用户去哪一页了
  if (name === 'library') { libSync(); loadStats(); loadLibrary(); loadLibFacets(); loadTrashBadge(); }
  else if (name === 'trash') loadTrash();
  else if (name === 'authors') loadAuthors();
  else if (name === 'wallpapers') { wallFilesEnter(); wallWatch(); }
  else if (name === 'stats') loadStatsPage();
  else if (name === 'reverse') loadReverseStatus();
  else if (name === 'tasks') refreshCart();
  else if (name === 'settings') { loadThumbsStats(); loadOperations(); paintSelfCheckCard(); loadActivityStats(); loadPixivActions(); loadLauncher(); loadWallDir(); loadWallLib(); loadAiText(); loadPaths(); loadTunnel(); loadIngestFormat(); }
};

// ============ 卡片密度: 收起只显示标题, 悬停浮层展开 ============
// 顶栏按钮切换；收起态作用于图库/壁纸的卡片网格。悬停浮层是原卡片的克隆，
// 用 fixed 定位盖在列表上，不参与布局，所以不会撑动其他卡片。
const CARDS_COLLAPSED_KEY = 'vixiq.cards.collapsed';
let cardPeekEl = null, cardPeekSrc = null;

const cardsCollapsed = () => {
  const m = document.querySelector('main');
  return !!(m && m.classList.contains('cards-collapsed'));
};

function cardPeekHide() {
  if (cardPeekEl) { cardPeekEl.remove(); cardPeekEl = null; }
  cardPeekSrc = null;
}

function cardsSetCollapsed(on) {
  const m = document.querySelector('main');
  if (!m) return;
  m.classList.toggle('cards-collapsed', !!on);
  const btn = $('#cards-density-btn');
  if (btn) {
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.title = on ? '展开卡片（恢复正常显示）' : '收起卡片（只显示标题，悬停展开）';
  }
  cardPeekHide();
  try { localStorage.setItem(CARDS_COLLAPSED_KEY, on ? '1' : '0'); } catch (e) {}
}

function cardsToggle() { cardsSetCollapsed(!cardsCollapsed()); }
window.cardsToggle = cardsToggle;

function cardPeekShow(card) {
  if (!cardsCollapsed()) return;
  if (!card.closest('#tab-library, #tab-wallpapers')) return;
  if (card === cardPeekSrc && cardPeekEl) return;
  cardPeekHide();
  const box = card.getBoundingClientRect();
  if (!box.width || box.bottom < 0 || box.top > window.innerHeight) return;
  const clone = card.cloneNode(true);
  clone.classList.add('card-peek');
  clone.removeAttribute('data-key');
  clone.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'));
  // 抽屉只保留详情正文: 去掉角标/图/标题/勾选框/按钮, 也不带原生 title 提示
  clone.querySelectorAll('[title]').forEach(el => el.removeAttribute('title'));
  clone.querySelectorAll('.wf-lib-badge, .wf-thumb, .wf-pick, .wf-card-actions, .wf-more, .wf-cur, .wf-name')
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

(function initCardsDensity() {
  if (!$('#cards-density-btn')) return;
  try { cardsSetCollapsed(localStorage.getItem(CARDS_COLLAPSED_KEY) === '1'); } catch (e) {}
  // 用 mousemove + elementFromPoint 判断鼠标下的卡片, 不用 mouseover/mouseout:
  // 浮层插入/移走会让浏览器的命中目标在卡片和 body 之间反复跳, 那两个事件会形成
  // 「浮层出现 → 判定离开 → 移走浮层 → 再次出现」的闪烁循环 (2026-11-17 实际踩到)。
  // 停留 500ms 才展开: 鼠标只是路过标题条不算"想看详情" (2026-11-18 用户要求)
  const CARD_PEEK_DELAY = 500;
  var peekX = 0, peekY = 0, peekRaf = 0, peekTimer = 0, peekCandidate = null;

  function cancelPeekTimer() {
    if (peekTimer) { clearTimeout(peekTimer); peekTimer = 0; }
    peekCandidate = null;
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
  document.addEventListener('mousemove', e => {
    if (!cardsCollapsed()) return;
    peekX = e.clientX;
    peekY = e.clientY;
    if (peekRaf) return;
    peekRaf = requestAnimationFrame(() => {
      peekRaf = 0;
      const card = cardAtPoint(peekX, peekY);
      // 已经在看这张卡的抽屉 → 保持不变
      if (card && card === cardPeekSrc && cardPeekEl) { cancelPeekTimer(); return; }
      if (!card) { cancelPeekTimer(); cardPeekHide(); return; }
      // 换到另一张卡: 旧抽屉先收起, 重新等半秒
      if (card !== peekCandidate) {
        cancelPeekTimer();
        cardPeekHide();
        peekCandidate = card;
        peekTimer = setTimeout(() => {
          peekTimer = 0;
          if (peekCandidate === card) cardPeekShow(card);
        }, CARD_PEEK_DELAY);
      }
    });
  }, { passive: true });
  const main = document.querySelector('main');
  if (main) main.addEventListener('scroll', () => { cancelPeekTimer(); cardPeekHide(); }, { passive: true });
  document.addEventListener('vixiq:tab-change', () => { cancelPeekTimer(); cardPeekHide(); });
  document.addEventListener('mouseleave', () => { cancelPeekTimer(); cardPeekHide(); });
})();

// ============ 🖼 当前壁纸 (桌面幻灯片) 信息窗 —— 2026-09-24 ============
// 桌面幻灯片「现在播的是哪一张」Windows 写在注册表里 (HKCU\Control Panel\Desktop\WallPaper),
// 后端读得到 → 这里定时问一句: 轮播时看到中意的图, 当场就知道是谁画的、库内对应哪一页、
// 有没有更高清的一版、这张多余的壁纸要不要删。全程**只读**; 删壁纸必须用户亲手点, 且只进
// Windows 电脑回收站 (图库和数据库一律不碰)。
// 刷新讲究: 按「路径+修改时间」比对 —— 同一张不重画(否则 8 秒一次闪烁、点击被打断)。
let wallTimer = null, wallKey = '', wallImgUrl = '', wallData = null;

async function wallRefresh(opts) {
  const box = $('#wall-card');
  if (!box) return;
  const deep = !!(opts && opts.deep);
  const modeAt = safemode;   // 切换安全模式后, 旧模式发起的回包一律丢弃
  let d = null;
  try { d = await api('/api/wallpaper/current' + (deep ? '?deep=1' : '')); }
  catch (e) {
    if (modeAt !== safemode) return;
    // 轮询失败不把整页变成报错页, 但要让用户知道「当前摘要不是最新状态」并可重试
    if (wallKey !== '__error__') {
      wallKey = '__error__';
      box.classList.remove('hidden');
      const name = $('#wall-name'), badges = $('#wall-badges'), body = $('#wall-body');
      if (name) name.textContent = '读取当前桌面壁纸状态失败';
      if (badges) badges.innerHTML = '';
      if (body) body.innerHTML = `<div class="hint err-text">${esc(e.message || e)}</div>`
        + '<button class="btn" type="button" onclick="wallRefresh()">重试</button>';
    }
    return;
  }
  if (modeAt !== safemode) return;
  if (!d || !d.active) { box.classList.add('hidden'); wallKey = ''; return; }
  wallData = d;
  box.classList.remove('hidden');
  const key = d.file.path + '|' + d.file.mtime + '|' + (d.deep ? 1 : 0)
            + '|' + String(d.is_r18)
            + '|' + ((d.usage || {}).used_at || '');
  if (key !== wallKey) { wallKey = key; renderWallCard(d); }
}

// 收起 / 展开 (用户嫌它占地方时就收成一行) —— 收起来了就记住, 下次开页面还是收着的
const WALL_FOLD_KEY = 'vixiq.wall.folded';

function wallApplyFold(folded) {
  const box = $('#wall-card');
  if (!box) return;
  box.classList.toggle('folded', !!folded);
  const b = $('#wall-fold');
  if (b) {
    b.textContent = folded ? '详情' : '收起';
    b.title = folded ? '查看当前桌面壁纸详情' : '收起当前桌面壁纸详情';
  }
}

function wallFold() {
  const box = $('#wall-card');
  if (!box) return;
  const folded = !box.classList.contains('folded');
  try { localStorage.setItem(WALL_FOLD_KEY, folded ? '1' : '0'); } catch (e) {}
  wallApplyFold(folded);
}

try {
  // 默认收成一行摘要; 用户手动展开过才按记忆的偏好来
  const savedFold = localStorage.getItem(WALL_FOLD_KEY);
  wallApplyFold(savedFold === null ? true : savedFold === '1');
} catch (e) {}
window.wallFold = wallFold;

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

function wallDupeNames(r) {
  return (r.existing || []).map(x => x.name).slice(0, 5).join('、');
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
window.setWallpaperAs = setWallpaperAs;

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
  const rows = pages.map(p => `<button class="wall-pick" onclick="wallPickPage('${esc(aid)}', ${Number(p.page_num) || 0}, this)">
      <img src="${esc(wallPageThumb(p))}" alt="" loading="lazy" onerror="this.style.opacity=.25">
      <span class="wall-pick-tag">p${esc(p.page_num)}</span>
    </button>`).join('');
  let m = $('#wall-picker');
  if (!m) {
    m = document.createElement('div');
    m.id = 'wall-picker';
    m.className = 'wall-pick-mask hidden';
    m.innerHTML = '<div class="wall-pick-box"><div class="wall-pick-head"><b></b>'
      + '<button class="btn ghost" type="button" onclick="closeWallPicker()">✕</button></div>'
      + '<div class="wall-pick-grid"></div></div>';
    document.body.appendChild(m);
    m.addEventListener('click', e => { if (e.target === m) closeWallPicker(); });
  }
  m.querySelector('.wall-pick-head b').textContent = '选择要设为壁纸的页';
  m.querySelector('.wall-pick-grid').innerHTML = rows;
  m.classList.remove('hidden');
}
window.openWallPicker = openWallPicker;

function wallPickPage(aid, page, btn) {
  let src = '';
  try {
    const im = btn && btn.querySelector('img');
    src = im ? im.src : '';
  } catch (e) { /* 忽略 */ }
  closeWallPicker();
  openWallCrop(aid, page, wallFullUrl(src));
}
window.wallPickPage = wallPickPage;

function closeWallPicker() {
  const m = $('#wall-picker');
  if (m) m.classList.add('hidden');
}
window.closeWallPicker = closeWallPicker;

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
      <button class="crop-close" type="button" onclick="closeWallCrop()" aria-label="退出裁剪">✕</button>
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
      <button class="btn ghost" type="button" onclick="closeWallCrop()">取消</button>
      <button class="btn accent" type="button" onclick="confirmWallCrop()">设为壁纸</button>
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
  if (!src) { toast('图片地址无效', 'err'); return; }
  wallCropEnsure();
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
  img.onload = () => { wallCropInitBox(); };
  img.onerror = () => { toast('图片加载失败', 'err'); };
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
    if (box && !box.classList.contains('hidden')) {
      wallCheckDupes(WC.aid, WC.page, true);
    }
  }, 1200);
}
window.openWallCrop = openWallCrop;

// 只读检测同一张图的已有版本（含裁剪版），作品归属本身不构成重复。
const WALL_DUPE_KIND = { name: '文件名', md5: '内容一致', visual: '视觉相似', manual: '同图版本' };
let wallDupeCheckSeq = 0;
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
        + '<button class="btn" type="button" onclick="wallDupeChoose()">用已有版本设为当前壁纸</button>';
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
window.wallDupeChoose = wallDupeChoose;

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
window.closeWallCrop = closeWallCrop;

async function confirmWallCrop() {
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
    const r = await wallApply(WC.aid, WC.page, true, crop);
    if (r.status !== 'ok') {
      toast('设置壁纸失败: ' + (r.msg || '未知原因'), 'err');
      return;
    }
    toast(r.cropped ? '已设为桌面壁纸（已裁剪）' : '已设为桌面壁纸', 'ok');
    closeWallCrop();
    closeWallPicker();
    // 先浅刷新让界面立刻反馈；深度溯源稍后再补，不挡「设置完成」
    if (isTabActive('wallpapers')) {
      wallRefresh();
      setTimeout(() => { if (isTabActive('wallpapers')) wallRefresh({ deep: true }); }, 1500);
    }
  } catch (e) {
    toast('设置壁纸失败: ' + (e.message || e), 'err');
  }
}
window.confirmWallCrop = confirmWallCrop;

function wallWatch() {
  // 壁纸管理页开着才轮询, 离开就停 (没人看着的页面不该白跑请求)
  if (wallTimer) { clearInterval(wallTimer); wallTimer = null; }
  wallRefresh();
  wallTimer = setInterval(() => { if (isTabActive('wallpapers')) wallRefresh(); }, 8000);
}

// ============ 🖼 壁纸管理 (归属索引 + 查重) —— 2026-11-16 ============
// 数据来自 wallpaper_files 索引: 打开页面读一次, 扫描时轮询进度。
// 扫描只读; 删副本必须勾选, 且只进 Windows 电脑回收站 (图库与数据库都不碰)。
let WFD = null;                 // /api/wallpaper/files 的最近结果
let WF_FILTER = 'all';          // 归属: all/owned/orphan（实体与图库原图共同生效）
let WF_SCOPE = 'library';       // 范围: wall=壁纸夹 / library=壁纸库(含图库原图, 默认)
let WF_FAV_ONLY = false;        // 仅收藏（实体与图库原图共同生效）
let WF_DUPE_ONLY = false;       // 仅同图版本（只作用于壁纸夹文件）
let WF_SOURCE = 'all';          // 壁纸库来源: all/wall/library
const WF_SEL = new Set();        // 当前范围勾选的实体文件名
const WF_LIB_SEL = new Set();    // 当前范围勾选的图库原图条目 ID（lib:<id>）
const WF_SCOPE_STATE = {
  wall: {sel: new Set(), libSel: new Set(), page: 1, group: '', favorite: false, dupe: false, source: 'all'},
  library: {sel: new Set(), libSel: new Set(), page: 1, group: '', favorite: false, dupe: false, source: 'all'},
};
let wfTimer = null;
// 归属扫描状态: 进度条 / 折叠后的分页行状态 / 失败与读进度失败都用这一份
const WF_SCAN = {status: 'idle', done: 0, total: 0, stage: '', current: '',
                 error: '', result: null};

function wallScanButtonsBusy(busy) {
  ['wf-scan-btn', 'wf-scan-deep-btn'].forEach(id => {
    const b = document.getElementById(id);
    if (b) b.disabled = !!busy;
  });
}

function wallScanResetReveal() {
  const host = $('#wf-scan-progress');
  if (!host || !host.querySelectorAll) return;
  host.querySelectorAll('.op-progress').forEach(el => {
    if (el._opRevealTimer) {
      clearTimeout(el._opRevealTimer);
      el._opRevealTimer = null;
    }
    el.classList.remove('op-fade-in', 'op-shown');
    delete el.dataset.opReveal;
  });
}

// 复用共用进度组件: 准备阶段走流动条, 已知总量才显示计数 (不再出现 0% / 0/0)
function ensureWallScanControls() {
  const host = $('#wf-scan-progress');
  if (!host) return null;
  if (host.dataset.ready !== '1') {
    host.innerHTML = opProgressHtml('wf-scan-flow', {
        mode: 'flow', text: '正在准备扫描（正在读取壁纸夹）…' }) +
      opProgressHtml('wf-scan-count', {
        mode: 'count', label: '归属扫描', text: '已扫描 0／0 张', hidden: true });
    host.dataset.ready = '1';
  }
  return host;
}

function wallScanAreaShow() {
  const area = $('#wf-scan-area');
  if (area) area.classList.remove('hidden');
  const host = ensureWallScanControls();
  if (host) opRevealProgressIn(host);
  return area;
}

function wallScanNote(html) {
  const note = $('#wf-scan-note');
  if (!note) return;
  note.hidden = !html;
  note.innerHTML = html || '';
}

function wallSyncScanChip() {
  const chip = document.getElementById('wf-scan-chip');
  if (!chip) return;
  let text = '';
  if (WF_SCAN.status === 'scanning') {
    text = Number(WF_SCAN.total) > 0
      ? `扫描中 ${Number(WF_SCAN.done) || 0}/${Number(WF_SCAN.total)}`
      : '扫描准备中…';
  } else if (WF_SCAN.status === 'read_error') {
    text = '扫描进度读取失败';
  } else if (WF_SCAN.status === 'error') {
    text = '扫描失败';
  }
  chip.hidden = !text;
  chip.textContent = text;
  chip.setAttribute('aria-label', text ? `${text}，打开归属扫描进度` : '归属扫描');
}

window.wallScanShowTask = function () {
  if (window.managementMenuExpand) window.managementMenuExpand();
  const area = $('#wf-scan-area');
  if (area) area.scrollIntoView({ block: 'center' });
};

function wallFilesPaintProgress(s) {
  const area = wallScanAreaShow();
  if (!area) return;
  const done = Number(s.done) || 0, total = Number(s.total) || 0;
  const counting = total > 0;
  const stage = s.stage === 'visual' ? '图像特征识别'
                : s.stage === 'verify' ? '索引身份核验'
                : s.stage ? '文件名与内容比对' : '准备扫描';
  opProgressPaint('wf-scan-flow', {
    mode: 'flow', hidden: counting, stage,
    text: '正在准备扫描（正在读取壁纸夹）…',
  });
  opProgressPaint('wf-scan-count', {
    mode: 'count', hidden: !counting, done, total,
    label: s.stage === 'verify' ? '索引核验' : '归属扫描', stage,
    text: `已扫描 ${done}／${total} 张`,
  });
  wallScanNote('');
}

function wallScanFail(msg, readError) {
  wallScanAreaShow();
  opProgressPaint('wf-scan-flow', { mode: 'flow', hidden: true });
  opProgressPaint('wf-scan-count', { mode: 'count', hidden: true });
  wallScanNote('<span class="err-text">'
    + (readError ? '读取扫描进度失败：' : '归属扫描失败：')
    + esc(msg || '未知原因') + '</span> '
    + (readError
      ? '<button class="btn ghost" type="button" onclick="wallFilesPoll()">重新查询</button>'
      : '<button class="btn ghost" type="button" onclick="wallFilesScan(false)">重新扫描</button>'));
  wallScanButtonsBusy(!!readError);
  wallSyncScanChip();
}

async function wallFilesScan(deep) {
  wallScanResetReveal();
  WF_SCAN.status = 'scanning'; WF_SCAN.done = 0; WF_SCAN.total = 0;
  WF_SCAN.error = ''; WF_SCAN.result = null;
  wallFilesPaintProgress(WF_SCAN);
  wallSyncScanChip();
  wallScanButtonsBusy(true);
  try {
    const r = await api('/api/wallpaper/files/scan', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deep: !!deep }),
    });
    if (!r || r.ok !== true) {
      const msg = (r && (r.error || r.msg)) || '扫描启动失败';
      WF_SCAN.status = 'error'; WF_SCAN.error = msg;
      wallScanFail(msg, false);
      return;
    }
    wallFilesPoll();
  } catch (e) {
    const msg = e.message || String(e);
    WF_SCAN.status = 'error'; WF_SCAN.error = msg;
    wallScanFail(msg, false);
  }
}
window.wallFilesScan = wallFilesScan;

let _wallScanSummaryTimer = null;

// 收起扫描摘要: 与图库健康条一致, 正常结果亮一小会儿后自动收起; 需要时可清掉跨页缓存
function wallScanSummaryHide(clearStored) {
  if (_wallScanSummaryTimer) {
    clearTimeout(_wallScanSummaryTimer);
    _wallScanSummaryTimer = null;
  }
  const box = $('#wf-scan-summary'), txt = $('#wf-scan-summary-text');
  const look = $('#wf-scan-look');
  if (box) { box.hidden = true; box.classList.add('hidden'); }
  if (txt) txt.textContent = '';
  if (look) look.hidden = true;
  if (clearStored) {
    try { localStorage.removeItem('vixiq.wall.lastScan'); } catch (e) {}
  }
}

function wallPaintScanSummary(r, persist) {
  const box = $('#wf-scan-summary'), txt = $('#wf-scan-summary-text');
  const look = $('#wf-scan-look');
  if (!box || !txt) return;
  if (_wallScanSummaryTimer) {
    clearTimeout(_wallScanSummaryTimer);
    _wallScanSummaryTimer = null;
  }
  if (!r) {
    wallScanSummaryHide(false);
    return;
  }
  const total = Number(r.total) || 0;
  const orphan = Number(r.orphan) || 0;
  const dupes = Number(r.dupes) || 0;
  if (!total) {
    // 空目录/没有支持的格式: 明确说明, 不提供会得到零结果的直达按钮
    txt.textContent = '本次扫描未发现可扫描的图片（壁纸夹为空或没有支持的格式）';
    if (look) look.hidden = true;
  } else {
    txt.textContent = `本次扫描 ${total} 张 · 已归属 ${Number(r.owned) || 0} 张`
      + ` · 未归属 ${orphan} 张`
      + (dupes ? ` · 发现 ${dupes} 组同图版本` : '');
    if (look) {
      look.hidden = !(orphan || dupes);
      const btns = look.querySelectorAll('button');
      if (btns[0]) btns[0].style.display = orphan > 0 ? '' : 'none';
      if (btns[1]) btns[1].style.display = dupes > 0 ? '' : 'none';
    }
  }
  box.hidden = false;
  box.classList.remove('hidden');
  if (persist) {
    try { localStorage.setItem('vixiq.wall.lastScan', JSON.stringify(r)); } catch (e) {}
  }
  // 正常扫描(没有未归属)与健康条一致: 亮 8 秒后收起, 不跨页恢复;
  // 有未归属时保留为可操作结果。
  if (orphan <= 0) {
    _wallScanSummaryTimer = setTimeout(() => {
      _wallScanSummaryTimer = null;
      wallScanSummaryHide(true);
    }, HEALTH_OK_SHOW_MS);
  }
}

function wallFilesPaintDone(s) {
  const r = (s && s.result) || null;
  if (!r) return;
  wallPaintScanSummary(r, true);
  if (r.mode === 'identity') {
    toast('索引核验完成：核验 ' + (Number(r.checked) || 0) + ' 项，补令牌 '
      + (Number(r.upgraded) || 0) + ' 项'
      + (r.changed ? '，内容已变 ' + r.changed + ' 项' : '')
      + (r.failed ? '，未能确认 ' + r.failed + ' 项（下次进入会重试）' : ''), 'ok');
    return;
  }
  const total = Number(r.total) || 0;
  if (!total) {
    toast('扫描完成：壁纸夹没有可扫描的图片', 'info');
    return;
  }
  toast('扫描完成：' + total + ' 张，已归属 ' + r.owned
    + '，未归属 ' + r.orphan + (r.dupes ? '，重复 ' + r.dupes + ' 组' : ''), 'ok');
}

function wallFilesPoll() {
  if (wfTimer) { clearInterval(wfTimer); wfTimer = null; }
  wallScanResetReveal();
  WF_SCAN.status = 'scanning';
  wallScanButtonsBusy(true);
  wallFilesPaintProgress(WF_SCAN);
  wallSyncScanChip();
  let fails = 0;
  const tick = async () => {
    let s = null;
    try {
      s = await api('/api/wallpaper/files/scan/status');
    } catch (e) {
      fails++;
      if (fails >= 3) {
        clearInterval(wfTimer); wfTimer = null;
        WF_SCAN.status = 'read_error';
        WF_SCAN.error = e.message || String(e);
        wallScanFail(WF_SCAN.error, true);
      }
      return;
    }
    if (!s || typeof s !== 'object') {
      fails++;
      if (fails >= 3) {
        clearInterval(wfTimer); wfTimer = null;
        WF_SCAN.status = 'read_error';
        WF_SCAN.error = '返回内容为空';
        wallScanFail(WF_SCAN.error, true);
      }
      return;
    }
    fails = 0;
    if (s.status === 'scanning') {
      Object.assign(WF_SCAN, {
        status: 'scanning', done: Number(s.done) || 0, total: Number(s.total) || 0,
        stage: s.stage || '', current: s.current || '',
      });
      wallFilesPaintProgress(WF_SCAN);
      wallSyncScanChip();
      return;
    }
    clearInterval(wfTimer); wfTimer = null;
    wallScanButtonsBusy(false);
    if (s.status === 'done') {
      wallScanClearActive();
      WF_SCAN.status = 'done'; WF_SCAN.error = '';
      WF_SCAN.result = s.result || null;
      wallFilesPaintDone(s);
      wallSyncScanChip();
      const done = s.result || {};
      // 核验批次写库失败: 保持待核验, 等用户再次进入列表时重试;
      // 不在这里自动重载, 避免故障持续时与核验任务形成快速循环。
      if (done.mode === 'identity' && Number(done.failed) > 0) return;
      // 详情弹窗/编辑未结束时保持待合并, 避免后台任务完成后把列表顶掉
      if (typeof wallMergeAfterBackground === 'function') wallMergeAfterBackground();
      else wallFilesLoad();
    } else if (s.status === 'error') {
      WF_SCAN.status = 'error'; WF_SCAN.error = s.error || '';
      wallScanFail(WF_SCAN.error, false);
      toast('扫描失败: ' + (s.error || '未知原因'), 'err');
      // 身份核验异常同样等下一次主动进入; 全量扫描错误保持原来的自动刷新
      if (s.mode !== 'identity') wallFilesLoad();
    } else {
      wallScanSettleIdle();
    }
  };
  tick();
  wfTimer = setInterval(tick, 800);
}

// 收掉进行中的进度/旧错误, 回到干净终态 (done/idle 共用)
function wallScanClearActive() {
  if (wfTimer) { clearInterval(wfTimer); wfTimer = null; }
  opProgressPaint('wf-scan-flow', { mode: 'flow', hidden: true });
  opProgressPaint('wf-scan-count', { mode: 'count', hidden: true });
  wallScanNote('');
  const area = $('#wf-scan-area');
  if (area) area.classList.add('hidden');
}

function wallScanSettleIdle() {
  wallScanClearActive();
  WF_SCAN.status = 'idle';
  WF_SCAN.error = '';
  WF_SCAN.result = null;
  wallScanButtonsBusy(false);
  wallSyncScanChip();
}

// 切页/重新进入壁纸页时找回扫描任务: 进行中继续画进度, 失败给出原因, 终态同步收尾
async function wallScanResume() {
  let s = null;
  try {
    s = await api('/api/wallpaper/files/scan/status');
  } catch (e) {
    if (WF_SCAN.status === 'scanning' || WF_SCAN.status === 'read_error') {
      WF_SCAN.status = 'read_error';
      WF_SCAN.error = e.message || String(e);
      wallScanFail(WF_SCAN.error, true);
    }
    return;
  }
  if (!s || typeof s !== 'object') return;
  if (s.status === 'scanning') {
    Object.assign(WF_SCAN, {
      status: 'scanning', done: Number(s.done) || 0, total: Number(s.total) || 0,
      stage: s.stage || '', current: s.current || '',
    });
    wallFilesPoll();
  } else if (s.status === 'done') {
    // 服务恢复后拿到完成结果: 清掉旧错误/进度入口, 恢复按钮, 保留正确摘要
    wallScanClearActive();
    WF_SCAN.status = 'done';
    WF_SCAN.error = '';
    WF_SCAN.result = s.result || null;
    wallScanButtonsBusy(false);
    if (s.result) wallPaintScanSummary(s.result, true);
    wallSyncScanChip();
  } else if (s.status === 'error') {
    WF_SCAN.status = 'error'; WF_SCAN.error = s.error || '';
    wallScanFail(WF_SCAN.error, false);
  } else {
    // idle: 没有任务时也不保留上一次的读进度错误
    wallScanSettleIdle();
  }
}



// 溯源结论 → 一句话 + 徽章 (用户只关心: 这是谁画的 / 库里有没有 / 是不是重复的一份)
function wallState(d) {
  const m = d.match || {}, a = d.artwork;
  const relTxt = { same: '库内那张与它一模一样', rotate: '库内那张被转过 90°',
                   crop: '库内那张被裁过', rescale: '库内那张被缩放过' }[m.relation] || '';
  if (!a) {
    if (m.kind === 'weak')
      return { txt: '库内最接近的一张相似度 ' + (m.confidence * 100).toFixed(0) + '%，仅作疑似',
               badge: '<span class="wall-badge warn">疑似</span>' };
    return { txt: '库内未找到出处（文件名无作品 ID，内容指纹未命中）',
             badge: '<span class="wall-badge bad">未溯源</span>' };
  }
  const who = '#' + a.artwork_id + ' · ' + (a.author_name || '未知作者');
  const tail = relTxt ? '，' + relTxt : '';
  if (m.kind === 'library')
    return { txt: '壁纸文件就在图库里（' + who + '）',
             badge: '<span class="wall-badge ok">库内文件</span>' };
  if (m.kind === 'md5')
    return { txt: '库内已有字节完全相同的页（' + who + '）',
             badge: '<span class="wall-badge ok">内容重复</span>' };
  if (m.kind === 'id')
    return { txt: '按文件名中的作品 ID 定位（' + who + '）' + tail,
             badge: '<span class="wall-badge ok">按ID溯源</span>' };
  if (m.kind === 'orb')
    return { txt: '按图像特征匹配（' + who + '，相似度 ' + (m.confidence * 100).toFixed(0) + '%）' + tail,
             badge: '<span class="wall-badge ok">图像溯源</span>' };
  return { txt: who, badge: '' };
}

// 作品标题看着像**程序自己拼的**? (路径味 / 就是文件名 / 纯哈希或纯数字)
// 自定义作品与合并产物入库时标题取的是「来源夹 / 文件名」这类串, 一眼就是没做完 —— 这种不算真标题
function machineTitle(t, fname) {
  t = String(t || '').trim();
  if (!t) return true;
  if (/[/\\#]/.test(t)) return true;
  const stem = String(fname || '').replace(/\.[^.]+$/, '');
  if (stem && t === stem) return true;
  const head = t.split('_p')[0];
  return /^\d+$/.test(head) || (/^[0-9a-fA-F]{8,}$/.test(head));
}

// 壁纸卡标题: 真标题优先; 程序拼出来的标题不算真标题, 让 AI 那句顶上来
function wallTitle(a, d) {
  const f = (d && d.file) || {}, ai = (d && d.ai) || {};
  const t = a ? String(a.title || '').trim() : '';
  if (t && !machineTitle(t, f.name)) return t;
  if (String(ai.state || '') === 'ready' && String(ai.title || '').trim())
    return String(ai.title).trim();
  return a ? '（无标题）' : '未溯源';
}

// 壁纸来源标签：一张原图可以派生多个壁纸（裁剪/缩放/放大版），这里说明当前这张是怎么来的
const WALL_USAGE_SRC = { library: '图库原图', crop: '裁剪版', wall: '壁纸夹' };

// 当前壁纸 ↔ 溯源到的那张原图：显示原图尺寸 + 两者的形态关系
function wallSourceText(d) {
  const src = d.source_page, f = d.file || {}, m = d.match || {};
  if (!src || !src.width || !src.height) return '';
  const area = (f.width || 0) * (f.height || 0), sarea = src.width * src.height;
  const verdict = (m.relation === 'same' || (f.width === src.width && f.height === src.height))
    ? '与原图尺寸一致'
    : m.relation === 'crop' ? '原图的裁剪版'
    : m.relation === 'rescale' ? (area > sarea ? '原图的放大版' : '原图的缩小版')
    : m.relation === 'rotate' ? '原图旋转 90°'
    : area > sarea ? '比原图更大' : area < sarea ? '比原图小' : '与原图尺寸一致';
  return '原图 ' + src.width + '×' + src.height
    + (src.page_num == null ? '' : '（第 ' + (Number(src.page_num) + 1) + ' 页）')
    + ' · ' + verdict;
}

function wallActions(a, f, m) {
  const groups = [];
  groups.push(['切换',
    '<button class="btn" onclick="wallAct(\'prev\')">⏮️ 上一张</button>'
    + '<button class="btn" onclick="wallAct(\'next\')">⏭️ 下一张</button>'
    + '<button class="btn ghost" onclick="wallAct(\'shuffle\')"'
    + ' title="从壁纸夹随机换一张">🔀 随机</button>']);
  const view = [];
  if (a && a.author_id) {
    view.push('<button class="btn" onclick="openAuthorDetail(\'' + esc(a.author_id) + '\')">👤 作者</button>');
  }
  if (a) {
    view.push('<button class="btn" onclick="libOnlyThisWork(\'' + esc(a.artwork_id) + '\')">📚 在库中查看</button>');
    view.push('<button class="btn" onclick="wallCopyLink(\'' + esc(a.artwork_id) + '\')">🔗 复制链接</button>');
  }
  if (view.length) groups.push(['查看', view.join('')]);
  const tools = ['<button class="btn ghost" onclick="wallAct(\'open-folder\')">📂 打开文件夹</button>'];
  if (m.kind === 'none' || m.kind === 'weak') {
    tools.push('<button class="btn ghost" onclick="wallRefresh({deep:1})"'
      + ' title="用 ORB 图像特征在库里找最像的一张（首次要加载整库特征，可能较慢）">🔍 图像溯源</button>');
  }
  groups.push(['工具', tools.join('')]);
  if (f.in_library) {
    groups.push(['移除', '<span class="muted">这张就是图库里的原图，只能查看；删除请走图库。</span>']);
  } else if (f.in_wall_dir === 0) {
    const reason = f.wall_dir_state === 'unset' ? '还没设置壁纸夹，只能查看。'
      : f.wall_dir_state === 'invalid' ? '配置的壁纸夹不可用，只能查看。'
      : '当前壁纸在壁纸夹外，只能查看。';
    groups.push(['移除', '<span class="muted">' + reason + '</span>']);
  } else {
    groups.push(['移除', '<button class="btn danger" onclick="wallAct(\'recycle\')">送入 Windows 回收站…</button>']);
  }
  return '<div class="wall-actions">' + groups.map(([label, html]) =>
    '<div class="wall-act-row"><span class="wall-act-label">' + esc(label) + '</span>'
    + html + '</div>').join('') + '</div>';
}

function wallGuardRating(d) {
  // 当前桌面/预览统一走这里的 fail-safe: 只有接口明确普通(0)才放行,
  // 未知、冲突、旧接口缺字段一律按受限处理 (安全模式关闭时仍正常显示)。
  const direct = d && d.is_r18;
  if (direct === 0 || direct === 1) return direct;
  const a = d && d.artwork;
  return (a && a.is_r18 === 0) ? 0 : 1;
}

function renderWallCard(d) {
  const f = d.file, m = d.match || {}, a = d.artwork, st = wallState(d);
  const r18 = wallGuardRating(d);
  const dim = (f.width && f.height) ? (f.width + '×' + f.height) : '尺寸未知';
  // root=img 只认相对图库根的路径, root=wall 才是夹内文件名
  // wp=1: 壁纸发图入口, 安全模式按实际字节核验 (含当前桌面直接用图库原图)
  wallImgUrl = '/api/local-img?p=' + encodeURIComponent(f.in_library && f.rel ? f.rel : f.name)
             + '&root=' + (f.in_library ? 'img' : 'wall') + '&wp=1';
  const srcTxt = wallSourceText(d);
  const pos = (d.folder && d.folder.index > 0 && d.folder.total)
    ? '壁纸夹第 ' + d.folder.index + ' / ' + d.folder.total + ' 张' : '';
  const u = d.usage || null;
  const usageHtml = u
    ? '<span class="wf-tag">' + esc(WALL_USAGE_SRC[u.source] || u.source || '未知') + '</span>'
      + ' <span class="muted">设置于 ' + esc(String(u.used_at || '').replace('T', ' ').slice(0, 19)) + '</span>'
    : '<span class="muted">来源未记录</span>';
  $('#wall-name').textContent = a && a.title ? a.title : f.name;
  $('#wall-name').title = f.name;
  // 上一张/下一张实际候选目录以后端 switch 为准: 配置壁纸夹优先, 未配置回退当前文件目录。
  const sw = d.switch || {};
  const switchDir = String(sw.dir || '');
  const switchName = switchDir.split(/[\\/]/).filter(Boolean).pop() || '';
  const switchSource = sw.source || (switchDir ? 'current' : 'none');
  const rangeLabel = switchSource === 'configured' ? `壁纸夹「${switchName}」`
    : switchSource === 'current' ? `当前壁纸所在文件夹「${switchName}」`
    : '可切换的壁纸夹';
  // 可切换性以后端与实际步进同源的 can_step 为准: 空夹/只剩当前一张时禁用并说明原因
  const switchCan = sw.can_step === undefined ? switchSource !== 'none' : !!sw.can_step;
  const noSwitchText = sw.reason === 'empty' ? '壁纸夹里没有可换的图片'
    : sw.reason === 'only_current' ? '壁纸夹里只剩当前这一张'
    : sw.reason === 'single_other' ? '壁纸夹里只有另一张图片，当前壁纸不在其中'
    : '没有可切换的壁纸夹';
  const prevBtn = $('#wall-prev'), nextBtn = $('#wall-next');
  if (prevBtn) {
    prevBtn.title = switchCan ? `在${rangeLabel}中切换到上一张` : noSwitchText;
    prevBtn.disabled = !switchCan;
  }
  if (nextBtn) {
    nextBtn.title = switchCan ? `在${rangeLabel}中切换到下一张` : noSwitchText;
    nextBtn.disabled = !switchCan;
  }
  $('#wall-badges').innerHTML = st.badge;
  $('#wall-pos').textContent = pos;
  $('#wall-body').innerHTML =
    '<img class="wall-thumb" src="' + safeThumb(f.thumb, { is_r18: r18 }) + '" alt=""'
      + ' title="点开看大图（可左右看库内其它页）" onclick="wallPreview()">'
    + '<div class="wall-info">'
    +   '<div class="wall-line"><b>' + esc(wallTitle(a, d)) + '</b>'
    +     (a ? ' <span class="muted">#' + esc(a.artwork_id) + ' · ' + esc(a.author_name || '') + '</span>' : '')
    +   '</div>'
    +   '<div class="wall-line muted">' + esc(dim + ' · ' + fmtSize(f.size)) + '</div>'
    +   (srcTxt ? '<div class="wall-line">' + esc(srcTxt) + '</div>' : '')
    +   '<div class="wall-line muted">' + esc(st.txt) + '</div>'
    +   '<div class="wall-line">' + usageHtml + '</div>'
    +   '<div class="wall-line muted wall-path" title="' + esc(f.dir) + '">' + esc(f.dir) + '</div>'
    +   (d.deep_error ? '<div class="wall-line err-text">图像溯源失败：' + esc(d.deep_error) + '</div>' : '')
    +   wallActions(a, f, m)
    + '</div>';
}

// 点缩略图看大图: 复用图库的 Lightbox (库内页一起给它, 就能左右翻页对比清晰度)
function wallPreview() {
  const d = wallData || null, f = d && d.file;
  if (!wallImgUrl || !f) return;
  const a = d.artwork;
  // 刚开启安全模式、新分级未回来: 预览也只给占位, 不沿用关闭态的真实地址
  const pendingMask = safemode && safemodePending;
  const r18 = pendingMask ? 1 : wallGuardRating(d);
  const wp = { page_num: 0, url: pendingMask ? R18_MASK_SVG : wallImgUrl,
               is_r18: r18, width: f.width, height: f.height,
               title: (a ? a.title : '') || f.name, author_name: a ? a.author_name : '',
               artwork_id: a ? a.artwork_id : '' };
  const pages = [wp].concat((a && d.pages) ? d.pages.map(p => Object.assign({}, p, { is_r18: r18 })) : []);
  window.openLightbox(wp, pages, null);
}

async function wallAct(what) {
  if (what === 'open-folder') {
    const r = await api('/api/wallpaper/open-folder', { method: 'POST' });
    if (apiErr(r)) toast(apiErr(r), 'err');
    return;
  }
  if (what === 'next' || what === 'prev' || what === 'shuffle') {
    // 只是「在壁纸夹里换一张」看看, 幻灯片的间隔/乱序/目录都不动
    const url = what === 'prev' ? '/api/wallpaper/prev'
      : what === 'shuffle' ? '/api/wallpaper/next?shuffle=1'
      : '/api/wallpaper/next';
    const r = await api(url, { method: 'POST' });
    const e = apiErr(r);
    if (e) { toast(e, 'err'); return; }
    const verb = what === 'prev' ? '已切到上一张：'
      : what === 'shuffle' ? '已随机换到：' : '已切到下一张：';
    // 与后端返回的实际候选目录同源, 避免提示按当前文件目录而实际在配置壁纸夹里挑图
    const switchName = String(r.switch_dir || '').split(/[\\/]/).filter(Boolean).pop() || '';
    const where = r.switch_dir_source === 'configured' ? `（壁纸夹「${switchName}」）`
      : r.switch_dir_source === 'current' ? `（当前文件夹「${switchName}」）` : '';
    toast(verb + (r.name || '') + where, 'ok');
    wallKey = ''; wallRefresh();
    return;
  }
  if (what === 'recycle') {
    const f = wallData && wallData.file;
    if (!f) return;
    // 先让服务端按当前显示对象签发确认身份: 卡片若已换对象/内容, 这里直接 409,
    // 不会拿旧卡片去确认另一个文件 (目录、路径、文件 ID、内容 MD5 一起绑定)。
    const prep = await api('/api/wallpaper/recycle/prepare', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: f.path, file_id: f.file_id,
                             mtime_ns: f.mtime_ns, size: f.size }) });
    const prepErr = apiErr(prep);
    if (prepErr) {
      toast(prepErr, 'err');
      wallKey = ''; wallRefresh();
      return;
    }
    const id = (prep && prep.identity) || null;
    if (!id) { toast('服务端未返回确认身份，请重试', 'err'); return; }
    const where = id.wall_dir ? `壁纸夹「${id.wall_dir}」` : '壁纸夹';
    if (!confirm('送入 Windows 电脑回收站？\n\n'
      + `· 文件：${id.name}\n`
      + `· 会先把桌面切到${where}里的另一张，切换成功后再回收这个文件\n`
      + '· 只删壁纸夹里的这一个文件，图库和数据库都不动\n'
      + '· 回收站里随时可以还原')) return;
    const r = await api('/api/wallpaper/recycle', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(id) });
    const e = apiErr(r);
    if (e) {
      toast(e, 'err');
      wallKey = ''; wallRefresh();
      return;
    }
    const nextName = r.next ? String(r.next).split(/[\\/]/).pop() : '';
    const indexWarning = String(r?.index_warning ?? '').trim();
    toast('已将「' + id.name + '」送入 Windows 回收站'
      + (nextName ? '；桌面已切换到「' + nextName + '」' : '')
      + (indexWarning ? '；' + indexWarning : ''), indexWarning ? 'err' : 'ok');
    wallKey = ''; wallRefresh();
  }
}
// 复制当前壁纸对应作品的 pixiv 链接 (小控件那颗「复制作品链接」同口径)
async function wallCopyLink(aid) {
  const url = 'https://www.pixiv.net/artworks/' + aid;
  try {
    await navigator.clipboard.writeText(url);
    toast('已复制：' + url, 'ok');
  } catch (e) {
    window.prompt('复制失败，请手动复制：', url);
  }
}
// ============ 🔍 图库以图搜图 (共用进度) ============
// 查询图 → 后台任务: 检查/增量提取特征 → 加载到内存 → 检索。结果只能凭任务 id 读取;
// 同一时间一条任务, 新的选择会取代旧任务; 关闭弹窗后台继续, 重开接回。
const SIM_TASK_KEY = 'vixiq.sim.task';
let _simTaskId = '';
try { _simTaskId = sessionStorage.getItem(SIM_TASK_KEY) || ''; } catch (e) {}
let _simTimer = null;
let _simGen = 0;
let _simInFlight = false;
let _simStarting = false;
let _simStartSeq = 0;
let _simLast = null;

function simSessionSet(id) {
  try {
    if (id) sessionStorage.setItem(SIM_TASK_KEY, id);
    else sessionStorage.removeItem(SIM_TASK_KEY);
  } catch (e) {}
}

function simModalAlive() {
  const m = $('#lib-modal');
  return !!(m && m.style.display !== 'none' && $('#sim-progress'));
}

function stopSimPolling() {
  _simGen += 1;
  if (_simTimer) { clearTimeout(_simTimer); _simTimer = null; }
  _simInFlight = false;
}

function ensureSimControls() {
  const host = $('#sim-progress');
  if (!host) return null;
  if (host.dataset.ready !== '1') {
    host.innerHTML = opProgressHtml('sim-flow', {
        mode: 'flow', text: '正在检查图库特征…' }) +
      opProgressHtml('sim-count', {
        mode: 'count', label: '正在提取特征',
        text: '已处理 0／0 张', hidden: true });
    host.dataset.ready = '1';
  }
  return host;
}

function resetSimReveal() {
  const host = $('#sim-progress');
  if (!host) return;
  if (host.querySelectorAll) {
    host.querySelectorAll('.op-progress').forEach(el => {
      el.classList.remove('op-fade-in', 'op-shown');
      delete el.dataset.opReveal;
    });
  }
  opRevealProgressIn(host);
}

function showSimFlow(text) {
  const area = $('#sim-task');
  if (area) area.classList.remove('hidden');
  ensureSimControls();
  opProgressPaint('sim-flow', {
    mode: 'flow', hidden: false, stage: text, text,
  });
  opProgressPaint('sim-count', { mode: 'count', hidden: true });
}

function simOpenModal(initialText) {
  openLibModal('🔍 以图搜图',
    '<div id="sim-task" class="hidden"><div id="sim-progress"></div></div>'
    + '<div id="sim-note" class="hint"></div>'
    + '<div id="sim-list"></div>');
  opClaimModal('library-similar');
  ensureSimControls();
  resetSimReveal();
  showSimFlow(initialText || '正在检查图库特征…');
}

function simBuildHint(build) {
  if (!build || !Number(build.total)) {
    if (build && Number(build.index_size)) {
      return `特征库已就绪（${build.index_size} 张）。`;
    }
    return '';
  }
  let s = `特征库：已提取 ${Number(build.extracted || 0)} 张，`
    + `跳过 ${Number(build.skipped || 0)} 张，`
    + `失败 ${Number(build.failed || 0)} 张`;
  const err = ((build.errors || [])[0]) || '';
  if (err) s += `（${esc(err)}）`;
  return s + '。';
}

function simRunningHint(task) {
  const stage = task && task.stage;
  if (stage === 'extracting') {
    const parts = [];
    parts.push(`已提取 ${Number(task.extracted || 0)} 张`);
    if (task.skipped) parts.push(`跳过 ${task.skipped} 张`);
    if (task.failed) parts.push(`失败 ${task.failed} 张`);
    const err = ((task.errors || [])[0]) || '';
    return parts.join(' · ') + (err ? `（${esc(err)}）` : '');
  }
  if (stage === 'loading') return '正在把已有特征读入内存…';
  if (stage === 'searching') return '正在比对图库特征…';
  if (stage === 'checking') return '首次使用需要为图库准备特征库，完成后自动开始检索。';
  return '';
}

function simRescanHtml() {
  return ' <button class="btn ghost" onclick="simPickFile()">重新选图</button>';
}

function simPaintTask(task) {
  const area = $('#sim-task');
  const note = $('#sim-note');
  const running = !!(task && task.status === 'running');
  if (!running) {
    if (area) area.classList.add('hidden');
    return;
  }
  if (area) area.classList.remove('hidden');
  ensureSimControls();
  const stage = task.stage || 'checking';
  const total = Number(task.total || 0);
  const done = Math.min(Number(task.done || 0), total || Number(task.done || 0));
  const extracting = stage === 'extracting' && total > 0;
  let text = '正在检查图库特征…';
  if (stage === 'loading') text = '正在加载图像特征…';
  else if (stage === 'searching') text = '正在查找相似图…';
  else if (extracting) text = '正在提取特征';
  opProgressPaint('sim-flow', {
    mode: 'flow', hidden: extracting, stage: text, text,
  });
  opProgressPaint('sim-count', {
    mode: 'count', hidden: !extracting, done, total,
    label: '正在提取特征', stage: '提取特征',
    text: `已处理 ${done}／${total} 张`,
  });
  if (note) note.textContent = simRunningHint(task);
}

function simResultItemsHtml(items) {
  return `<div class="works-grid">` + (items || []).map(it => `
    <div class="work-card" style="cursor:pointer"
         onclick="closeLibModal();switchTab('library');$('#lib-search-input').value='${esc(it.artwork_id || '')}';loadLibrary()">
      <img class="thumb" src="${esc(safeThumb(it.thumb, it))}" alt="" onerror="this.style.visibility='hidden'">
      <div class="w-body">
        <div class="w-title">${esc(it.title || '（无标题）')}</div>
        <div class="w-author">${esc(it.author || '')} · ${esc(it.artwork_id || '')}</div>
        <div class="w-meta">相似度 ${(Number(it.fusion_score || 0) * 100).toFixed(1)}%</div>
        <div class="w-path" title="${esc(it.rel)}">📁 ${esc(it.rel)}</div>
      </div>
    </div>`).join('') + `</div>`;
}

function simPaintResult(task) {
  const note = $('#sim-note');
  const list = $('#sim-list');
  if (!note || !list) return;
  const res = (task && task.result) || {};
  const items = res.items || [];
  const hint = simBuildHint(res.build);
  if (items.length) {
    note.innerHTML = `找到 ${items.length} 张相似图片（按相似度降序），`
      + `点卡片在图库中定位该作品：` + (hint ? `<div class="muted">${hint}</div>` : '')
      + simRescanHtml();
    list.innerHTML = simResultItemsHtml(items);
  } else {
    note.innerHTML = `没有找到相似图片`
      + (res.build && Number(res.build.index_size)
          ? '' : '（特征库为空或图库图片过少）')
      + (hint ? `<div class="muted">${hint}</div>` : '')
      + simRescanHtml();
    list.innerHTML = '';
  }
}

function simPaintError(task) {
  const note = $('#sim-note');
  const list = $('#sim-list');
  if (!note || !list) return;
  note.innerHTML = `以图搜图失败：${esc((task && task.error) || '未知错误')}`
    + simRescanHtml();
  list.innerHTML = '';
}

function renderSimTask(task) {
  if (!simModalAlive()) return;
  simPaintTask(task);
  if (task && task.status === 'running') return;
  if (task && task.status === 'error') simPaintError(task);
  else simPaintResult(task);
}

async function loadSimTask(force) {
  if (!simModalAlive()) return;
  if (!force && (_simStarting || _simTimer || _simInFlight)) return;
  if (!_simTaskId) {
    simSessionSet('');
    simPaintError({ error: '上次检索已失效，请重新选图' });
    return;
  }
  const gen = ++_simGen;
  _simInFlight = true;
  let d = null;
  try {
    d = await opFetchJson('/api/library/similar/task?id='
                          + encodeURIComponent(_simTaskId), 5000);
  } catch (e) {
    if (gen !== _simGen) return;
    _simInFlight = false;
    if (!simModalAlive()) { stopSimPolling(); return; }
    // 短暂失败: 保留最后状态, 稍后重试
    if (!_simLast) _simLast = { status: 'error', stage: '', result: null,
                                error: '读取检索状态失败：' + (e.message || e) };
    renderSimTask(_simLast);
    if (!_simTimer) {
      _simTimer = setTimeout(() => { _simTimer = null; loadSimTask(true); }, 1000);
    }
    return;
  }
  if (gen !== _simGen) return;
  _simInFlight = false;
  if (!simModalAlive()) { stopSimPolling(); return; }
  if (!d || d.status !== 'ok' || !d.task) {
    simSessionSet('');
    _simTaskId = '';
    simPaintError({ error: '上次检索已失效，请重新选图' });
    return;
  }
  _simLast = d.task;
  renderSimTask(d.task);
  if (d.task.status === 'running') startSimPolling();
}

function startSimPolling() {
  if (_simTimer || _simInFlight) return;
  const gen = ++_simGen;
  const tick = async () => {
    _simTimer = null;
    if (gen !== _simGen) return;
    if (!simModalAlive()) { stopSimPolling(); return; }
    _simInFlight = true;
    let d = null;
    try {
      d = await opFetchJson('/api/library/similar/task?id='
                            + encodeURIComponent(_simTaskId), 5000);
    } catch (e) {
      if (gen !== _simGen) return;
      _simInFlight = false;
      if (!simModalAlive()) { stopSimPolling(); return; }
      _simTimer = setTimeout(tick, 1000);   // 保留最后进度, 继续查
      return;
    }
    if (gen !== _simGen) return;
    _simInFlight = false;
    if (!simModalAlive()) { stopSimPolling(); return; }
    if (!d || d.status !== 'ok' || !d.task) {
      simSessionSet('');
      _simTaskId = '';
      simPaintError({ error: '上次检索已失效，请重新选图' });
      stopSimPolling();
      return;
    }
    _simLast = d.task;
    renderSimTask(d.task);
    if (d.task.status === 'running') {
      _simTimer = setTimeout(tick, 800);
      return;
    }
    stopSimPolling();
  };
  tick();
}

function simPickFile() {
  const inp = $('#lib-similar-file');
  if (!inp) return;
  inp.value = '';
  inp.click();
}

async function simFileChosen(file) {
  if (!file || _simStarting) return;
  stopSimPolling();
  simSessionSet('');
  _simTaskId = '';
  _simLast = null;
  _simStarting = true;
  const startId = ++_simStartSeq;
  const gen = ++_simGen;
  simOpenModal('正在检查图库特征…');
  const note = $('#sim-note');
  if (note) note.textContent = '正在上传查询图…';
  try {
    const fd = new FormData();
    fd.append('image', file);
    let resp, data = null;
    try {
      resp = await fetch('/api/library/similar/task', { method: 'POST', body: fd });
    } catch (e) {
      throw new Error('上传查询图失败：' + (e.message || e));
    }
    try { data = await resp.json(); } catch (e) { data = null; }
    if (gen !== _simGen) return;
    if (!resp.ok || !data || data.status !== 'ok' || !data.task) {
      throw new Error((data && (data.message || data.error))
                      || ('HTTP ' + resp.status));
    }
    _simTaskId = data.task.id;
    simSessionSet(_simTaskId);
    _simLast = data.task;
    renderSimTask(data.task);
    if (data.task.status === 'running') startSimPolling();
    else await loadSimTask(true);
  } catch (e) {
    if (gen !== _simGen) return;
    stopSimPolling();
    _simLast = { status: 'error', stage: '', result: null,
                 error: (e.message || String(e)) };
    renderSimTask(_simLast);
  } finally {
    if (startId === _simStartSeq) _simStarting = false;
  }
}

async function attachSimTask() {
  if (!_simTaskId) { simPickFile(); return; }
  simOpenModal('正在读取检索状态…');
  await loadSimTask(true);
}

(function initLibrarySimilar() {
  const btn = $('#lib-similar-btn');
  const inp = $('#lib-similar-file');
  if (!btn || !inp) return;
  btn.addEventListener('click', () => {
    if (_simTaskId) attachSimTask();
    else simPickFile();
  });
  inp.addEventListener('change', function () {
    const file = this.files && this.files[0];
    if (!file) return;
    void simFileChosen(file);
  });
  window.simPickFile = simPickFile;
})();

// ============ 🧹 壁纸副本清理 (「省空间」) —— 2026-09-24 ============
// 壁纸夹里有 784 张和图库某页**字节一致**的副本 (约 5.37 GB): 删掉壁纸夹里那份不丢任何东西。
// 两条硬规矩就落在这里 —— ① 绝不自动删, 逐条勾选; ② 只走 Windows 电脑回收站, 可还原。
let wallDupesSel = new Set(), wallDupesLast = null;

function wallDupesModalAlive() {
  const m = $('#lib-modal');
  return !!(m && m.style.display !== 'none' && $('#wall-dupes-progress'));
}

function ensureWallDupesControls() {
  const host = $('#wall-dupes-progress');
  if (!host) return null;
  if (host.dataset.ready !== '1') {
    host.innerHTML = opProgressHtml('wall-dupes-flow', {
        mode: 'flow', text: '正在核对壁纸夹与图库索引…' }) +
      opProgressHtml('wall-dupes-count', {
        mode: 'count', label: '壁纸副本扫描',
        text: '已扫描 0／0 张', hidden: true });
    host.dataset.ready = '1';
  }
  return host;
}

function showWallDupesFlow(text) {
  const area = $('#wall-dupes-task');
  if (area) area.classList.remove('hidden');
  ensureWallDupesControls();
  opProgressPaint('wall-dupes-flow', {
    mode: 'flow', hidden: false, stage: '核对壁纸夹与图库索引', text,
  });
  opProgressPaint('wall-dupes-count', { mode: 'count', hidden: true });
}

function paintWallDupesTask(d) {
  const area = $('#wall-dupes-task');
  const running = !!(d && d.status === 'scanning');
  if (!running) {
    if (area) area.classList.add('hidden');
    return;
  }
  if (area) area.classList.remove('hidden');
  ensureWallDupesControls();
  const total = Number(d.total || 0);
  const done = Math.min(Number(d.done || 0), total || Number(d.done || 0));
  const counting = total > 0;
  const stage = counting ? '扫描壁纸' : '核对壁纸夹与图库索引';
  opProgressPaint('wall-dupes-flow', {
    mode: 'flow', hidden: counting, stage,
    text: counting ? '正在扫描壁纸…' : '正在核对壁纸夹与图库索引…',
  });
  opProgressPaint('wall-dupes-count', {
    mode: 'count', hidden: !counting, done, total,
    label: '壁纸副本扫描', stage,
    text: `已扫描 ${done}／${total} 张`,
  });
}

function wallDupesResultHead(d) {
  const res = d && d.result;
  if (d && d.status === 'error') {
    return '<div class="hint err-text">扫描失败：' + esc(d.error || '未知错误')
      + ' <button class="btn ghost" onclick="wallDupesScan(this)">重扫</button></div>';
  }
  if (!res) {
    return '<div class="hint">还没扫过。'
      + '<button class="btn accent" onclick="wallDupesScan(this)">扫描副本</button></div>';
  }
  const scanned = Number(res.scanned || 0);
  const count = Number(res.count || 0);
  const failed = Number(res.failed || 0);
  const rescan = '<button class="btn ghost" onclick="wallDupesScan(this)">重扫</button>';
  let head;
  if (!scanned) {
    head = '<div class="hint">壁纸夹没有可扫描的图片 ' + rescan + '</div>';
  } else if (count) {
    head = '<div class="hint">已扫描 ' + scanned + ' 张 · 发现 <b>' + count + '</b> 张副本'
      + ' · 可释放 <b>' + fmtSize(res.bytes || 0) + '</b>（以实际回收结果为准）'
      + '。删掉壁纸夹里这份不会丢图（库内那份还在）。' + rescan + '</div>';
  } else if (failed) {
    head = '<div class="hint">已扫描 ' + scanned + ' 张 · 暂未确认副本 '
      + rescan + '</div>';
  } else {
    head = '<div class="hint">已扫描 ' + scanned + ' 张 · 没有发现与图库字节一致的副本 ✓ '
      + rescan + '</div>';
  }
  if (failed) {
    head += '<div class="hint err-text">' + failed + ' 张未完成：'
      + esc(((res.errors || [])[0]) || '原因未知') + '</div>';
  }
  return head;
}

function wallDupesListHtml(res) {
  const items = (res && res.items) || [];
  if (!items.length) return '';
  const selectable = items.filter(it => !it.current);
  const rows = items.map(it => {
    const who = it.artwork_id ? ('#' + esc(it.artwork_id) + ' · ' + esc(it.author_name || '')) : '';
    const cur = it.current ? ' <span class="wall-badge ok">正显示</span>' : '';
    const orig = it.rel || '未记录';
    return '<tr>'
      + '<td><input type="checkbox" ' + (it.current ? 'disabled title="当前桌面壁纸不可选"' : '')
      + (wallDupesSel.has(it.name) && !it.current ? ' checked' : '')
      + ' onchange="wallDupesPick(this.checked, \'' + esc(it.name).replace(/'/g, "\\'") + '\')"></td>'
      + '<td class="dupe-name" title="' + esc(it.name) + '">' + esc(it.name) + cur + '</td>'
      + '<td>' + esc(fmtSize(it.size)) + '</td>'
      + '<td class="dupe-orig" title="' + esc(orig) + '">' + esc(orig)
      +   (who ? '<div class="muted dupe-title">' + who + ' · ' + esc(it.title || '') + '</div>' : '')
      + '</td>'
      + '</tr>';
  }).join('');
  const selBytes = items.filter(it => !it.current && wallDupesSel.has(it.name))
    .reduce((s, it) => s + (it.size || 0), 0);
  return '<div style="max-height:52vh;overflow:auto"><table class="dupe-table">'
    + '<thead><tr><th style="width:34px"><input type="checkbox"'
    +   (selectable.length ? '' : ' disabled') + ' title="'
    +   (selectable.length ? '全选可清理项（当前桌面壁纸除外）' : '没有可清理项') + '"'
    +   ' onchange="wallDupesPickAll(this.checked)"></th>'
    + '<th>壁纸文件（将移出）</th><th>大小</th><th>保留的图库原图</th></tr></thead>'
    + '<tbody>' + rows + '</tbody></table></div>'
    + '<div class="modal-actions">'
    +   '<span class="muted">已勾选 '
    +     items.filter(it => !it.current && wallDupesSel.has(it.name)).length
    +     ' 项 · ' + fmtSize(selBytes) + '</span>'
    +   '<span class="lib-spacer"></span>'
    +   '<button class="btn ghost" onclick="wallDupesClose()">关闭</button>'
    +   '<button class="btn danger" onclick="wallDupesDelete()">🗑️ 移出勾选的（进回收站）</button>'
    + '</div>';
}

function wallDupesPaint(d) {
  if (!wallDupesModalAlive()) return;
  const head = $('#wall-dupes-head');
  const list = $('#wall-dupes-list');
  if (!head || !list) return;
  const scanning = !!(d && d.status === 'scanning');
  paintWallDupesTask(d);
  if (scanning) {
    head.innerHTML = '';
    list.innerHTML = '';
    return;
  }
  head.innerHTML = wallDupesResultHead(d);
  list.innerHTML = wallDupesListHtml(d && d.result);
}

function wallDupesTaskOptions(btn) {
  return {
    key: 'wall-dupes',
    mode: 'task',
    host: '#wall-dupes-progress',
    flowId: 'wall-dupes-flow',
    countId: 'wall-dupes-count',
    label: '壁纸副本扫描',
    unit: '张',
    button: btn || null,
    busyText: '扫描中…',
    scanText: '正在核对壁纸夹与图库索引…',
    countText: (done, total) => `已扫描 ${done}／${total} 张`,
    task: {
      fixedId: 'wall-dupes',
      start: () => api('/api/wallpaper/dupes/scan', { method: 'POST' }),
      read: () => opFetchJson('/api/wallpaper/dupes', 5000),
      idOf: () => 'wall-dupes',
      snapshotOf: r => (r && r.task) || {},
      intervalMs: 800,
      map: {
        running: s => s.status === 'scanning',
        error: s => s.status === 'error' ? (s.error || '扫描失败') : '',
        result: s => s.result,
        stage: s => s.status === 'scanning'
          ? (Number(s.total || 0) > 0 ? '扫描壁纸' : '核对壁纸夹与图库索引') : '',
        done: s => s.done || 0,
        total: s => s.total || 0,
        current: s => s.current || '',
      },
    },
    onDone: (res, run) => {
      wallDupesLast = run.snapshot || { status: 'done', result: res };
      if (wallDupesModalAlive()) wallDupesPaint(wallDupesLast);
    },
    onError: (e) => {
      wallDupesLast = { status: 'error', stage: '', result: null,
                        error: (e.message || String(e)) };
      if (wallDupesModalAlive()) wallDupesPaint(wallDupesLast);
      toast('扫描失败: ' + (e.message || e), 'err');
    },
    onRepaint: (run) => {
      if (run.snapshot && wallDupesModalAlive()) wallDupesPaint(run.snapshot);
    },
  };
}

async function loadWallDupes(force) {
  if (!wallDupesModalAlive()) return;
  const active = _opRuns.get('wall-dupes');
  if (active && !active.settled && active.state === 'running') {
    repaintOp('wall-dupes');
    resumeOp('wall-dupes');
    return;
  }
  if (!force && active) return;
  showWallDupesFlow('正在读取扫描状态…');
  let d = null;
  try { d = await opFetchJson('/api/wallpaper/dupes', 5000); }
  catch (e) {
    if (!wallDupesModalAlive()) return;
    wallDupesLast = { status: 'error', stage: '', result: null,
                      error: '读取扫描状态失败：' + (e.message || e) };
    wallDupesPaint(wallDupesLast);
    return;
  }
  if (!wallDupesModalAlive()) return;
  wallDupesLast = d;
  wallDupesPaint(d);
  if (d && d.status === 'scanning') resumeOp('wall-dupes', wallDupesTaskOptions(null));
}

async function wallDupesOpen() {
  wallDupesSel = new Set();
  detachOp('wall-dupes');
  openLibModal('🧹 壁纸副本清理',
    '<div id="wall-dupes-task" class="hidden"><div id="wall-dupes-progress"></div></div>'
    + '<div id="wall-dupes-head" class="hint">正在读取扫描结果…</div>'
    + '<div id="wall-dupes-list"></div>', { lg: true });
  opClaimModal('wall-dupes');
  showWallDupesFlow('正在读取扫描状态…');
  await loadWallDupes(true);
}

function wallDupesClose() {
  detachOp('wall-dupes');
  closeLibModal();
}

async function wallDupesScan(btn) {
  if (!wallDupesModalAlive()) return;
  const head = $('#wall-dupes-head');
  if (head) head.innerHTML = '';
  const list = $('#wall-dupes-list');
  if (list) list.innerHTML = '';
  showWallDupesFlow('正在核对壁纸夹与图库索引…');
  await runWithProgress(wallDupesTaskOptions(btn));
}

// 勾选态只改这一行文字, 不整体重画 (重画会把滚动位置和鼠标焦点一起弄丢)
function wallDupesSelected() {
  const items = ((wallDupesLast || {}).result || {}).items || [];
  return items.filter(it => !it.current && wallDupesSel.has(it.name));
}

function wallDupesCount() {
  const sel = wallDupesSelected();
  const bytes = sel.reduce((s, it) => s + (it.size || 0), 0);
  $$('#lib-modal-body .modal-actions .muted')
    .forEach(x => x.textContent = '已勾选 ' + sel.length + ' 项 · ' + fmtSize(bytes));
}

function wallDupesPick(checked, name) {
  const it = (((wallDupesLast || {}).result || {}).items || [])
    .find(x => x.name === name);
  if (it && it.current) {
    wallDupesSel.delete(name);
    wallDupesCount();
    return;
  }
  if (checked) wallDupesSel.add(name); else wallDupesSel.delete(name);
  wallDupesCount();
}

function wallDupesPickAll(checked) {
  const res = (wallDupesLast || {}).result || null;
  const items = ((res || {}).items || []).filter(it => !it.current);
  wallDupesSel = new Set(checked ? items.map(it => it.name) : []);
  $$('#lib-modal-body tbody input[type=checkbox]').forEach(b => {
    if (!b.disabled) b.checked = !!checked;
  });
  wallDupesCount();
}

async function wallDupesDelete() {
  const sel = wallDupesSelected();
  if (!sel.length) { toast('先勾选要移出的副本', 'err'); return; }
  const scanId = String((wallDupesLast || {}).scan_id
    || ((wallDupesLast || {}).result || {}).scan_id || '');
  if (!scanId) {
    toast('扫描结果已更新，请重新核对候选', 'err');
    wallDupesSel = new Set();
    void loadWallDupes(true);
    return;
  }
  const lines = sel.slice(0, 20).map((it, i) =>
    `${i + 1}. ${it.name}（${fmtSize(it.size)}）\n   保留原图：${it.rel || '未记录'}`);
  const more = sel.length > 20 ? `\n… 另外 ${sel.length - 20} 张` : '';
  if (!confirm('送入 Windows 电脑回收站？\n\n'
    + lines.join('\n') + more + '\n\n'
    + '· 只回收上面这些与图库原图字节一致的副本，图库原图和数据库都不动\n'
    + '· 回收站里随时可以还原')) return;
  await runWithProgress({
    key: 'wall-dupes-delete', host: '#op-progress-host',
    label: '移出壁纸副本', unit: '张', scanText: '正在送进回收站…',
    request: {
      run: () => api('/api/wallpaper/dupes/recycle', { method: 'POST',
        body: JSON.stringify({
          scan_id: scanId,
          names: sel.map(it => it.name),
          items: sel.map(it => ({ name: it.name, size: it.size, md5: it.md5 })),
        }) }),
      timeout: 180000,
      validate: r => apiErr(r),
    },
    onDone: (r) => {
      const mb = ((Number(r.freed) || 0) / 1048576).toFixed(1);
      const summary = `已送入 Windows 回收站 ${r.recycled ?? 0} 张 · ${mb} MB`;
      const problems = [...(r.refused || []), ...(r.failed || [])];
      toast(problems.length ? summary + '；' + problems.join('；') : summary,
        problems.length ? 'info' : 'ok');
      const keep = new Set([...(r.refused_names || []), ...(r.failed_names || [])]);
      wallDupesSel = new Set([...wallDupesSel].filter(n => keep.has(n)));
      void loadWallDupes(true);
    },
    onError: (e) => {
      toast(e.message, 'err');
      wallDupesSel = new Set();
      void loadWallDupes(true);
    },
  });
}

window.wallRefresh = wallRefresh;
window.wallPreview = wallPreview;
window.wallAct = wallAct;
window.wallCopyLink = wallCopyLink;
window.wallDupesOpen = wallDupesOpen;
window.wallDupesClose = wallDupesClose;
window.wallDupesScan = wallDupesScan;
window.wallDupesPick = wallDupesPick;
window.wallDupesPickAll = wallDupesPickAll;
window.wallDupesDelete = wallDupesDelete;

// ============ 📊 统计页 ============
const SOURCE_COLORS = { pixiv: '#26a69a', danbooru: '#8e44ad', twitter: '#1da1f2', bilibili: '#fb7299', ggac: '#e67e22', other: '#95a5a6' };
const STATUS_LABELS = { alive: '活跃中', gone: '已注销', unknown: '未知' };
const STATS_TYPE_LABELS = { 0: '插画', 1: '漫画', 2: '动图' };
const STATS_TYPE_COLORS = { 0: '#3498db', 1: '#9b59b6', 2: '#e74c3c' };
const STATS_TAGS_PREVIEW = 24;
let statsTagItems = [];
let statsTagsExpanded = false;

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
  if (!statsTagItems.length) { box.innerHTML = '<div class="hint">暂无标签</div>'; return; }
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

// 统计项点击 → 图库对应筛选。除目标条件外一律放空 (含 R18),
// 保证图库结果与统计口径一致; 作者/标签同时同步到下拉候选框。
function statsJumpToLibrary(kind, value) {
  if (libOnlyAid) { libOnlyAid = null; libOnlyPrev = null; renderOnlyBanner(); _paintLibViewToggles(); }
  libFilters = { q: '', type: '', status: '', source: '', r18: '', ai: '', author: '',
                 tag: '', tagCategory: '', missing: false, missingMode: '',
                 sort: 'updated', order: 'desc' };
  const search = $('#lib-search-input');
  if (search) search.value = '';
  ['#lib-f-type', '#lib-f-status', '#lib-f-source', '#lib-f-tagcat'].forEach(sel => {
    const el = $(sel); if (el) el.value = '';
  });
  const sortEl = $('#lib-f-sort'); if (sortEl) sortEl.value = 'updated';
  const r18El = $('#lib-f-r18'); if (r18El) r18El.value = '';
  const aiEl = $('#lib-f-ai'); if (aiEl) aiEl.value = '';
  const anomalyEl = $('#lib-f-anomaly'); if (anomalyEl) anomalyEl.value = '';
  if (comboAuthor) comboAuthor.clear();
  if (comboTag) comboTag.clear();
  syncLibOrderButton();
  if (window.gfCollapseMoreFilters) window.gfCollapseMoreFilters();

  if (kind === 'source') { libFilters.source = value; $('#lib-f-source').value = value; }
  else if (kind === 'status') { libFilters.status = value; $('#lib-f-status').value = value; }
  else if (kind === 'type') { libFilters.type = String(value); $('#lib-f-type').value = String(value); }
  else if (kind === 'r18') { libFilters.r18 = String(value); $('#lib-f-r18').value = String(value); }
  else if (kind === 'tag') {
    libFilters.tag = value;
    if (comboTag) comboTag.setByValue(value);
  } else if (kind === 'author') {
    libFilters.author = value;
    if (comboAuthor) comboAuthor.setByValue(value);
  } else {
    return;
  }
  switchTab('library');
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
  return `<span class="tag auth-status ${cls}" title="${tip}">${STATUS_LABELS[s] || s}</span>`;
}

async function loadStatsPage() {
  const cards = $('#stats-cards');
  try {
    const [s, a] = await Promise.all([
      api('/api/library/stats'),
      api('/api/library/breakdown'),
    ]);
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
    cards.innerHTML = '<div class="stat-card"><div class="lbl">统计读取失败</div></div>';
    $('#stats-refresh-line').textContent = '';
  }
}

function toast(msg, type = '') {
  let t = $('.toast');
  if (!t) { t = document.createElement('div'); t.className = 'toast'; document.body.appendChild(t); }
  t.textContent = msg;
  t.className = 'toast show ' + type;
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.className = 'toast', 2600);
}

// ============ 👤 作者管理页 ============
const AUTHORS_PAGE_SIZE = 50;
let authorsPage = 1, authorsPages = 1, authorsTotal = 0, authorsSort = 'count', authorsOrder = 'desc';
// 作者管理: 跨页勾选 + 关注状态缓存 (按 pixiv 账号在服务端持久化)
const AUTHORS_SEL = new Set();
// Shift 范围多选: 起点只在普通点击/无有效起点时更新; 翻页/筛选/排序/清空时重置。
let AUTHORS_SHIFT_ANCHOR = '';
let _authorsShiftSpace = false;
const AUTHORS_FOLLOW = new Map();     // author_id -> {state, checked_at, pending}
const AUTHORS_BY_ID = new Map();      // 当前列表可见作者, 供批量提示/并集查看
const AUTHORS_FOLLOW_TRIED = new Set();
const AUTHORS_FOLLOW_INFLIGHT = new Map();
const AUTHORS_STATUS_FAILED = new Set();
let AUTHORS_FOLLOW_ACCOUNT = '';
let _authorsFollowSeq = 0;
let _authorStatusBusy = false;
const AUTHORS_SORT_LABELS = { name: '画师', id: '作者 ID', count: '作品数', last_updated: '最后更新' };
const AUTHORS_SORT_DEFAULT_ORDER = { name: 'asc', id: 'asc', count: 'desc', last_updated: 'desc' };

// 首次改选字段: 画师/ID 升序, 作品数/最后更新降序; 同字段保持当前方向。
function authorsNextSort(field, currentSort, currentOrder) {
  const f = AUTHORS_SORT_LABELS[field] ? field : 'count';
  if (f === currentSort) return { sort: f, order: currentOrder };
  return { sort: f, order: AUTHORS_SORT_DEFAULT_ORDER[f] };
}

function authorsFilterCount(status, source) {
  return (status ? 1 : 0) + (source ? 1 : 0);
}

async function loadAuthors(opts = {}) {
  if (opts.resetPage !== false) authorsPage = 1;
  authorsSyncSortUI();
  authorsSyncFiltersUI();
  const q = $('#authors-search-input').value.trim();
  const status = $('#authors-f-status').value;
  const source = $('#authors-f-source').value;
  const cont = $('#authors-result');
  // 静默刷新: 已有表格内容时不清空(避免闪烁/跳滚动), 只在首次/空容器时显示「加载中」
  const hasList = !!(cont.querySelector('.table, .cards, .card-grid, .lib-list'));
  const silent = hasList && !opts.forceLoading;
  const prevScroll = window.scrollY;
  if (!silent) cont.innerHTML = '<div class="hint">加载中…</div>';
  const p = new URLSearchParams();
  p.set('q', q); p.set('status', status || ''); p.set('source', source || '');
  p.set('sort', authorsSort); p.set('order', authorsOrder);
  p.set('limit', AUTHORS_PAGE_SIZE); p.set('offset', (authorsPage - 1) * AUTHORS_PAGE_SIZE);
  try {
    const r = await api('/api/library/authors?' + p.toString());
    const items = r.items || [];
    authorsTotal = r.total ?? 0;
    authorsPages = Math.max(1, Math.ceil(authorsTotal / AUTHORS_PAGE_SIZE));
    if (authorsPage > authorsPages) authorsPage = authorsPages;
    renderAuthorsPagers();
    renderAuthors(items);
    if (silent) window.scrollTo(0, prevScroll);
  } catch (e) {
    if (!silent) cont.innerHTML = '<div class="hint">加载失败。</div>';
    else toast('刷新失败: ' + e.message, 'err');
  }
}

function renderAuthorsPagers() {
  // 左侧总数、右侧页码 (与图库/壁纸同一套); 分页行在吸顶区内, 收起菜单仍可见
  const totalTxt = `共 ${authorsTotal} 位`;
  const nav = authorsTotal > AUTHORS_PAGE_SIZE ? `
      <button class="btn ghost" onclick="goAuthorsPage(1)" ${authorsPage <= 1 ? 'disabled' : ''} title="首页">«</button>
      <button class="btn ghost" onclick="goAuthorsPage(${authorsPage - 1})" ${authorsPage <= 1 ? 'disabled' : ''} title="上一页">‹</button>
      <span class="pager-info">第
        <input class="lib-page-input" type="number" min="1" max="${authorsPages}" value="${authorsPage}"
               onkeydown="if(event.key==='Enter')goAuthorsPageFromInput(this)"> / ${authorsPages} 页
      </span>
      <button class="btn ghost" onclick="goAuthorsPage(${authorsPage + 1})" ${authorsPage >= authorsPages ? 'disabled' : ''} title="下一页">›</button>
      <button class="btn ghost" onclick="goAuthorsPage(${authorsPages})" ${authorsPage >= authorsPages ? 'disabled' : ''} title="尾页">»</button>
  ` : '';
  const inner = `<span class="pager-total">${totalTxt}</span>${nav}`;
  // 顶部只更新分页内容容器, 右端菜单按钮保持同一个 DOM (不丢焦点)
  const top = document.querySelector('#authors-pager-top .pager-inner');
  if (top) top.innerHTML = inner;
  else $('#authors-pager-top').innerHTML = `<div class="pager-inner">${inner}</div>`;
  $('#authors-pager-bottom').innerHTML = `<div class="pager-inner">${inner}</div>`;
}

function goAuthorsPage(n) {
  n = Math.min(Math.max(1, n | 0), authorsPages || 1);
  if (n === authorsPage) return;
  authorsPage = n;
  authorsResetShiftAnchor();
  loadAuthors({ resetPage: false });
  $('#authors-result').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function goAuthorsPageFromInput(input) {
  const n = parseInt(input.value, 10);
  if (Number.isFinite(n)) goAuthorsPage(n);
  else input.value = authorsPage;
}

function sortAuthors(sort) {
  // 表头与工具栏共用同一套状态: 同字段切方向, 新字段用该字段默认方向
  if (!AUTHORS_SORT_LABELS[sort]) return;
  if (authorsSort === sort) authorsOrder = authorsOrder === 'asc' ? 'desc' : 'asc';
  else { authorsSort = sort; authorsOrder = AUTHORS_SORT_DEFAULT_ORDER[sort] || 'desc'; }
  authorsPage = 1;
  authorsResetShiftAnchor();
  authorsSyncSortUI();
  loadAuthors();
}

function authorsSortArrow(key) {
  if (authorsSort !== key) return '';
  return authorsOrder === 'asc' ? ' ↑' : ' ↓';
}

function authorsSyncSortUI() {
  const field = AUTHORS_SORT_LABELS[authorsSort] ? authorsSort : 'count';
  const order = authorsOrder === 'asc' ? 'asc' : 'desc';
  const btn = $('#authors-sort-btn');
  if (btn) {
    const fEl = $('#authors-sort-field');
    const wEl = $('#authors-sort-word');
    const aEl = btn.querySelector('.au-sort-arrow');
    if (fEl) fEl.textContent = AUTHORS_SORT_LABELS[field];
    if (wEl) wEl.textContent = ' ' + (order === 'asc' ? '升序' : '降序');
    if (aEl) aEl.textContent = order === 'asc' ? '↑' : '↓';
    btn.setAttribute('aria-label',
      `排序，${AUTHORS_SORT_LABELS[field]}，${order === 'asc' ? '升序' : '降序'}`);
  }
  $$('#authors-sort-menu [data-au-sort]').forEach(b => {
    const on = b.dataset.auSort === field;
    b.classList.toggle('is-checked', on);
    b.setAttribute('aria-checked', on ? 'true' : 'false');
    const chk = b.querySelector('.wf-check');
    if (chk) chk.textContent = on ? '✓' : '';
  });
  $$('#authors-sort-menu [data-au-order]').forEach(b => {
    const on = b.dataset.auOrder === order;
    b.classList.toggle('is-checked', on);
    b.setAttribute('aria-checked', on ? 'true' : 'false');
    const chk = b.querySelector('.wf-check');
    if (chk) chk.textContent = on ? '✓' : '';
  });
}

function authorsSetSortField(field) {
  const next = authorsNextSort(field, authorsSort, authorsOrder);
  const trigger = _auMenuTrigger;
  authorsSort = next.sort;
  authorsOrder = next.order;
  authorsPage = 1;
  authorsResetShiftAnchor();
  auCloseMenus();
  authorsSyncSortUI();
  loadAuthors();
  if (trigger && trigger.getClientRects().length) trigger.focus();
}

function authorsSetSortOrder(order) {
  const trigger = _auMenuTrigger;
  authorsOrder = order === 'asc' ? 'asc' : 'desc';
  authorsPage = 1;
  authorsResetShiftAnchor();
  auCloseMenus();
  authorsSyncSortUI();
  loadAuthors();
  if (trigger && trigger.getClientRects().length) trigger.focus();
}

function authorsSyncFiltersUI() {
  const status = $('#authors-f-status')?.value || '';
  const source = $('#authors-f-source')?.value || '';
  const n = authorsFilterCount(status, source);
  const clear = $('#authors-clear-filters');
  if (clear) clear.hidden = n === 0;
  const btn = $('#authors-filter-btn');
  if (btn) {
    btn.dataset.count = String(n);
    btn.setAttribute('aria-label', n ? `筛选，已启用 ${n} 项` : '筛选');
  }
  const count = $('#authors-filter-count');
  if (count) {
    count.textContent = n ? ` ${n}` : '';
    count.hidden = n === 0;
  }
}

window.authorsClearFilters = function () {
  const status = $('#authors-f-status');
  const source = $('#authors-f-source');
  if (status) status.value = '';
  if (source) source.value = '';
  authorsPage = 1;
  authorsResetShiftAnchor();
  auCloseMenus();
  authorsSyncFiltersUI();
  loadAuthors();
};

// ---- 作者页下拉: 与壁纸同一套交互 (点外部/Esc 关闭, 焦点回入口) ----
const AU_MENUS = ['authors-sort-menu', 'authors-filter-menu'];
let _auMenuTrigger = null;

function auCloseMenus(exceptId) {
  let closedTrigger = null;
  AU_MENUS.forEach(id => {
    if (id === exceptId) return;
    const menu = document.getElementById(id);
    if (!menu || menu.hidden) return;
    menu.hidden = true;
    const btn = document.querySelector(`[data-au-menu="${id}"]`);
    if (btn) {
      btn.setAttribute('aria-expanded', 'false');
      if (!closedTrigger) closedTrigger = btn;
    }
  });
  if (!exceptId) _auMenuTrigger = null;
  return closedTrigger;
}

function auToggleMenu(btn, menuId) {
  const menu = document.getElementById(menuId);
  if (!menu) return;
  const open = menu.hidden;
  auCloseMenus(menuId);
  menu.hidden = !open;
  btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  _auMenuTrigger = open ? btn : null;
  if (open) {
    const first = menu.querySelector('button:not([disabled])');
    if (first) first.focus();
  }
}

function initAuthorsToolbarLayout() {
  const bar = document.querySelector('#tab-authors .management-toolbar');
  if (!bar || bar.dataset.auLayout === '1') return;
  bar.dataset.auLayout = '1';
  const primary = bar.querySelector('.management-primary');
  const filters = document.getElementById('authors-filters');
  const sortWrap = bar.querySelector('.au-sort-wrap');
  const filterBtn = document.getElementById('authors-filter-btn');
  const filterMenu = document.getElementById('authors-filter-menu');
  const filterWrap = bar.querySelector('.au-filter-wrap');
  const spacer = bar.querySelector('.au-filter-spacer');
  const status = document.getElementById('authors-f-status');
  const source = document.getElementById('authors-f-source');
  const clearBtn = document.getElementById('authors-clear-filters');
  if (!primary || !filters || !sortWrap
      || !filterBtn || !filterMenu || !filterWrap || !spacer || !status || !source
      || !clearBtn) return;

  const mq = window.matchMedia('(max-width: 980px)');
  function apply(compact) {
    auCloseMenus();
    if (compact) {
      // 窄屏: 第一行只留搜索 + 排序 + 筛选入口; 状态/来源住进筛选菜单
      filterMenu.append(status, source, clearBtn);
      filters.insertBefore(sortWrap, filters.firstChild);
      filterBtn.hidden = false;
      filterWrap.hidden = false;
      spacer.hidden = true;
    } else {
      // 桌面: 状态/来源/清除筛选回到第一行, 排序在它们右侧
      filters.insertBefore(status, spacer);
      filters.insertBefore(source, spacer);
      filters.insertBefore(clearBtn, spacer);
      filters.insertBefore(sortWrap, filterWrap);
      filterBtn.hidden = true;
      filterWrap.hidden = true;
      spacer.hidden = false;
    }
    authorsSyncSortUI();
    authorsSyncFiltersUI();
  }
  mq.addEventListener('change', e => apply(e.matches));
  apply(mq.matches);

  [['authors-sort-btn', 'authors-sort-menu'],
   ['authors-filter-btn', 'authors-filter-menu']].forEach(([btnId, menuId]) => {
    const b = document.getElementById(btnId);
    if (b) b.dataset.auMenu = menuId;
  });

  const root = document.getElementById('tab-authors');
  root.addEventListener('click', e => {
    const trigger = e.target.closest('[data-au-menu]');
    if (trigger) {
      e.preventDefault();
      auToggleMenu(trigger, trigger.dataset.auMenu);
      return;
    }
    const action = e.target.closest('[data-au-act]');
    if (action) {
      e.preventDefault();
      authorsRunAction(action.dataset.auAct, action);
      return;
    }
    const sortField = e.target.closest('[data-au-sort]');
    if (sortField) { authorsSetSortField(sortField.dataset.auSort); return; }
    const sortOrder = e.target.closest('[data-au-order]');
    if (sortOrder) { authorsSetSortOrder(sortOrder.dataset.auOrder); return; }
    if (e.target.closest('.lib-menu button')) auCloseMenus();
  });
  root.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    const open = AU_MENUS.some(id => {
      const m = document.getElementById(id);
      return m && !m.hidden;
    });
    if (!open) return;
    const trigger = _auMenuTrigger;
    auCloseMenus();
    if (trigger && trigger.getClientRects().length) trigger.focus();
    e.stopPropagation();
  });
  document.addEventListener('click', e => {
    if (e.target.closest('[data-au-menu]') || e.target.closest('.lib-menu')) return;
    const open = AU_MENUS.some(id => {
      const m = document.getElementById(id);
      return m && !m.hidden;
    });
    if (!open) return;
    const trigger = _auMenuTrigger;
    auCloseMenus();
    const focusable = e.target.closest(
      'input, select, textarea, button, a, [contenteditable="true"]');
    if (!focusable && trigger && trigger.getClientRects().length) trigger.focus();
  });
}

function authorFollowState(aid) {
  if (!/^\d+$/.test(String(aid))) return { state: 'unavailable' };
  return AUTHORS_FOLLOW.get(String(aid)) || { state: 'querying' };
}

function authorFollowHtml(aid) {
  const st = authorFollowState(aid);
  if (st.state === 'unavailable') {
    return `<button class="btn ghost icon-btn au-follow is-unavailable" type="button" disabled`
      + ` data-follow-aid="${esc(aid)}"`
      + ` title="非 Pixiv 作者，无法查询关注状态" aria-label="非 Pixiv 作者，无法查询关注状态">—</button>`;
  }
  let icon = '…', title = '正在查询关注状态';
  if (st.state === 'followed') { icon = '♥'; title = '取消关注作者'; }
  else if (st.state === 'not_followed') { icon = '♡'; title = '关注作者'; }
  else if (st.state === 'unknown') { icon = '?'; title = '无法确认关注状态，点击重试'; }
  if (st.pending && st.state !== 'querying') title = '待核对：' + title;
  return `<button class="btn ghost icon-btn au-follow is-${esc(st.state)}${st.pending ? ' is-pending' : ''}"`
    + ` type="button" data-follow-aid="${esc(aid)}" data-follow-state="${esc(st.state)}"`
    + ` onclick="toggleFollowAuthor('${esc(aid)}', this)"`
    + ` title="${esc(title)}" aria-label="${esc(title)}">${icon}</button>`;
}

function paintAuthorFollowBtn(btn, st) {
  if (!btn || !st) return;
  if (st.state === 'unavailable') return;
  const map = {
    followed: ['♥', '取消关注作者'],
    not_followed: ['♡', '关注作者'],
    unknown: ['?', '无法确认关注状态，点击重试'],
    querying: ['…', '正在查询关注状态'],
  };
  const pair = map[st.state] || map.unknown;
  btn.textContent = pair[0];
  btn.dataset.followState = st.state;
  btn.className = 'btn ghost icon-btn au-follow is-' + st.state
    + (st.pending ? ' is-pending' : '');
  const title = (st.pending && st.state !== 'querying' ? '待核对：' : '') + pair[1];
  btn.title = title;
  btn.setAttribute('aria-label', title);
}

function authorsOnAccountChanged(accountKey) {
  const key = String(accountKey || 'local');
  if (!AUTHORS_FOLLOW_ACCOUNT) { AUTHORS_FOLLOW_ACCOUNT = key; return; }
  if (key === AUTHORS_FOLLOW_ACCOUNT) return;
  // 换账号/退出: 上一个账号的关注状态不能继续显示
  AUTHORS_FOLLOW_ACCOUNT = key;
  AUTHORS_FOLLOW.clear();
  AUTHORS_FOLLOW_TRIED.clear();
  AUTHORS_FOLLOW_INFLIGHT.clear();
  _authorsFollowSeq += 1;
  document.querySelectorAll('#authors-result .au-follow[data-follow-aid]').forEach(b => {
    if (/^\d+$/.test(String(b.dataset.followAid))) {
      paintAuthorFollowBtn(b, { state: 'querying' });
    }
  });
  hydrateAuthorFollowStates();
}

async function _authorPool(items, limit, worker) {
  let i = 0;
  const n = Math.max(1, Math.min(limit, items.length));
  const runners = Array.from({ length: n }, async () => {
    while (i < items.length) {
      const item = items[i++];
      await worker(item);
    }
  });
  await Promise.all(runners);
}

async function authorsFollowAccount() {
  if (AUTHORS_FOLLOW_ACCOUNT) return AUTHORS_FOLLOW_ACCOUNT;
  try {
    const r = await api('/api/authors/follow-state?ids=');
    AUTHORS_FOLLOW_ACCOUNT = String((r && r.account) || '');
  } catch (e) { /* 账号未知时保持空, 由调用方按未知处理 */ }
  return AUTHORS_FOLLOW_ACCOUNT;
}

async function hydrateAuthorFollowStates() {
  const btns = Array.from(document.querySelectorAll(
    '#authors-result .au-follow[data-follow-aid]'))
    .filter(b => /^\d+$/.test(String(b.dataset.followAid)));
  const ids = Array.from(new Set(btns.map(b => String(b.dataset.followAid))));
  if (!ids.length) return;
  const seq = ++_authorsFollowSeq;
  ids.forEach(id => {
    if (!AUTHORS_FOLLOW.has(id)) AUTHORS_FOLLOW.set(id, { state: 'querying' });
  });
  btns.forEach(b => paintAuthorFollowBtn(b, AUTHORS_FOLLOW.get(String(b.dataset.followAid))));
  try {
    const r = await api('/api/authors/follow-state?ids='
      + encodeURIComponent(ids.join(',')));
    if (seq !== _authorsFollowSeq) return;
    const acc = String((r && r.account) || '');
    if (AUTHORS_FOLLOW_ACCOUNT && acc !== AUTHORS_FOLLOW_ACCOUNT) {
      // 换账号/退出: 上一个账号的状态和未完成查询都不能继续使用
      AUTHORS_FOLLOW.clear();
      AUTHORS_FOLLOW_TRIED.clear();
      AUTHORS_FOLLOW_INFLIGHT.clear();
      ids.forEach(id => AUTHORS_FOLLOW.set(id, { state: 'querying' }));
    }
    AUTHORS_FOLLOW_ACCOUNT = acc;
    const items = (r && r.items) || {};
    ids.forEach(id => {
      if (items[id]) {
        AUTHORS_FOLLOW.set(id, {
          state: items[id].state,
          checked_at: items[id].checked_at || '',
          pending: false,
        });
      } else if (!AUTHORS_FOLLOW_TRIED.has(id)) {
        AUTHORS_FOLLOW.set(id, { state: 'querying' });
      }
    });
  } catch (e) {
    if (seq !== _authorsFollowSeq) return;
    ids.forEach(id => {
      const cur = AUTHORS_FOLLOW.get(id) || {};
      AUTHORS_FOLLOW.set(id, {
        state: (cur.state === 'followed' || cur.state === 'not_followed')
          ? cur.state : 'unknown',
        checked_at: cur.checked_at || '',
        pending: true,
      });
    });
  }
  if (seq !== _authorsFollowSeq) return;
  btns.forEach(b => paintAuthorFollowBtn(b, AUTHORS_FOLLOW.get(String(b.dataset.followAid))));
  // 同账号重绘时沿用在途查询, 不重复发; 旧回包会更新当前仍可见的按钮。
  const todo = ids.filter(id => !AUTHORS_FOLLOW_INFLIGHT.has(id)
    && !AUTHORS_FOLLOW_TRIED.has(id)
    && (AUTHORS_FOLLOW.get(id) || {}).state === 'querying');
  await _authorPool(todo, 3, async (id) => {
    if (AUTHORS_FOLLOW_INFLIGHT.has(id)) return;
    const reqAccount = AUTHORS_FOLLOW_ACCOUNT;
    const task = (async () => {
      try {
        const st = await api('/api/pixiv/follow-status?author_id='
          + encodeURIComponent(id)
          + '&account=' + encodeURIComponent(reqAccount));
        if (AUTHORS_FOLLOW_ACCOUNT !== reqAccount) return;
        if (st && st.ok && !st.account_changed) {
          AUTHORS_FOLLOW.set(id, {
            state: st.followed ? 'followed' : 'not_followed',
            checked_at: new Date().toISOString(), pending: false,
          });
        } else {
          const cur = AUTHORS_FOLLOW.get(id) || {};
          AUTHORS_FOLLOW.set(id, {
            state: (cur.state === 'followed' || cur.state === 'not_followed')
              ? cur.state : 'unknown',
            checked_at: cur.checked_at || '', pending: true,
          });
          AUTHORS_FOLLOW_TRIED.add(id);
        }
      } catch (e) {
        if (AUTHORS_FOLLOW_ACCOUNT !== reqAccount) return;
        const cur = AUTHORS_FOLLOW.get(id) || {};
        AUTHORS_FOLLOW.set(id, {
          state: (cur.state === 'followed' || cur.state === 'not_followed')
            ? cur.state : 'unknown',
          checked_at: cur.checked_at || '', pending: true,
        });
        AUTHORS_FOLLOW_TRIED.add(id);
      } finally {
        if (AUTHORS_FOLLOW_INFLIGHT.get(id) === task) {
          AUTHORS_FOLLOW_INFLIGHT.delete(id);
        }
        document.querySelectorAll(`#authors-result [data-follow-aid="${id}"]`)
          .forEach(b => paintAuthorFollowBtn(b, AUTHORS_FOLLOW.get(id)));
      }
    })();
    AUTHORS_FOLLOW_INFLIGHT.set(id, task);
    await task;
  });
}

function authorsToggleSel(aid, on) {
  const id = String(aid || '');
  if (!id) return;
  if (on) AUTHORS_SEL.add(id); else AUTHORS_SEL.delete(id);
  syncAuthorsSelectionUI();
}

function authorsResetShiftAnchor() {
  AUTHORS_SHIFT_ANCHOR = '';
}

function authorsVisibleIds() {
  return $$('#authors-result [data-author-key]')
    .map(cb => String(cb.dataset.authorKey || '')).filter(Boolean);
}

// 统一点击处理: 普通点击切换并设起点; Shift 点击按当前页可见顺序选中区间。
function authorsPickClick(e) {
  const cb = e.target.closest && e.target.closest('input.au-pick[data-author-key]');
  if (!cb || !cb.closest('#authors-result')) return;
  const id = String(cb.dataset.authorKey || '');
  if (!id) return;
  const shift = !!e.shiftKey || _authorsShiftSpace;
  _authorsShiftSpace = false;
  if (shift) {
    const ids = authorsVisibleIds();
    const a = ids.indexOf(AUTHORS_SHIFT_ANCHOR);
    const b = ids.indexOf(id);
    if (a >= 0 && b >= 0) {
      const lo = Math.min(a, b), hi = Math.max(a, b);
      for (let i = lo; i <= hi; i++) AUTHORS_SEL.add(ids[i]);
    } else {
      // 没有有效起点 (首次 Shift/翻页筛选后): 只选当前一位, 并把它作为新起点
      AUTHORS_SEL.add(id);
      AUTHORS_SHIFT_ANCHOR = id;
    }
  } else {
    // 使用复选框的最终状态: 鼠标与键盘 Space 都走这里, 只同步一次。
    if (cb.checked) AUTHORS_SEL.add(id); else AUTHORS_SEL.delete(id);
    AUTHORS_SHIFT_ANCHOR = id;
  }
  syncAuthorsSelectionUI();
}

function authorsPickKeydown(e) {
  if (e.target.matches && e.target.matches('input.au-pick[data-author-key]')
      && e.key === ' ' && e.shiftKey) {
    // 键盘激活的 click 可能在 keyup 后才到: 留一个短窗口给 Space+Shift。
    _authorsShiftSpace = true;
    setTimeout(() => { _authorsShiftSpace = false; }, 800);
  }
}

function authorsToggleVisible(on) {
  $$('#authors-result [data-author-key]').forEach(cb => {
    const id = String(cb.dataset.authorKey || '');
    if (!id) return;
    cb.checked = !!on;
    if (on) AUTHORS_SEL.add(id); else AUTHORS_SEL.delete(id);
  });
  if (!on && AUTHORS_SEL.size === 0) authorsResetShiftAnchor();
  syncAuthorsSelectionUI();
}

function syncAuthorsSelectionUI() {
  const visible = $$('#authors-result [data-author-key]');
  const checked = visible.filter(cb => AUTHORS_SEL.has(String(cb.dataset.authorKey)));
  const all = document.getElementById('authors-check-all');
  if (all) {
    all.checked = visible.length > 0 && checked.length === visible.length;
    all.indeterminate = checked.length > 0 && checked.length < visible.length;
  }
  visible.forEach(cb => {
    const on = AUTHORS_SEL.has(String(cb.dataset.authorKey));
    cb.checked = on;
    const row = cb.closest('tr');
    if (row) row.classList.toggle('is-selected', on);
  });
  const info = document.getElementById('authors-sel-info');
  if (info) info.hidden = AUTHORS_SEL.size === 0;
  const cnt = document.getElementById('authors-sel-count');
  if (cnt) cnt.textContent = String(AUTHORS_SEL.size);
  // 批量按钮常驻可见, 未选时禁用; 窄屏据此在「全库动作 / 批量动作」间切换
  const actions = document.getElementById('authors-actions');
  if (actions) actions.classList.toggle('au-has-sel', AUTHORS_SEL.size > 0);
  $$('#authors-actions [data-au-need-selection]').forEach(b => {
    b.disabled = AUTHORS_SEL.size === 0;
  });
}

window.authorsClearSelection = function () {
  AUTHORS_SEL.clear();
  authorsResetShiftAnchor();
  syncAuthorsSelectionUI();
};

function renderAuthors(items) {
  AUTHORS_BY_ID.clear();
  (items || []).forEach(x => AUTHORS_BY_ID.set(String(x.author_id), x));
  const rows = items.map(x => {
    const aid = String(x.author_id);
    const aliases = (x.aliases || []).length ? `<div class="c-alias">曾用名：${x.aliases.map(esc).join('、')}</div>` : '';
    const workSrc = (x.sources || []);
    const linkSites = [...new Set((x.urls || []).map(u => u.site).filter(Boolean))];
    const onlyLink = linkSites.filter(s => !workSrc.includes(s));
    const srcBadges = workSrc.map(s => `<span class="tag src-tag">${esc(sourceLabel(s))}</span>`).join(' ')
      + onlyLink.map(s => `<span class="tag src-tag link-src" title="来自「编辑作者」里记的主页链接">${esc(sourceLabel(s))}*</span>`).join(' ');
    const lastUpd = x.last_updated ? x.last_updated.replace('T', ' ').slice(0, 19) : '—';
    const disp = esc(x.name || aid);
    const aidEsc = esc(aid);
    const nameCell = `<span class="w-author" data-name="${disp}" title="点击：在图库中只看该作者的作品"` +
      ` onclick="libFilterByAuthor('${aidEsc}', this)">${disp}</span>`;
    const same = x.same_name_pixiv;
    const sameWarn = same ? `<div class="c-warn">⚠ 与 pixiv 作者《${esc(same.name)}》同名（${same.count ?? 0} 作品）` +
      `<button class="btn ghost" onclick="bindAuthorPixiv('${aidEsc}','${esc(same.author_id)}')"` +
      ` title="本地作者与 pixiv 作者是两种身份，同名不代表同一人；确认是同一人可一键绑定">🔗 若为同一人，一键绑定</button></div>` : '';
    const home = authorHomeUrl(x);
    const homeBtn = home
      ? `<a class="btn ghost icon-btn" href="${esc(home)}" target="_blank" rel="noopener" title="打开作者主页">🌐</a>`
      : '';
    return `<tr data-author-id="${aidEsc}" class="${AUTHORS_SEL.has(aid) ? 'is-selected' : ''}">
      <td class="au-sel-cell"><input type="checkbox" class="au-pick" data-author-key="${aidEsc}"
        aria-label="选择作者 ${disp}" ${AUTHORS_SEL.has(aid) ? 'checked' : ''}></td>
      <td class="au-name-cell">${nameCell}${aliases}${sameWarn}</td>
      <td class="mono" data-label="ID">${esc(aid)}</td>
      <td class="num" data-label="作品数">${x.count ?? 0}</td>
      <td data-label="状态">${authorStatusTag(x.status)}</td>
      <td data-label="来源">${srcBadges || '—'}</td>
      <td class="cell-path none" data-label="最后更新" style="white-space:nowrap">${esc(lastUpd)}</td>
      <td class="au-ops-cell">${authorFollowHtml(aid)}<button class="btn ghost icon-btn" data-name="${disp}" onclick="libFilterByAuthor('${aidEsc}', this)" title="查看库内该作者的图片">📚</button><button class="btn ghost icon-btn" onclick="openReconcile('${aidEsc}')" title="作者对账台">🗂️</button><button class="btn ghost icon-btn" onclick="refreshAuthor('${aidEsc}')" title="刷新作者状态">🔄</button>${homeBtn}<button class="btn ghost icon-btn" onclick="showAuthorDetail('${aidEsc}')" title="作者详情">📇</button><button class="btn ghost icon-btn" onclick="editAuthor('${aidEsc}')" title="编辑作者">✏️</button></td>
    </tr>`;
  }).join('');
  $('#authors-result').innerHTML = `<table class="table lib-list au-table">
    <thead><tr>
      <th class="au-sel-cell"><input type="checkbox" id="authors-check-all"
        aria-label="全选本页作者" onchange="authorsToggleVisible(this.checked)"></th>
      <th class="sortable" onclick="sortAuthors('name')">画师（曾用名）${authorsSortArrow('name')}</th>
      <th class="sortable" onclick="sortAuthors('id')">ID${authorsSortArrow('id')}</th>
      <th class="sortable" onclick="sortAuthors('count')">作品数${authorsSortArrow('count')}</th>
      <th title="状态按 pixiv 账号存续判定：作者有 pixiv 账号则看该账号是否注销；非 pixiv 作者（无 pixiv 账号）恒为未知">状态</th><th title="来源 = 名下作品的来源 ∪ 作者管理里登记的主页链接站点；带 * 的是仅来自主页链接（名下作品暂无该来源）">来源</th>
      <th class="sortable" onclick="sortAuthors('last_updated')">最后更新${authorsSortArrow('last_updated')}</th>
      <th>操作</th>
    </tr></thead>
    <tbody>${rows}</tbody></table>`;
  syncAuthorsSelectionUI();
  hydrateAuthorFollowStates();
}

// ---- 作者批量操作: 关注/取关、并集查看、删除保护、全库状态刷新、添加作者 ----
function authorsSelectedIds() {
  return Array.from(AUTHORS_SEL);
}

async function authorsBatchFollow(wantFollow) {
  const ids = authorsSelectedIds();
  if (!ids.length) { toast('请先勾选作者', 'info'); return; }
  const pixiv = ids.filter(id => /^\d+$/.test(id));
  const nonPixiv = ids.length - pixiv.length;
  if (!pixiv.length) { toast('所选作者都不是 Pixiv 作者，无法关注', 'info'); return; }
  const batchAccount = await authorsFollowAccount();
  await runWithProgress({
    key: 'author-follow-batch', host: '#op-progress-host',
    label: wantFollow ? '关注作者' : '取消关注作者', unit: '位',
    scanText: wantFollow ? '正在核对并关注所选作者…' : '正在核对并取消关注所选作者…',
    request: {
      run: async ({ report }) => {
        let ok = 0, skip = nonPixiv, fail = 0, notRun = 0;
        const failIds = [], notRunIds = [];
        for (let i = 0; i < pixiv.length; i += 1) {
          const id = pixiv[i];
          if (AUTHORS_FOLLOW_ACCOUNT !== batchAccount) {
            notRun = pixiv.length - i;
            notRunIds.push(...pixiv.slice(i));
            break;
          }
          report({ stage: '正在处理', done: i, total: pixiv.length, current: id });
          let state = (AUTHORS_FOLLOW.get(id) || {}).state || '';
          if (state !== 'followed' && state !== 'not_followed') {
            try {
              const q = await api('/api/pixiv/follow-status?author_id='
                + encodeURIComponent(id)
                + '&account=' + encodeURIComponent(batchAccount));
              if (q && q.account_changed) {
                notRun = pixiv.length - i;
                notRunIds.push(...pixiv.slice(i));
                break;
              }
              if (!q || q.ok === false) throw new Error((q && q.error) || '无法确认关注状态');
              if (AUTHORS_FOLLOW_ACCOUNT !== batchAccount) {
                notRun = pixiv.length - i;
                notRunIds.push(...pixiv.slice(i));
                break;
              }
              state = q.followed ? 'followed' : 'not_followed';
              AUTHORS_FOLLOW.set(id, {
                state, checked_at: new Date().toISOString(), pending: false,
              });
            } catch (e) {
              fail += 1; failIds.push(id);
              report({ done: i + 1, total: pixiv.length, current: id });
              continue;
            }
          }
          if ((wantFollow && state === 'followed')
              || (!wantFollow && state === 'not_followed')) {
            skip += 1;
            report({ done: i + 1, total: pixiv.length, current: id });
            continue;
          }
          try {
            if (AUTHORS_FOLLOW_ACCOUNT !== batchAccount) {
              notRun = pixiv.length - i;
              notRunIds.push(...pixiv.slice(i));
              break;
            }
            const r = await api('/api/pixiv/follow', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ author_id: id, follow: wantFollow,
                                     account: batchAccount }),
            });
            if (r && r.account_changed) {
              if (r.ok) ok += 1;
              else { fail += 1; failIds.push(id); }
              notRun = pixiv.length - i - 1;
              notRunIds.push(...pixiv.slice(i + 1));
              break;
            }
            if (!r || r.ok === false) throw new Error((r && r.error) || '操作失败');
            AUTHORS_FOLLOW.set(id, {
              state: wantFollow ? 'followed' : 'not_followed',
              checked_at: new Date().toISOString(), pending: false,
            });
            ok += 1;
          } catch (e) {
            fail += 1; failIds.push(id);
          }
          report({ done: i + 1, total: pixiv.length, current: id });
        }
        return { ok, skip, fail, failIds, notRun, notRunIds, total: pixiv.length };
      },
      timeout: 600000,
    },
    onDone: (res) => {
      document.querySelectorAll('#authors-result .au-follow').forEach(b => {
        paintAuthorFollowBtn(b, AUTHORS_FOLLOW.get(String(b.dataset.followAid)));
      });
      if (res.failIds.length) {
        // 失败项保留为当前勾选, 再点一次只重试失败项
        AUTHORS_SEL.clear();
        res.failIds.forEach(id => AUTHORS_SEL.add(id));
        authorsResetShiftAnchor();
        syncAuthorsSelectionUI();
      }
      toast(`成功 ${res.ok} 位，跳过 ${res.skip} 位，失败 ${res.fail} 位`
        + (res.notRun ? `，未执行 ${res.notRun} 位（账号已切换）` : '')
        + (res.failIds.length ? `（失败：${res.failIds.join('、')}）` : ''),
        (res.fail || res.notRun) ? 'err' : 'ok');
    },
    onError: (e) => toast('批量关注失败: ' + e.message, 'err'),
  });
}

async function authorsDeleteSelected() {
  const ids = authorsSelectedIds();
  if (!ids.length) { toast('请先勾选作者', 'info'); return; }
  const names = ids.map(id => {
    const a = AUTHORS_BY_ID.get(id);
    return a ? `${a.name || id}（${id}）` : id;
  });
  const outside = ids.filter(id => !AUTHORS_BY_ID.has(id));
  if (!confirm(`删除 ${ids.length} 位作者记录？\n\n${names.slice(0, 12).join('、')}`
    + (names.length > 12 ? ` 等 ${names.length} 位` : '')
    + (outside.length ? `\n其中 ${outside.length} 位不在当前页/筛选结果内：${outside.slice(0, 8).join('、')}${outside.length > 8 ? ' 等' : ''}` : '')
    + '\n\n只删除作者记录，不删除图片、不移动文件、不联动 Pixiv 取关。'
    + '\n有作品、回收站记录或壁纸引用依赖的作者会被跳过。')) return;
  try {
    const r = await api('/api/library/author-delete', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ author_ids: ids }),
    });
    if (!r || r.ok === false) throw new Error((r && r.error) || '删除失败');
    (r.deleted || []).forEach(id => AUTHORS_SEL.delete(id));
    const skipped = r.skipped || [];
    toast(`已删除 ${(r.deleted || []).length} 位`
      + (skipped.length ? `，跳过 ${skipped.length} 位：`
        + skipped.map(x => `${x.author_id}（${x.reason}）`).join('；') : ''),
      skipped.length ? 'info' : 'ok');
    loadAuthors({ resetPage: false });
  } catch (e) { toast('删除作者失败: ' + e.message, 'err'); }
}

async function authorsRefreshAllStatus(onlyIds) {
  if (_authorStatusBusy) { toast('作者状态刷新任务已在进行', 'info'); return; }
  const retryMode = Array.isArray(onlyIds) && onlyIds.length > 0;
  let items = [];
  if (retryMode) {
    items = onlyIds.map(id => ({ author_id: String(id), pixiv: /^\d+$/.test(String(id)) }));
  } else {
    try {
      const t = await api('/api/library/author-status-targets');
      items = (t && t.items) || [];
    } catch (e) {
      toast('读取全库作者失败: ' + e.message, 'err');
      return;
    }
  }
  const pixiv = items.filter(x => x.pixiv);
  const local = items.length - pixiv.length;
  if (!pixiv.length) {
    toast(retryMode ? '没有可重试的 Pixiv 作者' : '全库没有可联网核对的 Pixiv 作者', 'info');
    return;
  }
  if (!retryMode && !confirm(
    `将核对全库 ${pixiv.length} 位 Pixiv 作者的存续状态（含当前筛选外作者）。\n`
    + `本地作者 ${local} 位将跳过。\n\n`
    + '只更新存续状态；不改作者名、不移动文件夹、不改关注状态。')) return;
  _authorStatusBusy = true;
  try {
    await runWithProgress({
      key: 'author-status-refresh-all', host: '#op-progress-host',
      label: retryMode ? '重试失败作者状态' : '刷新全部作者状态', unit: '位',
      scanText: `正在核对 ${pixiv.length} 位作者…`,
      request: {
        run: async ({ report }) => {
          let ok = 0, skip = local, fail = 0, alive = 0, gone = 0;
          const failIds = [];
          for (let i = 0; i < pixiv.length; i += 1) {
            const id = String(pixiv[i].author_id);
            report({ stage: '正在核对', done: i, total: pixiv.length, current: id });
            try {
              const r = await api('/api/library/author-status-refresh', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ author_id: id }),
              });
              if (r && r.status === 'ok') {
                ok += 1;
                if (r.author_status === 'alive') alive += 1;
                else if (r.author_status === 'gone') gone += 1;
              } else if (r && r.status === 'skipped') {
                skip += 1;
              } else {
                fail += 1; failIds.push(id);
              }
            } catch (e) { fail += 1; failIds.push(id); }
            report({ done: i + 1, total: pixiv.length, current: id });
          }
          return { ok, skip, fail, alive, gone, failIds, total: pixiv.length };
        },
        timeout: 900000,
      },
      onDone: (res) => {
        AUTHORS_STATUS_FAILED.clear();
        res.failIds.forEach(id => AUTHORS_STATUS_FAILED.add(id));
        const retry = document.getElementById('authors-refresh-status-failed');
        if (retry) {
          retry.hidden = !res.failIds.length;
          // 保留长短两套文案, 窄屏只显示短标签且带上失败数
          const n = res.failIds.length;
          // 窄屏只显示「重试(1)」: 全角括号+长文案会把 320px 一行撑溢出视口
          retry.innerHTML = `<span class="au-long">重试失败作者状态（${n}）</span>`
            + `<span class="au-short">重试(${n})</span>`;
          retry.setAttribute('aria-label', `重试失败作者状态（${n}）`);
          retry.title = `重试失败作者状态（${n}）`;
        }
        loadAuthors({ resetPage: false });
        authorsSyncFiltersUI();
        toast(`成功 ${res.ok} 位（活跃 ${res.alive} / 已注销 ${res.gone}），`
          + `跳过 ${res.skip} 位，失败 ${res.fail} 位`, res.fail ? 'err' : 'ok');
      },
      onError: (e) => toast('刷新全部作者状态失败: ' + e.message, 'err'),
    });
  } finally { _authorStatusBusy = false; }
}

async function authorsRefreshAllFollow() {
  let targets = null;
  try {
    targets = await api('/api/library/author-follow-targets');
  } catch (e) {
    toast('读取全库作者失败: ' + e.message, 'err');
    return;
  }
  const ids = (targets && targets.ids) || [];
  if (!ids.length) { toast('全库没有可核对的 Pixiv 作者', 'info'); return; }
  if (!confirm(`将核对全库 ${ids.length} 位 Pixiv 作者的关注状态。\n\n`
    + '只更新关注状态；不改作者名、不移动文件夹、不取消关注。')) return;
  await runWithProgress({
    key: 'author-follow-refresh-all', host: '#op-progress-host',
    label: '刷新全部作者状态', unit: '位',
    scanText: `正在核对全库 ${ids.length} 位作者…`,
    request: {
      run: async ({ report }) => {
        let ok = 0, fail = 0;
        await _authorPool(ids, 3, async (id) => {
          try {
            const q = await api('/api/pixiv/follow-status?author_id='
              + encodeURIComponent(id));
            if (q && q.ok) {
              AUTHORS_FOLLOW.set(id, {
                state: q.followed ? 'followed' : 'not_followed',
                checked_at: new Date().toISOString(), pending: false,
              });
              ok += 1;
            } else {
              fail += 1;
            }
          } catch (e) { fail += 1; }
          report({ done: ok + fail, total: ids.length, current: id });
        });
        return { ok, fail, total: ids.length };
      },
      timeout: 900000,
    },
    onDone: (res) => {
      document.querySelectorAll('#authors-result .au-follow').forEach(b => {
        paintAuthorFollowBtn(b, AUTHORS_FOLLOW.get(String(b.dataset.followAid)));
      });
      toast(`已核对 ${res.total} 位：成功 ${res.ok} 位，失败 ${res.fail} 位`,
        res.fail ? 'err' : 'ok');
    },
    onError: (e) => toast('刷新全部作者状态失败: ' + e.message, 'err'),
  });
}

window.authorsOpenAdd = function () {
  openLibModal('添加作者', `
    <div class="lib-edit-form">
      <label>Pixiv 作者 ID、主页链接或本地作者名
        <input id="authors-add-input" type="text" spellcheck="false"
               placeholder="例如 12345678、https://www.pixiv.net/en/users/12345678 或 本地画师名">
      </label>
      <div class="hint">Pixiv ID 会先规范十进制再去重；只接受 pixiv.net 的用户主页。本地作者可同名独立建档。</div>
      <div class="btn-row">
        <button class="btn accent" type="button" onclick="authorsSubmitAdd()">添加</button>
        <button class="btn ghost" type="button" onclick="closeLibModal()">取消</button>
      </div>
    </div>`);
};

window.authorsSubmitAdd = async function () {
  const input = document.getElementById('authors-add-input');
  const raw = String((input && input.value) || '').trim();
  if (!raw) { toast('请输入作者 ID 或主页链接', 'err'); return; }
  const body = /^https?:\/\//i.test(raw) ? { url: raw } : { author_id: raw };
  try {
    const r = await api('/api/library/author-add', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (r && r.ok === false) throw new Error(r.error || '添加失败');
    const err = apiErr(r);
    if (err) throw new Error(err);
    toast(`已添加作者 ${r.author && r.author.name || raw}`, 'ok');
    closeLibModal();
    loadAuthors();
  } catch (e) { toast('添加作者失败: ' + e.message, 'err'); }
};

window.authorsRunAction = function (act, trigger) {
  auCloseMenus();
  if (act === 'follow') { authorsBatchFollow(true); return; }
  if (act === 'unfollow') { authorsBatchFollow(false); return; }
  if (act === 'view-library') {
    const ids = authorsSelectedIds();
    if (!ids.length) { toast('请先勾选作者', 'info'); return; }
    libFilterByAuthors(ids, `已选 ${ids.length} 位作者（并集）`);
    return;
  }
  if (act === 'delete') { authorsDeleteSelected(); return; }
  if (act === 'refresh-all') { authorsRefreshAllStatus(); return; }
  if (act === 'refresh-all-follow') { authorsRefreshAllFollow(); return; }
  if (act === 'refresh-status-failed') {
    authorsRefreshAllStatus(Array.from(AUTHORS_STATUS_FAILED));
    return;
  }
  if (act === 'add') { authorsOpenAdd(); return; }
  if (act === 'dupes') { openAuthorDuplicates(); return; }
};

// 🔍 重复作者: 按规范化名字/曾用名分组，列出同名但不同 ID 的作者，逐组确认合并。
// 只负责发现和引导；同名不等于同一人，绝不自动合并。
window.openAuthorDuplicates = async function () {
  await runWithProgress({
    key: 'author-duplicates', host: '#op-progress-host', label: '查找重复作者',
    scanText: '正在查找重复作者…',
    request: { run: () => api('/api/library/author-duplicates'), timeout: 30000 },
    onDone: (r) => {
      const groups = (r && r.groups) || [];
      window._authorDupGroups = groups;
      if (!groups.length) { toast('没有发现重复作者', 'ok'); return; }
      const body = groups.map((g, gi) => {
        const rows = g.items.map((it, i) => `<tr>
        <td>${esc(it.name)}</td>
        <td class="mono">${esc(it.author_id)}</td>
        <td>${it.is_pixiv ? 'pixiv' : '自定义'}</td>
        <td class="num">${it.count ?? 0}</td>
        <td>${(it.sources || []).map(s => `<span class="tag src-tag">${esc(sourceLabel(s))}</span>`).join(' ') || '—'}</td>
        <td><button class="btn ghost" onclick="mergeAuthorGroup(${gi},${i})">合并到这位</button></td>
      </tr>`).join('');
        return `<div class="author-dup-group">
        <div class="author-dup-name">同名：${esc(g.name)}</div>
        <div class="table-wrap"><table class="table lib-list"><thead><tr>
          <th>作者名</th><th>ID</th><th>类型</th><th>作品数</th><th>来源</th><th>操作</th>
        </tr></thead><tbody>${rows}</tbody></table></div>
      </div>`;
      }).join('');
      openLibModal('🔍 重复作者（' + groups.length + ' 组）', `
      <div class="hint">同名/同别名不等于同一人。确认是同一人后，选一个目标，把组内其他条目合并过去；
        合并会迁移作品、曾用名和链接，并同步文件夹。</div>
      ${body}`, { lg: true });
    },
    onError: (e) => toast('读取重复作者失败: ' + e.message, 'err'),
  });
};

window.mergeAuthorGroup = async function (gi, ti) {
  const g = (window._authorDupGroups || [])[gi];
  if (!g) return;
  const dst = g.items[ti];
  const srcs = g.items.filter(x => String(x.author_id) !== String(dst.author_id));
  if (!srcs.length) return;
  if (!confirm(`把这组里的其他 ${srcs.length} 条作者合并到「${dst.name}（${dst.author_id}）」？\n\n`
    + '同名不代表同一人，请确认。合并后源作者记录会删除，作品/曾用名/链接迁到目标。')) return;
  await runWithProgress({
    key: 'author-merge', host: '#op-progress-host', label: '合并作者', unit: '位',
    scanText: '正在合并作者…',
    request: {
      run: async ({ report }) => {
        let moved = 0, files = 0;
        for (let i = 0; i < srcs.length; i += 1) {
          const s = srcs[i];
          report({ stage: `正在合并到「${dst.name}」`, done: i,
                   total: srcs.length, current: s.name });
          const r = await api('/api/library/author-merge', { method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ src_id: s.author_id, dst_id: dst.author_id }) });
          const err = apiErr(r); if (err) throw new Error(err);
          moved += Number(r.artworks || 0);
          files += Number(r.files_gathered || 0);
          report({ done: i + 1, total: srcs.length, current: s.name });
        }
        return { moved, files, n: srcs.length };
      },
      timeout: 180000,
    },
    onDone: (res) => {
      toast(`已合并 ${res.n} 条作者，迁移 ${res.moved} 个作品`
        + (res.files ? `，${res.files} 个文件已归位` : ''), 'ok');
      closeLibModal();
      loadAuthors(); loadLibFacets(); loadLibrary();
    },
    onError: (e) => toast('合并失败: ' + e.message, 'err'),
  });
};

// 作者主页链接 (danbooru 式): 优先用**记录的第一条来源链接**, 其次 pixiv 官方主页。
// (链接是多条的, 顺序即优先级 —— 要它打开哪个站就把它放第一条)
function authorHomeUrl(x) {
  const first = ((x && x.urls) || []).find(u => u && u.url);
  if (first) return first.url;
  if (x && x.pixiv_url) return x.pixiv_url;
  if (x && /^\d+$/.test(String(x.author_id))) return 'https://www.pixiv.net/users/' + x.author_id;
  return '';
}

// 作者详情弹窗: 现用名 + 所有曾用名 + 各主页链接 (对齐 danbooru 的作者卡片)
async function showAuthorDetail(authorId) {
  let a = null;
  try {
    const r = await api('/api/library/authors?q=' + encodeURIComponent(authorId) + '&limit=20');
    a = (r.items || []).find(x => String(x.author_id) === String(authorId));
  } catch (e) {}
  if (!a) { toast('未找到作者', 'err'); return; }
  const isPixiv = /^\d+$/.test(String(a.author_id));
  // 来源链接 (可多条): 站点标签 + @账号, 可点开; 顺序即优先级 (🌐 按钮用第一条)
  const urlList = (a.urls || []);
  const siteLabelOf = (u) => u.label || sourceLabel(u.site) || u.site || '链接';
  const links = urlList.map(u =>
    `<a href="${esc(u.url)}" target="_blank" rel="noopener">${esc(siteLabelOf(u))}${u.handle ? ' @' + esc(u.handle) : ''}</a>`);
  if (!urlList.length) {
    // 兼容老数据: 只有 pixiv_url / twitter 两列时也照常显示
    if (isPixiv) links.push(`<a href="https://www.pixiv.net/users/${esc(a.author_id)}" target="_blank" rel="noopener">pixiv 主页</a>`);
    if (a.pixiv_url) links.push(`<a href="${esc(a.pixiv_url.startsWith('http') ? a.pixiv_url : 'https://' + a.pixiv_url)}" target="_blank" rel="noopener">主页</a>`);
    if (a.twitter) {
      const tw = a.twitter.trim().replace(/^@/, '');
      links.push(`<a href="${/^https?:/.test(a.twitter) ? a.twitter : 'https://x.com/' + esc(tw)}" target="_blank" rel="noopener">X（推特）</a>`);
    }
  }
  // 记了 pixiv 主页链接 (users/数字) 且现在还是「本地作者」→ 提供一键绑定成真 pixiv 作者
  const pixivLink = urlList.find(u => u.site === 'pixiv' && /^\d+$/.test(String(u.handle || '')));
  const bindBtn = (!isPixiv && pixivLink)
    ? `<button class="btn accent" onclick="bindAuthorPixiv('${esc(a.author_id)}','${esc(pixivLink.handle)}')"
         title="把该作者的全部作品迁到 pixiv 作者名下（作者行合并、磁盘文件夹一起改名）">🔗 绑定为 pixiv 作者（ID ${esc(pixivLink.handle)}）</button>`
    : '';
  const aliases = (a.aliases || []).length ? `<span>${a.aliases.map(esc).join('、')}</span>` : '<span class="muted">—</span>';
  openLibModal(`作者详情 · ${esc(a.name || authorId)}`, `
    <div class="lib-edit-form">
      <label>作者名 <b>${esc(a.name || a.author_id)}</b></label>
      <label>ID <span class="mono">${esc(a.author_id)}</span></label>
      <label>曾用名 ${aliases}</label>
      <label>状态 ${authorStatusTag(a.status)}</label>
      <label>作品数 ${a.count ?? 0}</label>
      <label>来源链接 <span class="auth-links">${links.length ? links.join(' · ') : '<span class="muted">无（可在「✏️ 编辑作者」里添加，支持多条）</span>'}</span></label>
      <div class="btn-row">
        <button class="btn accent" data-name="${esc(a.name || a.author_id)}"
          onclick="closeLibModal(); libFilterByAuthor('${esc(a.author_id)}', this)"
          title="查看库内该作者的图片">📚 查看库内作品（${a.count ?? 0}）</button>
        ${isPixiv ? authorFollowHtml(a.author_id) : ''}
        ${bindBtn}
        <button class="btn ghost" onclick="closeLibModal(); openReconcile('${esc(a.author_id)}')"
          title="作者对账台">🗂️ 作者对账台</button>
        <button class="btn ghost" onclick="closeLibModal()">关闭</button>
      </div>
    </div>`, { lg: true });
}

// 🔄 定向刷新**单个作者** (轻量自检): 只联网核对这一个人的现用名与存续状态。
// 编辑完作者还要等全量自检才更新状态 —— 不合理; 这里 1 次 HTTP 就够。
window.refreshAuthor = async function (authorId, opts) {
  const silent = !!(opts && opts.silent);
  if (!/^\d+$/.test(String(authorId))) {
    if (!silent) toast('本地作者没有 pixiv 账号可核对（可记上 pixiv 主页链接后绑定）', 'err');
    return false;
  }
  try {
    const r = await api('/api/library/author-refresh', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ author_id: String(authorId) }) });
    const err = apiErr(r);
    if (err) throw new Error(err);
    if (!silent) {
      toast(`🔄 已刷新「${r.name || authorId}」：`
        + (r.author_status === 'alive' ? '活跃中' : '已注销')
        + (r.renamed ? '（已同步新名字）' : '')
        + (r.folder_renamed ? '，磁盘文件夹已改名' : ''), 'ok');
    }
    loadAuthors({ resetPage: false }); loadLibFacets();
    setLastAction('author', [authorId], '刚刷新的作者');
    return true;
  } catch (e) {
    if (!silent) toast('刷新失败: ' + e.message, 'err');
    return false;
  }
};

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

window.openReconcile = async function (authorId) {
  const aid = String(authorId || '').trim();
  if (!aid) return;
  _rcState = { authorId: aid, locals: [], pixiv: [], selLocals: [], selPixivs: [],
               pairMode: false, pairPage: 0, last: null, lastResult: null };
  openLibModal('🗂️ 作者对账台',
    '<div id="rc-body" class="hint">正在加载作者作品…（首次约几秒）</div>', { lg: true });
  await reloadReconcile();
};

window.reloadReconcile = async function () {
  const box = $('#rc-body');
  if (!box) return;
  box.innerHTML = '<div class="hint">正在加载作者作品…（HTTP 直连，不开浏览器）</div>';
  let r;
  try {
    r = await api('/api/library/author-reconcile', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ author_id: _rcState.authorId }) });
  } catch (e) {
    box.innerHTML = `<div class="err-text">加载失败：${esc(e.message)}</div>`; return;
  }
  const err = apiErr(r);
  if (err) { box.innerHTML = `<div class="err-text">${esc(err)}</div>`; return; }
  _rcState.locals = r.locals || [];
  _rcState.pixiv = r.pixiv || [];
  _rcState.last = r;
  paintReconcile();
};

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
  btns.push(`<button class="btn ghost${pair ? ' accent' : ''}" onclick="rcTogglePair()"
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
    btns.push(`<span class="hint">每对挂到目标的 <select id="rc-pair-page" onchange="rcSetPairPage(this.value)">${opts}</select></span>`);
    const ok = nL > 0 && nL === nR;
    btns.push(`<button class="btn accent" ${ok ? '' : 'disabled'} onclick="rcDoClaimPairs()"
      title="${ok ? '按选中顺序一一匹配' : '左右选中的条目数量要相同（且不为 0）'}">✅ 执行配对加入（${Math.min(nL, nR)} 对）</button>`);
  }
  if (nL || nR || pair) {
    btns.push(`<button class="btn ghost" onclick="rcClearSelection()">清除选择</button>`);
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

window.rcTogglePair = function () {
  _rcState.pairMode = !_rcState.pairMode;
  _rcState.selPixivs = [];          // 切模式时清掉右侧选择, 免得"选着选着不知道自己在哪个模式"
  paintReconcileSelection();
};
window.rcSetPairPage = function (v) { _rcState.pairPage = parseInt(v || '0', 10) || 0; };
window.rcClearSelection = function () {
  _rcState.selLocals = []; _rcState.selPixivs = [];
  paintReconcileSelection();
};

function paintReconcile() {
  const box = $('#rc-body');
  if (!box) return;
  const keep = _rcScrollSnapshot(box);   // 重画前记下两个网格滚到哪了
  const r = _rcState.last || {};
  const L = _rcState.locals, P = _rcState.pixiv;
  const author = r.author || {};
  const localCard = (x) => {
    const on = _rcState.selLocal === x.artwork_id;
    const thumb = x.local_path
      ? `/api/local-img?p=${encodeURIComponent(x.local_path)}&thumb=1` : '';
    return `<div class="rc-item${on ? ' on' : ''}" data-rc-local="${esc(x.artwork_id)}"
        onclick="rcPickLocal('${esc(x.artwork_id)}')"
        title="${esc(x.local_path || '无本地文件')}">
      ${thumb ? `<img src="${esc(imgSrc(thumb, x))}" loading="lazy" alt="">` : '<div class="rc-noimg">无图</div>'}
      <div class="rc-meta"><b>${esc(x.title || x.artwork_id)}</b>
        <span class="hint">${esc(x.artwork_id)} · 库内 ${x.pages || 0} 页${x.source ? ' · ' + esc(sourceLabel(x.source)) : ''}</span></div>
    </div>`;
  };
  const pixivCard = (w) => `
    <div class="rc-item${w.in_library ? ' inlib' : ''}${_rcIndex(_rcState.selPixivs, w.artwork_id) >= 0 ? ' on' : ''}"
      data-rc-pixiv="${esc(w.artwork_id)}"
      onclick="rcPickPixiv('${esc(w.artwork_id)}')"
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
      <button class="btn ghost" onclick="reloadReconcile()">🔄 重新加载作品</button>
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
    <div class="btn-row"><button class="btn ghost" onclick="closeLibModal()">关闭</button></div>`;
  _rcRestoreScroll(box, keep);   // 还原两个网格的滚动位置 (不再跳回顶部)
  paintReconcileSelection();     // 画选中态角标 + 底部操作条
}

// 点左边的图: 多选开关 (选中顺序 = 认领顺序)
window.rcPickLocal = function (aid) {
  const i = _rcIndex(_rcState.selLocals, aid);
  if (i >= 0) _rcState.selLocals.splice(i, 1); else _rcState.selLocals.push(String(aid));
  paintReconcileSelection();   // 只切选中态: 不重建 DOM → 滚动条不动
};

// 点右边的作品: 配对模式下=选中; 否则=把左边选中的图认领过去
window.rcPickPixiv = function (tid) {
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
        <button class="btn accent" onclick="rcDoClaim('${esc(tid)}')">✅ 加入该作品</button>
        <button class="btn ghost" onclick="closeSrcModal()">取消</button>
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
      <select id="rc-start-page" onchange="rcPaintMergePreview('${esc(tid)}')">${startOpts}</select></div>
    <div class="rc-preview" id="rc-preview"></div>
    <div class="modal-actions">
      <button class="btn accent" onclick="rcDoClaimMulti('${esc(tid)}')">🔗 合并加入</button>
      <button class="btn ghost" onclick="closeSrcModal()">取消</button>
    </div>`);
  rcPaintMergePreview(tid);
};

// 合并认领的映射预览: 随「起始页」实时重画, 并把超出的那几张标成附加页
window.rcPaintMergePreview = function (tid) {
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
};

// 认领多个 (逐张串行: 单飞更容易看清"第几张失败"), 失败不中断, 最后汇总
async function _rcClaimSeq(pairs) {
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
  return { ok, fail };
}

// 认领成功后统一收尾: 清选择 + 记录结果 + 按域刷新 + 留着结果给用户核对
async function _rcAfterClaims(res) {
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

window.rcDoClaim = async function (tid) {
  const lid = _rcState.selLocals[0];
  if (!lid) return;
  const sel = $('#rc-page');
  const raw = sel ? sel.value : '0';
  // 空值 = 「自动」→ 不传 page, 由服务端挑下一个空位 (绝不能当 0: 已入库作品的第 1 页会被撞)
  const page = raw === '' ? undefined : (parseInt(raw, 10) || 0);
  const res = await _rcClaimSeq([{ lid, tid: String(tid), page }]);
  await _rcAfterClaims(res);
};

// 合并认领: 选中的 N 张 → 目标作品的连续页
window.rcDoClaimMulti = async function (tid) {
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
};

// 顺序配对: 左右各 N 个, 按点击顺序 1:1
window.rcDoClaimPairs = async function () {
  const L = _rcState.selLocals.slice(), P = _rcState.selPixivs.slice();
  if (!L.length || L.length !== P.length) {
    toast('左右各选相同数量的条目（且不为 0）', 'err'); return;
  }
  const page = parseInt(_rcState.pairPage || 0, 10) || 0;
  const pairs = L.map((lid, i) => ({ lid, tid: P[i], page }));
  await _rcAfterClaims(await _rcClaimSeq(pairs));
};

// 把本地作者绑定到真实 pixiv 作者 ID (链接产生关联的核心动作)
window.bindAuthorPixiv = async function (authorId, pixivId) {
  if (!confirm(`把该作者的全部作品绑定到 pixiv 作者 ID ${pixivId}？\n\n`
    + `· 作品会从本地作者迁到这个 pixiv 作者名下（作者行合并，曾用名/链接跟着走）\n`
    + `· 磁盘文件夹会按新身份改名（名字_local_xxx → 名字_${pixivId}）\n`
    + `· 文件会归拢到作者文件夹（如 #其他来源#/… → 作者名_${pixivId}/ 下的来源子夹）\n`
    + `· 之后体检的「作者改名同步 / 存续状态」也会认得他\n\n`
    + `不确定是不是同一人时请先取消 —— 同名不代表同一人。`)) return;
  try {
    const r = await api('/api/library/author-bind-pixiv', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ author_id: authorId, pixiv_id: String(pixivId) }) });
    const err = apiErr(r) || (r.error || '');
    if (err) throw new Error(err);
    toast(`已绑定到 pixiv 作者「${r.name || pixivId}」（迁移 ${r.artworks || 0} 个作品`
      + (r.folder_renamed ? '，文件夹已改名' : '')
      + (r.files_gathered ? `，归拢 ${r.files_gathered} 个文件` : '') + '）✓', 'ok');
    const gf = r.gather_failed || [];
    if (gf.length) {
      toast(`有 ${gf.length} 个文件没能归拢（多半是同名文件已存在，绝不覆盖）：`
        + gf.slice(0, 2).join('；'), 'err');
    }
    closeLibModal();
    loadAuthors({ resetPage: false }); loadLibFacets(); loadLibrary();
  } catch (e) { toast('绑定失败: ' + e.message, 'err'); }
};

// 作者「来源链接」编辑行 (可多条): 站点/账号由后端保存时自动识别, 这里先把已识别的显示出来
function authorUrlRowHtml(u) {
  const url = (u && u.url) || '';
  const site = (u && u.site) || '';
  const handle = (u && u.handle) || '';
  const label = u && u.label ? u.label : (site ? (sourceLabel(site) || site) : '自动识别');
  const tag = site
    ? `${esc(label)}${handle ? ' @' + esc(handle) : ''}`
    : '保存时自动识别站点';
  return `<div class="auth-url-row">
    <input type="url" class="auth-url-input" value="${esc(url)}" spellcheck="false"
      placeholder="https://…（作者主页 / 作品列表页）">
    <span class="auth-url-tag${site ? ' ok' : ''}">${tag}</span>
    <button class="btn danger icon-btn" title="删掉这条链接"
      onclick="this.closest('.auth-url-row').remove()">✕</button>
  </div>`;
}
window.addAuthorUrlRow = function () {
  const box = $('#author-edit-urls');
  if (box) box.insertAdjacentHTML('beforeend', authorUrlRowHtml(null));
};

async function editAuthor(authorId) {
  let a = null;
  const r = await api('/api/library/authors?q=' + encodeURIComponent(authorId) + '&limit=20');
  a = (r.items || []).find(x => String(x.author_id) === String(authorId));
  if (!a) { toast('未找到作者', 'err'); return; }
  const aliasesVal = esc((a.aliases || []).join('\n'));
  const urlRows = (a.urls || []).map(authorUrlRowHtml).join('');
  openLibModal(`编辑作者 · ${esc(a.name || authorId)}`, `
    <div class="lib-edit-form">
      <label>作者名<input id="author-edit-name" type="text" value="${esc(a.name || '')}"></label>
      <label>状态
        <select id="author-edit-status">
          <option value="">（保持不变）</option>
          <option value="alive"${a.status === 'alive' ? ' selected' : ''}>活跃中</option>
          <option value="gone"${a.status === 'gone' ? ' selected' : ''}>已注销</option>
          <option value="unknown"${a.status && a.status !== 'alive' && a.status !== 'gone' ? ' selected' : ''}>未知（未核对过）</option>
        </select>
        <div class="muted" style="font-size:12px;margin-top:2px">状态 = pixiv 账号存续判定。作品来源可能是其他站点（bilibili/X/GGAC…），但只要作者有 pixiv 账号，就按 pixiv 账号是否注销判定。</div>
      </label>
      <label>曾用名（每行一个，留空则清空）<textarea id="author-edit-aliases" rows="5" placeholder="一个曾用名占一行">${aliasesVal}</textarea></label>
      <div class="modal-field">
        <label>来源链接（可多条：pixiv / X / bilibili / GGAC / danbooru… 的主页）</label>
        <div id="author-edit-urls">${urlRows}</div>
        <div class="btn-row" style="margin-top:6px">
          <button class="btn ghost" onclick="addAuthorUrlRow()">＋ 添加一条链接</button>
        </div>
        <div class="muted" style="font-size:12px;margin-top:4px">
          链接是<strong>有用的</strong>，不只是记录：保存时会自动识别站点与账号 ——
          ① 记上 <code>https://x.com/xxx</code>，该作者名下「来源=X 但没记账号」的作品会自动补上 <code>@xxx</code>（归档子夹/显示随之正确）；
          ② 记上 pixiv 主页 <code>pixiv.net/users/12345</code>，本地作者可一键<strong>绑定成真正的 pixiv 作者</strong>（作品迁移、文件夹改名、参与改名与存续同步）；
          ③ 作者管理里可直接按链接/账号搜索；🌐 按钮打开排在第一位的链接。
        </div>
      </div>
      <div class="btn-row">
        <button class="btn accent" onclick="saveAuthorEdit('${esc(authorId)}')">💾 保存</button>
        <button class="btn ghost" onclick="refreshAuthor('${esc(authorId)}')"
          title="只刷新这一个作者：联网核对现用名与存续状态（1 次请求，不用跑全量自检）">🔄 联网刷新状态</button>
        <button class="btn ghost" onclick="closeLibModal()">取消</button>
      </div>
    </div>`, { lg: true });
}

async function saveAuthorEdit(authorId) {
  const name = $('#author-edit-name').value.trim();
  const status = $('#author-edit-status').value || null;
  const aliasesText = $('#author-edit-aliases').value.trim();
  const aliases = aliasesText.split('\n').map(s => s.trim()).filter(Boolean);
  const urlInputs = $$('#author-edit-urls .auth-url-input');
  const urls = urlInputs.map(i => i.value.trim()).filter(Boolean);
  const hadUrls = urlInputs.length > 0;   // 原本就有链接行 = 这次可能是在清空/修改
  if (!name && !status && !aliasesText && !hadUrls && !urls.length) {
    toast('没有任何修改', 'err'); return;
  }
  try {
    const r = await api('/api/library/author-edit', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ author_id: authorId, name: name || null, status,
                             aliases, urls }),
    });
    const err = apiErr(r);
    if (err) throw new Error(err);
    const filled = r.source_author_filled || 0;
    toast(`已保存 ✓（来源链接 ${(r.urls || []).length} 条`
      + (filled ? `，已按链接回填 ${filled} 个作品的账号` : '') + '）', 'ok');
    closeLibModal(); loadAuthors({ resetPage: false }); loadLibFacets(); loadLibrary();
    // 保存后**自动定向刷新这一个作者**（1 次 HTTP，静默）: 不用再等全量自检更新状态
    if (/^\d+$/.test(String(authorId))) refreshAuthor(authorId, { silent: true });
    else setLastAction('author', [authorId], '刚编辑的作者');
  } catch (e) { toast('保存失败: ' + e.message, 'err'); }
}

async function api(url, opts = {}) {
  const resp = await fetch(url, opts);
  let data = null;
  try { data = await resp.json(); } catch (e) { /* 非 JSON */ }
  if (!resp.ok && !data) throw new Error('HTTP ' + resp.status);
  return data;
}

function apiErr(r) {
  // 带 body 的写接口在非 2xx 时 api() 不抛异常(只解析 JSON), 必须显式判断,
  // 否则会把「数据库被占用/校验失败」当成保存成功提示给用户 (2026-09-16 实测)。
  if (!r || r.status === 'error' || r.locked) {
    return (r && (r.error || r.message || r.msg)) || '操作失败（服务端未返回原因）';
  }
  return '';
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

// 安全模式下的 R18 占位图: 纯文字 SVG, 不含任何图片内容。
// 关键点: 安全模式开启时 R18 **连原图/缩略图都不去请求**(而不是下载后再靠 CSS 模糊) ——
// 浏览器里从不出现 R18 像素, 截图/录屏/他人瞥屏都不可能泄露。
// 只有用户在 Lightbox 里主动点「🔒 显示」才临时加载该张原图 (见 urlsOf / revealBtn)。
const R18_MASK_SVG = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="640">'
  + '<rect width="100%" height="100%" fill="#2a2d34"/>'
  + '<circle cx="240" cy="250" r="86" fill="none" stroke="#d9a441" stroke-width="6"/>'
  + '<text x="240" y="272" font-family="sans-serif" font-size="62" fill="#d9a441"'
  + ' text-anchor="middle">R18</text>'
  + '<text x="240" y="396" font-family="sans-serif" font-size="30" fill="#9fa6b2"'
  + ' text-anchor="middle">安全模式已打码</text>'
  + '<text x="240" y="444" font-family="sans-serif" font-size="24" fill="#7d848f"'
  + ' text-anchor="middle">双击大图后可点「显示」</text></svg>');

function imgSrc(u, w) {
  // 安全模式 + R18 → 返回占位图, 绝不把真实图片地址交给浏览器
  if (safemode && w && w.is_r18) return R18_MASK_SVG;
  if (!u) return '';
  // 本地已由后端生成好的代理地址(/api/local-img) 原样返回; 远端(http) 走 /api/img 防盗链代理
  if (String(u).indexOf('/api/') === 0) return u;
  return '/api/img?url=' + encodeURIComponent(u);
}

// 反搜页等「不知道 R18 与否」的位置: 安全模式下**一律**不加载真实图片, 只给占位图。
// 判断原则是「不确定就当 R18」(fail-safe) —— 宁可多遮, 也不能因为缺个标记就漏出内容。
function safeThumb(u, w) {
  // 反搜页等「不知道 R18 与否」的位置: 安全模式下**一律**不加载真实图片, 只给占位图。
  // 刚开启安全模式、新分级还没回来时也占位, 不沿用关闭态缓存的 is_r18=0。
  if (safemode && (safemodePending || !(w && w.is_r18 === 0))) return R18_MASK_SVG;
  return imgSrc(u, w);
}

// ===== 网络查询缩略图: 首屏优先 + 滚动补图 =====
// 查询结果一次可能 24/60 张, 旧实现一渲染就把全部 src 设成上游代理地址, 首屏
// 带宽被整批图片抢占。这里只给当前 main 滚动容器可见范围 + 下方一行附近的图
// 设真实地址, 其余留 data-net-src, 滚动到附近再由 IntersectionObserver 启动。
const NET_THUMB_PLACEHOLDER = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8">'
  + '<rect width="100%" height="100%" fill="#eef1f5"/></svg>');
const NET_THUMB_MARGIN = 150;
let _netThumbObserver = null;
// 网络查询结果版本号: 换批/切 scope/离开搜索页/安全模式重画都会 +1。
// 旧 img 的迟到 load/error 回调必须对不上版本号而失效, 不能给旧节点重试真实图。
let _netThumbEpoch = 0;

function netThumbSrc(w) {
  const u = (w && (w.image_urls || [])[0]) || '';
  // 安全模式: R18 或分级未知一律用现有占位, 不把真实地址交给浏览器。
  if (safemode && w && w.is_r18 !== false && w.is_r18 !== 0) return R18_MASK_SVG;
  return imgSrc(u, w);
}

function netThumbReset() {
  _netThumbEpoch += 1;
  if (_netThumbObserver) {
    try { _netThumbObserver.disconnect(); } catch (e) { /* 忽略 */ }
    _netThumbObserver = null;
  }
}

function netThumbNodeCurrent(img) {
  if (!img || !img.isConnected) return false;
  if (img.dataset.netEpoch !== String(_netThumbEpoch)) return false;
  const box = document.querySelector('#search-result');
  return !!(box && box.contains(img));
}

function netThumbLoad(img, high = false) {
  if (!netThumbNodeCurrent(img) || img.dataset.netLoaded === '1') return;
  const u = img.dataset.netSrc;
  if (!u) return;
  // 当前安全模式不允许显示的卡片: 即使旧回调晚到也不设置真实地址。
  if (safemode && img.dataset.netR18 === '1' && u.indexOf('data:') !== 0) {
    img.dataset.netLoaded = '1';
    img.src = R18_MASK_SVG;
    return;
  }
  img.dataset.netLoaded = '1';
  img.decoding = 'async';
  if (high) img.setAttribute('fetchpriority', 'high');
  img.src = u;
}

window.netThumbError = function (img) {
  // 离开查询页/换批/安全模式重画后的旧节点: 迟到 error 不得触发任何重试。
  if (!netThumbNodeCurrent(img)) return;
  const curSrc = (img.getAttribute && img.getAttribute('src')) || '';
  // 当前仍是占位/打码 data URI: 这是旧请求的迟到 error, 不能据此换真实地址重试。
  if (curSrc.indexOf('data:') === 0) return;
  if (safemode && img.dataset.netR18 === '1') {
    img.src = R18_MASK_SVG;
    img.title = '';
    return;
  }
  const u = (img.dataset && img.dataset.netSrc) || '';
  if (img.dataset.netRetried !== '1' && u && u.indexOf('data:') !== 0) {
    img.dataset.netRetried = '1';
    // 同 URL 首次失败后换一个带重试参数的代理地址; 上游 URL 本身不变。
    img.src = u + (u.indexOf('?') >= 0 ? '&' : '?') + 'vixiq_retry=1';
    return;
  }
  img.src = NET_THUMB_PLACEHOLDER;
  img.title = '缩略图加载失败，可稍后重试';
};

function netThumbEagerCount() {
  // 首屏直接带 src 的卡片数: 桌面 2 行 (可见 + 下方一行), 窄窗按 2 列算。
  const main = document.querySelector('main');
  if (!main) return 10;
  const cols = main.clientWidth <= 480
    ? 2
    : Math.max(2, Math.floor((main.clientWidth - 28) / 214));
  return cols * 2;
}

function netThumbAttach(box) {
  netThumbReset();
  if (!box || !isTabActive('search')) return;
  const imgs = Array.from(box.querySelectorAll('img[data-net-src]'));
  if (!imgs.length) return;
  // 当前结果统一盖上本轮版本号。缓存 HTML 的旧批次图片先取消旧请求、回到占位,
  // 再按当前布局重新排队 —— 旧请求的迟到回调不会拿到真实地址重试。
  const epoch = String(_netThumbEpoch);
  imgs.forEach((img) => {
    if (img.dataset.netEpoch === epoch) return;
    const src = (img.getAttribute && img.getAttribute('src')) || '';
    if (img.dataset.netLoaded === '1' || src.indexOf('data:') !== 0) {
      img.src = NET_THUMB_PLACEHOLDER;
      img.dataset.netLoaded = '';
      img.dataset.netRetried = '';
    }
    img.dataset.netEpoch = epoch;
  });
  const main = document.querySelector('main');
  if (!main || typeof IntersectionObserver !== 'function') {
    imgs.forEach(img => netThumbLoad(img));
    return;
  }
  const mr = main.getBoundingClientRect();
  // 预取距离按真实行距算: 至少一行, 窄窗再留一点余量; 不再用固定 150px 猜。
  let margin = main.clientWidth <= 480 ? 120 : NET_THUMB_MARGIN;
  const tops = Array.from(new Set(imgs.map(
    img => Math.round(img.getBoundingClientRect().top)))).sort((a, b) => a - b);
  if (tops.length > 1) {
    const stride = tops[1] - tops[0];
    if (stride > 0 && stride < 2000) margin = Math.max(margin, stride + 20);
  }
  const pending = [];
  let highLeft = 3;
  imgs.forEach((img) => {
    const r = img.getBoundingClientRect();
    // 首屏可见 + 下方一行附近: 立即请求; 前 3 张给高优先级。
    if (r.bottom >= mr.top && r.top <= mr.bottom + margin) {
      netThumbLoad(img, highLeft-- > 0);
    } else {
      pending.push(img);
    }
  });
  if (!pending.length) return;
  _netThumbObserver = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      netThumbLoad(entry.target);
      try { _netThumbObserver.unobserve(entry.target); } catch (e) { /* 忽略 */ }
    });
  }, { root: main, rootMargin: `0px 0px ${margin}px 0px`, threshold: 0.01 });
  pending.forEach(img => _netThumbObserver.observe(img));
}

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

function fmtSize(bytes) {
  if (!bytes) return '0 B';
  const g = 1024, u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (bytes >= g && i < u.length - 1) { bytes /= g; i++; }
  return bytes.toFixed(bytes >= 100 || i === 0 ? 0 : 1) + ' ' + u[i];
}

function statusTag(s) {
  const map = { pending: '待下载', running: '进行中', done: '✓ 完成', failed: '✖ 失败', ok: '✓ 完成' };
  return `<span class="tag-state ${esc(s || 'pending')}">${esc(map[s] || s || '')}</span>`;
}

// ============ SSE 实时事件 ============
function connectEvents() {
  const es = new EventSource('/api/events');
  es.onmessage = (ev) => {
    let data;
    try { data = JSON.parse(ev.data); } catch (e) { return; }
    handleEvent(data);
  };
  es.onerror = () => { /* EventSource 自动重连 */ };
}

function handleEvent(ev) {
  switch (ev.type) {
    case 'log':
      appendLog(ev.level || 'info', ev.msg || '');
      break;
    case 'cart_progress':
      // 总进度条只认「任务条数」口径 (后端 run_cart 发)。页级的 'progress' 事件
      // (爬虫每下一页发一次, total 是作品的页数) 不再驱动它 —— 否则批量下载时
      // 第一个作品下完就把条子冲到 100% 再跳回来, 看着像摆设。
      // 页级进度仍走 item_progress 喂行内「进度」那一格。
      updateOverallProgress(ev.cur, ev.total, ev.status);
      break;
    case 'item_progress':
      updateItemProgress(ev.item_id, ev.cur, ev.total, ev.status);
      break;
    case 'dirty':
      // 🔔 事件驱动刷新: 后端登记"哪些数据域变了" → 只刷新对应视图 (见 SCOPE_REFRESH)
      if (typeof onDirty === 'function') onDirty(ev);
      break;
    case 'app_quit':
      // 其他标签页收到退出广播: 各自弹遮罩 + 尝试关闭, 一次退出全部关闭
      showExitMask();
      break;
    case 'app_focus':
      // 桌面双击 exe 时单实例进程发来「激活窗口」: 把本标签页/窗口带到前台
      // (window.focus 尽量唤起窗口; 标题短暂闪烁提示已激活)
      if (document.hasFocus && !document.hasFocus()) window.focus();
      activateTabByFocus();
      break;
    default:
      // 自定义事件: 忽略未知类型, 兼容扩展
      break;
  }
}

// 收到「激活窗口」(桌面双击 exe) 时的响应: 尽力唤起本标签页, 标题闪烁 3 下提示已激活
// 用全局 timer 句柄: 连续双击多次 exe 时先清掉上一个闪烁, 不会两个定时器抢改标题
function activateTabByFocus() {
  try {
    if (document.hidden) {
      const base = document.title;
      if (window.__focusBlinkTimer) { clearInterval(window.__focusBlinkTimer); window.__focusBlinkTimer = null; }
      let n = 0;
      window.__focusBlinkTimer = setInterval(() => {
        document.title = (n % 2 === 0) ? '✦ 已激活 — ' + base : base;
        if (++n >= 6) { clearInterval(window.__focusBlinkTimer); window.__focusBlinkTimer = null; document.title = base; }
      }, 350);
    }
  } catch (e) { /* 忽略 */ }
}

// ============ 日志条 ============
function appendLog(level, msg) {
  const panel = $('#log-panel');
  const empty = panel.querySelector('.log-empty');
  if (empty) empty.remove();
  const line = document.createElement('div');
  line.className = level === 'error' ? 'error' : level === 'warn' ? 'warn' : '';
  line.textContent = msg;
  panel.appendChild(line);
  while (panel.childNodes.length > 500) panel.removeChild(panel.firstChild);
  panel.scrollTop = panel.scrollHeight;
}

// ============ 搜索 (作品 / 作者 双子页) ============
let searchSeq = 0;
let searchScope = 'artwork';           // 当前激活子页: 'artwork' | 'author'
const searchCache = {};                // { scope: { q, html } } 切页恢复, 避免重复查询
// 🚫 隐藏 AI 作品 (「查询结果里排除 AI 作品卡片」, 默认开):
// 判定一律用 pixiv 官方 aiType (ai_type===2); 0(没标记) 按非 AI 处理 —— 绝不误藏。
let searchHideAi = true;
try { searchHideAi = localStorage.getItem('vixiq.searchHideAi') !== '0'; } catch (e) {}

// 把作品列表按「隐藏 AI」拆成 [保留的, 被藏起来的个数]
function splitAiWorks(works) {
  const list = works || [];
  if (!searchHideAi) return [list, 0];
  const keep = list.filter(w => Number((w || {}).ai_type || 0) !== 2);
  return [keep, list.length - keep.length];
}
// 藏了东西必须说出来 —— 静默少几张卡用户会以为查询坏了
function aiHiddenHint(n) {
  return n > 0 ? `<div class="hint ai-hidden-hint">🤖 已隐藏 ${n} 个 AI 作品（点右上「🚫 隐藏 AI 作品」可显示）</div>` : '';
}

// ===== 没输入内容时的推荐 (排行榜 / 为你推荐 可切换) =====
// 两个来源的差别: 🏆 排行榜 = pixiv 日榜(内容确定, 但接口不给 AI 标记);
//                ✨ 为你推荐 = 按你的浏览/收藏算(自带 AI 标记)。
let feedKind = 'ranking';
try { const k = localStorage.getItem('vixiq.feedKind'); if (k === 'ranking' || k === 'discovery') feedKind = k; } catch (e) {}
const feedCache = {};      // { kind: res } —— 切来源/拨 AI 开关时就地重渲染, 不重新联网
// 排行榜接口不给 AI 标记 → 只有**带 hide_ai=1 取过一次**才算"这批的 AI 标记已补齐"。
// 不记这个 flag 的话, 拨开「隐藏 AI」时会拿一份全是"未知"的缓存去过滤 → 一张都藏不掉。
const feedAiDone = {};

function paintFeedKind() {
  $$('.feed-kind').forEach(b => b.classList.toggle('active', b.dataset.kind === feedKind));
}
function hideFeed() { const el = $('#search-feed'); if (el) el.hidden = true; }
function showFeedBox() { const el = $('#search-feed'); if (el) el.hidden = false; }

// 空输入 = 回到推荐 (以前只弹「请输入搜索内容」, 用户没有回到推荐的路)
async function backToFeed() {
  netThumbReset();
  showFeedBox();
  const sbox = $('#search-result');
  if (sbox) sbox.innerHTML = fullHintHtml();
  delete searchCache[searchScope];
  await loadFeed();
}

// 这批缓存里的 AI 标记够不够用来过滤? (discovery 自带; ranking 要专门取一次)
function feedNeedsAi(kind) {
  return searchHideAi && kind === 'ranking' && !feedAiDone[kind];
}

async function loadFeed(force = false) {
  const box = $('#search-feed-body');
  if (!box) return;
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
      + '&hide_ai=' + (searchHideAi ? '1' : '0'));
    if (kind !== feedKind) return;              // 用户已经切到另一个来源了
    feedCache[kind] = res;
    if (searchHideAi) feedAiDone[kind] = true;
    renderFeed(res);
  } catch (e) {
    box.innerHTML = `<div class="hint err-line">✖ ${esc(e.message || '取推荐失败')}</div>`;
  }
}

function renderFeed(res) {
  const box = $('#search-feed-body');
  if (!box || !res) return;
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
    + renderWorksGrid(works) + aiHiddenHint(hidden);
}

window.setFeedKind = async function (kind) {
  if (kind === feedKind) return;
  feedKind = kind;
  try { localStorage.setItem('vixiq.feedKind', kind); } catch (e) {}
  paintFeedKind();
  await loadFeed();
};

function setSearchScope(scope) {
  // tab 只负责「选类型」, 不触发查询 —— 查询由顶栏回车/搜索按钮发起
  // 注意认一下 scope: 推荐区的 .feed-kind 按钮也复用了 .sstab 样式, 但它们没有
  // data-scope —— 不拦的话会把 searchScope 设成 undefined, 整个搜索就废了
  // (2026-09-20 加推荐区时踩到过)。
  if (!scope || scope === searchScope) return;   // 已激活/无效, 忽略
  authorDetailBack = null;   // 手动切子页 → 不再是「从关键词结果进作者详情」, 返回条撤掉
  const box = $('#search-result');
  netThumbReset();           // 切 scope: 旧观察器立即断开
  // 切走前把当前页内容记到旧 scope 缓存; 原始响应一起保留, 返回时按当前安全模式重渲染
  const prev = searchCache[searchScope] || {};
  searchCache[searchScope] = {
    q: prev.q || $('#search-input').value.trim(),
    res: prev.res,
    html: box.innerHTML,
  };
  searchScope = scope;
  $$('.sstab[data-scope]').forEach(b => b.classList.toggle('active', b.dataset.scope === scope));
  // 恢复该 scope 之前的缓存; 有原始响应就重渲染(安全模式/懒加载按当前状态),
  // 只有旧 HTML 时直接显示并重新挂滚动补图。
  const cached = searchCache[scope];
  if (cached && cached.res) {
    renderSearch(box, cached.res);
    cached.html = box.innerHTML;
    // 缓存里的按钮态可能过时 (如下载已完成): 强制重查一次刷新文案/状态
    box.querySelectorAll('button[data-cart-aid],button[data-cart-author]')
      .forEach(b => { delete b.dataset.dec; });
    decorateCartButtons(box);
  } else if (cached && cached.html && cached.html !== fullHintHtml()) {
    box.innerHTML = cached.html;
    netThumbAttach(box);
    box.querySelectorAll('button[data-cart-aid],button[data-cart-author]')
      .forEach(b => { delete b.dataset.dec; });
    decorateCartButtons(box);
  } else {
    box.innerHTML = '<div class="hint">当前选择「' + (scope === 'author' ? '搜索作者' : '搜索作品') +
      '」。在顶栏输入内容后点 🔎 搜索或按回车发起查询。</div>';
  }
}
function fullHintHtml() {
  return '<div class="hint">输入作品ID / 作者URL / 关键字后回车，或切换「搜索作品」/「搜索作者」。</div>';
}

async function doSearch(text, opts = {}) {
  const q = (text || '').trim();
  if (!q) {
    // 空输入 → 回到推荐。翻批(带 offset)时不该走这条, 那是异常调用
    if (opts.offset) { toast('请输入搜索内容', 'err'); return; }
    await backToFeed();
    return;
  }
  hideFeed();                       // 开始真搜索 → 收起推荐区
  netThumbReset();                  // 换批/新查询: 断掉上一批的滚动补图观察
  const mySeq = ++searchSeq;
  const scope = searchScope;
  const box = $('#search-result');
  // offset: 作者结果里作品列表的「换一批」起点 (0 = 最新一批)
  const off = Math.max(0, parseInt(opts.offset || 0, 10) || 0);
  if (!opts.keep) box.innerHTML = '<div class="hint">⏳ 正在查询…</div>';
  try {
    // scope: artwork/author 分开搜, 不做自动猜测/二次 fallback → 省一次查询
    const res = await api('/api/search?q=' + encodeURIComponent(q) + '&scope=' + scope
      + (off ? '&offset=' + off : ''));
    if (mySeq !== searchSeq || scope !== searchScope) return; // 过期/已切页结果丢弃
    renderSearch(box, res);
    // 连**原始响应**一起缓存: 打码态切换时要能就地重渲染(不能只留 HTML 串 —— 那里面
    // 的 <img src> 已经把打码与否写死了, 重放它等于什么都没变)。
    searchCache[scope] = { q, res, html: box.innerHTML };
    // 换一批后回到结果顶部, 否则用户还停在上一批的底部
    if (off) box.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (e) {
    if (mySeq !== searchSeq || scope !== searchScope) return;
    const msg = (e.message || '查询失败');
    box.innerHTML = `<div class="hint err-line">✖ ${esc(msg)}</div>`;
  }
}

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
      <button class="btn ghost" ${hasPrev ? '' : 'disabled'} onclick="authorWorksPage(-1)">‹ 上一批</button>
      <button class="btn ghost" ${hasNext ? '' : 'disabled'} onclick="authorWorksPage(1)">下一批 ›</button>
    </span>
  </div>`;
}

// 换一批: 用**作者 ID** 重查(后端按 offset 切片), 关键字的原始输入不再需要
window.authorWorksPage = async function (dir) {
  const cached = searchCache[searchScope] || {};
  const res = cached.res || {};
  const aid = ((res.author || {}).author_id) || '';
  if (!aid) return;
  const off = Math.max(0, (parseInt(res.works_offset || 0, 10) || 0)
    + (dir > 0 ? AUTHOR_WORKS_PAGE : -AUTHOR_WORKS_PAGE));
  await doSearch(String(aid), { offset: off, keep: true });
};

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
      <button class="btn ghost" ${hasPrev ? '' : 'disabled'} onclick="keywordWorksPage(-1)">‹ 上一批</button>
      <button class="btn ghost" ${hasNext ? '' : 'disabled'} onclick="keywordWorksPage(1)">换一批 ›</button>
    </span>
  </div>`;
}

// 关键字翻批: 用**当初搜的那个词**重查 (offset 变化), 不是拿作品 ID/作者 ID
window.keywordWorksPage = async function (dir) {
  const cached = searchCache[searchScope] || {};
  const q = cached.q || $('#search-input').value.trim();
  if (!q) return;
  const off = Math.max(0, (parseInt((cached.res || {}).works_offset || 0, 10) || 0)
    + dir * KEYWORD_WORKS_PAGE);
  await doSearch(q, { offset: off, keep: true });
};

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
    if (res.artwork && searchHideAi && Number(res.artwork.ai_type || 0) === 2) {
      // 按作品ID 直查到的就是 AI 作品: 整张大卡收起, 只留一句说明(别让页面空得像查不到)
      html += aiHiddenHint(1);
    } else if (res.artwork) {
      const a = res.artwork;
      html += `<div class="panel"><div class="artwork-big">` +
        `<div class="artwork-thumb-wrap">` +
        `<img class="thumb${r18BlurCls(a)}" src="${netThumbSrc(a)}" alt="" decoding="async" fetchpriority="high" onerror="this.style.visibility='hidden'">` +
        `${r18FlagHtml(a)}</div>` +
        `<div style="flex:1;min-width:240px"><h2>${esc(a.title)}</h2>` +
        `<div class="w-meta" style="margin:6px 0">ID: ${esc(a.artwork_id)} · 作者: ${esc(a.author_name || a.author_id)} · ${esc(a.page_count || 1)} 页${a.is_r18 ? ' · R18' : ''}</div>` +
        `<div class="w-tags" style="margin:6px 0">${(a.tags || []).slice(0, 10).map(t => `<span class="tag">${esc(t)}</span>`).join('')}</div>` +
        `<div class="btn-row">` +
        cartActionHtml(a) +
        `<button class="btn ghost" onclick="jumpAuthor('${esc(a.author_id)}')">👤 作者主页</button>` +
        `<a class="btn ghost" target="_blank" rel="noopener" href="${esc(a.pixiv_url)}">🔗 打开原图</a>` +
        `</div></div></div></div>`;
    }
  } else if (type === 'author') {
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

// withDetail=true: 再挂一个「📄 查看详情」——
//   关键词查作者时一屏十几位画师, 以前只有「关注 / 加入清单」, 想看"这人画了什么"只能点卡片
//   去 pixiv 外部页; 而直接输入作者 ID 却能进站内作者页(作者卡+作品列表+翻批)。
//   现在关键词结果里每一位也能一键进同一个页面, 并留「‹ 返回关键词结果」。
function renderAuthorCard(a, withButton = false, withDetail = false) {
  const avatar = a.avatar_url ? `<img class="avatar" src="${imgSrc(a.avatar_url)}" alt="" onerror="this.style.visibility='hidden'">`
                              : '<div class="avatar" style="display:flex;align-items:center;justify-content:center;background:#e3f0fd;color:var(--accent);font-weight:700">' + esc((a.name || '?')[0]) + '</div>';
  return `<div class="author-card" style="cursor:pointer" title="点击打开 pixiv 作者主页" onclick="window.open('https://www.pixiv.net/users/${esc(a.author_id)}','_blank')">
    ${avatar}
    <div style="flex:1">
      <div class="a-name">${esc(a.name)} <span style="color:var(--muted);font-weight:400;font-size:12px">#${esc(a.author_id)}</span></div>
      <div class="a-meta">粉丝 ${esc(a.followers ?? '-')} · 关注 ${esc(a.following ?? '-')}${a.twitter ? ' · ' + esc(a.twitter) : ''}</div>
      ${a.bio ? `<div class="a-bio">${esc(a.bio)}</div>` : ''}
    </div>
    ${withButton ? `<div class="a-actions">
      ${withDetail ? `<button class="btn ghost" onclick="event.stopPropagation();openAuthorDetail('${esc(a.author_id)}')" title="在站内看这位画师的作品列表（和直接输入作者 ID 一样）">📄 查看详情</button>` : ''}
      <button class="btn ghost" data-follow-aid="${esc(a.author_id)}" onclick="event.stopPropagation();toggleFollowAuthor('${esc(a.author_id)}', this)" title="关注这位画师（pixiv 账号；已关注时点一下可取消）">♡ 关注</button>
      <button class="btn accent" data-cart-author="${esc(a.author_id)}" onclick="event.stopPropagation();addAuthorToCart(${JSON.stringify(a).replace(/"/g, '&quot;')})">➕ 全部作品加入清单</button>
    </div>` : ''}
  </div>`;
}

// ===== 关键词/作品结果 → 某位作者的「详情」 =====
// 详情页 = 与「直接输入作者 ID」完全同一条路 (scope=author + 作者 ID 查询 → type 'author'),
// 所以作品列表/翻批/关注/加清单全都现成。这里只多记一个「返回点」。
// 只记第一次: 在作者页里再点别的作者不该把返回点覆盖成作者页(否则回不去上一个结果页)。
// kind: 'artwork' = 从「按作品 ID 直查」的作者卡进来; 'keyword' = 从关键词结果的作者卡进来。
let authorDetailBack = null;   // { q, off, scope, kind } | null

window.openAuthorDetail = function (authorId) {
  const aid = String(authorId || '').trim();
  if (!aid) return;
  if (!authorDetailBack) {
    const cached = searchCache[searchScope] || {};
    const prevRes = cached.res || {};
    authorDetailBack = {
      q: cached.q || $('#search-input').value.trim(),
      off: Math.max(0, parseInt(prevRes.works_offset || 0, 10) || 0),
      scope: searchScope,
      // 上一次结果是「按作品 ID 直查」的话带 artwork 字段; 关键词查询是 works + 相关作者
      kind: prevRes.artwork ? 'artwork' : 'keyword',
    };
  }
  $('#search-input').value = aid;
  switchTab('search');
  searchScope = 'author';
  $$('.sstab[data-scope]').forEach(b => b.classList.toggle('active', b.dataset.scope === 'author'));
  doSearch(aid);
};

window.backToKeywordResults = async function () {
  const back = authorDetailBack;
  authorDetailBack = null;
  if (!back || !back.q) return;
  searchScope = back.scope || 'author';
  $$('.sstab[data-scope]').forEach(b => b.classList.toggle('active', b.dataset.scope === searchScope));
  $('#search-input').value = back.q;
  await doSearch(back.q, { offset: back.off });
};

// 详情页顶部的返回条 (只在「从关键词/作品结果点进来」时才出现)
function authorBackBarHtml() {
  if (!authorDetailBack) return '';
  const b = authorDetailBack;
  const isWork = b.kind === 'artwork';
  return `<div class="back-bar">
    <button class="btn ghost" onclick="backToKeywordResults()">${isWork ? '‹ 返回作品结果' : '‹ 返回关键词结果'}</button>
    <span class="hint">${isWork ? `作品 #${esc(b.q)} 的作者` : `关键词「${esc(b.q)}」的作者列表`}</span>
  </div>`;
}

// ===== 关注画师 (「增加关注该作者的按钮」) =====
// 状态不预取也行: 点一下先查当前关注状态, 已关注→二次确认后取关, 未关注→直接关注。
// 这样绝不会出现"以为在关注, 结果反而取关"。
function paintFollowBtn(btn, followed) {
  if (!btn) return;
  const icon = followed ? '♥' : '♡';
  const iconOnly = btn.dataset.followIcon === '1';
  btn.textContent = iconOnly ? icon : (icon + (followed ? ' 已关注' : ' 关注'));
  btn.classList.toggle('accent', !followed);
  btn.title = followed ? '已关注（点击可取消关注）' : '关注这位画师（pixiv 账号）';
}

window.toggleFollowAuthor = async function (authorId, btn) {
  const aid = String(authorId || '').trim();
  if (!aid) return;
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  try {
    const account = await authorsFollowAccount();
    const cached = AUTHORS_FOLLOW.get(aid) || {};
    let state = (cached.state === 'followed' || cached.state === 'not_followed')
      ? cached.state : '';
    if (!state) {
      const st = await api('/api/pixiv/follow-status?author_id='
        + encodeURIComponent(aid)
        + '&account=' + encodeURIComponent(account));
      if (st && st.account_changed) throw new Error('账号已切换，请重试');
      if (st && st.ok === false) throw new Error(st.error || '无法确认关注状态');
      state = (st && st.followed) ? 'followed' : 'not_followed';
      if (AUTHORS_FOLLOW_ACCOUNT !== account) throw new Error('账号已切换，请重试');
      AUTHORS_FOLLOW.set(aid, {
        state, checked_at: new Date().toISOString(), pending: false,
      });
    }
    const wantFollow = state !== 'followed';
    if (!wantFollow && !confirm(`取消关注这位画师？\n\npixiv 用户 ${aid}\n（取消后其新作品不再出现在关注动态里）`)) return;
    if (AUTHORS_FOLLOW_ACCOUNT !== account) throw new Error('账号已切换，未执行');
    const r = await api('/api/pixiv/follow', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ author_id: aid, follow: wantFollow, account }),
    });
    if (r && r.account_changed) {
      toast('关注已完成；账号已切换，后续项未执行', 'info');
      return;
    }
    if (r && r.ok === false) throw new Error(r.error || '操作失败');
    if (AUTHORS_FOLLOW_ACCOUNT !== account) {
      toast('关注已完成；账号已切换，界面按新账号重新核对', 'info');
      return;
    }
    const now = !!(r && r.followed);
    AUTHORS_FOLLOW.set(aid, {
      state: now ? 'followed' : 'not_followed',
      checked_at: new Date().toISOString(), pending: false,
    });
    document.querySelectorAll(`[data-follow-aid="${aid}"]`).forEach(b => {
      if (b.classList.contains('au-follow')) {
        paintAuthorFollowBtn(b, AUTHORS_FOLLOW.get(aid));
      } else {
        paintFollowBtn(b, now);
      }
    });
    toast(now ? `✅ 已关注 pixiv 用户 ${aid}` : `↩ 已取消关注 ${aid}`, 'ok');
  } catch (e) {
    const cur = AUTHORS_FOLLOW.get(aid) || {};
    AUTHORS_FOLLOW.set(aid, {
      state: (cur.state === 'followed' || cur.state === 'not_followed')
        ? cur.state : 'unknown',
      checked_at: cur.checked_at || '',
      pending: true,
    });
    document.querySelectorAll(`[data-follow-aid="${aid}"]`).forEach(b => {
      if (b.classList.contains('au-follow')) {
        paintAuthorFollowBtn(b, AUTHORS_FOLLOW.get(aid));
      }
    });
    toast('关注操作失败（已保留最后确认状态，待核对）: ' + (e.message || e), 'err');
  } finally { if (btn) btn.disabled = false; }
};

// 预取关注状态 (只对"确定到某一位作者"的结果用, 见 renderSearch 末尾)
async function hydrateFollowButtons(root, enabled) {
  if (!enabled || !root) return;
  const btns = Array.from(root.querySelectorAll('[data-follow-aid]'));
  for (const b of btns) {
    if (b.dataset.followInit) continue;
    b.dataset.followInit = '1';
    try {
      const st = await api('/api/pixiv/follow-status?author_id='
        + encodeURIComponent(b.dataset.followAid));
      if (st && st.ok) paintFollowBtn(b, !!st.followed);
    } catch (e) { /* 未登录/网络失败: 保持默认「♡ 关注」, 点一下会给出明确提示 */ }
  }
}

// 文件缺失时的缩略图兜底: 优先显示删前的稳定缓存缩略图 (能认出删的是什么),
// 只有缓存也不存在才替换成灰色「缺失」占位
window.libThumbMissing = function (el) {
  const wrap = document.createElement('div');
  wrap.className = 'thumb thumb-missing';
  wrap.title = '本地文件已缺失，且没有缓存的缩略图';
  wrap.innerHTML = '⚠<span>缺失</span>';
  el.replaceWith(wrap);
};

// 文件大小人类可读 (字节 → KB/MB/GB), 空值返回空串
function fmtSize(bytes) {
  if (bytes == null || isNaN(bytes) || bytes < 0) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
  if (bytes < 1073741824) return (bytes / 1048576).toFixed(2) + ' MB';
  return (bytes / 1073741824).toFixed(2) + ' GB';
}

// 安全模式下的 R18 打码: 给缩略图加模糊 class + 🔞 徽标 (避免公共场合尴尬)
function r18BlurCls(w) { return (safemode && w && w.is_r18) ? ' blur-r18' : ''; }
function r18FlagHtml(w) { return (safemode && w && w.is_r18) ? '<div class="r18-flag">🔞</div>' : ''; }
// 「作品页已失效」= 数据库 deleted_at 字段 (pixiv 404 时自动记录), 与标题文案无关
function deletedTagHtml(w) {
  return (w && w.deleted)
    ? '<div class="tag deleted" title="作品页在 pixiv 已确认不存在">🗑️ 原作品已失效</div>'
    : '';
}
// ℹ️ 版本与构建信息: 用于确认当前跑的是不是最新打包版 
async function loadVersionInfo() {
  const el = $('#settings-version');
  if (!el) return;
  let v = null;
  try { v = await api('/api/version'); } catch (e) { /* 忽略 */ }
  if (!v || v.error) {
    el.innerHTML = '<span class="err-text">版本信息读取失败</span>';
    return;
  }
  // 前端资源版本串读当前页面的 script 标签 (服务端会注入成「手写标签-mtime指纹」)。
  // 只显示前面的**手写标签**(如 20260920j): 指纹尾巴是给浏览器做缓存失效用的,
  // 两个文件 mtime 相同时会重复成 `20260920j-1789967658-1789967658`, 摆给人看没意义
  // (2026-09-21: 版本处只写版本号)。
  const src = (document.querySelector('script[src*="app.js?v="]') || {}).src || '';
  const m = src.match(/[?&]v=([^&]+)/);
  const feTag = (m ? m[1] : '').split('-')[0];
  el.innerHTML =
    `后端构建时间：<b>${esc(v.built_at || '未知')}</b>`
    + `　·　运行方式：${v.frozen ? '打包版 (exe)' : '源码运行'}`
    + `<br>前端资源版本：<b>${esc(feTag || '(未知)')}</b>`
    + `　·　Python ${esc(v.python || '')}`;
}

// 安全模式状态: 从 /api/safemode 加载, 设置页可切换 (写回 user.json 持久化)
// 状态未确认/读取失败时按开启保护; 只有接口明确返回 enabled=false 才允许放行真实图。
let _safemodeSeq = 0;
async function loadSafemode() {
  const seq = ++_safemodeSeq;
  const prev = safemode;
  let next = true;
  try {
    const r = await api('/api/safemode');
    next = !!r.enabled;
  } catch (e) {
    next = true;                    // 读取失败: 继续按开启保护, 不能默认关闭
  }
  if (seq !== _safemodeSeq) return safemode;   // 过期回包不得覆盖新状态
  safemode = next;
  const st = $('#safemode-state');
  const btn = $('#safemode-toggle');
  if (st) st.textContent = safemode ? '🛡 已开启（R18 已打码）' : '未开启';
  if (btn) { btn.textContent = safemode ? '🛡 关闭' : '🛡 开启'; btn.classList.toggle('danger', safemode); }
  // 打码态一变, **所有**画缩略图的视图都得按新状态重画。放在这里(而不是各自调用方)
  // 是为了覆盖全部路径: 手动切换 / SSE 从别处改了设置 / 未来别的新入口。
  // 首次读取若明确关闭, 也要把启动时按保护画出的占位换成真实图。
  // 已打开的大图预览立即按新状态重画, 再统一刷新列表缩略图。
  try {
    window.dispatchEvent(new CustomEvent('vixiq:safemode',
      { detail: { enabled: safemode } }));
  } catch (e) { /* 旧浏览器不支持 CustomEvent 时忽略 */ }
  if (prev !== safemode) await refreshAllThumbViews();
  return safemode;
}
async function toggleSafemode() {
  const btn = $('#safemode-toggle');
  // 防重入: 一次切换要"改配置 → 重读状态 → 重画所有缩略图", 期间连点会来回反复切
  // (浏览器实测: 连点三次才看到按钮变化)。禁用按钮, 完成后恢复。
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  const next = !safemode;
  try {
    await api('/api/safemode', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: next }) });
    toast(next ? '🛡 安全模式已开启（R18 内容打码）' : '安全模式已关闭', 'ok');
    // 不在这里预先改 safemode: 交给 loadSafemode 检测"变了"并统一重画所有缩略图视图
    await loadSafemode();
  } catch (e) { toast('设置失败: ' + e.message, 'err'); }
  finally { if (btn) btn.disabled = false; }
}

// 入库格式: 「入库时自动转为 PNG」开关 (默认关闭, 写回 config/user.json)
async function loadIngestFormat() {
  try {
    const r = await api('/api/ingest');
    ingestAutoPng = !!r.auto_png;
  } catch (e) { ingestAutoPng = false; }
  paintIngestFormat();
  return ingestAutoPng;
}

function paintIngestFormat() {
  const st = $('#ingest-auto-png-state');
  const btn = $('#ingest-auto-png-toggle');
  if (btn) {
    btn.textContent = ingestAutoPng ? '🖼️ 关闭' : '🖼️ 开启';
    btn.classList.toggle('danger', ingestAutoPng);
  }
  if (st) {
    st.textContent = ingestAutoPng
      ? '已开启（新入库静态图片转为 PNG，动图保留原格式）'
      : '未开启（保留原始格式与原始字节）';
  }
}

async function toggleIngestFormat() {
  const btn = $('#ingest-auto-png-toggle');
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  const next = !ingestAutoPng;
  try {
    const r = await api('/api/ingest', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ auto_png: next }),
    });
    if (r && r.ok === false) throw new Error(r.error || '保存失败');
    ingestAutoPng = next;
    paintIngestFormat();
    toast(next ? '🖼️ 已开启：之后入库的静态图片将转为 PNG'
               : '已关闭：之后入库保留原始格式与原始字节', 'ok');
  } catch (e) { toast('设置失败: ' + (e.message || e), 'err'); }
  finally { if (btn) btn.disabled = false; }
}

// ===== 下载后自动收藏: 设置页开关 + 公开/非公开 =====
let autoBookmark = false;

async function loadPixivActions() {
  const st = $('#autobook-state');
  if (!st) return;
  try {
    const r = await api('/api/pixiv-actions');
    autoBookmark = !!r.auto_bookmark;
    const vis = $('#autobook-vis');
    if (vis) vis.value = r.bookmark_private ? 'private' : 'public';
    paintPixivActions(r.logged_in);
  } catch (e) { st.textContent = '读取失败'; }
}

function paintPixivActions(loggedIn) {
  const st = $('#autobook-state'), btn = $('#autobook-toggle');
  if (btn) {
    btn.textContent = autoBookmark ? '♡ 关闭' : '♡ 开启';
    btn.classList.toggle('danger', autoBookmark);
  }
  if (st) {
    st.innerHTML = esc(autoBookmark ? '已开启' : '未开启')
      + (loggedIn === false
        ? '　·　<span class="err-text">未登录 pixiv，登录后才会生效</span>'
        : '');
  }
}

async function toggleAutoBookmark() {
  const btn = $('#autobook-toggle');
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  const next = !autoBookmark;
  try {
    const r = await api('/api/pixiv-actions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ auto_bookmark: next }),
    });
    if (r && r.ok === false) throw new Error(r.error || '保存失败');
    autoBookmark = next;
    toast(next ? '♡ 已开启：单个作品下载成功后会自动收藏到 pixiv'
               : '已关闭自动收藏', 'ok');
    await loadPixivActions();
  } catch (e) { toast('设置失败: ' + (e.message || e), 'err'); }
  finally { if (btn) btn.disabled = false; }
}

async function setBookmarkVisibility(v) {
  const vis = $('#autobook-vis');
  if (vis && vis.disabled) return;
  if (vis) vis.disabled = true;
  try {
    const r = await api('/api/pixiv-actions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bookmark_private: v === 'private' }),
    });
    if (r && r.ok === false) throw new Error(r.error || '保存失败');
    toast(v === 'private' ? '已设为「非公开收藏」（只有自己可见）' : '已设为「公开收藏」', 'ok');
  } catch (e) { toast('设置失败: ' + (e.message || e), 'err'); }
  finally { if (vis) vis.disabled = false; }
}

// ===== 启动与托盘  托盘常驻 / 自动开浏览器 / 壁纸小控件等开关 =====
// 键集与后端 utils/config.py 的 LAUNCHER_DEFAULTS 一一对应, 界面文案写在这里,
// 免得新增一个开关要同时改 HTML 的按钮和 JS 的状态表。
const LAUNCHER_KEYS = {
  tray_enabled:           { on: '🖥 托盘常驻',           off: '🖥 托盘常驻' },
  auto_open_browser:      { on: '🌐 启动自动开浏览器',   off: '🌐 启动自动开浏览器' },
  wall_widget:            { on: '🖼️ 桌面壁纸小控件',     off: '🖼️ 桌面壁纸小控件' },
  notify_on_wall_change:  { on: '🔔 壁纸切换提示',       off: '🔔 壁纸切换提示' },
  exit_on_browser_close:  { on: '🚪 关页面即退出',       off: '🚪 关页面即退出' },
};
let launcherState = {};

async function loadLauncher() {
  const box = $('#launcher-switches');
  if (!box) return;
  try { launcherState = await api('/api/launcher'); }
  catch (e) { launcherState = {}; }
  paintLauncher();
}

function paintLauncher() {
  const box = $('#launcher-switches');
  if (!box) return;
  box.querySelectorAll('button[data-k]').forEach(btn => {
    const k = btn.dataset.k, meta = LAUNCHER_KEYS[k] || {};
    const on = !!launcherState[k];
    btn.textContent = on ? (meta.on || k) : (meta.off || k);
    btn.classList.toggle('accent', on);      // 亮起 = 已开启
    btn.classList.toggle('ghost', !on);
  });
  const st = $('#launcher-state');
  if (st) {
    const onNames = Object.keys(LAUNCHER_KEYS).filter(k => launcherState[k])
      .map(k => (LAUNCHER_KEYS[k].on || k).replace(/^\S+\s*/, ''));
    st.textContent = onNames.length ? ('已开启：' + onNames.join('、')) : '全部关闭';
  }
}

async function toggleLauncher(key) {
  if (!(key in LAUNCHER_KEYS)) return;
  const btn = $(`#launcher-switches button[data-k="${key}"]`);
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  const next = !launcherState[key];
  try {
    const r = await api('/api/launcher', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [key]: next }),
    });
    if (r && r.ok === false) throw new Error(r.error || '保存失败');
    launcherState[key] = next;
    paintLauncher();
    // 2026-10-20: 除「启动自动开浏览器」外都在存盘后立刻生效 (后端 main._apply_launcher
    // 回报 applied)。只有这一项是启动动作, 如实说清它下次启动才起作用。
    const name = (LAUNCHER_KEYS[key].on || key) + (next ? ' 已开启' : ' 已关闭');
    const eff = (r && r.applied) ? r.applied[key] : '';
    if (eff === 'failed') toast(name + '，但没能立刻生效，重启 Vixiq 后生效', 'err');
    else if (key === 'auto_open_browser') toast(name + '（下次启动生效）', 'ok');
    else if (key === 'tray_enabled' && !next)
      // 托盘一关, 右下角就没有退出入口了 —— 顺嘴指一下还剩哪两个 (不是解释"为什么", 是告诉他去哪儿点)
      toast(name + '（已立即生效）；之后从页面「退出程序」或 Ctrl+C 退出', 'ok');
    else toast(name + '（已立即生效）', 'ok');
  } catch (e) { toast('设置失败: ' + (e.message || e), 'err'); }
  finally { if (btn) btn.disabled = false; }
}

// ===== 手机访问（Cloudflare 快速隧道）=====
// 地址是临时的：开启后后端异步等 cloudflared 输出 URL，这里轮询几次把它显示出来。
let tunnelState = {};
let tunnelPollTimer = null;

async function loadTunnel() {
  try { tunnelState = await api('/api/tunnel'); } catch (e) { tunnelState = {}; }
  paintTunnel();
}

function _tunnelErrText(e) {
  const s = String(e || '');
  // Cloudflare 对同一 IP 的 quick tunnel 有频率限制: 原样英文对普通用户没意义, 说清「等一会再点」
  if (/failed to request quick Tunnel|forcibly closed/i.test(s))
    return 'Cloudflare 暂时拒绝了新隧道（短时间内开太多次或网络抖动），等几分钟再点一次';
  return s;
}

function paintTunnel() {
  const st = tunnelState || {};
  const btn = $('#tunnel-toggle'), copy = $('#tunnel-copy');
  const state = $('#tunnel-state'), url = $('#tunnel-url'), pin = $('#tunnel-pin');
  const running = !!st.running;
  if (btn) {
    btn.textContent = running ? '⏹ 关闭手机访问' : '📱 开启手机访问';
    btn.classList.toggle('accent', running);
    btn.classList.toggle('ghost', !running);
  }
  if (copy) copy.disabled = !st.url;
  if (state) {
    if (st.connected === false) state.textContent = '当前版本未接入手机访问组件';
    else if (running && st.url) state.textContent = '已开启';
    else if (running) state.textContent = '正在获取公网地址…';
    else if (st.error) state.textContent = '未开启：' + _tunnelErrText(st.error);
    else state.textContent = '已关闭（不影响本机使用）';
  }
  if (url) url.textContent = st.url || '';
  if (pin && st.pin_set) pin.placeholder = '访问密码已设置（输入新密码可更换）';
}

function _tunnelPoll(times = 12) {
  clearInterval(tunnelPollTimer);
  tunnelPollTimer = setInterval(async () => {
    if (!tunnelState.running) { clearInterval(tunnelPollTimer); return; }
    try { tunnelState = await api('/api/tunnel'); } catch (e) { return; }
    paintTunnel();
    if (tunnelState.url || (!tunnelState.starting && tunnelState.error)) clearInterval(tunnelPollTimer);
  }, 1500);
  setTimeout(() => clearInterval(tunnelPollTimer), times * 1500);
}

async function toggleTunnel() {
  const btn = $('#tunnel-toggle');
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  const next = !tunnelState.running;
  try {
    const r = await api('/api/tunnel', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ on: next }),
    });
    if (r && r.ok === false) throw new Error(r.error || '开关失败');
    tunnelState = { ...tunnelState, ...r };
    paintTunnel();
    if (next) { toast('手机访问已开启，正在获取公网地址…', 'ok'); _tunnelPoll(); }
    else toast('手机访问已关闭（本机访问不受影响）', 'ok');
  } catch (e) { toast('手机访问: ' + (e.message || e), 'err'); }
  finally { if (btn) btn.disabled = false; }
}

async function saveTunnelPin() {
  const inp = $('#tunnel-pin');
  const pin = (inp && inp.value || '').trim();
  if (!/^\d{4,12}$/.test(pin)) { toast('访问密码需要 4-12 位数字', 'err'); return; }
  try {
    const r = await api('/api/tunnel', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin }),
    });
    if (r && r.ok === false) throw new Error(r.error || '保存失败');
    if (inp) inp.value = '';
    tunnelState.pin_set = true;
    paintTunnel();
    toast('访问密码已保存，手机打开地址后输入这串数字', 'ok');
  } catch (e) { toast('保存密码失败: ' + (e.message || e), 'err'); }
}

async function copyTunnelUrl() {
  const url = (tunnelState && tunnelState.url) || '';
  if (!url) { toast('还没有公网地址：先开启手机访问', 'err'); return; }
  try {
    await navigator.clipboard.writeText(url);
    toast('已复制地址，粘贴到手机浏览器打开', 'ok');
  } catch (e) {
    const inp = document.createElement('input');
    inp.value = url; document.body.appendChild(inp); inp.select();
    try { document.execCommand('copy'); toast('已复制地址', 'ok'); }
    catch (err) { toast('复制失败，请手动选择: ' + url, 'err'); }
    finally { inp.remove(); }
  }
}

// ===== 壁纸夹  「上一张/下一张/幻灯片」的候选目录 =====
// 未设置 = 跟随当前桌面壁纸所在文件夹 (老口径); 设置了就听用户的。存到 paths.wallpaper_dir。
// 目录**只能由服务端弹系统对话框选** —— 浏览器拿不到用户选中目录的绝对路径
// (<input webkitdirectory> 只给相对路径), 所以只能由服务端弹原生对话框。
// 早期版本是手打路径 + 保存按钮, 点了常常没反应, 已整体替换。
async function loadWallDir() {
  const inp = $('#wall-dir-input'), st = $('#wall-dir-state'), clr = $('#wall-dir-clear');
  if (!inp) return;
  try {
    const r = await api('/api/wallpaper/dir');
    inp.value = r.dir || '';
    if (clr) clr.hidden = !r.dir;      // 没设置过就没有可清除的东西, 不留一个点了没事发生的键
    if (st) st.textContent = r.effective || '（当前没有壁纸，读不到目录）';
  } catch (e) {
    if (st) st.textContent = '读取失败: ' + (e.message || e);
  }
}

async function pickWallDir() {
  const btn = $('#wall-dir-pick');
  if (btn) btn.disabled = true;
  // 这个请求会一直挂着, 直到用户在那个系统对话框里选完或取消。先给一句反馈,
  // 否则对话框要是弹在别的窗口后面, 看着就是点了没反应。
  toast('已打开系统「选择文件夹」窗口，请在弹出的窗口中选择', 'ok');
  try {
    const r = await api('/api/wallpaper/dir/pick', { method: 'POST' });
    if (r && r.cancelled) return;      // 取消: 静默, 不要把「什么都没做」包装成一句提示
    // 服务端出错时 api() 因为拿得到 JSON 而**不会抛**, 只返回 {ok:false, error} ——
    // 必须显式判 ok, 否则会把错误体当成功往下走, 拿着 undefined 把输入框清空、
    // 还弹一句「壁纸夹已设为 」(2026-09-26 真机: 端点 500, 用户看到的就是「反而清空了」)。
    if (!r || r.ok !== true) throw new Error((r && r.error) || '服务端没有返回结果');
    const inp = $('#wall-dir-input'), st = $('#wall-dir-state'), clr = $('#wall-dir-clear');
    if (inp) inp.value = r.dir || '';
    if (clr) clr.hidden = !r.dir;
    if (st) st.textContent = r.effective || '（当前没有壁纸，读不到目录）';
    toast('壁纸夹已设为 ' + (r.dir || ''), 'ok');
  } catch (e) { toast('选择文件夹失败: ' + (e.message || e), 'err'); }
  finally { if (btn) btn.disabled = false; }
}

// ===== 📁 路径 (所有路径都要有设置入口),
//       以及数据/配置/缓存不占系统盘) =====
// 按「体积 × 增量」分层: 图片单独可指定(大且会涨, 建议非系统盘) / 数据根(数据库+日志+缩略图,
// 默认随程序目录, 也可整根搬) / 临时目录(可一键清)。选目录只能由服务端弹系统对话框 ——
// 浏览器拿不到选中目录的绝对路径。改动**要重启**才生效 (utils/paths 有进程内缓存,
// SQLite 连接也已建好), 所以每处都带一句「重启 Vixiq 后生效」。
let pathsState = {};
// 三处可改目录 → 输入框/清除钮/配置键/中文名, 一处定义三处复用
const PATH_EDITABLE = {
  img:  { input: 'path-img-input',  clear: 'path-img-clear',  key: 'img_subdir',         label: '图片目录' },
  data: { input: 'path-data-input', clear: 'path-data-clear', key: 'data_root_override', label: '数据目录' },
  temp: { input: 'path-temp-input', clear: 'path-temp-clear', key: 'temp_root_override', label: '临时目录' },
};

async function loadPaths() {
  // 切页/刷新回来时凭会话任务号接回临时目录清理(读取失败也要接回, 进度区独立)
  void loadTempCleanTask();
  try { pathsState = await api('/api/paths'); }
  catch (e) {
    pathsState = {};
    const box = $('#path-positions');
    if (box) box.textContent = '读取失败: ' + (e.message || e);
    return;
  }
  paintPaths();
}

function paintPaths() {
  const saved = pathsState.saved || {}, eff = pathsState.effective || {},
        sz = pathsState.sizes || {};
  const mbHint = (v) => (v == null ? '' : '（' + v + ' MB）');
  Object.values(PATH_EDITABLE).forEach((it) => {
    const inp = $('#' + it.input), clr = $('#' + it.clear);
    const v = saved[it.key] || '';
    if (inp) inp.value = v;
    if (clr) clr.hidden = !v;      // 没设置过就没有可清除的东西
  });
  const box = $('#path-positions');
  if (!box) return;
  if (!eff.data_root) { box.textContent = '读取失败'; return; }
  const wp = eff.wallpaper_dir || '';
  box.textContent = [
    ['图片目录', eff.img + mbHint(sz.img)],
    ['数据目录', eff.data_root],
    ['数据库', eff.db + mbHint(sz.db)],
    ['日志目录', eff.logs],
    ['缩略图', eff.thumbs + mbHint(sz.thumbs)],
    ['反搜特征库', eff.feature_db + mbHint(sz.feature_db)],
    ['临时目录', eff.temp_root + mbHint(sz.temp)],
    ['壁纸夹', wp || '（未设置，跟随当前壁纸所在文件夹）'],
    ['配置文件', eff.config_file],
    ['程序目录', eff.install_root],
    ['内置资源', eff.resource_root],
  ].map(([k, v]) => k + '  ' + v).join('\n');
}

async function pickPathDir(which) {
  const it = PATH_EDITABLE[which];
  const btn = $('#' + (which === 'img' ? 'path-img-pick'
                      : which === 'data' ? 'path-data-pick' : 'path-temp-pick'));
  if (btn) btn.disabled = true;
  // 对话框会一直挂着直到用户选完 —— 先给一句反馈, 否则弹在别的窗口后面看着像点了没反应
  toast('已打开系统「选择文件夹」窗口，请在弹出的窗口中选择', 'ok');
  try {
    const r = await api('/api/paths/pick', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ which }),
    });
    if (r && r.cancelled) { pathsState = r; paintPaths(); return; }   // 取消: 静默
    if (!r || r.ok !== true) throw new Error((r && r.error) || '服务端没有返回结果');
    pathsState = r; paintPaths();
    toast(it.label + '已设为 ' + ((r.saved || {})[it.key] || '') + '（重启 Vixiq 后生效）', 'ok');
  } catch (e) { toast('选择文件夹失败: ' + (e.message || e), 'err'); }
  finally { if (btn) btn.disabled = false; }
}

// 设置页临时目录清理: 后台任务 + 共用进度 (点击即受理, 切页凭任务号接回)
const TEMP_CLEAN_SESSION_KEY = 'vixiq.tempclean.task';
let _tempCleanId = '';
try { _tempCleanId = sessionStorage.getItem(TEMP_CLEAN_SESSION_KEY) || ''; } catch (e) {}
let _tempCleanTimer = null;
let _tempCleanGen = 0;
let _tempCleanInFlight = false;
let _tempCleanStarting = false;
let _tempCleanLast = null;

function tempCleanSessionSet(id) {
  try {
    if (id) sessionStorage.setItem(TEMP_CLEAN_SESSION_KEY, id);
    else sessionStorage.removeItem(TEMP_CLEAN_SESSION_KEY);
  } catch (e) {}
}

function stopTempCleanPolling() {
  _tempCleanGen += 1;
  if (_tempCleanTimer) { clearTimeout(_tempCleanTimer); _tempCleanTimer = null; }
  _tempCleanInFlight = false;
}

function setTempCleanBusy(busy) {
  const btn = $('#path-temp-clean');
  if (!btn) return;
  btn.disabled = !!busy;
  btn.textContent = busy ? '清理中…' : '🧹 清理';
}

function ensureTempCleanControls() {
  const host = $('#path-temp-progress');
  if (!host) return null;
  if (host.dataset.ready !== '1') {
    host.innerHTML = opProgressHtml('temp-clean-flow', {
        mode: 'flow', text: '正在核对临时目录…' }) +
      opProgressHtml('temp-clean-count', {
        mode: 'count', label: '清理临时目录', text: '已处理 0／0 项', hidden: true });
    host.dataset.ready = '1';
    opRevealProgressIn(host);
  }
  return host;
}

function showTempCleanFlow(text) {
  const area = $('#path-temp-task');
  if (area) area.classList.remove('hidden');
  ensureTempCleanControls();
  opProgressPaint('temp-clean-flow', {
    mode: 'flow', hidden: false, stage: text, text,
  });
  opProgressPaint('temp-clean-count', { mode: 'count', hidden: true });
}

function tempCleanFreedText(bytes, mb) {
  const n = Math.max(0, Number(bytes || 0));
  if (n > 0 && n < 1048576) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
  const m = Math.max(0, Number(mb || 0));
  return m.toFixed(2) + ' MB';
}

function tempCleanReasonList(items, label) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return '';
  const rows = list.slice(0, 5).map(x => {
    const name = (x && (x.name || x.path)) || '';
    const reason = (x && x.reason) || '';
    return `<li><code>${esc(name)}</code> ${esc(reason)}</li>`;
  }).join('');
  const more = list.length > 5 ? `<div class="hint">等 ${list.length} 项</div>` : '';
  return `<div class="hint">${label}：</div><ul>${rows}</ul>${more}`;
}

function tempCleanResultText(t) {
  const res = (t && t.result) || {};
  if (res.empty) return '临时目录为空，没有需要清理的项';
  const cleaned = Number(res.cleaned || 0);
  const skipped = Number(res.skipped || 0);
  const failed = Number(res.failed || 0);
  let text = `清理 ${cleaned} 项 · 跳过 ${skipped} 项 · 失败 ${failed} 项`;
  if (cleaned || Number(res.freed_bytes || 0)) {
    text += ` · 释放 ${tempCleanFreedText(res.freed_bytes, res.freed_mb)}`;
  }
  return text;
}

function paintTempCleanTask(t) {
  const area = $('#path-temp-task');
  const note = $('#path-temp-note');
  if (!area || !note) return;
  if (!t || !t.status || t.status === 'idle') {
    area.classList.add('hidden');
    setTempCleanBusy(false);
    return;
  }
  area.classList.remove('hidden');
  ensureTempCleanControls();
  const running = t.status === 'running';
  const total = Number(t.total || 0);
  const done = Math.min(Number(t.done || 0), total || Number(t.done || 0));
  const stage = t.stage || 'scanning';
  if (running) {
    const flowText = stage === 'cleaning'
      ? (t.current ? '当前：' + t.current : '正在清理临时目录…')
      : '正在核对临时目录…';
    opProgressPaint('temp-clean-flow', {
      mode: 'flow', hidden: false, stage: flowText, text: flowText,
    });
    opProgressPaint('temp-clean-count', {
      mode: 'count', hidden: !(total > 0), done, total,
      label: '清理临时目录', stage: '清理临时目录',
      text: `已处理 ${done}／${total} 项`,
    });
    note.textContent = (stage === 'cleaning' && total > 0)
      ? `本次核对到 ${total} 项，逐个处理完再计数。`
      : '正在核对临时目录，确认本次要清理的顶层条目…';
    setTempCleanBusy(true);
    return;
  }
  opProgressPaint('temp-clean-flow', { mode: 'flow', hidden: true });
  opProgressPaint('temp-clean-count', { mode: 'count', hidden: true });
  setTempCleanBusy(false);
  if (t.status === 'error') {
    note.innerHTML = `<span class="err-text">清理失败：${esc(t.error || '未知错误')}</span>`;
    return;
  }
  const res = t.result || {};
  let html = `<div>${esc(tempCleanResultText(t))}</div>`;
  html += tempCleanReasonList(res.skipped_items, '已跳过');
  html += tempCleanReasonList(res.failed_items, '未清理');
  if (Number(res.failed || 0)) {
    html += '<div class="hint">占用或权限不足的条目已保留；关闭对应程序后可再次清理。</div>';
  }
  note.innerHTML = html;
}

async function refreshTempCleanSizes() {
  try {
    const r = await api('/api/paths');
    if (r && r.effective) { pathsState = r; paintPaths(); }
  } catch (e) { /* 统计失败保留清理结果, 下次 loadPaths 再更新占用 */ }
}

function startTempCleanPolling() {
  if (_tempCleanTimer || _tempCleanInFlight) return;
  const gen = ++_tempCleanGen;
  const tick = async () => {
    _tempCleanTimer = null;
    if (gen !== _tempCleanGen) return;
    _tempCleanInFlight = true;
    let d = null;
    try {
      d = await opFetchJson('/api/paths/temp/clean/task?id='
                            + encodeURIComponent(_tempCleanId), 5000);
    } catch (e) {
      if (gen !== _tempCleanGen) return;
      _tempCleanInFlight = false;
      _tempCleanTimer = setTimeout(tick, 1000);   // 保留最后进度, 继续查
      return;
    }
    if (gen !== _tempCleanGen) return;
    _tempCleanInFlight = false;
    if (!d || d.status !== 'ok' || !d.task) {
      tempCleanSessionSet('');
      _tempCleanId = '';
      _tempCleanLast = { status: 'error', stage: '',
                         error: '上次清理任务已失效，请重新点击清理' };
      paintTempCleanTask(_tempCleanLast);
      stopTempCleanPolling();
      return;
    }
    _tempCleanLast = d.task;
    paintTempCleanTask(d.task);
    if (d.task.status === 'running') {
      _tempCleanTimer = setTimeout(tick, 600);
      return;
    }
    stopTempCleanPolling();
    void refreshTempCleanSizes();
  };
  tick();
}

async function loadTempCleanTask() {
  if (_tempCleanTimer || _tempCleanInFlight || _tempCleanStarting) return;
  if (!_tempCleanId) return;
  const gen = ++_tempCleanGen;
  _tempCleanInFlight = true;
  let d = null;
  try {
    d = await opFetchJson('/api/paths/temp/clean/task?id='
                          + encodeURIComponent(_tempCleanId), 5000);
  } catch (e) {
    if (gen !== _tempCleanGen) return;
    _tempCleanInFlight = false;
    if (_tempCleanLast) paintTempCleanTask(_tempCleanLast);
    _tempCleanTimer = setTimeout(() => {
      _tempCleanTimer = null;
      void loadTempCleanTask();
    }, 1000);   // 保留最后进度, 稍后重试接回
    return;
  }
  if (gen !== _tempCleanGen) return;
  _tempCleanInFlight = false;
  if (!d || d.status !== 'ok' || !d.task) {
    tempCleanSessionSet('');
    _tempCleanId = '';
    _tempCleanLast = null;
    const area = $('#path-temp-task');
    if (area) area.classList.add('hidden');
    setTempCleanBusy(false);
    return;
  }
  _tempCleanLast = d.task;
  paintTempCleanTask(d.task);
  if (d.task.status === 'running') startTempCleanPolling();
  else void refreshTempCleanSizes();
}

async function cleanTempDir() {
  if (_tempCleanStarting || _tempCleanTimer || _tempCleanInFlight) {
    // 重复点击/切页返回: 聚焦已有任务, 不重复提交
    if (_tempCleanLast) paintTempCleanTask(_tempCleanLast);
    else if (_tempCleanId) void loadTempCleanTask();
    return;
  }
  _tempCleanStarting = true;
  stopTempCleanPolling();
  _tempCleanId = '';
  tempCleanSessionSet('');
  _tempCleanLast = null;
  setTempCleanBusy(true);
  showTempCleanFlow('正在核对临时目录…');
  const note = $('#path-temp-note');
  if (note) note.textContent = '正在提交清理任务…';
  try {
    const r = await api('/api/paths/temp/clean/task', { method: 'POST' });
    const task = r && r.task;
    if (r && (r.status === 'busy' || r.busy) && task && task.id) {
      _tempCleanId = task.id;
      tempCleanSessionSet(_tempCleanId);
      _tempCleanLast = task;
      paintTempCleanTask(task);
      if (task.status === 'running') startTempCleanPolling();
      else void refreshTempCleanSizes();
      toast(r.error || '已有清理任务在执行，已接回当前任务', 'warn');
      return;
    }
    if (!task) throw new Error((r && (r.error || r.message)) || '任务启动失败');
    _tempCleanId = task.id || '';
    tempCleanSessionSet(_tempCleanId);
    _tempCleanLast = task;
    paintTempCleanTask(task);
    if (task.status === 'running') {
      startTempCleanPolling();
    } else {
      void refreshTempCleanSizes();
      if (task.status === 'done') toast('临时目录已清理', 'ok');
    }
  } catch (e) {
    _tempCleanLast = { status: 'error', stage: '',
                       error: (e.message || String(e)) };
    paintTempCleanTask(_tempCleanLast);
    toast('清理失败：' + (e.message || e), 'err');
  } finally {
    _tempCleanStarting = false;
  }
}
window.cleanTempDir = cleanTempDir;

async function clearPathDir(which) {
  const it = PATH_EDITABLE[which];
  const btn = $('#' + it.clear);
  if (btn) btn.disabled = true;
  try {
    const r = await api('/api/paths', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [it.key]: '' }),
    });
    if (!r || r.ok !== true) throw new Error((r && r.error) || '服务端没有返回结果');
    pathsState = r; paintPaths();
    toast(it.label + '已回到默认落点（重启 Vixiq 后生效）', 'ok');
  } catch (e) { toast('设置失败: ' + (e.message || e), 'err'); }
  finally { if (btn) btn.disabled = false; }
}

// ===== ✨ 壁纸文案  「测试连接」+「上传当前壁纸」两颗按钮 =====
// 「上传当前壁纸」点一次 = 存下地址/模型/密钥 + 把当前壁纸缩到 512px 连图上传 + 当场拿回
// 「标题 + 氛围句」(后端同时写进缓存, 桌面小控件随即显示)。换壁纸**不自动**再调接口 ——
// 「只在点按钮时生成当前这张」, 免得每翻一张就烧一次钱。
// 「测试连接」(接口报错时加回) 只验地址/密钥/
// 模型名, 不发图、不要求有当前壁纸 —— 生成失败时先用它把「配置错」和「模型不配合」分开。
// 密钥**不回显**: GET 只给「填过没有 + 后四位」, 输入框留空 = 沿用已存的那把。
let aiState = {};

// 两颗按钮提交的都是同一份表单 (地址/模型/密钥), 后端 save_test 共用一套「表单值优先」口径。
function aiFormBody() {
  return JSON.stringify({
    base_url: ($('#ai-base') || {}).value || '',
    model: ($('#ai-model') || {}).value || '',
    api_key: ($('#ai-key') || {}).value || '',
  });
}

async function loadAiText() {
  if (!$('#ai-base')) return;
  try { aiState = await api('/api/ai'); }
  catch (e) { aiState = {}; }
  const base = $('#ai-base'), model = $('#ai-model'), key = $('#ai-key');
  if (base) base.value = aiState.base_url || '';
  if (model) model.value = aiState.model || '';
  if (key) { key.value = ''; key.placeholder = aiState.has_key
    ? `已保存（尾号 ${aiState.key_tail || '****'}）` : 'API 密钥'; }
  paintAiText();
}

function paintAiText() {
  const st = $('#ai-state');
  if (!st) return;
  if (!aiState.has_key) st.textContent = '还缺 API 密钥';
  else st.textContent = `已配置：${aiState.model || '未填模型'}`;
}

async function runAiText() {
  const st = $('#ai-state');
  if (st) st.textContent = '正在上传并生成…';
  await runWithProgress({
    key: 'ai-run', host: '#ai-progress', label: '生成壁纸文案',
    button: '#ai-run', busyText: '生成中…',
    scanText: '正在上传并生成壁纸文案…',
    request: {
      run: () => api('/api/ai/run', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: aiFormBody() }),
      timeout: 90000,
      validate: r => (!r || r.ok !== true) ? ((r && r.error) || '生成失败') : '',
    },
    onDone: (r) => {
      // 生成等了好几秒, 结果**先上屏**再说 —— 表单状态后台慢慢刷, 刷完再恢复标题
      const got = `「${r.title || '—'}」 ${r.mood || ''}`;
      if (st) st.textContent = got;
      loadAiText().catch(() => {}).then(() => { if (st) st.textContent = got; });
      toast('壁纸文案已生成并保存', 'ok');
    },
    onError: (e) => {
      if (st) st.textContent = '生成失败：' + e.message;
      toast('生成失败: ' + e.message, 'err');
    },
  });
}

async function testAiText() {
  const st = $('#ai-state');
  if (st) st.textContent = '正在测试连接…';
  await runWithProgress({
    key: 'ai-test', host: '#ai-progress', label: '测试连接',
    button: '#ai-test', busyText: '测试中…',
    scanText: '正在测试连接…',
    request: {
      run: () => api('/api/ai/test', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: aiFormBody() }),
      timeout: 40000,
      validate: r => (!r || r.ok !== true) ? ((r && r.error) || '测试失败') : '',
    },
    onDone: async (r) => {
      await loadAiText();
      if (st) st.textContent = `连接正常：${r.model || '—'}（${r.ms || 0}ms）`;
      toast('连接正常', 'ok');
    },
    onError: (e) => {
      if (st) st.textContent = '连接失败：' + e.message;
      toast('连接失败: ' + e.message, 'err');
    },
  });
}

// ===== 🖼 壁纸库  从图库按规则生成壁纸 =====
// 规则在 core/wallpaper_lib.py (尺寸 + 比例两道门槛, 原样复制不缩放不裁剪)。上千行判定
// 加上几百 MB 的复制, 放在请求里等不起 → 后端后台线程跑, 这里轮询进度。
// 进度接设置卡片里的共用控件: 先流动「读取图库候选」, 拿到总数后按「已检查 N／M 张」,
// 最后一张检查完到登记结束之间显示「正在登记壁纸」。
let wallLibTimer = null;
let _wallLibGen = 0;          // 当前有效状态链; 停止/完成/新任务后旧回包一律失效
let _wallLibInFlight = false;
let _wallLibStarting = false;
let _wallLibLast = null;

function setWallLibBtnBusy(busy) {
  const btn = $('#wall-lib-run');
  if (btn) btn.disabled = !!busy;
}

function ensureWallLibTaskControls() {
  const host = $('#wall-lib-progress');
  if (!host) return null;
  if (host.dataset.ready !== '1') {
    host.innerHTML = opProgressHtml('wall-lib-flow', {
        mode: 'flow', text: '正在读取图库候选…' }) +
      opProgressHtml('wall-lib-count', {
        mode: 'count', label: '从图库生成壁纸',
        text: '已检查 0／0 张', hidden: true });
    host.dataset.ready = '1';
  }
  return host;
}

// 每次新任务重新走约 300ms 出现阈值: 上一轮留下的 op-shown 不能让快速完成闪一下
function resetWallLibReveal() {
  const host = $('#wall-lib-progress');
  if (!host) return;
  if (host.querySelectorAll) {
    host.querySelectorAll('.op-progress').forEach(el => {
      el.classList.remove('op-fade-in', 'op-shown');
      delete el.dataset.opReveal;
    });
  }
  opRevealProgressIn(host);
}

function paintWallLibTask(d) {
  _wallLibLast = d || null;
  const area = $('#wall-lib-task');
  const st = $('#wall-lib-state');
  const running = !!(d && d.status === 'running');
  if (!running) {
    if (area) area.classList.add('hidden');
    setWallLibBtnBusy(false);
    return;
  }
  if (area) area.classList.remove('hidden');
  setWallLibBtnBusy(true);
  ensureWallLibTaskControls();
  const total = Number(d.total || 0);
  const done = Math.min(Number(d.done || 0), total || Number(d.done || 0));
  const counting = total > 0;
  const registering = counting && done >= total;
  const stage = registering ? '登记壁纸' : (counting ? '检查图片' : '读取图库候选');
  opProgressPaint('wall-lib-flow', {
    mode: 'flow', hidden: counting, stage,
    text: registering ? '正在登记壁纸…'
      : (counting ? '正在检查图片…' : '正在读取图库候选…'),
  });
  opProgressPaint('wall-lib-count', {
    mode: 'count', hidden: !counting, done, total,
    label: '从图库生成壁纸', stage,
    text: `已检查 ${done}／${total} 张`,
  });
  if (st) st.textContent = registering ? '正在登记壁纸…' : '正在生成…';
}

function wallLibResultText(res) {
  if (!res) return '还没生成过';
  const scanned = Number(res.scanned || 0);
  const added = Number(res.added || 0);
  const exist = Number(res.skipped_exist || 0);
  if (!scanned) return '图库没有可参与生成的图片';
  const drop = [];
  if (res.skipped_size) drop.push('尺寸不合 ' + res.skipped_size);
  if (res.skipped_ratio) drop.push('比例不合 ' + res.skipped_ratio);
  if (res.skipped_ext) drop.push('格式不支持 ' + res.skipped_ext);
  let s = `已检查 ${scanned} 张：已生成 ${added} 张，已存在 ${exist} 张`;
  if (!Number(res.passed || 0)) {
    s += '；没有符合条件的图片' + (drop.length ? `（${drop.join('、')}）` : '');
  } else {
    if (drop.length) s += '；筛掉：' + drop.join('、');
    if (res.missing) s += `；文件已不在 ${res.missing} 张`;
    const errors = Array.isArray(res.errors) ? res.errors : [];
    const failed = Number(res.failed != null ? res.failed : errors.length);
    if (failed) {
      s += `；失败 ${failed} 项` + (errors[0] ? `（${errors[0]}）` : '');
    }
  }
  if (res.elapsed != null) s += `；用时 ${res.elapsed}s`;
  return s;
}

function wallLibPaint(d) {
  const st = $('#wall-lib-state');
  if (!st) return;
  if (d && d.status === 'running') return;   // 运行态由 paintWallLibTask 画
  if (d && d.status === 'error') {
    st.textContent = '生成失败：' + (d.error || '未知错误');
    return;
  }
  st.textContent = wallLibResultText(d && d.result);
}

function stopWallLibPolling() {
  // 先作废当前链: 已发出的请求即使晚到也不能再动按钮/进度/结果
  _wallLibGen += 1;
  if (wallLibTimer) { clearTimeout(wallLibTimer); wallLibTimer = null; }
  _wallLibInFlight = false;
}

function startWallLibPolling() {
  if (wallLibTimer || _wallLibInFlight) return;
  const gen = ++_wallLibGen;
  const tick = async () => {
    wallLibTimer = null;
    if (gen !== _wallLibGen) return;
    _wallLibInFlight = true;
    let d = null;
    try { d = await api('/api/wallpaper/lib'); }
    catch (e) {
      if (gen !== _wallLibGen) return;   // 旧链回包: 连在途标记也不能碰
      _wallLibInFlight = false;
      // 短暂读取失败: 保留最后有效进度, 稍后再查
      wallLibTimer = setTimeout(tick, 600);
      return;
    }
    if (gen !== _wallLibGen) return;     // 迟到回包: 已停止或已换任务
    _wallLibInFlight = false;
    if (!d) {
      wallLibTimer = setTimeout(tick, 600);
      return;
    }
    paintWallLibTask(d);
    if (d.status === 'running') {
      wallLibTimer = setTimeout(tick, 600);
      return;
    }
    // 终态: 停掉本条链, 结果到此稳定
    stopWallLibPolling();
    wallLibPaint(d);
  };
  tick();
}

async function loadWallLib(force) {
  const st = $('#wall-lib-state');
  if (!st) return;
  // 已有查询链/启动请求时直接复用, 不另发一条独立请求 (启动流程 finished 后可强制读一次)
  if (!force && (_wallLibStarting || wallLibTimer || _wallLibInFlight)) return;
  const gen = ++_wallLibGen;
  _wallLibInFlight = true;
  let d = null;
  try { d = await api('/api/wallpaper/lib'); }
  catch (e) {
    if (gen !== _wallLibGen) return;
    _wallLibInFlight = false;
    // 已在跟踪的运行任务保留最后进度; 没有任务时才如实说读取失败
    if (!(_wallLibLast && _wallLibLast.status === 'running')) {
      st.textContent = '读取失败: ' + (e.message || e);
    }
    return;
  }
  if (gen !== _wallLibGen) return;
  _wallLibInFlight = false;
  paintWallLibTask(d);
  wallLibPaint(d);
  if (d && d.status === 'running') startWallLibPolling();
}

async function runWallLib() {
  if (_wallLibStarting || (_wallLibLast && _wallLibLast.status === 'running')) return;
  // 新任务开始: 旧链与已发出的旧请求全部作废
  stopWallLibPolling();
  _wallLibStarting = true;
  setWallLibBtnBusy(true);
  const st = $('#wall-lib-state');
  if (st) st.textContent = '正在生成…';
  const area = $('#wall-lib-task');
  if (area) area.classList.remove('hidden');
  ensureWallLibTaskControls();
  resetWallLibReveal();
  opProgressPaint('wall-lib-flow', {
    mode: 'flow', hidden: false, stage: '读取图库候选',
    text: '正在读取图库候选…',
  });
  opProgressPaint('wall-lib-count', { mode: 'count', hidden: true });
  try {
    const r = await api('/api/wallpaper/lib/scan', { method: 'POST' });
    // 服务端出错时 api() 因为拿得到 JSON 而**不会抛**, 只返回 {ok:false, error} ——
    // 必须显式判 ok, 否则会把错误体当成功 (与 pickWallDir 同一个坑)。
    if (!r || r.ok !== true) throw new Error((r && r.error) || '服务端没有返回结果');
    if (!r.already) toast('开始扫描图库，可先做别的事', 'ok');
    if (r.task) paintWallLibTask(r.task);
    if (r.task && r.task.status === 'running') startWallLibPolling();
    else await loadWallLib(true);
  } catch (e) {
    stopWallLibPolling();
    _wallLibLast = null;
    if (area) area.classList.add('hidden');
    if (st) st.textContent = '生成失败：' + (e.message || e);
    toast('生成失败: ' + (e.message || e), 'err');
  } finally {
    _wallLibStarting = false;
    if (!(_wallLibLast && _wallLibLast.status === 'running')) setWallLibBtnBusy(false);
  }
}

async function clearWallDir() {
  try {
    const r = await api('/api/wallpaper/dir', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dir: '' }),
    });
    if (r && r.ok === false) throw new Error(r.error || '保存失败');
    const inp = $('#wall-dir-input'), st = $('#wall-dir-state'), clr = $('#wall-dir-clear');
    if (inp) inp.value = '';
    if (clr) clr.hidden = true;
    if (st) st.textContent = r.effective || '（当前没有壁纸，读不到目录）';
    toast('已改回跟随当前壁纸所在文件夹', 'ok');
  } catch (e) { toast('清除失败: ' + (e.message || e), 'err'); }
}

// 多页作品角标: 缩略图右上角的「纸叠」图标 + 页数。
// 有库内页清单 (图库作品视图) 时显示「库内/总数」, 例: 1/3 —— 不能只报远端总数,
// 否则库里只有 1 张也写着 3, 用户会以为图下全了。搜索结果没有库内页, 只显示总数。
function pagesBadgeHtml(w) {
  const raw = (w && w.page_count != null && w.page_count !== '')
    ? w.page_count : (w && w.total_pages);
  const total = Number(raw) || 0;
  const have = (w && Array.isArray(w.pages)) ? w.pages.length : -1;
  if (total <= 1 && have <= 1) return '';
  const label = have >= 0 && total > 0 ? `${have}/${total}`
    : (total > 0 ? String(total) : String(Math.max(have, 0)));
  const tip = total > 0
    ? `库内 ${Math.max(have, 0)} 张 · 作品共 ${total} 页`
    : `库内 ${Math.max(have, 0)} 张`;
  return `<span class="pages-badge" title="${esc(tip)}" aria-label="${esc(tip)}">`
    + '<svg viewBox="0 0 16 16" aria-hidden="true">'
    + '<rect x="5.2" y="1.6" width="8.2" height="10.8" rx="1.2"/>'
    + '<path d="M3.4 4v9.2a1.2 1.2 0 0 0 1.2 1.2h6.8"/></svg>'
    + `<b>${esc(label)}</b></span>`;
}

function renderWorksGrid(works, gallery = false, netLazy = false, netEager = null) {
  const typeMap = {0: '插画', 1: '漫画', 2: '动图'};
  const eagerN = netLazy
    ? (netEager == null ? netThumbEagerCount() : Number(netEager) || 0)
    : 0;
  return `<div class="works-grid">` + works.map((w, idx) => {
    // 原网页 URL: 优先 DB 记录的 source_url (外来源归档的直达链接), 否则 pixiv 作品的确定链接
    const origUrl = w.source_url || w.pixiv_url || '';
    const thumbClass = 'thumb' + (netLazy ? ' net-lazy' : '') + r18BlurCls(w);
    const thumbUrl = netLazy ? '' : imgSrc((w.image_urls || [])[0], w);
    const lazyUrl = netLazy ? netThumbSrc(w) : '';
    const eager = netLazy && idx < eagerN && !!lazyUrl;
    const r18Unsafe = !!(w && w.is_r18 !== false && w.is_r18 !== 0);
    const netMeta = `data-net-epoch="${_netThumbEpoch}"`
      + ` data-net-r18="${r18Unsafe ? '1' : '0'}"`;
    const thumbAttrs = netLazy
      ? (eager
        ? `src="${esc(lazyUrl)}" data-net-src="${esc(lazyUrl)}" data-net-loaded="1"`
          + ` ${netMeta} decoding="async"${idx < 3 ? ' fetchpriority="high"' : ''}`
          + ` onerror="netThumbError(this)"`
        : (lazyUrl
          ? `src="${NET_THUMB_PLACEHOLDER}" data-net-src="${esc(lazyUrl)}" ${netMeta}`
            + ` onerror="netThumbError(this)"`
          : `src="${NET_THUMB_PLACEHOLDER}"`))
      : `src="${thumbUrl}" onerror="this.style.visibility='hidden'"`;
    return `
    <div class="work-card${w.file_missing ? ' is-missing' : ''}" data-key="${esc(w._key)}"${origUrl ? ` data-url="${esc(origUrl)}"` : ''} data-aid="${esc(w.artwork_id)}" data-r18="${w.is_r18 ? '1' : '0'}">
      ${gallery ? `<label class="card-sel" title="Shift+点击可范围多选"><input type="checkbox" data-key="${esc(w._key)}" ${libSelected.has(w._key) ? 'checked' : ''}></label>` : ''}
      ${pagesBadgeHtml(w)}
      ${w.file_missing
        ? `<img class="thumb" src="${imgSrc((w.image_urls || [])[0], w)}" alt=""
               title="本地文件已缺失（显示删前的缓存缩略图）"
               onerror="libThumbMissing(this)">`
        : `<img class="${thumbClass}" ${thumbAttrs} alt="">${r18FlagHtml(w)}`}
      <div class="w-body">
        ${w.file_missing ? '<div class="tag missing">⚠ 文件缺失</div>' : ''}${deletedTagHtml(w)}
        ${w.source && w.source !== 'pixiv' ? `<div class="tag">🌐 ${esc(sourceLabel(w.source))}${w.source_author ? ` · @${esc(w.source_author)}` : ''}</div>` : ''}
        <div class="w-title">${esc(w.title)}</div>
${authorCellHtml(w, gallery)}
        <div class="w-meta">${esc(typeMap[w.illust_type] || w.illust_type || '')}${w.is_r18 ? ' · R18' : ''}</div>
        <div class="w-pages" title="${esc(pageNumsTitle(w))}">${pageDetailHtml(w)}</div>
        <div class="w-file">${(w.width && w.height) ? esc(w.width + '×' + w.height) : ''}${w.file_size ? ((w.width && w.height ? ' · ' : '') + fmtSize(w.file_size)) : ''}</div>
        <div class="w-tags">${(w.tags || []).slice(0, 3).map(t => `<span class="tag">${esc(t)}</span>`).join('')}</div>
        <div class="w-link">${origUrl ? `<a class="btn ghost" target="_blank" rel="noopener" href="${esc(origUrl)}" title="打开作品原网页">🔗 原网页</a>` : ''}</div>
        <div class="w-path${w.local_path ? '' : ' none'}" title="${esc(w.local_path || '无本地文件')}"
             ${w.local_path ? `onclick="openFolder('${esc(w.artwork_id)}')" data-aid="${esc(w.artwork_id)}"` : ''}>
          ${w.local_path ? `📁 ${esc(w.local_path)}` : '📁 无本地文件'}
        </div>
        <div class="w-actions${gallery ? ' has-icons' : ''}">
          ${cartActionHtml(w)}
          ${gallery ? `<div class="w-icon-grid">${onlyThisWorkBtnHtml(w)}<button class="btn ghost icon-btn" title="设为桌面壁纸（先选页）" onclick="openWallPicker('${esc(w.artwork_id)}')">🖼️</button><button class="btn ghost icon-btn" title="编辑" onclick="openLibEdit('${esc(w.artwork_id)}')">✏️</button>
          <button class="btn danger icon-btn" title="删除" onclick="libDeleteOne('${esc(w.artwork_id)}')">🗑️</button></div>` : `<button class="btn ghost" title="跳转到该作者（搜索作者）" onclick="jumpAuthor('${esc(w.author_id)}')">👤</button>`}
        </div>
      </div>
    </div>`;
  }).join('') + `</div>`;
}

// 「某页是否附加页」的统一判据 —— 一律走**位置**，不看当初的记录 (
// 删页 + 随意调序后曾出现显示错乱)。原网页只有 0..total_pages-1 这几页，超出的才是附加页；
// `pages.origin` 只是"这张图当初从哪来"的痕迹，而页号会被调序/填空位换来换去 —— 拿它当
// 显示判据就会出现「p1*（附加）」这种一看就不对的标记（真实用例：94992683 原 2 页却把 p1
// 标成附加、114518913 原 2 页却把 p2 标成原网页页）。页数未知(外来源作品)时才退回看 origin。
function pageIsExtra(w, p) {
  if (!p) return false;
  const tp = Number((w && (w.total_pages || w.page_count)) || 0);
  if (tp > 0 && p.page_num != null) return Number(p.page_num) >= tp;
  return p.origin === 'merged';
}

// 作品卡片「原 N 页 · 库内哪几张」行 (作品视图): 页数来自元数据, 库内页码来自 pages 清单。
// 附加页 = 超出原网页页数的那几张 (按页号位置判定, 见 pageIsExtra) → 页码后打 * 标出。
function pageDetailHtml(w) {
  const total = (w.page_count != null && w.page_count !== '') ? w.page_count : (w.total_pages != null ? w.total_pages : null);
  const pages = (w.pages || []).slice().sort((a, b) => a.page_num - b.page_num);
  const totalTxt = total != null ? `原 ${total} 页` : '页数未知';
  if (!pages.length) return `${totalTxt} · 库内 0 张`;
  const cap = pages.length > 12;
  const mergedCnt = pages.filter(p => pageIsExtra(w, p)).length;
  const nums = pages.slice(0, 12).map(p => 'p' + p.page_num + (pageIsExtra(w, p) ? '*' : '')).join(', ') +
    (cap ? ' …' : '') + (mergedCnt ? `（${mergedCnt} 附加）` : '');
  return `${totalTxt} · 库内 ${nums}`;
}
function pageNumsTitle(w) {
  const pages = (w.pages || []);
  const nums = pages.map(p => 'p' + p.page_num + (pageIsExtra(w, p) ? '* 合并附加' : '')).join(', ');
  return pages.length ? `库内页: ${nums}` : '库内暂无图片';
}

// 作品卡/行上的「👁️ 仅查看该作品」按钮 (图库页专用)
function onlyThisWorkBtnHtml(w) {
  const on = libOnlyAid === String(w.artwork_id);
  return `<button class="btn ghost icon-btn${on ? ' active' : ''}"
    title="仅查看该作品：筛选结果只显示这个作品，并自动切换为图片视图平铺展示（顶部可一键撤销，回到作品视图并定位到这里）"
    onclick="libOnlyThisWork('${esc(w.artwork_id)}')">👁️</button>`;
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
    onclick="${gallery ? 'authorClickLib' : 'authorClick'}('${esc(w.author_id)}', event)"
    ${isPixiv ? `ondblclick="authorDblClick('${esc(w.author_id)}', event)"` : ''}>${txt}${stTag}</div>`;
}

// 作者名单击 → 跳「搜索作者」并查询 (延迟以区分双击, 双击不触发搜索)
window.authorClick = function (authorId, e) {
  if (e) e.stopPropagation();
  if (_authorClickTimer) { clearTimeout(_authorClickTimer); _authorClickTimer = null; }
  _authorClickTimer = setTimeout(() => { _authorClickTimer = null; jumpAuthor(authorId); }, 260);
};
// 图库里的作者名单击 → 在图库中筛选该作者 (名字先取出来: 延时后 e.currentTarget 已失效)
window.authorClickLib = function (authorId, e) {
  if (e) e.stopPropagation();
  const nm = (e && e.currentTarget && e.currentTarget.dataset)
    ? (e.currentTarget.dataset.name || '') : '';
  if (_authorClickTimer) { clearTimeout(_authorClickTimer); _authorClickTimer = null; }
  _authorClickTimer = setTimeout(() => {
    _authorClickTimer = null;
    libFilterByAuthor(authorId, nm);
  }, 260);
};
// 作者名双击 → 直接打开 pixiv 作者主页 (仅当作者有 pixiv PID 时绑定此事件)
window.authorDblClick = function (authorId, e) {
  if (e) e.stopPropagation();
  if (_authorClickTimer) { clearTimeout(_authorClickTimer); _authorClickTimer = null; }
  window.open('https://www.pixiv.net/users/' + authorId, '_blank');
};

function jumpAuthor(authorId) {
  authorDetailBack = null;   // 从别处直接跳作者页 → 没有「关键词结果」可返回
  $('#search-input').value = authorId;
  // 跳到「搜索」主标签页 (否则在图库页点击只在隐藏的搜索页执行, 用户看不到反应)
  switchTab('search');
  // 跳到「搜索作者」子页并查该作者 (给出明确跳转动作, 强制重新查询)
  searchScope = 'author';
  $$('.sstab[data-scope]').forEach(b => b.classList.toggle('active', b.dataset.scope === 'author'));
  doSearch(authorId);
}

// 📚 查看该作者库内的图片:
//   以前点作者名是跳「查询」页去 pixiv 搜 —— 但常看的往往是自己库里存了什么。
//   现在改成: 切到图库页 + 按该作者精确筛选, 并清掉会挡住其作品的筛选条件。
//   第二参传元素(this, 读 data-name) 或直接传名字字符串 —— 名字里的引号走 data 属性, 不会破坏 onclick。
window.libFilterByAuthor = function (authorId, elOrName) {
  const aid = String(authorId || '').trim();
  if (!aid) return;
  const label = (typeof elOrName === 'string'
    ? elOrName.trim()
    : ((elOrName && elOrName.dataset && elOrName.dataset.name) || '').trim()) || aid;
  switchTab('library');
  libFilters.author = aid;
  libFilters.authors = [];
  libFilters.missing = false;
  libFilters.missingMode = '';
  libFilters.source = ''; libFilters.type = ''; libFilters.tag = ''; libFilters.ai = '';
  const anomalySel = $('#lib-f-anomaly');
  if (anomalySel) anomalySel.value = '';
  ['#lib-f-source', '#lib-f-type', '#lib-f-ai']
    .forEach(id => { const el2 = $(id); if (el2) el2.value = ''; });
  // 清空搜索框 + 标签框, 并把作者框回填成这位作者 —— 全部走 combo 自己的方法,
  // **不能派发假 input 事件**: input 事件是下拉面板的展开触发器, 会一并把
  // 作者/标签两个下拉框弹开 (「点作者名会自动跳出两个下拉框」)。
  if (comboTag) comboTag.clear();
  const tagEl = $('#lib-f-tag-input');
  if (tagEl) { tagEl.value = ''; if (tagEl._clearSync) tagEl._clearSync(); }
  const q = $('#lib-search-input');
  if (q) { q.value = ''; if (q._clearSync) q._clearSync(); }
  if (comboAuthor) comboAuthor.setByValue(aid, label);
  const ai = $('#lib-f-author-input');
  if (ai) { ai.value = label; if (ai._clearSync) ai._clearSync(); }
  libDataView = 'artwork';
  libSelected.clear(); _libAnchor = null;
  loadLibrary({ resetPage: true }).then(() => {
    // 库里有作品才提示"筛出来了"; 没有则如实说没有
    const items = ($('#lib-result')._lastItems || []);
    if (items.length) toast(`已在图库筛选出「${label}」的作品 ${libTotal} 个`, 'ok');
    else toast(`库里没有「${label}」的作品`, 'info');
  });
};

// 多位作者的并集筛选: 作者管理批量「查看库内作品」用; 单作者入口保持不变。
window.libFilterByAuthors = function (authorIds, label) {
  const ids = Array.from(new Set((authorIds || []).map(x => String(x || '').trim())
    .filter(Boolean)));
  if (!ids.length) return;
  switchTab('library');
  libFilters.author = '';
  libFilters.authors = ids;
  libFilters.missing = false;
  libFilters.missingMode = '';
  libFilters.source = ''; libFilters.type = ''; libFilters.tag = ''; libFilters.ai = '';
  const anomalySel = $('#lib-f-anomaly');
  if (anomalySel) anomalySel.value = '';
  ['#lib-f-source', '#lib-f-type', '#lib-f-ai']
    .forEach(id => { const el2 = $(id); if (el2) el2.value = ''; });
  if (comboTag) comboTag.clear();
  const tagEl = $('#lib-f-tag-input');
  if (tagEl) { tagEl.value = ''; if (tagEl._clearSync) tagEl._clearSync(); }
  const q = $('#lib-search-input');
  if (q) { q.value = ''; if (q._clearSync) q._clearSync(); }
  if (comboAuthor) comboAuthor.clear();
  const ai = $('#lib-f-author-input');
  if (ai) {
    ai.value = label || `已选 ${ids.length} 位作者（并集）`;
    if (ai._clearSync) ai._clearSync();
  }
  libDataView = 'artwork';
  libSelected.clear(); _libAnchor = null;
  loadLibrary({ resetPage: true }).then(() => {
    toast(`已按 ${ids.length} 位作者的作品并集筛选，共 ${libTotal} 个作品`, 'ok');
  });
};

// 加入清单后自动开始下载 (用户无需再去任务页点按钮)
async function autoStartDownload() {
  try { await api('/api/cart/download', { method: 'POST' }); } catch (e) { /* 已在跑则忽略 */ }
  refreshCart();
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
  btn.removeAttribute('onclick');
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
    btn.setAttribute('onclick', `sourceSearch('${aid}')`);
    return;
  }
  if (state === 'downloaded' || state === 'in_queue') {
    _setCartBtnDisabled(btn, cfg.text, cfg.title);
  } else {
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
    return `<button class="btn ghost cart-main" title="${cfg.title}" onclick="sourceSearch('${esc(w.artwork_id)}')">${cfg.text}</button>`;
  }
  const aid = esc(w.artwork_id);
  const click = `onclick="addArtworkToCart(${JSON.stringify(w).replace(/"/g, '&quot;')})"`;
  if (w.dl_state === 'downloaded') {
    return `<button class="btn ghost cart-main" data-cart-aid="${aid}" data-dec="1" disabled title="${CART_BTN.downloaded.title}">${CART_BTN.downloaded.text}</button>`;
  }
  if (w.dl_state === 'in_queue') {
    return `<button class="btn ghost cart-main" data-cart-aid="${aid}" data-dec="1" disabled title="${CART_BTN.in_queue.title}">${CART_BTN.in_queue.text}</button>`;
  }
  if (w.dl_state === 'partial') {
    return `<button class="btn accent cart-main" data-cart-aid="${aid}" ${click} title="${CART_BTN.partial.title}">${CART_BTN.partial.text}</button>`;
  }
  return `<button class="btn accent cart-main" data-cart-aid="${aid}" ${click} title="${CART_BTN.none.title}">${CART_BTN.none.text}</button>`;
}

// 扫描容器内带 data-cart-aid / data-cart-author 且尚未装饰的按钮, 一次批量请求回显
async function decorateCartButtons(root) {
  root = root || document;
  const wBtns = [...root.querySelectorAll('button[data-cart-aid]:not([data-dec])')];
  const aBtns = [...root.querySelectorAll('button[data-cart-author]:not([data-dec])')];
  if (!wBtns.length && !aBtns.length) return;
  wBtns.forEach(b => { b.dataset.dec = '1'; });
  aBtns.forEach(b => { b.dataset.dec = '1'; });
  const wids = [...new Set(wBtns.map(b => b.dataset.cartAid))];
  const aids = [...new Set(aBtns.map(b => b.dataset.cartAuthor))];
  let st = null;
  try {
    st = await api('/api/library/download-status?ids=' + encodeURIComponent(wids.join(','))
      + '&author_ids=' + encodeURIComponent(aids.join(',')));
  } catch (e) { return; }  // 状态回显失败不阻塞原有按钮功能
  const ws = (st && st.works) || {};
  const as = (st && st.authors) || {};
  wBtns.forEach(b => _applyWorkCartState(b, ws[b.dataset.cartAid]));
  aBtns.forEach(b => {
    if (as[b.dataset.cartAuthor] === 'in_queue') {
      _setCartBtnDisabled(b, '⏳ 已在下载列表', '该作者的「全部作品」任务已在下载列表中');
    }
  });
}

// 加入成功后就地把当前页同作品按钮置为「下载中」, 不等重新渲染
function _markAidCartState(aid, state) {
  document.querySelectorAll('button[data-cart-aid]').forEach(b => {
    if (b.dataset.cartAid === String(aid)) _applyWorkCartState(b, state);
  });
}

// 加入清单 (JSON 转义放进 onclick 由后端 JSON 编码保证安全)
window.addArtworkToCart = async function (a) {
  const body = {
    item_type: 'artwork',
    title: `#${a.artwork_id} ${a.title || ''}`,
    author_id: a.author_id || null,
    author_name: a.author_name || null,
    artwork_id: a.artwork_id,
    page_count: a.page_count || a.total_pages || 1,
  };
  try {
    const r = await api('/api/cart', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    // 后端 409 仍返回 JSON (api() 对带 body 的非 2xx 不抛异常): 明确提示, 不开任务
    if (r && r.reason === 'in_queue') { toast('⏳ 该作品已在下载列表中，无需重复添加', 'info'); return; }
    if (r && r.reason === 'already_downloaded') { toast('✓ 该作品已入库！', 'info'); return; }
    toast('已加入清单，自动开始下载 ⬇', 'ok');
    _markAidCartState(a.artwork_id, 'in_queue');
    await autoStartDownload();
  } catch (e) { toast('加入清单失败: ' + e.message, 'err'); }
};

window.addAuthorToCart = async function (a) {
  const body = {
    item_type: 'author_all',
    title: `作者主页全部: ${a.name} (${a.author_id})`,
    author_id: a.author_id,
    author_name: a.name,
  };
  try {
    const r = await api('/api/cart', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (r && r.reason === 'in_queue') { toast('⏳ 该作者的全部作品任务已在下载列表中，无需重复添加', 'info'); return; }
    toast('已加入清单，自动开始下载 ⬇', 'ok');
    document.querySelectorAll('button[data-cart-author]').forEach(b => {
      if (b.dataset.cartAuthor === String(a.author_id)) {
        _setCartBtnDisabled(b, '⏳ 已在下载列表', '该作者的「全部作品」任务已在下载列表中');
      }
    });
    await autoStartDownload();
  } catch (e) { toast('加入清单失败: ' + e.message, 'err'); }
};

// ============ 下载任务 (独立页) ============
let cartRunning = false;
let cartItems = [];          // 最近一次 /api/cart 全量
let taskFilter = 'all';      // all | running | done | failed
let taskShowThumb = true;
let taskOrderDesc = true;    // true=时间倒序(新在前)

function statusGroup(s) {
  if (s === 'done' || s === 'ok') return 'done';
  if (s === 'failed') return 'failed';
  return 'running';          // pending(待下载)/running(进行中) 都算未完成
}

function fmtTime(iso) {
  if (!iso) return '';
  return String(iso).replace('T', ' ').slice(0, 19).replace(/-/g, '/');
}

async function refreshCart() {
  try {
    const r = await api('/api/cart');
    cartItems = r.items || [];
    $('#cart-badge').textContent = cartItems.length;
    $('#cart-badge').classList.toggle('hidden', cartItems.length === 0);
    renderTaskTable();
  } catch (e) { /* 忽略 */ }
}

function renderTaskTable() {
  let items = cartItems.slice();
  // 排序: 按发起时间
  items.sort((a, b) => {
    const d = (a.added_at || '') < (b.added_at || '') ? -1 : (a.added_at || '') > (b.added_at || '') ? 1 : 0;
    return taskOrderDesc ? -d : d;
  });
  // 四栏过滤
  if (taskFilter !== 'all') items = items.filter(it => statusGroup(it.status) === taskFilter);
  $('#task-total').textContent = `共 ${items.length} 条`;

  const tbody = $('#cart-table tbody');
  if (!items.length) {
    tbody.innerHTML = '<tr><td colspan="8" class="hint" style="text-align:center">' +
      (cartItems.length ? '当前分栏下没有任务。' : '任务列表是空的，先去「查询」页点「⬇ 下载」吧。') + '</td></tr>';
    return;
  }
  tbody.innerHTML = items.map(it => {
    const thumb = taskShowThumb && (it.thumb_url || (it.artwork_id ? 1 : 0))
      ? `<img class="thumb-sm" src="${it.thumb_url ? imgSrc(it.thumb_url, it) : ''}" alt="" onerror="this.style.visibility='hidden'">`
      : `<div class="thumb-sm placeholder">${esc((it.title || '?')[0]) || ''}</div>`;
    return `
      <tr id="cart-row-${it.id}">
        <td class="cell-thumb">${thumb}</td>
        <td class="task-title">${esc(it.title || '(未命名任务)')}</td>
        <td class="task-author">${esc(it.author_name || '—')}</td>
        <td>${esc(it.item_type === 'artwork' ? '作品' : it.item_type === 'author_all' ? '作者全部' : it.item_type)}</td>
        <td class="cell-progress${it.error_note ? ' has-note' : ''}" id="cart-prog-${it.id}">${progressCell(it.id, it.status, it.error_note)}</td>
        <td class="cell-status">${statusTag(it.status)}</td>
        <td class="mono">${fmtTime(it.added_at)}</td>
        <td class="cell-ops">
          ${it.status === 'failed' ? `<button class="btn ghost" style="padding:4px 8px;font-size:12px" onclick="retryCartItem(${it.id})">↻</button>` : ''}
          <button class="btn danger" style="padding:4px 8px;font-size:12px" onclick="removeCartItem(${it.id})">🗑️</button>
        </td>
      </tr>`;
  }).join('');
}

function itemNoteHtml(label, note, cls) {
  // 下载队列行保留失败/部分失败详情 (含「旧图尚未恢复」与备份路径), 点「详情」展开。
  return `<details class="cart-note ${cls}"><summary>${label}`
    + `<span class="cart-note-hint">详情</span></summary>`
    + `<div class="cart-note-body">${esc(note)}</div></details>`;
}

function progressCell(itemId, status, note) {
  if (status === 'done') return note ? itemNoteHtml('✓ 完成', note, 'done') : '✓ 完成';
  if (status === 'failed') return note ? itemNoteHtml('✖ 失败', note, 'failed') : '✖ 失败';
  if (status === 'running') return `<span style="color:var(--accent)">进行中…</span>`;
  return '—';
}

function updateOverallProgress(cur, total, status) {
  const wrap = $('#dl-progress-wrap');
  wrap.classList.remove('hidden');
  const pct = total ? Math.round(cur / total * 100) : 0;
  $('#dl-progress-bar').innerHTML = `<div style="width:${pct}%"></div>`;
  $('#dl-progress-text').textContent = `${cur}/${total} ${status || ''}`;
  if (total && cur >= total) {
    setTimeout(() => { wrap.classList.add('hidden'); refreshCart(); }, 2500);
  }
}

function updateItemProgress(itemId, cur, total, status) {
  const cell = $('#cart-prog-' + itemId);
  if (!cell) return;
  const s = String(status == null ? '' : status);
  // 最终结果带详情: "失败：<详情>" / "完成：<部分页失败详情>" —— 行内可展开。
  const detail = /^(?:失败|完成)：/.test(s) ? s.slice(3) : '';
  if (detail) {
    const failed = s.startsWith('失败');
    cell.classList.add('has-note');
    cell.innerHTML = itemNoteHtml(failed ? '✖ 失败' : '✓ 完成', detail,
                                  failed ? 'failed' : 'done');
  } else {
    cell.classList.remove('has-note');
    if (s === '完成' || s === 'ok' || s === 'done') cell.textContent = '✓ 完成';
    else if (s === '失败' || s === 'failed') cell.textContent = '✖ 失败';
    else {
      // 纯阶段信号 (如「正在合成动图」) 不伪造百分比, 用与共用进度一致的流动样式呈现
      if (/^正在/.test(s)) {
        cell.innerHTML = '<div class="cart-flow"><div class="op-track flow">'
          + '<div class="op-fill"></div></div><span>' + esc(s) + '</span></div>';
      } else {
        const pct = total ? Math.round(cur / total * 100) : 0;
        cell.textContent = `${pct}% (${cur}/${total}) ${s}`;
      }
    }
  }
  // 同步更新状态列
  const row = $('#cart-row-' + itemId);
  if (row) {
    const st = row.querySelector('.tag-state');
    if (st) {
      if (s === '完成' || s === 'ok' || s === 'done' || s.startsWith('完成：')) {
        st.className = 'tag-state done'; st.textContent = '✓ 完成';
      } else if (s === '失败' || s === 'failed' || s.startsWith('失败：')) {
        st.className = 'tag-state failed'; st.textContent = '✖ 失败';
      } else {
        st.className = 'tag-state running'; st.textContent = '进行中';
      }
    }
  }
}

window.removeCartItem = async function (id) {
  try {
    await api('/api/cart/' + id, { method: 'DELETE' });
    refreshCart();
  } catch (e) { toast('删除失败', 'err'); }
};

// 单条重试 (失败任务)
window.retryCartItem = async function (id) {
  try {
    await api('/api/cart/' + id + '/retry', { method: 'POST' });
    toast('已重新提交任务 #' + id, 'ok');
    refreshCart();
    cartRunning = true;
    $('#dl-run').disabled = true;
    $('#dl-stop').disabled = false;
  } catch (e) { toast('重试失败: ' + e.message, 'err'); }
};

// 重试全部失败任务
async function retryFailedTasks() {
  try {
    const r = await api('/api/cart/retry-failed', { method: 'POST' });
    toast(`已将 ${r.resetted ?? 0} 个失败任务重置并重跑`, 'ok');
    await refreshCart();
    if (r.resetted) {
      cartRunning = true; $('#dl-run').disabled = true; $('#dl-stop').disabled = false;
    }
  } catch (e) { toast('重试失败: ' + e.message, 'err'); }
}

// 清空下载任务: 清哪一栏 = 看当前筛选 (全部/进行中/完成/失败), 与筛选栏共用一套语义。
// 四个 scope 与后端 queue_clear_scope 一一对应; 文案里的「未完成」= pending+running。
// 清掉的行**真的不会被下载** (后端: 每项开跑前认领 + 正在跑的逐页回查) —— 所以文案是
// 「会中止」而不是「不会停下」(清空进行中就该等于撤销该次操作)。
const TASK_CLEAR_SCOPE = {
  all: { label: '全部', warn: true },
  running: { label: '未完成', warn: true },
  done: { label: '已完成', warn: false },
  failed: { label: '失败', warn: false },
};
let _taskClearBusy = false;

async function clearTasks() {
  if (_taskClearBusy) { toast('正在清空任务，请稍候', 'info'); return; }
  const f = TASK_CLEAR_SCOPE[taskFilter] ? taskFilter : 'all';
  const cfg = TASK_CLEAR_SCOPE[f];
  const n = cartItems.filter(it => f === 'all' || statusGroup(it.status) === f).length;
  if (!n) { toast(`当前分栏下没有可清空的任务`, 'info'); return; }
  let msg = `确认清空「${cfg.label}」的 ${n} 条任务记录？`;
  if (cfg.warn) {
    msg += '\n\n正在下载的任务会被中止（已下好的页保留在图库，以后可以补下）。';
  }
  if (!confirm(msg)) return;
  _taskClearBusy = true;
  try {
    const r = await api('/api/cart/clear', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: f }),
    });
    toast(`已清空 ${r.removed ?? 0} 条${cfg.label}任务`, 'ok');
    refreshCart();
  } catch (e) { toast('清空失败: ' + e.message, 'err'); }
  finally { _taskClearBusy = false; }
}

function setTaskFilter(f) {
  taskFilter = f;
  $$('#task-filters .filter-btn').forEach(b => b.classList.toggle('active', b.dataset.f === f));
  renderTaskTable();
}

function toggleTaskThumb() {
  taskShowThumb = $('#task-show-thumb').classList.contains('active');
  renderTaskTable();
}

function toggleTaskOrder() {
  taskOrderDesc = !taskOrderDesc;
  $('#task-order').textContent = taskOrderDesc ? '↓ 时间倒序' : '↑ 时间正序';
  renderTaskTable();
}

async function runDownload() {
  if (cartRunning) return;
  // 危险策略: 强制重下覆盖本地 → 先弹窗确认
  const stratEl = $('#dl-strategy');
  const strategy = stratEl && stratEl.value === 'overwrite' ? 'overwrite' : 'only_new';
  if (strategy === 'overwrite') {
    const okUrl = confirm('⚠ 强制重下覆盖：将重新下载队列中全部作品的原图，' +
      '覆盖本地同名文件（原图内容以 pixiv 当前版本为准，本地旧版本将丢失）。\n\n确定要继续吗？');
    if (!okUrl) return;
  }
  cartRunning = true;
  $('#dl-run').disabled = true;
  $('#dl-stop').disabled = false;
  try {
    await api('/api/cart/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ strategy }),
    });
  } catch (e) { toast('启动下载失败: ' + e.message, 'err'); }
}

async function stopTasks() {
  try {
    await api('/api/tasks/stop', { method: 'POST' });
    toast('已发送停止指令', 'ok');
  } catch (e) { /* 忽略 */ }
}

// 下载结束后恢复按钮状态 (轮询购物车状态)
setInterval(() => {
  if (!cartRunning) return;
  api('/api/cart').then(r => {
    const rows = r.items || [];
    const allDone = rows.every(it => it.status === 'done' || it.status === 'failed');
    if (allDone && rows.length) {
      cartRunning = false;
      $('#dl-run').disabled = false;
      $('#dl-stop').disabled = true;
      refreshCart();
    }
  }).catch(() => {});
}, 2000);

// ============ 图库 ============
async function loadStats() {
  try {
    const s = await api('/api/library/stats');
    $('#lib-stats').innerHTML = `
      <div class="stat-card"><div class="num">${s.total_artworks ?? 0}</div><div class="lbl">作品</div></div>
      <div class="stat-card"><div class="num">${s.total_pages ?? 0}</div><div class="lbl">图片页</div></div>
      <div class="stat-card"><div class="num">${s.total_authors ?? 0}</div><div class="lbl">画师</div></div>
      <div class="stat-card"><div class="num">${fmtSize(s.disk_size_bytes)}</div><div class="lbl">磁盘占用</div></div>`;
    const miss = s.missing_metadata ?? 0;
    const hint = $('#lib-missing-hint');
    if (miss > 0) {
      hint.style.display = '';
      hint.textContent = `⚠ 有 ${miss} 个作品缺标题/标签/缩略图，点【🩺 一键自检】联网补齐（需已登录）。`;
    } else {
      hint.style.display = 'none';
    }
  } catch (e) {
    $('#lib-stats').innerHTML = '<div class="hint">统计读取失败。</div>';
  }
}

let libView = 'grid';            // 图库视图模式: grid 网格 / list 列表
let libDataView = 'artwork';     // 图库数据粒度: artwork 作品视图(一个作品一卡) / image 图片视图(一张图一卡)
let libSelected = new Set();     // 批量选中项的主键: 作品视图=作品ID; 图片视图=「作品ID|页码」(一张图一项)
// 图库默认只显示非 R18 (r18='0'), 需看全部/仅 R18 时可手动切换下拉 (安全模式无关, 始终生效)
// 默认排序 sort='updated' (按修改时间): 刚入库(pages 变动会 bump updated_at)或刚改动的作品都排最前
let libFilters = { q: '', type: '', status: '', source: '', r18: '0', ai: '', author: '', authors: [], tag: '', tagCategory: '', missing: false, missingMode: '', sort: 'updated', order: 'desc' };
let libPage = 1;                 // 图库当前页码 (从 1 起)
const LIB_PAGE_SIZE = 60;        // 每页固定张数 (网格/列表)
let libCounts = { artworks: 0, images: 0 };
const libSelectionData = new Map();
let libTotal = 0, libPages = 0;  // 当前筛选下的总条数/总页数 (供分页栏)
// 「仅查看该作品」特殊筛选  精确 ID 过滤 + 图片视图平铺, 可整体撤销
let libOnlyAid = null;           // 当前正在单独查看的作品 ID (null=未启用)
let libOnlyPrev = null;          // 启用前的快照 (筛选/视图/页码/搜索词/滚动位置), 撤销时还原
let safemode = true;             // 安全模式: 未确认前按开启保护; 仅 /api/safemode 明确 false 才放行
// 刚切到开启、还没拿到「当前启用状态」的分级时的过渡态: 所有壁纸缩略图/预览先占位。
let safemodePending = false;
let ingestAutoPng = false;       // 入库时自动转为 PNG (从 /api/ingest 加载, 默认关闭)

// 非 pixiv 来源的显示名 (source 存英文键, 界面显示中文/站点名)。
// 「未知来源」固定排最后: 图库/作者管理筛选下拉重建时也保持它在底部。
const SOURCE_PRESETS = [['pixiv', 'pixiv'], ['danbooru', 'danbooru'], ['twitter', 'X（推特）'],
                        ['bilibili', 'bilibili'], ['ggac', 'GGAC'], ['artstation', 'ArtStation'],
                        ['deviantart', 'DeviantArt'], ['niconico', 'Nico静画'],
                        ['skeb', 'Skeb 约稿'],
                        ['yandere', 'yande.re'], ['konachan', 'Konachan'], ['gelbooru', 'Gelbooru'],
                        ['sankaku', 'Sankaku'], ['other', '未知来源']];
// 反搜命中站点徽标 (与数据库 source 键一致)
const SITE_BADGE = { pixiv: 'Pixiv', twitter: 'Twitter（X）', artstation: 'ArtStation',
                     deviantart: 'DeviantArt', danbooru: 'Danbooru', niconico: 'Nico静画',
                     skeb: 'Skeb',
                     yandere: 'yande.re', konachan: 'Konachan', gelbooru: 'Gelbooru',
                     sankaku: 'Sankaku', safebooru: 'Safebooru',
                     zerochan: 'Zerochan', animepictures: 'Anime-Pictures', drawr: 'drawr',
                     shutterstock: 'Shutterstock', mangadex: 'MangaDex', fakku: 'FAKKU',
                     kemono: 'Kemono', nhentai: 'nHentai', ehentai: 'E-Hentai', bcy: 'bcy.net',
                     medibang: 'MediBang', portalgraphics: 'PortalGraphics', madokami: 'Madokami',
                     doujinshi: 'DoujinshiDB', '2dmarket': '2D-Market' };
const SOURCE_LABELS = Object.fromEntries(SOURCE_PRESETS);
function sourceLabel(s) { return SOURCE_LABELS[s] || s || '未知来源'; }
// 自定义来源 (localStorage 持久化, 编辑/批量弹窗的「＋ 自定义」选择后追加到这里, 可在来源管理删除)
function customSources() {
  try { return JSON.parse(localStorage.getItem('custom_sources') || '[]'); } catch (e) { return []; }
}
// 被「来源管理」隐藏的预设来源键 (只影响下拉显示, 不影响作品数据)
function hiddenSourceSet() {
  try { return new Set(JSON.parse(localStorage.getItem('hidden_sources') || '[]')); } catch (e) { return new Set(); }
}
// 编辑/批量弹窗共用的来源下拉选项: 预设(可隐藏, 去 other) + 自定义 + 「未知来源(other)」固定置底 + 动作项
function sourceOptions(cur) {
  const hidden = hiddenSourceSet();
  // 当前作品正在用的来源即使被隐藏也保留并选中, 防止保存时误改成别的来源
  const presets = SOURCE_PRESETS.filter(([v]) => v !== 'other' && (!hidden.has(v) || v === cur));
  const custom = customSources().filter(s => !hidden.has(s) || s === cur);
  let html = presets.concat(custom.map(s => [s, s])).map(([v, t]) =>
    `<option value="${esq(v)}" ${cur === v ? 'selected' : ''}>${esc(t)}</option>`).join('');
  // 「未知来源」固定排在最底部 (所有真实来源之后), 与筛选下拉口径一致
  html += `<option value="other" ${cur === 'other' ? 'selected' : ''}>未知来源</option>`;
  html += `<option value="__custom__">＋ 自定义来源…</option>`;
  html += `<option value="__manage__">管理来源…</option>`;
  return html;
}
function esq(s) { return String(s == null ? '' : s).replace(/"/g, '&quot;'); }
// 下拉选中「＋ 自定义来源…」→ 弹窗输入新来源名, 记住后回填; 「管理来源…」→ 打开来源管理
async function onSourceCustom(selectEl) {
  const v = selectEl.value;
  if (v === '__manage__') {
    openSourceManager();
    selectEl.value = selectEl.dataset.prev || '';
    return;
  }
  if (v !== '__custom__') return;
  const name = prompt('输入新来源名（英文关键词，如 deviantart / artstation）：', '');
  if (name && name.trim()) {
    const s = name.trim();
    const list = customSources();
    if (!list.includes(s)) { list.push(s); localStorage.setItem('custom_sources', JSON.stringify(list)); }
    setTimeout(() => { selectEl.innerHTML = sourceOptions(s); selectEl.value = s; }, 0);
  } else {
    selectEl.value = '';
  }
}

// ---- 来源管理: 删除自定义来源 / 隐藏-显示预设来源 (下拉即时生效, 不碰作品数据) ----
function openSrcModal(title, bodyHtml) {
  $('#src-modal-title').textContent = title;
  $('#src-modal-body').innerHTML = bodyHtml;
  $('#src-modal').style.display = '';
}
function closeSrcModal() { $('#src-modal').style.display = 'none'; }

async function openSourceManager() {
  if (!facetData.sources) { try { await loadLibFacets(); } catch (e) { /* ignore */ } }
  const custom = customSources();
  const hidden = hiddenSourceSet();
  const customRows = custom.length
    ? custom.map(s => `<tr><td>${esc(sourceLabel(s))}</td><td class="mono">${esc(s)}</td>
        <td><button class="btn mini danger" onclick="deleteCustomSource('${esq(s)}')">🗑️ 删除</button></td></tr>`).join('')
    : '<tr><td colspan="3" class="hint">暂无自定义来源（编辑弹窗选「＋ 自定义来源…」添加，这里可删除）</td></tr>';
  const presetRows = SOURCE_PRESETS.filter(([v]) => v !== 'other').map(([v, t]) => {
    const h = hidden.has(v);
    return `<tr><td>${esc(t)}</td><td class="mono">${esc(v)}</td>
      <td><button class="btn mini ${h ? '' : 'active'}" onclick="toggleHiddenSource('${esq(v)}')">${h ? '👁 显示' : '🙈 隐藏'}</button></td></tr>`;
  }).join('');
  const dbRows = (facetData.sources || []).map(s =>
    `<tr><td>${esc(sourceLabel(s))}</td><td class="mono">${esc(s)}</td>
      <td class="hint">${s === 'other' ? '未知来源 · 固定置底' : '来自作品数据'}</td></tr>`).join('');
  openSrcModal('来源管理', `
    <div class="hint">自定义来源可删除；预设来源可隐藏（只收进下拉，作品数据不动）。</div>
    <div class="tidy-table-wrap"><table class="table">
      <thead><tr><th>自定义来源（可删）</th><th>键</th><th></th></tr></thead><tbody>${customRows}</tbody></table></div>
    <div class="tidy-table-wrap"><table class="table">
      <thead><tr><th>预设来源（可隐藏）</th><th>键</th><th></th></tr></thead><tbody>${presetRows}</tbody></table></div>
    <div class="tidy-table-wrap"><table class="table">
      <thead><tr><th>库内实际使用来源（只读）</th><th>键</th><th></th></tr></thead><tbody>${dbRows || '<tr><td colspan="3" class="hint">暂无</td></tr>'}</tbody></table></div>
    <div class="modal-actions"><button class="btn ghost" onclick="closeSrcModal()">关闭</button></div>`);
}

// 删除自定义来源
function deleteCustomSource(key) {
  const list = customSources().filter(s => s !== key);
  localStorage.setItem('custom_sources', JSON.stringify(list));
  rebuildSourceFilters(facetData.sources || []);
  openSourceManager();   // 刷新管理弹窗
}
// 隐藏/显示预设来源
function toggleHiddenSource(key) {
  const set = hiddenSourceSet();
  if (set.has(key)) set.delete(key); else set.add(key);
  localStorage.setItem('hidden_sources', JSON.stringify([...set]));
  rebuildSourceFilters(facetData.sources || []);
  openSourceManager();
}

// 图片视图卡片用 _key=作品|页码 定位 (同一作品多张页也能精确点开对应大图)
function _libMarkKeys(items) {
  items.forEach(it => {
    it._key = libDataView === 'image'
      ? String(it.artwork_id) + '|' + (it.page_num == null ? 0 : it.page_num)
      : String(it.artwork_id);
  });
  return items;
}

function renderLibrary(items) {
  $('#lib-result')._lastItems = _libMarkKeys(items);
  // 设壁纸的选页弹窗要用原始 items (页清单/缩略图/尺寸都在里面)
  $('#lib-result')._rawItems = items;
  $('#lib-result').innerHTML = renderLibraryInner(items);
  decorateCartButtons($('#lib-result'));
}

function renderLibraryInner(items) {
  if (!items.length) return '<div class="hint">图库中没有匹配项。</div>';
  if (libDataView === 'image') {
    return libView === 'list' ? renderImageList(items) : renderImageGrid(items);
  }
  return libView === 'list' ? renderWorksList(items, true) : renderWorksGrid(items, true);
}

// ---- 图片视图: 库里所有图片逐张列出 (每页一张卡) ----
function renderImageGrid(items) {
  const typeMap = {0: '插画', 1: '漫画', 2: '动图'};
  return `<div class="works-grid">` + items.map(w => {
    // 原网页 URL (按所属作品): 外来源用 DB 记录的 source_url, pixiv 用确定链接
    const origUrl = w.source_url || w.pixiv_url || '';
    return `
    <div class="work-card${w.file_missing ? ' is-missing' : ''}" data-key="${esc(w._key)}">
      <label class="card-sel" title="选中这张图片（Shift+点击范围多选）"><input type="checkbox" data-key="${esc(w._key)}" ${libSelected.has(w._key) ? 'checked' : ''}></label>
      ${w.file_missing
        ? `<img class="thumb" src="${imgSrc((w.image_urls || [])[0], w)}" alt=""
               title="本地文件已缺失（显示删前的缓存缩略图）"
               onerror="libThumbMissing(this)">`
        : `<img class="thumb${r18BlurCls(w)}" src="${imgSrc((w.image_urls || [])[0], w)}" alt=""
               onerror="this.style.visibility='hidden'">${r18FlagHtml(w)}`}
      <div class="w-body">
        ${w.file_missing ? '<div class="tag missing">⚠ 文件缺失</div>' : ''}${deletedTagHtml(w)}
        ${w.source && w.source !== 'pixiv' ? `<div class="tag">🌐 ${esc(sourceLabel(w.source))}${w.source_author ? ` · @${esc(w.source_author)}` : ''}</div>` : ''}
        <div class="w-title" title="${esc(w.title)}">${esc(w.title)}</div>
${authorCellHtml(w, true)}
        <div class="w-meta">p${esc(w.page_num)} · ${esc(typeMap[w.illust_type] || w.illust_type || '')}${w.is_r18 ? ' · R18' : ''}</div>
        <div class="w-file">${(w.width && w.height) ? esc(w.width + '×' + w.height) : ''}${w.file_size ? ((w.width && w.height ? ' · ' : '') + fmtSize(w.file_size)) : ''}</div>
        <div class="w-link">${origUrl ? `<a class="btn ghost" target="_blank" rel="noopener" href="${esc(origUrl)}" title="打开作品原网页">🔗 原网页</a>` : ''}</div>
        <div class="w-path${w.local_path ? '' : ' none'}" title="${esc(w.local_path || '无本地文件')}"
             ${w.local_path ? `onclick="openFolder('${esc(w.artwork_id)}')" data-aid="${esc(w.artwork_id)}"` : ''}>
          ${w.local_path ? `📁 ${esc(w.local_path)}` : '📁 无本地文件'}
        </div>
        <div class="w-actions">
          ${cartActionHtml(w)}
          <button class="btn ghost icon-btn" title="设为桌面壁纸" onclick="setWallpaperAs('${esc(w.artwork_id)}', ${Number(w.page_num) || 0}, this)">🖼️</button>
          <button class="btn danger icon-btn" title="删除这张图片" onclick="libDeletePage('${esc(w.artwork_id)}', ${Number(w.page_num) || 0})">🗑️</button>
          <button class="btn ghost icon-btn" title="跳转到该作者（搜索作者）" onclick="jumpAuthor('${esc(w.author_id)}')">👤</button>
        </div>
      </div>
    </div>`;
  }).join('') + `</div>`;
}

function renderImageList(items) {
  const typeMap = {0: '插画', 1: '漫画', 2: '动图'};
  return `<div class="table-wrap"><table class="table lib-list"><thead><tr>
    <th></th><th>作品ID</th><th>页码</th><th>标题</th><th>作者</th><th>类型</th><th>文件</th><th>R18</th><th>路径</th><th>操作</th>
  </tr></thead><tbody>` + items.map(w => `
    <tr class="${w.file_missing ? 'is-missing' : ''}" data-key="${esc(w._key)}">
      <td class="cell-thumb">
        <label class="card-sel" title="选中这张图片（Shift+点击范围多选）"><input type="checkbox" data-key="${esc(w._key)}" ${libSelected.has(w._key) ? 'checked' : ''}></label>
        ${w.file_missing
          ? `<img class="thumb" src="${imgSrc((w.image_urls || [])[0], w)}" alt="" onerror="libThumbMissing(this)">`
          : `<img class="thumb${r18BlurCls(w)}" src="${imgSrc((w.image_urls || [])[0], w)}" alt="" onerror="this.style.visibility='hidden'">`}
      </td>
      <td class="mono" data-label="作品ID">${esc(w.artwork_id)}</td>
      <td data-label="页码">p${esc(w.page_num)}</td>
      <td class="w-title">${w.source && w.source !== 'pixiv' ? `<span class="tag src-tag">${esc(sourceLabel(w.source))}</span> ` : ''}${w.deleted ? '<span class="tag deleted" title="作品页已确认失效">🗑️ 已失效</span> ' : ''}${esc(w.title)}</td>
      <td class="w-author" data-label="作者">${authorCellHtml(w, true)}</td>
      <td data-label="类型">${esc(typeMap[w.illust_type] || w.illust_type || '')}</td>
      <td class="cell-file" data-label="文件">${(w.width && w.height) ? esc(w.width + '×' + w.height) : ''}${w.file_size ? ((w.width && w.height ? ' · ' : '') + fmtSize(w.file_size)) : ''}</td>
      <td data-label="R18">${w.is_r18 ? '<span class="tag r18">R-18</span>' : ''}</td>
      <td class="cell-path${w.local_path ? '' : ' none'}" data-label="路径" title="${esc(w.local_path || '无本地文件')}"
          ${w.local_path ? `onclick="openFolder('${esc(w.artwork_id)}')"` : ''}>
        ${w.local_path ? '📁 ' + esc(w.local_path) : '—'}
      </td>
      <td class="cell-ops">
        ${(w.source_url || w.pixiv_url) ? `<a class="btn ghost" style="padding:4px 8px;font-size:12px" target="_blank" rel="noopener" href="${esc(w.source_url || w.pixiv_url)}" title="打开作品原网页">🔗</a>` : ''}
        ${canRedownload(w)
          ? `<button class="btn accent" style="padding:4px 8px;font-size:12px" data-cart-aid="${esc(w.artwork_id)}" onclick="addArtworkToCart(${JSON.stringify(w).replace(/"/g, '&quot;')})">➕ 加入清单</button>`
          : `<button class="btn ghost" style="padding:4px 8px;font-size:12px" title="有 URL 直接归类站点；无 URL 自动反搜" onclick="sourceSearch('${esc(w.artwork_id)}')">🔎 搜索来源</button>`}
        <button class="btn danger" style="padding:4px 8px;font-size:12px" title="删除这张图片" onclick="libDeletePage('${esc(w.artwork_id)}', ${Number(w.page_num) || 0})">🗑️</button>
        <button class="btn ghost" style="padding:4px 8px;font-size:12px" onclick="jumpAuthor('${esc(w.author_id)}')">👤</button>
      </td>
    </tr>`).join('') + `</tbody></table></div>`;
}

function setLibView(view) {
  libView = view;
  $$('#lib-view-toggle .view-btn').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  const items = $('#lib-result')._lastItems;
  if (items) {
    // 与 libDataView 联动的正确渲染 (图片视图也走 renderImageGrid/List, 不再误渲染成作品卡)
    $('#lib-result').innerHTML = renderLibraryInner(items);
    decorateCartButtons($('#lib-result'));
  }
}

// 作品/图片 数据粒度切换 (重新请求, 回第 1 页)
function setLibDataView(view) {
  if (view === libDataView) return;
  libDataView = view;
  // 两视图选中粒度不同 (作品 vs 单张图片), 切换时清空, 避免主键语义串味导致误删
  libSelected.clear();
  _libAnchor = null;
  $$('#lib-data-toggle .view-btn').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  loadLibrary();
}

// 图片视图选中项主键 = "作品ID|页码" → 拆成 delete-pages 接口参数
function parsePageKey(k) {
  const s = String(k);
  const i = s.lastIndexOf('|');
  return { artwork_id: s.slice(0, i), page_num: parseInt(s.slice(i + 1), 10) || 0 };
}

function renderWorksList(works, gallery = false) {
  const typeMap = {0: '插画', 1: '漫画', 2: '动图'};
  return `<div class="table-wrap"><table class="table lib-list"><thead><tr>
    <th></th><th>ID</th><th>标题</th><th>作者</th><th>类型</th><th>页数</th><th>文件</th><th>R18</th><th>标签</th><th>路径</th><th>操作</th>
  </tr></thead><tbody>` + works.map(w => {
    const origUrl = w.source_url || w.pixiv_url || '';
    return `
    <tr class="${w.file_missing ? 'is-missing' : ''}" data-key="${esc(w._key)}">
      <td class="cell-thumb">
        ${gallery ? `<label class="card-sel" title="Shift+点击可范围多选"><input type="checkbox" data-key="${esc(w._key)}" ${libSelected.has(w._key) ? 'checked' : ''}></label>` : ''}
        ${w.file_missing
          ? `<img class="thumb" src="${imgSrc((w.image_urls || [])[0], w)}" alt=""
                 title="本地文件已缺失（显示删前的缓存缩略图）"
                 onerror="libThumbMissing(this)">`
          : `<img class="thumb${r18BlurCls(w)}" src="${imgSrc((w.image_urls || [])[0], w)}" alt=""
               onerror="this.style.visibility='hidden'">`}
      </td>
      <td class="mono" data-label="ID">${esc(w.artwork_id)}</td>
      <td class="w-title">${w.source && w.source !== 'pixiv' ? `<span class="tag src-tag">${esc(sourceLabel(w.source))}${w.source_author ? ` @${esc(w.source_author)}` : ''}</span> ` : ''}${w.deleted ? '<span class="tag deleted" title="作品页已确认失效">🗑️ 已失效</span> ' : ''}${esc(w.title)}</td>
      <td class="w-author" data-label="作者">${authorCellHtml(w, gallery)}</td>
      <td data-label="类型">${esc(typeMap[w.illust_type] || w.illust_type || '')}</td>
      <td data-label="页数" title="${esc(pageNumsTitle(w))}">${pageDetailHtml(w)}</td>
      <td class="cell-file" data-label="文件">${(w.width && w.height) ? esc(w.width + '×' + w.height) : ''}${w.file_size ? ((w.width && w.height ? ' · ' : '') + fmtSize(w.file_size)) : ''}</td>
      <td data-label="R18">${w.is_r18 ? '<span class="tag r18">R-18</span>' : ''}</td>
      <td class="cell-tags" data-label="标签">${(w.tags || []).slice(0, 4).map(t => `<span class="tag">${esc(t)}</span>`).join('')}</td>
      <td class="cell-path${w.local_path ? '' : ' none'}" data-label="路径" title="${esc(w.local_path || '无本地文件')}"
          ${w.local_path ? `onclick="openFolder('${esc(w.artwork_id)}')"` : ''}>
        ${w.local_path ? '📁 ' + esc(w.local_path) : '—'}
      </td>
      <td class="cell-ops">
        ${origUrl ? `<a class="btn ghost" style="padding:4px 8px;font-size:12px" target="_blank" rel="noopener" href="${esc(origUrl)}" title="打开作品原网页">🔗</a>` : ''}
        ${canRedownload(w)
          ? `<button class="btn accent" style="padding:4px 8px;font-size:12px" data-cart-aid="${esc(w.artwork_id)}" onclick="addArtworkToCart(${JSON.stringify(w).replace(/"/g, '&quot;')})">➕ 加入清单</button>`
          : `<button class="btn ghost" style="padding:4px 8px;font-size:12px" title="有 URL 直接归类站点；无 URL 自动反搜" onclick="sourceSearch('${esc(w.artwork_id)}')">🔎 搜索来源</button>`}
        ${gallery ? `${onlyThisWorkBtnHtml(w)}<button class="btn ghost" style="padding:4px 10px;font-size:15px" title="编辑" onclick="openLibEdit('${esc(w.artwork_id)}')">✏️</button>
        <button class="btn ghost" style="padding:4px 10px;font-size:15px" title="编辑标签" onclick="openLibTags('${esc(w.artwork_id)}')">🏷️</button>
        <button class="btn danger" style="padding:4px 10px;font-size:15px" title="删除" onclick="libDeleteOne('${esc(w.artwork_id)}')">🗑️</button>` : `<button class="btn ghost" style="padding:4px 8px;font-size:12px" onclick="jumpAuthor('${esc(w.author_id)}')">👤</button>`}
      </td>
    </tr>`;
  }).join('') + `</tbody></table></div>`;
}

// 图库 ↔ 磁盘实时对账: 手动删文件后刷新即反映真实状态
window._libHealth = null;   // 最近一次对账结果 {missing_ids, empty_dirs, corrupt_files, ...}

// 在资源管理器中定位作品首图所在文件夹 (文件管理器式管理)
window.openFolder = async function (artworkId) {
  const items = ($('#lib-result')._lastItems || []);
  const w = items.find(x => String(x.artwork_id) === String(artworkId));
  const p = w && w.local_path;
  if (!p) { toast('该作品没有本地文件', 'err'); return; }
  try {
    await api('/api/library/open-folder', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: p })
    });
    toast('已在资源管理器中打开 📂', 'ok');
  } catch (e) { toast('打开文件夹失败: ' + e.message, 'err'); }
};

async function libSync(showToast = false, periodic = false) {
  try {
    // periodic=1: 定时轮询用, 后端 TTL 内不强制全量重扫磁盘 (图库大时避免每 15s 抢磁盘 IO)
    const h = await api('/api/library/sync' + (periodic ? '?periodic=1' : ''), { method: 'POST' });
    // 图库不可用(外接盘没接上/目录无法访问): 保留上次健康数据但明确提示, 不能显示成「缺失」
    if (h && (h.root_available === false || h.status === 'error')) {
      window._libUnavailable = true;
      window._libUnavailableReason = h.error || '图库不可用';
      paintLibHealth(!periodic);
      if (showToast) toast('同步失败: ' + (h.error || '图库不可用'), 'err');
      return h;
    }
    window._libUnavailable = false;
    window._libUnavailableReason = '';
    window._syncResult = h;
    window._libHealth = h;
    paintLibHealth(!periodic);
    const normN = (h && h.normalize_pending) ? h.normalize_pending.length : 0;
    if (h && h.new_pages_linked > 0) {
      toast(`📥 发现 ${h.new_pages_linked} 张新图片，已登记入库，正在联网补全标题/标签…`
        + (h.auto_png_converted ? ` · 自动转 PNG ${h.auto_png_converted} 张` : '')
        + (h.auto_png_failed ? ` · ${h.auto_png_failed} 张转换失败已保留原格式` : '')
        + (normN ? ` · 另有 ${normN} 张可转为 PNG` : ''), 'ok');
      loadLibrary(); loadStats(); loadLibFacets();
      // 元数据后台补全后再刷一次, 标题/作者即时出现
      setTimeout(() => { loadLibrary(); loadStats(); loadLibFacets(); }, 15000);
    } else {
      // 手动同步 (用户点「🔄 同步」): 无论有没有新图都刷新当前视图,
      // 让「本地删文件后」的缺失标记/缺失缩略图立即生效, 不用切页
      if (showToast) {
        loadLibrary(); loadStats(); loadLibFacets();
        const miss = h && (h.missing_ids || []).length;
        const norm = (h && h.normalize_pending) ? h.normalize_pending.length : 0;
        const autoN = h && h.auto_png_converted ? ` · 自动转 PNG ${h.auto_png_converted} 张` : '';
        const autoBad = h && h.auto_png_failed ? ` · ${h.auto_png_failed} 张转换失败已保留原格式` : '';
        toast(miss
          ? `已与磁盘同步 ✓ · ${miss} 个文件缺失（本页已刷新标红）`
            + autoN + autoBad + (norm ? ` · ${norm} 张可转为 PNG` : '')
          : (norm
            ? `已与磁盘同步 ✓ · ${norm} 张可转为 PNG（点同步结果预览确认）` + autoN + autoBad
            : '已与磁盘同步 ✓' + autoN + autoBad), (miss || norm || autoBad) ? 'err' : 'ok');
      }
    }
    return h;
  } catch (e) {
    if (showToast) toast('同步失败: ' + e.message, 'err');
    return null;
  }
}

// 📁 把本地图片导入图库 —— 外部源文件全程保持原位，应用只用临时副本处理。
// 两个入口 (Windows 通用对话框一次只能"选多张文件"或"选一个文件夹", 没有合一的形态):
//   选文件夹  → 递归其内所有图片
//   选多张图片 → 只导选中的那几张
// 流程: 弹系统选择框(由本地服务端调起, 已带父窗口, 不会再跑到浏览器后面)
//       → 扫描(流动条) → 确认总数 → 后台任务逐张计数 → 结果弹窗四类汇总。
// 进度 (2026-11-24 第二批): 等待系统选择框期间不显示任务进度; 拿到已确认总数后
// 改用「已处理 X／N 张」计数条; 成功/复用/待确认/失败/转换失败都算已处理。
// 关闭弹窗或切页后任务继续, 从原入口回来可接回进度与结果。
let _importRun = null;        // 当前/最近一次导入任务 {id,state,...}; 重开入口接回
let _importScanSeq = 0;       // 扫描令牌: 用户关闭扫描弹窗后, 迟到的扫描结果不再弹确认
let _importPendingBatch = null; // 被「另一批正在执行」挡下的本批参数; 保留重试入口
let _importBusyInfo = null;   // 迟到/当前忙响应的原因与来源
let _importStart = null;      // 启动请求等待器 {seq}: 重开入口绑定同一次启动等待

async function importLocalImages(mode) {
  // 重新进入入口: 等待任务号 / 运行中 / 已结束 分别接回
  if (_importRun) {
    if (_importRun.state === 'running') {
      if (_importRun.id) importResumeRun(_importRun.id);
      else importResumeStarting();       // 启动尚未返回任务号, 不查 undefined
      return;
    }
    importShowResult(_importRun);
    return;
  }
  if (_importPendingBatch) { importShowBusyPending(); return; }   // 迟到的忙响应
  _importPendingBatch = null;     // 重新选文件 = 放弃上一批的待重试状态
  const isFolder = mode === 'folder';
  let pick;
  try {
    pick = await api(isFolder ? '/api/library/pick-folder' : '/api/library/pick-files',
                     { method: 'POST' });
  } catch (e) { toast('无法打开选择框: ' + e.message, 'err'); return; }
  if (!pick || pick.error) { toast((pick && pick.error) || '打开选择框失败', 'err'); return; }
  const body = isFolder ? { path: pick.path } : { paths: pick.paths };
  if (isFolder ? !pick.path : !(pick.paths || []).length) return;   // 用户取消: 静默返回

  // 系统选择框已返回 → 才显示扫描进度 (等待选择期间不显示任务进度)
  const seq = ++_importScanSeq;
  openLibModal('📁 导入图片', importScanProgressHtml(isFolder), { lg: true });
  opClaimModal('import-scan');
  opProgressPaint('imp-scan-progress', {
    mode: 'flow', stage: `正在扫描所选${isFolder ? '文件夹' : '图片'}` });

  let pre;
  try {
    pre = await api('/api/library/import-from-path', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, dry_run: true }),
    });
  } catch (e) {
    if (seq !== _importScanSeq || !importScanStillOpen()) return;  // 用户已关闭弹窗
    importScanFailed('扫描失败: ' + e.message); return;
  }
  if (seq !== _importScanSeq || !importScanStillOpen()) return;    // 用户已关闭弹窗
  if (!pre || pre.error) { importScanFailed((pre && pre.error) || '扫描失败'); return; }
  if (!pre.total) {
    openLibModal('📁 导入图片',
      '<div class="hint">这里没有可导入的图片。</div>' +
      '<div class="modal-actions"><button class="btn ghost" onclick="closeLibModal()">关闭</button></div>',
      { lg: true });
    opClaimModal('import-scan');
    return;
  }

  // 导入前先判定: 含作品ID 的直接入库, 不用问;
  // 只有"不是标准 P 站作品"的那部分才需要选择 —— 转反搜 还是 建自定义作品。
  const nonPixiv = pre.without_id || 0;
  let makeCustom = false;
  if (nonPixiv > 0) {
    const choice = await _askImportMode(pre);
    if (choice === null) { closeLibModal(); return; }   // 用户取消
    makeCustom = (choice === 'custom');
  } else {
    const lines = [
      `将从以下位置导入 ${pre.total} 张图片：`,
      pre.path, '',
      `· 全部含作品ID ${pre.with_id} 张 → 直接入库（自动补全标题/标签并归入作者文件夹）`,
      (ingestAutoPng ? '· 静态图片将转为 PNG（图库只保留 PNG，原 JPG 不归档）'
                     : '· 保留原始格式入库（不转 PNG，原始字节不变）'),
    ];
    if (pre.conflicts) lines.push(`· 其中 ${pre.conflicts} 张目标已存在，将按来源指纹/像素核对复用或列为待确认`);
    lines.push('', '源文件全程保持原位（不会被移走或删除），确定继续？');
    if (!confirm(lines.join('\n'))) { closeLibModal(); return; }
  }

  await importStartRun(body, makeCustom, pre.total, isFolder ? 'folder' : 'files',
                       pre.scan_token, pre.path);
}

function importScanProgressHtml(isFolder) {
  return opProgressHtml('imp-scan-progress', {
      mode: 'flow', text: `正在扫描所选${isFolder ? '文件夹' : '图片'}…` }) +
    `<div class="hint">扫描只读取文件名，不移动、不改动源文件。</div>
     <div class="modal-actions"><button class="btn ghost" onclick="importCancelScan()">取消</button></div>`;
}

// 扫描结果回来时确认用户还停留在本次扫描弹窗 (✕/遮罩关闭、或换成了别的弹窗 → 静默丢弃)
function importScanStillOpen() {
  const modal = $('#lib-modal');
  return !!(modal && modal.style.display !== 'none'
            && modal.dataset.opOwner === 'import-scan'
            && document.getElementById('imp-scan-progress'));
}

window.importCancelScan = function () {
  // 扫描请求无法中途取消, 但用户已经关闭弹窗 → 迟到的结果不再弹出确认
  _importScanSeq += 1;
  closeLibModal();
};

function importScanFailed(msg) {
  openLibModal('📁 导入图片',
    `<div class="hint err-text">${esc(msg)}</div>` +
    '<div class="modal-actions"><button class="btn ghost" onclick="closeLibModal()">关闭</button></div>',
    { lg: true });
  opClaimModal('import-scan');
}

function importRunProgressHtml() {
  return opProgressHtml('imp-run-flow', {
      mode: 'flow', text: '正在识别图片…' }) +
    opProgressHtml('imp-run-count', {
      mode: 'count', label: '导入图片', text: '已处理 0／0 张', hidden: true,
      textId: 'imp-run-text', fillId: 'imp-run-fill' }) +
    `<div class="hint" id="imp-run-src"></div>
     <div class="op-note" id="imp-run-note">正在核对要导入的文件…</div>
     <div class="modal-actions"><button class="btn ghost" disabled>导入中…</button></div>`;
}

function importPaintRun(job) {
  const total = Number(job.total || 0);
  const prepared = job.state !== 'error' && !!job.prepared && total > 0;
  if (prepared) {
    opProgressPaint('imp-run-flow', { mode: 'flow', hidden: true });
    const done = job.state === 'done' ? total : Math.min(Number(job.done || 0), total);
    opProgressPaint('imp-run-count', {
      mode: 'count', hidden: false, done, total,
      label: '导入图片', stage: '逐张导入', text: `已处理 ${done}／${total} 张`,
      textId: 'imp-run-text', fillId: 'imp-run-fill',
    });
  } else {
    opProgressPaint('imp-run-flow', {
      mode: 'flow', hidden: false, stage: '正在识别图片',
      text: job.state === 'error' ? '导入失败' : '正在识别图片…',
    });
    opProgressPaint('imp-run-count', { mode: 'count', hidden: true,
                                       textId: 'imp-run-text' });
  }
  const src = $('#imp-run-src');
  if (src) src.textContent = job.source ? `来源：${job.source}` : '';
  const note = $('#imp-run-note');
  if (note) {
    note.textContent = job.pollError
      ? `查询中断：${job.pollError}（保留最后进度，可继续查询）`
      : job.state === 'error' ? (job.error || '导入失败')
      : !prepared ? '正在扫描所选内容并确认可导入的图片…'
      : job.state === 'done' ? '导入完成，正在汇总结果…'
      : (ingestAutoPng ? '正在逐张处理：复制、转为 PNG 并登记入库…'
                       : '正在逐张处理：复制、登记入库…');
  }
}

function importPollJob(jobId, onState) {
  // 共用轮询: 导入只提供任务地址与错误文案
  return opPollJobStatus('/api/library/import-from-path/job', jobId, onState,
                         { errorText: '导入失败', timeoutText: '导入超时' });
}

function importRunWatch(jobId) {
  const owner = 'import:' + jobId;
  return opTrackJob('import', jobId, {
    url: '/api/library/import-from-path/job',
    errorText: '导入失败',
    timeoutText: '导入超时',
    onState: j => {
      if (!_importRun || _importRun.id !== jobId) return;
      _importRun = { ...j, mode: _importRun.mode,
                     source: j.source || _importRun.source || '' };
      if (opModalMatches(owner)) importPaintRun(_importRun);
    },
    onDone: async job => {
      if (!_importRun || _importRun.id !== jobId) return;
      _importRun = { ...job, mode: _importRun.mode,
                     source: job.source || _importRun.source || '' };
      if (opModalMatches(owner)) importPaintRun(_importRun);
      await new Promise(r => setTimeout(r, 350));
      // 延时后再次确认归属: 用户可能已切到别的弹窗
      if (opModalMatches(owner)) {
        closeLibModal();
        importShowResult(_importRun);
      } else {
        _importRun._refreshed = true;
        libSync(); loadLibrary(); loadStats(); loadLibFacets();
      }
    },
    onError: e => {
      if (!_importRun || _importRun.id !== jobId) return;
      if (e.job) {
        // 任务本身失败: 状态先保存, 只在归属匹配时展示
        _importRun = { ...e.job, state: 'error', mode: _importRun.mode,
                       source: _importRun.source || '' };
        if (opModalMatches(owner)) {
          importPaintRun(_importRun);
          importShowResult(_importRun);
        } else {
          _importRun._refreshed = true;
        }
        return;
      }
      // 查询中断: 状态先保存, 只在归属匹配时提示继续查询
      _importRun = { ..._importRun, pollError: e.message };
      if (opModalMatches(owner)) {
        importPaintRun(_importRun);
        importShowPollError(jobId, e);
      }
    },
  });
}

function importShowPollError(jobId, e) {
  // 只在当前弹窗属于这个任务时调用 (importRunWatch 已核对归属)
  const msg = `查询中断：${esc(e.message)}（已保留最后进度，可继续查询）`;
  const note = $('#imp-run-note');
  if (note) note.textContent = msg;
  const actions = document.querySelector('#lib-modal .modal-actions');
  if (actions) actions.innerHTML =
    `<button class="btn accent" onclick="importResumeRun('${jobId}')">🔄 继续查询</button>` +
    '<button class="btn ghost" onclick="closeLibModal()">关闭</button>';
}

// 迟到的忙响应: 本批未受理, 保留参数与原因, 从导入原入口可见并可重试
function importShowBusyPending() {
  const p = _importPendingBatch;
  if (!p) return;
  const info = _importBusyInfo || {};
  openLibModal('⚠ 另有导入正在执行',
    `<div class="hint err-text">${esc(info.message || '已有另一批导入正在执行')}</div>` +
    `<div class="hint">本批来源：${esc(p.source || '当前选择')}，尚未开始。` +
    '等那一批完成后可点「重试本批」，不用重新选文件。</div>' +
    '<div class="modal-actions">' +
    '<button class="btn accent" onclick="importRetryPending()">🔄 重试本批</button>' +
    '<button class="btn ghost" onclick="importResetAndPick()">重新选择</button></div>',
    { lg: true });
  opClaimModal('import-busy');
}

// 启动请求还在等待任务号: 重开入口接回同一次等待, 不发起 undefined 查询
function importResumeStarting() {
  openLibModal('📁 导入图片 · 导入中', importRunProgressHtml(), { lg: true });
  opClaimModal('import-starting');
  if (_importStart) _importStart.seq = opModalSeq();
  importPaintRun(_importRun);
}

function importResumeRun(jobId) {
  if (!_importRun || _importRun.id !== jobId) {
    _importRun = { id: jobId, state: 'running', prepared: true,
                   done: 0, total: 0, source: '' };
  }
  if (_importRun.pollError) _importRun = { ..._importRun, pollError: '' };
  openLibModal('📁 导入图片 · 导入中', importRunProgressHtml(), { lg: true });
  opClaimModal('import:' + jobId);
  importPaintRun(_importRun);
  if (_importRun.state === 'running') importRunWatch(jobId);
  else importShowResult(_importRun);
}

function importShowResult(job) {
  const r = job.result || {};
  if (job.state === 'error') {
    openLibModal('⚠ 导入失败',
      `<div class="hint err-text">${esc(job.error || '导入失败')}</div>` +
      '<div class="modal-actions">' +
      '<button class="btn accent" onclick="importResetAndPick()">🔄 重新选择</button>' +
      '<button class="btn ghost" onclick="closeLibModal()">关闭</button></div>',
      { lg: true });
    opClaimModal('import-result:' + (job.id || ''));
    return;
  }
  if (!job._refreshed) {
    job._refreshed = true;
    libSync(); loadLibrary(); loadStats(); loadLibFacets();
  }
  const nPixiv = (r.imported || []).length;
  const nRedirect = (r.redirected || []).length;
  const nCustom = (r.custom_created || []).length;
  const nInLibrary = nPixiv + nCustom;
  const nReused = (r.reused || []).length;
  const nPending = (r.pending || []).length;
  const nFailed = (r.failed || []).length;
  const nConv = (r.convert_failed || []).length;
  const nChanged = (r.source_changed || []).length;
  if (!nInLibrary && !nRedirect && !nReused && !nPending && !nFailed && !nChanged) {
    openLibModal('📁 导入完成',
      '<div class="hint">没有需要导入的文件。</div>' +
      '<div class="modal-actions"><button class="btn ghost" onclick="closeLibModal()">关闭</button></div>',
      { lg: true });
    opClaimModal('import-result:' + (job.id || ''));
    return;
  }
  const partial = !!(nPending || nFailed || nChanged);
  const pendingRows = (r.pending || []).map(x =>
    `<li>${esc(x.name)}<span class="hint">（${esc(x.reason || '内容无法确认')}）</span></li>`).join('');
  const failedRows = (r.failed || []).map(x => `<li>${esc(x)}</li>`).join('');
  const changedRows = (r.source_changed || []).map(x =>
    `<li>${esc(x.name)}<span class="hint">（${esc(x.reason || '源文件已变化')}）</span></li>`).join('');
  const convRows = (r.convert_failed || []).map(x =>
    `<li>${esc(x.name)}<span class="hint">（${esc(x.reason || '已按原格式保留')}）</span></li>`).join('');
  const html =
    `<div class="hint">已入库 <b>${nInLibrary}</b> 张` +
    (nInLibrary ? `（Pixiv 作品 <b>${nPixiv}</b> · 自定义作品 <b>${nCustom}</b>）` : '') +
    ` · 已复用 <b>${nReused}</b> 张 · 待确认 <b>${nPending}</b> 张` +
    (nFailed ? ` · <span class="err-text">失败 <b>${nFailed}</b> 张</span>`
             : ` · 失败 <b>0</b> 张`) +
    (nChanged ? ` · 源文件变化未导入 <b>${nChanged}</b> 张` : '') +
    (nRedirect ? `<div class="hint">另有 ${nRedirect} 张无作品ID，已转反搜收件箱。</div>` : '') +
    (nConv ? `<div class="hint">另有 ${nConv} 张未能转为 PNG，已按原格式保留。</div>` : '') +
    `<div class="hint">源文件保持原位，不会被移走或删除。</div>` +
    `</div>` +
    (nPending ? `<div class="doc-title">待确认（${nPending} 张）</div><ul class="lib-health-detail">${pendingRows}</ul>` : '') +
    (nFailed ? `<div class="doc-title">失败（${nFailed} 张）</div><ul class="lib-health-detail">${failedRows}</ul>` : '') +
    (nChanged ? `<div class="doc-title">源文件已变化或消失，未导入（${nChanged} 张）</div><ul class="lib-health-detail">${changedRows}</ul>` : '') +
    (nConv ? `<div class="doc-title">转换失败，已保留原格式（${nConv} 张）</div><ul class="lib-health-detail">${convRows}</ul>` : '') +
    '<div class="modal-actions">' +
    '<button class="btn accent" onclick="importResetAndPick()">🔄 再导入一批</button>' +
    '<button class="btn ghost" onclick="closeLibModal()">关闭</button></div>';
  openLibModal(partial ? '⚠ 导入完成，部分图片需要处理' : '✅ 导入完成', html, { lg: true });
  opClaimModal('import-result:' + (job.id || ''));
}

window.importResetAndPick = function (mode) {
  const m = mode || (_importRun && _importRun.mode)
    || (_importPendingBatch && _importPendingBatch.mode) || 'folder';
  _importRun = null;
  _importPendingBatch = null;
  _importBusyInfo = null;
  importLocalImages(m);
};

// 「另一批正在执行」挡下的本批: 用原清单与处理方式重试, 不需要重新选文件
window.importRetryPending = function () {
  const p = _importPendingBatch;
  if (!p) { importResetAndPick(); return; }
  _importPendingBatch = null;
  _importBusyInfo = null;
  _importRun = null;
  importStartRun(p.body, p.makeCustom, p.confirmTotal, p.mode, p.scanToken, p.source);
};

async function importStartRun(body, makeCustom, confirmTotal, mode, scanToken, source) {
  source = source || '';
  _importRun = { state: 'running', mode, source, prepared: false,
                 starting: true, done: 0, total: Number(confirmTotal || 0) };
  openLibModal('📁 导入图片 · 导入中', importRunProgressHtml(), { lg: true });
  opClaimModal('import-starting');
  const seq = opModalSeq();
  const waiter = { seq: 0 };     // 重开入口会把当前弹窗实例号绑定到这里
  _importStart = waiter;
  importPaintRun(_importRun);
  try {
    const payload = { ...body, make_custom_artworks: makeCustom };
    if (scanToken) payload.scan_token = scanToken;
    const start = await api('/api/library/import-from-path/job', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (_importStart === waiter) _importStart = null;
    const waitSeq = waiter.seq || seq;
    if (!opModalSame(waitSeq)) {
      // 迟到回包: 先按业务状态分类, 不能把别批的任务号当成自己的
      if (start && start.busy) {
        _importRun = null;
        _importPendingBatch = { body, makeCustom, confirmTotal, mode, scanToken, source };
        _importBusyInfo = { source: start.source || '',
                            message: start.message || '已有另一批导入正在执行' };
        return;
      }
      if (start && start.code) {
        _importRun = { state: 'error', mode, source,
                       error: start.message || '预览已失效，请重新扫描确认' };
        return;
      }
      if (start && start.job_id) {
        _importRun = { id: start.job_id, state: 'running', mode,
                       source: start.source || source,
                       prepared: Number(start.total || 0) > 0,
                       done: 0, total: Number(start.total || confirmTotal || 0) };
        importRunWatch(start.job_id);
        return;
      }
      _importRun = { state: 'error', mode, source,
                     error: (start && start.error) || '导入失败' };
      return;
    }
    if (start && start.busy) {
      // 另一批正在执行: 本批尚未开始, 保留参数与重试入口, 不打断正在跑的任务
      _importRun = null;
      _importPendingBatch = { body, makeCustom, confirmTotal, mode, scanToken, source };
      _importBusyInfo = { source: start.source || '',
                          message: start.message || '已有另一批导入正在执行' };
      importShowBusyPending();
      return;
    }
    if (start && start.code === 'preview_stale') {
      _importRun = null;
      const rows = (start.changed || []).map(x =>
        `<li>${esc(x.name)}<span class="hint">（${esc(x.reason || '已变化')}）</span></li>`).join('');
      openLibModal('⚠ 预览后源文件有变化',
        '<div class="hint err-text">确认页之后源文件被移动、删除或修改，本批没有执行。</div>' +
        (rows ? `<ul class="lib-health-detail">${rows}</ul>` : '') +
        '<div class="hint">请重新扫描并确认，再开始导入。</div>' +
        '<div class="modal-actions">' +
        `<button class="btn accent" onclick="importResetAndPick('${mode}')">🔄 重新选择</button>` +
        '<button class="btn ghost" onclick="closeLibModal()">关闭</button></div>',
        { lg: true });
      opClaimModal('import-stale');
      return;
    }
    if (start && start.code === 'preview_expired') {
      _importRun = null;
      openLibModal('⚠ 预览已失效',
        `<div class="hint err-text">${esc(start.message || '预览已失效，请重新扫描确认')}</div>` +
        '<div class="modal-actions">' +
        `<button class="btn accent" onclick="importResetAndPick('${mode}')">🔄 重新选择</button>` +
        '<button class="btn ghost" onclick="closeLibModal()">关闭</button></div>',
        { lg: true });
      opClaimModal('import-expired');
      return;
    }
    if (!start || start.error) throw new Error((start && start.error) || '导入失败');
    if (!start.job_id) throw new Error('服务端没有返回任务号');
    _importRun = { id: start.job_id, state: 'running', mode,
                   source: start.source || source,
                   prepared: Number(start.total || 0) > 0,
                   done: 0, total: Number(start.total || confirmTotal || 0) };
    opClaimModal('import:' + start.job_id);
    if (document.getElementById('imp-run-text')) importPaintRun(_importRun);
    importRunWatch(start.job_id);
  } catch (e) {
    if (_importStart === waiter) _importStart = null;   // 结束本次启动等待
    _importRun = { state: 'error', error: e.message || '导入失败', mode, source };
    // 与整理入口一致: 用等待器绑定的当前弹窗实例号判断, 重开后的弹窗直接显示失败
    if (!opModalSame(waiter.seq || seq)) return;
    importShowResult(_importRun);   // 「⚠ 导入失败」+ 重新选择 / 关闭
  }
}

// 「不是标准 P 站作品」的那部分怎么处理? 弹窗二选一 ("导入前就判定")。
// 返回 'reverse' | 'custom' | null(取消)。
function _askImportMode(pre) {
  const n = pre.without_id || 0;
  return new Promise((resolve) => {
    openLibModal('导入图片', `
      <div class="hint" style="margin-bottom:8px">来源：${esc(pre.path || '')}</div>
      <div class="hint">共 <b>${pre.total}</b> 张 · 含作品ID <b>${pre.with_id}</b> 张（直接入库）</div>
      <div class="hint" style="margin:8px 0 4px">
        另有 <b>${n}</b> 张不是标准 P 站作品（文件名里没有作品 ID），这些怎么处理？
      </div>
      <label class="hint" style="display:block;margin-top:8px;cursor:pointer">
        <input type="radio" name="imp-mode" value="reverse" checked>
        转反搜收件箱（默认 · 之后可反查真实来源）
      </label>
      <label class="hint" style="display:block;margin-top:6px;cursor:pointer">
        <input type="radio" name="imp-mode" value="custom">
        直接建自定义作品（标题=文件名 · 来源=其他来源）
      </label>
      ${pre.conflicts ? `<div class="hint" style="margin-top:8px">其中 ${pre.conflicts} 张目标已存在，会按来源指纹/像素核对复用或列为待确认（源文件不动）。</div>` : ''}
      <div class="hint" style="margin-top:10px">${ingestAutoPng ? '静态图片将转为 PNG（图库只保留 PNG，原 JPG 不归档）。' : '保留原始格式入库（不转 PNG，原始字节不变）。'}</div>
      <div class="hint" style="margin-top:10px">外部源文件全程保持原位，不会被移走或删除。</div>
      <div class="btn-row" style="margin-top:12px">
        <button class="btn accent" id="imp-ok">开始导入</button>
        <button class="btn ghost" id="imp-cancel">取消</button>
      </div>`);
    opClaimModal('import-choose');
    const okBtn = $('#imp-ok'), cancelBtn = $('#imp-cancel');
    if (okBtn) okBtn.onclick = () => {
      const v = document.querySelector('input[name="imp-mode"]:checked');
      closeLibModal();
      resolve(v ? v.value : 'reverse');
    };
    if (cancelBtn) cancelBtn.onclick = () => { closeLibModal(); resolve(null); };
  });
}
window.importFromFolder = () => importLocalImages('folder');
window.importFromFiles = () => importLocalImages('files');

const HEALTH_OK_SHOW_MS = 8000;   // 正常态健康条亮多久后自动收起
let _healthOkTimer = null;

// ===== 第 5 项: 体检状态口径 (图库健康条 / 设置页 / 体检面板共用) =====
// never=尚未检查 / running=正在检查 / ok=未发现异常 / issues=有待处理项 / incomplete=检查未完成
const CHECK_STATE_TEXT = {
  never: '尚未检查', running: '正在检查', ok: '未发现异常',
  issues: '有待处理项', incomplete: '检查未完成',
};

function checkStatusInfo() {
  const st = window._checkStatus || {};
  if (st.state) return st;
  if (checkRunning) {
    return { state: 'running', text: '正在检查', running: checkRunning,
             suspicious: 0, todos: 0, last_checked_at: '' };
  }
  const rc = lastCheckReport;
  if (!rc) return { state: 'never', text: '尚未检查', suspicious: 0, todos: 0,
                    last_checked_at: '' };
  const sus = (rc.suspicious || []).length, todo = (rc.todos || []).length;
  return { state: (sus + todo) ? 'issues' : 'ok',
           text: (sus + todo) ? '有待处理项' : '未发现异常',
           suspicious: sus, todos: todo, last_checked_at: rc.time || '' };
}

// 一行状态 + 对应动作; 报告/面板/健康条都用它, 避免三处各写一套文案。
// scope='health': 健康条里体检结论单独带「体检」前缀与日期, 和左侧磁盘同步摘要区分开;
// 尚未体检时也说「尚未体检」, 不与磁盘对账混成同一件事。
function checkStatusLineHtml(scope = '') {
  const inHealthBar = scope === 'health';
  const st = checkStatusInfo();
  const when = st.last_checked_at ? ` · ${esc(st.last_checked_at)}` : '';
  const sus = Number(st.suspicious) || 0, todo = Number(st.todos) || 0;
  if (st.state === 'running') {
    return `<span class="lib-sync-line">⏳ 正在检查：${esc(checkStepTitle(st.running || checkRunning || ''))}</span>`;
  }
  if (st.state === 'never') {
    return `<span class="lib-sync-line">🩺 ${inHealthBar ? '尚未体检' : '尚未检查'}</span>` +
      `<button class="btn accent" onclick="startLibraryCheck()">🔍 检查全部</button>`;
  }
  if (st.state === 'incomplete') {
    const failAt = st.failed_at ? ` · ${esc(st.failed_at)}` : '';
    const err = st.error ? ` · ${esc(st.error)}` : '';
    const last = st.last_checked_at ? ` · 上次完成 ${esc(st.last_checked_at)}` : '';
    return `<span class="lib-sync-line lib-sync-clickable" title="点击查看完整体检报告" onclick="showSelfCheckReport()">⚠ 检查未完成${failAt}${err}${last}</span>` +
      `<button class="btn ghost" onclick="openCheckReport()">📋 查看报告</button>`;
  }
  if (st.state === 'ok') {
    return `<span class="lib-sync-line health-ok">✓ ${inHealthBar ? '体检未发现异常' : '未发现异常'}${when}</span>` +
      `<button class="btn ghost" onclick="openCheckReport()">📋 查看报告</button>`;
  }
  return `<span class="lib-sync-line lib-sync-clickable" title="点击查看完整体检报告" onclick="showSelfCheckReport()">🩺 有待处理项 ${sus + todo}` +
    `（系统异常 ${sus} · 缺信息 ${todo}）${when}</span>` +
    `<button class="btn ghost" onclick="openCheckReport()">📋 查看报告</button>`;
}

let _healthToastAt = 0;

// 正常态(无缺失/待确认/损坏等)不挂常驻条, 用一次轻提示代替。
function showLightHealthToast(h) {
  const now = Date.now();
  if (now - _healthToastAt < 1500) return;
  _healthToastAt = now;
  const n = Number((h && h.scanned_images) || 0);
  let msg = `已与磁盘同步 · 扫描 ${n} 图`;
  try {
    if (checkStatusInfo().state === 'ok') msg += ' · 体检未发现异常';
  } catch (e) {}
  toast(msg, 'ok');
}

function paintLibHealth(flash = false) {
  const bar = $('#lib-health-hint');
  if (!bar) return;
  const h = window._libHealth;
  const unavailable = !!window._libUnavailable;
  const miss = (!unavailable && h && h.missing_ids) ? h.missing_ids.length : 0;
  const empty = (!unavailable && h && h.empty_dirs) ? h.empty_dirs.length : 0;
  const bad = (!unavailable && h && h.corrupt_files) ? h.corrupt_files.length : 0;
  const pend = (!unavailable && h)
    ? ((h.pending || []).length + (h.conflicts || []).length) : 0;
  const norm = (!unavailable && h && h.normalize_pending)
    ? h.normalize_pending.length : 0;
  const incomplete = !!(!unavailable && h && h.scan_incomplete);
  // 体检报告: 由本函数统一渲染, 每次同步/轮询重画都不会丢 —— 用户随时能点进去看明细
  const rc = lastCheckReport;
  const susN = rc ? (rc.suspicious || []).length : 0;
  const todoN = rc ? (rc.todos || []).length : 0;
  const liveN = susN + todoN;
  // 一件待处理都没有(问题都解决了), 或用户点过「✕ 收起」→ 不再挂这条汇总。
  // (这条"上次体检：…"一直显示 —— 它是上次的快照, 现在: 解决完了自动消失,
  //  没解决但不想看也能收起; 下次真跑体检会重新显示。)
  const showReport = !!rc && liveN > 0 && !rc.bar_dismissed;
  // 第 5 项: 体检状态 (未发现异常 / 有待处理 / 检查未完成 / 检查中) 与磁盘健康分开算
  const cs = checkStatusInfo();
  const csIssue = ['running', 'issues', 'incomplete'].includes(cs.state);
  const csLine = (cs.state === 'issues' && rc && rc.bar_dismissed)
    ? '' : checkStatusLineHtml('health');
  // 正常态只亮一小会儿: 同步磁盘/刷新/整理文件夹等主动操作后 flash 一下, 8 秒后自动收起;
  // 周期轮询不重新点亮。有异常/体检报告/体检中则一直显示, 直到问题解决。
  const issue = !!(unavailable || miss || empty || bad || pend || norm || incomplete
                   || showReport || checkRunning || csIssue);
  const tabActive = $('#tab-library').classList.contains('active');
  let visible;
  if (issue) {
    if (_healthOkTimer) { clearTimeout(_healthOkTimer); _healthOkTimer = null; }
    visible = tabActive;
  } else {
    // 正常态不再挂常驻健康条: 轻度结论用悬浮提示, 且不随切页重复弹出。
    if (_healthOkTimer) { clearTimeout(_healthOkTimer); _healthOkTimer = null; }
    visible = false;
    if (flash && tabActive && h) showLightHealthToast(h);
  }
  bar.style.display = visible ? '' : 'none';
  if (!visible) { bar.innerHTML = ''; return; }
  if (unavailable) {
    bar.innerHTML = `<span class="lib-sync-line">⚠ ${esc(window._libUnavailableReason || '图库不可用：磁盘未连接或图库目录无法访问')}</span>`
      + `<span class="hint">缺失判定与清理已暂缓，磁盘恢复后重新同步即可。</span>`
      + `<button class="btn ghost" onclick="manualSyncDisk()">重试同步</button>`;
    return;
  }
  // 这里只报磁盘对账来源; 体检结论由 csLine 单独给出(带日期和「查看报告」),
  // 两项都正常时「未发现异常」只出现一次, 不再紧跟一枚重复的绿色徽标。
  bar.innerHTML = `<span class="lib-sync-line">🔄 已与磁盘同步 · 扫描 ${h ? h.scanned_images : 0} 图</span>` +
    (incomplete ? `<span class="lib-sync-line" title="这些目录/文件本次读不了，其中的作品暂不判缺失">⚠ 扫描不完整：${(h.unreadable_dirs || []).length} 项不可读 · 缺失判定已暂缓</span>` : '') +
    (miss ? `<button type="button" class="health-badge miss" title="点击查看具体是哪些作品" onclick="showLibHealthDetail('missing')">⚠ 文件缺失 ${miss}</button>` : '') +
    (pend ? `<button type="button" class="health-badge miss" title="点击查看多候选移动 / 同名不同内容" onclick="showLibHealthDetail('pending')">❓️ 待确认 ${pend}</button>` : '') +
    (norm ? `<button type="button" class="health-badge miss" title="点击预览并确认转为 PNG" onclick="openNormalizePreview()">🖼️ 可转为 PNG ${norm}</button>` : '') +
    (empty ? `<button type="button" class="health-badge empty" title="点击查看具体是哪些空文件夹" onclick="showLibHealthDetail('empty')">📁 空目录 ${empty}</button>` : '') +
    (bad ? `<button type="button" class="health-badge bad" title="点击查看具体是哪些损坏文件" onclick="showLibHealthDetail('corrupt')">💥 损坏 ${bad}</button>` : '') +
    (csLine || `<button class="btn ghost" onclick="startLibraryCheck()">🔍 检查全部</button>`) +
    (cs.state === 'issues' && rc && !rc.bar_dismissed
      ? `<button class="btn ghost icon-btn" title="收起这条提示（报告不删；下次检查会重新显示）" onclick="dismissCheckBar()">✕</button>` : '') +
    (miss ? `<button class="btn danger" onclick="openMissingCleanup()">🗑️ 清理缺失</button>` : '');
}

// 点击健康条徽标 → 看具体是哪些空文件夹 / 缺失作品 / 损坏文件 / 待确认项
window.showLibHealthDetail = function (kind) {
  const h = window._libHealth || {};
  if (kind === 'pending') {
    const items = [
      ...((h.pending || []).map(x => ({
        label: '多候选移动',
        path: x.path || '',
        detail: (x.candidates || [])
          .map(c => `#${c.artwork_id} p${c.page}（${c.local_path || '无旧路径'}）`).join('、'),
      }))),
      ...((h.conflicts || []).map(x => ({
        label: '同名不同内容',
        path: x.path || '',
        detail: `已登记：${x.registered || '（无）'}（#${x.artwork_id} p${x.page}）`,
      }))),
    ];
    const rows = items.slice(0, 200).map(x =>
      `<li><b>${esc(x.label)}</b> <code>${esc(x.path)}</code><div class="hint">${esc(x.detail)}</div></li>`
    ).join('');
    openLibModal('❓️ 待确认明细', `<div class="lib-health-detail">
        <div class="hint">这些文件能对上多个候选或与已登记内容冲突，无法自动确定归属；自动对账不会改动它们。共 <b>${items.length}</b> 项。</div>
        ${items.length ? `<ul>${rows}</ul>` : '<div class="hint">当前没有待确认项。</div>'}
      </div>`, { lg: true });
    return;
  }
  const map = {
    empty: {
      title: '📁 空目录明细',
      note: '这些文件夹里已经没有任何图片。清理统一走整理预览：只删真正空的目录，含 PSD/TXT/隐藏文件的目录会保留。',
      items: h.empty_dirs || [],
      type: 'path',
      action: '<button class="btn danger" onclick="openTidyPreview()">🧹 打开整理预览</button>',
    },
    missing: {
      title: '⚠ 文件缺失明细',
      note: '数据库里有下载记录，但磁盘上的图片文件已经不存在。清理前会先预览并勾选具体作品。',
      items: h.missing_ids || [],
      type: 'id',
      action: '<button class="btn danger" onclick="openMissingCleanup()">🗑️ 预览并清理缺失</button>',
    },
    corrupt: {
      title: '💥 损坏文件明细',
      note: '文件还在，但无法正常打开。可到「🩺 体检」里用「重下修复」处理。',
      items: h.corrupt_files || [],
      type: 'path',
      action: '',
    },
  };
  const cfg = map[kind];
  if (!cfg) return;
  const arr = cfg.items;
  const rows = arr.slice(0, 200).map(x => {
    const v = String(x);
    if (cfg.type === 'id') {
      return `<li><span class="id-chip" title="点击跳到图库定位这个作品" onclick="libFocusArtwork('${esc(v)}')">#${esc(v)}</span><span class="hint">磁盘文件已丢失</span></li>`;
    }
    return `<li><code>${esc(v)}</code><button class="btn ghost mini" title="在资源管理器中打开" onclick="openHealthPath('${esc(v)}')">📂 打开</button></li>`;
  }).join('');
  const more = arr.length > 200 ? `<div class="hint">…其余 ${arr.length - 200} 项从略</div>` : '';
  openLibModal(cfg.title, `<div class="lib-health-detail">
      <div class="hint">${cfg.note} 共 <b>${arr.length}</b> 项。</div>
      ${arr.length ? `<ul>${rows}</ul>${more}` : '<div class="hint">当前没有这类问题。</div>'}
      ${arr.length && cfg.action ? `<div class="btn-row">${cfg.action}</div>` : ''}
    </div>`, { lg: true });
};

window.openHealthPath = async function (p) {
  try {
    await api('/api/library/open-folder', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: p }),
    });
  } catch (e) { toast('打开失败: ' + e.message, 'err'); }
};

// 收起图库顶部那条体检汇总 (落盘记住; 下次真跑体检自动恢复)
window.dismissCheckBar = async function () {
  try {
    await api('/api/library/check-report/dismiss', { method: 'POST' });
    if (lastCheckReport) lastCheckReport.bar_dismissed = '1';
    paintLibHealth();
    toast('已收起这条提示（报告还在「🩺 体检」里，下次体检会自动重新显示）', 'ok');
  } catch (e) { toast('收起失败: ' + e.message, 'err'); }
};

// 清理缺失: 预览只读; 确认后由后台任务复核、清理记录并（可选）回收残留文件。
// 进度与结果都放在原弹窗里; 关闭后任务继续, 重开凭会话任务号接回。
const MISS_TASK_KEY = 'vixiq.miss.task';
let _missTaskId = '';
try { _missTaskId = sessionStorage.getItem(MISS_TASK_KEY) || ''; } catch (e) {}
let _missTimer = null;
let _missGen = 0;
let _missInFlight = false;
let _missStarting = false;
let _missStartSeq = 0;
let _missLast = null;
let _missRefreshedFor = '';

function missSessionSet(id) {
  try {
    if (id) sessionStorage.setItem(MISS_TASK_KEY, id);
    else sessionStorage.removeItem(MISS_TASK_KEY);
  } catch (e) {}
}

function missModalAlive() {
  const m = $('#lib-modal');
  return !!(m && m.style.display !== 'none' && $('#miss-progress'));
}

function stopMissPolling() {
  _missGen += 1;
  if (_missTimer) { clearTimeout(_missTimer); _missTimer = null; }
  _missInFlight = false;
}

function ensureMissControls() {
  const host = $('#miss-progress');
  if (!host) return null;
  if (host.dataset.ready !== '1') {
    host.innerHTML = opProgressHtml('miss-flow', {
        mode: 'flow', text: '正在复核所选作品…' }) +
      opProgressHtml('miss-count', {
        mode: 'count', label: '清理缺失作品',
        text: '已处理 0／0 个作品', hidden: true });
    host.dataset.ready = '1';
  }
  return host;
}

function resetMissReveal() {
  const host = $('#miss-progress');
  if (!host) return;
  if (host.querySelectorAll) {
    host.querySelectorAll('.op-progress').forEach(el => {
      el.classList.remove('op-fade-in', 'op-shown');
      delete el.dataset.opReveal;
    });
  }
  opRevealProgressIn(host);
}

function showMissFlow(text) {
  const area = $('#miss-task');
  if (area) area.classList.remove('hidden');
  ensureMissControls();
  opProgressPaint('miss-flow', {
    mode: 'flow', hidden: false, stage: text, text,
  });
  opProgressPaint('miss-count', { mode: 'count', hidden: true });
}

function missTaskShell(initialText) {
  openLibModal('🗑️ 清理缺失记录',
    '<div id="miss-task" class="hidden"><div id="miss-progress"></div></div>'
    + '<div id="miss-note" class="hint"></div>'
    + '<div id="miss-result"></div>', { lg: true });
  opClaimModal('library-missing');
  ensureMissControls();
  resetMissReveal();
  showMissFlow(initialText || '正在复核所选作品…');
}

function missRunningHint(task) {
  const stage = task && task.stage;
  if (stage === 'checking') return '正在重新核对磁盘与所选作品…';
  if (stage === 'verifying') return '正在最终复核所选作品，确认仍然缺失…';
  if (stage === 'cleaning') {
    const parts = [];
    if (Number(task.cleaned || 0)) parts.push(`已清理 ${task.cleaned}`);
    if (Number(task.skipped || 0)) parts.push(`跳过 ${task.skipped}`);
    if (Number(task.failed || 0)) parts.push(`失败 ${task.failed}`);
    return parts.length ? parts.join(' · ') : '正在清理索引记录…';
  }
  if (stage === 'recycling') {
    return Number(task.recycled || 0)
      ? `已回收残留文件 ${task.recycled} 个…`
      : '正在回收残留文件…';
  }
  return '';
}

function missPaintTask(task) {
  const area = $('#miss-task');
  const note = $('#miss-note');
  const running = !!(task && task.status === 'running');
  if (!running) {
    if (area) area.classList.add('hidden');
    return;
  }
  if (area) area.classList.remove('hidden');
  ensureMissControls();
  const stage = task.stage || 'checking';
  const total = Number(task.total || 0);
  const done = Math.min(Number(task.done || 0),
                        total || Number(task.done || 0));
  let text = '正在复核所选作品…';
  if (stage === 'verifying') text = '正在最终复核所选作品…';
  else if (stage === 'cleaning') text = '正在清理索引记录…';
  else if (stage === 'recycling') text = '正在回收残留文件…';
  opProgressPaint('miss-flow', {
    mode: 'flow', hidden: false, stage: text, text,
  });
  opProgressPaint('miss-count', {
    mode: 'count', hidden: !(total > 0 && done > 0), done, total,
    label: '清理缺失作品', stage: '清理作品',
    text: `已处理 ${done}／${total} 个作品`,
  });
  if (note) note.textContent = missRunningHint(task);
}

function missPaintResult(task) {
  const note = $('#miss-note');
  const list = $('#miss-result');
  if (!note || !list) return;
  const res = (task && task.result) || {};
  const cleaned = Number(res.cleaned || 0);
  const skipped = res.skipped_items || [];
  const failed = res.failed_items || [];
  const recycled = Number(res.recycled || 0);
  const rfail = res.recycle_failed || [];
  const rskip = res.recycle_skipped || [];
  let html = `<div class="hint"><b>已清理 ${cleaned} 条缺失记录</b>`
    + ` · 跳过 ${skipped.length} 个 · 失败 ${failed.length} 个`;
  if (res.recycle_files) html += ` · 已回收残留文件 ${recycled} 个`;
  if (rskip.length) html += ` · 回收前跳过 ${rskip.length} 个文件`;
  html += '</div>';
  if (res.scan_incomplete) {
    html += '<div class="hint">⚠ 本次扫描不完整，部分范围未能核实；未纳入候选的缺失作品请下次预览处理。</div>';
  }
  if (cleaned && res.recycle_files && rfail.length) {
    html += `<div class="hint err-text">记录已清理，但 ${rfail.length} 个残留文件`
      + '未能送入 Windows 回收站，需要在磁盘上手动处理。</div>';
  }
  if (failed.length) {
    html += '<div class="hint">失败原因：</div><ul>'
      + failed.map(x => `<li><b>#${esc(x.artwork_id)}</b> ${esc(x.reason || '')}</li>`).join('')
      + '</ul>';
  }
  if (skipped.length) {
    html += '<div class="hint">已跳过：</div><ul>'
      + skipped.map(x => `<li><b>#${esc(x.artwork_id)}</b> ${esc(x.reason || '')}</li>`).join('')
      + '</ul>';
  }
  if (rfail.length) {
    html += '<div class="hint">未能回收的文件：</div><ul>'
      + rfail.slice(0, 20).map(p => `<li><code>${esc(p)}</code></li>`).join('')
      + '</ul>';
  }
  if (rskip.length) {
    html += '<div class="hint">复核后出现/被替换，未回收的文件：</div><ul>'
      + rskip.slice(0, 20).map(x => `<li><code>${esc(x.path)}</code> `
        + `${esc(x.reason || '')}</li>`).join('')
      + '</ul>';
  }
  html += '<div class="btn-row">'
    + '<button class="btn accent" onclick="missResetToPreview()">重新预览</button>'
    + '<button class="btn ghost" onclick="closeLibModal()">关闭</button></div>';
  note.innerHTML = html;
  list.innerHTML = '';
  if (task && task.id && _missRefreshedFor !== task.id) {
    _missRefreshedFor = task.id;
    try {
      libSelected.clear();
      void libSync();
      loadLibrary(); loadStats(); loadLibFacets();
    } catch (e) {}
  }
}

function missPaintError(task) {
  const note = $('#miss-note');
  const list = $('#miss-result');
  if (!note || !list) return;
  note.innerHTML = `清理失败：${esc((task && task.error) || '未知错误')}`
    + '<div class="btn-row">'
    + '<button class="btn ghost" onclick="missResetToPreview()">重新预览</button>'
    + '<button class="btn ghost" onclick="closeLibModal()">关闭</button></div>';
  list.innerHTML = '';
}

function renderMissTask(task) {
  if (!missModalAlive()) return;
  missPaintTask(task);
  if (task && task.status === 'running') return;
  if (task && task.status === 'error') missPaintError(task);
  else missPaintResult(task);
}

async function loadMissTask(force) {
  if (!missModalAlive()) return;
  if (!force && (_missStarting || _missTimer || _missInFlight)) return;
  if (!_missTaskId) {
    missSessionSet('');
    missPaintError({ error: '上次清理任务已失效，请重新预览' });
    return;
  }
  const gen = ++_missGen;
  _missInFlight = true;
  let d = null;
  try {
    d = await opFetchJson('/api/library/clean-missing/task?id='
                          + encodeURIComponent(_missTaskId), 5000);
  } catch (e) {
    if (gen !== _missGen) return;
    _missInFlight = false;
    if (!missModalAlive()) { stopMissPolling(); return; }
    if (!_missLast) _missLast = { status: 'error', stage: '', result: null,
                                  error: '读取清理状态失败：' + (e.message || e) };
    renderMissTask(_missLast);
    if (!_missTimer) {
      _missTimer = setTimeout(() => { _missTimer = null; loadMissTask(true); }, 1000);
    }
    return;
  }
  if (gen !== _missGen) return;
  _missInFlight = false;
  if (!missModalAlive()) { stopMissPolling(); return; }
  if (!d || d.status !== 'ok' || !d.task) {
    missSessionSet('');
    _missTaskId = '';
    missPaintError({ error: '上次清理任务已失效，请重新预览' });
    stopMissPolling();
    return;
  }
  _missLast = d.task;
  renderMissTask(d.task);
  if (d.task.status === 'running') startMissPolling();
}

function startMissPolling() {
  if (_missTimer || _missInFlight) return;
  const gen = ++_missGen;
  const tick = async () => {
    _missTimer = null;
    if (gen !== _missGen) return;
    if (!missModalAlive()) { stopMissPolling(); return; }
    _missInFlight = true;
    let d = null;
    try {
      d = await opFetchJson('/api/library/clean-missing/task?id='
                            + encodeURIComponent(_missTaskId), 5000);
    } catch (e) {
      if (gen !== _missGen) return;
      _missInFlight = false;
      if (!missModalAlive()) { stopMissPolling(); return; }
      _missTimer = setTimeout(tick, 1000);   // 保留最后进度, 继续查
      return;
    }
    if (gen !== _missGen) return;
    _missInFlight = false;
    if (!missModalAlive()) { stopMissPolling(); return; }
    if (!d || d.status !== 'ok' || !d.task) {
      missSessionSet('');
      _missTaskId = '';
      missPaintError({ error: '上次清理任务已失效，请重新预览' });
      stopMissPolling();
      return;
    }
    _missLast = d.task;
    renderMissTask(d.task);
    if (d.task.status === 'running') {
      _missTimer = setTimeout(tick, 800);
      return;
    }
    stopMissPolling();
  };
  tick();
}

async function openMissingPreview() {
  stopMissPolling();
  _missTaskId = '';
  missSessionSet('');
  _missLast = null;
  _missStarting = false;
  openLibModal('🗑️ 清理缺失记录',
    '<div id="miss-preview-progress">'
    + opProgressHtml('miss-preview-flow', {
        mode: 'flow', text: '正在核对缺失作品…' })
    + '</div><div class="hint">正在读取缺失作品…</div>', { lg: true });
  opClaimModal('library-missing');
  let r = null;
  try {
    r = await api('/api/library/missing-items');
  } catch (e) {
    $('#lib-modal-body').innerHTML =
      `<div class="hint">读取失败：${esc(e.message || '未知错误')}</div>`
      + '<div class="btn-row">'
      + '<button class="btn ghost" onclick="openMissingPreview()">重试</button>'
      + '<button class="btn ghost" onclick="closeLibModal()">关闭</button></div>';
    return;
  }
  if (r && r.root_available === false) {
    $('#lib-modal-body').innerHTML =
      '<div class="hint">⚠ 图库不可用：磁盘未连接或图库目录无法访问。</div>'
      + '<div class="btn-row">'
      + '<button class="btn ghost" onclick="openMissingPreview()">重试</button>'
      + '<button class="btn ghost" onclick="closeLibModal()">关闭</button></div>';
    return;
  }
  const err = apiErr(r);
  if (err) {
    $('#lib-modal-body').innerHTML =
      `<div class="hint">读取失败：${esc(err)}</div>`
      + '<div class="btn-row">'
      + '<button class="btn ghost" onclick="openMissingPreview()">重试</button>'
      + '<button class="btn ghost" onclick="closeLibModal()">关闭</button></div>';
    return;
  }
  const items = (r && r.items) || [];
  window._missingPreview = items;
  if (!items.length) {
    $('#lib-modal-body').innerHTML =
      '<div class="hint">当前没有被判定为「文件缺失」的作品。</div>'
      + '<div class="btn-row"><button class="btn ghost" onclick="closeLibModal()">关闭</button></div>';
    return;
  }
  const rows = items.map(it => {
    const files = (it.paths || []).filter(p => p.exists).map(p => p.rel);
    const fileHint = files.length
      ? `残留文件 ${files.length} 个：${esc(files.slice(0, 3).join('、'))}${files.length > 3 ? '…' : ''}`
      : '磁盘上已无对应文件';
    return `<li class="miss-clean-item">
      <label><input type="checkbox" class="miss-clean-cb" value="${esc(it.artwork_id)}" checked>
        <b>${esc(it.title || '（无标题）')}</b>
        <span class="hint">#${esc(it.artwork_id)}${it.author_name ? ' · ' + esc(it.author_name) : ''}</span>
      </label>
      <div class="hint">${fileHint}</div>
    </li>`;
  }).join('');
  const dirs = (r.unreadable_dirs || []).slice(0, 8).join('、');
  $('#lib-modal-body').innerHTML = `
    <div class="hint">只清理勾选的作品。执行前会重新核对，文件已恢复的会自动跳过。</div>
    ${r.scan_incomplete ? `<div class="hint">⚠ 本次扫描不完整，受影响范围：${esc(dirs || '部分目录')}；相应缺失判定已暂缓，仅列出可确证缺失的作品。</div>` : ''}
    <div class="hint" style="margin:8px 0">
      <label><input type="checkbox" id="miss-clean-all" checked onchange="toggleMissingAll(this.checked)"> 全选（${items.length} 个作品）</label>
    </div>
    <ul class="miss-clean-list">${rows}</ul>
    <div class="btn-row">
      <button class="btn danger" onclick="applyMissingCleanup(false)">只清理索引记录</button>
      <button class="btn danger" onclick="applyMissingCleanup(true)">清理索引并回收残留文件</button>
      <button class="btn ghost" onclick="openMissingPreview()">重新读取</button>
      <button class="btn ghost" onclick="closeLibModal()">取消</button>
    </div>`;
}

window.missResetToPreview = function () {
  stopMissPolling();
  _missTaskId = '';
  missSessionSet('');
  _missLast = null;
  _missStarting = false;
  void openMissingPreview();
};

async function attachMissTask() {
  missTaskShell('正在读取清理任务…');
  const note = $('#miss-note');
  if (note) note.textContent = '正在读取清理任务…';
  await loadMissTask(true);
}

window.openMissingCleanup = async function () {
  if (_missTaskId) { await attachMissTask(); return; }
  await openMissingPreview();
};

// 旧 cleanMissing() 保留为入口别名, 不再直接清全库。
async function cleanMissing() { return openMissingCleanup(); }

window.toggleMissingAll = function (on) {
  $$('.miss-clean-cb').forEach(cb => { cb.checked = !!on; });
};

window.applyMissingCleanup = async function (recycleFiles) {
  if (_missStarting) return;
  const ids = $$('.miss-clean-cb').filter(cb => cb.checked).map(cb => cb.value);
  if (!ids.length) { toast('请先勾选要清理的作品', 'err'); return; }
  const tip = recycleFiles
    ? `清理 ${ids.length} 个缺失作品的索引记录，并把残留文件送进 Windows 回收站（可还原）？\n\n确认后仍会重新核对；文件已恢复的作品会自动跳过。`
    : `只清理 ${ids.length} 个缺失作品的索引记录？\n\n磁盘文件不动；执行前会重新核对，文件已恢复的作品会自动跳过。`;
  if (!confirm(tip)) return;
  if (_missStarting) return;
  _missStarting = true;
  const startSeq = ++_missStartSeq;
  stopMissPolling();
  missSessionSet('');
  _missTaskId = '';
  _missLast = null;
  missTaskShell('正在提交清理任务…');
  const note = $('#miss-note');
  if (note) note.textContent = '正在提交清理任务…';
  try {
    const r = await api('/api/library/clean-missing/task', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids, recycle_files: !!recycleFiles }),
    });
    if (startSeq !== _missStartSeq) return;
    if (r && (r.status === 'busy' || r.busy)) {
      const cur = r.task;
      if (cur && cur.status === 'running') {
        // 异批不能抢占: 接回正在执行的旧任务, 本批未受理
        _missTaskId = cur.id;
        missSessionSet(_missTaskId);
        _missLast = cur;
        renderMissTask(cur);
        startMissPolling();
        toast('已有清理任务在执行，已接回当前任务；本批未开始，可等它完成后再提交', 'err');
      } else {
        _missLast = { status: 'error', stage: '', result: null,
                      error: r.error || r.message || '已有清理任务在执行，请稍后再试' };
        renderMissTask(_missLast);
      }
      return;
    }
    const err = apiErr(r);
    if (err || !r || r.status !== 'ok' || !r.task) {
      throw new Error(err || '任务启动失败');
    }
    _missTaskId = r.task.id;
    missSessionSet(_missTaskId);
    _missLast = r.task;
    renderMissTask(r.task);
    if (r.task.status === 'running') startMissPolling();
  } catch (e) {
    if (startSeq !== _missStartSeq) return;
    stopMissPolling();
    _missLast = { status: 'error', stage: '', result: null,
                  error: (e.message || String(e)) };
    renderMissTask(_missLast);
  } finally {
    if (startSeq === _missStartSeq) _missStarting = false;
  }
};

// 同步磁盘索引结果: 分别展示新增/重连/缺失/待确认/失败, 缺失进入勾选清理
window.showSyncResult = function () {
  const r = window._syncResult || {};
  const miss = (r.missing_ids || []).length;
  const pend = (r.pending || []).length + (r.conflicts || []).length;
  const norm = (r.normalize_pending || []).length;
  const unread = (r.unreadable_dirs || []).length;
  const writeSkip = r.write_skipped || '';
  const autoN = Number(r.auto_png_converted) || 0;
  const autoErr = (r.auto_png_errors || []);
  const autoBad = autoErr.length ? `自动转换失败 ${autoErr.length} 张（${esc(autoErr[0].reason || '原因未知')}）` : '';
  const cell = (n, label) => `<div><b style="font-size:18px">${n}</b><div class="hint">${label}</div></div>`;
  const pendRows = [
    ...((r.pending || []).map(x => `<li><b>多候选移动</b> <code>${esc(x.path)}</code>` +
      `<div class="hint">${esc((x.candidates || []).map(c => `#${c.artwork_id} p${c.page}`).join('、'))}</div></li>`)),
    ...((r.conflicts || []).map(x => `<li><b>同名不同内容</b> <code>${esc(x.path)}</code>` +
      `<div class="hint">已登记：${esc(x.registered || '（无）')}</div></li>`)),
  ].join('');
  openLibModal('🔄 同步磁盘索引结果', `
    <div class="hint">${r.scan_incomplete
      ? '⚠ 本次扫描不完整：有目录/文件读不了，相应范围的缺失判定已暂缓。'
      : '✓ 扫描完整。'}</div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(90px,1fr));gap:8px;margin:12px 0;text-align:center">
      ${cell(r.new_pages_linked || 0, '新增')}
      ${cell(r.pages_relinked || 0, '重新关联')}
      ${cell(miss, '缺失')}
      ${cell(norm, '可转 PNG')}
      ${cell(pend, '待确认')}
      ${cell(writeSkip ? 1 : 0, '写库失败')}
    </div>
    ${writeSkip ? `<div class="hint">⚠ 写库被跳过：${esc(writeSkip)}（本次只完成了读取与对账）</div>` : ''}
    ${unread ? `<div class="hint">不可读 ${unread} 项：<code>${esc((r.unreadable_dirs || []).slice(0, 8).join('、'))}</code></div>` : ''}
    ${autoN || autoBad ? `<div class="hint" style="margin-top:10px">${autoN ? `本次同步已自动转为 PNG ${autoN} 张。` : ''}${autoBad ? `<span class="err-text">${autoBad}</span>` : ''}</div>` : ''}
    ${norm ? `<div class="hint" style="margin-top:10px">以下为可手动转为 PNG 的图片（确认后才会转换）：</div><ul>${(r.normalize_pending || []).map(x => `<li><b>${x.conflict ? '同页已有 PNG' : '可转为 PNG'}</b> <code>${esc(x.path || '')}</code><div class="hint">${x.conflict ? '图库当前使用：' + esc(x.registered || '（无）') + ' · 磁盘另有一份' : '当前格式 ' + esc(String(x.format || '').toUpperCase())}</div></li>`).join('')}</ul>
      <div class="btn-row"><button class="btn accent" onclick="closeLibModal();openNormalizePreview()">预览并转为 PNG（${norm}）</button></div>` : ''}
    ${pend ? `<div class="hint" style="margin-top:10px">待确认（自动对账不会改动这些条目）：</div><ul>${pendRows}</ul>` : ''}
    ${miss ? `<div class="btn-row"><button class="btn danger" onclick="closeLibModal();openMissingCleanup()">预览并清理缺失（${miss}）</button></div>` : ''}
    <div class="hint" style="margin-top:10px">扫描 ${r.scanned_images || 0} 张图片 · 库内作品 ${r.db_artwork_count || 0} 个</div>
  `, { lg: true });
};

// 4B-3: 同步发现的手动 JPG/WEBP/BMP/TIF → 预览确认后转 PNG
// 批量转 PNG 设计稿第五节: 初步核对用流动, 逐张预览/执行按真实张数计数。
let _normPreview = null;   // {id,state,stage,done,total,result}; 启动等待时暂无 id
let _normApply = null;     // 执行任务; 关闭弹窗后从原入口接回
let _normPreviewStart = null;  // 预览启动等待器 {seq}: 重开入口接回同一次等待
let _normApplyStart = null;    // 执行启动等待器 {seq}
let _normApplyPending = null;  // 被「另一批执行中」挡下的本批 {items,recycle,total,overlap}
let _normApplyBusyInfo = null; // {message,overlap}

function normalizePreviewOwner(id) { return 'normalize-preview:' + id; }
function normalizeApplyOwner(id) { return 'normalize-apply:' + id; }

function normalizePreviewProgressHtml() {
  return opProgressHtml('norm-preview-flow', {
      mode: 'flow', text: '正在核对候选格式与冲突…' }) +
    opProgressHtml('norm-preview-count', {
      mode: 'count', label: '生成预览', text: '已预览 0／0 张', hidden: true,
      textId: 'norm-preview-text', fillId: 'norm-preview-fill' }) +
    `<div class="hint" id="norm-preview-note">预览只生成转换结果，不改动图库文件。</div>`;
}

function normalizePreviewPaint(j) {
  const total = Number(j.total || 0);
  const counting = j.stage === '生成预览' || total > 0;
  if (counting) {
    opProgressPaint('norm-preview-flow', { mode: 'flow', hidden: true });
    const done = j.state === 'done' ? total : Math.min(Number(j.done || 0), total);
    opProgressPaint('norm-preview-count', {
      mode: 'count', hidden: false, done, total, label: '生成预览',
      stage: '生成预览', text: `已预览 ${done}／${total} 张`,
      textId: 'norm-preview-text', fillId: 'norm-preview-fill',
    });
  } else {
    opProgressPaint('norm-preview-flow', {
      mode: 'flow', hidden: false, stage: '正在核对候选格式与冲突',
      text: j.state === 'error' ? '预览失败' : '正在核对候选格式与冲突…',
    });
    opProgressPaint('norm-preview-count', { mode: 'count', hidden: true,
      textId: 'norm-preview-text' });
  }
  const note = $('#norm-preview-note');
  if (note) note.textContent = j.pollError
    ? `查询中断：${j.pollError}（保留最后进度，可继续查询）`
    : j.state === 'error' ? (j.error || '预览失败')
    : counting ? '正在逐张生成预览，确认后才会真正转换。'
    : '正在核对候选格式与冲突…';
}

function normalizePreviewWatch(jobId) {
  const owner = normalizePreviewOwner(jobId);
  return opTrackJob('normalize-preview', jobId, {
    url: '/api/library/normalize-pending/preview/job',
    errorText: '预览失败', timeoutText: '预览超时',
    onState: j => {
      if (!_normPreview || _normPreview.id !== jobId) return;
      _normPreview = { ...j };
      if (opModalMatches(owner)) normalizePreviewPaint(_normPreview);
    },
    onDone: j => {
      if (!_normPreview || _normPreview.id !== jobId) return;
      _normPreview = { ...j };
      if (opModalMatches(owner)) normalizePreviewShow(j.result || {});
    },
    onError: e => {
      if (!_normPreview || _normPreview.id !== jobId) return;
      if (e.job) {
        _normPreview = { ...e.job, state: 'error' };
        if (opModalMatches(owner)) normalizePreviewShowError();
        return;
      }
      _normPreview = { ..._normPreview, pollError: e.message };
      if (opModalMatches(owner)) normalizePreviewPaint(_normPreview);
    },
  });
}

function normalizePreviewShowError() {
  // 终态失败从原入口接回: 只展示上次原因, 用户点重试才发新请求
  const j = _normPreview || {};
  openLibModal('⚠ 预览失败', `
    <div class="hint err-text">${esc(j.error || '上次预览失败')}</div>
    <div class="hint">这是上一次任务的结果，点「重试预览」才会重新发送请求。</div>
    <div class="modal-actions">
      <button class="btn accent" onclick="normalizePreviewRetry()">🔄 重试预览</button>
      <button class="btn ghost" onclick="closeLibModal()">关闭</button>
    </div>`, { lg: true });
  opClaimModal('normalize-preview-error');
}

window.normalizePreviewRetry = function () {
  _normPreview = null;
  normalizePreviewStart();
};

function normalizePreviewResume() {
  const j = _normPreview;
  if (!j || !j.id) { normalizePreviewResumeStarting(); return; }
  openLibModal('🖼️ 转为 PNG',
    normalizePreviewProgressHtml() +
    '<div class="modal-actions"><button class="btn ghost" onclick="closeLibModal()">关闭</button></div>',
    { lg: true });
  opClaimModal(normalizePreviewOwner(j.id));
  normalizePreviewPaint(j);
  normalizePreviewWatch(j.id);
}

function normalizePreviewResumeStarting() {
  // 启动请求还在等任务号: 接回同一次等待, 重复点击不再 POST
  openLibModal('🖼️ 转为 PNG',
    normalizePreviewProgressHtml() +
    '<div class="modal-actions"><button class="btn ghost" onclick="closeLibModal()">关闭</button></div>',
    { lg: true });
  opClaimModal('normalize-preview-start');
  if (_normPreviewStart) _normPreviewStart.seq = opModalSeq();
  normalizePreviewPaint(_normPreview || { state: 'running' });
}

async function normalizePreviewStart() {
  if (_normPreviewStart) { normalizePreviewResumeStarting(); return; }
  _normPreview = { state: 'running', starting: true,
                   stage: '核对候选格式与冲突', done: 0, total: 0 };
  openLibModal('🖼️ 转为 PNG',
    normalizePreviewProgressHtml() +
    '<div class="modal-actions"><button class="btn ghost" onclick="closeLibModal()">取消</button></div>',
    { lg: true });
  opClaimModal('normalize-preview-start');
  const seq = opModalSeq();
  const waiter = { seq: 0 };     // 重开入口会把当前弹窗实例号绑定到这里
  _normPreviewStart = waiter;
  opProgressPaint('norm-preview-flow', {
    mode: 'flow', stage: '正在核对候选格式与冲突' });
  let start = null;
  try {
    start = await api('/api/library/normalize-pending/preview/job', { method: 'POST' });
  } catch (e) {
    if (_normPreviewStart === waiter) _normPreviewStart = null;
    _normPreview = { state: 'error', error: '预览失败：' + e.message };
    if (opModalSame(waiter.seq || seq)) normalizePreviewShowError();
    return;
  }
  if (_normPreviewStart === waiter) _normPreviewStart = null;
  const waitSeq = waiter.seq || seq;
  const same = opModalSame(waitSeq);
  if (!start || start.status !== 'ok' || !start.job_id) {
    _normPreview = { state: 'error',
                     error: '预览失败：'
                       + ((start && (start.error || start.message)) || '未知错误') };
    if (same) normalizePreviewShowError();
    return;
  }
  _normPreview = { id: start.job_id, state: 'running',
                   stage: '核对候选格式与冲突', done: 0,
                   total: Number(start.total || 0) };
  // 迟到回包只保存任务状态并从入口接回, 不接管用户后来打开的弹窗
  if (same) opClaimModal(normalizePreviewOwner(start.job_id));
  normalizePreviewWatch(start.job_id);
}

window.openNormalizePreview = function () {
  // 重新进入入口: 执行中 / 预览中 / 待重试 / 最近结果 分别接回
  if (_normApply && _normApply.state === 'running') { normalizeApplyResume(); return; }
  if (_normPreview && _normPreview.state === 'running') {
    if (_normPreview.id) normalizePreviewResume();
    else normalizePreviewResumeStarting();
    return;
  }
  if (_normApplyPending) { normalizeApplyShowBusy(); return; }
  if (_normApply && _normApply.state === 'error') { normalizeApplyShowError(); return; }
  if (_normPreview && _normPreview.state === 'error') { normalizePreviewShowError(); return; }
  if (_normPreview && _normPreview.state === 'done' && _normPreview.result) {
    normalizePreviewShow(_normPreview.result); return;
  }
  if (_normApply && _normApply.state === 'done' && _normApply.result) {
    normalizeApplyShowResult(_normApply.result, true); return;
  }
  normalizePreviewStart();
};

function normalizePreviewShow(r) {
  const items = r.items || [];
  const ready = items.filter(x => x.preview_id);
  const conflicts = items.filter(x => x.status === 'conflict' || x.target_exists);
  const errors = items.filter(x => x.status === 'error');
  const chosen = items.filter(x => x.status === 'chosen');
  window._normalizePreview = { ready };
  const fmt = (x, k) => fmtSize(Number(x[k]) || 0);
  const readyRows = ready.map(x => {
    const saved = Number(x.saved_bytes) || 0;
    return `<li><b>${esc(x.name || x.path)}</b>` +
      `<div class="hint">${esc(String(x.format || '').toUpperCase())} ${fmt(x, 'size')}` +
      ` → PNG ${fmt(x, 'png_size')} · ${saved >= 0 ? '预计节省' : '预计变大'} ` +
      `${fmtSize(Math.abs(saved))}${x.saved_pct != null ? '（' + Math.abs(x.saved_pct) + '%）' : ''}` +
      `${x.artwork_id ? ' · #' + esc(String(x.artwork_id)) + ' p' + (Number(x.page) + 1) : ''}</div></li>`;
  }).join('');
  const conflictRows = conflicts.map(x =>
    `<li><b>${esc(x.name || x.path)}</b><div class="hint">` +
    `图库当前使用：${esc(x.registered || '（无）')}（${esc(String(x.registered_format || 'PNG').toUpperCase())}）<br>` +
    `磁盘另有一份：${esc(x.path)}（${esc(String(x.format || '').toUpperCase())}）</div></li>`
  ).join('');
  const errorRows = errors.map(x =>
    `<li><b>${esc(x.name || x.path)}</b><div class="hint">${esc(x.error || '无法转换')}</div></li>`
  ).join('');
  const chosenRows = chosen.map(x =>
    `<li><b>${esc(x.name || x.path)}</b><div class="hint">${esc(x.error || '该页已主动选用 JPG，继续沿用')}</div></li>`
  ).join('');
  const totalBefore = Number(r.total_size) || 0;
  const totalAfter = Number(r.total_png_size) || 0;
  const totalSaved = Number(r.saved_bytes) || 0;
  const _autoN = Number((window._syncResult || {}).auto_png_converted) || 0;
  const _autoErr = ((window._syncResult || {}).auto_png_errors || []);
  openLibModal('🖼️ 转为 PNG', `
    <div class="hint">${_autoN ? `本次同步已自动转为 PNG ${_autoN} 张；` : ''}以下为可手动转为 PNG 的静态图片，确认后才会转换；同页已有 PNG 的条目不会自动替换。${_autoErr.length ? ` 另有 ${_autoErr.length} 张自动转换失败（${esc(_autoErr[0].reason || '原因未知')}），已保留原格式。` : ''}</div>
    ${ready.length ? `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:8px;margin:12px 0;text-align:center">
      <div><b style="font-size:18px">${ready.length}</b><div class="hint">可转 PNG</div></div>
      <div><b style="font-size:18px">${fmtSize(totalBefore)}</b><div class="hint">当前大小</div></div>
      <div><b style="font-size:18px">${fmtSize(totalAfter)}</b><div class="hint">PNG 预计</div></div>
      <div><b style="font-size:18px">${totalSaved >= 0 ? '节省 ' : '变大 '}${fmtSize(Math.abs(totalSaved))}</b><div class="hint">预计空间变化</div></div>
    </div>
    <div class="hint">转换计划：</div><ul>${readyRows}</ul>` : '<div class="hint">当前没有可转换的待处理项。</div>'}
    ${conflictRows ? `<div class="hint" style="margin-top:10px">同页冲突（图库当前使用 / 磁盘另有一份，需先手动处理）：</div><ul>${conflictRows}</ul>` : ''}
    ${errorRows ? `<div class="hint" style="margin-top:10px">无法转换：</div><ul>${errorRows}</ul>` : ''}
    ${chosenRows ? `<div class="hint" style="margin-top:10px">沿用 JPG（不再转换）：</div><ul>${chosenRows}</ul>` : ''}
    ${ready.length ? `<label class="hint" style="display:flex;align-items:center;gap:8px;margin-top:12px">
      <input type="checkbox" id="norm-recycle-old" checked> 转换后把旧文件送进系统回收站（可在系统回收站还原）
    </label>` : ''}
    ${opProgressHtml('norm-apply-count', {
      mode: 'count', label: '执行转换', text: '已处理 0／0 张', hidden: true })}
    <div class="btn-row" style="margin-top:12px">
      <button class="btn accent" id="norm-apply-btn" ${ready.length ? '' : 'disabled'} onclick="applyNormalizePending()">确认转为 PNG${ready.length ? '（' + ready.length + '）' : ''}</button>
      <button class="btn ghost" onclick="normalizeRestartPreview()">重新预览</button>
      <button class="btn ghost" onclick="closeLibModal()">取消</button>
    </div>
  `, { lg: true });
  opClaimModal(_normPreview && _normPreview.id
    ? normalizePreviewOwner(_normPreview.id) : 'normalize-preview-result');
}

function normalizeApplyProgressHtml(done, total) {
  return opProgressHtml('norm-apply-count', {
    mode: 'count', label: '执行转换',
    text: `已处理 ${Number(done || 0)}／${Number(total || 0)} 张` });
}

window.applyNormalizePending = async function () {
  const st = window._normalizePreview;
  if (!st || !st.ready.length) return;
  if (_normApply && _normApply.state === 'running') {
    normalizeApplyResume(); return;
  }
  if (_normApplyStart) { normalizeApplyResume(); return; }
  const btn = document.getElementById('norm-apply-btn');
  if (btn) { btn.disabled = true; btn.textContent = '转换中…'; }
  const recycleEl = document.getElementById('norm-recycle-old');
  const recycle = !recycleEl || recycleEl.checked;
  return normalizeApplyStart(
    st.ready.map(x => ({ preview_id: x.preview_id, path: x.path })),
    recycle, st.ready.length);
};

async function normalizeApplyStart(items, recycle, total) {
  if (_normApplyStart) { normalizeApplyResume(); return; }
  total = Number(total || items.length || 0);
  _normApply = { state: 'running', starting: true, done: 0, total,
                 stage: '执行转换' };
  openLibModal('🖼️ 转为 PNG',
    '<div class="hint">正在启动转换任务…</div>' +
    normalizeApplyProgressHtml(0, total) +
    '<div class="modal-actions"><button class="btn ghost" onclick="closeLibModal()">关闭</button></div>',
    { lg: true });
  opClaimModal('normalize-apply-start');
  const seq = opModalSeq();
  const waiter = { seq: 0 };     // 重开入口会把当前弹窗实例号绑定到这里
  _normApplyStart = waiter;
  normalizeApplyPaint(_normApply);
  let start = null;
  try {
    start = await api('/api/library/normalize-pending/apply/job', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items, recycle_old: recycle }),
    });
  } catch (e) {
    if (_normApplyStart === waiter) _normApplyStart = null;
    _normApply = { state: 'error', error: '转换失败：' + e.message,
                   retry: { items, recycle, total } };
    if (opModalSame(waiter.seq || seq)) normalizeApplyShowError();
    return;
  }
  if (_normApplyStart === waiter) _normApplyStart = null;
  const waitSeq = waiter.seq || seq;
  const same = opModalSame(waitSeq);
  if (start && start.busy) {
    // 另一批正在执行: 本批尚未开始, 保留清单与选项供稍后重试
    _normApply = null;
    _normApplyPending = { items, recycle, total,
                          overlap: !!start.overlap };
    _normApplyBusyInfo = {
      message: start.message || '已有另一批转换正在执行',
      overlap: !!start.overlap,
    };
    if (same) normalizeApplyShowBusy();
    return;
  }
  if (!start || start.status !== 'ok' || !start.job_id) {
    const msg = (start && (start.error || start.message)) || '未知错误';
    _normApply = { state: 'error', error: '转换失败：' + msg,
                   retry: { items, recycle, total } };
    if (same) normalizeApplyShowError();
    return;
  }
  _normApply = { id: start.job_id, state: 'running', done: 0,
                 total: Number(start.total || total || items.length),
                 stage: '执行转换' };
  _normPreview = null;   // 预览令牌已被本次执行消费, 入口再进时重新预览
  // 迟到回包只保存任务状态并继续跟踪, 不认领用户后来打开的弹窗
  if (same) opClaimModal(normalizeApplyOwner(start.job_id));
  normalizeApplyWatch(start.job_id);
}

function normalizeApplyShowBusy() {
  const info = _normApplyBusyInfo || {};
  const p = _normApplyPending;
  const canRetry = !!(p && !info.overlap);
  openLibModal('⚠ 另一批转换正在执行', `
    <div class="hint err-text">${esc(info.message || '已有另一批转换正在执行')}</div>
    <div class="hint">${canRetry
      ? '本批尚未开始。等那一批完成后可点「重试本批」，不用重新预览。'
      : '本批与正在执行的任务共用同一份预览，等它完成后请重新预览再确认。'}</div>
    <div class="modal-actions">
      ${canRetry ? '<button class="btn accent" onclick="normalizeApplyRetryPending()">🔄 重试本批</button>' : ''}
      <button class="btn ${canRetry ? 'ghost' : 'accent'}" onclick="normalizeRestartPreview()">重新预览</button>
      <button class="btn ghost" onclick="closeLibModal()">关闭</button>
    </div>`, { lg: true });
  opClaimModal('normalize-apply-busy');
}

function normalizeApplyShowError() {
  // 终态失败从原入口接回: 展示上次原因, 用户点重试/重新预览才发新请求
  const j = _normApply || {};
  const r = j.retry;
  const canRetry = !!(r && r.items && r.items.length);
  openLibModal('⚠ 转换失败', `
    <div class="hint err-text">${esc(j.error || '上次转换失败')}</div>
    <div class="hint">这是上一次任务的结果，点「重试转换」或「重新预览」后才会重新发送请求。</div>
    <div class="modal-actions">
      ${canRetry ? '<button class="btn accent" onclick="normalizeApplyRetryFailed()">🔄 重试转换</button>' : ''}
      <button class="btn ${canRetry ? 'ghost' : 'accent'}" onclick="normalizeRestartPreview()">重新预览</button>
      <button class="btn ghost" onclick="closeLibModal()">关闭</button>
    </div>`, { lg: true });
  opClaimModal('normalize-apply-error');
}

window.normalizeApplyRetryFailed = function () {
  const r = _normApply && _normApply.retry;
  if (!r || !r.items || !r.items.length) { normalizeRestartPreview(); return; }
  _normApply = null;
  normalizeApplyStart(r.items, r.recycle, r.total);
};

window.normalizeApplyRetryPending = function () {
  const p = _normApplyPending;
  if (!p) { openNormalizePreview(); return; }
  _normApplyPending = null;
  _normApplyBusyInfo = null;
  _normApply = null;
  normalizeApplyStart(p.items, p.recycle, p.total);
};

// 结果页/计划页的「重新预览」: 清掉最近结果, 从入口重新核对候选
window.normalizeRestartPreview = function () {
  _normApply = null;
  _normPreview = null;
  _normApplyPending = null;
  _normApplyBusyInfo = null;
  normalizePreviewStart();
};

function normalizeApplyReset(total) {
  const btn = document.getElementById('norm-apply-btn');
  if (btn) {
    btn.disabled = false;
    btn.textContent = '确认转为 PNG' + (total ? `（${total}）` : '');
  }
  opProgressPaint('norm-apply-count', { mode: 'count', hidden: true });
}

function normalizeApplyPaint(j) {
  const total = Number(j.total || 0);
  const done = j.state === 'done' ? total : Math.min(Number(j.done || 0), total);
  opProgressPaint('norm-apply-count', {
    mode: 'count', hidden: false, done, total, label: '执行转换',
    stage: '执行转换', text: `已处理 ${done}／${total} 张`,
  });
  const btn = document.getElementById('norm-apply-btn');
  if (btn) { btn.disabled = true; btn.textContent = '转换中…'; }
}

function normalizeApplyResume() {
  if (!_normApply || !_normApply.id) { normalizeApplyResumeStarting(); return; }
  const j = _normApply;
  openLibModal('🖼️ 转为 PNG',
    '<div class="hint">正在执行转换，分母为本次确认转换的数量。</div>' +
    normalizeApplyProgressHtml(j.done, j.total) +
    '<div class="modal-actions"><button class="btn ghost" onclick="closeLibModal()">关闭</button></div>',
    { lg: true });
  opClaimModal(normalizeApplyOwner(j.id));
  normalizeApplyPaint(j);
  normalizeApplyWatch(j.id);
}

function normalizeApplyResumeStarting() {
  const j = _normApply || { state: 'running', done: 0, total: 0 };
  openLibModal('🖼️ 转为 PNG',
    '<div class="hint">正在启动转换任务…</div>' +
    normalizeApplyProgressHtml(j.done, j.total) +
    '<div class="modal-actions"><button class="btn ghost" onclick="closeLibModal()">关闭</button></div>',
    { lg: true });
  opClaimModal('normalize-apply-start');
  if (_normApplyStart) _normApplyStart.seq = opModalSeq();
  normalizeApplyPaint(j);
}

function normalizeApplyWatch(jobId) {
  const owner = normalizeApplyOwner(jobId);
  return opTrackJob('normalize-apply', jobId, {
    url: '/api/library/normalize-pending/apply/job',
    errorText: '转换失败', timeoutText: '转换超时',
    onState: j => {
      if (!_normApply || _normApply.id !== jobId) return;
      _normApply = { ...j };
      if (opModalMatches(owner)) normalizeApplyPaint(_normApply);
    },
    onDone: async j => {
      if (!_normApply || _normApply.id !== jobId) return;
      const modalSeq = opModalSeq();
      const shown = opModalMatches(owner);
      _normApply = { ...j, state: 'done', result: j.result || {} };
      if (shown) {
        normalizeApplyPaint(_normApply);
        await new Promise(r => setTimeout(r, 250));
      }
      await libSync(false, false);
      loadLibrary(); loadStats(); loadLibFacets();
      // 绘制与图库刷新期间可能换了弹窗: 只更新仍属于本任务的同一个实例
      if (shown && opModalMatches(owner) && opModalSame(modalSeq)) {
        normalizeApplyShowResult(j.result || {}, false);
      }
    },
    onError: e => {
      if (!_normApply || _normApply.id !== jobId) return;
      if (e.job) {
        _normApply = { ...e.job, state: 'error' };
        if (opModalMatches(owner)) normalizeApplyShowError();
        return;
      }
      _normApply = { ..._normApply, pollError: e.message };
      if (opModalMatches(owner)) {
        const el = document.querySelector('#lib-modal .modal-actions');
        if (el) el.innerHTML =
          `<button class="btn accent" onclick="normalizeApplyResume()">🔄 继续查询</button>` +
          '<button class="btn ghost" onclick="closeLibModal()">关闭</button>';
      }
    },
  });
}

function normalizeApplyShowResult(r, fromEntry) {
  const items = r.items || [];
  const fails = items.filter(x => x.status !== 'ok');
  const recycleFails = items.filter(x => x.status === 'ok' && (x.recycle_failed || []).length);
  const kept = items.filter(x => x.status === 'ok' && x.recycle_skipped);
  const okCount = items.filter(x => x.status === 'ok').length;
  if (!fromEntry && !fails.length && !recycleFails.length && !kept.length) {
    closeLibModal();
    toast(`已转为 PNG · 成功 ${r.converted || 0} 张`
      + (r.recycled ? ` · 旧文件回收 ${r.recycled} 个` : ''), 'ok');
    return;
  }
  const rows = fails.map(x =>
    `<li><code>${esc(x.path || '')}</code><div class="hint">${esc(x.error || x.stage || '失败')}</div></li>`
  ).join('');
  const recRows = recycleFails.map(x =>
    `<li><code>${esc(x.path || '')}</code><div class="hint">PNG 已入库，旧 JPG 仍保留：` +
    `${esc((x.recycle_failed || []).join('；'))}</div></li>`
  ).join('');
  const keptRows = kept.map(x =>
    `<li><code>${esc(x.path || '')}</code><div class="hint">已按选择保留旧文件，仍占用磁盘空间</div></li>`
  ).join('');
  openLibModal('🖼️ 转换结果', `
    <div class="hint">${fails.length
      ? `成功 ${okCount} 张，失败 ${fails.length} 张。失败项保留原文件，可重新预览后再试。`
      : `已转为 PNG · 成功 ${okCount} 张。`}${fromEntry ? '（最近一次转换的结果）' : ''}</div>
    ${fails.length ? `<div class="hint" style="margin-top:10px">失败项：</div><ul>${rows}</ul>` : ''}
    ${recycleFails.length ? `<div class="hint" style="margin-top:10px">PNG 已入库，旧 JPG 仍保留（可稍后手动清理）：</div><ul>${recRows}</ul>` : ''}
    ${kept.length ? `<div class="hint" style="margin-top:10px">旧文件仍占用磁盘：</div><ul>${keptRows}</ul>` : ''}
    <div class="btn-row">
      <button class="btn accent" onclick="normalizeRestartPreview()">重新预览</button>
      <button class="btn ghost" onclick="closeLibModal()">关闭</button>
    </div>
  `, { lg: true });
  opClaimModal('normalize-apply-result');
}

// 手动入口: 复用智能刷新的后台进度条与失败重试; 结果保留「查看同步结果」
window.manualSyncDisk = function () {
  return runRefreshJob('disk', { type: 'disk', label: '磁盘索引' }, true);
};

// ===== 🩺 体检 (2026-09-16: 原「一键自检」拆成 6 个可独立运行的检查项) =====
//   旧版把磁盘对账/离线清理/联网补全/文件整理全塞进一次后台跑: 耗时长、进度只有"第几步"、
//   某步出错整体白跑、中途关页面进程就退出导致前功尽弃, 报告里还混着补不回来的假问题。
//   现在: 每项单独跑/单独看结果; 有 x/y 详细进度; 报告分「可疑项」「待办项」且条目可忽略;
//   被中断的任务下次启动会提示是否继续。
let checkTimer = null;
let checkOutline = [];        // 体检项定义 (后端下发, 前端不硬编码)
let checkSteps = {};          // 各体检项最近一次结果
let checkProgress = {};       // 当前进度 {step,done,total,current}
let checkRunning = null;      // 正在跑的体检项名 (null = 空闲)
let checkStartGraceUntil = 0; // 刚点启动的短暂宽限: 后台线程可能还没把 running 写上
let checkWatching = false;    // 是否在盯一次运行 (结束时要自动刷新报告)
let lastCheckReport = null;   // 最近一次报告 {time,suspicious[],todos[],ignored}
let pendingTask = null;       // 上次异常中断、等用户决定是否继续的任务

const CHECK_LOCAL_TITLES = { inspect: '🔍 检查全部（只读）' };

function checkStepTitle(name) {
  const it = (checkOutline || []).find(x => x.name === name);
  return it ? it.title : (CHECK_LOCAL_TITLES[name] || name || '');
}

function _setCheckBtns() {
  const busy = !!checkRunning;
  [['#lib-selfcheck-btn', '🩺 体检'], ['#set-selfcheck-btn', '🔍 检查全部']].forEach(([sel, txt]) => {
    const b = $(sel); if (!b) return;
    b.disabled = busy;
    b.textContent = busy ? '⏳ 检查中…' : txt;
  });
}

// 进度条文字: "④ 联网补元数据 12/96 · #1234567"
function checkProgressHtml() {
  if (!checkRunning) return '';
  const p = checkProgress || {};
  const total = p.total || 0;
  const pct = total ? Math.max(2, Math.round((p.done || 0) / total * 100)) : 8;
  return `<div class="check-progress"><span>⏳ 正在跑「${esc(checkStepTitle(checkRunning))}」` +
    (total ? ` ${p.done || 0}/${total}` : '') +
    (p.current ? ` · ${esc(p.current)}` : '') + `</span>` +
    `<div class="check-bar"><i style="width:${pct}%"></i></div></div>`;
}

function startCheckPolling() {
  if (!checkTimer) checkTimer = setInterval(refreshCheckStatus, 1500);
  refreshCheckStatus();
}
function stopCheckPolling() { clearInterval(checkTimer); checkTimer = null; }

async function refreshCheckStatus() {
  let r;
  try { r = await api('/api/library/check-status'); } catch (e) { return; }
  checkOutline = r.outline || checkOutline;
  checkSteps = r.steps || {};
  checkProgress = r.progress || {};
  if (r.status) window._checkStatus = r.status;
  const run = r.running || null;
  if (!run && checkWatching && Date.now() < checkStartGraceUntil) {
    // 启动请求已成功, 后台线程还没开始: 保留本地「检查中」状态, 继续轮询
    paintCheckPanel();
    paintLibHealth();
    return;
  }
  if (run) checkWatching = true;
  checkRunning = run;
  _setCheckBtns();
  paintCheckPanel();
  paintSelfCheckCard();
  if (!run && checkWatching) {
    checkWatching = false;
    await loadCheckReport();       // 跑完 → 拉回报告并重画图库顶部提示
    loadLibrary(); loadStats(); loadLibFacets();
    setLastAction('library', [], '刚跑完的体检');
    paintLibHealth(true);          // 正常态也让用户看到「未发现异常」8 秒
  } else {
    paintLibHealth();
  }
  // 空闲且面板没开着 → 没必要继续轮询
  const modal = $('#lib-modal');
  if (!run && !(modal && modal.style.display === 'flex')) stopCheckPolling();
}

// 面板内容 (体检项清单 + 每项单独运行按钮)
function checkItemsHtml() {
  return (checkOutline || []).map(it => {
    const st = checkSteps[it.name];
    let last = '<span class="hint">还没跑过</span>';
    if (st) {
      const sum = Object.entries(st.summary || {})
        .filter(([k, v]) => v).map(([k, v]) => `${CHK_LABEL[k] || k} ${v}`).join(' · ');
      last = st.ok
        ? `<span class="chk-ok">✓ ${esc(st.at || '')}${sum ? ' · ' + esc(sum) : ''}</span>`
        : `<span class="chk-err">✗ ${esc(st.at || '')} · ${esc(st.error || '出错')}</span>`;
    }
    const busy = !!checkRunning;
    return `<div class="chk-item">
      <div class="chk-head"><b>${esc(it.title)}</b>
        <button class="btn ghost chk-run" ${busy ? 'disabled' : ''}
          onclick="chkRun('${it.name}')">▶ 运行</button></div>
      <div class="chk-desc">${esc(it.desc || '')}</div>
      <div class="chk-last">${last}</div>
    </div>`;
  }).join('');
}

const CHK_LABEL = {
  scanned: '扫描', new_pages_linked: '新关联', paths_relinked: '路径自愈', missing: '缺失',
  corrupt: '损坏', empty_dirs: '空夹', authors_adopted: '补作者', foreign_registered: '登记外来',
  sources_refined: '来源细分', orphans_removed: '清孤儿', titles_repaired: '修标题',
  reidentified: '纠正身份', checked: '核对作者', renamed: '改名', filled: '补全',
  failed: '失败', deleted_marked: '标记失效', organized: '整理', legacy_renamed: '规范化名',
  relinked: '路径自愈', suspicious: '系统异常', todos: '缺信息', ignored: '已忽略',
  timestamps_fixed: '时间戳统一',
};

// 体检统计徽标: 没有待处理项时给绿色（没什么要做的），有项时给对应色
function chkStatBadge(text, n, clsWhenHas) {
  return `<span class="op-badge ${n ? clsWhenHas : 'add'}">${text} ${n}</span>`;
}

function paintCheckPanel() {
  const el = $('#chk-panel');
  if (!el) return;
  const rc = (lastCheckReport || {});
  el.innerHTML =
    `<div class="chk-status">${checkStatusLineHtml()}</div>` +
    `<div class="hint">「检查全部」只读：不联网、不写库、不动文件。需要修复时，从报告里对应分组的按钮启动。</div>` +
    `<div class="btn-row">
       <button class="btn accent" onclick="startLibraryCheck()" ${checkRunning ? 'disabled' : ''}>🔍 检查全部</button>
       <button class="btn ghost" onclick="refreshCheckStatus()">🔄 刷新状态</button>
       <button class="btn ghost" onclick="openCheckReport()">📋 查看报告</button>
       <button class="btn ghost" onclick="openIgnored()">🙈 已忽略项</button>
     </div>` +
    checkProgressHtml() +
    `<div class="hint" style="margin-top:10px">修复动作（按需单独运行）：</div>` +
    `<div class="chk-list">${checkItemsHtml()}</div>` +
    `<div class="chk-stats">` +
      chkStatBadge('🔧 系统异常', (rc.suspicious || []).length, 'del') +
      chkStatBadge('✋ 缺信息', (rc.todos || []).length, 'upd') +
      (rc.ignored ? `<span class="op-badge">🙈 已忽略 ${rc.ignored}</span>` : '') +
      (rc.time ? `<span class="chk-stats-time">${esc(rc.time)}</span>` : '') +
    `</div>` +
    recheckHintHtml(rc);
}

// 第 5 项: 只读检查全部 (不改库/不联网/不动文件)
async function startLibraryCheck() {
  if (checkRunning) { toast('已有体检任务在运行，请等它结束', 'err'); return; }
  try {
    const r = await api('/api/library/check', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inspect: true }),
    });
    if (r.status !== 'started') throw new Error(r.error || '启动失败');
    checkWatching = true;
    checkStartGraceUntil = Date.now() + 1500;
    checkRunning = (r.steps && r.steps[0]) || 'inspect';
    window._checkStatus = { state: 'running', text: '正在检查', running: checkRunning,
                            suspicious: 0, todos: 0, last_checked_at: '' };
    _setCheckBtns();
    startCheckPolling();
    paintCheckPanel();
    paintLibHealth();
    toast('已开始只读检查（不改库、不联网、不动文件）', 'ok');
  } catch (e) { toast('启动失败: ' + e.message, 'err'); }
}
window.startLibraryCheck = startLibraryCheck;

// ⑥ 复检结论: 让"已解决的被清掉 / 变了的更新"看得见,
// 而不是只给一个总数 —— 否则用户没法判断复检到底干了什么。
function recheckHintHtml(rc) {
  const rk = (rc && rc.recheck) || null;
  if (!rk || !rk.at) {
    return '<div class="hint">上次复检会与上一版报告逐条对账：已解决项清除，内容变化项更新，其余保留。</div>';
  }
  const parts = [
    `已解决 <b>${rk.resolved || 0}</b>`,
    `有更新 <b>${rk.changed || 0}</b>`,
    `新增 <b>${rk.added || 0}</b>`,
  ];
  if (rk.auto_resolved) parts.push(`自动核对 <b>${rk.auto_resolved}</b>`);
  if (rk.unverified) parts.push(`未复检 <b>${rk.unverified}</b>`);
  return `<div class="hint">上次复检 ${esc(rk.at)} · ${parts.join(' · ')}</div>` +
    (rk.unverified ? '<div class="hint">未复检项本次未运行，条目原样保留，不计为已解决。</div>' : '');
}

// 打开体检面板并开始盯状态 (和「一键整理」一样用大号弹窗: 6 项清单 + 结果 + 进度条要地方)
async function openCheckPanel() {
  openLibModal('🩺 图库体检', '<div id="chk-panel" class="hint">读取状态中…</div>', { lg: true });
  startCheckPolling();
}
window.openCheckPanel = openCheckPanel;

// 跑单项 (step) 或全部 (all)
async function chkRun(step, all) {
  if (checkRunning) { toast('已有体检项在运行，请等它结束', 'err'); return; }
  try {
    const body = all ? { all: true } : { step };
    const r = await api('/api/library/check', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (r.status !== 'started') throw new Error(r.error || '启动失败');
    checkWatching = true;
    checkStartGraceUntil = Date.now() + 1500;
    checkRunning = (r.steps && r.steps[0]) || step || 'check';
    _setCheckBtns();
    if (!all) toast(`已开始「${checkStepTitle(step)}」`, 'ok');
    else toast('已开始全部体检项（可随时看单项结果）', 'ok');
    startCheckPolling();
    paintCheckPanel();
  } catch (e) { toast('启动失败: ' + e.message, 'err'); }
}
window.chkRun = chkRun;

async function loadCheckReport() {
  try {
    const r = await api('/api/library/check-report');
    if (r.report) lastCheckReport = r.report;
    if (r.check_status) window._checkStatus = r.check_status;
    window._chkIgnored = r.ignored_items || [];
  } catch (e) { /* 忽略 */ }
  paintLibHealth();
  paintCheckPanel();
  paintSelfCheckCard();
}

window.openCheckReport = function () { renderCheckReport(lastCheckReport, true); };

// 图库页 / 设置页的「体检」入口: 直接开面板
window.runSelfCheck = function () { openCheckPanel(); };
// 旧入口名保留 (旧书签/旧代码可能还引用)
window.showSelfCheckReport = function () { renderCheckReport(lastCheckReport, true); };

// 载入: 报告 + 是否有体检在跑 (页面刷新/服务重启后仍能看到上次结果)
async function loadLastSelfCheck() {
  try {
    const r = await api('/api/library/check-report');
    if (r.report) lastCheckReport = r.report;
    if (r.check_status) window._checkStatus = r.check_status;
    window._chkIgnored = r.ignored_items || [];
  } catch (e) { /* 忽略 */ }
  paintLibHealth();
  paintSelfCheckCard();
  try {
    const s = await api('/api/library/check-status');
    checkOutline = s.outline || [];
    checkSteps = s.steps || {};
    if (s.status) window._checkStatus = s.status;
    if (s.running) { checkWatching = true; startCheckPolling(); }
  } catch (e) { /* 忽略 */ }
  _setCheckBtns();   // 按钮文案/禁用态归一 (不跑体检时也应显示「🩺 体检」)
  paintCheckPanel();
}

// ===== 任务运行记录: 上次被拦腰砍断的任务, 提示是否继续 =====
async function loadInterruptedTasks() {
  let r;
  try { r = await api('/api/tasks/interrupted'); } catch (e) { return; }
  const it = (r.items || [])[0];
  if (!it) return;
  pendingTask = it;
  if (!it.resumable) {
    openLibModal('⚠ 上次任务异常中断',
      `<div class="hint">「${esc(it.title || it.key)}」上次被中断后没能继续（${esc(it.updated_at || '')}），
         这项不支持中途接续，请重新运行。</div>
       <div class="btn-row"><button class="btn ghost" onclick="ackPendingTask()">知道了</button></div>`);
    return;
  }
  const remain = (it.remain || []).map(checkStepTitle).join(' → ') || '尚未开始的步骤';
  openLibModal('⚠ 上次体检被中断',
    `<div class="hint">「${esc(it.title || it.key)}」上次没有跑完就被中断了（${esc(it.updated_at || '')}，
       一般是关掉页面后程序自动退出导致）。<br>可以从断点接着跑剩下的：
       <b>${esc(remain)}</b><br>每一步都是幂等的，重跑不会重复改坏数据。</div>
     <div class="btn-row">
       <button class="btn accent" id="chk-resume-btn" onclick="resumePendingTask()">▶ 继续</button>
       <button class="btn ghost" onclick="ackPendingTask()">不用了，忽略</button>
     </div>`);
}
window.loadInterruptedTasks = loadInterruptedTasks;

window.resumePendingTask = async function () {
  if (!pendingTask) return;
  const btn = $('#chk-resume-btn');
  if (btn) { btn.disabled = true; btn.textContent = '▶ 正在接着跑…'; }
  try {
    const r = await api('/api/tasks/resume', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: pendingTask.key }) });
    if (r.status !== 'started') throw new Error(r.error || '无法继续');
    toast(`已接着跑：${(r.steps || []).map(checkStepTitle).join(' → ')}`, 'ok');
    pendingTask = null;
    checkWatching = true;
    checkStartGraceUntil = Date.now() + 1500;
    openCheckPanel();
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = '▶ 继续'; }
    toast('继续失败: ' + e.message, 'err');
  }
};

window.ackPendingTask = async function () {
  const key = pendingTask && pendingTask.key;
  pendingTask = null;
  closeLibModal();
  if (!key) return;
  try { await api('/api/tasks/ack', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key }) }); }
  catch (e) { /* 忽略 */ }
};

// ===== 设置页 · 🩺 体检与审批 =====
// 第 5 项: 状态口径与图库健康条一致; 点「查看报告」打开的是同一份报告
function paintSelfCheckCard() {
  const el = $('#settings-selfcheck');
  if (!el) return;
  const st = checkStatusInfo();
  const rc = lastCheckReport;
  const when = st.last_checked_at ? ` · ${esc(st.last_checked_at)}` : '';
  const sus = Number(st.suspicious) || 0, todo = Number(st.todos) || 0;
  let line;
  if (st.state === 'running') {
    line = `⏳ 正在检查：${esc(checkStepTitle(st.running || checkRunning || ''))}`;
  } else if (st.state === 'never') {
    line = '🩺 尚未检查 · 点「检查全部」开始（只读，不改库、不联网、不动文件）';
  } else if (st.state === 'incomplete') {
    const failAt = st.failed_at ? ` · ${esc(st.failed_at)}` : '';
    const err = st.error ? ` · ${esc(st.error)}` : '';
    const last = st.last_checked_at ? ` · 上次完成 ${esc(st.last_checked_at)}` : '';
    line = `⚠ 检查未完成${failAt}${err}${last}`;
  } else if (st.state === 'ok') {
    line = `✓ 未发现异常${when}`;
  } else {
    line = `🩺 有待处理项 ${sus + todo}（系统异常 ${sus} · 缺信息 ${todo}）${when}`;
  }
  el.innerHTML = line +
    (rc && rc.ignored ? ` · 已忽略 ${rc.ignored} 项` : '') +
    (rc && rc.from_disk ? ' · 重启前的结果' : '');
}

// ===== 设置页 · 📋 操作记录 (增/改/删审计) =====
let _opFilter = 'all';

async function loadOperations() {
  try {
    const r = await api('/api/logs/operations?limit=300');
    if (!Array.isArray(r?.items)) return;  // 读取失败时保留上次成功加载的记录
    window._opData = r;
    paintOps();
  } catch (e) { /* 忽略: 设置页面板静默失败不影响主流程 */ }
}

function paintOps() {
  const r = window._opData;
  if (!r) return;
  const c = r.counts || {};
  const set = (id, v) => { const el = $(id); if (el) el.textContent = v; };
  set('#op-cnt-all', r.total || 0);
  set('#op-cnt-add', c.add || 0);
  set('#op-cnt-update', c.update || 0);
  set('#op-cnt-delete', c.delete || 0);
  $$('.op-filter').forEach(b => b.classList.toggle('active', b.dataset.op === _opFilter));
  const box = $('#op-list');
  if (!box) return;
  let items = r.items || [];
  if (_opFilter !== 'all') items = items.filter(x => x.kind === _opFilter);
  if (!items.length) { box.innerHTML = '<div class="log-empty">暂无操作记录…</div>'; return; }
  box.innerHTML = items.map(x => {
    const cls = x.kind === 'add' ? 'add' : (x.kind === 'delete' ? 'del' : 'upd');
    const ids = (x.ids || []).map(i =>
      `<span class="id-chip" title="点击跳到图库定位这个作品" onclick="libFocusArtwork('${esc(i)}')">${esc(i)}</span>`).join('');
    return `<div class="op-item">` +
      `<span class="op-badge ${cls}">${esc(x.kind_label || x.kind || '')}</span>` +
      `<span class="op-time">${esc(x.ts || '')}</span>` +
      `<span class="op-act">${esc(x.action || '')}</span>` +
      `<span class="op-detail" title="${esc(x.detail || '')}">${esc(x.detail || '')}</span>` +
      (ids ? `<span class="op-ids">${ids}</span>` : '') +
      `</div>`;
  }).join('');
}

function filterOps(k) { _opFilter = k; paintOps(); }

async function clearOperations() {
  if (!confirm('清空全部操作记录？（只删除这份审计文本，不影响图库数据）')) return;
  try {
    const r = await api('/api/logs/operations/clear', { method: 'POST' });
    if (r?.status !== 'ok') throw new Error(r?.error || '未能清空操作记录');
    toast(`已清空 ${r.cleared || 0} 条操作记录 ✓`, 'ok');
    window._opData = { items: [], total: 0, counts: { add: 0, update: 0, delete: 0 } };
    paintOps();
  } catch (e) { toast('清空失败: ' + e.message, 'err'); }
}
window.loadOperations = loadOperations;
window.filterOps = filterOps;
window.clearOperations = clearOperations;

// 体检报告: 分「可疑项」(系统异常，通常能一键修) 与「待办项」(需人工决策)，每条都能单独忽略。
// 条目按钮用下标传参 (window._chkItems)，避免文件名里的引号破坏 onclick 属性。
const CHK_GROUPS = [
  ['missing_file', '⚠ 文件丢失：数据库有记录，但磁盘图片文件已找不到（可清理记录，或重新下载）',
   `<button class="btn danger" onclick="cleanMissing()">🗑️ 预览并清理这类记录</button>`],
  ['scan_incomplete', '⚠ 检查范围不完整：有目录/文件读不了，这些范围暂不判定缺失（原登记保留）', ''],
  ['sync_pending', '🔄 待同步：磁盘发现新图片或路径变化，尚未写入图库索引',
   `<button class="btn accent" onclick="showSyncResult()">🔄 查看同步结果</button>`],
  ['corrupt', '💥 损坏图片：文件存在但无法正常打开', ''],
  ['duplicate', '🧩 重复图片：同一文件在图库中存在多份副本',
   `<button class="btn accent" onclick="dedupDups()">🧹 清理重复副本（每组保留画师文件夹内一份）</button>`],
  ['empty_dir', '📁 空文件夹：作者文件夹里已没有任何图片',
   `<button class="btn accent" onclick="openTidyPreview()">🧹 打开整理预览</button>`],
  ['legacy_name', '📝 历史存疑文件名：旧版反搜留下的 (识别ID) 前缀，主体作品作者未验证，暂不自动改名', ''],
  ['loose_image', '📂 未整理：散落在图库根目录且无法自动归档的图片（可用反搜识别作者）',
   `<button class="btn accent" onclick="switchTab('reverse')">🔎 去反搜归类</button>`],
  ['no_author', '👤 缺作者名：文件夹名里也读不到作者名（可逐条「指定作者」，或对本地有图的作品「反搜来源」溯源）', ''],
  ['metadata_missing', '⬇ 待补资料：缺少标题 / 标签 / 封面等（联网补全，检查本身不联网）',
   `<button class="btn accent" onclick="runComplementFromReport()">⬇ 补全资料</button>`],
  ['metadata_failed', '🔧 元数据补全失败：作品可能已限流或需重新登录（作品页确认失效的已自动标记，不再重复报）', ''],
  ['tidy_plan', '🧹 待整理：可执行的移动 / 改名 / 归类计划',
   `<button class="btn accent" onclick="openTidyPreview()">🧹 打开整理预览</button>`],
];
const CHK_TYPE_NAME = {};
CHK_GROUPS.forEach(g => { CHK_TYPE_NAME[g[0]] = g[1].split('：')[0]; });

function chkItemHtml(s, idx) {
  const t = esc(s.text || '');
  const aid = s.artwork_id ? String(s.artwork_id) : '';
  const idChip = aid
    ? `<span class="id-chip" title="点击跳到图库定位这个作品" onclick="libFocusArtwork('${esc(aid)}')">${esc(aid)}</span>`
    : '';
  const acts = [`<button class="btn ghost" title="不再提示这一条（可在「已忽略」里恢复）" onclick="chkIgnore(${idx}, false)">🙈 忽略</button>`];
  if (s.type === 'no_author' && aid) {
    // has_local 为 undefined = 旧版快照(未带该字段), 按「可试」处理
    if (s.has_local === undefined || s.has_local)
      acts.unshift(`<button class="btn ghost" onclick="susReverseSource('${esc(aid)}')">🔎 反搜来源</button>`);
    acts.unshift(`<button class="btn ghost" onclick="susAssignAuthor('${esc(aid)}')">🖊 指定作者</button>`);
  }
  return `<li>${t}<span class="sus-acts">${idChip}${acts.join('')}</span></li>`;
}

function chkSectionHtml(title, note, items, emptyText) {
  let html = `<h4 class="chk-sec">${title}<span class="chk-sec-note">${note}</span>` +
    `<span class="chk-sec-num">${items.length} 项</span></h4>`;
  if (!items.length) return html + `<div class="hint">${emptyText}</div>`;
  for (const [type, gtitle, actTpl] of CHK_GROUPS) {
    const arr = items.filter(s => s.type === type);
    if (!arr.length) continue;
    // 「文件丢失 / 损坏图片」两组再给一个「♻ 重下修复」—— 它们正是重下修复最典型的用途
    let act = actTpl || '';
    if (type === 'missing_file' || type === 'corrupt') {
      const nRep = arr.filter(s => /^\d+$/.test(String(s.artwork_id || ''))).length;
      if (nRep) {
        act = (act ? act + ' ' : '') +
          `<button class="btn accent" onclick="chkRepairGroup('${type}')" title="用 pixiv 官方源【覆盖】重下这些作品（旧文件自动备份为 .bak，可在「💾 备份」里恢复）">♻ 重下修复这 ${nRep} 个</button>`;
      }
    }
    html += `<div class="health-group"><div class="health-group-title">${gtitle} · ${arr.length}</div>` +
      `<ul class="health-list">` +
      arr.slice(0, 60).map(s => chkItemHtml(s, (window._chkItems || []).indexOf(s))).join('') +
      (arr.length > 60 ? `<li class="hint">…其余 ${arr.length - 60} 项从略</li>` : '') +
      `</ul>` +
      (arr.length > 60
        ? `<div class="btn-row"><button class="btn ghost" onclick="openCheckItems('${type}', 0)">查看全部 ${arr.length} 项</button></div>`
        : '') +
      (act ? `<div class="btn-row">${act}</div>` : '') + `</div>`;
  }
  return html;
}

// 第 5 项返修 ③: 报告条目分页查看 (列表只显示前 60 条时, 末尾条目也能看到)
window.openCheckItems = async function (type, offset = 0) {
  offset = Math.max(0, Number(offset) || 0);
  let r;
  try {
    r = await api(`/api/library/check-items?type=${encodeURIComponent(type)}` +
                  `&offset=${offset}&limit=100`);
  } catch (e) { toast('读取条目失败: ' + e.message, 'err'); return; }
  const items = r.items || [];
  const total = Number(r.total) || 0;
  const rows = items.map(x => {
    const aid = x.artwork_id
      ? `<span class="id-chip" title="点击跳到图库定位这个作品" onclick="libFocusArtwork('${esc(String(x.artwork_id))}')">${esc(String(x.artwork_id))}</span>`
      : '';
    return `<li>${esc(x.text || '')}<span class="sus-acts">${aid}</span></li>`;
  }).join('');
  const page = Math.floor(offset / 100) + 1;
  const pages = Math.max(1, Math.ceil(total / 100));
  openLibModal(`📋 ${CHK_TYPE_NAME[type] || type} · ${total} 项`, `
    <div class="hint">第 ${page} / ${pages} 页 · 共 ${total} 项（每页 100）</div>
    <ul class="health-list">${rows || '<li class="hint">没有条目</li>'}</ul>
    <div class="btn-row">
      ${offset > 0 ? `<button class="btn ghost" onclick="openCheckItems('${type}', ${Math.max(0, offset - 100)})">‹ 上一页</button>` : ''}
      ${offset + 100 < total ? `<button class="btn ghost" onclick="openCheckItems('${type}', ${offset + 100})">下一页 ›</button>` : ''}
      <button class="btn ghost" onclick="closeLibModal()">关闭</button>
    </div>`, { lg: true });
};

function renderCheckReport(rc, reopen = false) {
  if (!rc) { toast('尚未检查：先点「🔍 检查全部」', 'err'); return; }
  if (reopen) openLibModal('🩺 体检报告', '', { lg: true });
  // 去重兜底: 服务端已按 (type, ref) 去重, 前端再兜一层 —— 同一件作品若真有**两个不同问题**
  // (如"文件丢了" + "缺作者名"), 那是两条独立的问题, 各占一条是对的; 但完全相同的条目绝不该出现两次。
  const uniq = (arr) => {
    const seen = new Set();
    return (arr || []).filter(x => {
      const k = String(x.type) + '|' + String(x.ref);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  };
  const sus = uniq(rc.suspicious), todo = uniq(rc.todos);
  const all = sus.concat(todo);
  window._chkItems = all;                    // 忽略按钮按下标取条目 (见 chkItemHtml)
  const st = checkStatusInfo();
  let html = `<div class="hint">状态：${esc(st.text || CHECK_STATE_TEXT[st.state] || '—')}` +
    (st.last_checked_at ? ` · ${esc(st.last_checked_at)}` : '') +
    (rc.mode === 'inspect' ? ' · 只读检查（不改库、不联网、不动文件）' : '') +
    (rc.from_disk ? ' · 重启前的结果，重新检查可刷新' : '') +
    (rc.ignored ? ` · 已忽略 ${rc.ignored} 项` : '') + `</div>`;
  if (rc.scan_incomplete) {
    html += `<div class="hint">⚠ 本次扫描范围不完整：` +
      `${(rc.unreadable_dirs || []).length} 个目录/文件无法读取；相关范围保留原登记、暂不判定缺失。</div>`;
  }
  // 四组: 缺失 / 损坏 / 待补资料 / 待整理目录; 每组动作启动现有修复入口
  html += `<details class="chk-help"><summary>四类结果与修复入口</summary>` +
    `<div class="hint"><b>⚠ 缺失</b>：数据库有记录但文件丢了，或磁盘新增/移动尚未写入索引 → 同步结果 / 清理缺失。<br>` +
    `<b>💥 损坏</b>：文件存在但打不开 → 重下修复。<br>` +
    `<b>✋ 待补资料</b>：缺作者名、标题、标签等 → 补全资料或逐条指定 / 反搜。<br>` +
    `<b>📁 待整理目录</b>：空夹、散落图、命名与重复副本 → 打开整理预览。<br>` +
    `检查本身只读；以上修复动作都在对应分组里单独启动。</div></details>`;
  html += recheckBlockHtml(rc);              // ⑥ 复检干了什么: 清掉哪些 / 哪些变了
  const groups = [
    ['⚠ 缺失', '文件缺失或磁盘新增未入索引',
     ['missing_file', 'scan_incomplete', 'sync_pending'], '无缺失项'],
    ['💥 损坏', '文件存在但无法正常打开', ['corrupt'], '无损坏项'],
    ['✋ 待补资料', '需人工或联网补全', ['no_author', 'metadata_missing', 'metadata_failed'],
     '无待补资料'],
    ['📁 待整理目录', '目录、命名与重复副本',
     ['empty_dir', 'duplicate', 'loose_image', 'legacy_name', 'tidy_plan'], '无待整理项'],
  ];
  const known = new Set(groups.flatMap(g => g[2]));
  for (const [title, note, types, empty] of groups) {
    html += chkSectionHtml(title, note, all.filter(x => types.includes(x.type)), empty);
  }
  const metaTotal = Number(rc.metadata_missing_total) || 0;
  const metaShown = all.filter(x => x.type === 'metadata_missing').length;
  if (metaTotal > metaShown) {
    html += `<div class="hint">待补资料共 ${metaTotal} 项，本报告列出 ${metaShown} 项；` +
      `其余可点「补全资料」按现有分批补全流程处理。</div>`;
  }
  const rest = all.filter(x => !known.has(x.type));
  if (rest.length) html += chkSectionHtml('其他', '需人工确认', rest, '');
  html += `<div class="btn-row">
      <button class="btn accent" onclick="openCheckPanel()">🩺 体检面板</button>
      <button class="btn ghost" onclick="openIgnored()">🙈 已忽略项</button>
      <button class="btn ghost" onclick="closeLibModal()">关闭</button>
    </div>`;
  $('#lib-modal-body').innerHTML = html;
}

// ⑥ 复检明细块: 明确列出"清理了哪些已解决的""哪些条目变了(旧→新)",
// 以及"哪些本次没条件复检、已原样保留"—— 复检的价值就在于这三件事看得见。
function recheckBlockHtml(rc) {
  const rk = (rc && rc.recheck) || null;
  if (!rk || !rk.at) return '';
  const steps = (rk.steps_ran || []).map(s => checkStepTitle(s) || s).join('、') || '—';
  let h = `<div class="chk-recheck-box">
    <div class="chk-recheck-head">上次复检 · ${esc(rk.at)}</div>
    <div class="chk-stats">` +
      `<span class="op-badge add">已解决 ${rk.resolved || 0}</span>` +
      `<span class="op-badge upd">有更新 ${rk.changed || 0}</span>` +
      `<span class="op-badge">新增 ${rk.added || 0}</span>` +
      (rk.unverified ? `<span class="op-badge del">未复检 ${rk.unverified}</span>` : '') +
    `</div>` +
    (rk.unverified
      ? `<div class="hint">未复检项本次未运行，条目原样保留，不计为已解决。</div>` : '') +
    `<div class="hint">复核范围：${esc(steps)}</div>` +
    // 顺手本地复核 (打开报告时做的): 缺作者/缺文件/空夹/散落图/损坏图(文件已删)这几类
    // 本地就能判, 解决了当场清掉 —— 让用户看得见"为什么数量自己降了", 而不是以为报告乱跳。
    (rk.auto_resolved
      ? `<div class="hint">打开报告时自动核对，另清理 <b>${rk.auto_resolved}</b> 条已解决项` +
        `（缺作者 / 缺文件 / 空文件夹 / 散落图 / 损坏图）· ${esc(rk.auto_at || '')}</div>`
      : '');
  const ri = rk.resolved_items || [];
  if (ri.length) {
    h += `<div class="hint">已解决并清理（已从报告中移除）：</div><ul class="health-list">` +
      ri.slice(0, 100).map(x =>
        `<li>${esc(CHK_TYPE_NAME[x.type] || x.type)}：${esc(x.text || x.ref)}</li>`).join('') +
      `</ul>`;
  }
  const ci = rk.changed_items || [];
  if (ci.length) {
    h += `<div class="hint">有变化（已按最新情况更新）：</div><ul class="health-list">` +
      ci.slice(0, 100).map(x =>
        `<li>${esc(CHK_TYPE_NAME[x.type] || x.type)}：<s>${esc(x.was)}</s> → <b>${esc(x.now)}</b></li>`
      ).join('') + `</ul>`;
  }
  return h + `</div>`;
}

// 忽略一条 / 恢复一条 (体检报告里"不再提示"的入口)
window.chkIgnore = async function (idx, undo) {
  const it = (window._chkItems || [])[idx];
  if (!it) return;
  try {
    const r = await api('/api/library/check-ignore', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: it.type, ref: it.ref, undo: !!undo }) });
    window._chkIgnored = r.ignored_items || [];
    toast(undo ? '已恢复提示' : '已忽略，不再提示这条', 'ok');
  } catch (e) { toast('操作失败: ' + e.message, 'err'); return; }
  await loadCheckReport();
  renderCheckReport(lastCheckReport, true);
};

window.openIgnored = async function () {
  let items = window._chkIgnored || [];
  try {
    const r = await api('/api/library/check-ignored');
    items = r.items || []; window._chkIgnored = items;
  } catch (e) { /* 用缓存 */ }
  window._chkIgnoredView = items;
  const list = items.length
    ? `<div class="hint">以下条目已忽略，体检报告不再提示。点击「恢复」可重新纳入。</div>
       <ul class="health-list">` + items.slice(0, 300).map((x, i) =>
        `<li>${esc(CHK_TYPE_NAME[x.kind] || x.kind)}：<code>${esc(x.ref)}</code>` +
        `<span class="sus-acts"><button class="btn ghost" onclick="chkRestore(${i})">↩ 恢复</button></span></li>`
      ).join('') + `</ul>`
    : '<div class="hint">暂无已忽略条目。</div>';
  openLibModal('🙈 已忽略的体检条目', list +
    `<div class="btn-row"><button class="btn accent" onclick="openCheckPanel()">🩺 体检面板</button>
      <button class="btn ghost" onclick="closeLibModal()">关闭</button></div>`, { lg: true });
};

window.chkRestore = function (i) {
  const it = (window._chkIgnoredView || [])[i];
  if (!it) return;
  chkIgnoreRestore(it.kind, it.ref);
};

async function chkIgnoreRestore(kind, ref) {
  try {
    const r = await api('/api/library/check-ignore', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind, ref, undo: true }) });
    window._chkIgnored = r.ignored_items || [];
    toast('已恢复提示（下次体检会重新列出）', 'ok');
  } catch (e) { toast('恢复失败: ' + e.message, 'err'); }
  await loadCheckReport();   // 同步「已忽略 N 项」计数, 别让用户以为恢复没生效
  openIgnored();
}

// 审批动作①: 手动指定作者 (弹独立小窗, 自检报告在后面保持不动)
window.susAssignAuthor = async function (aid) {
  if (!facetData.authors.length) { try { await loadLibFacets(); } catch (e) { /* ignore */ } }
  openSrcModal(`🖊 指定作者 · 作品 ${aid}`,
    `<div class="hint">给作品 <b>${esc(aid)}</b> 指定作者：<br>
      · 已有作者 → 在「作者名」里输入关键词（主名/曾用名/ID）从下拉选，会自动带上其 pixiv ID；<br>
      · pixiv 新画师 → 填「作者 ID（纯数字）」+ 名字（名字可省，会自动联网补）；<br>
      · 其他来源（推特 / ArtStation / 未知作者名）→ 只填名字即可，会建一个本地作者。</div>
     <div class="modal-field"><label>作者名</label>
       <div class="combo-wrap">
         <input id="sus-author-name" type="text" autocomplete="off" placeholder="输入关键词有提示（主名/曾用名/ID），也可直接输入新名字">
         <div class="combo-list" id="sus-author-combo"></div>
       </div></div>
     <div class="modal-field"><label>pixiv 作者 ID（可选）</label>
       <input id="sus-author-id" type="text" placeholder="纯数字，如 12345678；填了就按 pixiv 画师关联"></div>
     <div class="modal-actions">
       <button class="btn accent" onclick="susSaveAuthor('${esc(aid)}')">💾 保存并从清单移除</button>
       <button class="btn ghost" onclick="closeSrcModal()">取消</button>
     </div>`);
  // 从下拉选中已有作者时, 顺带把它的 pixiv ID 填进 ID 栏 (避免用户再去查一遍)
  makeEditAuthorCombo($('#sus-author-name'), $('#sus-author-combo'), (name) => {
    const a = (facetData.authors || []).find(x => String(x.name) === String(name));
    const idEl = $('#sus-author-id');
    if (a && idEl && !idEl.value.trim() && /^\d+$/.test(String(a.author_id || '')))
      idEl.value = a.author_id;
  });
};

window.susSaveAuthor = async function (aid) {
  const name = ($('#sus-author-name').value || '').trim();
  const pid = ($('#sus-author-id').value || '').trim();
  if (!name && !pid) { toast('请至少填写作者名或 pixiv 作者 ID', 'err'); return; }
  try {
    const r = await api('/api/library/set-author', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [aid], author_name: name, author_id: pid }) });
    closeSrcModal();
    toast(`作品 ${aid} 已归入作者「${r.name}」 ✓`, 'ok');
    await susResolveLocally(aid);
  } catch (e) { toast('指定作者失败: ' + e.message, 'err'); }
};

// 审批动作②: 反搜来源 (复用图库的逐作品 SauceNAO 溯源, 完成后在反搜页确认写库)
window.susReverseSource = function (aid) {
  closeLibModal();   // 反搜会切到反搜页并用弹窗/页内结果, 先收起报告 (报告还在 lastCheckReport, 随时可再看)
  sourceSearch(aid);
};

// 报告「待补资料」分组动作: 联网补全缺标题/标签/封面的作品
// (检查本身不联网; 用户点这个按钮才启动现有补全链路)
window.runComplementFromReport = async function () {
  closeLibModal();
  try {
    const r = await api('/api/library/complement', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ limit: 50 }),
    });
    if (r.status === 'running') { toast('已有资料补全任务在运行', 'err'); return; }
    if (r.status !== 'started') throw new Error(r.error || '启动失败');
    toast('已开始补全资料；完成后重新检查即可看到结果', 'ok');
    setLastAction('library', [], '补全资料');
  } catch (e) { toast('补全资料失败: ' + e.message, 'err'); }
};

// 处理完一条 (如已指定作者) → 从当前报告里移除, 并刷新图库/统计
async function susResolveLocally(aid) {
  try {
    await api('/api/library/self-check-dismiss', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ artwork_id: aid }) });
  } catch (e) { /* 报告同步失败不影响主流程 */ }
  await loadCheckReport();
  if (lastCheckReport) renderCheckReport(lastCheckReport, true);
  loadLibrary(); libSync(); loadStats();
}

async function dedupDups() {
  if (!confirm('清理重复副本？每组重复只保留画师文件夹内的一份，其余副本会被删除。')) return;
  try {
    const r = await api('/api/library/dedup', { method: 'POST' });
    toast(`已清理 ${(r.removed || []).length} 个重复副本，保留 ${(r.kept || []).length} 份 ✓`, 'ok');
    await libSync();
    chkRun('report');
  } catch (e) { toast('清理失败: ' + e.message, 'err'); }
}

// 异常筛选 (缺元数据 / 缺失文件 / 已失效) 是互斥单选: 用一个下拉承载,
// 与类型/状态/来源等条件叠加。点「全部」= 取消异常筛选。
function setLibMissingMode(mode) {
  mode = mode || '';
  libFilters.missingMode = mode;
  libFilters.missing = mode === 'metadata';
  const sel = $('#lib-f-anomaly');
  if (sel && sel.value !== mode) sel.value = mode;
  loadLibrary();
}

// 从操作记录 / 自检可疑项点进来: 跳到图库并按该作品定位。
// 会先清掉可能把目标筛掉的筛选(缺元数据/缺失文件/已删除/来源/类型/作者/标签), 保证一定看得到。
// 注意 R18 筛选**不动**(那是安全默认): 目标若是 R18 又开着「仅非R18」, 如实提示而不是悄悄改筛选。
window.libFocusArtwork = async function (aid) {
  aid = String(aid || '').trim();
  if (!aid) return;
  switchTab('library');
  libFilters.missing = false;
  libFilters.missingMode = '';
  libFilters.source = ''; libFilters.type = ''; libFilters.author = ''; libFilters.tag = '';
  libFilters.authors = [];
  libFilters.tagCategory = '';
  ['#lib-f-source', '#lib-f-type', '#lib-f-anomaly', '#lib-f-tagcat'].forEach(id => { const el = $(id); if (el) el.value = ''; });
  ['#lib-f-author-input', '#lib-f-tag-input'].forEach(id => { const el = $(id); if (el) el.value = ''; });
  const q = $('#lib-search-input');
  if (q) q.value = aid;
  libDataView = 'artwork';
  await loadLibrary({ resetPage: true });
  const items = ($('#lib-result')._lastItems || []);
  if (items.some(x => String(x.artwork_id) === aid)) toast('已在图库定位 ' + aid, 'ok');
  else toast('没找到 ' + aid + '：可能被 R18 等筛选挡住，或作品已不在库中', 'err');
};

// 统一加载: 按当前筛选条件请求 /api/library/items
// opts.resetPage=true (默认): 查询条件变化时回到第 1 页; 翻页调用传 {resetPage:false} 保留当前页
let libReqSeq = 0;   // 请求竞态令牌: 快速连续搜索/筛选时旧响应不覆盖新结果
async function loadLibrary(opts = {}) {
  if (opts.resetPage !== false) libPage = 1;
  libFilters.q = $('#lib-search-input').value.trim();
  const mySeq = ++libReqSeq;
  const cont = $('#lib-result');
  // 静默刷新: 已有列表/网格内容时不清空(避免闪烁/跳滚动), 只在首次/空容器时显示「加载中」
  const hasList = !!(cont.querySelector('.lib-list, .cards, .card-grid, .table, .works-grid'));
  const silent = hasList && !opts.forceLoading;
  const prevScroll = window.scrollY;
  if (!silent) { cont.innerHTML = '<div class="hint">加载中…</div>'; cont._libSig = ''; }
  const p = new URLSearchParams();
  if (libOnlyAid) {
    // 特殊筛选「仅查看该作品」: 只按作品 ID 精确过滤, 其余条件(含 R18 默认隐藏)
    // 一律放空 —— 否则 R18 作品会被 r18='0' 挡掉, 达不到「只看这一个」的目的。
    p.set('only', libOnlyAid);
    p.set('r18', '');
    p.set('view', libDataView);
    p.set('limit', LIB_PAGE_SIZE);
    p.set('offset', (libPage - 1) * LIB_PAGE_SIZE);
  } else {
  p.set('q', libFilters.q);
  p.set('type', libFilters.type);
  p.set('status', libFilters.status || '');
  p.set('source', libFilters.source || '');
  p.set('r18', libFilters.r18);
  p.set('ai', libFilters.ai || '');   // AI 作品筛选: '' 全部 / '0' 非 AI / '2' 仅 AI
  p.set('author_id', libFilters.author);
  p.set('author_ids', (libFilters.authors || []).join(','));
  p.set('tag', libFilters.tag);
  p.set('tag_category', libFilters.tagCategory || '');
  p.set('missing', libFilters.missing ? '1' : '');
  p.set('file_missing', libFilters.missingMode === 'file' ? '1' : '');
  p.set('deleted', libFilters.missingMode === 'deleted' ? '1' : '');
  p.set('sort', libFilters.sort);
  p.set('order', libFilters.order);
  p.set('view', libDataView);
  p.set('limit', LIB_PAGE_SIZE);
  p.set('offset', (libPage - 1) * LIB_PAGE_SIZE);
  }
  try {
    const r = await api('/api/library/items?' + p.toString());
    if (mySeq !== libReqSeq) return;   // 已有更新的请求发出 → 丢弃本次过期响应
    const items = r.items || [];
    libTotal = r.total ?? 0;
    libPages = Math.max(1, Math.ceil(libTotal / LIB_PAGE_SIZE));
    if (libPage > libPages) { libPage = libPages; }  // 删除到最后几条后页码越界, 自动回落到末页
    libCounts = r.counts || { artworks: libDataView === 'artwork' ? libTotal : 0, images: libDataView === 'image' ? libTotal : 0 };
    renderLibPagers();
    // 重画判据 = **渲染指纹**(数据载荷 + 打码态 + 视图模式), 只要影响"画出来长什么样"的
    // 输入有一个变了就必须重画。
    // 的坑: 以前指纹里只有数据载荷, 关掉安全模式后数据一个字没变
    //   → 判定"没变" → 不重画 → 打码的图还是打码, 用户以为刷新按钮坏了, 得靠
    //   "清空筛选再选回来"硬把载荷刷变才生效。所以 safemode 必须进指纹。
    // 同时: 手动点刷新 / 切换打码等**显式动作**一律 force, 用户点了就该看见重画。
    const sig = _libRenderSig(items);
    if (opts.force || sig !== cont._libSig) {
      cont._libSig = sig;
      renderLibrary(items);
    } else {
      cont._lastItems = _libMarkKeys(items);   // 数据没变, 只换引用, 不动 DOM
    }
    syncLibSelUI();
    if (silent) window.scrollTo(0, prevScroll);
  } catch (e) {
    if (!silent) cont.innerHTML = '<div class="hint">加载失败。</div>';
    else toast('刷新失败: ' + e.message, 'err');
  }
}

// 图库「渲染指纹」: 把**所有影响渲染的输入**拼成一个串。
// ⚠ 以后新增任何"会改变卡片长什么样"的全局开关(打码态、视图模式、标签显示…),
//    都要加进这里 —— 漏一个就会出现"数据没变 → 不重画 → 用户看到旧样子"的假 bug
//    (2026-09-17 安全模式切换就是这么中招的)。冒烟 T101 盯着这条不变量。
function _libRenderSig(items) {
  return (safemode ? 'sm1' : 'sm0') + '|' + libDataView + '|' + libView + '|'
         + JSON.stringify(items);
}

// 立即把当前桌面图块与已打开的壁纸详情图换成占位 (不等网络回包)
function maskWallThumbPixels() {
  document.querySelectorAll('#wall-card .wall-thumb, #lib-modal img.wf-detail-img')
    .forEach((im) => { im.setAttribute('src', R18_MASK_SVG); });
}

// 切到开启安全模式: 先用占位重画当前壁纸列表/图块, 再等启用态分级回来。
function safemodeBeginPending() {
  safemodePending = true;
  try { maskWallThumbPixels(); } catch (e) { /* 页面未打开时忽略 */ }
  try {
    if (typeof WFD !== 'undefined' && WFD && $('#wf-result')) wallFilesPaint();
  } catch (e) { /* 壁纸页未初始化 */ }
}

// 启用态列表已到手: 结束占位过渡, 按新分级重画并刷新当前桌面图块。
function safemodeSettlePending() {
  if (!safemodePending) return;
  safemodePending = false;
  try {
    if (typeof WFD !== 'undefined' && WFD && $('#wf-result')) wallFilesPaint();
  } catch (e) { /* 忽略 */ }
  try {
    wallKey = '';
    if ($('#wall-card') && wallData) wallRefresh({ deep: false });
  } catch (e) { /* 忽略 */ }
}

// 打码态一变, **所有渲染过缩略图的视图**都得按新状态重画一遍。
// 只刷图库是不够的: 搜索结果 / 回收站 / 反搜列表 / 对账台 也都画缩略图。
// (症状: 关了安全模式切回来还是打码的, 刷新也没用。)
async function refreshAllThumbViews() {
  const lib = $('#lib-result');
  if (lib) lib._libSig = '';                  // 清指纹 → 下次一定重画
  const jobs = [loadLibrary({ force: true })];
  if (isTabActive('trash')) jobs.push(loadTrash());
  // 搜索结果: 用缓存里的**原始响应**重渲染(不发第二次联网请求, 离线也有效)
  const cached = searchCache[searchScope];
  const sbox = $('#search-result');
  if (cached && cached.res && sbox && sbox.innerHTML.trim()) {
    renderSearch(sbox, cached.res);
    cached.html = sbox.innerHTML;
  }
  if (isTabActive('reverse') && typeof loadReverseStatus === 'function') {
    jobs.push(loadReverseStatus());
  }
  // 壁纸管理页也在画缩略图。开启安全模式时: 先立刻用占位撤下旧像素, 再重拉启用态分级;
  // 关闭时用现有数据就地重画。当前桌面图块/已打开详情也一起处理。
  if (WFD && $('#wf-result')) {
    if (safemode) {
      safemodeBeginPending();
      jobs.push(wallFilesLoad());
    } else {
      safemodePending = false;
      wallFilesPaint();
      wallKey = '';
      jobs.push(wallRefresh({ deep: false }));
    }
  } else if (safemode) {
    maskWallThumbPixels();
    wallKey = '';
    jobs.push(wallRefresh({ deep: false }));
  } else if (wallData) {
    wallKey = '';
    jobs.push(wallRefresh({ deep: false }));
  }
  await Promise.allSettled(jobs);
}

// ===== 👁️ 仅查看该作品 (特殊筛选, 2026-09-16) =====
// 进入: 记录当前筛选/视图/页码/滚动位置快照 → 精确 ID 过滤 → 切图片视图网格平铺。
// 撤销: 完整还原快照 → 回到作品视图 → 滚动定位到该作品并闪烁高亮。
function _paintLibViewToggles() {
  $$('#lib-view-toggle .view-btn').forEach(b => b.classList.toggle('active', b.dataset.view === libView));
  $$('#lib-data-toggle .view-btn').forEach(b => b.classList.toggle('active', b.dataset.view === libDataView));
}

function renderOnlyBanner() {
  const el = $('#lib-only-banner');
  if (!el) return;
  if (!libOnlyAid) { el.hidden = true; el.innerHTML = ''; return; }
  el.hidden = false;
  el.innerHTML = `<span class="only-banner-txt">👁️ 特殊筛选：<b>仅查看作品 #${esc(libOnlyAid)}</b>
      　（图片视图平铺 · 已暂时忽略其他筛选条件）</span>
    <button class="btn ghost" onclick="libOnlyClear()" title="撤销特殊筛选，回到作品视图并定位到该作品">↩ 撤销，返回全部作品</button>`;
}

async function libOnlyThisWork(aid) {
  aid = String(aid || '').trim();
  if (!aid) return;
  if (libOnlyAid === aid) { toast('已在仅查看该作品', 'ok'); return; }
  if (!libOnlyAid) {
    // 只在首次进入时记录快照 (重复点别的作品不覆盖, 保证撤销回最初状态)
    libOnlyPrev = {
      filters: Object.assign({}, libFilters),
      dataView: libDataView, view: libView, page: libPage,
      search: $('#lib-search-input').value,
      scrollY: window.scrollY,
    };
  }
  libOnlyAid = aid;
  libSelected.clear(); _libAnchor = null;
  libDataView = 'image';   // 图片视图
  libView = 'grid';        // 网格平铺
  libPage = 1;
  _paintLibViewToggles();
  renderOnlyBanner();
  await loadLibrary({ forceLoading: true });
  // 滚到横幅 (撤销按钮) 位置 —— 页面真实滚动容器是 main, window.scrollTo 无效
  const banner = $('#lib-only-banner');
  if (banner) banner.scrollIntoView({ block: 'start' });
}

async function libOnlyClear() {
  if (!libOnlyAid) return;
  const prev = libOnlyPrev || {};
  const aid = libOnlyAid;
  libOnlyAid = null; libOnlyPrev = null;
  // 还原筛选与视图 (快照缺失时退化为作品视图第 1 页)
  if (prev.filters) libFilters = Object.assign({}, prev.filters);
  if (typeof prev.search === 'string') $('#lib-search-input').value = prev.search;
  renderTagCatSelect();
  if (comboTag) comboTag.setByValue(libFilters.tag || '');
  libDataView = prev.dataView || 'artwork';
  libView = prev.view || 'grid';
  libPage = prev.page || 1;
  libSelected.clear(); _libAnchor = null;
  _paintLibViewToggles();
  renderOnlyBanner();
  await loadLibrary({ resetPage: false });
  flashLibCard(aid);
}

// 定位到指定作品卡/行并短暂闪烁高亮 (撤销特殊筛选后「回到刚才的位置」)
function flashLibCard(aid) {
  const el = $(`#lib-result [data-key="${String(aid).replace(/"/g, '')}"]`);
  if (!el) return;
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.classList.add('lib-flash');
  setTimeout(() => el.classList.remove('lib-flash'), 2400);
}

// ---- 图库分页栏 (顶部/底部同步渲染): 首页/上一页/页码输入/下一页/尾页 ----
function renderLibPagers() {
  const inner = `<span class="pager-total">共 ${libCounts.artworks} 个作品 · ${libCounts.images} 张图片</span>
      <button class="btn ghost" onclick="goLibPage(1)" ${libPage <= 1 ? 'disabled' : ''} title="首页">«</button>
      <button class="btn ghost" onclick="goLibPage(${libPage - 1})" ${libPage <= 1 ? 'disabled' : ''} title="上一页">‹</button>
      <span class="pager-info">第
        <input class="lib-page-input" type="number" min="1" max="${libPages}" value="${libPage}"
               onkeydown="if(event.key==='Enter')goLibPageFromInput(this)"> / ${libPages} 页
      </span>
      <button class="btn ghost" onclick="goLibPage(${libPage + 1})" ${libPage >= libPages ? 'disabled' : ''} title="下一页">›</button>
      <button class="btn ghost" onclick="goLibPage(${libPages})" ${libPage >= libPages ? 'disabled' : ''} title="尾页">»</button>`;
  // 顶部只更新分页内容容器, 右端菜单按钮保持同一个 DOM (不丢焦点)
  const top = document.querySelector('#lib-pager-top .pager-inner');
  if (top) top.innerHTML = inner;
  else $('#lib-pager-top').innerHTML = `<div class="pager-inner">${inner}</div>`;
  $('#lib-pager-bottom').innerHTML = `<div class="pager-inner">${inner}</div>`;
}

function goLibPage(n) {
  n = Math.min(Math.max(1, n | 0), libPages || 1);
  if (n === libPage) return;
  libPage = n;
  loadLibrary({ resetPage: false });
  $('#lib-result').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function goLibPageFromInput(input) {
  const n = parseInt(input.value, 10);
  if (Number.isFinite(n)) goLibPage(n);
  else input.value = libPage;
}

// ---- 可搜索下拉 (作者/标签筛选): 输入关键词过滤, 点击选中 ----
let facetData = { authors: [], tags: [], sources: [], tagCats: [] };

function makeCombo(input, list, { itemsRef, onPick, digitAsId }) {
  let pickedValue = '', pickedLabel = '';

  function render(forceShow) {
    const q = input.value.trim().toLowerCase();
    // 已选中时输入框显示的是标签名, 不把它当过滤词 (聚焦时才开始新过滤)
    let rows = itemsRef();
    if (q && document.activeElement === input) {
      // 过滤同时匹配主标签/曾用名(别名)/ID (作者改名后输入旧昵称能搜到, 输入作者ID也能筛)
      rows = rows.filter(r => {
        if (r.label.toLowerCase().includes(q)) return true;
        if (String(r.value).toLowerCase().includes(q)) return true;
        return Array.isArray(r.aliases) && r.aliases.some(x => String(x).toLowerCase().includes(q));
      });
    }
    let html = '';
    if (!q) html += `<div class="combo-item all" data-value=""><span>${input.placeholder ? '✕ 全部（清除筛选）' : '✕ 全部'}</span></div>`;
    // 作者筛选: 纯数字输入且没有 ID 完全匹配的作者 → 直接按作者ID精确筛选
    if (digitAsId && q && /^\d+$/.test(q) && !rows.some(r => String(r.value) === q)) {
      html += `<div class="combo-item" data-value="${q}" data-label="#${q}"><span class="c-label">#${q}（按作者ID精确筛选）</span></div>`;
    }
    const shown = rows.slice(0, 80);
    html += shown.map(r => {
      const sub = (r.aliases && r.aliases.length)
        ? `<div class="c-alias">曾用名：${r.aliases.map(esc).join('、')}</div>` : '';
      return `<div class="combo-item${r.value === pickedValue ? ' active' : ''}" data-value="${esc(r.value)}" data-label="${esc(r.label)}"><span class="c-label">${esc(r.label)}${sub}</span><span class="c-count">${r.count}</span></div>`;
    }).join('');
    if (rows.length > shown.length) html += `<div class="combo-empty">…继续输入关键词缩小范围 (共 ${rows.length} 条)</div>`;
    if (q && !rows.length) html = `<div class="combo-empty">无匹配「${esc(input.value.trim())}」</div>`;
    list.innerHTML = html;
    if (forceShow) list.classList.add('open');
  }

  function open() { render(true); }
  function close() { list.classList.remove('open'); }

  input.addEventListener('focus', () => { input.select(); open(); });
  input.addEventListener('click', open);
  input.addEventListener('input', () => render(true));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { close(); input.blur(); }
    else if (e.key === 'Enter') {
      const first = list.querySelector('.combo-item:not(.all)') || list.querySelector('.combo-item');
      if (first) pick(first.dataset.value || '', first.dataset.label || '');
    }
  });
  input.addEventListener('blur', () => {
    setTimeout(close, 120);
    // 输入框被清空 → 取消筛选; 失焦时恢复显示已选项标签
    if (!input.value.trim() && pickedValue) { pickedValue = ''; pickedLabel = ''; onPick('', ''); }
    else if (pickedValue) input.value = pickedLabel;
  });
  // mousedown 早于 blur: 点选项先取值 (preventDefault 阻止输入框失焦);
  // click 兜底 (键盘/合成事件场景), 用标志防重复触发
  let mousedownPicked = false;
  list.addEventListener('mousedown', (e) => {
    const it = e.target.closest('.combo-item');
    if (!it) return;
    e.preventDefault();
    mousedownPicked = true;
    pick(it.dataset.value || '', it.dataset.label || '');
    setTimeout(() => { mousedownPicked = false; }, 0);
  });
  list.addEventListener('click', (e) => {
    const it = e.target.closest('.combo-item');
    if (!it || mousedownPicked) return;
    pick(it.dataset.value || '', it.dataset.label || '');
  });
  document.addEventListener('click', (e) => {
    if (!list.contains(e.target) && e.target !== input) close();
  });

  function pick(value, label) {
    pickedValue = value; pickedLabel = value ? label : '';
    input.value = pickedLabel;
    close(); input.blur();
    onPick(value, label);
  }

  return {
    /** 按值回填显示 (筛选状态恢复/外部设置时用)。fallbackLabel: 选项列表里查不到时显示什么 */
    setByValue(value, fallbackLabel) {
      const hit = itemsRef().find(r => String(r.value) === String(value));
      pickedValue = value || '';
      pickedLabel = hit ? hit.label : (value ? (fallbackLabel || '') : '');
      input.value = pickedLabel;
    },
    clear() { pickedValue = ''; pickedLabel = ''; input.value = ''; },
  };
}

// ---- 编辑弹窗关键词提示 (编辑作者/编辑标签): 复用筛选下拉的 combo 交互 ----
// 弹窗每次打开都新建 input+list, 用全局注册表挂一个 document click 关闭器防监听器泄漏
const _editComboRegs = new Set();
if (!window._editComboBound) {
  window._editComboBound = true;
  document.addEventListener('click', (e) => {
    _editComboRegs.forEach(({ list, input }) => {
      if (!list.contains(e.target) && e.target !== input) list.classList.remove('open');
    });
  });
}
function _regEditCombo(list, input) { _editComboRegs.add({ list, input }); }

// 编辑作者: 输入过滤主名/曾用名/ID, 点选/回车回填作者名。onPick(可选)=选中后回调(可顺带填别的字段)
function makeEditAuthorCombo(input, list, onPick) {
  if (!input || !list) return;
  _regEditCombo(list, input);
  function render() {
    const q = input.value.trim().toLowerCase();
    let rows = facetData.authors || [];
    if (q) rows = rows.filter(a =>
      String(a.name || '').toLowerCase().includes(q) ||
      String(a.author_id || '').toLowerCase().includes(q) ||
      (a.aliases || []).some(x => String(x).toLowerCase().includes(q)));
    // data-id: 同名作者（如自定义 Kloan 与 pixiv Kloan）光看名字分不清，
    // 保存时必须带上选中的 author_id，不能只回填名字再按名字猜 (2026-11-18)。
    list.innerHTML = rows.slice(0, 80).map(a =>
      `<div class="combo-item" data-v="${esc(a.name)}" data-id="${esc(a.author_id)}"><span class="c-label">${esc(a.name)}</span><span class="c-count">${a.count || ''}</span></div>`).join('')
      || '<div class="combo-empty">无匹配作者，可手动输入新名字</div>';
    list.classList.add('open');
  }
  function pick(name, id) {
    if (!name) return;
    input.value = name;
    // 记住选中的身份; 用户之后再手打名字时（input 事件）就清掉，避免张冠李戴
    if (id) input.dataset.authorId = id; else delete input.dataset.authorId;
    list.classList.remove('open');
    input.focus();
    if (onPick) onPick(name, id);
  }
  input.addEventListener('focus', () => { input.select(); render(); });
  input.addEventListener('click', render);
  input.addEventListener('input', () => { delete input.dataset.authorId; render(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { list.classList.remove('open'); input.blur(); }
    else if (e.key === 'Enter') {
      const first = list.querySelector('.combo-item');
      if (first) pick(first.dataset.v, first.dataset.id);
    }
  });
  input.addEventListener('blur', () => setTimeout(() => list.classList.remove('open'), 120));
  let down = false;
  list.addEventListener('mousedown', (e) => {
    const it = e.target.closest('.combo-item');
    if (!it) return;
    e.preventDefault(); down = true;
    pick(it.dataset.v, it.dataset.id);
    setTimeout(() => { down = false; }, 0);
  });
  list.addEventListener('click', (e) => {
    const it = e.target.closest('.combo-item');
    if (!it || down) return;
    pick(it.dataset.v, it.dataset.id);
  });
}

// 编辑标签: 过滤已存在标签给出建议; 点选=加建议标签, 回车=添加输入内容 (与旧行为一致)
function makeEditTagSuggest(input, list) {
  if (!input || !list) return;
  _regEditCombo(list, input);
  function haveTags() {
    const ed = $('#lib-tag-editor');
    return new Set(Array.from(ed ? ed.querySelectorAll('.tag.big') : [])
      .map(t => ((t.childNodes[0] || {}).textContent || '').trim().toLowerCase()));
  }
  function render() {
    const q = input.value.trim().toLowerCase();
    const have = haveTags();
    let rows = (facetData.tags || []).filter(t => !have.has(String(t.tag_name).toLowerCase()));
    if (q) rows = rows.filter(t => String(t.tag_name).toLowerCase().includes(q));
    list.innerHTML = rows.slice(0, 30).map(t =>
      `<div class="combo-item" data-v="${esc(t.tag_name)}"><span class="c-label">${esc(t.tag_name)}</span><span class="c-count">${t.count}</span></div>`).join('')
      || (q ? '<div class="combo-empty">无匹配标签，回车直接添加新标签</div>' : '');
    list.classList.add('open');
  }
  function add(v) {
    if (!v) return;
    const inp = $('#lib-tag-input');
    if (!inp) return;
    inp.value = v;
    libAddTag();
    render();
  }
  input.addEventListener('focus', render);
  input.addEventListener('click', render);
  input.addEventListener('input', render);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') list.classList.remove('open');
    else if (e.key === 'Enter') {
      e.preventDefault();
      add(input.value.trim());
    }
  });
  input.addEventListener('blur', () => setTimeout(() => list.classList.remove('open'), 120));
  let down = false;
  list.addEventListener('mousedown', (e) => {
    const it = e.target.closest('.combo-item');
    if (!it) return;
    e.preventDefault(); down = true;
    add(it.dataset.v);
    setTimeout(() => { down = false; }, 0);
  });
  list.addEventListener('click', (e) => {
    const it = e.target.closest('.combo-item');
    if (!it || down) return;
    add(it.dataset.v);
  });
}

let comboAuthor = null, comboTag = null;

// 标签类别下拉: 选项来自工作台的 tag_categories; 当前值失效时回落到「全部」
function renderTagCatSelect() {
  const sel = $('#lib-f-tagcat');
  if (!sel) return;
  const cats = (facetData && facetData.tagCats) || [];
  const cur = libFilters.tagCategory || '';
  sel.innerHTML = '<option value="">标签类别: 全部</option>' + cats.map(c =>
    `<option value="${esc(c.category_id)}">${esc(c.name)}</option>`).join('');
  const valid = cats.some(c => c.category_id === cur);
  sel.value = valid ? cur : '';
  if (!valid) libFilters.tagCategory = '';
}

function initCombos() {
  if (comboAuthor) return;
  comboAuthor = makeCombo($('#lib-f-author-input'), $('#lib-f-author-list'), {
    itemsRef: () => facetData.authors.map(a => ({ value: a.author_id, label: a.name, count: a.count, aliases: a.aliases || [] })),
    onPick: (v) => { libFilters.author = v; loadLibrary(); },
    digitAsId: true,  // 输入纯数字作者ID可直接精确筛选
  });
  comboTag = makeCombo($('#lib-f-tag-input'), $('#lib-f-tag-list'), {
    // 选了标签类别后，标签候选只显示该类别下的标签
    itemsRef: () => facetData.tags
      .filter(t => !libFilters.tagCategory
                || (t.categories || []).includes(libFilters.tagCategory))
      .map(t => ({ value: t.tag_name, label: t.tag_name, count: t.count })),
    onPick: (v) => {
      libFilters.tag = v;
      // 选具体标签时联动类别: 当前类别已包含该标签就不动，否则切到它的第一个真实类别
      if (v) {
        const t = facetData.tags.find(x => x.tag_name === v);
        const cats = (t && t.categories) || [];
        if (!libFilters.tagCategory || !cats.includes(libFilters.tagCategory)) {
          const cid = cats.find(c => c !== 'uncategorized') || '';
          if (cid) { libFilters.tagCategory = cid; renderTagCatSelect(); }
        }
      }
      loadLibrary();
    },
  });
  // 输入框右侧清空小叉叉: 有内容时显示, 点击清空并取消对应筛选
  attachInputClear($('#lib-f-author-input'), () => { libFilters.author = ''; loadLibrary(); });
  attachInputClear($('#lib-f-tag-input'), () => { libFilters.tag = ''; loadLibrary(); });
  const catSel = $('#lib-f-tagcat');
  if (catSel) {
    catSel.addEventListener('change', (e) => {
      libFilters.tagCategory = e.target.value;
      libFilters.tag = '';
      if (comboTag) comboTag.clear();
      loadLibrary();
    });
  }
}

async function loadLibFacets() {
  try {
    const [f, c] = await Promise.all([
      api('/api/library/facets'),
      api('/api/tags/categories').catch(() => ({ items: [] })),
    ]);
    facetData = { authors: f.authors || [], tags: f.tags || [],
                  sources: f.sources || [],
                  tagCats: (c && c.items) || [] };
    rebuildSourceFilters(f.sources || []);
    initCombos();
    renderTagCatSelect();
    // 按当前筛选状态回填显示, 切页/刷新不丢已选作者/标签
    comboAuthor.setByValue(libFilters.author || '');
    comboTag.setByValue(libFilters.tag || '');
  } catch (e) { /* 静默 */ }
}

// ---- 🏷️ 标签管理工作台（2026-11-19）----
// 左侧：全部 / 未分类 / 各标签类别 / 已停用；右侧：服务端分页标签列表。
// 跨页勾选保留在 TAGWS.selected；切换类别清空。加入类别是追加，移出只去掉当前类别。
const TAGWS = {
  cats: [], counts: {}, view: 'all', q: '', page: 1, pageSize: 20,
  order: 'desc', items: [], total: 0, pages: 1, selected: new Set(),
  onlySelected: false, panel: null, status: '', statusErr: false,
  showSettings: false, folderDraft: {}, nameDraft: {}, newCatDraft: false,
  newCatName: '', busy: false, apply: null,
  searchTimer: null,
};

function tagwsCatName(cid) {
  const c = TAGWS.cats.find(x => x.category_id === cid);
  return c ? c.name : cid;
}

function tagwsViewLabel(view) {
  if (view === 'all') return '全部标签';
  if (view === 'unclassified') return '未分类';
  if (view === 'inactive') return '已停用';
  return tagwsCatName(view);
}

function tagwsAlias(t) {
  return [t.tag_name_zh, t.tag_name_en]
    .filter(x => x && String(x).trim() && x !== t.tag_name)
    .join(' · ');
}

function tagwsStatus(text, isErr = false) {
  TAGWS.status = String(text || '');
  TAGWS.statusErr = !!isErr;
  const box = TAGWS.showSettings ? $('#tagws-settings-status') : $('#tagws-feedback');
  if (box) {
    box.textContent = TAGWS.status;
    box.hidden = !TAGWS.status;
    box.classList.toggle('is-err', TAGWS.statusErr);
  }
}

async function openTagCategoryManager() {
  TAGWS.view = 'all';
  TAGWS.q = '';
  TAGWS.page = 1;
  TAGWS.order = 'desc';
  TAGWS.selected.clear();
  TAGWS.onlySelected = false;
  TAGWS.panel = null;
  TAGWS.status = '';
  TAGWS.statusErr = false;
  TAGWS.showSettings = false;
  TAGWS.folderDraft = {};
  TAGWS.nameDraft = {};
  TAGWS.newCatDraft = false;
  TAGWS.newCatName = '';
  TAGWS.busy = false;
  TAGWS.apply = null;
  openLibModal('🏷️ 标签管理', `
    <div class="tagws" id="tagws">
      <nav class="tagws-nav" id="tagws-nav" aria-label="标签类别"></nav>
      <section class="tagws-main">
        <div class="tagws-view">
          <div class="tagws-heading"><h3 id="tagws-title">全部标签</h3><span id="tagws-total"></span>
            <button type="button" class="btn ghost tagws-settings-btn" data-tw="settings">标签类别设置</button>
          </div>
          <input id="tagws-search" class="tagws-search" type="search"
                 placeholder="搜索标签名称" autocomplete="off" spellcheck="false">
        </div>
        <div id="tagws-actions" class="tagws-actions"></div>
        <div id="tagws-editor" class="tagws-editor" hidden></div>
        <div id="tagws-feedback" class="tagws-feedback" role="status" hidden></div>
        <div class="tagws-table">
          <div class="tagws-row tagws-table-head">
            <label class="tagws-check"><input type="checkbox" id="tagws-page-check" aria-label="全选本页"></label>
            <span>标签</span><span class="tagws-col-cats">所属类别</span>
            <button type="button" class="tagws-sort" data-tw="sort">作品数 <span id="tagws-sort-arrow">↓</span></button>
          </div>
          <div id="tagws-items"></div>
        </div>
        <div id="tagws-pager" class="tagws-pager"></div>
      </section>
    </div>
    <div id="tagws-settings" class="tagws-settings" hidden></div>
  `, { xl: true });
  const body = $('#lib-modal-body');
  body.onclick = tagwsOnClick;
  body.onchange = tagwsOnChange;
  body.oninput = tagwsOnInput;
  await tagwsRefresh();
}

async function tagwsRefresh() {
  const params = new URLSearchParams();
  params.set('view', TAGWS.onlySelected ? 'all' : TAGWS.view);
  params.set('q', TAGWS.q);
  params.set('page', String(TAGWS.page));
  params.set('order', TAGWS.order);
  params.set('page_size', TAGWS.onlySelected
    ? String(Math.max(20, Math.min(200, TAGWS.selected.size || 20))) : '20');
  if (TAGWS.onlySelected) params.set('ids', [...TAGWS.selected].join(','));
  let r = null;
  try {
    r = await api('/api/tags/page?' + params.toString());
  } catch (e) {
    if ($('#tagws')) tagwsStatus('读取标签失败: ' + e.message, true);
    return;
  }
  if (!r || !r.ok) {
    if ($('#tagws')) tagwsStatus((r && r.msg) || '读取标签失败', true);
    return;
  }
  TAGWS.items = r.items || [];
  TAGWS.total = r.total || 0;
  TAGWS.page = r.page || 1;
  TAGWS.pages = r.pages || 1;
  TAGWS.cats = r.categories || [];
  TAGWS.counts = r.counts || {};
  tagwsRenderAll();
}

async function tagwsLoadCats() {
  try {
    const r = await api('/api/tags/categories');
    if (r && r.ok) TAGWS.cats = r.items || [];
  } catch (e) { /* 设置页保留旧数据 */ }
}

function tagwsRenderAll() {
  if (TAGWS.showSettings) {
    if ($('#tagws')) $('#tagws').hidden = true;
    const box = $('#tagws-settings');
    if (box) { box.hidden = false; tagwsRenderSettings(); }
    return;
  }
  if ($('#tagws')) $('#tagws').hidden = false;
  const settings = $('#tagws-settings');
  if (settings) settings.hidden = true;
  tagwsRenderNav();
  tagwsRenderList();
  tagwsRenderActions();
  tagwsRenderEditor();
  const title = $('#tagws-title');
  if (title) title.textContent = tagwsViewLabel(TAGWS.view);
  const total = $('#tagws-total');
  if (total) total.textContent = `${TAGWS.total} 个标签`;
  const arrow = $('#tagws-sort-arrow');
  if (arrow) arrow.textContent = TAGWS.order === 'desc' ? '↓' : '↑';
  tagwsStatus(TAGWS.status, TAGWS.statusErr);
}

function tagwsRenderNav() {
  const nav = $('#tagws-nav');
  if (!nav) return;
  const counts = TAGWS.counts || {};
  const item = (value, label, count) => `<button type="button" class="tagws-nav-btn"
      data-tw="view" data-value="${esc(value)}"
      aria-current="${TAGWS.view === value && !TAGWS.onlySelected ? 'true' : 'false'}">
      <span>${esc(label)}</span><span class="tagws-count">${Number(count) || 0}</span></button>`;
  const inactive = Number(counts.inactive) || 0;
  nav.innerHTML = `<div class="tagws-nav-list">
    ${item('all', '全部标签', counts.all_active)}
    ${item('unclassified', '未分类', counts.unclassified)}
    <span class="tagws-nav-label">标签类别</span>
    ${TAGWS.cats.map(c => item(c.category_id, c.name, c.tag_count)).join('')}
    ${(inactive || TAGWS.view === 'inactive') ? item('inactive', '已停用', inactive) : ''}
  </div>`;
}

function tagwsRenderList() {
  const box = $('#tagws-items');
  if (!box) return;
  const picked = TAGWS.selected;
  box.innerHTML = TAGWS.items.length ? TAGWS.items.map(t => {
    const realCats = (t.categories || []).filter(c => c !== 'uncategorized');
    const pills = realCats.length
      ? realCats.map(c => `<span class="tagws-pill">${esc(tagwsCatName(c))}</span>`).join('')
      : '<span class="tagws-empty-dim">未归类</span>';
    const alias = tagwsAlias(t);
    return `<div class="tagws-row${picked.has(t.tag_id) ? ' is-picked' : ''}${t.status === 'disabled' ? ' is-disabled' : ''}" data-row-id="${t.tag_id}">
      <label class="tagws-check"><input type="checkbox" data-tag-id="${t.tag_id}"
        aria-label="选择 ${esc(t.tag_name)}" ${picked.has(t.tag_id) ? 'checked' : ''}></label>
      <div class="tagws-tag-cell">
        <button type="button" class="tagws-tag" data-tw="edit" data-value="${t.tag_id}">${esc(t.tag_name)}</button>
        ${alias ? `<div class="tagws-alias">${esc(alias)}</div>` : ''}
      </div>
      <div class="tagws-dims">${pills}</div>
      <div class="tagws-works" title="${Number(t.count) || 0} 个作品">${Number(t.count) || 0}</div>
    </div>`;
  }).join('') : `<div class="tagws-empty">${TAGWS.q ? '没有匹配的标签' : '这里暂时没有标签'}</div>`;
  const pageCheck = $('#tagws-page-check');
  if (pageCheck) {
    const pageIds = TAGWS.items.map(t => t.tag_id);
    const onPage = pageIds.filter(id => picked.has(id)).length;
    pageCheck.disabled = !pageIds.length;
    pageCheck.checked = pageIds.length > 0 && onPage === pageIds.length;
    pageCheck.indeterminate = onPage > 0 && onPage < pageIds.length;
  }
  const pager = $('#tagws-pager');
  if (pager) {
    pager.innerHTML = TAGWS.pages > 1
      ? `<button type="button" class="btn ghost" data-tw="page" data-value="-1"
           ${TAGWS.page <= 1 ? 'disabled' : ''}>上一页</button>
         <span>第 ${TAGWS.page} / ${TAGWS.pages} 页</span>
         <button type="button" class="btn ghost" data-tw="page" data-value="1"
           ${TAGWS.page >= TAGWS.pages ? 'disabled' : ''}>下一页</button>`
      : '';
  }
}

function tagwsRenderActions() {
  const box = $('#tagws-actions');
  if (!box) return;
  const n = TAGWS.selected.size;
  box.classList.toggle('has-selection', n > 0);
  if (!n) {
    box.innerHTML = '<span class="tagws-note">勾选标签可批量归类</span>';
    return;
  }
  const inCategory = TAGWS.view !== 'all' && TAGWS.view !== 'unclassified'
    && TAGWS.view !== 'inactive' && TAGWS.cats.some(c => c.category_id === TAGWS.view);
  box.innerHTML = `<div class="tagws-action-group">
      <strong>已选 ${n} 个标签</strong>
      <button type="button" class="tagws-link" data-tw="selected">${TAGWS.onlySelected ? '显示结果' : '查看已选'}</button>
      <button type="button" class="tagws-link" data-tw="clear">清空</button>
    </div>
    <div class="tagws-action-group">
      ${TAGWS.view === 'inactive'
        ? '<button type="button" class="btn" data-tw="restore">恢复标签</button>'
        : `${inCategory ? '<button type="button" class="btn ghost" data-tw="remove">移出当前类别</button>' : ''}
           <button type="button" class="btn" data-tw="add">加入类别</button>`}
    </div>`;
}

function tagwsCatChecks(selectedIds) {
  return TAGWS.cats.map(c => `<label class="tagws-option"><input type="checkbox"
      data-cat-check value="${esc(c.category_id)}"
      ${(selectedIds || []).includes(c.category_id) ? 'checked' : ''}> ${esc(c.name)}</label>`).join('');
}

function tagwsRenderEditor() {
  const box = $('#tagws-editor');
  if (!box) return;
  const panel = TAGWS.panel;
  box.hidden = !panel;
  if (!panel) { box.innerHTML = ''; return; }
  const err = '<p class="tagws-error" id="tagws-editor-error" hidden></p>';
  if (panel.kind === 'add') {
    box.innerHTML = `<div class="tagws-editor-head"><h4>加入类别 · 已选 ${TAGWS.selected.size} 个标签</h4></div>
      <p class="tagws-note">保留已有类别；未分类标签有了首个归属后会自动退出「未分类」。</p>
      <div class="tagws-options">${tagwsCatChecks([])}</div>
      <div class="tagws-action-group"><button type="button" class="btn" data-tw="confirmAdd">确认加入</button>
        <button type="button" class="btn ghost" data-tw="closeEditor">取消</button></div>${err}`;
    return;
  }
  if (panel.kind === 'remove') {
    box.innerHTML = `<div class="tagws-editor-head"><h4>从「${esc(tagwsViewLabel(TAGWS.view))}」移出 ${TAGWS.selected.size} 个标签？</h4></div>
      <p class="tagws-note">移出后仍可在「全部标签」找到；没有其他类别的标签会回到「未分类」。</p>
      <div class="tagws-action-group"><button type="button" class="btn" data-tw="confirmRemove">确认移出</button>
        <button type="button" class="btn ghost" data-tw="closeEditor">取消</button></div>${err}`;
    return;
  }
  const t = panel.tag;
  if (!t) { box.hidden = true; return; }
  if (panel.kind === 'inactive') {
    box.innerHTML = `<div class="tagws-editor-head"><h4>停用「${esc(t.tag_name)}」？</h4></div>
      <p class="tagws-note">保留 ${Number(t.count) || 0} 个作品的标签关联，可在「已停用」中恢复。</p>
      <div class="tagws-action-group"><button type="button" class="btn danger" data-tw="disable">确认停用</button>
        <button type="button" class="btn ghost" data-tw="edit" data-value="${t.tag_id}">返回编辑</button></div>${err}`;
    return;
  }
  box.innerHTML = `<div class="tagws-editor-head"><h4>编辑标签</h4>
      ${t.status === 'disabled' ? '' : '<button type="button" class="tagws-link danger" data-tw="confirmDisable">停用标签</button>'}</div>
    <label class="tagws-field-label">显示名<input id="tagws-edit-name" class="tagws-field"
      value="${esc(t.tag_name)}" maxlength="60"></label>
    <p class="tagws-note">用于 ${Number(t.count) || 0} 个作品</p>
    <div class="tagws-options">${tagwsCatChecks(t.categories || [])}</div>
    <div class="tagws-action-group"><button type="button" class="btn" data-tw="saveTag">保存标签</button>
      <button type="button" class="btn ghost" data-tw="closeEditor">取消</button></div>${err}`;
}

function tagwsEditorError(message) {
  const el = $('#tagws-editor-error');
  if (el) { el.textContent = message; el.hidden = false; }
}

function tagwsRenderSettings() {
  const box = $('#tagws-settings');
  if (!box) return;
  if (TAGWS.apply) { tagwsRenderApply(); return; }
  const rows = TAGWS.cats.map((c, i) => {
    const draft = TAGWS.folderDraft[c.category_id] !== undefined
      ? TAGWS.folderDraft[c.category_id] : (c.dir_name || '');
    const nameDraft = TAGWS.nameDraft[c.category_id] !== undefined
      ? TAGWS.nameDraft[c.category_id] : c.name;
    const bound = c.status === 'active' && !!c.dir_name;
    return `<div class="tagws-setting" data-cid="${esc(c.category_id)}">
      <label class="tagws-field-label">显示名<input class="tagws-field tagws-cat-name"
        value="${esc(nameDraft)}" maxlength="24"></label>
      <div class="tagws-folder-field"><span class="tagws-note">绑定文件夹</span>
        <output class="tagws-folder-display">${esc(draft || '未绑定')}</output>
        <div class="tagws-action-group">
          <button type="button" class="btn ghost" data-tw="pickFolder" ${TAGWS.busy ? 'disabled' : ''}>${draft ? '更换文件夹' : '选择文件夹'}</button>
          ${bound ? `<button type="button" class="btn ghost" data-tw="applyPreview"
            ${TAGWS.busy ? 'disabled' : ''}
            title="按已保存的绑定预览该类别存量作品的源/目标/冲突">预览应用目录</button>` : ''}
          ${draft ? '<button type="button" class="tagws-link" data-tw="unbindFolder">解除绑定</button>' : ''}
        </div></div>
      <div class="tagws-setting-actions">
        <button type="button" class="btn" data-tw="saveCategory">保存</button>
        ${i > 0 ? '<button type="button" class="btn ghost" data-tw="moveUp">上移</button>' : ''}
        ${c.category_id === 'uncategorized' ? ''
          : '<button type="button" class="btn danger" data-tw="deleteCategory">删除</button>'}
      </div>
    </div>`;
  }).join('');
  box.innerHTML = `<div class="tagws-settings-head">
      <h3>标签类别设置</h3>
      <div class="tagws-action-group">
        <button type="button" class="btn" data-tw="settingsNew">新建标签类别</button>
        <button type="button" class="btn ghost" data-tw="backToTags">返回标签</button>
      </div>
    </div>
    <p class="tagws-note">命中多个已绑定文件夹的类别时，按以下顺序取第一个。保存只修改分区规则，不移动文件；「预览应用目录」才会列出并移动存量作品。</p>
    ${TAGWS.newCatDraft ? `<div class="tagws-setting tagws-new-cat">
      <label class="tagws-field-label">新类别名称<input id="tagws-new-cat-name" class="tagws-field" maxlength="24" placeholder="例如：题材" value="${esc(TAGWS.newCatName || '')}"></label>
      <div class="tagws-setting-actions"><button type="button" class="btn" data-tw="createCategory">创建</button>
        <button type="button" class="btn ghost" data-tw="cancelNewCat">取消</button></div>
    </div>` : ''}
    ${rows}
    <p class="tagws-note">「未分类」自动收纳没有类别的标签。</p>
    <p class="tagws-feedback${TAGWS.statusErr ? ' is-err' : ''}" id="tagws-settings-status" role="status" ${TAGWS.status ? '' : 'hidden'}>${esc(TAGWS.status)}</p>`;
}

const TAGWS_APPLY_LABEL = {
  move: '待移动', already: '已在目标', other: '应归其他类',
  pending: '待处理', conflict: '冲突',
};

function tagwsApplySelectedCount() {
  const a = TAGWS.apply;
  if (!a) return 0;
  return (a.items || []).filter(
    x => x.status === 'move' && a.selected.has(x.artwork_id)).length;
}

function tagwsApplySyncSelection() {
  const a = TAGWS.apply;
  if (!a) return;
  const total = (a.items || []).filter(x => x.status === 'move').length;
  const n = tagwsApplySelectedCount();
  document.querySelectorAll('[data-apply-aid]').forEach(cb => {
    cb.checked = a.selected.has(cb.dataset.applyAid);
  });
  const all = $('#tagws-apply-all');
  if (all) {
    all.checked = total > 0 && n === total;
    all.indeterminate = n > 0 && n < total;
    all.disabled = !total;
  }
  const cnt = $('#tagws-apply-count');
  if (cnt) cnt.textContent = `已选 ${n} / ${total}`;
  const btn = $('#tagws-apply-run');
  if (btn) {
    btn.disabled = !n;
    btn.textContent = `确认移动（${n} 个作品）`;
  }
}

function tagwsApplyResultHtml(r) {
  const a = TAGWS.apply || {};
  const titleOf = id => {
    const it = (a.items || []).find(x => String(x.artwork_id) === String(id));
    return it ? it.title : id;
  };
  const list = (arr, fmt) => (arr || []).map(fmt).join('');
  const completed = list(r.completed, x =>
    `<li>#${esc(x.artwork_id)} ${esc(titleOf(x.artwork_id))}：${esc(x.old || '（根目录）')} → ${esc(x.new || '')}</li>`);
  const failed = list(r.failed, x =>
    `<li>#${esc(x.artwork_id)} ${esc(titleOf(x.artwork_id))}：${esc(x.reason || '失败')}`
    + `${x.record_error ? `（未恢复记录写入失败：${esc(x.record_error)}）` : ''}</li>`);
  const stale = list(r.stale, x =>
    `<li>#${esc(x.artwork_id)} ${esc(titleOf(x.artwork_id))}：${esc(x.reason || '需重新预览')}</li>`);
  const unrec = list(r.unrecovered, x =>
    `<li>#${esc(x.artwork_id)}：${esc((x.old || []).join('、') || '（根目录）')} → ${esc(x.new || '')} · ${esc(x.status || '')}`
    + ` · 数据库${x.db_ok ? '已恢复' : '未恢复'} / 文件${x.files_ok ? '已恢复' : '未恢复'}`
    + ` · ${esc(x.error || '')}</li>`);
  return `<div class="tagws-apply-result">
    <p class="tagws-apply-sum">已移动 <b>${Number(r.moved) || 0}</b> 个作品 / <b>${Number(r.moved_files) || 0}</b> 张。
      跳过 <b>${(r.stale || []).length}</b> · 失败 <b>${(r.failed || []).length}</b>
      ${(r.unrecovered || []).length ? `<span class="err-text">· 无法回退 <b>${r.unrecovered.length}</b></span>` : ''}</p>
    ${completed ? `<details open><summary>已完成（${r.completed.length}）</summary><ul>${completed}</ul></details>` : ''}
    ${failed ? `<details open><summary>失败（${r.failed.length}）</summary><ul>${failed}</ul></details>` : ''}
    ${stale ? `<details><summary>需重新预览（${r.stale.length}）</summary><ul>${stale}</ul></details>` : ''}
    ${unrec ? `<details open><summary class="err-text">无法自动回退（${r.unrecovered.length}）</summary>
      <p class="tagws-note">已持久记录原址/新址/状态，请按原址核对后再重新预览，切勿重复覆盖。</p><ul>${unrec}</ul></details>` : ''}
    <div class="tagws-action-group">
      <button type="button" class="btn" data-tw="applyRepreview">重新预览</button>
      <button type="button" class="btn ghost" data-tw="applyBack">返回类别设置</button>
    </div>
  </div>`;
}

function tagwsApplyPreviewHtml(a) {
  const sc = a.scope || {};
  const ct = a.counts || {};
  const moveCount = Number(ct.move) || 0;
  const n = tagwsApplySelectedCount();
  const rows = (a.items || []).map(it => {
    const checked = a.selected.has(it.artwork_id);
    const detailFiles = (it.files || []).map(f =>
      `<li>${esc(f.from)} → ${esc(f.to || f.from)}</li>`).join('');
    return `<div class="tagws-apply-row is-${esc(it.status)}">
      <label class="tagws-check"><input type="checkbox" data-apply-aid="${esc(it.artwork_id)}"
        ${it.status === 'move' ? '' : 'disabled'} ${checked ? 'checked' : ''}></label>
      <div class="tagws-apply-main">
        <div class="tagws-apply-title"><b>${esc(it.title)}</b>
          <span class="tagws-apply-id">#${esc(it.artwork_id)}</span>
          ${it.author_name ? `<span>${esc(it.author_name)}</span>` : ''}
          <span class="tagws-apply-badge ${esc(it.status)}">${esc(TAGWS_APPLY_LABEL[it.status] || it.status)}</span></div>
        <div class="tagws-apply-meta">${Number(it.image_count) || 0} 张 · ${fmtSize(Number(it.bytes) || 0)}
          · 命中：${esc((it.matched_tags || []).join('、') || '—')} · 优先级 ${Number(it.sort_order) || 0}</div>
        <details class="tagws-apply-detail"><summary>源 / 目标 / 原因</summary>
          <div>源：${esc((it.source_dirs || []).map(x => x || '（图库根目录）').join('、') || '—')}</div>
          <div>目标：${esc(it.target || '—')}</div>
          <div>胜出类别：${esc(it.winner_name || it.winner_category_id || '—')}
            ${it.winner_category_id && it.winner_category_id !== a.cid ? `（${esc(it.winner_category_id)}）` : ''}</div>
          <div>原因：${esc(it.reason || '')}</div>
          ${detailFiles ? `<ul>${detailFiles}</ul>` : ''}
        </details>
      </div>
    </div>`;
  }).join('');
  return `<div class="tagws-apply-sum">
      <span>范围 <b>${Number(sc.candidates) || 0}</b> 个作品</span>
      <span>待移动 <b>${moveCount}</b> 个 / <b>${Number(sc.images) || 0}</b> 张 / ${fmtSize(Number(sc.bytes) || 0)}</span>
      <span>已在目标 ${Number(ct.already) || 0} · 应归其他类 ${Number(ct.other) || 0}
        · 待处理 ${Number(ct.pending) || 0} · 冲突 ${Number(ct.conflict) || 0}</span>
    </div>
    ${a.error ? `<p class="tagws-feedback is-err">${esc(a.error)}</p>` : ''}
    <div class="tagws-apply-list">${rows || '<div class="tagws-empty">这个类别还没有已入库作品</div>'}</div>
    <div class="tagws-apply-actions">
      <label class="tagws-check"><input type="checkbox" id="tagws-apply-all"
        ${moveCount && n === moveCount ? 'checked' : ''} ${moveCount ? '' : 'disabled'}> 全选可移动</label>
      <span id="tagws-apply-count">已选 ${n} / ${moveCount}</span>
      <button type="button" class="btn accent" id="tagws-apply-run" data-tw="applyRun"
        ${n ? '' : 'disabled'}>确认移动（${n} 个作品）</button>
      <button type="button" class="btn ghost" data-tw="applyBack">返回类别设置</button>
    </div>
    ${moveCount ? '' : '<p class="tagws-note">没有可执行的移动项；无绑定或未命中的作品会继续留原址。</p>'}`;
}

function tagwsRenderApply() {
  const box = $('#tagws-settings');
  const a = TAGWS.apply;
  if (!box || !a) return;
  let body = '';
  if (a.loading) {
    body = opProgressHtml('tagws-apply-loading', {
      mode: 'flow', text: '正在读取类别作品与目标目录…' }) +
      '<p class="tagws-note">预览只计算，不移动任何文件。</p>';
  } else if (a.phase === 'running') {
    body = '<div id="tagws-apply-progress"></div>'
      + '<div id="tagws-apply-note" class="tagws-apply-note" role="status"></div>';
  } else if (a.phase === 'done' && a.result) {
    body = tagwsApplyResultHtml(a.result);
  } else {
    body = tagwsApplyPreviewHtml(a);
  }
  box.innerHTML = `<div class="tagws-settings-head">
      <h3>应用目录 · ${esc(a.name || '')}</h3>
      <div class="tagws-action-group">
        <button type="button" class="btn ghost" data-tw="applyBack"
          ${a.phase === 'running' ? 'disabled' : ''}>返回类别设置</button>
      </div>
    </div>
    <p class="tagws-note">当前绑定：${esc(a.dir || '未绑定')}。保存绑定只写规则；勾选确认后才移动存量作品。</p>
    ${body}`;
  tagwsApplySyncSelection();
}

async function tagwsApplyPreview(cid) {
  const c = TAGWS.cats.find(x => x.category_id === cid);
  if (!c) return;
  if (c.status !== 'active') {
    tagwsStatus('该类别已停用，不能应用目录', true);
    return;
  }
  if (!c.dir_name) {
    tagwsStatus('该类别还没有绑定文件夹', true);
    return;
  }
  const draft = TAGWS.folderDraft[cid] !== undefined
    ? TAGWS.folderDraft[cid] : (c.dir_name || '');
  if (draft !== (c.dir_name || '')) {
    tagwsStatus('绑定目录有未保存修改，请先保存再预览应用目录', true);
    return;
  }
  TAGWS.apply = { cid, name: c.name, dir: c.dir_name, loading: true,
    phase: 'preview', error: '', items: [], counts: {}, scope: {},
    selected: new Set(), result: null };
  TAGWS.status = '';
  TAGWS.statusErr = false;
  tagwsRenderSettings();
  try {
    const r = await api('/api/tags/categories/' + encodeURIComponent(cid)
      + '/apply/preview', { method: 'POST' });
    if (!r || !r.ok) throw new Error((r && r.msg) || '预览失败');
    const a = TAGWS.apply;
    if (!a || a.cid !== cid) return;
    a.loading = false;
    a.items = r.items || [];
    a.counts = r.counts || {};
    a.scope = r.scope || {};
    a.category = r.category || {};
    a.selected = new Set(a.items.filter(x => x.status === 'move')
      .map(x => x.artwork_id));
  } catch (e) {
    const a = TAGWS.apply;
    if (!a || a.cid !== cid) return;
    a.loading = false;
    a.error = e.message || String(e);
  }
  tagwsRenderSettings();
}

async function tagwsApplyRun() {
  const a = TAGWS.apply;
  if (!a || a.phase === 'running') return;
  const items = (a.items || []).filter(
    x => x.status === 'move' && a.selected.has(x.artwork_id));
  if (!items.length) return;
  const ids = items.map(x => x.artwork_id);
  const expected = items.map(x => ({
    artwork_id: x.artwork_id, target: x.target,
    winner_category_id: x.winner_category_id,
    category_dir: x.category_dir, sort_order: x.sort_order,
    matched_tag_ids: x.matched_tag_ids || [],
    files: (x.files || []).map(f => ({
      page_num: f.page_num, from: f.from, to: f.to,
      size: f.size, mtime_ns: f.mtime_ns, md5: f.md5,
    })),
  }));
  const cid = a.cid;
  a.phase = 'running';
  a.error = '';
  a.result = null;
  tagwsRenderSettings();
  let jobId = null;
  await runWithProgress({
    key: 'tag-cat-apply', mode: 'task', host: '#tagws-apply-progress',
    flowId: 'tagws-apply-flow', countId: 'tagws-apply-count',
    note: 'tagws-apply-note', noteCurrent: true,
    label: '应用目录', unit: '个作品',
    scanText: '正在核对作品与目标目录…',
    countText: (done, total) => total
      ? `已处理 ${done}／${total} 个作品` : '正在准备…',
    task: {
      start: async () => {
        const r = await api('/api/tags/categories/' + encodeURIComponent(cid)
          + '/apply/job', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ artwork_ids: ids, expected }),
        });
        if (!r || r.status !== 'ok') {
          throw new Error((r && r.message) || '启动失败');
        }
        jobId = r.job_id;
        return Object.assign({}, r, { state: 'running', stage: '准备应用目录' });
      },
      read: () => opFetchJson('/api/tags/categories/' + encodeURIComponent(cid)
        + '/apply/job/' + encodeURIComponent(jobId), 5000),
      idOf: () => jobId,
      snapshotOf: r => r,
      intervalMs: 600,
      map: {
        running: s => s.state === 'running',
        error: s => s.state === 'error' ? (s.error || '执行失败') : '',
        result: s => s.result,
        stage: s => s.stage || '应用目录',
        done: s => s.done || 0,
        total: s => s.total || 0,
        current: s => s.current || '',
      },
    },
    onDone: res => {
      const cur = TAGWS.apply;
      if (!cur || cur.cid !== cid) return;
      cur.phase = 'done';
      cur.result = res || {};
      cur.error = '';
      cur.selected = new Set();
      tagwsRenderSettings();
      try { loadLibrary(); loadStats(); } catch (e) {}
    },
    onError: err => {
      const cur = TAGWS.apply;
      if (!cur || cur.cid !== cid) return;
      cur.phase = 'preview';
      cur.error = err.message || String(err);
      tagwsRenderSettings();
    },
  });
}

function tagwsApplyBack() {
  TAGWS.apply = null;
  TAGWS.status = '';
  TAGWS.statusErr = false;
  tagwsRenderAll();
}

async function tagwsSetView(view) {
  TAGWS.view = view;
  TAGWS.page = 1;
  TAGWS.q = '';
  const search = $('#tagws-search');
  if (search) search.value = '';
  TAGWS.selected.clear();
  TAGWS.onlySelected = false;
  TAGWS.panel = null;
  TAGWS.status = '';
  TAGWS.statusErr = false;
  await tagwsRefresh();
}

function tagwsOnInput(e) {
  const el = e.target;
  if (!el) return;
  if (el.id === 'tagws-search') {
    clearTimeout(TAGWS.searchTimer);
    TAGWS.searchTimer = setTimeout(() => {
      TAGWS.q = el.value.trim();
      TAGWS.page = 1;
      tagwsRefresh();
    }, 220);
    return;
  }
  // 设置页的输入先存草稿: 选择文件夹/上移等重渲染不能把已输入的名字冲掉
  if (el.id === 'tagws-new-cat-name') { TAGWS.newCatName = el.value; return; }
  if (el.classList && el.classList.contains('tagws-cat-name')) {
    const cid = el.closest('[data-cid]')?.dataset.cid;
    if (cid) TAGWS.nameDraft[cid] = el.value;
  }
}

function tagwsOnChange(e) {
  const cb = e.target;
  if (!cb) return;
  if (cb.id === 'tagws-apply-all') {
    const a = TAGWS.apply;
    if (!a) return;
    a.selected = new Set(cb.checked
      ? (a.items || []).filter(x => x.status === 'move').map(x => x.artwork_id)
      : []);
    tagwsApplySyncSelection();
    return;
  }
  if (cb.matches('[data-apply-aid]')) {
    const a = TAGWS.apply;
    if (!a) return;
    const id = cb.dataset.applyAid;
    if (cb.checked) a.selected.add(id);
    else a.selected.delete(id);
    tagwsApplySyncSelection();
    return;
  }
  if (cb.id === 'tagws-page-check') {
    for (const t of TAGWS.items) {
      if (cb.checked) TAGWS.selected.add(t.tag_id);
      else TAGWS.selected.delete(t.tag_id);
    }
    if (!TAGWS.selected.size) TAGWS.onlySelected = false;
    tagwsRenderAll();
    return;
  }
  if (cb.matches('[data-tag-id]')) {
    const id = Number(cb.dataset.tagId);
    if (cb.checked) TAGWS.selected.add(id);
    else TAGWS.selected.delete(id);
    if (!TAGWS.selected.size) TAGWS.onlySelected = false;
    tagwsRenderAll();
  }
}

async function tagwsOnClick(e) {
  const el = e.target.closest('[data-tw]');
  if (!el) return;
  const act = el.dataset.tw;
  if (act === 'view') { await tagwsSetView(el.dataset.value); return; }
  if (act === 'sort') {
    TAGWS.order = TAGWS.order === 'desc' ? 'asc' : 'desc';
    TAGWS.page = 1;
    await tagwsRefresh();
    return;
  }
  if (act === 'page') {
    TAGWS.page = Math.max(1, TAGWS.page + Number(el.dataset.value || 0));
    await tagwsRefresh();
    return;
  }
  if (act === 'selected') {
    if (!TAGWS.selected.size) return;
    TAGWS.onlySelected = !TAGWS.onlySelected;
    TAGWS.page = 1;
    await tagwsRefresh();
    return;
  }
  if (act === 'clear') {
    TAGWS.selected.clear();
    TAGWS.onlySelected = false;
    TAGWS.panel = null;
    tagwsRenderAll();
    return;
  }
  if (act === 'add') { TAGWS.panel = { kind: 'add' }; tagwsRenderEditor(); return; }
  if (act === 'remove') { TAGWS.panel = { kind: 'remove' }; tagwsRenderEditor(); return; }
  if (act === 'closeEditor') { TAGWS.panel = null; tagwsRenderEditor(); return; }
  if (act === 'restore') { await tagwsSetStatus('restore'); return; }
  if (act === 'edit') {
    const t = TAGWS.items.find(x => String(x.tag_id) === String(el.dataset.value));
    if (t) { TAGWS.panel = { kind: 'edit', tag: t }; tagwsRenderEditor(); }
    return;
  }
  if (act === 'confirmAdd') { await tagwsConfirmAdd(); return; }
  if (act === 'confirmRemove') { await tagwsConfirmRemove(); return; }
  if (act === 'saveTag') { await tagwsSaveTag(); return; }
  if (act === 'confirmDisable') {
    const name = $('#tagws-edit-name');
    const t = TAGWS.panel && TAGWS.panel.tag;
    if (t && name) t.tag_name = name.value.trim() || t.tag_name;
    if (t) { TAGWS.panel = { kind: 'inactive', tag: t }; tagwsRenderEditor(); }
    return;
  }
  if (act === 'disable') { await tagwsSetStatus('disable'); return; }
  if (act === 'settings') { TAGWS.showSettings = true; tagwsRenderAll(); return; }
  if (act === 'applyPreview') {
    await tagwsApplyPreview(el.closest('[data-cid]')?.dataset.cid);
    return;
  }
  if (act === 'applyBack') { tagwsApplyBack(); return; }
  if (act === 'applyRepreview') {
    await tagwsApplyPreview(TAGWS.apply?.cid);
    return;
  }
  if (act === 'applyRun') { await tagwsApplyRun(); return; }
  if (act === 'backToTags') {
    TAGWS.showSettings = false;
    TAGWS.status = '';
    TAGWS.folderDraft = {};
    TAGWS.nameDraft = {};
    TAGWS.newCatDraft = false;
    TAGWS.newCatName = '';
    TAGWS.apply = null;
    tagwsRenderAll();
    return;
  }
  if (act === 'settingsNew') {
    TAGWS.newCatDraft = true;
    TAGWS.newCatName = '';
    tagwsRenderSettings();
    focusNewCat();
    return;
  }
  if (act === 'cancelNewCat') {
    TAGWS.newCatDraft = false;
    TAGWS.newCatName = '';
    tagwsRenderSettings();
    return;
  }
  if (act === 'createCategory') { await tagwsCreateCategory(); return; }
  if (act === 'saveCategory') { await tagwsSaveCategory(el.closest('[data-cid]')?.dataset.cid); return; }
  if (act === 'pickFolder') { await tagwsPickFolder(el.closest('[data-cid]')?.dataset.cid); return; }
  if (act === 'unbindFolder') {
    const cid = el.closest('[data-cid]')?.dataset.cid;
    if (cid) { TAGWS.folderDraft[cid] = ''; tagwsStatus('已解除绑定，点保存生效'); tagwsRenderSettings(); }
    return;
  }
  if (act === 'moveUp') { await tagwsMoveUp(el.closest('[data-cid]')?.dataset.cid); return; }
  if (act === 'deleteCategory') { await tagwsDeleteCategory(el.closest('[data-cid]')?.dataset.cid); return; }
}

function focusNewCat() {
  const input = $('#tagws-new-cat-name');
  if (input) input.focus();
}

async function tagwsConfirmAdd() {
  const cats = [...document.querySelectorAll('#tagws-editor [data-cat-check]:checked')]
    .map(x => x.value);
  if (!cats.length) { tagwsEditorError('请选择至少一个标签类别'); return; }
  const ids = [...TAGWS.selected];
  let r = null;
  try {
    r = await api('/api/tags/batch', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'add', tag_ids: ids, category_ids: cats }),
    });
  } catch (e) { tagwsEditorError('保存失败: ' + e.message); return; }
  if (!r || !r.ok) { tagwsEditorError((r && r.msg) || '保存失败'); return; }
  TAGWS.panel = null;
  TAGWS.selected.clear();
  TAGWS.onlySelected = false;
  TAGWS.status = `已更新 ${ids.length} 个标签的类别`;
  await tagwsRefresh();
}

async function tagwsConfirmRemove() {
  const ids = [...TAGWS.selected];
  let r = null;
  try {
    r = await api('/api/tags/batch', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'remove', tag_ids: ids, category_id: TAGWS.view }),
    });
  } catch (e) { tagwsEditorError('移出失败: ' + e.message); return; }
  if (!r || !r.ok) { tagwsEditorError((r && r.msg) || '移出失败'); return; }
  TAGWS.panel = null;
  TAGWS.selected.clear();
  TAGWS.onlySelected = false;
  TAGWS.status = `已从「${tagwsViewLabel(TAGWS.view)}」移出 ${ids.length} 个标签`;
  await tagwsRefresh();
}

async function tagwsSaveTag() {
  const t = TAGWS.panel && TAGWS.panel.tag;
  if (!t) return;
  const name = ($('#tagws-edit-name') || {}).value || '';
  const cats = [...document.querySelectorAll('#tagws-editor [data-cat-check]:checked')]
    .map(x => x.value);
  let r = null;
  try {
    r = await api('/api/tags/' + t.tag_id + '/edit', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name.trim(), category_ids: cats }),
    });
  } catch (e) { tagwsEditorError('保存失败: ' + e.message); return; }
  if (!r || !r.ok) { tagwsEditorError((r && r.msg) || '保存失败'); return; }
  TAGWS.panel = null;
  TAGWS.selected.clear();
  TAGWS.onlySelected = false;
  TAGWS.status = '标签已保存';
  await tagwsRefresh();
}

async function tagwsSetStatus(action) {
  const ids = action === 'restore' ? [...TAGWS.selected] : [TAGWS.panel?.tag?.tag_id];
  const tagIds = ids.filter(Boolean);
  if (!tagIds.length) return;
  let r = null;
  try {
    r = await api('/api/tags/batch', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, tag_ids: tagIds }),
    });
  } catch (e) { tagwsStatus('操作失败: ' + e.message, true); return; }
  if (!r || !r.ok) { tagwsStatus((r && r.msg) || '操作失败', true); return; }
  TAGWS.panel = null;
  TAGWS.selected.clear();
  TAGWS.onlySelected = false;
  TAGWS.status = action === 'restore' ? `已恢复 ${tagIds.length} 个标签` : '标签已停用';
  await tagwsRefresh();
}

async function tagwsCreateCategory() {
  const input = $('#tagws-new-cat-name');
  const name = ((input && input.value) || TAGWS.newCatName || '').trim();
  if (!name) { tagwsStatus('请填写类别名称', true); return; }
  const maxSort = TAGWS.cats.reduce(
    (m, c) => Math.max(m, Number(c.sort_order) || 0), -1);
  let r = null;
  try {
    r = await api('/api/tags/categories', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ category_id: 'cat_' + Date.now().toString(36), name,
                                       sort_order: maxSort + 1 }),
    });
  } catch (e) { tagwsStatus('创建失败: ' + e.message, true); return; }
  if (!r || !r.ok) { tagwsStatus((r && r.msg) || '创建失败', true); return; }
  TAGWS.newCatDraft = false;
  TAGWS.newCatName = '';
  TAGWS.status = '已新建标签类别';
  await tagwsLoadCats();
  tagwsRenderSettings();
}

async function tagwsSaveCategory(cid) {
  if (!cid) return;
  const row = document.querySelector(`#tagws-settings [data-cid="${cid}"]`);
  if (!row) return;
  const c = TAGWS.cats.find(x => x.category_id === cid) || {};
  const name = TAGWS.nameDraft[cid] !== undefined ? TAGWS.nameDraft[cid]
    : ((row.querySelector('.tagws-cat-name') || {}).value || '');
  const dir = TAGWS.folderDraft[cid] !== undefined ? TAGWS.folderDraft[cid] : (c.dir_name || '');
  let r = null;
  try {
    r = await api('/api/tags/categories/' + encodeURIComponent(cid), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name.trim(), dir_name: dir, sort_order: c.sort_order }),
    });
  } catch (e) { tagwsStatus('保存失败: ' + e.message, true); tagwsRenderSettings(); return; }
  if (!r || !r.ok) { tagwsStatus((r && r.msg) || '保存失败', true); tagwsRenderSettings(); return; }
  TAGWS.status = '已保存分区规则';
  TAGWS.statusErr = false;
  delete TAGWS.folderDraft[cid];
  delete TAGWS.nameDraft[cid];
  await tagwsLoadCats();
  tagwsRenderSettings();
}

async function tagwsPickFolder(cid) {
  if (!cid || TAGWS.busy) return;
  const c = TAGWS.cats.find(x => x.category_id === cid) || {};
  const current = TAGWS.folderDraft[cid] !== undefined ? TAGWS.folderDraft[cid] : (c.dir_name || '');
  TAGWS.busy = true;
  tagwsRenderSettings();
  let r = null;
  try {
    r = await api('/api/tags/pick-folder', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rel: current }),
    });
  } catch (e) {
    TAGWS.busy = false;
    tagwsStatus('选择文件夹失败: ' + e.message, true);
    tagwsRenderSettings();
    return;
  }
  TAGWS.busy = false;
  if (r && r.ok) {
    TAGWS.folderDraft[cid] = r.rel;
    TAGWS.status = '已选择文件夹，点保存生效';
    TAGWS.statusErr = false;
  } else if (r && r.cancelled) {
    TAGWS.status = '已取消选择';
    TAGWS.statusErr = false;
  } else if (r && r.remote) {
    TAGWS.status = r.msg || '选择文件夹只支持在本机操作';
    TAGWS.statusErr = true;
  } else {
    TAGWS.status = (r && (r.error || r.msg)) || '选择文件夹失败';
    TAGWS.statusErr = true;
  }
  tagwsRenderSettings();
}

async function tagwsMoveUp(cid) {
  const i = TAGWS.cats.findIndex(x => x.category_id === cid);
  if (i <= 0) return;
  const ordered = TAGWS.cats.slice();
  [ordered[i - 1], ordered[i]] = [ordered[i], ordered[i - 1]];
  try {
    for (let k = 0; k < ordered.length; k++) {
      await api('/api/tags/categories/' + encodeURIComponent(ordered[k].category_id), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sort_order: k }),
      });
    }
    TAGWS.status = '已更新分区顺序';
    TAGWS.statusErr = false;
  } catch (e) { TAGWS.status = '调整顺序失败: ' + e.message; TAGWS.statusErr = true; }
  await tagwsLoadCats();
  tagwsRenderSettings();
}

async function tagwsDeleteCategory(cid) {
  if (!cid) return;
  const c = TAGWS.cats.find(x => x.category_id === cid);
  if (!c) return;
  if (!confirm(`删除标签类别「${c.name}」？只有没有标签的空类别才能删除。`)) return;
  try {
    const r = await api('/api/tags/categories/' + encodeURIComponent(cid), { method: 'DELETE' });
    if (!r || !r.ok) { TAGWS.status = (r && r.msg) || '删除失败'; TAGWS.statusErr = true; }
    else {
      TAGWS.status = '类别已删除'; TAGWS.statusErr = false;
      delete TAGWS.nameDraft[cid];
      delete TAGWS.folderDraft[cid];
    }
  } catch (e) { TAGWS.status = '删除失败: ' + e.message; TAGWS.statusErr = true; }
  await tagwsLoadCats();
  tagwsRenderSettings();
}

window.openTagCategoryManager = openTagCategoryManager;

// 用 DB 实际来源(含自定义)重建图库+作者管理两个来源下拉; 保留当前选中值
function rebuildSourceFilters(dbSources) {
  const merged = [];
  const seen = new Set();
  const add = (s) => { if (s && !seen.has(s)) { seen.add(s); merged.push(s); } };
  const hidden = hiddenSourceSet();
  // 预设(去 other, 可被「来源管理」隐藏) + DB 实际来源 + 自定义来源 → 最后固定追加「未知来源(other)」在底部
  [['pixiv','pixiv'],['danbooru','danbooru'],['twitter','X（推特）'],['bilibili','bilibili'],['ggac','GGAC']]
    .forEach(([v, t]) => { if (!hidden.has(v)) add(v); });
  (dbSources || []).forEach(d => { if (d.source !== 'other') add(d.source); });
  customSources().forEach(s => { if (s !== 'other') add(s); });
  add('other');
  const opts = merged.map(v => `<option value="${esq(v)}">${esc(sourceLabel(v))}</option>`).join('');
  ['#lib-f-source', '#authors-f-source'].forEach(selId => {
    const sel = $(selId);
    if (!sel) return;
    const cur = sel.value;
    sel.innerHTML = `<option value="">来源: 全部</option>` + opts;
    if (cur) sel.value = cur;
  });
}

function libSelectionContext() {
  const records = new Map(libSelectionData);
  ($('#lib-result')._lastItems || []).forEach(w => records.set(w._key, w));
  return [...records.values()];
}
function libSelectedRecords() {
  return libSelectionContext().filter(w => libSelected.has(w._key));
}
function libSelectedDownloads() {
  const works = new Map();
  libSelectedRecords().forEach(w => {
    const id = String(w.artwork_id || '');
    if (/^\d+$/.test(id) && canRedownload(w)) works.set(id, w);
  });
  return [...works.values()];
}
function closeLibRedownload(restoreFocus = false) {
  const menu = $('#lib-redownload-menu');
  if (!menu) return;
  menu.hidden = true; $('#lib-redownload-btn').setAttribute('aria-expanded', 'false');
  if (restoreFocus) $('#lib-redownload-btn').focus();
}
function libSelectionInfo() {
  const records = libSelectedRecords();
  if (!records.length) return;
  openLibModal('作品/图片信息', '<div class="lib-selection-info">' + records.map(w => {
    const image = libDataView === 'image';
    const source = w.source_url || w.pixiv_url || '';
    const files = image ? [w] : (w.pages || []);
    return `<article><strong>${esc(w.title || w.artwork_id)}</strong><p>作品 #${esc(w.artwork_id)}${image ? ' · 第 ' + (Number(w.page_num) + 1) + ' 张图片' : ' · 库内 ' + files.length + ' 张图片'}</p>
      <p>作者：${esc(w.author_name || w.author_id || '未知')} · 来源：${esc(sourceLabel(w.source || 'pixiv'))}</p>
      ${files.map(p => `<p>${esc(p.local_path || '本地文件缺失')} · ${p.width && p.height ? Number(p.width) + '×' + Number(p.height) : '尺寸未记录'} · ${p.file_size_bytes || p.file_size ? fmtSize(p.file_size_bytes || p.file_size) : '大小未记录'}</p>`).join('')}
      ${/^https?:\/\//i.test(source) ? `<a class="btn" href="${esc(source)}" target="_blank" rel="noopener noreferrer">查看来源链接 ↗</a>` : ''}
      <button class="btn" data-info-work="${esc(w.artwork_id)}">查看所属作品</button></article>`;
  }).join('') + '</div>', { lg: true });
  $('#lib-modal-body').querySelectorAll('[data-info-work]').forEach(b => b.onclick = () => { closeLibModal(); libOnlyThisWork(b.dataset.infoWork); });
}
function syncLibSelUI() {
  const n = libSelected.size;
  ($('#lib-result')._lastItems || []).forEach(w => { if (libSelected.has(w._key)) libSelectionData.set(w._key, w); });
  [...libSelectionData.keys()].forEach(k => { if (!libSelected.has(k)) libSelectionData.delete(k); });
  const selected = libSelectedRecords();
  const works = new Set(selected.map(w => String(w.artwork_id)));
  const images = libDataView === 'image' ? n : selected.reduce((sum, w) => sum + (w.pages || []).length, 0);
  $('#lib-total').textContent = `已选 ${works.size} 个作品 · ${images} 张图片`;
  ['lib-batch-del', 'lib-batch-edit', 'lib-batch-srcsearch', 'lib-selection-info'].forEach(id => { $('#' + id).disabled = n === 0; });
  const downloads = libSelectedDownloads();
  ['lib-redownload-btn', 'lib-batch-addcart', 'lib-batch-repair'].forEach(id => { $('#' + id).disabled = !downloads.length; });
  if (!downloads.length) closeLibRedownload();
  $('#lib-redownload-btn').title = downloads.length ? `重新下载所选的 ${downloads.length} 个 Pixiv 作品` : '选择可下载的 Pixiv 作品后可补齐缺图或修复原图';
  $('#lib-batch-merge').disabled = libDataView !== 'image' || n < 2;
  $('#lib-batch-split').disabled = libDataView !== 'image' || n === 0;
  const clearBtn = $('#lib-sel-clear');
  if (clearBtn) clearBtn.disabled = n === 0;
  const all = $$('#lib-result input[data-key]');
  const selAllBtn = $('#lib-sel-all');
  if (selAllBtn) {
    const checkedN = all.filter(cb => cb.checked).length;
    const fully = all.length > 0 && checkedN === all.length;
    const partly = checkedN > 0 && !fully;
    selAllBtn.classList.toggle('active', fully);
    selAllBtn.classList.toggle('is-partial', partly);
    selAllBtn.setAttribute('aria-pressed', fully ? 'true' : partly ? 'mixed' : 'false');
    const text = $('#lib-sel-all-text');
    if (text) text.textContent = fully ? '取消全选' : '全选';
    selAllBtn.title = fully ? '取消选择本页' : '全选本页';
  }
  // 未选中时整行操作栏收起, 顶部只留搜索/视图/展开 (2026-11-17)
  const selBox = document.querySelector('#tab-library .management-selection');
  if (selBox) selBox.hidden = n === 0;
}

let _libAnchor = null;   // Shift 范围选择的锚点 (上一次点击项的主键: 作品视图=作品ID, 图片视图=作品|页码)
window.libToggleSel = function (cb, ev = {}) {
  const key = String(cb.dataset.key);
  // Shift+点击: 把锚点到当前项之间的所有项一并选中 (网格/列表同顺序; 图片视图按「张」范围选)
  if (ev.shiftKey && _libAnchor && _libAnchor !== key) {
    const order = ($('#lib-result')._lastItems || []).map(w => w._key);
    const a = order.indexOf(_libAnchor), b = order.indexOf(key);
    const keys = (a >= 0 && b >= 0)
      ? order.slice(Math.min(a, b), Math.max(a, b) + 1)
      : [key];
    keys.forEach(k => libSelected.add(k));
    // 让范围内的 checkbox 显示为选中 (只影响可见项)
    $$('#lib-result input[data-key]').forEach(inp => {
      if (keys.indexOf(String(inp.dataset.key)) >= 0) inp.checked = true;
    });
  } else {
    if (cb.checked) libSelected.add(key); else libSelected.delete(key);
    _libAnchor = key;
  }
  syncLibSelUI();
}

// ============ 拖拽框选 (网格视图) ============
// 用法: 在图库网格上按住左键拖出矩形, 框住的卡片全部选中。
// - **普通拖拽 = 追加**: 每次框选都并到现有选择 (再次框选不会清掉之前选中的)
// - **Ctrl/⌘ + 拖拽 = 反向取消**: 把框中的图片从现有选择里移除 (已选中的被取消, 未选中的不变)
// - 想清空重来: 点「✕ 取消选择」
// - 拖动超过阈值(6px)才激活, 纯单击不会产生框选, 也不影响卡片点击行为
// - 拖拽过程中滚轮滚动页面 / 拖到上/下边缘会自动滚动: 框的**左上角固定在按下那一行的文档坐标**,
//   随内容滚动上移, 当前角跟随鼠标 → 从起点行一路框到当前行, 实现「从初始行一直选到末尾行」
const _BOX_T = 6; // 激活框选的拖动阈值 px
const _BOX_EDGE = 48; // 靠近滚动容器上/下边缘多少 px 触发自动滚动
function initBoxSelect(container, opts) {
  if (!container) return;
  // 默认保持图库口径; 壁纸页通过 opts 接入统一条目 ID 与两套选择集合
  const cfg = Object.assign({
    grid: '.works-grid',
    card: '.work-card',
    key: card => {
      const cb = card.querySelector('input[data-key]');
      return cb ? String(cb.dataset.key) : '';
    },
    add: k => libSelected.add(k),
    remove: k => libSelected.delete(k),
    sync: () => syncLibSelUI(),
    syncChecks: () => {
      container.querySelectorAll('input[data-key]').forEach(inp => {
        inp.checked = libSelected.has(String(inp.dataset.key));
      });
    },
    allow: null,
    exclude: 'input, button, a, select, textarea, .card-sel, .w-actions, .w-path, '
      + '.w-title, .w-meta, .w-pages, .w-file, .w-tags, .w-author, .w-link, .tag',
    flagHost: container,
    flagKey: 'boxDragged',
    flagTtl: 0,
  }, opts || {});
  let sel = null;           // 当前框选状态
  const clear = () => { sel = null; };

  container.addEventListener('mousedown', (e) => {
    // 仅在左键、网格视图下生效; 点交互元素(按钮/链接/输入)不触发
    if (e.button !== 0 || !container.querySelector(cfg.grid)) return;
    // 排除对交互控件的误触; 允许缩略图等指定元素起拖(拖拽超过阈值时不触发原点击)
    const allowFrom = cfg.allow && e.target.closest(cfg.allow);
    const t = e.target.closest(cfg.exclude);
    if (t && !allowFrom) return;

    // 实际滚动的容器: 页面布局里是 main (window 不滚), 兜底到 documentElement
    const scroller = container.closest('main') || document.scrollingElement || document.documentElement;

    sel = {
      docX0: e.clientX + scroller.scrollLeft,   // 起始角: 文档坐标 (滚动后仍固定在初始那一行)
      docY0: e.clientY + scroller.scrollTop,
      cx: e.clientX, cy: e.clientY,   // 最近一次鼠标视口坐标 (滚轮滚动时没有 mousemove, 用它重算)
      ctrl: e.ctrlKey || e.metaKey,   // Ctrl/⌘ = 取消框内已有选择
      box: document.createElement('div'),
      active: false,
      scroller,
      scrollRaf: 0,
    };
    // 容器在文档坐标系中的位置 (main 滚动时恒定, 用作框的绝对定位基准)
    const cr0 = container.getBoundingClientRect();
    sel.docRectLeft = cr0.left + scroller.scrollLeft;
    sel.docRectTop = cr0.top + scroller.scrollTop;
    sel.box.className = 'lib-boxsel';
    container.appendChild(sel.box);

    // 统一重算: 框矩形按「文档坐标」计算 —— 起始角固定在按下那一刻所在的内容行 (随滚动上移),
    // 当前角跟随鼠标; 滚轮下滑时框从起始行一路延伸到鼠标所在行, 从而「从起点行一直选到末尾行」。
    const update = () => {
      if (!sel) return;
      const sl = sel.scroller.scrollLeft, st = sel.scroller.scrollTop;
      const docCX = sel.cx + sl, docCY = sel.cy + st;   // 鼠标当前文档坐标
      const bx0 = Math.min(sel.docX0, docCX), by0 = Math.min(sel.docY0, docCY);
      const bx1 = Math.max(sel.docX0, docCX), by1 = Math.max(sel.docY0, docCY);
      sel.box.style.left = (bx0 - sel.docRectLeft) + 'px';
      sel.box.style.top = (by0 - sel.docRectTop) + 'px';
      sel.box.style.width = (bx1 - bx0) + 'px';
      sel.box.style.height = (by1 - by0) + 'px';
      // 命中判定: 卡片文档坐标 = 视口坐标 + 当前滚动量, 与框文档矩形比较
      container.querySelectorAll(cfg.card).forEach(card => {
        const cr = card.getBoundingClientRect();
        const crl = cr.left + sl, crt = cr.top + st;
        const overlap = !(crl > bx1 || crt > by1 || crl + cr.width < bx0 || crt + cr.height < by0);
        card.classList.toggle('box-hit', overlap);
      });
    };

    const onScroll = () => { if (sel && sel.active) update(); };
    const onMove = (ev) => {
      if (!sel) return;
      sel.cx = ev.clientX; sel.cy = ev.clientY;
      // 阈值判定用文档坐标移动量 (滚动不影响)
      const ddx = (ev.clientX + sel.scroller.scrollLeft) - sel.docX0;
      const ddy = (ev.clientY + sel.scroller.scrollTop) - sel.docY0;
      if (!sel.active && Math.abs(ddx) < _BOX_T && Math.abs(ddy) < _BOX_T) {
        // 还没超过阈值, 不显示选框
        return;
      }
      if (!sel.active) {
        sel.active = true;
        sel.box.style.display = 'block';
        container.classList.add('lib-boxsel-active');
        document.body.style.userSelect = 'none';  // 防拖动时选中文字/图片闪蓝
        sel.scroller.addEventListener('scroll', onScroll);
      }
      update();
      // 边缘自动滚动: 鼠标靠近滚动容器上/下边缘时持续滚动, 实现「一路拖到底」
      const sr = sel.scroller.getBoundingClientRect();
      const inY = ev.clientY >= sr.top - _BOX_EDGE && ev.clientY <= sr.bottom + _BOX_EDGE;
      if (inY && sel.active) {
        sel.dist = ev.clientY < sr.top + _BOX_EDGE
          ? ev.clientY - (sr.top + _BOX_EDGE)
          : ev.clientY > sr.bottom - _BOX_EDGE ? ev.clientY - (sr.bottom - _BOX_EDGE) : 0;
        if (!sel.scrollRaf) {
          const step = () => {
            if (!sel || !sel.active) { sel.scrollRaf = 0; return; }
            if (sel.dist !== 0) sel.scroller.scrollTop += sel.dist * 0.25;
            sel.scrollRaf = requestAnimationFrame(step);
          };
          sel.scrollRaf = requestAnimationFrame(step);
        }
      } else if (sel.scrollRaf) {
        cancelAnimationFrame(sel.scrollRaf); sel.scrollRaf = 0;
      }
    };
    const onUp = (ev) => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      document.body.style.userSelect = '';      // 恢复文本选择
      document.body.style.cursor = '';
      if (!sel) return;
      sel.scroller.removeEventListener('scroll', onScroll);
      if (sel.scrollRaf) { cancelAnimationFrame(sel.scrollRaf); sel.scrollRaf = 0; }
      container.classList.remove('lib-boxsel-active');
      const box = sel.box;
      try { container.removeChild(box); } catch (e) { /* 节点已被列表刷新替换 */ }
      if (!sel.active) { clear(); return; }   // 没拖成矩形, 当普通点击
      // 标记本次为真实拖拽, 让随后补发的 click 不再触发卡片切换选中/预览。
      // 只拦截同一交互序列的尾随 click: 下一次独立按下会先触发 mousedown,
      // 在 capture 阶段清除标记; TTL 仅作兜底。
      cfg.flagHost.dataset[cfg.flagKey] = '1';
      let guardTimer = 0;
      const onNextDown = () => clearGuard();
      const clearGuard = () => {
        try { delete cfg.flagHost.dataset[cfg.flagKey]; } catch (e) {}
        if (guardTimer) { clearTimeout(guardTimer); guardTimer = 0; }
        document.removeEventListener('mousedown', onNextDown, true);
      };
      document.addEventListener('mousedown', onNextDown, true);
      if (cfg.flagTtl) guardTimer = setTimeout(clearGuard, cfg.flagTtl);
      // 最终选区: 与 update 同一文档坐标算法 (鼠标文档坐标 = 视口坐标 + 当前滚动量)
      const sl = sel.scroller.scrollLeft, st = sel.scroller.scrollTop;
      const docCX = ev.clientX + sl, docCY = ev.clientY + st;
      const bx0 = Math.min(sel.docX0, docCX), by0 = Math.min(sel.docY0, docCY);
      const bx1 = Math.max(sel.docX0, docCX), by1 = Math.max(sel.docY0, docCY);
      let keys = [];
      container.querySelectorAll(cfg.card).forEach(card => {
        card.classList.remove('box-hit');
        const cr = card.getBoundingClientRect();
        const crl = cr.left + sl, crt = cr.top + st;
        const overlap = !(crl > bx1 || crt > by1 || crl + cr.width < bx0 || crt + cr.height < by0);
        if (overlap) {
          const k = cfg.key(card);
          if (k) keys.push(String(k));
        }
      });
      if (keys.length) {
        if (sel.ctrl) {
          // Ctrl/⌘ + 拖拽 = 反向取消: 把框中的项从现有选择里移除
          keys.forEach(k => cfg.remove(k));
        } else {
          // 普通拖拽 = 追加到现有选择 (再次框选不会清掉之前选中的)
          keys.forEach(k => cfg.add(k));
        }
        cfg.syncChecks();
      }
      clear();
      cfg.sync();
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });

  // 阻止图片被浏览器原生拖拽 (否则拖图会触发 HTML5 drag 而不是框选)
  container.addEventListener('dragstart', (e) => { e.preventDefault(); });
}

async function libDeleteOne(id) {
  if (!confirm(`把作品 ${id} 移入回收站？\n\n图片文件会一起移入，随时可在「🗑️ 回收站」里恢复。`)) return;
  try {
    const r = await api('/api/library/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [id] }) });
    libSelected.delete(String(id));
    toast(`已把 ${r.deleted} 个作品移入回收站（可恢复）` + (r.files_removed ? ` · 移动 ${r.files_removed} 个文件` : '') + ' 🗑️', 'ok');
    loadLibrary(); loadStats(); loadTrashBadge();
  } catch (e) { toast('移入回收站失败: ' + e.message, 'err'); }
}

// 「删到作品全空」时给出三种选择: 保留作品(0页) / 作品也一并进回收站 / 取消。
// 为什么不用 confirm: 三选一里 true/false 说不清"取消"和"保留"的区别。
function _askEmptyChoice(labels) {
  return new Promise((resolve) => {
    openLibModal('这个作品要被删空了', `
      <div class="hint">删掉这些图片后，作品 <b>${esc(labels)}</b> 会变成 <b>0 页</b>。</div>
      <div class="hint" style="margin-top:8px">作品本身怎么处理？</div>
      <div class="btn-row" style="margin-top:12px">
        <button class="btn accent" id="emp-keep">保留作品（显示 0 页）</button>
        <button class="btn danger" id="emp-trash">作品也一并移入回收站</button>
        <button class="btn ghost" id="emp-cancel">取消</button>
      </div>`);
    const k = $('#emp-keep'), t = $('#emp-trash'), c = $('#emp-cancel');
    if (k) k.onclick = () => { closeLibModal(); resolve('keep'); };
    if (t) t.onclick = () => { closeLibModal(); resolve('trash'); };
    if (c) c.onclick = () => { closeLibModal(); resolve(null); };
  });
}

// 「删空二选一」弹窗要显示的"是哪些作品"文案。
// ⚠ 2026-09-18 修的真 bug: 服务端 `would_empty_labels` 是**人读字符串**(如「《标题》· 作者 X」),
//   不是数组 —— 老代码对它 `.join('、')` 直接抛 TypeError, 被外层 catch 吞掉变成
//   「移入回收站失败: …join is not a function」toast, 用户看到的就是"点删除没反应、
//   点几次都一样"(浏览器实测复现)。所以这里两种形状都容错。
function _emptyChoiceLabels(r) {
  const s = r && r.would_empty_labels;
  if (typeof s === 'string' && s) return s;
  const a = r && r.would_empty;
  if (Array.isArray(a)) return a.join('、');
  return (a === null || a === undefined) ? '' : String(a);
}

// 图片视图: 把单张图片移入回收站 (作品|页码)。
// 后端若发现"这会把作品删空", 会先返回 need_choice 让使用者确认再执行。
async function _softDeletePages(items) {
  const post = (extra) => api('/api/library/delete-pages', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items, ...(extra || {}) }),
  });
  let r = await post(null);
  if (r && r.status === 'need_choice') {
    const choice = await _askEmptyChoice(_emptyChoiceLabels(r));
    if (choice === null) return null;
    r = await post({ cascade_choice: choice });
  }
  return r;
}

window.libDeletePage = async function (aid, pageNum) {
  const pn = Number(pageNum) || 0;
  if (!confirm(`把这张图片移入回收站？（作品 ${aid} · 第 ${pn + 1} 张）\n\n随时可在「🗑️ 回收站」里恢复。`)) return;
  try {
    const r = await _softDeletePages([{ artwork_id: String(aid), page_num: pn }]);
    if (!r) return;
    libSelected.delete(`${aid}|${pn}`);
    toast(`已把 ${r.pages_deleted} 张图片移入回收站（可恢复）`
          + (r.artworks_trashed ? ` · ${r.artworks_trashed} 个作品一并移入` : '') + ' 🗑️', 'ok');
    loadLibrary(); loadStats(); loadLibFacets(); loadTrashBadge();
  } catch (e) { toast('移入回收站失败: ' + e.message, 'err'); }
};

async function libBatchDelete() {
  if (!libSelected.size) return;
  const imageView = libDataView === 'image';
  const items = imageView ? [...libSelected].map(parsePageKey) : null;
  if (imageView) {
    if (!confirm(`把选中的 ${items.length} 张图片移入回收站？\n\n随时可在「🗑️ 回收站」里恢复。`)) return;
  } else {
    if (!confirm(`把选中的 ${libSelected.size} 个作品移入回收站？\n\n图片文件会一起移入，随时可在「🗑️ 回收站」里恢复。`)) return;
  }
  await runWithProgress({
    key: 'lib-batch-delete', host: '#op-progress-host',
    scanText: '正在移入回收站…',
    request: {
      run: async () => {
        if (imageView) {
          // 图片视图: 选中粒度 = 单张图片 (作品|页码), 只删被勾选的页
          const r = await _softDeletePages(items);
          if (!r) return { cancelled: true };
          libSelected.clear();
          _libAnchor = null;
          return { kind: 'image', r };
        }
        // 作品视图: 选中粒度 = 作品, 整个作品移入回收站
        const r = await api('/api/library/delete', { method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids: [...libSelected] }) });
        libSelected.clear();
        _libAnchor = null;
        return { kind: 'artwork', r };
      },
      timeout: 180000,
    },
    onDone: (out) => {
      if (!out || out.cancelled) return;
      const r = out.r || {};
      if (out.kind === 'image') {
        toast(`已把 ${r.pages_deleted} 张图片移入回收站（可恢复）`
              + (r.artworks_trashed ? ` · ${r.artworks_trashed} 个作品一并移入` : '') + ' 🗑️', 'ok');
      } else {
        toast(`已把 ${r.deleted} 个作品移入回收站（可恢复）`
              + (r.files_removed ? ` · 移动 ${r.files_removed} 个文件` : '') + ' 🗑️', 'ok');
      }
      loadLibrary(); loadStats(); loadLibFacets(); loadTrashBadge();
    },
    onError: (e) => toast('移入回收站失败: ' + e.message, 'err'),
  });
}

// ============ 🗑️ 回收站页 ============
// 双层保护的前端: 删除=移进来(可恢复), 彻底删除=卸载记录且文件只进 Windows 电脑回收站。
// 恢复遇冲突由后端判、只跳过不覆盖, 前端如实把"哪几项被跳过、为什么"摆给用户看。
let trashKind = 'artwork';
let _trashListCount = 0;
let _trashRestoreRunning = false;
let _trashRestoreLocking = false;
let _trashRestoreTimer = null;
let _trashRestoreStatsTick = 0;

window.trashSwitchKind = function (kind) {
  trashKind = ['page', 'wallpaper'].includes(kind) ? kind : 'artwork';
  $$('#tab-trash .trash-kind').forEach(b => b.classList.toggle('active', b.dataset.kind === trashKind));
  loadTrash();
};

function _trashReasonLabel(x) {
  return { user: '手动删除', cascade: '作品删空后一并移入', cleanup: '系统清理' }[x] || x || '';
}

async function loadTrashBadge() {
  try {
    const r = await api('/api/library/trash/count');
    const n = Number((r && r.artworks) || 0) + Number((r && r.pages) || 0)
      + Number((r && r.wallpapers) || 0) + Number((r && r.wall_library) || 0);
    const b = $('#trash-badge');
    if (!b) return;
    b.textContent = String(n);
    b.classList.toggle('hidden', !n);
  } catch (e) { /* 角标失败不影响主流程 */ }
}

async function loadTrash() {
  if (trashKind === 'wallpaper') return wallTrashLoad();
  // 切页/切回收站视图会各自发起请求: 迟到回包只允许写它发起时的那个视图,
  // 否则会把后来切到的壁纸回收站内容整个覆盖掉 (显示成空/别的列表)。
  const kindAtStart = trashKind;
  const cont = $('#trash-result');
  if (!cont) return;
  cont.innerHTML = '<div class="hint">加载中…</div>';
  let r;
  try { r = await api('/api/library/trash/list?kind=' + kindAtStart); }
  catch (e) {
    if (kindAtStart !== trashKind) return;
    cont.innerHTML = '<div class="hint">加载失败：' + esc(e.message) + '</div>';
    return;
  }
  if (kindAtStart !== trashKind) return;
  const items = (r && r.items) || [];
  _trashListCount = items.length;
  const tot = $('#trash-total');
  if (tot) tot.textContent = items.length
    ? `共 ${items.length} ${trashKind === 'artwork' ? '个作品' : '张图片'}` : '';
  // 空的时候把批量按钮禁掉: 点了只能得到"已彻底删除 0 项"这种没意义的提示 (浏览器实测后改)
  const raBtn = $('#trash-restore-all'), paBtn = $('#trash-purge-all');
  if (raBtn) raBtn.disabled = !items.length || _trashRestoreRunning;
  if (paBtn) paBtn.disabled = !items.length;
  if (!items.length) {
    cont.innerHTML = '<div class="hint">回收站是空的 ✓</div>';
    loadTrashBadge();
    loadTrashRestoreTask();
    return;
  }
  cont.innerHTML = (trashKind === 'artwork') ? _trashArtworkHtml(items) : _trashPageHtml(items);
  loadTrashBadge();
  loadTrashRestoreTask();
}

function _trashArtworkHtml(items) {
  const rows = items.map(x => {
    const id = esc(x.artwork_id);
    // 回收站分级可能未知或与重复哈希冲突 → 用 safeThumb, 只有明确普通才加载真实图。
    const thumb = x.thumb
      ? `<img src="${esc(safeThumb(x.thumb, { is_r18: x.is_r18 }))}" class="trash-thumb" loading="lazy" alt="">`
      : '<span class="hint">无图</span>';
    return `<tr>
      <td>${thumb}</td>
      <td class="cell-path"><b>${esc(x.title || '(无标题)')}</b>
        <div class="hint mono">${id}</div></td>
      <td>${Number(x.page_count) || 0}</td>
      <td class="hint">${esc(x.trashed_at || '')}</td>
      <td class="hint">${esc(_trashReasonLabel(x.trashed_reason))}</td>
      <td style="white-space:nowrap">
        <button class="btn ghost" onclick="trashRestoreArtwork('${id}')">↩ 恢复</button>
        <button class="btn danger" onclick="trashPurgeArtwork('${id}')">🗑️ 彻底删除</button>
      </td></tr>`;
  }).join('');
  return '<div class="table-wrap"><table class="table"><thead><tr>'
    + '<th>缩略图</th><th>作品</th><th>页数</th><th>移入时间</th><th>原因</th><th>操作</th>'
    + '</tr></thead><tbody>' + rows + '</tbody></table></div>';
}

function _trashPageHtml(items) {
  const rows = items.map(x => {
    const aid = esc(x.artwork_id);
    const pn = Number(x.page_num) || 0;
    const thumb = x.thumb
      ? `<img src="${esc(safeThumb(x.thumb, { is_r18: x.is_r18 }))}" class="trash-thumb" loading="lazy" alt="">`
      : '<span class="hint">无图</span>';
    return `<tr>
      <td>${thumb}</td>
      <td class="cell-path"><b>${esc(x.title || '(无标题)')}</b>
        <div class="hint mono">${aid} · 第 ${pn + 1} 张</div></td>
      <td class="hint">${esc(x.trashed_at || '')}</td>
      <td style="white-space:nowrap">
        <button class="btn ghost" onclick="trashRestorePage('${aid}', ${pn})">↩ 恢复</button>
        <button class="btn danger" onclick="trashPurgePage('${aid}', ${pn})">🗑️ 彻底删除</button>
      </td></tr>`;
  }).join('');
  return '<div class="table-wrap"><table class="table"><thead><tr>'
    + '<th>缩略图</th><th>图片</th><th>移入时间</th><th>操作</th>'
    + '</tr></thead><tbody>' + rows + '</tbody></table></div>';
}

async function _trashRestore(body) {
  try {
    const r = await api('/api/library/trash/restore', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const sk = (r && r.skipped) || [];
    if (sk.length) {
      // 冲突项必须让用户看清楚"为什么没恢复" —— 静默跳过等于让用户以为坏了
      const lines = sk.map(s => `· ${s.item.artwork_id}`
        + (s.item.page_num != null ? ` 第 ${Number(s.item.page_num) + 1} 张` : '')
        + `：${s.detail}`).join('\n');
      alert(`已恢复 ${r.restored} 项。\n\n有 ${sk.length} 项因冲突被跳过（仍留在回收站，绝不会覆盖图库现有内容）：\n\n`
            + lines + '\n\n可先在图库里处理冲突（改名 / 移走占位文件 / 删除占位作品）后再试。');
    } else {
      toast(`已恢复 ${r.restored} 项 ↩`, 'ok');
    }
    loadTrash(); loadLibrary(); loadStats(); loadLibFacets();
  } catch (e) { toast('恢复失败: ' + e.message, 'err'); }
}

window.trashRestoreArtwork = (id) => _trashRestore({ ids: [String(id)] });
window.trashRestorePage = (aid, pn) => _trashRestore(
  { items: [{ artwork_id: String(aid), page_num: Number(pn) }] });

async function _trashPurge(body) {
  await runWithProgress({
    key: 'trash-purge', host: '#op-progress-host',
    label: '彻底删除', unit: '项', scanText: '正在彻底删除…',
    request: {
      run: () => api('/api/library/trash/purge', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      timeout: 180000,
      validate: r => (!r || r.status === 'error')
        ? ((r && (r.error || r.message)) || '彻底删除失败') : '',
    },
    onDone: (r) => {
      const bad = (r && r.recycle_failed) || [];
      toast(`已彻底删除 ${r.deleted} 项 · 文件送电脑回收站 ${r.recycled} 个`
            + (bad.length ? `（${bad.length} 个没能送进回收站）` : ''), 'ok');
      loadTrash(); loadLibrary(); loadStats();
    },
    onError: (e) => toast('彻底删除失败: ' + e.message, 'err'),
  });
}

window.trashPurgeArtwork = async function (id) {
  if (!confirm(`彻底删除作品 ${id}？\n\n数据库记录会被卸载；图片文件会被送进 **Windows 电脑回收站**（仍可从那里还原），并记入操作日志。`)) return;
  await _trashPurge({ ids: [String(id)] });
};
window.trashPurgePage = async function (aid, pn) {
  if (!confirm(`彻底删除这张图片（作品 ${aid} · 第 ${Number(pn) + 1} 张）？\n\n记录会被卸载；文件送进 **Windows 电脑回收站**（仍可还原）。`)) return;
  await _trashPurge({ items: [{ artwork_id: String(aid), page_num: Number(pn) }] });
};

// ============ ♻️ 回收站全部恢复进度 ============
function _trashRestoreUnit(kind) { return kind === 'page' ? '张图片' : '个作品'; }

function _refreshTrashRestoreBtn() {
  const b = $('#trash-restore-all');
  if (b) b.disabled = !_trashListCount || _trashRestoreRunning || _trashRestoreLocking;
}

function ensureTrashRestoreControls() {
  const host = $('#trash-restore-progress');
  if (!host) return null;
  if (host.dataset.ready !== '1') {
    host.innerHTML = opProgressHtml('trash-restore-flow', {
        mode: 'flow', text: '正在锁定回收站候选…' }) +
      opProgressHtml('trash-restore-count', {
        mode: 'count', label: '全部恢复', text: '已处理 0／0 项', hidden: true });
    host.dataset.ready = '1';
    opRevealProgressIn(host);
  }
  return host;
}

function _trashRestoreItemLabel(item, kind) {
  const aid = esc(String((item && item.artwork_id) || ''));
  if (kind === 'page' || (item && item.page_num != null)) {
    return `作品 ${aid} 第 ${Number(item.page_num) + 1} 张`;
  }
  return `作品 ${aid}`;
}

function trashRestoreResultHtml(t) {
  const r = t.result || {};
  const kind = r.kind || t.kind || 'artwork';
  const unit = _trashRestoreUnit(kind);
  if (t.state === 'error') return `恢复失败：${esc(t.error || '未知错误')}`;
  const total = Number(r.total || 0);
  if (!total) return '回收站是空的';
  const skipped = Array.isArray(r.skipped) ? r.skipped : [];
  const moveFailed = Array.isArray(r.move_failed) ? r.move_failed : [];
  const registerFailed = Array.isArray(r.register_failed) ? r.register_failed : [];
  const _rb = s => {
    const errors = Array.isArray(s.rollback_errors) ? s.rollback_errors : [];
    return errors.length
      ? `（回退失败：${esc(errors.slice(0, 2).join('；'))}）` : '';
  };
  let head = `已恢复 ${Number(r.restored || 0)} ${unit}`;
  if (skipped.length || moveFailed.length || registerFailed.length) {
    head += `；跳过 ${skipped.length}，文件搬回失败 ${moveFailed.length}`;
    if (registerFailed.length) head += `，登记失败 ${registerFailed.length}`;
  }
  let html = `<div>${head}</div>`;
  if (skipped.length) {
    const lines = skipped.slice(0, 3).map(s =>
      `${_trashRestoreItemLabel(s.item, kind)}：${esc(s.detail || '冲突')}${_rb(s)}`);
    html += `<div class="hint">跳过：${lines.join('；')}`
      + (skipped.length > 3 ? `；等 ${skipped.length} 项` : '') + '</div>';
  }
  if (moveFailed.length) {
    const lines = moveFailed.slice(0, 3).map(s =>
      `${_trashRestoreItemLabel(s.item, kind)}：`
      + `${esc((s.errors || []).join('；'))}${_rb(s)}`);
    html += `<div class="hint err-text">文件搬回失败：${lines.join('；')}`
      + (moveFailed.length > 3 ? `；等 ${moveFailed.length} 项` : '') + '</div>';
  }
  if (registerFailed.length) {
    const lines = registerFailed.slice(0, 3).map(s =>
      `${_trashRestoreItemLabel(s.item, kind)}：${esc(s.error || '登记失败')}${_rb(s)}`);
    html += `<div class="hint err-text">登记失败：${lines.join('；')}`
      + (registerFailed.length > 3 ? `；等 ${registerFailed.length} 项` : '') + '</div>';
  }
  return html;
}

function paintTrashRestoreTask(t) {
  const area = $('#trash-restore-task');
  if (!area) return;
  if (!t || !t.state || t.state === 'idle') {
    area.classList.add('hidden');
    _trashRestoreRunning = false;
    _refreshTrashRestoreBtn();
    return;
  }
  ensureTrashRestoreControls();
  area.classList.remove('hidden');
  const running = t.state === 'running';
  _trashRestoreRunning = running;
  const total = Number(t.total || 0);
  const done = Math.min(Number(t.done || 0), total || Number(t.done || 0));
  const counting = running && total > 0;
  const kind = t.kind || (t.result && t.result.kind) || 'artwork';
  const stage = t.stage || (running ? '恢复中' : '');
  opProgressPaint('trash-restore-flow', {
    mode: 'flow', hidden: !running || counting, stage,
    text: (stage || '正在恢复') + '…',
  });
  opProgressPaint('trash-restore-count', {
    mode: 'count', hidden: !counting, done, total, label: '全部恢复', stage,
    text: `已处理 ${done}／${total} 张`,
  });
  const note = $('#trash-restore-note');
  if (note) {
    if (running) note.textContent = `${stage || '恢复中'}…`;
    else note.innerHTML = trashRestoreResultHtml(t);
  }
  _refreshTrashRestoreBtn();
}

function startTrashRestorePolling() {
  if (_trashRestoreTimer) return;
  const tick = async () => {
    let r = null;
    try { r = await api('/api/library/trash/restore/task'); } catch (e) { return; }
    const t = r && r.task;
    if (!t) return;
    paintTrashRestoreTask(t);
    if (t.state !== 'running') {
      clearInterval(_trashRestoreTimer);
      _trashRestoreTimer = null;
      loadTrash(); loadLibrary(); loadStats(); loadLibFacets();
    }
  };
  tick();
  _trashRestoreTimer = setInterval(tick, 500);
}

async function loadTrashRestoreTask() {
  let r = null;
  try { r = await api('/api/library/trash/restore/task'); } catch (e) { return; }
  const t = r && r.task;
  paintTrashRestoreTask(t || { state: 'idle' });
  if (t && t.state === 'running') startTrashRestorePolling();
  else if (_trashRestoreTimer) {
    clearInterval(_trashRestoreTimer);
    _trashRestoreTimer = null;
  }
}

async function startTrashRestoreAll(kind, batch) {
  if (_trashRestoreRunning) return;
  _trashRestoreRunning = true;
  _refreshTrashRestoreBtn();
  ensureTrashRestoreControls();
  const area = $('#trash-restore-task');
  if (area) area.classList.remove('hidden');
  let r = null;
  try {
    r = await api('/api/library/trash/restore/task', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind, ...(batch || {}) }),
    });
  } catch (e) {
    _trashRestoreRunning = false;
    _refreshTrashRestoreBtn();
    toast('恢复失败: ' + e.message, 'err');
    return;
  }
  if (r && r.task) paintTrashRestoreTask(r.task);
  if (r && r.task && r.task.state === 'running') {
    startTrashRestorePolling();
  } else if (r && r.status === 'ok') {
    _trashRestoreRunning = false;
    _refreshTrashRestoreBtn();
    if (r.task) paintTrashRestoreTask(r.task);
    loadTrash(); loadLibrary(); loadStats(); loadLibFacets();
  } else {
    _trashRestoreRunning = false;
    _refreshTrashRestoreBtn();
    if (r && r.error) toast('恢复失败: ' + r.error, 'err');
  }
}

window.trashRestoreAll = async function () {
  if (trashKind === 'wallpaper') return wallTrashAll('restore');
  if (_trashRestoreLocking) return;
  const kind = trashKind;   // 固定点击时的视图, 等待期间切页不改变已确认对象
  _trashRestoreLocking = true;
  _refreshTrashRestoreBtn();
  ensureTrashRestoreControls();
  const area = $('#trash-restore-task');
  if (area) area.classList.remove('hidden');
  opProgressPaint('trash-restore-flow', {
    mode: 'flow', hidden: false, stage: '锁定回收站候选',
    text: '正在锁定回收站候选…',
  });
  let r0 = null;
  try {
    r0 = await api('/api/library/trash/list?kind=' + kind);
  } catch (e) {
    _trashRestoreLocking = false;
    paintTrashRestoreTask({ state: 'idle' });
    toast('读取回收站失败: ' + e.message, 'err');
    return;
  }
  const items = (r0 && r0.items) || [];
  if (!items.length) {
    _trashRestoreLocking = false;
    paintTrashRestoreTask({ state: 'idle' });
    toast('回收站是空的', 'info');
    return;
  }
  opProgressPaint('trash-restore-flow', { mode: 'flow', hidden: true });
  const unit = kind === 'artwork' ? '个作品' : '张图片';
  if (!confirm(`恢复当前视图的全部 ${items.length} ${unit}？\n\n`
               + '与图库现有内容冲突的项会被跳过，绝不会覆盖。')) {
    _trashRestoreLocking = false;
    paintTrashRestoreTask({ state: 'idle' });
    return;   // 取消确认: 不创建恢复任务
  }
  const batch = kind === 'artwork'
    ? { ids: items.map(x => String(x.artwork_id)) }
    : { items: items.map(x => ({ artwork_id: String(x.artwork_id),
                                 page_num: Number(x.page_num) })) };
  _trashRestoreLocking = false;
  await startTrashRestoreAll(kind, batch);
};

// ============ 🗑️ 回收站清空/彻底删除 ============
window.trashPurgeAll = async function () {
  if (trashKind === 'wallpaper') return wallTrashAll('purge');
  if (!confirm('清空回收站？\n\n所有记录会被卸载；图片文件全部送进 **Windows 电脑回收站**（仍可还原），并记入操作日志。\n\n这是最深的一层删除，确定继续？')) return;
  if (!confirm('再次确认：真的要清空回收站吗？')) return;
  await _trashPurge({ all: true });
};

// 🔗 合并图片: 把选中的多张图片归为同一个作品的多页
async function openMergeImages() {
  if (libDataView !== 'image' || libSelected.size < 2) return;
  const keys = [...libSelected];
  const items = keys.map(parsePageKey);
  const loaded = libSelectionContext();
  const byAid = {};
  const byKey = {};
  loaded.forEach(w => {
    byAid[w.artwork_id] = byAid[w.artwork_id] || w;
    byKey[w._key] = w;
  });
  const artIds = [...new Set(items.map(it => it.artwork_id))];
  // 只有 pixiv 作品的「原网页页」(origin!== 'merged') 不能搬走 —— 会让原作品缺页,
  // 且合并后无法归属回原作品; **合并附加页**(用户自己并进来的)可以搬, 那正是「反悔合并」。
  // 其他来源/未知来源的作品不受限。后端有完全相同的页级闸门, 这里提前告知免得白操作。
  const blocked = keys.filter(k => {
    const w = byKey[k] || {};
    if (!/^\d+$/.test(String(w.artwork_id || ''))) return false;
    return (w.origin || 'web') !== 'merged';
  });
  if (blocked.length) {
    const names = blocked.slice(0, 3)
      .map(k => { const w = byKey[k] || {}; return `${w.artwork_id}_p${w.page_num}`; })
      .join('、');
    openLibModal('🔗 无法合并', `
      <div class="hint err-text" style="margin-bottom:10px">
        选中的图片里有 <b>${blocked.length} 张是 pixiv 作品的原网页页</b>（${esc(names)}${blocked.length > 3 ? '…' : ''}）。
      </div>
      <div class="hint">pixiv 作品的原网页不能合并到别处：
        <br>· 原作品会因此缺页（原本完整的页数被拆散）；
        <br>· 合并后那些图片也无法再自动归属回原 pixiv 作品。
        <br><br>可以搬的是<b>合并进来的附加页</b>（页码带 * 标记），那属于「反悔合并」。
        <br>其他来源 / 未知来源的图片不受限，可自由合并。</div>
      <div class="modal-actions"><button class="btn ghost" onclick="closeLibModal()">知道了</button></div>`);
    return;
  }
  const artOptions = artIds.map(aid => {
    const w = byAid[aid] || {};
    const label = w.title ? ` · ${String(w.title).slice(0, 26)}` : '';
    return `<option value="${esq(aid)}">作品 ${esc(aid)}${esc(label)}</option>`;
  }).join('');
  openLibModal(`🔗 合并 ${items.length} 张图片为同一作品`, `
    <div class="hint" style="margin-bottom:10px">将选中的 ${items.length} 张图片合并为一个作品的多页。并入已有作品时页码追加到末尾；新建作品时页码从 0 重排。<b>图片文件只搬进目标作品目录，文件名保持原样</b>（同名才加「 (2)」），不会改成内部编号。</div>
    <div class="be-row"><label><input type="radio" name="merge-target" value="existing" checked> 并入已有作品</label>
      <select class="be-ctl" id="merge-existing">${artOptions}</select></div>
    <div class="be-row"><label><input type="radio" name="merge-target" value="new"> 新建作品</label>
      <input type="text" class="be-ctl" id="merge-new-title" placeholder="新作品标题（可选）"></div>
    <div class="modal-actions">
      <button class="btn accent" onclick="saveMergeImages()">合并</button>
      <button class="btn ghost" onclick="closeLibModal()">取消</button>
    </div>`);
}

// ➕ 批量加入清单: 选中作品 → 批量入队并自动开始下载 (图片视图按张选中归并到所属作品去重)
window.libBatchAddCart = async function () {
  const keys = [...libSelected];
  if (!keys.length) return;
  const loaded = libSelectionContext();
  const byKey = {};
  loaded.forEach(w => { byKey[w._key] = w; });
  const artMap = new Map(); // 按作品去重，图片视图选择同作品多张图也只下载一次。
  let skipForeign = 0;
  keys.forEach(k => {
    const w = byKey[k] || {};
    const aid = w.artwork_id || (k.indexOf('|') >= 0 ? k.split('|')[0] : k);
    if (!aid || artMap.has(aid)) return;
    if (!/^\d+$/.test(String(aid)) || !canRedownload(w)) { skipForeign++; return; }
    artMap.set(aid, {
      artwork_id: aid,
      title: w.title || '',
      author_id: w.author_id || null,
      author_name: w.author_name || null,
      page_count: (w.page_count != null ? w.page_count : w.total_pages) || 1,
    });
  });
  const items = [...artMap.values()];
  if (!items.length) { toast('补完作品仅支持有效的 Pixiv 作品', 'info'); return; }
  await runWithProgress({
    key: 'lib-batch-addcart', host: '#op-progress-host',
    label: '补完作品', unit: '个', scanText: '正在加入下载清单…',
    request: {
      run: () => api('/api/cart/batch-add', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items }) }),
      timeout: 180000,
      validate: r => (!r || r.status === 'error')
        ? ((r && (r.error || r.message)) || '补完作品失败') : '',
    },
    onDone: async (r) => {
      const parts = [];
      if (r.added) parts.push(`新加入 ${r.added} 个`);
      if (r.already_downloaded) parts.push(`已下载 ${r.already_downloaded} 个（跳过）`);
      if (r.in_queue) parts.push(`已在下载列表 ${r.in_queue} 个（跳过）`);
      if (r.invalid) parts.push(`无效 ${r.invalid} 个`);
      if (skipForeign) parts.push(`非 pixiv 来源 ${skipForeign} 个未加入`);
      if (r.added > 0) {
        toast('已加入清单，自动开始下载 ⬇（' + parts.join('，') + '）', 'ok');
        await autoStartDownload();
      } else {
        // 全部已在库/在队列: 用 info 色, 与「成功新增并开始下载」的绿色区分
        toast('✓ 没有新任务：' + parts.join('，'), 'info');
      }
      libSelected.clear(); _libAnchor = null; syncLibSelUI();
      setLastAction('library', [], '刚加入的下载任务');
    },
    onError: (e) => toast('补完作品失败: ' + e.message, 'err'),
  });
};

// ♻ 重下修复: 用官方源【覆盖】重下选定作品 (旧文件自动备份为 .bak)。
//   与「加入下载」的差别只在意图显式声明 —— 这个动作永远覆盖, 所以批量也没有"该覆盖还是跳过"的歧义。
//   批量按钮 / 体检报告的缺失·损坏分组 / 单作品入口都走这一个函数。
async function repairWorks(ids, label) {
  const pixivIds = [...new Set((ids || []).map(x => String(x).trim()).filter(a => /^\d+$/.test(a)))];
  if (!pixivIds.length) {
    toast('没有可重下的 pixiv 作品（其他来源/合并产物没有官方源）', 'err'); return false;
  }
  if (!confirm(`♻ 重下修复 ${pixivIds.length} 个作品？\n\n`
    + `· 会用 pixiv 官方源【覆盖】本地文件（内容以官方当前版本为准）\n`
    + `· 被覆盖的旧文件自动备份为 .bak，可在「💾 备份」里对比后一键恢复\n`
    + `· 只跑这几个作品，不影响下载队列里的其他任务`
    + (label ? `\n\n范围：${label}` : ''))) return false;
  const ctl = await runWithProgress({
    key: 'repair-works', host: '#op-progress-host',
    label: '重下修复', unit: '个', scanText: '正在备份旧文件并加入下载队列…',
    request: {
      run: () => api('/api/cart/repair', { method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: pixivIds }) }),
      timeout: 180000,
      validate: r => apiErr(r),
    },
    onDone: (r) => {
      const skipped = Array.isArray(r.skipped) ? r.skipped : [];
      // 备份/登记失败会被后端整件跳过 (code === 'backup_failed')：既没重下也没备份,
      // 不能并进普通「跳过」含糊带过, 也不能在没有 added 时谎称成功。
      const backupFailed = skipped.filter(s => s && s.code === 'backup_failed');
      const otherSkipped = skipped.filter(s => !s || s.code !== 'backup_failed');
      const parts = [];
      if (r.added) {
        parts.push(`已开始覆盖重下 ${r.added} 个` +
          (r.backed_up ? `（旧文件已备份 ${r.backed_up} 张）` : ''));
      }
      if (r.in_queue) parts.push(`已在下载列表 ${r.in_queue} 个（跳过）`);
      if (otherSkipped.length) parts.push(`其他跳过 ${otherSkipped.length} 个`);
      if (backupFailed.length) {
        const first = backupFailed[0] || {};
        const firstId = first.artwork_id == null ? '' : String(first.artwork_id);
        // reason 是异常文本, 只作纯文本拼接 (toast), 不插入 HTML
        const firstReason = String(first.reason || '').slice(0, 120);
        parts.push(`⚠ ${backupFailed.length} 件因无法安全备份未重下（`
          + (firstId ? `首件 #${firstId}` : '首件未知')
          + (firstReason ? `, 原因: ${firstReason}` : '') + '）');
        console.warn('[重下修复] 备份失败未重下', backupFailed);
      }
      if (otherSkipped.length) console.warn('[重下修复] 其他跳过明细', otherSkipped);
      const tail = r.added ? '，进度见「下载任务」页' : '';
      if (backupFailed.length) {
        toast((r.added ? '♻ ' : '⚠ ') + parts.join('，') + tail, r.added ? 'info' : 'err');
      } else {
        toast((r.added ? '♻ ' : '✓ ') + (parts.join('，') || '没有可重下的作品') + tail,
          r.added ? 'ok' : 'info');
      }
      refreshCart();
      if (r.added) setLastAction('library', [], '刚重下修复的作品');
    },
    onError: (e) => toast('重下修复失败: ' + e.message, 'err'),
  });
  return !!(ctl && ctl.result && ctl.result.added);
}
window.repairWorks = repairWorks;

// 单作品入口 (编辑弹窗里那行)
window.repairOneWork = function (aid) {
  if (!/^\d+$/.test(String(aid))) { toast('非 pixiv 作品，没有官方源可重下', 'err'); return; }
  repairWorks([aid], `作品 ${aid}`);
};

// 体检报告里「⚠ 文件丢失」「💥 损坏图片」两组的批量入口
window.chkRepairGroup = function (type) {
  const ids = (window._chkItems || [])
    .filter(x => x.type === type && x.artwork_id).map(x => String(x.artwork_id));
  repairWorks(ids, type === 'corrupt' ? '体检报告 · 损坏图片' : '体检报告 · 文件丢失');
};

// 从图库选中项触发 (批量操作行的「♻ 重下修复」)
window.libBatchRepair = async function () {
  const works = libSelectedDownloads();
  if (!works.length) return;
  const ok = await repairWorks(works.map(w => String(w.artwork_id)), `图库选中 ${works.length} 个 Pixiv 作品`);
  if (ok) { libSelected.clear(); _libAnchor = null; syncLibSelUI(); }
};

// 🔎 批量搜索来源: 已记录 URL 的直接归类(瞬间), 其余逐个 SauceNAO 反搜(慢, 后台串行)。
// 反搜命中只作参考, 不自动改库 —— 由用户在「搜索来源/批量编辑」里确认。
window.batchSourceSearch = async function () {
  const loaded = libSelectionContext();
  const byKey = {};
  loaded.forEach(w => { byKey[w._key] = w; });
  const aids = [...new Set([...libSelected].map(k => {
    const w = byKey[k] || {};
    return w.artwork_id || (k.indexOf('|') >= 0 ? k.split('|')[0] : k);
  }))].filter(Boolean);
  if (!aids.length) return;
  if (!confirm(`将对选中的 ${aids.length} 个作品搜索来源：\n\n`
    + `· 已记录来源 URL 的 → 直接归类（瞬间完成）\n`
    + `· 其余的 → SauceNAO 反搜，每张约 5~15 秒，可能较久\n\n`
    + `反搜结果只作参考，不会自动改动作品。继续？`)) return;

  switchTab('reverse');
  $('#rev-gallery-result').innerHTML = '';
  await runWithProgress({
    key: 'batch-source', mode: 'task', host: '#op-progress-host',
    note: '#rev-gallery-result', label: '搜索来源', unit: '个',
    scanText: '正在搜索来源…',
    task: {
      fixedId: 'batch-source',
      start: async () => {
        const r = await api('/api/library/batch-source-search', { method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ artwork_ids: aids }) });
        if (!r || String(r.status) !== 'ok') {
          throw new Error((r && (r.error || r.message)) || '搜索来源启动失败');
        }
        return r;
      },
      read: () => api('/api/reverse/status'),
      idOf: () => 'batch-source',
      snapshotOf: () => ({ status: 'ok',
        src_search: { running: true, batch: { done: 0, total: aids.length } } }),
      intervalMs: 1500,
      map: {
        // 启动后的第一两次查询可能还没看到 src_search → 先按运行中处理, 不误判完成
        running: s => !!(s && (!s.src_search || s.src_search.running)),
        error: s => (s.src_search && s.src_search.phase === 'error')
          ? (s.src_search.error || '搜索来源失败') : '',
        result: s => (s.src_search && s.src_search.batch) || null,
        stage: () => '搜索来源',
        done: s => (s.src_search && s.src_search.batch && s.src_search.batch.done) || 0,
        total: s => (s.src_search && s.src_search.batch && s.src_search.batch.total) || 0,
        current: s => (s.src_search && s.src_search.current) || '',
      },
      onState: (s) => {
        renderReverseTasks(s);
        const b = (s.src_search && s.src_search.batch) || {};
        $('#rev-gallery-result').innerHTML =
          `<div class="hint">🔄 搜索来源 ${b.done || 0}/${b.total || 0}`
          + (s.src_search && s.src_search.current
            ? ` · 当前 ${esc(s.src_search.current)}` : '') + '…</div>';
      },
    },
    onDone: (b) => {
      if (b) renderBatchSourceResult(b);
      else $('#rev-gallery-result').innerHTML = '<div class="hint">搜索来源已完成</div>';
    },
    onError: (e) => {
      $('#rev-gallery-result').innerHTML =
        `<div class="hint err-text">搜索来源失败: ${esc(e.message)}</div>`;
    },
  });
};

let _batchSourceItems = [];   // 最近一次「批量搜索来源」的结果, 供逐条/一键应用

// 把某条批量搜索结果写入作品 (来源/来源URL/来源作者/作者) —— 一键完成, 不用手抄
window.applyBatchSource = async function (i) {
  const it = _batchSourceItems[i];
  if (!it || it.applied) return;
  const body = { artwork_id: it.artwork_id };
  if (it.url) body.source_url = it.url;
  if (it.site) body.source = it.site;
  const sa = it.handle || it.author_name || '';
  if (sa) body.source_author = sa;
  if (it.author_name) body.author_name = it.author_name;
  if (it.author_id) body.author_id = it.author_id;
  if (Object.keys(body).length <= 1) { toast('该条目没有可写入的信息', 'info'); return; }
  try {
    const r = await api('/api/library/source-set', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    // api() 对「带 JSON 的错误响应」不抛异常 → 必须显式判 status,
    // 否则写入失败也会被标成「已写入」(显示成功但库里没变)
    if (!r || r.status !== 'ok') throw new Error((r && r.error) || '写入失败');
    it.applied = true;
    renderBatchSourceResult({ items: _batchSourceItems });
    toast(`已写入 ${it.artwork_id} 的来源 ✓`, 'ok');
  } catch (e) { toast(`写入 ${it.artwork_id} 失败: ` + e.message, 'err'); }
};

window.applyAllBatchSource = async function () {
  const todo = [];
  _batchSourceItems.forEach((x, i) => {
    if (!x.applied && (x.status === 'hit' || x.site || x.url)) todo.push(i);
  });
  if (!todo.length) { toast('没有可应用的条目', 'info'); return; }
  if (!confirm(`将把 ${todo.length} 条来源信息写入对应作品（不会覆盖已有的 pixiv 作者），继续？`)) return;
  await runWithProgress({
    key: 'batch-source-apply', host: '#op-progress-host',
    label: '应用来源', unit: '条', scanText: '正在写入来源…',
    request: {
      run: async ({ report }) => {
        for (let n = 0; n < todo.length; n += 1) {
          const it = _batchSourceItems[todo[n]] || {};
          report({ stage: '正在写入来源', done: n, total: todo.length,
                   current: it.artwork_id || '' });
          await window.applyBatchSource(todo[n]);
          report({ done: n + 1, total: todo.length });
        }
        return { n: todo.length };
      },
      timeout: 300000,
    },
    onDone: (res) => toast(`来源应用完成：处理 ${res.n} 条`, 'ok'),
    onError: (e) => toast('应用来源失败: ' + e.message, 'err'),
  });
};

function renderBatchSourceResult(b) {
  const items = b.items || [];
  _batchSourceItems = items;
  const stTxt = { classified: '✅ 已归类', hit: '🎯 命中', miss: '— 未命中',
                  error: '✖ 失败', queued: '… 未处理', pending: '… 未处理' };
  const rows = items.map((it, i) => {
    const link = it.url ? `<a href="${esc(it.url)}" target="_blank" rel="noopener">打开</a>` : '';
    const extra = it.error ? `<span class="err-text">${esc(it.error)}</span>`
      : esc([it.label, it.site, it.author_name, it.handle].filter(Boolean).join(' · '));
    let act = '';
    if (it.applied) act = '<span style="color:var(--success)">✓ 已写入</span>';
    else if (it.status === 'hit' || it.site || it.url)
      act = `<button class="btn accent" style="padding:2px 8px;font-size:12px"`
        + ` onclick="applyBatchSource(${i})">✅ 应用</button>`;
    return `<tr><td style="padding:4px 8px">${esc(it.artwork_id)}</td>`
      + `<td style="padding:4px 8px">${stTxt[it.status] || esc(it.status)}</td>`
      + `<td style="padding:4px 8px">${extra}</td>`
      + `<td style="padding:4px 8px">${link}</td>`
      + `<td style="padding:4px 8px">${act}</td></tr>`;
  }).join('');
  const hitN = items.filter(x => x.status === 'hit').length;
  const doneN = items.filter(x => x.applied).length;
  const restN = items.filter(x => !x.applied && (x.status === 'hit' || x.site || x.url)).length;
  $('#rev-gallery-result').innerHTML =
    `<div class="hint">完成：共 ${items.length} 个 · 自动归类 ${b.auto_classified || 0} 个`
    + ` · 反搜命中 ${hitN} 个`
    + (doneN ? ` · 已写入 ${doneN} 条` : '')
    + `</div>`
    + (restN ? `<div style="margin:8px 0"><button class="btn accent"`
        + ` onclick="applyAllBatchSource()">✅ 一键应用全部（${restN} 条）</button></div>` : '')
    + `<table style="width:100%;font-size:12px;border-collapse:collapse;margin-top:6px">`
    + `<thead><tr><th style="text-align:left;padding:4px 8px">作品</th>`
    + `<th style="text-align:left;padding:4px 8px">结果</th>`
    + `<th style="text-align:left;padding:4px 8px">详情</th>`
    + `<th style="text-align:left;padding:4px 8px">链接</th>`
    + `<th style="text-align:left;padding:4px 8px">操作</th></tr></thead>`
    + `<tbody>${rows}</tbody></table>`
    + `<div class="hint" style="margin-top:8px">「应用」= 写入来源站点/来源URL/来源作者`
    + `（若反搜给出作者，一并建作者并关联，但不会覆盖已有 pixiv 作者）。</div>`;
}

// 🔎 搜索来源: 先解析已记录 URL 归类(快) → 无/解析不出才 SauceNAO 反搜 → 未命中填 URL
async function sourceSearch(aid) {
  let det;
  try {
    det = await api('/api/library/source-detect?artwork_id=' + encodeURIComponent(aid));
  } catch (e) { toast('检测来源失败: ' + e.message, 'err'); return; }
  const d = det.detected;
  if (det.has_url && d) {           // 有 URL 且能归类 → 确认
    // 本地占位作品 (merged_/ext_) 命中 pixiv 作品 ID → 主推「认领转正」(ID/标题/作者/页数一次性合并回来)
    const canClaim = d.site === 'pixiv' && d.artwork_id
      && !/^\d+$/.test(String(aid)) && String(aid) !== String(d.artwork_id);
    openLibModal(`🔎 搜索来源 · ${esc(aid)}`,
      `<div class="hint">已记录来源 URL，识别为 <b>${esc(d.label)}</b>${d.note ? '（' + esc(d.note) + '）' : ''}：</div>
       <div class="modal-field"><input type="text" value="${esc(det.url)}" readonly>
         <a class="btn ghost" href="${esc(det.url)}" target="_blank" rel="noopener"
            style="margin-top:6px;display:inline-block">🔗 打开这个链接（新标签页）</a></div>
       ${d.artwork_id ? `<div class="hint">识别到 Pixiv 作品 ID：<b>${esc(d.artwork_id)}</b></div>` : ''}
       ${canClaim ? `<div class="hint" style="margin-top:6px">这个本地作品还是占位 ID <b>${esc(aid)}</b>。认领转正会：拉取网页标题/作者/页数，按文件名页码合并为 <b>#${esc(d.artwork_id)}</b> 本体，文件规范化重命名，占位记录删除。</div>` : ''}
       <div class="modal-actions">
         ${canClaim
           ? `<button class="btn accent" onclick="claimPixiv('${esc(aid)}','${esc(d.artwork_id)}')">✅ 认领为 pixiv 作品 #${esc(d.artwork_id)}</button>`
           : `<button class="btn accent" onclick="applySource('${esc(aid)}','${esc(d.site)}','${esc(det.url)}')">✅ 确认归类来源</button>`}
         ${canClaim ? `<button class="btn ghost" onclick="applySource('${esc(aid)}','${esc(d.site)}','${esc(det.url)}')">仅记录来源</button>` : ''}
         <button class="btn ghost" onclick="editSourceUrl('${esc(aid)}','${esc(det.url)}')">✏️ 修改 URL</button>
         <button class="btn ghost" onclick="closeLibModal()">关闭</button>
       </div>`);
    return;
  }
  if (det.has_url) {                // 有 URL 但站点未知 → 可改或反搜
    openLibModal(`🔎 搜索来源 · ${esc(aid)}`,
      `<div class="hint">已记录 URL 但未能识别站点：</div>
       <div class="modal-field"><input type="text" value="${esc(det.url)}" readonly>
         <a class="btn ghost" href="${esc(det.url)}" target="_blank" rel="noopener"
            style="margin-top:6px;display:inline-block">🔗 打开这个链接（新标签页）</a></div>
       <div class="modal-actions">
         <button class="btn ghost" onclick="editSourceUrl('${esc(aid)}','${esc(det.url)}')">✏️ 修改 URL</button>
         <button class="btn accent" onclick="runSourceSearch('${esc(aid)}')">🔎 进反搜</button>
         <button class="btn ghost" onclick="closeLibModal()">关闭</button>
       </div>`);
    return;
  }
  runSourceSearch(aid);             // 无 URL → 直接反搜
}

async function runSourceSearch(aid, forceSauce) {
  // 图库「进反搜」: 进度并入反搜页任务表逐行显示, 完成后在页内渲染结果 (不再弹窗)
  // forceSauce=true: 忽略文件名捷径, 强制上传 SauceNAO 以图搜图核对
  switchTab('reverse');
  $('#rev-gallery-result').innerHTML = '';
  galleryAid = String(aid);
  const mineSs = s => String(((s || {}).src_search || {}).artwork_id || '') === String(aid);
  await runWithProgress({
    key: 'source-search-single', mode: 'task', host: '#op-progress-host',
    note: '#rev-gallery-result', label: '搜索来源', unit: '张',
    scanText: '正在搜索来源…', noteCurrent: true,
    task: {
      fixedId: 'source-search-single',
      start: async () => {
        const r = await api('/api/library/source-search', { method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ artwork_id: aid,
                                 saucenao: forceSauce ? 'force' : '' }) });
        if (!r || !['started', 'ok'].includes(String(r.status))) {
          throw new Error((r && (r.error || r.message)) || '反搜启动失败');
        }
        return r;
      },
      read: () => api('/api/reverse/status'),
      idOf: () => 'source-search-single',
      // 启动回执只表示已受理: 不伪造 total/done, 首查由共用层立即发出;
      // 首查 running 后 180ms 再补查一次 (后台常在几十毫秒内完成), 之后回到 1s。
      snapshotOf: () => ({ status: 'started',
        src_search: { running: true, artwork_id: String(aid), phase: 'running',
                      current: '' } }),
      intervalMs: 1000,
      fastFollowUpMs: 180,
      map: {
        running: s => mineSs(s) && !!s.src_search.running,
        error: s => (mineSs(s) && s.src_search.phase === 'error')
          ? (s.src_search.error || '反搜失败') : '',
        result: s => mineSs(s) ? s.src_search.result : null,
        stage: () => '正在搜索来源…',
        // 拿到真实页数前用流动; 单页长等待也用流动, 多页且有逐页结果才计数
        done: s => {
          if (!mineSs(s)) return 0;
          const ss = s.src_search;
          return Number(ss.total || 0) > 1 ? (ss.done || 0) : 0;
        },
        total: s => {
          if (!mineSs(s)) return 0;
          const n = Number(s.src_search.total || 0);
          return n > 1 ? n : 0;
        },
        current: s => mineSs(s) ? (s.src_search.current || '') : '',
      },
      onState: (s) => { renderReverseTasks(s); },
    },
    onDone: async (hits) => {
      galleryAid = null;
      await loadReverseStatus();
      renderGallerySearchResult(aid, hits || []);
    },
    onError: (e) => {
      galleryAid = null;
      $('#rev-gallery-result').innerHTML =
        `<div class="hint err-text">反搜失败: ${esc(e.message)}</div>` + urlFormHtml(aid, '');
    },
  });
}

function renderGallerySearchResult(aid, hits) {
  const rows = hits.length ? hits.map(h => {
    if (h.error) return `<tr><td class="hint">${esc(h.file || '')}</td><td class="err">${esc(h.error)}</td></tr>`;
    if (h.site === 'pixiv' && h.artwork_id) {
      // 身份来源标清楚: 文件名自带ID (待人工确认) / SauceNAO 以图搜图
      const idTag = h.author_src === 'filename'
        ? ' <span class="tag idx" title="作品 ID 提取自文件名（优先级高于 SauceNAO 识图），尚未人工核对">🟡 文件名自带ID·待确认</span>'
        : ' <span class="tag ok" title="SauceNAO 以图搜图命中">✓ 以图搜图命中</span>';
      return `<tr><td class="hint">${esc(h.file)}</td><td>✅ 命中 Pixiv <b>#${esc(h.artwork_id)}</b>${h.page !== undefined ? ' · p' + esc(h.page) : ''}${h.author_name ? ' · ' + esc(h.author_name) : ''}${idTag}</td></tr>`;
    }
    if (h.site && h.url) {
      const nm = h.author_name || h.handle || '';
      // 作者名的来源要说清楚: 网页当前值(权威) / URL 账号 / 第三方索引快照(可能过时)
      const srcTag = h.author_src === 'saucenao_index'
        ? ' <span class="tag idx" title="这是 SauceNAO 结果卡上的名字 —— 它自己的索引快照。作者改过名，这里就一直是旧名；请以源网页为准。">⚠ 索引名·可能过时</span>'
        : (h.author_src === 'page'
          ? ' <span class="tag ok" title="作者名读取自源网页当前内容（与 pixiv 同思路）">✓ 网页当前</span>' : '');
      // 链接必须能点 (反搜给的链接只能复制粘贴) —— 站点名与 URL 都是链接
      const u = esc(h.url);
      return `<tr><td class="hint">${esc(h.file)}</td><td>🔍 命中 <a href="${u}" target="_blank" rel="noopener"><b>${esc(SITE_BADGE[h.site] || h.site)}</b></a>${nm ? ' · ' + esc(nm) : ''}${srcTag}<div class="hint"><a href="${u}" target="_blank" rel="noopener">${u}</a></div></td></tr>`;
    }
    return `<tr><td class="hint">${esc(h.file)}</td><td class="hint">未命中 / 无有效来源</td></tr>`;
  }).join('') : '<tr><td colspan="2" class="hint">无结果</td></tr>';
  // 首选 pixiv 命中, 其次任意站点
  const firstPixiv = hits.find(h => h && h.site === 'pixiv' && h.artwork_id);
  const firstOther = hits.find(h => h && h.site && h.site !== 'pixiv' && h.url);
  // 本地占位作品 (merged_/ext_) → 可以直接「认领转正」为命中的 pixiv 作品本体
  const canClaim = !!(firstPixiv && !/^\d+$/.test(String(aid))
    && String(aid) !== String(firstPixiv.artwork_id));
  const onlyFilename = !!(firstPixiv && hits.every(h => !h || h.error
    || (h.site === 'pixiv' && h.artwork_id === firstPixiv.artwork_id && h.author_src === 'filename')));
  // 第三方索引名绝不预填进库: SauceNAO 卡片名可能是旧名 (例如 ying yi / qing ying)。
  // 只有「读自源网页」或「URL 里的账号」才自动带作者; 索引名仅提示, 由用户核对后自己填。
  const otherIdx = !!(firstOther && firstOther.author_src === 'saucenao_index');
  const otherName = firstOther ? (otherIdx ? '' : (firstOther.author_name || firstOther.handle || '')) : '';
  const hitNote = firstPixiv
    ? (canClaim
        ? `<div class="hint" style="margin:6px 0">这个本地作品还是占位 ID <b>${esc(aid)}</b>。认领转正会：拉取网页标题/作者/总页数，按文件名页码合并为 <b>#${esc(firstPixiv.artwork_id)}</b> 本体，文件规范重命名，占位记录删除；身份对不上会拒绝，不覆盖已有图。</div>
           <div class="modal-actions">
             <button class="btn accent" onclick="claimPixiv('${esc(aid)}','${esc(firstPixiv.artwork_id)}')">✅ 认领为 pixiv 作品 #${esc(firstPixiv.artwork_id)}（转正合并）</button>
             <button class="btn ghost" onclick="applySourceAny('${esc(aid)}','pixiv','https://www.pixiv.net/artworks/${esc(firstPixiv.artwork_id)}','','${esc(firstPixiv.author_name || '')}','${esc(firstPixiv.author_id || '')}')">仅记录来源</button>
           </div>
           ${onlyFilename ? `<div class="modal-actions"><button class="btn ghost" onclick="runSourceSearch('${esc(aid)}', true)">🔎 仍要用 SauceNAO 以图搜图核对</button></div>` : ''}`
        : `<div class="hint">确认后写入：来源 = pixiv，作品页 = <a href="https://www.pixiv.net/artworks/${esc(firstPixiv.artwork_id)}" target="_blank" rel="noopener"><b>https://www.pixiv.net/artworks/${esc(firstPixiv.artwork_id)}</b></a>${firstPixiv.author_name ? '，作者 = <b>' + esc(firstPixiv.author_name) + '</b>' : ''}</div>
           <div class="modal-actions"><button class="btn accent" onclick="applySourceAny('${esc(aid)}','pixiv','https://www.pixiv.net/artworks/${esc(firstPixiv.artwork_id)}','','${esc(firstPixiv.author_name || '')}','${esc(firstPixiv.author_id || '')}')">✅ 确认为 pixiv 作品</button></div>`)
    : firstOther
      ? `<div class="hint">确认后写入：来源 = <b>${esc(SITE_BADGE[firstOther.site] || firstOther.site)}</b>，链接 = <a href="${esc(firstOther.url)}" target="_blank" rel="noopener"><b>${esc(firstOther.url)}</b></a>${firstOther.handle ? '，作者 = <b>@' + esc(firstOther.handle) + '</b>' : ''}</div>
         ${otherIdx ? `<div class="hint warn-text">⚠ 只从第三方索引拿到旧名 <b>${esc(firstOther.author_name || '')}</b>，<b>不会自动写入作者</b>。请先打开上面的源网页核对当前作者名，确认来源后再用「✏️ 编辑作品」填作者。</div>` : ''}
         <div class="modal-actions"><button class="btn accent" onclick="applySourceAny('${esc(aid)}','${esc(firstOther.site)}','${esc(firstOther.url)}','${esc(firstOther.handle || '')}','${esc(otherName)}','${esc(firstOther.author_id || '')}')">✅ 确认为 ${esc(SITE_BADGE[firstOther.site] || firstOther.site)} 来源</button></div>`
      : `<div class="hint">反搜没有有效命中（pixiv/推特/ArtStation/DeviantArt 等均无）。可手动填写来源 URL（保存后自动识别站点）：</div>`;
  $('#rev-gallery-result').innerHTML =
    `<div class="rev-section-title">📋 图库作品 <b>#${esc(aid)}</b> · 反搜结果</div>
     <div class="tidy-table-wrap"><table class="table"><thead><tr><th>文件</th><th>结果</th></tr></thead><tbody>${rows}</tbody></table></div>
     ${hitNote}${urlFormHtml(aid, '')}`;
}

// ✅ 认领转正: 占位作品 (merged_/ext_) → 真正的 pixiv 作品 (拉网页元数据 + 按文件名页码合并)
async function claimPixiv(aid, pid) {
  let r;
  try {
    r = await api('/api/library/claim-pixiv', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ artwork_id: aid, pixiv_id: pid }) });
  } catch (e) { toast('认领失败: ' + e.message, 'err'); return; }
  if (!r || r.status !== 'ok') {
    toast('认领失败: ' + ((r && (r.message || r.error)) || '未知错误'), 'err');
    return;
  }
  toast(`✅ 已转正为 #${pid}《${r.title || ''}》· ${r.pages.length} 页` +
    (r.files_moved ? ` · 重命名 ${r.files_moved} 个文件` : ''), 'ok');
  closeLibModal();
  galleryAid = null;
  loadLibrary();
}

// 🪄 认领散落页 (并入「🧹 整理文件夹」预览): 离线扫描结果 → 弹窗内分区 HTML。
// 勾选后批量转正, 防再次出现「被拆/错并后合不回来」(去掉独立按钮)。
let claimScanData = null;
function claimSectionHtml(r) {
  claimScanData = r || { ready: [], mixed: [], no_id: 0 };
  const ready = r.ready || [], mixed = r.mixed || [];
  if (!ready.length && !mixed.length) return '';   // 干干净净就不占版面
  const rows = ready.map((e, i) => {
    const pages = (e.pages || []).map(p => 'p' + p.declared_page).join(', ');
    return `<label class="claim-row" title="${esc(e.old_id)}">
      <input type="checkbox" class="claim-pick" data-idx="${i}" checked>
      <span class="claim-main">${esc(e.title || e.old_id)}
        <span class="hint">（${esc(e.old_id)}，${e.page_count} 页：${esc(pages)}）</span>
        → <b>pixiv #${esc(e.pixiv_id)}</b></span>
    </label>`;
  }).join('');
  const mixedRows = mixed.map(e => {
    const detail = (e.pages || []).filter(p => p.pid)
      .map(p => `p${p.page_num}→#${p.pid}`).join('，');
    return `<div class="claim-row claim-mixed">⚠ ${esc(e.title || e.old_id)}
      <span class="hint">（${esc(e.old_id)}）的图片分属 ${e.pids.length} 个不同作品：${esc(detail)}
      —— 不能自动认领，请先在图库把它按张拆出，再整理认领。</span></div>`;
  }).join('');
  return `<div class="tidy-claim-section">
    <div class="doc-title">🪄 认领散落的 pixiv 页（被拆/错并到占位作品里的原图）</div>
    <div class="hint" style="margin:4px 0 8px">
      扫描依据：图片文件名自带的 pixiv 作品 ID（如 <code>88007979_p0.png</code>）。
      认领时当场拉取网页标题/作者/总页数，文件规范重命名并合并回正式作品；身份对不上或目标位已被别的图占用会跳过，不覆盖。
      此操作需联网，与下方「执行整理」（纯本地文件归位）互相独立、分别执行。
    </div>
    ${ready.length
      ? `<div style="margin-bottom:6px"><b>✅ 可直接认领转正：${ready.length} 个占位作品</b></div>
         <div class="claim-list">${rows}</div>
         <div class="modal-actions"><button class="btn accent" onclick="startClaimBatch()">🪄 认领勾选的 ${ready.length} 个作品</button></div>`
      : ''}
    ${mixed.length ? `<div style="margin:10px 0 6px"><b class="warn-text">⚠ ${mixed.length} 个作品的图片身份混杂，需先人工拆分：</b></div><div class="claim-list">${mixedRows}</div>` : ''}
    ${r.no_id ? `<div class="hint" style="margin-top:8px">另有 ${r.no_id} 个非 pixiv 命名的本地作品（外来源/手工命名），已跳过。</div>` : ''}
    <hr class="tidy-sep">
  </div>`;
}

// 认领完成 → 刷新图库后重开「一键整理」预览 (已认领的项会从分区消失)
async function finishClaimBatch() {
  loadLibrary(); loadStats(); loadLibFacets();
  await openTidyPreview();
}

async function startClaimBatch() {
  const r0 = claimScanData || { ready: [] };
  const picked = [...document.querySelectorAll('.claim-pick')]
    .filter(cb => cb.checked)
    .map(cb => {
      const e = r0.ready[Number(cb.dataset.idx)];
      return { artwork_id: e.old_id, pixiv_id: e.pixiv_id };
    });
  if (!picked.length) { toast('请勾选至少一个作品', 'err'); return; }
  let r;
  try {
    r = await api('/api/library/claim-batch', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items: picked }) });
  } catch (e) { toast('启动批量认领失败: ' + e.message, 'err'); return; }
  if (!r || r.status !== 'started') {
    toast((r && r.message) || '启动失败', 'err');
    return;
  }
  pollClaimBatch();
}

let claimPollTimer = null;
async function pollClaimBatch() {
  clearInterval(claimPollTimer);
  const render = (st) => {
    const pct = st.total ? Math.round(st.done / st.total * 100) : 0;
    const lines = (st.results || []).map(x => x.ok
      ? `<div>✅ ${esc(x.title || x.pixiv_id)}（#${esc(x.pixiv_id)}，${x.pages} 页${x.files_moved ? '，重命名 ' + x.files_moved : ''}）</div>`
      : `<div class="err-text">❌ ${esc(x.artwork_id)} → #${esc(x.pixiv_id)}：${esc(x.error)}</div>`
    ).join('');
    openLibModal('🪄 批量认领进行中',
      `<div class="hint">${st.done}/${st.total}（${pct}%）· 当前：${esc(st.current || '—')}</div>
       <div class="progress-bar" style="margin:8px 0"><div style="width:${pct}%"></div></div>
       <div class="claim-list">${lines}</div>
       ${st.error ? `<div class="hint err-text" style="margin-top:8px">${esc(st.error)}</div>` : ''}
       ${(!st.running && st.finished_at)
         ? `<div class="modal-actions">
              <button class="btn accent" onclick="finishClaimBatch()">✅ 完成（回到整理预览）</button>
            </div>
            <div class="hint">成功 ${st.ok} 个${st.failed ? `，失败 ${st.failed} 个（见上）` : ''}</div>`
         : ''}`);
  };
  let ticks = 0;
  claimPollTimer = setInterval(async () => {
    ticks++;
    let st = {};
    try { st = await api('/api/library/claim-batch/status'); } catch (e) { return; }
    render(st);
    if (!st.running && st.finished_at) {
      clearInterval(claimPollTimer);
      loadLibrary(); loadStats(); loadLibFacets();
      if (!st.failed) toast(`✅ 批量认领完成：${st.ok} 个作品已转正`, 'ok');
      else toast(`批量认领完成：成功 ${st.ok}，失败 ${st.failed}（详见弹窗）`, 'err');
    }
    if (ticks > 600) clearInterval(claimPollTimer);
  }, 1000);
  render({ total: 0, done: 0, current: '启动中…', results: [], running: true });
}

function urlFormHtml(aid, cur) {
  return `<div class="modal-field"><label>来源 URL</label>
    <input id="lib-src-url" type="url" value="${esc(cur)}" placeholder="https://…（pixiv / twitter / bilibili / ggac / danbooru 等）"></div>
    <div class="modal-actions"><button class="btn accent" onclick="saveSourceUrl('${esc(aid)}')">💾 保存 URL</button></div>`;
}

async function saveSourceUrl(aid) {
  const url = ($('#lib-src-url').value || '').trim();
  try {
    const r = await api('/api/library/source-set', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ artwork_id: aid, source_url: url }) });
    closeLibModal();
    if (r && r.reidentified && r.reidentified.length) {
      // 身份已纠正为 ext_ (merged_ 主键作废) → 必须刷新后再操作, 不能拿旧 ID 继续请求
      const nid = r.reidentified[0].new;
      toast('URL 已保存' + reidentifyNote(r), 'ok');
      await loadLibrary();
      sourceSearch(nid);
      return;
    }
    toast('URL 已保存，识别来源中…', 'ok');
    sourceSearch(aid);   // 保存后重新 detect 归类
  } catch (e) { toast('保存 URL 失败: ' + e.message, 'err'); }
}

async function applySource(aid, source, url) {
  try {
    const r = await api('/api/library/source-set', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ artwork_id: aid, source_url: url, source }) });
    toast('已归类来源：' + source + reidentifyNote(r), 'ok');
    closeLibModal(); loadLibrary();
  } catch (e) { toast('归类失败: ' + e.message, 'err'); }
}

// 作品身份被纠正 (merged_ → ext_) 时给一句说明, 否则用户会奇怪"作品怎么换了个 ID"
function reidentifyNote(r) {
  const rk = (r && r.reidentified) || [];
  return rk.length ? `　已按真实来源纠正身份：${rk[0].old} → ${rk[0].new}` : '';
}

// 通用来源确认: source=site + 来源 URL + 作者 handle (source_author) + 作者名/作者ID (建库关联)
async function applySourceAny(aid, site, url, handle, authorName, authorId) {
  try {
    const body = { artwork_id: aid, source_url: url, source: site };
    if (handle) body.source_author = handle;
    if (authorName) body.author_name = authorName;
    if (authorId) body.author_id = authorId;
    const r = await api('/api/library/source-set', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const e2 = apiErr(r);
    if (e2) { toast('归类失败: ' + e2, 'err'); return; }
    toast('已归类来源：' + (SITE_BADGE[site] || site) + (handle ? ' @' + handle : '') + (authorName ? ' · 作者 ' + authorName : '') + reidentifyNote(r), 'ok');
    closeLibModal(); loadLibrary();
  } catch (e) { toast('归类失败: ' + e.message, 'err'); }
}

async function editSourceUrl(aid, cur) {
  openLibModal(`✏️ 修改来源 URL · ${esc(aid)}`, `<div class="hint">修改来源 URL（保存后自动重新识别站点）：</div>` + urlFormHtml(aid, cur));
}

window.saveMergeImages = async function () {
  const items = [...libSelected].map(parsePageKey);
  const targetType = ($$('#lib-modal input[name="merge-target"]').find(r => r.checked) || {}).value || 'existing';
  const body = { items, target: targetType };
  if (targetType === 'existing') {
    const tid = $('#merge-existing').value;
    if (!tid) { toast('请选择要合并到的作品', 'err'); return; }
    body.target_id = tid;
  } else {
    body.title = ($('#merge-new-title').value || '').trim();
  }
  await runWithProgress({
    key: 'merge-pages', host: '#op-progress-host', label: '合并图片', unit: '张',
    scanText: '正在合并图片…',
    request: {
      run: () => api('/api/library/merge-pages', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      timeout: 180000,
      validate: r => (!r || r.status !== 'ok')
        ? ((r && (r.message || r.error)) || '合并失败') : '',
    },
    onDone: (r) => {
      toast(`已合并 ${r.pages_moved} 张图片到作品 ${r.target_id}` + (r.artworks_removed.length ? `（${r.artworks_removed.length} 个源作品已搬空移除）` : '') + `，移动 ${r.files_moved} 个文件 ✓`, 'ok');
      libSelected.clear();
      _libAnchor = null;
      closeLibModal();
      loadLibrary(); loadStats(); loadLibFacets();
    },
    onError: (e) => toast('合并失败: ' + e.message, 'err'),
  });
};

// ✂️ 拆分: 把选中的图片从所属作品里拆出来。两种形态 ——
//   「每张独立成作品」(split-pages) / 「组成一个新作品」(merge-pages 的新建模式)
// 文件不移动, 只改数据库归属; 源作品被拆空则自动删除。
async function openSplitImages() {
  if (libDataView !== 'image' || !libSelected.size) return;
  const keys = [...libSelected];
  const items = keys.map(parsePageKey);
  // 与「合并」完全相同的硬闸门: pixiv 作品(数字ID)的原网页页 (origin!== 'merged')
  // 不能拆 —— 后端 split_pages/merge_pages 都会拦, 这里提前硬阻断, 不让用户白填弹窗。
  // 2026-09-16 旧版只在弹窗里写了行警告, 点了才报错, 应像合并一样直接拦下。
  const loaded = libSelectionContext();
  const byKey = {};
  loaded.forEach(w => { byKey[w._key] = w; });
  const blocked = keys.filter(k => {
    const w = byKey[k] || {};
    if (!/^\d+$/.test(String(w.artwork_id || ''))) return false;
    return (w.origin || 'web') !== 'merged';
  });
  if (blocked.length) {
    const names = blocked.slice(0, 3)
      .map(k => { const w = byKey[k] || {}; return `${w.artwork_id}_p${w.page_num}`; })
      .join('、');
    openLibModal('✂️ 无法拆分', `
      <div class="hint err-text" style="margin-bottom:10px">
        选中的图片里有 <b>${blocked.length} 张是 pixiv 作品的原网页页</b>（${esc(names)}${blocked.length > 3 ? '…' : ''}）。
      </div>
      <div class="hint">pixiv 作品的原网页页不能拆：
        <br>· 原作品会因此缺页（原本完整的页数被拆散）；
        <br>· 拆走后这些图片难以再自动归属回原 pixiv 作品（可用「🪄 认领散落页」找回，但不该先制造混乱）。
        <br><br>能拆的只有<b>合并进来的附加页</b>（页码带 * 标记），那属于「反悔合并」。
        <br>其他来源 / 未知来源的图片不受限，可自由拆分。</div>
      <div class="modal-actions"><button class="btn ghost" onclick="closeLibModal()">知道了</button></div>`);
    return;
  }
  const nArt = new Set(items.map(it => it.artwork_id)).size;
  openLibModal(`✂️ 拆分 ${items.length} 张图片`, `
    <div class="hint" style="margin-bottom:10px">
      把选中的 ${items.length} 张图片从所属的 ${nArt} 个作品中拆出，<b>文件不会移动</b>，只改数据库归属。
      ${nArt > 1 ? '<br>⚠ 选中的图片来自多个作品，拆出后各作品分别减少对应页数。' : ''}
      <br>⚠ 合并进来的图片其原归属在合并时就已丢弃，<b>无法还原回合并前的作品</b>，拆出只能生成新作品。
      <br>⚠ pixiv 作品的<b>原网页页不能拆</b>（会让原作品缺页）；只有合并进来的附加页可以拆。
    </div>
    <div class="be-row"><label><input type="radio" name="split-mode" value="each" checked> 每张独立成作品</label>
      <span class="hint">新建 ${items.length} 个单页作品</span></div>
    <div class="be-row"><label><input type="radio" name="split-mode" value="group"${items.length < 2 ? ' disabled' : ''}> 组成一个新作品</label>
      <input type="text" class="be-ctl" id="split-new-title" placeholder="新作品标题（可选）"${items.length < 2 ? ' disabled' : ''}></div>
    <div class="modal-actions">
      <button class="btn accent" onclick="saveSplitImages()">拆分</button>
      <button class="btn ghost" onclick="closeLibModal()">取消</button>
    </div>`);
}

window.saveSplitImages = async function () {
  const items = [...libSelected].map(parsePageKey);
  if (!items.length) return;
  const mode = ($$('#lib-modal input[name="split-mode"]').find(r => r.checked) || {}).value || 'each';
  await runWithProgress({
    key: 'split-pages', host: '#op-progress-host', label: '拆分图片', unit: '张',
    scanText: '正在拆分图片…',
    request: {
      run: async () => {
        if (mode === 'group') {
          const r = await api('/api/library/merge-pages', { method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ items, target: 'new',
                                   title: ($('#split-new-title').value || '').trim() }) });
          return { r, msg: `已拆出 ${r.pages_moved} 张，组成新作品 ${r.target_id}` };
        }
        const r = await api('/api/library/split-pages', { method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ items }) });
        return { r, msg: `已拆出 ${r.pages_moved} 张，每张独立成作品` };
      },
      timeout: 180000,
      validate: x => (!x || !x.r || x.r.status !== 'ok')
        ? ((x && x.r && (x.r.message || x.r.error)) || '拆分失败') : '',
    },
    onDone: ({ r, msg }) => {
      if (r.artworks_removed && r.artworks_removed.length)
        msg += `（${r.artworks_removed.length} 个原作品已搬空并删除）`;
      toast(msg + ' ✓', 'ok');
      libSelected.clear();
      _libAnchor = null;
      closeLibModal();
      loadLibrary(); loadStats(); loadLibFacets();
    },
    onError: (e) => toast('拆分失败: ' + e.message, 'err'),
  });
};

// ✏️ 批量编辑: 弹窗中每个字段带「修改」勾选, 只提交勾选的字段
let _batchEditOpening = false;
async function openBatchEdit() {
  if (!libSelected.size || _batchEditOpening) return;
  _batchEditOpening = true;
  try {
    if (!facetData.authors.length) { try { await loadLibFacets(); } catch (e) { /* ignore */ } }
  } finally { _batchEditOpening = false; }
  // 图片视图选中粒度是「张」, 但作者/类型/R18/来源/标签都是作品级属性 → 归并到所属作品处理
  const isImg = libDataView === 'image';
  const artIds = isImg ? [...new Set([...libSelected].map(k => parsePageKey(k).artwork_id))] : [...libSelected];
  const nSel = libSelected.size, nArt = artIds.length;
  openLibModal(`✏️ 编辑 · ${isImg ? `${nSel} 张图片（${nArt} 个作品）` : `${nSel} 个作品`}`, `
    ${isImg ? `<div class="hint" style="margin-bottom:8px">⚠ 作者/类型/R18/来源/标签均为作品级属性，将应用到所选图片所属的 <b>${nArt}</b> 个作品（同一作品的其他页也会一并生效）。</div>` : ''}
    <div class="hint" style="margin-bottom:8px">勾选要修改的字段并填写内容；未勾选的字段保持不变。</div>
    <div class="be-row"><label><input type="checkbox" class="be-chk" data-k="author"> 修改作者</label>
      <div class="combo-wrap"><input type="text" class="be-ctl" id="be-author" disabled
        placeholder="作者名（输入有提示：主名/曾用名/ID）；或「名字_ID」/纯ID"><div class="combo-list" id="be-author-combo"></div></div></div>
    <div class="be-row"><label><input type="checkbox" class="be-chk" data-k="type"> 修改类型</label>
      <select class="be-ctl" id="be-type" disabled><option value="0">插画</option><option value="1">漫画</option><option value="2">动图</option></select></div>
    <div class="be-row"><label><input type="checkbox" class="be-chk" data-k="r18"> 修改 R18</label>
      <select class="be-ctl" id="be-r18" disabled><option value="0">否</option><option value="1">是</option></select></div>
    <div class="be-row"><label><input type="checkbox" class="be-chk" data-k="source"> 修改来源</label>
      <select class="be-ctl" id="be-source" disabled>${sourceOptions('')}</select></div>
    <div class="be-row be-col"><label><input type="checkbox" class="be-chk" data-k="tags"> 修改标签</label>
      <input type="text" class="be-ctl" id="be-tags" disabled placeholder="多个标签用逗号/空格分隔，如：壁纸, waifu2x放大">
      <div class="be-tagmode">
        <label><input type="radio" name="be-tagmode" value="replace" class="be-ctl" disabled checked> 替换为这些标签</label>
        <label><input type="radio" name="be-tagmode" value="append" class="be-ctl" disabled> 追加（保留原标签）</label>
        <label><input type="radio" name="be-tagmode" value="clear" class="be-ctl" disabled> 清空全部标签</label>
      </div></div>
    <div class="modal-actions">
      <button class="btn accent" onclick="saveBatchEdit()">💾 应用到 ${nArt} 个作品</button>
      <button class="btn ghost" onclick="closeLibModal()">取消</button>
    </div>`);
  $$('#lib-modal .be-chk').forEach(chk => chk.addEventListener('change', () => {
    const k = chk.dataset.k;
    if (k === 'tags') {
      $$('#lib-modal input[name="be-tagmode"], #lib-modal #be-tags').forEach(el => { el.disabled = !chk.checked; });
    } else {
      $(`#be-${k}`).disabled = !chk.checked;
    }
  }));
  // 批量编辑的来源下拉: 支持「＋ 自定义来源…」/「管理来源…」（不受上面 disabled 勾选控制的 select 也能触发）
  $('#be-source').dataset.prev = '';
  $('#be-source').addEventListener('change', e => onSourceCustom(e.target));
  makeEditAuthorCombo($('#be-author'), $('#be-author-combo'));
}

const BATCH_PLACE_LABELS = {
  moved: '已归位', already: '无需搬动', not_downloaded: '仅登记变更',
  skipped: '跳过', failed: '失败', unrecovered: '未恢复', unchanged: '未变化',
  reclaimed: '已回收', stale: '状态变化',
};

function renderBatchPlacementResult(r, reqBody) {
  const p = r.placement || {};
  const items = (p.items || []).filter(it => it.status !== 'unchanged');
  const c = p.counts || {};
  const retryItems = items
    .filter(it => ['failed', 'skipped'].includes(it.status) && it.retry)
    .map(it => ({
      artwork_id: it.artwork_id,
      expected_author_id: it.retry.expected_author_id,
      targets: it.retry.targets || [],
      pages: it.retry.pages || [],
    }));
  window.__batchPlacementRetry = retryItems.length
    ? { ids: retryItems.map(x => x.artwork_id), items: retryItems,
        author_id: p.author_id || (reqBody && reqBody.author_id) || '' }
    : null;
  const summary = `作者更新 ${p.author_updated || 0} · 已归位 ${c.moved || 0}`
    + ` · 无需搬动 ${c.already || 0} · 仅登记 ${c.not_downloaded || 0}`
    + ` · 跳过 ${c.skipped || 0} · 已回收 ${c.reclaimed || 0}`
    + ` · 状态变化 ${c.stale || 0}`
    + ` · 失败 ${(c.failed || 0) + (c.unrecovered || 0)}`;
  const rows = items.map(it => {
    const label = BATCH_PLACE_LABELS[it.status] || it.status;
    const meta = `作品 ${esc(it.artwork_id)} · 本地文件 ${it.files || 0}`
      + ` · ${it.author_saved ? '作者已更新' : '作者未变更'}`
      + (it.moved ? ` · 已搬 ${it.moved}` : '');
    const targets = (it.targets || []).map(t => `<div>目标：${esc(t)}</div>`).join('');
    return `<div class="be-place-item">`
      + `<div class="be-place-head"><strong>${esc(it.title || it.artwork_id)}</strong>`
      + `<span class="be-place-badge is-${esc(it.status)}">${esc(label)}</span></div>`
      + `<div class="be-place-meta">${esc(meta)}</div>`
      + (it.reason ? `<div class="be-place-reason">${esc(it.reason)}</div>` : '')
      + (targets ? `<div class="be-place-target">${targets}</div>` : '')
      + `</div>`;
  }).join('');
  const html = `<div class="hint be-place-summary">作者归位：${esc(summary)}</div>`
    + (rows ? `<div class="be-place-list">${rows}</div>`
            : `<div class="hint">作者未变化，无需归位。</div>`)
    + `<div class="modal-actions">`
    + (retryItems.length
        ? `<button class="btn" id="be-place-retry" onclick="batchPlacementRetry()">重试失败项 (${retryItems.length})</button>`
        : '')
    + `<button class="btn accent" onclick="batchPlacementDone()">完成</button></div>`;
  openLibModal(`✏️ 编辑 · 作者归位结果${r.name ? '（' + r.name + '）' : ''}`, html);
}

window.batchPlacementDone = function () {
  libSelected.clear();
  closeLibModal();
  loadLibrary(); loadStats(); loadLibFacets();
};

window.batchPlacementRetry = async function () {
  const st = window.__batchPlacementRetry;
  if (!st || !st.ids.length) return;
  const body = { ids: st.ids, author_id: st.author_id,
    retry_placement: true, expected_items: st.items };
  let placement = null;
  await runWithProgress({
    key: 'batch-edit-place-retry', host: '#op-progress-host', label: '作者归位重试', unit: '个',
    scanText: '正在重试归位…',
    request: {
      run: async () => {
        placement = await api('/api/library/batch-update', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        return { n: st.ids.length };
      },
      timeout: 180000,
    },
    onDone: () => {},
    onError: (e) => toast('归位重试失败: ' + e.message, 'err'),
  });
  if (placement && placement.placement) renderBatchPlacementResult(placement, body);
  else if (placement) { toast(`已重试 ${st.ids.length} 个作品`, 'ok'); batchPlacementDone(); }
};

window.saveBatchEdit = async function () {
  // 图片视图: 选中的是「张」, 归并为所属作品 ID (去重) 后再提交作品级修改
  const ids = libDataView === 'image'
    ? [...new Set([...libSelected].map(k => parsePageKey(k).artwork_id))]
    : [...libSelected];
  const body = { ids };
  const on = k => $(`#lib-modal .be-chk[data-k="${k}"]`).checked;
  if (on('author')) Object.assign(body, resolveAuthorInput(
    $('#be-author').value, $('#be-author').dataset.authorId));
  if (on('type')) body.illust_type = parseInt($('#be-type').value, 10);
  if (on('r18')) body.is_r18 = parseInt($('#be-r18').value, 10);
  if (on('source')) body.source = $('#be-source').value;
  if (on('tags')) {
    body.tag_mode = ($$('#lib-modal input[name="be-tagmode"]').find(r => r.checked) || {}).value || 'replace';
    body.tags = $('#be-tags').value.split(/[,，、;；\s]+/).map(s => s.trim()).filter(Boolean);
  }
  if (Object.keys(body).length <= 1) { toast('请至少勾选一个要修改的字段', 'err'); return; }
  let placement = null;
  const submit = async (b) => {
    const r = await api('/api/library/batch-update', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(b),
    });
    if (r && r.status === 'conflict') {
      askAuthorConflict(r.conflicts || [], b, async (b2) => {
        const rr = await submit(b2);
        if (rr && rr.placement) renderBatchPlacementResult(rr, b2);
      });
      return null;
    }
    if (r && r.placement && (r.placement.items || []).length) return r;
    toast(`已更新 ${r.updated} 个作品 ✓${r.name ? '（作者：' + r.name + '）' : ''}`, 'ok');
    libSelected.clear();    // 批量操作完成后清空选择 (避免残留勾选误导后续操作)
    closeLibModal(); loadLibrary(); loadStats(); loadLibFacets();
    return null;
  };
  await runWithProgress({
    key: 'batch-edit', host: '#op-progress-host', label: '批量编辑', unit: '个',
    scanText: '正在更新作品…',
    request: {
      run: async () => { placement = await submit(body); return { n: ids.length }; },
      timeout: 180000,
    },
    onDone: () => {},
    onError: (e) => toast('批量编辑失败: ' + e.message, 'err'),
  });
  if (placement) renderBatchPlacementResult(placement, body);
};

// ---- 弹窗: 编辑作品 / 编辑标签 ----
// 每次打开弹窗递增实例号: 异步请求回包时据此判断"还是不是发起时的那个弹窗",
// 迟到回包不会覆盖用户后来打开的另一业务或同一业务的新弹窗。
let _opModalSeq = 0;

function openLibModal(title, bodyHtml, opts) {
  // 大号弹窗 (opts.lg): 一键整理预览/来源管理等表格类内容用, 更宽更高好读
  const box = $('#lib-modal .modal-box');
  if (box) {
    box.classList.toggle('modal-lg', !!(opts && opts.lg));
    box.classList.toggle('modal-xl', !!(opts && opts.xl));
  }
  $('#lib-modal-title').textContent = title;
  $('#lib-modal-body').innerHTML = bodyHtml;
  // 新弹窗默认无任务归属; 由打开它的业务调用 opClaimModal() 认领。
  // 后台任务回调只更新「可见且归属匹配」的弹窗, 不会关掉/覆盖别的操作。
  $('#lib-modal').dataset.opOwner = '';
  $('#lib-modal').dataset.opSeq = String(++_opModalSeq);
  $('#lib-modal').style.display = 'flex';
  opRevealProgressIn($('#lib-modal-body'));   // 进度控件约 300ms 出现阈值
}
function closeLibModal() {
  if ($('#lib-modal').dataset.wallBusy === '1') return;
  if (window.cancelJpgConvert) window.cancelJpgConvert();   // 关窗即让旧预览请求/定时器失效
  $('#lib-modal').style.display = 'none';
  // 壁纸详情按元素引用恢复原入口(卡片按钮没有 id), 菜单类弹窗仍走 id
  const retEl = window.__wallFocusAfterModalEl;
  window.__wallFocusAfterModalEl = null;
  if (retEl && retEl.isConnected && retEl.getClientRects().length) retEl.focus();
  const ret = window.__wallFocusAfterModal;
  if (ret) {
    window.__wallFocusAfterModal = null;
    const el = document.getElementById(ret);
    const fallback = document.getElementById('wf-select-all');
    if (el && el.getClientRects().length) el.focus();
    else if (fallback && fallback.getClientRects().length) fallback.focus();
  }
}

// ============ 💾 备份与恢复 (2026-09-16 合并原「一键备份」+「备份管理」) ============
//   一个入口两件事: 上半是数据库备份(zip, 可对比/恢复/另存), 下半是原图旧版本
//   (重下修复留下的 .bak + 每次切换前自动保留的 .bak-<时间>, 可对比/切换/删除)。
//   2026-11-24: 耗时操作改成服务端任务 + 轮询, 按设计稿显示计数/流动/分段充能条。
const BK_PROGRESS_DELAY = 300;      // 短任务不闪进度条
const BK_POLL_MS = 250;
const BK_BACKUP_STAGES = ['生成数据库副本', '压缩备份', '校验并保存'];
const BK_RESTORE_STAGES = ['校验备份', '等待图库写入结束', '保存恢复前快照', '恢复并检查'];
const BK_ROLLBACK_TEXT = '正在回滚';
const BK_POLL_RETRY_MAX = 6;

let _backupView = { mode: 'center', name: '', highlight: '' };
let _backupCenter = { seq: 0, db: null, img: null, dbDone: false, imgDone: false,
                      dbErr: '', imgErr: '', timer: null };
let _backupJobs = { backup: null, compare: null, restore: null, saveAs: null, image: null };

function bkStageIndex(stages, stage) {
  const i = (stages || []).indexOf(stage);
  return i;
}

function bkProgressHTML(o) {
  o = o || {};
  const stages = o.stages || [];
  const idx = Number.isInteger(o.stageIndex) ? o.stageIndex : -1;
  const failed = Number.isInteger(o.failedIndex) && o.failedIndex >= 0
    ? o.failedIndex : -1;
  const doneCount = failed >= 0 ? failed : idx;
  const running = o.running !== false && failed < 0;
  let body = '';
  if (o.mode === 'segments') {
    const segs = stages.map((s, i) => {
      const cls = [];
      if (i < doneCount) cls.push('done');
      if (i === failed) cls.push('failed');
      if (running && i === idx) cls.push('active');
      return `<div class="op-seg ${cls.join(' ')}" title="${esc(s)}"></div>`;
    }).join('');
    const labels = stages.map((s, i) =>
      `<span class="${i === idx ? 'on' : ''}${i === failed ? ' bad' : ''}">${esc(s)}</span>`).join('');
    body = `<div class="op-segments">${segs}</div><div class="op-labels">${labels}</div>`;
    if (o.rollback) {
      body += '<div class="op-rollback"><div class="op-track flow"><div class="op-fill"></div></div></div>';
    }
  } else if (o.mode === 'count') {
    const pct = o.total ? Math.max(0, Math.min(100, Math.round((o.done || 0) / o.total * 100))) : 0;
    body = `<div class="op-track"><div class="op-fill" style="width:${pct}%"></div></div>`;
  } else if (o.mode === 'none') {
    body = '';
  } else {
    body = '<div class="op-track flow"><div class="op-fill"></div></div>';
  }
  const note = o.note ? `<div class="op-note">${esc(o.note)}</div>` : '';
  const actions = o.actions ? `<div class="op-actions">${o.actions}</div>` : '';
  return `<div class="op-progress ${o.kind || ''}">
    <div class="op-head"><span class="op-stage" role="status" aria-live="polite">${esc(o.text || '')}</span>
      <span class="op-count" aria-hidden="true">${esc(o.countText || '')}</span></div>
    ${body}${note}${actions}</div>`;
}

function bkRenderProgress(host, o) {
  if (!host) return;
  const sig = JSON.stringify([o.mode || 'flow', o.stages || [], o.kind || '',
    o.actions || '', o.note || '', o.rollback ? 1 : 0, o.running === false ? 0 : 1]);
  if (host.dataset.sig !== sig) {
    host.innerHTML = bkProgressHTML(o);
    host.dataset.sig = sig;
  }
  const stageEl = host.querySelector('.op-stage');
  const countEl = host.querySelector('.op-count');
  if (stageEl && stageEl.textContent !== (o.text || '')) stageEl.textContent = o.text || '';
  if (countEl) countEl.textContent = o.countText || '';
  const idx = Number.isInteger(o.stageIndex) ? o.stageIndex : -1;
  const failed = Number.isInteger(o.failedIndex) && o.failedIndex >= 0
    ? o.failedIndex : -1;
  const doneCount = failed >= 0 ? failed : idx;
  const running = o.running !== false && failed < 0;
  host.querySelectorAll('.op-seg').forEach((el, i) => {
    el.classList.toggle('done', i < doneCount);
    el.classList.toggle('failed', i === failed);
    el.classList.toggle('active', running && i === idx);
  });
  host.querySelectorAll('.op-labels span').forEach((el, i) => {
    el.classList.toggle('on', i === idx);
    el.classList.toggle('bad', i === failed);
  });
  const noteEl = host.querySelector('.op-note');
  if (noteEl && noteEl.textContent !== (o.note || '')) noteEl.textContent = o.note || '';
  const fill = host.querySelector('.op-fill');
  if (fill && o.mode === 'count') {
    const pct = o.total ? Math.max(0, Math.min(100, Math.round((o.done || 0) / o.total * 100))) : 0;
    fill.style.width = pct + '%';
  }
}

async function bkStartJob(action, extra) {
  const r = await api('/api/library/db-backup/job', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(Object.assign({ action }, extra || {})),
  });
  if (!r || r.status !== 'ok' || !r.job_id) throw new Error((r && r.error) || '任务启动失败');
  return r.job_id;
}

function bkSleep(ms) {
  return new Promise(res => setTimeout(res, ms));
}

async function bkPollJob(jobId, onState, onTransient) {
  let failures = 0;
  while (true) {
    let r = null;
    let err = null;
    try {
      r = await api('/api/library/db-backup/job/' + encodeURIComponent(jobId));
    } catch (e) {
      err = e.message || '任务状态读取失败';
    }
    if (!err && (!r || r.status !== 'ok' || !r.job)) {
      err = (r && r.error) || '任务状态读取失败';
    }
    if (err) {
      failures += 1;
      if (failures > BK_POLL_RETRY_MAX) {
        if (onTransient) onTransient(null);
        onState({ state: 'unknown', error: err });
        return;
      }
      if (onTransient) onTransient({ attempt: failures, error: err });
      await bkSleep(Math.min(4000, 500 * Math.pow(2, failures - 1)));
      continue;
    }
    failures = 0;
    if (onTransient) onTransient(null);
    onState(r.job);
    if (r.job.state !== 'running') return;
    await bkSleep(BK_POLL_MS);
  }
}

async function bkWatchJob(job, jid, onState, onTransient) {
  if (job._polling) return;
  job._polling = true;
  try {
    await bkPollJob(jid, onState, onTransient);
  } finally {
    job._polling = false;
  }
}

function bkJobActive(job) {
  return !!job && (job.state === 'running' || job.state === 'retrying'
                   || job.state === 'unknown');
}

function bkTransientNote(job) {
  if (!job) return '';
  if (job.state === 'unknown') {
    return '状态未知：暂时无法读取任务状态，结果以服务端为准';
  }
  if (job.transient) return '连接暂时中断，正在重新查看状态…';
  return '';
}

function bkUnknownActions(kind) {
  return `<button class="btn ghost" onclick="bkResumeJob('${kind}')">🔄 查询状态</button>`;
}

window.bkResumeJob = function (kind) {
  const j = _backupJobs[kind];
  if (!j || !j._resume) return;
  if (j.state === 'unknown' || j.state === 'retrying') {
    j.state = 'running';
    j.transient = null;
  }
  j._resume();
};

function bkCover(m) {
  return (m && m.artworks != null)
    ? `${m.artworks} 作品 / ${m.pages_done ?? 0} 图 / ${m.authors ?? 0} 作者`
    : '—';
}

function bkDbTableHTML() {
  const dbk = _backupCenter.db || {};
  const items = dbk.items || [];
  if (!items.length) {
    return '<div class="hint">还没有数据库备份。点上面「立即备份数据库」生成第一个。</div>';
  }
  const rows = items.map((it, idx) => {
    const hi = _backupView.highlight && _backupView.highlight === it.name;
    return `<tr id="dbk-row-${idx}" class="${hi ? 'op-highlight' : ''}">
      <td class="mono" title="${esc(it.name)}">${esc(it.name)}${it.kind === 'pre_restore'
        ? ' <span class="op-badge">恢复前快照</span>' : ''}</td>
      <td style="white-space:nowrap">${fmtSize(it.size)}</td>
      <td style="white-space:nowrap">${it.mtime ? new Date(it.mtime * 1000).toLocaleString('zh-CN') : ''}</td>
      <td>${it.valid ? bkCover(it.counts) + (it.manifest_matches === false
        ? ' <span class="hint">⚠ 清单计数不一致，以库内实数为准</span>' : '')
        : `<span class="hint">⚠ ${esc(it.error || '无法读取')}</span>`}</td>
      <td style="white-space:nowrap">
        <button class="btn ghost" ${it.valid ? '' : 'disabled'} onclick="compareDbBackup('${esc(it.name)}')">🔀 对比/恢复</button>
        <button class="btn ghost" id="dbk-save-${idx}" onclick="saveAsDbBackup('${esc(it.name)}')">📤 另存为</button>
        <button class="btn danger" onclick="deleteDbBackup('${esc(it.name)}')">🗑️ 删除</button>
      </td>
    </tr>
    <tr id="dbk-row-op-${idx}" class="op-row" style="display:none"><td colspan="5"></td></tr>`;
  }).join('');
  return `<table class="table"><thead><tr><th>备份文件</th><th>大小</th><th>备份时间</th>
    <th>覆盖范围</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function bkImgTableHTML() {
  const bk = _backupCenter.img || {};
  const items = bk.items || [];
  if (!items.length) return '<div class="hint">暂无原图旧版本。</div>';
  const rows = items.map(it => `
      <tr>
        <td style="white-space:nowrap">${esc(it.artwork_id || '?')}${it.page_num != null ? '_p' + it.page_num : ''}</td>
        <td class="w-path" title="${esc(it.orig_rel)}">${esc(it.orig_name)}</td>
        <td style="white-space:nowrap">${it.kind === 'version'
          ? `切换前版本${it.version ? ' · ' + fmtBakVersion(it.version) : ''}` : '旧 .bak'}</td>
        <td style="white-space:nowrap">${fmtSize(it.size)}</td>
        <td style="white-space:nowrap">${it.mtime ? new Date(it.mtime * 1000).toLocaleString('zh-CN') : ''}</td>
        <td style="white-space:nowrap">
          <button class="btn ghost" onclick="compareBackup(${JSON.stringify(it).replace(/"/g, '&quot;')})">🔀 对比</button>
          <button class="btn ghost" onclick="restoreBackup('${esc(it.rel)}')">↩ 切换</button>
          <button class="btn danger" onclick="deleteBackup('${esc(it.rel)}')">🗑️ 删除</button>
        </td>
      </tr>`).join('');
  return `<table class="table"><thead><tr><th>作品/页</th><th>原文件</th><th>类型</th>
    <th>大小</th><th>时间</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function bkDbSectionHTML() {
  const bj = _backupJobs.backup;
  const running = bkJobActive(bj);
  const busyText = bj && bj.state === 'unknown' ? '状态未知' : '备份中…';
  return `<h4>🗄 图库数据库备份（pixiv.db + 反搜特征库）</h4>
    <div class="hint">保存位置：<code>${esc((_backupCenter.db || {}).dir || 'data/backup/')}</code>。
      恢复前会验证压缩包、清单和 SQLite 完整性；确认后先保存一份唯一命名的「恢复前快照」（会出现在本列表），再恢复数据库。</div>
    <div class="btn-row" style="margin:8px 0">
      <button class="btn accent" id="dbk-backup-btn" onclick="doBackup()"
        ${running ? 'disabled' : ''}>${running ? busyText : '💾 立即备份数据库'}</button>
    </div>
    <div id="dbk-backup-progress"></div>
    ${bkDbTableHTML()}`;
}

function bkImgSectionHTML() {
  return `<h4 style="margin-top:18px">🕒 原图旧版本</h4>
    <div class="hint">「♻ 重下修复」覆盖前留下的 <code>.bak</code>，以及每次切换旧版本前自动保存的
      <code>.bak-时间</code>。切换会先把当前版本存成新的可返回版本，再换成所选旧版本；不会丢当前图。</div>
    ${bkImgTableHTML()}`;
}

function bkRenderDbSection() {
  const host = $('#dbk-db-section');
  if (!host || !_backupCenter.dbDone) return;
  if (_backupCenter.dbErr) {
    host.innerHTML = `<h4>🗄 图库数据库备份</h4>
      <div class="hint">读取失败：${esc(_backupCenter.dbErr)}
        <button class="btn ghost" onclick="openBackupCenter()">重试</button></div>`;
    return;
  }
  host.innerHTML = bkDbSectionHTML();
  bkRenderBackupProgress();
  bkRenderSaveAsProgress();
  if (_backupView.highlight) {
    const el = host.querySelector('.op-highlight');
    if (el) setTimeout(() => el.scrollIntoView({ block: 'nearest' }), 30);
  }
}

function bkRenderImgSection() {
  const host = $('#dbk-img-section');
  if (!host || !_backupCenter.imgDone) return;
  if (_backupCenter.imgErr) {
    host.innerHTML = `<h4 style="margin-top:18px">🕒 原图旧版本</h4>
      <div class="hint">读取失败：${esc(_backupCenter.imgErr)}
        <button class="btn ghost" onclick="openBackupCenter()">重试</button></div>`;
    return;
  }
  host.innerHTML = bkImgSectionHTML();
}

function bkRenderBackupProgress() {
  const host = $('#dbk-backup-progress');
  if (!host) return;
  const j = _backupJobs.backup;
  if (!j) { host.innerHTML = ''; host.dataset.sig = ''; return; }
  const stages = j.stages || BK_BACKUP_STAGES;
  const idx = Number.isInteger(j.stage_index) ? j.stage_index
    : (bkStageIndex(stages, j.stage) >= 0 ? bkStageIndex(stages, j.stage) : 0);
  const note = bkTransientNote(j);
  if (j.state === 'running' || j.state === 'retrying' || j.state === 'unknown') {
    if (j.state === 'unknown') {
      bkRenderProgress(host, { mode: 'segments', stages, stageIndex: idx,
        running: false, text: '备份状态未知', note,
        actions: bkUnknownActions('backup') });
    } else {
      bkRenderProgress(host, { mode: 'segments', stages, stageIndex: idx,
        text: j.stage || '正在备份数据库', note });
    }
  } else if (j.state === 'ok') {
    const r = j.result || {};
    bkRenderProgress(host, { mode: 'segments', stages, stageIndex: stages.length,
      kind: 'ok', text: `备份完成：${r.name || ''}`,
      countText: r.size ? fmtSize(r.size) : '',
      actions: '<button class="btn ghost" onclick="bkReloadDbList()">刷新备份列表</button>' });
  } else {
    const fidx = Number.isInteger(j.failed_index) ? j.failed_index : idx;
    bkRenderProgress(host, { mode: 'segments', stages, stageIndex: fidx,
      failedIndex: fidx, running: false, kind: 'err',
      text: `备份失败${j.error_stage ? '（' + j.error_stage + '）' : ''}：${j.error || '未知错误'}`,
      actions: '<button class="btn ghost" onclick="doBackup()">重试</button>' });
  }
}

function bkRenderSaveAsProgress() {
  const j = _backupJobs.saveAs;
  if (!j) return;
  const items = (_backupCenter.db || {}).items || [];
  const idx = items.findIndex(x => x.name === j.name);
  if (idx < 0) return;
  const row = $('#dbk-row-op-' + idx);
  if (!row) return;
  const cell = row.querySelector('td');
  row.style.display = '';
  let slot = cell.querySelector('.op-slot');
  if (!slot) {
    cell.innerHTML = '<div class="op-slot"></div>';
    slot = cell.querySelector('.op-slot');
  }
  const running = j.state === 'running' || j.state === 'retrying';
  const unknown = j.state === 'unknown';
  const count = j.total ? `已复制 ${fmtSize(j.done || 0)} / ${fmtSize(j.total)}` : '';
  let text;
  if (unknown) text = '另存状态未知';
  else if (running) text = j.stage || '正在复制备份';
  else text = j.state === 'ok' ? '另存完成' : `另存失败：${j.error || ''}`;
  bkRenderProgress(slot, {
    mode: running && j.total ? 'count' : (running ? 'flow' : 'none'),
    kind: running ? '' : (j.state === 'ok' ? 'ok' : 'err'),
    text, countText: count, done: j.done, total: j.total,
    note: bkTransientNote(j),
    actions: `<span class="hint">→ ${esc(j.dest || '')}</span>`
      + (unknown ? bkUnknownActions('saveAs') : ''),
  });
}

function bkRenderRestoreBanner() {
  const host = $('#dbk-restore-banner');
  if (!host) return;
  const j = _backupJobs.restore;
  if (!j) { host.innerHTML = ''; host.dataset.sig = ''; return; }
  const stages = j.stages || BK_RESTORE_STAGES;
  const idx = Number.isInteger(j.stage_index) ? j.stage_index
    : (bkStageIndex(stages, j.stage) >= 0 ? bkStageIndex(stages, j.stage) : 0);
  const snap = j.snapshot || (j.result || {}).snapshot;
  const note = bkTransientNote(j);
  if (j.state === 'running' || j.state === 'retrying') {
    const rollback = /回滚/.test(j.stage || '');
    const rbText = ['已回滚', '回滚失败'].includes(j.stage) ? j.stage : BK_ROLLBACK_TEXT;
    bkRenderProgress(host, { mode: 'segments', stages, stageIndex: idx,
      failedIndex: rollback ? idx : -1, running: !rollback,
      kind: rollback ? (j.stage === '已回滚' ? 'ok' : 'err') : '',
      rollback: j.stage === BK_ROLLBACK_TEXT,
      text: rollback ? rbText : `数据库恢复：${j.stage || '进行中'}`,
      note,
      actions: snap ? `<button class="btn ghost" onclick="bkLocateSnapshot('${esc(snap)}')">定位恢复前快照</button>` : '' });
  } else if (j.state === 'unknown') {
    bkRenderProgress(host, { mode: 'segments', stages, stageIndex: idx,
      running: false, text: '数据库恢复状态未知', note,
      actions: bkUnknownActions('restore') });
  } else if (j.state === 'ok') {
    bkRenderProgress(host, { mode: 'segments', stages, stageIndex: stages.length,
      kind: 'ok', text: '上次数据库恢复已完成',
      actions: snap ? `<button class="btn ghost" onclick="bkLocateSnapshot('${esc(snap)}')">定位恢复前快照</button>` : '' });
  } else {
    const rolled = j.rolled_back;
    const fidx = Number.isInteger(j.failed_index) ? j.failed_index : idx;
    bkRenderProgress(host, { mode: 'segments', stages, stageIndex: fidx,
      failedIndex: fidx, running: false, kind: 'err',
      text: rolled ? '上次数据库恢复失败，已回滚'
        : `上次数据库恢复未完成（${j.error_stage || j.stage || '失败'}）：${j.error || ''}`,
      note,
      actions: snap
        ? `<button class="btn ghost" onclick="bkLocateSnapshot('${esc(snap)}')">查看恢复前快照</button>` : '' });
  }
}

function bkAfterCenterLoad() {
  const c = _backupCenter;
  if (c.dbDone && c.imgDone) {
    clearTimeout(c.timer);
    const p = $('#dbk-open-progress');
    if (p) { p.innerHTML = ''; p.dataset.sig = ''; }
  }
  bkRenderDbSection();
  bkRenderImgSection();
  bkRenderRestoreBanner();
}

window.bkLocateSnapshot = function (name) {
  if (!name) { openBackupCenter(); return; }
  openBackupCenter({ highlight: name });
};

window.bkReloadDbList = async function () {
  if (_backupView.mode !== 'center') return;
  try {
    _backupCenter.db = await api('/api/library/db-backups') || {};
    _backupCenter.dbErr = '';
  } catch (e) {
    _backupCenter.dbErr = e.message || '读取失败';
  }
  _backupCenter.dbDone = true;
  bkRenderDbSection();
};

async function openBackupCenter(opts) {
  opts = opts || {};
  const seq = ++_backupCenter.seq;
  _backupView = { mode: 'center', name: '',
                  highlight: opts.highlight != null ? opts.highlight : '' };
  _backupCenter = { seq, db: null, img: null, dbDone: false, imgDone: false,
                    dbErr: '', imgErr: '', timer: null };
  openLibModal('💾 备份与恢复', `
    <div id="dbk-open-progress"></div>
    <div id="dbk-restore-banner"></div>
    <div id="dbk-db-section"><div class="hint">正在读取数据库备份…</div></div>
    <div id="dbk-img-section"><div class="hint">正在读取原图旧版本…</div></div>
    <div class="btn-row"><button class="btn ghost" onclick="closeLibModal()">关闭</button></div>`,
    { lg: true });
  bkRenderRestoreBanner();
  _backupCenter.timer = setTimeout(() => {
    if (seq !== _backupCenter.seq) return;
    if (!_backupCenter.dbDone || !_backupCenter.imgDone) {
      bkRenderProgress($('#dbk-open-progress'),
        { mode: 'flow', text: '正在读取数据库备份与旧图版本' });
    }
  }, BK_PROGRESS_DELAY);
  const load = async (path, prefix) => {
    try {
      const r = await api(path);
      if (seq !== _backupCenter.seq) return;
      _backupCenter[prefix] = r || {};
    } catch (e) {
      if (seq !== _backupCenter.seq) return;
      _backupCenter[prefix + 'Err'] = e.message || '读取失败';
    } finally {
      if (seq !== _backupCenter.seq) return;
      _backupCenter[prefix + 'Done'] = true;
      bkAfterCenterLoad();
    }
  };
  await Promise.all([
    load('/api/library/db-backups', 'db'),
    load('/api/library/backups', 'img'),
  ]);
}

function fmtBakVersion(v) {
  const s = String(v || '');
  if (s.length < 15) return s;
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)} ` +
         `${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}`;
}

function showBackupError(title, r, backFn, retryFn) {
  const stage = r && r.stage ? `失败阶段：${esc(r.stage)}<br>` : '';
  const snap = r && r.snapshot
    ? `<br>已保留恢复前快照：<code>${esc(r.snapshot)}</code>` : '';
  openLibModal(title, `<div class="hint">${stage}${esc((r && r.error) || '未知错误')}${snap}</div>
    <div class="btn-row">
      ${retryFn ? `<button class="btn accent" onclick="${retryFn}">🔄 重新对比预览</button>` : ''}
      <button class="btn ghost" onclick="${backFn}">↩ 返回备份与恢复</button>
      <button class="btn ghost" onclick="closeLibModal()">关闭</button>
    </div>`);
}

window.doBackup = async function () {
  const old = _backupJobs.backup;
  if (bkJobActive(old)) { bkResumeJob('backup'); return; }
  const btn = $('#dbk-backup-btn');
  const host = $('#dbk-backup-progress');
  const job = { state: 'running', stage: BK_BACKUP_STAGES[0],
                stages: BK_BACKUP_STAGES, stage_index: 0,
                result: null, error: null, error_stage: null, transient: null,
                startedAt: Date.now(), shown: false };
  _backupJobs.backup = job;
  if (btn) { btn.disabled = true; btn.textContent = '备份中…'; }
  if (host) { host.style.display = 'none'; host.dataset.sig = ''; }
  const showTimer = setTimeout(() => {
    job.shown = true;
    if (host) { host.style.display = ''; bkRenderBackupProgress(); }
  }, BK_PROGRESS_DELAY);
  try {
    const jid = await bkStartJob('backup', {});
    job.id = jid;
    const onState = st => {
      Object.assign(job, st);
      job.stages = st.stages || BK_BACKUP_STAGES;
      if ((st.state === 'running' || st.state === 'unknown') && job.shown) {
        bkRenderBackupProgress();
      }
    };
    const onTransient = t => {
      job.transient = t;
      if (job.shown) bkRenderBackupProgress();
    };
    job._resume = () => bkWatchJob(job, jid, onState, onTransient);
    await job._resume();
  } catch (e) {
    job.state = 'error';
    job.error = e.message || '备份失败';
  }
  clearTimeout(showTimer);
  if (host && (job.shown || job.state !== 'ok')) {
    host.style.display = ''; bkRenderBackupProgress();
  }
  if (btn) {
    if (job.state === 'unknown') {
      btn.disabled = true; btn.textContent = '状态未知';
    } else {
      btn.disabled = false; btn.textContent = '💾 立即备份数据库';
    }
  }
  if (job.state === 'ok') {
    const r = job.result || {};
    toast('备份完成：' + (r.name || ''), 'ok');
    if (_backupView.mode === 'center') await bkReloadDbList();
  }
};

// DB 对比: 当前库 vs 备份 (同 ID 的页/信息/标签也计入); 确认令牌绑定预览状态
window.compareDbBackup = async function (name) {
  if (bkJobActive(_backupJobs.compare) && _backupJobs.compare.name === name) {
    bkResumeJob('compare');
    return;
  }
  const seq = ++_backupCenter.seq;
  _backupView = { mode: 'compare', name, highlight: '' };
  openLibModal('🔀 对比数据库备份 · ' + esc(name), `
    <div id="dbk-compare-progress"></div>
    <div id="dbk-compare-body"><div class="hint">所选备份：<code>${esc(name)}</code><br>
      正在读取差异…</div></div>`, { lg: true });
  const host = $('#dbk-compare-progress');
  if (host) host.style.display = 'none';
  const job = { name, state: 'running', stage: '校验备份',
                stages: ['校验备份', '核对差异'], stage_index: 0,
                transient: null, result: null, error: null, error_stage: null,
                startedAt: Date.now(), shown: false };
  _backupJobs.compare = job;
  const showTimer = setTimeout(() => {
    if (seq !== _backupCenter.seq || !host) return;
    job.shown = true;
    host.style.display = '';
    bkRenderProgress(host, { mode: 'flow', text: job.stage || '校验备份' });
  }, BK_PROGRESS_DELAY);
  const hideHost = () => {
    clearTimeout(showTimer);
    if (host) { host.style.display = 'none'; host.innerHTML = ''; host.dataset.sig = ''; }
  };
  try {
    const jid = await bkStartJob('compare', { name });
    job.id = jid;
    const onState = st => {
      Object.assign(job, st);
      if (seq !== _backupCenter.seq) return;
      if (st.state === 'running' || st.state === 'retrying') {
        if (host) {
          job.shown = true;
          host.style.display = '';
          bkRenderProgress(host, { mode: 'flow', text: st.stage || '核对差异',
            note: bkTransientNote(job) });
        }
        return;
      }
      if (st.state === 'unknown') {
        job.shown = true;
        if (host) {
          host.style.display = '';
          bkRenderProgress(host, { mode: 'none', text: '对比状态未知',
            note: bkTransientNote(job), actions: bkUnknownActions('compare') });
        }
        return;
      }
      hideHost();
      if (st.state === 'ok') bkRenderCompareResult(name, st.result || {});
      else bkRenderCompareError(name, st);
    };
    const onTransient = t => {
      job.transient = t;
      if (seq !== _backupCenter.seq) return;
      if (host) {
        job.shown = true;
        host.style.display = '';
        bkRenderProgress(host, { mode: 'flow', text: job.stage || '核对差异',
          note: bkTransientNote(job) });
      }
    };
    job._resume = () => bkWatchJob(job, jid, onState, onTransient);
    await job._resume();
  } catch (e) {
    hideHost();
    if (seq === _backupCenter.seq) {
      bkRenderCompareError(name, { state: 'error', error: e.message || '对比失败' });
    }
  }
};

function bkRenderCompareResult(name, r) {
  const d = r.diff || {};
  const list = (arr) => (arr || []).slice(0, 20).map(x => esc(x)).join('、') || '无';
  const loss = !!(r.will_overwrite_current || r.will_lose_current);
  const otherRows = Object.entries(d.other_tables || {})
    .filter(([, v]) => v && v.current !== v.backup)
    .map(([k, v]) => `${esc(k)}：当前 ${v.current == null ? '?' : v.current} → 备份 ${v.backup == null ? '?' : v.backup}`)
    .join('<br>');
  const body = `<div class="hint">当前：${r.current_counts.artworks} 作品 / ${r.current_counts.pages_done} 图 / ${r.current_counts.authors} 作者<br>
      备份实际：${r.counts.artworks} 作品 / ${r.counts.pages_done} 图 / ${r.counts.authors} 作者<br>
      清单时间：${esc((r.manifest || {}).created_at || '—')}
      ${r.manifest_matches === false ? '<br>⚠ 清单计数与备份库实际数量不一致，以上以备份库实数为准' : ''}</div>
    <h4>同 ID 记录也会被整库恢复覆盖</h4>
    <div class="hint">
      恢复会新增/改回图片页：${list(d.pages_added_in_backup)}<br>
      恢复会移除当前独有的图片页：${list(d.pages_removed_by_restore)}<br>
      内容/状态不同的图片页：${list(d.pages_changed)}<br>
      作品信息不同的作品：${list(d.artworks_changed)}<br>
      作者信息不同的作者：${list(d.authors_changed)}<br>
      标签关联：备份新增 ${Number(d.tags_added_in_backup) || 0} 条，恢复会移除当前 ${Number(d.tags_removed_by_restore) || 0} 条<br>
      其他用户数据：${otherRows || '无变化'}
    </div>
    <h4>整条新增/移除</h4>
    <div class="hint">备份独有（恢复后会回来）：作者 ${list(d.backup_only_authors)}；作品 ${list(d.backup_only_artworks)}<br>
      当前独有（恢复后会被移除）：作者 ${list(d.current_only_authors)}；作品 ${list(d.current_only_artworks)}</div>
    ${loss ? `<label class="hint"><input type="checkbox" id="db-accept-loss">
      我已看清覆盖范围，接受覆盖当前独有数据并恢复</label>` : ''}
    <div id="dbk-restore-progress"></div>
    <div class="btn-row" id="dbk-restore-actions">
      <button class="btn ghost" onclick="openBackupCenter()">‹ 返回备份与恢复</button>
      <button class="btn accent" id="dbk-restore-btn" onclick="restoreDbBackup('${esc(name)}', ${loss
        ? "document.getElementById('db-accept-loss').checked" : 'false'}, '${esc(r.preview_token || '')}')">💾 确认恢复</button>
      <button class="btn ghost" onclick="closeLibModal()">关闭</button>
    </div>`;
  const host = $('#dbk-compare-body');
  if (host) host.innerHTML = body;
}

function bkRenderCompareError(name, st) {
  const body = `<div class="hint">所选备份：<code>${esc(name)}</code><br>
    失败阶段：${esc(st.error_stage || st.stage || '对比')}<br>
    ${esc(st.error || '对比失败')}</div>
    <div class="btn-row">
      <button class="btn accent" onclick="compareDbBackup('${esc(name)}')">🔄 重新对比预览</button>
      <button class="btn ghost" onclick="openBackupCenter()">‹ 返回备份与恢复</button>
      <button class="btn ghost" onclick="closeLibModal()">关闭</button>
    </div>`;
  const host = $('#dbk-compare-body');
  if (host) host.innerHTML = body;
}

function bkRenderRestoreProgress() {
  const host = $('#dbk-restore-progress');
  if (!host) return;
  const j = _backupJobs.restore;
  if (!j) { host.innerHTML = ''; host.dataset.sig = ''; return; }
  const stages = j.stages || BK_RESTORE_STAGES;
  const idx = Number.isInteger(j.stage_index) ? j.stage_index
    : (bkStageIndex(stages, j.stage) >= 0 ? bkStageIndex(stages, j.stage) : 0);
  const note = bkTransientNote(j);
  if (j.state === 'running' || j.state === 'retrying') {
    const rollback = /回滚/.test(j.stage || '');
    const rbText = ['已回滚', '回滚失败'].includes(j.stage) ? j.stage : BK_ROLLBACK_TEXT;
    bkRenderProgress(host, { mode: 'segments', stages, stageIndex: idx,
      failedIndex: rollback ? idx : -1, running: !rollback,
      kind: rollback ? 'err' : '', rollback: j.stage === BK_ROLLBACK_TEXT,
      text: rollback ? rbText : (j.stage || '正在恢复数据库'), note,
      actions: j.snapshot
        ? `<button class="btn ghost" onclick="bkLocateSnapshot('${esc(j.snapshot)}')">📍 定位恢复前快照</button>` : '' });
  } else if (j.state === 'unknown') {
    bkRenderProgress(host, { mode: 'segments', stages, stageIndex: idx,
      running: false, text: '数据库恢复状态未知', note,
      actions: bkUnknownActions('restore') });
  } else if (j.state === 'ok') {
    bkRenderProgress(host, { mode: 'segments', stages, stageIndex: stages.length,
      kind: 'ok', text: '数据库恢复完成' });
  } else {
    const rolled = j.rolled_back;
    const fidx = Number.isInteger(j.failed_index) ? j.failed_index : idx;
    const snap = j.snapshot ? ` · 快照：${j.snapshot}` : '';
    const err = j.error ? `：${j.error.split('\n')[0]}` : '';
    bkRenderProgress(host, { mode: 'segments', stages, stageIndex: fidx,
      failedIndex: fidx, running: false, kind: 'err',
      text: rolled ? `恢复失败，已回滚${snap}`
        : `恢复失败（${j.error_stage || j.stage || '失败'}）${err}${snap}`,
      note,
      actions: j.snapshot
        ? `<button class="btn ghost" onclick="bkLocateSnapshot('${esc(j.snapshot)}')">📍 定位恢复前快照</button>` : '' });
  }
}

window.restoreDbBackup = async function (name, acceptLoss, token) {
  if (!token) { await compareDbBackup(name); return; }
  if (bkJobActive(_backupJobs.restore)) { bkResumeJob('restore'); return; }
  if (!confirm('确认恢复数据库？恢复前会自动保存一份唯一快照，可在备份列表里找到。')) return;
  _backupView = { mode: 'restore', name, highlight: '' };
  const btn = $('#dbk-restore-btn');
  const host = $('#dbk-restore-progress');
  const job = { state: 'running', stage: BK_RESTORE_STAGES[0],
                stages: BK_RESTORE_STAGES, stage_index: 0,
                result: null, error: null, error_stage: null, snapshot: null,
                rolled_back: false, rollback_error: null, transient: null,
                startedAt: Date.now(), shown: false };
  _backupJobs.restore = job;
  if (btn) { btn.disabled = true; btn.textContent = '恢复中…'; }
  if (host) { host.style.display = 'none'; host.dataset.sig = ''; }
  const showTimer = setTimeout(() => {
    job.shown = true;
    if (host) { host.style.display = ''; bkRenderRestoreProgress(); }
  }, BK_PROGRESS_DELAY);
  try {
    const jid = await bkStartJob('restore', {
      name, confirm_accept_loss: !!acceptLoss, preview_token: token,
    });
    job.id = jid;
    const onState = st => {
      Object.assign(job, st);
      job.stages = st.stages || BK_RESTORE_STAGES;
      if ((st.state === 'running' || st.state === 'unknown') && job.shown) {
        bkRenderRestoreProgress();
      }
    };
    const onTransient = t => {
      job.transient = t;
      if (job.shown) bkRenderRestoreProgress();
    };
    job._resume = () => bkWatchJob(job, jid, onState, onTransient);
    await job._resume();
  } catch (e) {
    job.state = 'error';
    job.error = e.message || '恢复失败';
  }
  clearTimeout(showTimer);
  if (host && (job.shown || job.state !== 'ok')) {
    host.style.display = ''; bkRenderRestoreProgress();
  }
  if (job.state === 'ok') {
    const r = job.result || {};
    loadStats(); loadLibrary(); loadLibFacets();
    const actions = $('#dbk-restore-actions');
    if (actions) {
      actions.innerHTML = `<button class="btn ghost" onclick="bkLocateSnapshot('${esc(r.snapshot || '')}')">📍 定位恢复前快照</button>
        <button class="btn ghost" onclick="closeLibModal()">关闭</button>`;
    }
    toast('已恢复数据库；恢复前快照：' + (r.snapshot || '已保存'), 'ok');
  } else if (job.state === 'unknown') {
    const actions = $('#dbk-restore-actions');
    if (actions) {
      actions.innerHTML = `<button class="btn accent" onclick="bkResumeJob('restore')">🔄 查询状态</button>
        <button class="btn ghost" onclick="openBackupCenter()">‹ 返回备份与恢复</button>
        <button class="btn ghost" onclick="closeLibModal()">关闭</button>`;
    }
  } else {
    const actions = $('#dbk-restore-actions');
    if (actions) {
      const retry = job.error_stage === '确认已失效'
        ? `<button class="btn accent" onclick="compareDbBackup('${esc(name)}')">🔄 重新对比预览</button>` : '';
      actions.innerHTML = `${retry}
        <button class="btn ghost" onclick="openBackupCenter()">‹ 返回备份与恢复</button>
        <button class="btn ghost" onclick="closeLibModal()">关闭</button>`;
    }
    if (!host) toast('数据库恢复失败：' + (job.error || '未知错误'), 'err');
  }
};

window.saveAsDbBackup = async function (name) {
  if (bkJobActive(_backupJobs.saveAs)) { bkResumeJob('saveAs'); return; }
  const dir = prompt('另存到哪个文件夹？请输入绝对路径（例如 F:\\备份\\vixiq）', '');
  if (!dir || !dir.trim()) return;
  const items = (_backupCenter.db || {}).items || [];
  const idx = items.findIndex(x => x.name === name);
  if (idx < 0) return;
  const btn = $('#dbk-save-' + idx);
  if (btn) btn.disabled = true;
  const job = { name, dest: dir.trim(), state: 'running', stage: '正在复制备份',
                done: 0, total: 0, startedAt: Date.now(), shown: false,
                result: null, error: null, transient: null };
  _backupJobs.saveAs = job;
  const showTimer = setTimeout(() => {
    job.shown = true;
    bkRenderSaveAsProgress();
  }, BK_PROGRESS_DELAY);
  try {
    const jid = await bkStartJob('save-as', { name, dest_dir: job.dest });
    job.id = jid;
    const onState = st => {
      Object.assign(job, st);
      if ((st.state === 'running' || st.state === 'unknown') && job.shown) {
        bkRenderSaveAsProgress();
      }
    };
    const onTransient = t => {
      job.transient = t;
      if (job.shown) bkRenderSaveAsProgress();
    };
    job._resume = () => bkWatchJob(job, jid, onState, onTransient);
    await job._resume();
  } catch (e) {
    job.state = 'error';
    job.error = e.message || '另存失败';
  }
  clearTimeout(showTimer);
  job.shown = true;
  bkRenderSaveAsProgress();
  if (btn) btn.disabled = false;
  if (job.state === 'ok') {
    const r = job.result || {};
    toast('已另存到 ' + (r.path || job.dest), 'ok');
  } else if (job.state === 'unknown') {
    toast('另存状态未知，可点「查询状态」继续确认', 'err');
  } else {
    toast('另存失败: ' + (job.error || '未知错误'), 'err');
  }
};

async function deleteDbBackup(name) {
  if (!confirm('删除这个数据库备份？只删这份 zip，不影响当前数据库。')) return;
  try {
    const r = await api('/api/library/db-backup/delete', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
    if (r.status !== 'ok') throw new Error(r.error || '失败');
    toast('备份已删除', 'ok');
    if (_backupView.mode === 'center') await bkReloadDbList();
    else openBackupCenter();
  } catch (e) { toast('删除失败: ' + e.message, 'err'); }
}
window.deleteDbBackup = deleteDbBackup;

// 对比视图: 左=旧备份(.bak), 右=当前文件; 看完可恢复或删除。
// 安全模式: 只有「可靠归属 + 明确全年龄」才加载真实图片; R18 / 分级未知 /
// 归属无法确认一律用占位图 —— 在产生图片请求前就判定, 不把真实 URL 交给 <img>。
function compareBackup(it) {
  const oldUrl = safeThumb('/api/library/backup-img?rel=' + encodeURIComponent(it.rel), it);
  const newUrl = safeThumb('/api/local-img?p=' + encodeURIComponent(it.orig_rel), it);
  const masked = safemode && !(it && it.is_r18 === 0);
  const stamp = it.mtime ? new Date(it.mtime * 1000).toLocaleString('zh-CN') : '';
  openLibModal('🔀 对比备份 · ' + esc(it.orig_name),
    `<div class="bk-compare">
       <div class="bk-side">
         <div class="bk-label">🕒 所选旧版本${it.kind === 'version'
           ? '（切换前保留 · ' + esc(fmtBakVersion(it.version)) + '）' : '（.bak）'}</div>
         <img class="bk-img" src="${oldUrl}" alt="旧版本" onerror="this.parentNode.innerHTML+='<div class=hint>旧版本不可读</div>'">
       </div>
       <div class="bk-side">
         <div class="bk-label">📄 当前文件</div>
         <img class="bk-img" src="${newUrl}" alt="当前" onerror="this.parentNode.innerHTML+='<div class=hint>当前文件缺失</div>'">
       </div>
     </div>
     <div class="hint">${esc(it.orig_name)} · ${fmtSize(it.size)}${stamp ? ' · ' + stamp : ''}${masked ? ' · 安全模式：R18 或分级未知，已用占位图；文件名/大小/时间仍可查看。' : ''}</div>
     <div id="bak-switch-progress"></div>
     <div class="btn-row" id="bak-switch-actions">
       <button class="btn ghost" onclick="openBackupCenter()">‹ 返回备份与恢复</button>
       <button class="btn accent" id="bak-switch-btn" onclick="restoreBackup('${esc(it.rel)}')">↩ 切换到此版本</button>
       <button class="btn danger" onclick="deleteBackup('${esc(it.rel)}')">🗑️ 删除此版本</button>
       <button class="btn ghost" onclick="closeLibModal()">关闭</button>
     </div>`);
}

async function restoreBackup(rel) {
  if (bkJobActive(_backupJobs.image)) { bkResumeJob('image'); return; }
  if (!confirm('切换原图旧版本：会先把当前文件保存为可返回的版本，再用所选旧版本替换。确认切换？')) return;
  const btn = $('#bak-switch-btn');
  const host = $('#bak-switch-progress');
  if (btn) { btn.disabled = true; btn.textContent = '切换中…'; }
  if (host) { host.style.display = 'none'; host.dataset.sig = ''; }
  const job = { state: 'running', stage: '保存当前版本',
                stages: ['保存当前版本', '切换所选旧图'], stageIndex: 0,
                result: null, error: null, error_stage: null, transient: null,
                startedAt: Date.now(), shown: false };
  _backupJobs.image = job;
  const showTimer = setTimeout(() => {
    job.shown = true;
    if (host) {
      host.style.display = '';
      bkRenderProgress(host, { mode: 'flow', text: job.stage || '切换中' });
    }
  }, BK_PROGRESS_DELAY);
  try {
    const jid = await bkStartJob('restore-image', { rel });
    job.id = jid;
    const onState = st => {
      Object.assign(job, st);
      job.stages = st.stages || job.stages;
      const idx = bkStageIndex(job.stages, st.stage);
      if (idx >= 0) job.stageIndex = idx;
      if ((st.state === 'running' || st.state === 'unknown') && job.shown && host) {
        bkRenderProgress(host, { mode: st.state === 'unknown' ? 'none' : 'flow',
          text: st.state === 'unknown' ? '切换状态未知' : (st.stage || '切换中'),
          note: bkTransientNote(job),
          actions: st.state === 'unknown' ? bkUnknownActions('image') : '' });
      }
    };
    const onTransient = t => {
      job.transient = t;
      if (job.shown && host) {
        bkRenderProgress(host, { mode: 'flow', text: job.stage || '切换中',
          note: bkTransientNote(job) });
      }
    };
    job._resume = () => bkWatchJob(job, jid, onState, onTransient);
    await job._resume();
  } catch (e) {
    job.state = 'error';
    job.error = e.message || '切换失败';
  }
  clearTimeout(showTimer);
  if (job.state === 'ok') {
    if (host) { host.style.display = 'none'; }
    toast('已切换旧版本；当前版本已保留，可随时切回', 'ok');
    loadLibrary();
    openBackupCenter();
  } else if (job.state === 'unknown') {
    if (host) {
      host.style.display = '';
      bkRenderProgress(host, { mode: 'none', text: '切换状态未知',
        note: bkTransientNote(job), actions: bkUnknownActions('image') });
    } else {
      toast('切换状态未知，可回备份中心再次查询', 'err');
    }
    if (btn) { btn.disabled = false; btn.textContent = '↩ 切换到此版本'; }
  } else {
    if (host) {
      host.style.display = '';
      bkRenderProgress(host, { mode: 'none', kind: 'err',
        text: `切换失败${job.error_stage ? '（' + job.error_stage + '）' : ''}：${job.error || ''}` });
    } else {
      toast('切换失败：' + (job.error || '未知错误'), 'err');
    }
    if (btn) { btn.disabled = false; btn.textContent = '↩ 切换到此版本'; }
  }
}

async function deleteBackup(rel) {
  if (!confirm('删除备份：备份文件将被删除（保留当前文件）。确认删除？')) return;
  try {
    const r = await api('/api/library/backup/delete', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rel }) });
    if (r.status !== 'ok') throw new Error(r.error || '失败');
    toast('备份已删除', 'ok');
    openBackupCenter();
  } catch (e) { toast('删除失败: ' + e.message, 'err'); }
}

// 作者输入解析: 「名字_ID」→ pixiv 作者; 纯数字 → pixiv ID; 其他 → 交给后端查重。
// pickedId: 从下拉里点选的作者 ID（优先用，避免同名作者按名字取错）。
// 手打名字不再在前端按名字自动匹配 —— 同名可能是不同人，必须让后端返回候选、用户确认。
function resolveAuthorInput(text, pickedId) {
  const raw = String(text || '').trim();
  if (!raw) return {};
  if (pickedId) return { author_id: String(pickedId) };
  const m = raw.match(/^(.+?)_(\d+)$/);
  if (m) return { author_name: m[1].trim(), author_id: m[2] };
  if (/^\d+$/.test(raw)) return { author_id: raw };
  return { author_name: raw };
}

async function openLibEdit(aid) {
  let w;
  const items = $('#lib-result')._lastItems || [];
  w = items.find(x => String(x.artwork_id) === String(aid));
  if (!w) {
    try { const r = await api('/api/library/search?q=' + encodeURIComponent(aid)); w = (r.items || []).find(x => String(x.artwork_id) === String(aid)); } catch (e) { /* ignore */ }
  }
  if (!facetData.authors.length) { try { await loadLibFacets(); } catch (e) { /* ignore */ } }
  const title = w ? esc(w.title || '') : '';
  const authorName = w ? esc(w.author_name || '') : '';
  const type = w ? (w.illust_type ?? 0) : 0;
  const r18 = w ? (w.is_r18 ? 1 : 0) : 0;
  const source = (w && w.source) || 'pixiv';
  const tags = w && w.tags ? w.tags.map(t => esc(t)) : [];
  openLibModal(`✏️ 编辑作品 ${esc(aid)}`, `
    <div class="modal-field"><label>标题</label><input id="lib-e-title" type="text" value="${title}" placeholder="作品标题"></div>
    <div class="modal-field"><label>作者</label><div class="combo-wrap">
      <input id="lib-e-author" type="text" value="${authorName}" autocomplete="off"
        placeholder="已知作者填「作者名_作者ID」或纯数字ID；其他来源直接填名字；留空=不修改">
      <div class="combo-list" id="lib-e-author-combo"></div></div>
      <div class="btn-row" style="margin-top:6px">
        <button class="btn ghost" id="lib-e-author-lookup"
          onclick="pixivLookupAuthor('${esc(aid)}')">🔍 联网查 pixiv 作者 ID</button>
      </div>
      <div class="hint">库里已有的作者 → 输入关键词选提示即可；<b>pixiv 作者</b> → 用「作者名_作者ID」或纯数字 ID（不确定 ID 就点上面 🔍 联网查）；
        <b>其他来源</b>（X/推特/未知画师）→ 只填名字，会建一个「自定义作者」（不参与 pixiv 联网核对）。</div>
    </div>
    <div class="modal-field"><label>类型</label>
      <select id="lib-e-type"><option value="0" ${type===0?'selected':''}>插画</option><option value="1" ${type===1?'selected':''}>漫画</option><option value="2" ${type===2?'selected':''}>动图</option></select></div>
    <div class="modal-field"><label>R18</label>
      <select id="lib-e-r18"><option value="0" ${r18===0?'selected':''}>否</option><option value="1" ${r18===1?'selected':''}>是</option></select></div>
    <div class="modal-field"><label>来源</label>
      <select id="lib-e-source">${sourceOptions(source)}</select></div>
    <div class="modal-field"><label>来源 URL</label>
      <input id="lib-e-url" type="url" value="${w ? esc(w.source_url || '') : ''}"
        placeholder="来源页链接（pixiv / twitter / bilibili / ggac / danbooru…），留空清除"></div>
    <div class="modal-field"><label>标签</label>
      <div class="tag-editor" id="lib-tag-editor">
        ${tags.length ? tags.map(t => `<span class="tag big">${t} <button class="tag-x" onclick="libRemoveTag(this)">✕</button></span>`).join('') : '<div class="hint" id="lib-tags-empty">暂无标签，在下方添加。</div>'}
      </div>
      <div class="combo-wrap"><input id="lib-tag-input" type="text" placeholder="输入标签关键词, 回车添加, 点选提示" autocomplete="off">
        <div class="combo-list" id="lib-tag-combo"></div></div></div>
    <div class="hint" style="margin-top:4px">
      ${w && w.deleted
        ? `<span class="tag deleted">🗑️ 原作品已失效</span> 作品页在 pixiv 已确认不存在（联网补全时 404 自动记录）。
           <button class="btn ghost" style="padding:2px 8px;font-size:11px;margin-left:6px"
                   onclick="setDeletedFlag('${esc(aid)}', false)">♻ 撤销失效标记</button>`
        : (aid && /^\d+$/.test(aid)
            ? `<span class="hint">作品页失效（pixiv 404）会在联网补全时自动记录；若确认页已不存在，也可
                 <button class="btn ghost" style="padding:2px 8px;font-size:11px"
                         onclick="setDeletedFlag('${esc(aid)}', true)">🗑️ 手动标记为已失效</button></span>`
            : '')}
    </div>
    ${/^\d+$/.test(String(aid)) ? `<div class="btn-row" style="margin-top:8px">
      <button class="btn ghost" onclick="repairOneWork('${esc(aid)}')"
        title="用 pixiv 官方源【覆盖】重下这个作品：文件损坏/丢失、或想要官方最新版时用。旧文件会自动备份为 .bak，可在「💾 备份」里对比恢复">♻ 重下修复这个作品（覆盖本地）</button>
    </div>` : ''}
    <div class="modal-actions">
      <button class="btn accent" onclick="saveLibEdit('${esc(aid)}')">💾 保存</button>
      <button class="btn ghost" onclick="closeLibModal()">取消</button>
    </div>`);
  $('#lib-e-source').dataset.prev = source;
  $('#lib-e-source').addEventListener('change', e => onSourceCustom(e.target));
  makeEditAuthorCombo($('#lib-e-author'), $('#lib-e-author-combo'));
  makeEditTagSuggest($('#lib-tag-input'), $('#lib-tag-combo'));
  window._libEditW = w;   // 保存时判断「自定义作者 → 同名 pixiv 作者」是否需要合并
  // 本次弹窗的初始业务值: 保存时只提交真正变化的字段 (看一圈/改回原值都算没改)
  window._libEditInit = {
    title: ($('#lib-e-title').value || '').trim(),
    illust_type: parseInt($('#lib-e-type').value, 10) || 0,
    is_r18: parseInt($('#lib-e-r18').value, 10) || 0,
    source: $('#lib-e-source').value || '',
    source_url: ($('#lib-e-url') ? ($('#lib-e-url').value || '').trim() : ''),
    tags: libEditTagsNow(),
    author_id: String((w && w.author_id) || ''),
    author_name: String((w && w.author_name) || '').trim(),
  };
}

// 「作品页已失效」标记的人工纠正 (客观事实自动来自 404; 这里给一条纠错路径)
window.setDeletedFlag = async function (aid, deleted) {
  try {
    const r = await api('/api/library/deleted-flag', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ artwork_id: aid, deleted: !!deleted }) });
    toast(r.deleted ? '已标记为「原作品已失效」✓' : '已撤销失效标记，恢复参与联网补全 ✓', 'ok');
    loadLibrary(); loadStats(); loadLibFacets();
    closeLibModal();
  } catch (e) { toast('操作失败: ' + e.message, 'err'); }
};

// 作者只填了一个「库里没有的名字」时, 先问清楚这位是不是 pixiv 作者:
// 以前会默默建成「自定义作者」, 明明知道他是 p 站作者却没法声明。
function askIsPixivAuthor(aid, body, name) {
  window._pendingAuthorSave = { aid, body, name };
  openSrcModal('这位是 pixiv 作者吗？', `
    <div class="hint">库里还没有作者「<b>${esc(name)}</b>」。请选一种，别让它默默变成自定义作者：<br>
      · <b>是 pixiv 作者</b> → 联网查出作者 ID（作品会正确挂到 pixiv 作者名下，参与改名/存续同步）；<br>
      · <b>是其他来源</b>（X/推特/未知画师）→ 建一个自定义作者（不参与 pixiv 联网核对）。</div>
    <div class="btn-row">
      <button class="btn accent" onclick="pendingAuthorLookup()">🔍 是 pixiv 作者，联网查 ID</button>
      <button class="btn ghost" onclick="pendingAuthorSaveLocal()">建为自定义作者</button>
      <button class="btn ghost" onclick="closeSrcModal()">取消</button>
    </div>`);
}

window.pendingAuthorLookup = function () {
  const p = window._pendingAuthorSave;
  if (!p) return;
  closeSrcModal();
  pixivLookupAuthor(p.aid, p.body);
};
window.pendingAuthorSaveLocal = function () {
  const p = window._pendingAuthorSave;
  if (!p) return;
  closeSrcModal();
  doSaveLibEdit(p.aid, p.body);
};

// 🔍 联网查 pixiv 作者: 作品是纯数字 pixiv ID → 直接问作品页(HTTP 直连, 最准);
// 否则用输入框/待保存里的名字去搜 pixiv 作者, 命中即填成「作者名_作者ID」。
window.pixivLookupAuthor = async function (aid, saveBody) {
  const btn = $('#lib-e-author-lookup');
  const setBusy = (b) => {
    if (btn) { btn.disabled = b; btn.textContent = b ? '🔍 查询中…' : '🔍 联网查 pixiv 作者 ID'; }
  };
  const typed = ($('#lib-e-author') && $('#lib-e-author').value || '').trim();
  const post = (payload) => api('/api/library/pixiv-author', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload) });
  setBusy(true);
  try {
    let cands = [];
    if (/^\d+$/.test(String(aid || ''))) {
      const r1 = await post({ artwork_id: String(aid) });
      const e1 = apiErr(r1); if (e1) throw new Error(e1);
      cands = r1.candidates || [];
    }
    if (!cands.length) {
      const nm = (typed.replace(/_\d+$/, '') || (window._pendingAuthorSave || {}).name || '').trim();
      if (!nm || /^\d+$/.test(nm)) {
        toast('请先在「作者」里填一个名字，再点联网查 ID', 'err');
        return;
      }
      const r2 = await post({ name: nm });
      const e2 = apiErr(r2); if (e2) throw new Error(e2);
      cands = r2.candidates || [];
    }
    if (!cands.length) {
      toast('pixiv 上没搜到这个作者（名字可能不同；也可手动填「作者名_作者ID」）', 'err');
      return;
    }
    if (cands.length === 1) { applyAuthorCandidate(cands[0], aid, saveBody); return; }
    window._pixivCands = cands;
    window._pixivCandsSave = { aid, saveBody };
    openSrcModal('🔍 选择 pixiv 作者', `
      <div class="hint">找到 ${cands.length} 个候选，点「选这个」填入（会填成「作者名_作者ID」）：</div>
      <ul class="health-list">` + cands.map((c, i) => `<li>${esc(c.name || '(无名)')}
        <code>${esc(c.author_id)}</code><span class="sus-acts">
        <a class="btn ghost" href="https://www.pixiv.net/users/${esc(c.author_id)}" target="_blank" rel="noopener">主页</a>
        <button class="btn accent" onclick="pickAuthorCandidate(${i})">选这个</button></span></li>`).join('') +
      `</ul><div class="btn-row"><button class="btn ghost" onclick="closeSrcModal()">取消</button></div>`);
  } catch (e) {
    toast('联网查询失败: ' + e.message, 'err');
  } finally { setBusy(false); }
};

function applyAuthorCandidate(c, aid, saveBody) {
  if (saveBody) {
    doSaveLibEdit(aid, Object.assign({}, saveBody, {
      author_id: String(c.author_id), author_name: c.name || '' }));
    return;
  }
  const el = $('#lib-e-author');
  if (el) el.value = c.name ? `${c.name}_${c.author_id}` : String(c.author_id);
  toast(`已填入 pixiv 作者：${c.name || ''}（ID ${c.author_id}），记得点「保存」`, 'ok');
}

window.pickAuthorCandidate = function (i) {
  const c = (window._pixivCands || [])[i];
  if (!c) return;
  const ctx = window._pixivCandsSave || {};
  closeSrcModal();
  applyAuthorCandidate(c, ctx.aid, ctx.saveBody);
};

// 同名作者冲突: 后端 409 返回候选，让用户明确选「复用已有」还是「同名但另一人」。
// 这是源头防线 —— 保存时拦住，不留到作者管理里事后补救。
function askAuthorConflict(conflicts, body, retry) {
  const rows = (conflicts || []).map((c, i) =>
    `<li>${esc(c.name)} <code>${esc(c.author_id)}</code>
       <span class="tag">${c.is_pixiv ? 'pixiv' : '自定义'}</span> · ${c.count || 0} 作品
       <button class="btn accent" onclick="pickAuthorConflict(${i})">复用这个</button></li>`).join('');
  window._authorConflict = { conflicts: conflicts || [], body, retry };
  openSrcModal('同名作者已存在', `
    <div class="hint">库里已有同名作者。请确认是哪一位：</div>
    <ul class="health-list">${rows || '<li>（无候选）</li>'}</ul>
    <div class="btn-row">
      <button class="btn ghost" onclick="pickAuthorConflict(-1)">同名但确实是另一位（新建自定义作者）</button>
      <button class="btn ghost" onclick="closeSrcModal()">取消</button>
    </div>`);
}

window.pickAuthorConflict = function (i) {
  const p = window._authorConflict;
  if (!p) return;
  closeSrcModal();
  const nb = Object.assign({}, p.body);
  if (i >= 0) {
    const c = p.conflicts[i];
    nb.author_id = String(c.author_id);
    delete nb.author_name;
  } else {
    nb.force_new_author = true;   // 用户确认「同名但另一人」，后端才允许新建
  }
  p.retry(nb);
};

// 真正落库 (单独拆出来: 「保存」和「先联网确认作者再保存」两条路都走这里)
async function doSaveLibEdit(aid, body) {
  try {
    const r = await api('/api/library/update', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (r && r.status === 'conflict') {
      askAuthorConflict(r.conflicts || [], body, (nb) => doSaveLibEdit(aid, nb));
      return;
    }
    const err = apiErr(r);
    if (err) throw new Error(err);
    if (r && r.unchanged) {
      // 完整旧表单也可能走到这里: 后端过滤后确认没有业务变化
      toast('没有改动', 'ok');
      closeLibModal();
      return;
    }
    const outAid = String(r.author_id || body.author_id || '');
    const isPixiv = /^\d+$/.test(outAid);
    if (r.merged) {
      const m = r.merged;
      toast(`已合并作者 ✓ 迁移 ${m.artworks || 0} 个作品`
        + (m.folder_renamed ? '，文件夹已改名' : '')
        + (m.files_gathered ? `，${m.files_gathered} 个文件已归位` : ''), 'ok');
    } else if (r.files_gathered) {
      toast(`已保存 ✓ 文件已归位 ${r.files_gathered} 个`, 'ok');
    } else if (r.name) {
      toast(`已保存 ✓（作者：${r.name}${isPixiv ? ' · pixiv ' + outAid : ' · 自定义作者'}）`, 'ok');
    } else if (isPixiv) {
      // 只关联了 ID、名字还没拿到: 说清楚去哪补, 别让用户以为"没生效"
      toast(`已保存 ✓ 已关联 pixiv 作者 ID ${outAid}（名字会在体检「④ 联网补元数据」时自动补上）`, 'ok');
    } else {
      toast('已保存 ✓', 'ok');
    }
    closeSrcModal();
    closeLibModal();
    loadLibrary(); loadLibFacets();
    // 记下"刚改过这个作品" → 右下角 🔄 按钮就能只针对它做定向核对
    setLastAction('work', [aid], `刚编辑的作品 #${aid}`);
  } catch (e) { toast('保存失败: ' + e.message, 'err'); }
}

// 编辑作品: 只提交实际改动 (带 artwork_id + 实际修改项)
function libEditTagsNow() {
  return $$('#lib-tag-editor .tag.big')
    .map(t => ((t.childNodes[0] && t.childNodes[0].textContent) || '').trim())
    .filter(Boolean);
}

function libEditTagSet(tags) {
  return Array.from(new Set(
    (tags || []).map(t => String(t || '').trim()).filter(Boolean))).sort();
}

function libEditTagsEqual(a, b) {
  const x = libEditTagSet(a), y = libEditTagSet(b);
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

// 作者输入是否真的换了身份/姓名; 本地作者以库内姓名为准, 只改输入框文字不算改名。
function libEditAuthorChanged(auth, init) {
  if (!init) return !!(auth && (auth.author_id || auth.author_name));
  const curId = String(init.author_id || '');
  const curName = String(init.author_name || '').trim().toLowerCase();
  const aid = String((auth && auth.author_id) || '').trim();
  const aname = String((auth && auth.author_name) || '').trim().toLowerCase();
  if (!aid && !aname) return false;             // 留空 = 不修改
  if (aid) {
    if (!curId || aid !== curId) return true;
    if (!/^\d+$/.test(curId)) return false;     // 本地作者: 以 authors 表姓名为准
    if (!aname) return false;
    return aname !== curName;
  }
  return aname !== curName;
}

function collectLibEditChanges(aid) {
  const init = window._libEditInit || null;
  const cur = {
    title: ($('#lib-e-title').value || '').trim(),
    illust_type: parseInt($('#lib-e-type').value, 10),
    is_r18: parseInt($('#lib-e-r18').value, 10),
    source: $('#lib-e-source').value || '',
    source_url: ($('#lib-e-url') ? ($('#lib-e-url').value || '').trim() : ''),
    tags: libEditTagsNow(),
  };
  const auth = resolveAuthorInput(
    $('#lib-e-author').value, $('#lib-e-author').dataset.authorId);
  const body = { artwork_id: aid };
  const changed = [];
  if (!init || cur.title !== String(init.title || '').trim()) {
    body.title = cur.title; changed.push('title');
  }
  const initType = init ? Number(init.illust_type || 0) : 0;
  if (!init || cur.illust_type !== initType) {
    body.illust_type = cur.illust_type; changed.push('illust_type');
  }
  const initR18 = init ? Number(init.is_r18 || 0) : 0;
  if (!init || cur.is_r18 !== initR18) {
    body.is_r18 = cur.is_r18; changed.push('is_r18');
  }
  if (!init || cur.source !== String(init.source || '')) {
    body.source = cur.source; changed.push('source');
  }
  if (!init || cur.source_url !== String(init.source_url || '').trim()) {
    body.source_url = cur.source_url; changed.push('source_url');
  }
  if (!init || !libEditTagsEqual(cur.tags, init.tags)) {
    body.tags = Array.from(new Set(cur.tags)); changed.push('tags');
  }
  const authChanged = libEditAuthorChanged(auth, init);
  if (authChanged) {
    Object.assign(body, auth);
    changed.push('author');
  }
  return { body, auth, authChanged, changed, hasChanges: changed.length > 0 };
}

async function saveLibEdit(aid) {
  const edit = collectLibEditChanges(aid);
  if (!edit.hasChanges) { toast('没有改动', 'ok'); return; }
  const body = edit.body;
  const auth = edit.auth;
  if (edit.authChanged) {
    // 从自定义作者切到同名的 pixiv 作者 → 先问"是不是同一个人"，别静默留下两个身份
    const mergeFrom = sameNameLocalAuthor(window._libEditW, auth);
    if (mergeFrom) { askAuthorMerge(aid, body, mergeFrom); return; }
    // 只写了一个库里没有的名字 → 先问"这位是 pixiv 作者吗", 别默默建成自定义作者
    if (auth.author_name && !auth.author_id) {
      const nm = String(auth.author_name).toLowerCase();
      const known = (facetData.authors || [])
        .some(a => String(a.name || '').toLowerCase() === nm);
      if (!known) { askIsPixivAuthor(aid, body, auth.author_name); return; }
    }
  }
  await doSaveLibEdit(aid, body);
}

// 当前作品挂在自定义作者下，而新选的是同名的 pixiv 作者 → 返回自定义作者 ID。
// 同名不等于同一人，所以只负责"发现"，合并必须用户点确认。
function sameNameLocalAuthor(w, auth) {
  if (!w || !auth || !auth.author_id) return '';
  const target = String(auth.author_id);
  if (!/^\d+$/.test(target)) return '';
  const cur = String(w.author_id || '');
  if (!cur || /^\d+$/.test(cur)) return '';
  const curA = (facetData.authors || []).find(a => String(a.author_id) === cur);
  if (!curA) return '';
  const tgtA = (facetData.authors || []).find(a => String(a.author_id) === target);
  const curName = String(curA.name || '').trim().toLowerCase();
  const tgtName = String((tgtA && tgtA.name) || auth.author_name || '').trim().toLowerCase();
  return (curName && curName === tgtName) ? cur : '';
}

function askAuthorMerge(aid, body, mergeFrom) {
  const curA = (facetData.authors || []).find(a => String(a.author_id) === mergeFrom) || {};
  const tgtA = (facetData.authors || []).find(a => String(a.author_id) === String(body.author_id)) || {};
  window._pendingAuthorMerge = { aid, body, mergeFrom };
  openSrcModal('作者身份合并', `
    <div class="hint">当前作品挂在自定义作者「<b>${esc(curA.name || mergeFrom)}</b>」下，
      新选的是同名 pixiv 作者「<b>${esc(tgtA.name || body.author_id)}</b>」。<br>
      · <b>是同一人</b> → 合并：自定义作者名下所有作品、曾用名和链接迁到 pixiv 作者，磁盘文件夹一起改名；<br>
      · <b>不是同一人</b> → 只改这一张图，不合并。</div>
    <div class="btn-row">
      <button class="btn accent" onclick="confirmAuthorMerge()">🔗 是同一人，合并</button>
      <button class="btn ghost" onclick="confirmAuthorMergeNo()">只改这张，不合并</button>
      <button class="btn ghost" onclick="closeSrcModal()">取消</button>
    </div>`);
}

window.confirmAuthorMerge = function () {
  const p = window._pendingAuthorMerge;
  if (!p) return;
  closeSrcModal();
  doSaveLibEdit(p.aid, Object.assign({}, p.body, { merge_author_id: p.mergeFrom }));
};
window.confirmAuthorMergeNo = function () {
  const p = window._pendingAuthorMerge;
  if (!p) return;
  closeSrcModal();
  doSaveLibEdit(p.aid, p.body);
};

async function openLibTags(aid) {
  let w;
  const items = $('#lib-result')._lastItems || [];
  w = items.find(x => String(x.artwork_id) === String(aid));
  if (!w) {
    try { const r = await api('/api/library/search?q=' + encodeURIComponent(aid)); w = (r.items || []).find(x => String(x.artwork_id) === String(aid)); } catch (e) { /* ignore */ }
  }
  const tags = w && w.tags ? w.tags.map(t => esc(t)) : [];
  if (!facetData.tags.length) { try { await loadLibFacets(); } catch (e) { /* ignore */ } }
  openLibModal(`🏷️ 编辑标签 · ${esc(aid)}`, `
    <div class="tag-editor" id="lib-tag-editor">
      ${tags.length ? tags.map((t, i) => `<span class="tag big">${t} <button class="tag-x" data-i="${i}" onclick="libRemoveTag(this)">✕</button></span>`).join('') : '<div class="hint" id="lib-tags-empty">暂无标签，在下方添加。</div>'}
    </div>
    <div class="modal-field"><div class="combo-wrap">
      <input id="lib-tag-input" type="text" placeholder="输入标签关键词, 回车添加, 点选提示" autocomplete="off">
      <div class="combo-list" id="lib-tag-combo"></div></div></div>
    <div class="modal-actions">
      <button class="btn accent" onclick="saveLibTags('${esc(aid)}')">💾 保存</button>
      <button class="btn ghost" onclick="closeLibModal()">取消</button>
    </div>`);
  makeEditTagSuggest($('#lib-tag-input'), $('#lib-tag-combo'));
  $('#lib-tag-input').focus();
}

window.libAddTag = function () {
  const input = $('#lib-tag-input');
  const v = input.value.trim();
  if (!v) return;
  const editor = $('#lib-tag-editor');
  const empty = $('#lib-tags-empty');
  if (empty) empty.remove();
  const i = editor.querySelectorAll('.tag.big').length;
  editor.insertAdjacentHTML('beforeend', `<span class="tag big">${esc(v)} <button class="tag-x" data-i="${i}" onclick="libRemoveTag(this)">✕</button></span>`);
  input.value = '';
  input.focus();
};

window.libRemoveTag = function (btn) {
  btn.closest('.tag.big').remove();
};

async function saveLibTags(aid) {
  const tags = $$('#lib-tag-editor .tag.big').map(t => t.childNodes[0].textContent.trim());
  try {
    await api('/api/library/tags', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ artwork_id: aid, tags }) });
    toast('标签已保存 ✓', 'ok');
    closeLibModal(); loadLibrary(); loadLibFacets();
  } catch (e) { toast('保存失败: ' + e.message, 'err'); }
}

// ---- 兼容旧调用 (搜索框回车/按钮仍可用) ----
async function searchLibrary() { loadLibrary(); }

// 📋 重置筛选 = 恢复默认条件 (R18 回到「非 R18」)
// 排序按钮的箭头/文字分开放: 窄屏只留箭头, 无障碍名称仍完整。
function syncLibOrderButton() {
  const btn = $('#lib-f-order');
  if (!btn) return;
  const desc = libFilters.order !== 'asc';
  const arrow = btn.querySelector('.gf-arrow');
  const word = btn.querySelector('.gf-order-word');
  if (arrow) arrow.textContent = desc ? '↓' : '↑';
  if (word) word.textContent = desc ? '降序' : '升序';
  btn.setAttribute('aria-label',
    desc ? '当前为降序，切换为升序' : '当前为升序，切换为降序');
  btn.title = desc ? '当前为降序，点击切换为升序' : '当前为升序，点击切换为降序';
}

// 图库筛选栏: 桌面两行; 窄屏把标签类别和作品筛选收进「更多筛选」面板。
function initGalleryFilterLayout() {
  const bar = $('#lib-filters');
  if (!bar || bar.dataset.gfLayout === '1') return;
  bar.dataset.gfLayout = '1';
  const more = $('#lib-more-filters');
  const panel = $('#lib-more-panel');
  const facets = $('#lib-facet-controls');
  const tagCat = $('#lib-f-tagcat');
  const tagQuery = bar.querySelector('.gf-tag-query');
  const facetBand = bar.querySelector('.gf-band-facets');
  if (!more || !panel || !facets || !tagCat || !tagQuery || !facetBand) return;
  const mq = window.matchMedia('(max-width: 980px)');
  let compact = false;

  function activeFilterCount() {
    const defaults = {
      '#lib-f-type': '', '#lib-f-status': '', '#lib-f-source': '',
      '#lib-f-anomaly': '', '#lib-f-r18': '0', '#lib-f-ai': '',
    };
    let n = 0;
    Object.keys(defaults).forEach(sel => {
      const el = $(sel);
      if (el && el.value !== defaults[sel]) n += 1;
    });
    if (tagCat.value) n += 1;
    return n;
  }

  function paintMore() {
    const n = activeFilterCount();
    const open = !panel.hidden;
    const base = open ? '收起筛选' : '更多筛选';
    more.textContent = base;
    more.dataset.active = n > 0 ? 'true' : 'false';
    more.setAttribute('aria-expanded', open ? 'true' : 'false');
    more.setAttribute('aria-label', n ? `${base}，已启用 ${n} 项` : base);
  }

  function applyLayout(nextCompact) {
    compact = nextCompact;
    panel.hidden = true;
    if (compact) {
      more.hidden = false;
      panel.append(tagCat, facets);
    } else {
      more.hidden = true;
      tagQuery.insertBefore(tagCat, tagQuery.firstChild);
      facetBand.append(facets);
    }
    paintMore();
  }

  more.addEventListener('click', () => {
    if (!compact) return;
    panel.hidden = !panel.hidden;
    paintMore();
    if (!panel.hidden) {
      const first = panel.querySelector('select, input, button');
      if (first) first.focus();
    }
  });
  panel.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    panel.hidden = true;
    paintMore();
    more.focus();
  });
  bar.addEventListener('change', paintMore);
  bar.addEventListener('input', paintMore);
  mq.addEventListener('change', (e) => applyLayout(e.matches));
  window.gfPaintMoreFilters = paintMore;
  window.gfCollapseMoreFilters = () => {
    panel.hidden = true;
    paintMore();
  };
  applyLayout(mq.matches);
}

// 📋 全部作品 = 重置全部筛选 (关键字/类型/R18/作者/标签/缺元数据/排序) 回完整列表。
// 之前只是重新 loadLibrary, libFilters 里残留的作者/标签筛选清不掉, 导致"选了作者后回不去"。
async function loadLibraryRecent() {
  // 重置同时退出「仅查看该作品」特殊筛选 (否则列表仍被 only 过滤住)
  if (libOnlyAid) { libOnlyAid = null; libOnlyPrev = null; renderOnlyBanner(); _paintLibViewToggles(); }
  libFilters = { q: '', type: '', status: '', source: '', r18: '0', ai: '', author: '', tag: '', tagCategory: '', missing: false, missingMode: '', sort: 'updated', order: 'desc' };
  $('#lib-search-input').value = '';
  ['#lib-f-type', '#lib-f-status', '#lib-f-source', '#lib-f-tagcat'].forEach(sel => { $(sel).value = ''; });
  $('#lib-f-sort').value = 'updated';   // 默认排序: 按修改时间 (2026-09-16 默认)
  $('#lib-f-r18').value = '0';   // 默认非 R18
  $('#lib-f-ai').value = '';     // 默认 AI: 全部 (不隐藏任何作品)
  if (comboAuthor) comboAuthor.clear();
  if (comboTag) comboTag.clear();
  $('#lib-f-anomaly').value = '';
  syncLibOrderButton();
  if (window.gfCollapseMoreFilters) window.gfCollapseMoreFilters();
  loadLibrary();
}

// ============ ⏳ 共用耗时任务进度控件与任务跟踪 (设计稿第五节, 2026-11-24) ============
// 控件: 一个控件支持 flow=流动 / count=计数 / segments=分段充能, 可随阶段切换。
// 跟踪: 同一页面同一任务只保留一套轮询; 单次查询有超时, 中断时保留最后进度;
//       任务状态/结果先存业务记录, 只有「弹窗可见且归属匹配」才更新、关闭或替换。
// 播报: 阶段文字进 aria-live=polite 的隐藏区域 (逐张计数不进), 结果由弹窗标题播报。
const _opTracks = new Map();     // "业务:任务号" → 轮询 Promise

// ---- 弹窗归属: 后台任务只碰自己的弹窗 ----
function opClaimModal(owner) {
  const m = document.getElementById('lib-modal');
  if (m) m.dataset.opOwner = owner || '';
}
function opModalVisible() {
  const m = document.getElementById('lib-modal');
  return !!(m && m.style.display !== 'none');
}
function opModalMatches(owner) {
  const m = document.getElementById('lib-modal');
  return !!(m && m.style.display !== 'none'
            && (!owner || m.dataset.opOwner === owner));
}
// 弹窗实例号: 发起异步请求时记下, 回包后判断是否还是那次打开操作的弹窗。
function opModalSeq() {
  const m = document.getElementById('lib-modal');
  return Number((m && m.dataset.opSeq) || 0);
}
function opModalSame(seq) {
  const m = document.getElementById('lib-modal');
  return !!(m && m.style.display !== 'none'
            && String(m.dataset.opSeq || '') === String(seq));
}

// ---- 进度控件约 300ms 出现阈值: 短任务直接出结果, 不闪进度条 ----
function opRevealProgressIn(scope) {
  if (!scope || !scope.querySelectorAll) return;
  scope.querySelectorAll('.op-progress').forEach(el => {
    if (el.dataset.opReveal === '1') return;
    // 复用节点时旧一轮的显示定时器必须先清掉, 否则它会按上一轮的时间提前显示本轮
    if (el._opRevealTimer) {
      clearTimeout(el._opRevealTimer);
      el._opRevealTimer = null;
    }
    el.dataset.opReveal = '1';
    el.classList.add('op-fade-in');
    el._opRevealTimer = setTimeout(() => {
      el._opRevealTimer = null;
      if (el.isConnected) el.classList.add('op-shown');
    }, 300);
  });
}

// ---- 单次状态请求超时: 服务端长时间无响应时也能进入「查询中断」 ----
async function opFetchJson(url, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 5000);
  try {
    const resp = await fetch(url, { signal: ctrl.signal });
    let data = null;
    try {
      data = await resp.json();
    } catch (e) {
      // 响应头已到、响应体卡住/被中止: 必须抛「超时」, 不能吞成「任务查询失败」
      if (e && (e.name === 'AbortError'
                || /aborted|terminated/i.test(String(e.message || '')))) {
        throw new Error('任务查询超时');
      }
      /* 非 JSON: 保持 null */
    }
    if (!resp.ok && !data) throw new Error('HTTP ' + resp.status);
    return data;
  } catch (e) {
    // 已收到响应头、但响应体卡住时, abort 常表现为 terminated/aborted 而非 AbortError
    if (e && (e.name === 'AbortError'
              || /aborted|terminated/i.test(String(e.message || '')))) {
      throw new Error('任务查询超时');
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// 生成进度控件结构。wid 同时作为子元素 id 前缀; 可用 textId/fillId 覆盖
// (兼容历史入口已有的 imp-run-text / imp-run-fill 等 id)。
function opProgressHtml(wid, o) {
  o = o || {};
  const mode = o.mode || 'count';
  const hidden = o.hidden ? ' hidden' : '';
  const textId = o.textId || (wid + '-text');
  const fillId = o.fillId || (wid + '-fill');
  const liveId = o.liveId || (wid + '-live');
  const live = `<span class="sr-only" id="${liveId}" role="status" aria-live="polite" aria-atomic="true"></span>`;
  if (mode === 'flow') {
    return `
      <div class="op-progress${hidden}" id="${wid}">
        <div class="op-track flow"><div class="op-fill"></div></div>
        <div class="op-labels"><span id="${textId}">${esc(o.text || '')}</span></div>
        ${live}
      </div>`;
  }
  if (mode === 'segments') {
    const stages = o.stages || [];
    const segs = stages.map(() => '<div class="op-seg"></div>').join('');
    const labels = stages.map(s => `<span>${esc(s)}</span>`).join('');
    return `
      <div class="op-progress${hidden}" id="${wid}">
        <div class="op-segments" id="${wid}-segs">${segs}</div>
        <div class="op-labels" id="${wid}-labels">${labels}</div>
        ${live}
      </div>`;
  }
  return `
    <div class="op-progress${hidden}" id="${wid}">
      <div class="op-track"><div class="op-fill" id="${fillId}"></div></div>
      <div class="op-labels">${o.label ? `<span>${esc(o.label)}</span>` : ''}<span id="${textId}">${esc(o.text || '')}</span></div>
      ${live}
    </div>`;
}

// 更新进度控件。o: {mode, done, total, text, hidden, stage(读屏阶段),
//                   stages, stageIndex, failedIndex, running(segments 用)}
function opProgressPaint(wid, o) {
  o = o || {};
  const box = document.getElementById(wid);
  if (!box) return;
  if (o.hidden !== undefined) box.classList.toggle('hidden', !!o.hidden);
  if (o.stage !== undefined) {
    const live = document.getElementById(o.liveId || (wid + '-live'));
    // 只在阶段变化时写入 → 读屏按阶段播报, 不被逐张计数打断
    if (live && live.textContent !== String(o.stage || '')) {
      live.textContent = String(o.stage || '');
    }
  }
  if (o.mode === 'segments') {
    const stages = o.stages || [];
    const idx = Number.isInteger(o.stageIndex) ? o.stageIndex : -1;
    const failed = Number.isInteger(o.failedIndex) && o.failedIndex >= 0
      ? o.failedIndex : -1;
    const doneCount = failed >= 0 ? failed : idx;
    const running = o.running !== false && failed < 0;
    const sbox = document.getElementById(wid + '-segs');
    if (sbox) sbox.innerHTML = stages.map((s, i) => {
      const cls = [];
      if (i < doneCount) cls.push('done');
      if (i === failed) cls.push('failed');
      if (running && i === idx) cls.push('active');
      return `<div class="op-seg ${cls.join(' ')}" title="${esc(s)}"></div>`;
    }).join('');
    const lbox = document.getElementById(wid + '-labels');
    if (lbox) lbox.innerHTML = stages.map((s, i) =>
      `<span class="${i === idx ? 'on' : ''}${i === failed ? ' bad' : ''}">${esc(s)}</span>`).join('');
    return;
  }
  const txt = document.getElementById(o.textId || (wid + '-text'));
  if (o.mode === 'flow') {
    // 只更新阶段时保留原可见文案 (扫描文案不能被读屏 paint 清空)
    if (txt && o.text !== undefined) txt.textContent = o.text;
    return;
  }
  const total = Number(o.total || 0);
  const done = Math.max(0, Math.min(Number(o.done || 0),
    total || Number(o.done || 0)));
  const fill = document.getElementById(o.fillId || (wid + '-fill'));
  if (fill) fill.style.width =
    Math.max(0, Math.min(100, total ? done / total * 100 : 0)).toFixed(1) + '%';
  if (txt) txt.textContent = o.text || (total ? `已处理 ${done}／${total} 项` : '');
}

// 通用任务状态轮询: 单次请求超时 + 短暂错误自动重试, 连续失败或超时才抛错。
// 任务自身报错时抛出的 Error 带 job 字段, 便于业务区分「任务失败」与「查询中断」。
async function opPollJobStatus(url, jobId, onState, opts) {
  const o = opts || {};
  let errors = 0;
  const deadline = Date.now() + (o.timeoutMs || 30 * 60 * 1000);
  for (;;) {
    let job = null;
    let failMsg = '';
    try {
      job = await opFetchJson(`${url}/${jobId}`, o.requestTimeoutMs || 5000);
    } catch (e) {
      failMsg = e.message;
    }
    if (job && job.status === 'ok') {
      errors = 0;
      onState(job);
      if (job.state !== 'running') {
        if (job.state === 'error') {
          const err = new Error(job.error || o.errorText || '任务失败');
          err.job = job;
          throw err;
        }
        return job;
      }
    } else {
      // HTTP 5xx 等带 JSON 的错误响应也会走到这里 → 计入重试, 保留最后进度
      failMsg = failMsg || (job && (job.error || job.message)) || '任务查询失败';
      errors += 1;
      if (errors >= (o.retries || 5) || Date.now() > deadline) {
        throw new Error(failMsg);
      }
      await new Promise(r => setTimeout(r, 600));
      continue;
    }
    if (Date.now() > deadline) throw new Error(o.timeoutText || '任务超时');
    await new Promise(r => setTimeout(r, 250));
  }
}

// 按任务号跟踪: 同一业务同一任务只跑一套轮询 (重开入口/重复点击不会叠加请求)。
function opTrackJob(key, jobId, o) {
  const trackKey = key + ':' + jobId;
  if (_opTracks.has(trackKey)) return _opTracks.get(trackKey);
  const p = (async () => {
    try {
      const job = await opPollJobStatus(o.url, jobId, o.onState, o);
      await (o.onDone ? o.onDone(job) : null);
    } catch (e) {
      if (o.onError) o.onError(e);
    } finally {
      _opTracks.delete(trackKey);
    }
  })();
  _opTracks.set(trackKey, p);
  return p;
}

// ============ 共用进度入口 (三种接法: 普通请求 / 浏览器上传 / 后台任务) ============
// 业务只声明 key、挂载点、执行函数与展示选项；启动反馈、按钮禁用/复位、约 300ms
// 出现阈值、流动／计数切换、串行查询与超时重试、迟到回包隔离、切页接回都由这里统一处理。
// 业务层继续负责确认、锁定对象、实际计数口径、提交/回滚与结果副作用。
const _opRuns = new Map();      // key -> 当前/最近一个运行实例
let _opRunSeq = 0;

function opById(sel) {
  if (!sel) return null;
  if (typeof sel === 'object') return sel;
  const s = String(sel);
  return document.getElementById(s.charAt(0) === '#' ? s.slice(1) : s);
}

function opSessionSet(key, id) {
  try {
    if (id) sessionStorage.setItem('vixiq.op.' + key + '.task', id);
    else sessionStorage.removeItem('vixiq.op.' + key + '.task');
  } catch (e) {}
}

function opSessionGet(key) {
  try { return sessionStorage.getItem('vixiq.op.' + key + '.task') || ''; }
  catch (e) { return ''; }
}

function opWithTimeout(p, ms, text) {
  if (!ms) return Promise.resolve(p);
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(text || '请求超时')), ms);
    Promise.resolve(p).then(
      v => { clearTimeout(t); resolve(v); },
      e => { clearTimeout(t); reject(e); });
  });
}

function opRunHost(run) {
  return run && run.o.host ? opById(run.o.host) : opById('#op-progress-host');
}

function opRunEnsure(run) {
  const host = opRunHost(run);
  if (!host) return null;
  if (run.o.area) {
    const area = opById(run.o.area);
    if (area) area.classList.remove('hidden');
  }
  if (opById(run.flowId) && opById(run.countId)) {
    // 复用上一轮的节点: 每次新任务都要按本轮开始时间重新计 300ms 阈值
    if (!run.revealArmed) {
      opRunResetReveal(run);
      opRevealProgressIn(host);
      run.revealArmed = true;
    }
    return host;
  }
  host.innerHTML = opProgressHtml(run.flowId, {
      mode: 'flow', text: run.o.scanText || run.o.flowText || '正在处理…' }) +
    opProgressHtml(run.countId, {
      mode: 'count', label: run.o.label || '',
      text: `已处理 0／0 ${run.o.unit || '项'}`, hidden: true });
  run.revealArmed = true;
  opRevealProgressIn(host);
  return host;
}

function opRunCountText(run, done, total) {
  if (typeof run.o.countText === 'function') {
    try { return run.o.countText(done, total); } catch (e) {}
  }
  return `已处理 ${done}／${total} ${run.o.unit || '项'}`;
}

function opRunPaint(run, st) {
  if (!run || run.settled) return;
  if (!opRunEnsure(run)) return;   // 反馈区已关闭: 不强行画到别处
  const total = Math.max(0, Number((st && st.total) || 0));
  const done = Math.max(0, Number((st && st.done) || 0));
  const counting = total > 0;
  const stage = String((st && st.stage) || run.o.scanText || '正在处理…');
  run.last = Object.assign({}, run.last || {}, st || {}, { stage, done, total });
  opProgressPaint(run.flowId, {
    mode: 'flow', hidden: counting, stage,
    text: counting ? (run.o.label || '正在处理…') : stage,
  });
  opProgressPaint(run.countId, {
    mode: 'count', hidden: !counting, done, total,
    label: run.o.label || '', stage,
    text: opRunCountText(run, done, total),
  });
  const note = opById(run.o.note);
  if (note && run.o.noteCurrent) {
    note.textContent = (counting && st && st.current)
      ? `当前：${st.current}` : (run.o.scanText || '');
  }
}

function opRunBusy(run, busy) {
  const o = (run && run.o) || {};
  const btn = opById(o.button);
  if (btn) {
    if (busy) {
      if (!run.btnSaved) {
        run.btnSaved = true;
        run.btnText = btn.textContent;
        run.btnDisabled = !!btn.disabled;
      }
      btn.disabled = true;
      if (o.busyText) btn.textContent = o.busyText;
    } else if (run.btnSaved) {
      btn.textContent = run.btnText;
      btn.disabled = run.btnDisabled;
      run.btnSaved = false;
    }
  }
  const inputs = Array.isArray(o.inputs) ? o.inputs : (o.inputs ? [o.inputs] : []);
  inputs.forEach(sel => {
    const el = opById(sel);
    if (!el) return;
    if (busy) {
      if (el.dataset.opDisabled === undefined) {
        el.dataset.opDisabled = el.disabled ? '1' : '0';
      }
      el.disabled = true;
    } else if (el.dataset.opDisabled !== undefined) {
      el.disabled = el.dataset.opDisabled === '1';
      delete el.dataset.opDisabled;
    }
  });
}

function opRunResetReveal(run) {
  const host = opRunHost(run);
  if (!host || !host.querySelectorAll) return;
  host.querySelectorAll('.op-progress').forEach(el => {
    if (el._opRevealTimer) {
      clearTimeout(el._opRevealTimer);
      el._opRevealTimer = null;
    }
    el.classList.remove('op-fade-in', 'op-shown');
    delete el.dataset.opReveal;
  });
}

function opRunCreate(options) {
  const o = options || {};
  const key = String(o.key || 'op');
  const run = {
    key, o,
    flowId: o.flowId || (key + '-flow'),
    countId: o.countId || (key + '-count'),
    gen: ++_opRunSeq, state: 'running', settled: false,
    last: null, snapshot: null, taskId: opSessionGet(key),
    looping: false, detached: false, xhr: null,
    btnSaved: false, result: null, error: '', revealArmed: false,
  };
  run.ctl = {
    key,
    report(st) {
      if (run.settled || run.gen !== _opRunSeq) return;
      opRunPaint(run, st || {});
    },
    get state() { return run.state; },
    get result() { return run.result; },
    get error() { return run.error; },
  };
  _opRuns.set(key, run);
  opRunResetReveal(run);
  return run;
}

function opRunFinish(run, state, payload) {
  if (!run || run.settled) return;
  run.settled = true;
  run.state = state;
  run.result = payload && payload.result;
  run.error = (payload && payload.error) || '';
  run.xhr = null;
  opRunBusy(run, false);
  if (run.o.area) {
    const area = opById(run.o.area);
    if (area) area.classList.remove('hidden');
  }
  if (opById(run.flowId)) opProgressPaint(run.flowId, { mode: 'flow', hidden: true });
  if (opById(run.countId)) opProgressPaint(run.countId, { mode: 'count', hidden: true });
  // 结束即清掉本轮显示定时器: 后续复用节点时不会按旧任务的时间提前显示
  [run.flowId, run.countId].forEach(id => {
    const el = opById(id);
    if (el && el._opRevealTimer) {
      clearTimeout(el._opRevealTimer);
      el._opRevealTimer = null;
    }
  });
  const note = opById(run.o.note);
  if (note) {
    if (state === 'error') {
      note.innerHTML = typeof run.o.errorHtml === 'function'
        ? run.o.errorHtml(run.error)
        : `<span class="err-text">${esc(run.error || '操作失败')}</span>`;
    } else if (typeof run.o.resultHtml === 'function') {
      note.innerHTML = run.o.resultHtml(run.result, run);
    }
  }
  try {
    if (state === 'error') {
      if (typeof run.o.onError === 'function') {
        run.o.onError(new Error(run.error || '操作失败'), run);
      }
    } else if (typeof run.o.onDone === 'function') {
      run.o.onDone(run.result, run);
    }
  } catch (e) { /* 业务回调异常不影响共用状态 */ }
}

function opTaskValue(map, name, snap, fallback) {
  const fn = map && map[name];
  if (typeof fn !== 'function') return fallback;
  try { return fn(snap); } catch (e) { return fallback; }
}

function opTaskApply(run, snap) {
  const map = (run.o.task || {}).map || {};
  const st = {
    stage: opTaskValue(map, 'stage', snap, (snap && snap.stage) || ''),
    done: Number(opTaskValue(map, 'done', snap, (snap && snap.done) || 0) || 0),
    total: Number(opTaskValue(map, 'total', snap, (snap && snap.total) || 0) || 0),
    current: opTaskValue(map, 'current', snap, (snap && snap.current) || ''),
  };
  opRunPaint(run, st);
  const task = run.o.task || {};
  if (typeof task.onState === 'function') {
    try { task.onState(snap, run); } catch (e) {}
  }
  const err = opTaskValue(map, 'error', snap,
    snap && snap.status === 'error' ? (snap.error || '任务失败') : '');
  if (err) return { terminal: true, error: String(err) };
  const running = opTaskValue(map, 'running', snap,
    !!(snap && (snap.status === 'running' || snap.status === 'scanning')));
  if (!running) {
    return { terminal: true,
             result: opTaskValue(map, 'result', snap, snap && snap.result) };
  }
  return { terminal: false };
}

function opTaskSleep(ms) {
  // 仅用于「关窗暂停」: 浏览器里正常计时; Node 测试里 unref, 不让暂停中的任务
  // 单独把进程挂住 (真正的在途查询仍由测试自己的计时器保活)。
  return new Promise(resolve => {
    const t = setTimeout(resolve, ms);
    if (t && typeof t.unref === 'function') t.unref();
  });
}

async function opTaskLoop(run, immediate) {
  // 同一任务只允许一条串行查询链: 连续 resume / 重复接回都不会再发第二个 GET。
  // detach 只暂停新查询; 在途的旧查询返回后仍可接管结果。重开后立即补一次查询。
  if (!run || run.looping || run.settled) return;
  const a = run.o.task || {};
  if (typeof a.read !== 'function' || !run.taskId) return;
  const gen = run.gen;
  const deadline = Date.now() + (a.timeoutMs || 30 * 60 * 1000);
  let errors = 0;
  let delay = !immediate;
  // 启动观察期快速补查: 首查 running 后短时间内再查一次, 然后回到正常节奏。
  // 仅任务显式声明 fastFollowUpMs 时启用 (当前只有单图反搜来源)。
  let fastNext = false;
  let fastLeft = Number(a.fastFollowUpMs || 0) > 0 ? 1 : 0;
  run.looping = true;
  try {
    while (run.gen === gen && !run.settled) {
      if (run.detached) {
        // 关闭反馈区: 不再发起新查询; 已发出的旧查询仍会走完并缓存结果
        await opTaskSleep(100);
        delay = false;
        continue;
      }
      if (delay) {
        const waitMs = fastNext ? Number(a.fastFollowUpMs) : (a.intervalMs || 600);
        await new Promise(r => setTimeout(r, waitMs));
      }
      delay = true;
      fastNext = false;
      if (run.gen !== gen || run.settled) return;
      if (run.detached) continue;
      let snap = null;
      try {
        snap = await a.read(run.taskId);
        errors = 0;
      } catch (e) {
        if (run.gen !== gen) return;
        errors += 1;
        if (errors >= (a.retries || 5) || Date.now() > deadline) {
          opRunFinish(run, 'error', {
            error: '任务查询中断：' + (e.message || e) + '。可稍后返回重试接回',
          });
          return;
        }
        continue;
      }
      if (run.gen !== gen || run.settled) return;
      if (!snap) {
        errors += 1;
        if (errors >= (a.retries || 5)) {
          opRunFinish(run, 'error', { error: '任务状态不可用，可稍后返回重试接回' });
          return;
        }
        continue;
      }
      // 关窗期间返回的旧查询也接管: 只缓存/结算, 不强行画到已关闭的反馈区
      run.snapshot = snap;
      const r = opTaskApply(run, snap);
      if (r.terminal) {
        if (r.error) opRunFinish(run, 'error', { error: r.error });
        else opRunFinish(run, 'done', { result: r.result });
        return;
      }
      if (Date.now() > deadline) {
        opRunFinish(run, 'error', { error: '任务超时，可稍后返回重试接回' });
        return;
      }
      if (fastLeft > 0) {
        fastLeft -= 1;
        fastNext = true;
      }
    }
  } finally {
    run.looping = false;
  }
}

async function opTaskStart(run) {
  const a = run.o.task || {};
  let start = null;
  try {
    start = await opWithTimeout(a.start(), a.startTimeoutMs || 15000, '任务启动超时');
  } catch (e) {
    opRunFinish(run, 'error', { error: '任务启动失败：' + (e.message || e) });
    return;
  }
  const snap = (typeof a.snapshotOf === 'function')
    ? a.snapshotOf(start) : ((start && start.task) || start || {});
  let id = typeof a.idOf === 'function'
    ? a.idOf(start) : ((snap && snap.id) || (start && start.id));
  if (!id && a.fixedId) id = a.fixedId;
  if (id) {
    run.taskId = String(id);
    opSessionSet(run.key, run.taskId);
  }
  run.snapshot = snap;
  if (typeof a.onAttached === 'function') {
    try { a.onAttached(start, run); } catch (e) {}
  }
  const r = opTaskApply(run, snap);
  if (r.terminal) {
    if (r.error) opRunFinish(run, 'error', { error: r.error });
    else opRunFinish(run, 'done', { result: r.result });
    return;
  }
  if (!run.taskId) {
    opRunFinish(run, 'error', { error: '任务未返回可查询的任务号' });
    return;
  }
  // 启动回执只表示已受理: 立即查一次真实状态, 避免短任务先显示一个假计数
  await opTaskLoop(run, true);
}

function opUploadStart(run) {
  const o = run.o || {};
  const u = o.upload || {};
  const xhr = new XMLHttpRequest();
  run.xhr = xhr;
  const gen = run.gen;
  const mine = () => run.gen === gen && _opRuns.get(run.key) === run && !run.settled;
  xhr.open('POST', u.url);
  xhr.timeout = u.timeout || 120000;
  xhr.upload.onprogress = (e) => {
    if (!mine()) return;
    const total = e && e.lengthComputable ? Number(e.total || 0) : 0;
    const loaded = e ? Number(e.loaded || 0) : 0;
    opRunPaint(run, { stage: u.stage || '正在上传图片…', done: loaded, total });
  };
  xhr.upload.onload = () => {
    if (!mine()) return;
    opRunPaint(run, { stage: u.writingStage || '正在写入…' });
  };
  xhr.onload = () => {
    if (!mine()) return;
    if (xhr.status < 200 || xhr.status >= 300) {
      let msg = 'HTTP ' + xhr.status;
      try {
        const d = JSON.parse(xhr.responseText || '{}');
        msg = d.error || d.message || msg;
      } catch (e) {}
      opRunFinish(run, 'error', { error: msg });
      return;
    }
    let data = null;
    let parsed = true;
    try { data = JSON.parse(xhr.responseText || '{}'); } catch (e) { parsed = false; }
    if (!parsed) {
      opRunFinish(run, 'error', { error: '接口响应异常，未能确认写入结果' });
      return;
    }
    if (!data || data.status !== 'ok') {
      opRunFinish(run, 'error', {
        error: (data && (data.error || data.message)) || '接口未返回成功结果',
      });
      return;
    }
    opRunFinish(run, 'done', { result: data });
  };
  xhr.onerror = () => { if (mine()) opRunFinish(run, 'error', { error: '网络中断' }); };
  xhr.ontimeout = () => { if (mine()) opRunFinish(run, 'error', { error: '上传超时' }); };
  xhr.onabort = () => { if (mine()) opRunFinish(run, 'error', { error: '上传已取消' }); };
  try {
    xhr.send(u.formData);
  } catch (e) {
    opRunFinish(run, 'error', { error: e.message || String(e) });
  }
}

async function runWithProgress(options, fn) {
  const o = options || {};
  const key = String(o.key || 'op');
  const prev = _opRuns.get(key);
  if (prev && !prev.settled && prev.state === 'running') {
    // 重复点击/切页回来: 只重绘与接回, 不再发第二次请求
    repaintOp(key);
    return resumeOp(key) || prev.ctl;
  }
  const run = opRunCreate(o);
  opRunBusy(run, true);
  opRunPaint(run, { stage: o.scanText || o.flowText || '正在处理…' });
  if (o.mode === 'upload') {
    opUploadStart(run);
    return run.ctl;
  }
  if (o.mode === 'task') {
    void opTaskStart(run);
    return run.ctl;
  }
  const request = o.request || {};
  try {
    let p;
    if (typeof fn === 'function') p = fn({ report: run.ctl.report, run });
    else if (typeof request.run === 'function') {
      p = request.run({ report: run.ctl.report, run });
    } else {
      p = opFetchJson(request.url, request.timeout || 15000);
    }
    const result = await opWithTimeout(p, request.timeout || o.timeout || 0,
      o.timeoutText || '请求超时');
    if (typeof request.validate === 'function') {
      const bad = request.validate(result);
      if (bad) throw new Error(String(bad));
    }
    opRunFinish(run, 'done', { result });
  } catch (e) {
    opRunFinish(run, 'error', { error: e.message || String(e) });
  }
  return run.ctl;
}

function repaintOp(key) {
  const run = _opRuns.get(key);
  if (!run) return false;
  if (!run.settled) {
    opRunEnsure(run);
    if (run.last) opRunPaint(run, run.last);
  }
  const note = opById(run.o.note);
  if (run.settled && note) {
    if (run.state === 'error') {
      note.innerHTML = typeof run.o.errorHtml === 'function'
        ? run.o.errorHtml(run.error)
        : `<span class="err-text">${esc(run.error || '操作失败')}</span>`;
    } else if (typeof run.o.resultHtml === 'function') {
      note.innerHTML = run.o.resultHtml(run.result, run);
    }
  }
  if (typeof run.o.onRepaint === 'function') {
    try { run.o.onRepaint(run); } catch (e) {}
  }
  return true;
}

function resumeOp(key, options) {
  let run = _opRuns.get(key);
  if (!run) {
    if (!options) return null;
    run = opRunCreate(options);
  }
  if (run.settled) return run.ctl;
  const a = run.o.task || {};
  if (!run.taskId) run.taskId = a.fixedId || opSessionGet(key);
  if (!run.taskId) return run.ctl;
  if (typeof a.read !== 'function') return run.ctl;
  run.detached = false;
  opRunBusy(run, true);
  opRunPaint(run, run.last || { stage: run.o.scanText || '正在处理…' });
  // 已有查询链时只恢复订阅, 不另起一条; 没有则在后台起唯一一条并立即补一次查询。
  if (!run.looping) void opTaskLoop(run, true);
  return run.ctl;
}

function detachOp(key) {
  const run = _opRuns.get(key);
  if (!run) return;
  run.detached = true;
}

window.runWithProgress = runWithProgress;
window.repaintOp = repaintOp;
window.resumeOp = resumeOp;
window.detachOp = detachOp;

// ============ 一键整理 (预览后执行) ============
// 顶部「❔ 说明」: 展开/收起各项操作的说明面板 (默认收起, 只在需要时看)
window.tidyHelpToggle = function (btn) {
  const box = document.getElementById('tidy-help');
  if (!box) return;
  const opened = box.classList.toggle('hidden') === false;
  if (btn) btn.textContent = opened ? '❔ 收起' : '❔ 说明';
};

// ============ 一键整理 (预览后执行) ============
let _tidyRun = null;        // 当前/最近一次整理任务 {id,state,...}; 重开入口接回
let _tidyStart = null;      // 启动请求等待器 {seq}: 重开入口绑定同一次启动等待

async function openTidyPreview() {
  // 重新进入入口: 等待任务号 / 运行中 / 已结束 分别接回
  if (_tidyRun) {
    if (_tidyRun.state === 'running') {
      if (_tidyRun.id) tidyResumeRun(_tidyRun.id);
      else tidyResumeStarting();      // 启动尚未返回任务号, 不查 undefined
      return;
    }
    tidyShowResult(_tidyRun);
    return;
  }
  // 先立即可见: 扫描目录与检查冲突可能耗时, 不能等接口回来才开弹窗
  openLibModal('🧹 整理文件夹',
    opProgressHtml('tidy-preview-progress', {
      mode: 'flow', text: '正在扫描目录与检查冲突…' }) +
    `<div class="hint">预览只生成计划，不移动任何文件。</div>
     <div class="modal-actions"><button class="btn ghost" onclick="closeLibModal()">取消</button></div>`,
    { lg: true });
  opClaimModal('tidy-preview');
  opProgressPaint('tidy-preview-progress', {
    mode: 'flow', stage: '正在扫描目录与检查冲突' });
  const seq = opModalSeq();
  try {
    // 「🪄 认领散落 pixiv 页」并入一键整理 (去掉独立按钮):
    // 离线认领扫描与整理预览并行, 弹窗里认领分区在上、文件归位表格在下, 各自独立执行。
    const [r, scan] = await Promise.all([
      api('/api/library/tidy/preview', { method: 'POST' }),
      api('/api/library/claim-scan', { method: 'POST' }).catch(() => null),
    ]);
    if (!opModalSame(seq)) return;   // 迟到预览: 用户已离开本次预览弹窗
    const counts = r.counts || {};
    const claimHtml = claimSectionHtml(scan);
    if (!counts.total) {
      openLibModal('🧹 整理文件夹',
        (claimHtml || '<div class="hint">图库摆放已经全部规范：没有需要规范、认领或待确认的内容 ✓</div>') +
        '<div class="modal-actions"><button class="btn ghost" onclick="closeLibModal()">关闭</button></div>',
        { lg: true });
      opClaimModal('tidy-preview');
      return;
    }
    // 类型徽标 (emoji 一律补 U+FE0F 变体选择符 —— 🏷/❓ 缺了会渲染成黑白方框; 鼠标悬停出说明)
    const TYPE_BADGE = { rename: '🏷️ 目录规范', move: '📦 位置规范', filrename: '📝 命名规范', rmdir: '🧹 清理空夹', categorize: '❓️ 待确认' };
    const TYPE_TIP = {
      rename: '把作者文件夹名规范成「作者名_作品ID」。名字取自数据库（现用名 + 作者ID），不猜文件夹名；只改文件夹名，里面的文件不动。',
      move: '把散落在根目录或错误位置的图片，搬进它该在的作者文件夹：顶层是「作者名_作者ID」，里面按来源分「站点@账号」子夹（单来源也一样建这层，否则夹名里看不出作品来自哪个站）。目标路径同样由数据库算出。移动后同步数据库路径。',
      filrename: '把没有信息量的乱码文件名（纯哈希串 / 纯数字 / 太短）改成可读名字：pixiv 作品用作品ID，其他来源用「站点@账号_序号」。名字本身可读的一律不动。',
      rmdir: '只删真正空的文件夹。归位/平铺会把图从一个夹搬到另一个夹，原目录本轮搬空后在同一次整理里收尾；夹里只要有任意文件（含 PSD/TXT、隐藏文件、Thumbs.db、失败残留）就保留，绝不递归强删。',
      categorize: '磁盘与数据库对不上，或身份无法识别 —— 系统不做猜测，留待人工判定；默认不勾选，执行时不会改动任何数据。'
    };
    window._tidyPlans = r.plans || [];
    const rows = (r.plans || []).map(p => {
      // 「待确认 · 作者归属存疑」: 给逐条出入口 —— 采纳夹名(写库) / 保持数据库(什么都不动)
      const claimBtns = (p.claim_aid && p.artwork_id) ? `
        <div class="tidy-claim">
          <button type="button" class="btn mini accent"
            onclick="tidyAdoptClaim('${esc(p.artwork_id)}','${esc(p.claim_aid)}','${esq(p.claim_name)}')"
            title="把「${esc(p.claim_name)}」(${esc(p.claim_aid)}) 写入数据库作为该作品的作者">✔ 采用夹名</button>
          <button type="button" class="btn mini"
            onclick="toast('已保留数据库记录 —— 直接执行上面的「目录规范」，文件夹名会被改成库里的作者名，这条就不会再出现','ok')"
            title="不做任何写入；执行「目录规范」后文件夹名会改成数据库里的作者名">✋ 保持数据库</button>
        </div>` : '';
      return `
      <tr class="${p.auto ? '' : 'tidy-risk'}">
        <td class="tidy-chk-cell">
          <input type="checkbox" class="tidy-chk" data-id="${p.id}" ${p.auto ? 'checked' : 'disabled'} title="${p.auto ? '勾选后执行此项' : '无法自动执行，需人工确认'}">
        </td>
        <td title="${esc(TYPE_TIP[p.type] || '')}">${TYPE_BADGE[p.type] || p.type}</td>
        <td class="tidy-from" title="${esc(p.from)}">
          <span class="tidy-path-text">${esc(p.from || '（根目录）')}</span>
          <button type="button" class="tidy-open" onclick="openTidyLoc(${p.id})" title="打开所在位置确认">📂</button>
        </td>
        <td>→</td>
        <td class="tidy-to" title="${esc(p.to)}">${esc(p.to)}</td>
        <td class="hint">${esc(p.reason)}${p.files.length ? ` · <b>${p.files.length}</b> 个文件` : ''}${claimBtns}</td>
      </tr>`;
    }).join('');
    const riskNote = counts.need_confirm
      ? `<div class="hint err-text">⚠ 其中 ${counts.need_confirm} 项需人工判定（默认不勾选，执行时不会改动任何数据）：可能是作者归属存疑，也可能是身份无法识别。核对「说明」列后可重新整理。</div>` : '';
    // 顶部只留一行计数摘要, 详细说明收进「❔ 说明」折叠面板 (鼠标悬停表格里的类型徽标也会出对应提示)
    const helpHtml =
      `<div id="tidy-help" class="tidy-help hidden">
        <div class="doc-title">数据怎么流动（唯一标准）</div>
        <div class="doc-note" style="margin-top:4px">
          <b>用户 → 数据库 → 磁盘</b>，只有这一个方向。数据库是唯一真相，文件夹名和文件名都是<b>产物</b>。
          系统<b>不会</b>根据文件夹名去改数据库；两边对不上时只把它列进「待确认」，人工定案后才写库，再由数据库同步到磁盘。
        </div>
        <div class="doc-title" style="margin-top:10px">本次包含的操作</div>
        <ul>
          <li><b>🏷️ 目录规范</b> · ${esc(TYPE_TIP.rename)}</li>
          <li><b>📦 位置规范</b> · ${esc(TYPE_TIP.move)}<ul>
            <li>顶层 = <code>作者名_作者ID</code>，里面 = <code>站点@账号</code>（无账号用 <code>#站点#</code>，未知来源 <code>#其他来源#</code>）。</li>
            <li><b>单来源也建这层来源子夹</b>：以前单来源会平铺进作者夹，结果夹名里看不出作品来自哪个站（如 <code>bilibili@Colorful辉色</code> 被搬成 <code>Colorful辉色_local_xxx</code>）；现在统一保留来源这一层。没有作者的作品才平铺 <code>站点@账号</code>。</li>
          </ul></li>
          <li><b>📝 命名规范</b> · ${esc(TYPE_TIP.filrename)}<ul>
            <li>pixiv 作品 → <code>{作品ID}_p{页码}.ext</code>（与下载一致）；已带规范名字的 pixiv 文件一律不动。</li>
            <li>非 pixiv 且原名是<b>纯哈希串、纯顺序号、太短</b>这类无信息乱码 → <code>{站点@账号}_{序号}.ext</code>，序号按作品 ID 排序生成、可重现。</li>
            <li><b>不写作者名</b>：作者名归数据库管，写进文件名就会被「可读名一律不动」永久固化，以后作者改名再也纠不回来。</li>
            <li><b>放大版（waifu2x / w2x）算特殊格式</b>：放大标记是「这是放大版」的唯一线索，一律保留，只把写法拉齐成 <code>_waifu2x[_noiseN][_scaleNx]</code>（固定顺序、<code>scale2x1</code>→<code>scale2x</code>、缩写 <code>w2x2x</code>→<code>waifu2x_scale2x</code>）。</li>
            <li>名字本身可读的（含中文/日文/英文单词/人名）<b>一律保留不动</b>；同一文件夹内撞名才加「 (2)」。</li>
          </ul></li>
          <li><b>🧹 清理空夹</b> · ${esc(TYPE_TIP.rmdir)}<ul>
            <li>为什么整理要管这个：<b>归位/平铺会把图从一个夹搬到另一个夹，从而留下空夹</b>；本轮搬空的源目录在同一次「整理」里收尾，不用再跑去健康面板点一遍「删除空文件夹」。</li>
            <li>只列最外面那一处；执行时由深到浅逐级删除，不递归强删。目录里只要有任意文件（PSD/TXT、隐藏文件、Thumbs.db、失败残留）就保留。</li>
          </ul></li>
          <li><b>❓️ 待确认</b> · ${esc(TYPE_TIP.categorize)}<ul>
            <li><b>作者归属存疑</b>：文件夹名解析出的作者与数据库记录不一致（例如夹名说「kase_22」(43460823)，库里记的是「ユウマロ」(22)）。以哪边为准需人工指定，定案后不再提示。</li>
            <li>该文件夹会被<b>暂时冻结</b>，不参与目录/位置/命名规范，免得先按库里改了磁盘、证据就没了。</li>
          </ul></li>
        </ul>
        <div class="doc-note">底下表格逐条列出「当前 → 目标」与理由，请核对后再执行。点行内 <b>📂</b> 可在资源管理器中打开所在位置核对。</div>
      </div>`;
    openLibModal(`🧹 整理文件夹 · 预览 ${counts.total} 项`,
      `<div class="hint tidy-sum"><button type="button" class="help-toggle" onclick="tidyHelpToggle(this)" title="展开 / 收起各项操作的说明">❔ 说明</button>` +
        `目录规范 <b>${counts.rename}</b> · 位置规范 <b>${counts.move}</b> · 命名规范 <b>${counts.filrename || 0}</b> · 清理空夹 <b>${counts.rmdir || 0}</b>` +
        (counts.rmdir_pending ? `（预计搬空 <b>${counts.rmdir_pending}</b>）` : '') +
        ` · 待确认 <b>${counts.categorize}</b>` +
        (counts.conflict ? ` · <span class="err-text">冲突 <b>${counts.conflict}</b></span>` : '') +
        `　可自动执行 <b>${counts.auto}</b> 项 / 共涉及 <b>${counts.files}</b> 个文件</div>` +
      claimHtml +
      helpHtml +
      riskNote +
      '<div class="tidy-table-wrap"><table class="table"><thead><tr><th class="tidy-chk-cell"><input type="checkbox" id="tidy-selall" checked title="全选/取消所有可执行项"></th><th>类型</th><th>当前</th><th></th><th>目标</th><th>说明</th></tr></thead>' +
      `<tbody>${rows}</tbody></table></div>` +
      `<div class="modal-actions">
        <label class="tidy-selall-label"><input type="checkbox" id="tidy-selall-bottom" checked> ☑ 全选可执行项</label>
        <button class="btn accent" onclick="applyTidySel()">✅ 执行整理 (<span id="tidy-sel-n">${counts.auto}</span> 项)</button>
        <button class="btn ghost" onclick="closeLibModal()">取消</button>
      </div>`, { lg: true });
    opClaimModal('tidy-preview');
    // 全选联动 (顶部表头 + 底部按钮旁两个开关)
    const syncSel = () => {
      const all = Array.from(document.querySelectorAll('.tidy-chk')).filter(cb => !cb.disabled);
      const on = all.filter(cb => cb.checked).length;
      const state = on === all.length && all.length > 0;
      const s1 = $('#tidy-selall'), s2 = $('#tidy-selall-bottom');
      if (s1) s1.checked = state;
      if (s2) s2.checked = state;
      const n = $('#tidy-sel-n');
      if (n) n.textContent = on;
    };
    const bindSelAll = (id) => {
      const el = $(id);
      if (!el) return;
      el.addEventListener('change', () => {
        document.querySelectorAll('.tidy-chk').forEach(cb => { if (!cb.disabled) cb.checked = el.checked; });
        syncSel();
      });
    };
    bindSelAll('#tidy-selall'); bindSelAll('#tidy-selall-bottom');
    document.querySelectorAll('.tidy-chk').forEach(cb =>
      cb.addEventListener('change', syncSel));
  } catch (e) {
    if (!opModalSame(seq)) return;   // 迟到预览失败不碰当前弹窗
    openLibModal('🧹 整理文件夹', `<div class="hint err-text">预览失败: ${esc(e.message)}</div>` +
      '<div class="modal-actions"><button class="btn ghost" onclick="closeLibModal()">关闭</button></div>');
    opClaimModal('tidy-preview');
  }
}

// 打开整理项所在位置 (from 文件夹, 根目录散件定位到具体文件)
window.openTidyLoc = async function (id) {
  const p = (window._tidyPlans || []).find(x => String(x.id) === String(id));
  if (!p) return;
  let rel = p.from || (p.files && p.files[0]);
  if (!rel) { toast('该行没有本地路径可打开', 'err'); return; }
  try {
    await api('/api/library/open-folder', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: rel })
    });
    toast('已在资源管理器中打开 📂', 'ok');
  } catch (e) { toast('打开失败: ' + e.message, 'err'); }
};

// 「待确认 · 作者归属存疑」→ 采纳文件夹名(写库)。这是单向闭环里唯一的回流写入动作:
// 用户判断 → 写数据库 → 下次整理由数据库去改磁盘。作者已建档时只改作品归属, 不动库里的作者名。
window.tidyAdoptClaim = async function (artworkId, aid, name) {
  if (!confirm(`确认作品 ${artworkId} 的作者是「${name}」(${aid})？\n\n` +
    `这会写入数据库；之后文件夹名与文件名都会按数据库来规范。`)) return;
  try {
    const r = await api('/api/library/tidy/adopt-claim', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ artwork_id: artworkId, author_id: aid, author_name: name })
    });
    toast(`作品 ${artworkId} 已归入作者「${r.name}」✓ 重新整理后这条不会再出现`, 'ok');
    loadLibrary(); loadLibFacets(); loadStats();
    await openTidyPreview();
  } catch (e) { toast('写入失败: ' + e.message, 'err'); }
};

function applyTidySel() {
  const ids = Array.from(document.querySelectorAll('.tidy-chk:checked'))
    .map(cb => Number(cb.dataset.id));
  if (!ids.length) { toast('未勾选任何整理项', 'warn'); return; }
  applyTidy(ids);
}

function tidyPollJob(jobId, onState) {
  // 共用轮询: 整理只提供任务地址与错误文案
  return opPollJobStatus('/api/library/tidy/apply/job', jobId, onState,
                         { errorText: '整理失败', timeoutText: '整理超时' });
}

function tidyRunProgressHtml() {
  return opProgressHtml('tidy-run-exec', {
      mode: 'count', label: '执行整理', text: '正在核对整理计划…' }) +
    opProgressHtml('tidy-run-rmdir', {
      mode: 'count', label: '清理空目录', text: '正在确定目录候选…', hidden: true }) +
    `<div class="op-note" id="tidy-run-note">正在核对预览中的计划…</div>
     <div class="modal-actions"><button class="btn ghost" disabled>执行中…</button></div>`;
}

function tidyPaintRun(job) {
  const planned = !!job.planned || job.state === 'done';
  const total = Number(job.total || 0);
  const execDone = job.state === 'done'
    ? total : Math.min(Number(job.done || 0), total || Number(job.done || 0));
  opProgressPaint('tidy-run-exec', {
    mode: 'count',
    done: planned ? execDone : 0,
    total: planned ? total : 0,
    label: '执行整理',
    stage: planned ? '执行整理' : '正在核对整理计划',
    text: planned && total > 0 ? `已处理 ${execDone}／${total} 项`
      : planned ? (job.state === 'done' ? '无整理项需要执行' : '没有需要移动或改名的项目')
      : '正在核对整理计划…',
  });
  const rtotal = Number(job.rmdir_total || 0);
  if (rtotal > 0) {
    const rdone = job.state === 'done'
      ? rtotal : Math.min(Number(job.rmdir_done || 0), rtotal);
    opProgressPaint('tidy-run-rmdir', {
      mode: 'count', hidden: false, done: rdone, total: rtotal,
      label: '清理空目录', stage: '清理空目录',
      text: `已处理 ${rdone}／${rtotal} 个目录`,
    });
  } else {
    opProgressPaint('tidy-run-rmdir', { mode: 'count', hidden: true });
  }
  const note = $('#tidy-run-note');
  if (note) {
    note.textContent = job.pollError
      ? `查询中断：${job.pollError}（保留最后进度，可继续查询）`
      : job.state === 'error' ? (job.error || '执行失败')
      : !planned ? '正在核对预览中的计划…'
      : job.stage === '清理空目录' ? '整理计划已处理完，正在清理本轮搬空的目录…'
      : total === 0 ? '没有需要移动或改名的项目，正在收尾…'
      : '正在执行预览中勾选的整理计划…';
  }
}

function tidyRunWatch(jobId) {
  const owner = 'tidy:' + jobId;
  return opTrackJob('tidy', jobId, {
    url: '/api/library/tidy/apply/job',
    errorText: '整理失败',
    timeoutText: '整理超时',
    onState: j => {
      if (!_tidyRun || _tidyRun.id !== jobId) return;
      _tidyRun = { ...j };
      if (opModalMatches(owner)) tidyPaintRun(_tidyRun);
    },
    onDone: async job => {
      if (!_tidyRun || _tidyRun.id !== jobId) return;
      _tidyRun = { ...job, state: job.state || 'done' };
      if (opModalMatches(owner)) tidyPaintRun(_tidyRun);
      await new Promise(r => setTimeout(r, 350));
      // 延时后再次确认归属: 用户可能已切到别的弹窗
      if (opModalMatches(owner)) {
        closeLibModal();
        tidyShowResult(_tidyRun);
      } else {
        _tidyRun._refreshed = true;
        loadLibrary(); libSync(); loadStats();
      }
    },
    onError: e => {
      if (!_tidyRun || _tidyRun.id !== jobId) return;
      if (e.job) {
        // 任务本身失败: 状态先保存, 只在归属匹配时展示
        _tidyRun = { ...e.job, state: 'error' };
        if (opModalMatches(owner)) {
          tidyPaintRun(_tidyRun);
          tidyShowResult(_tidyRun);
        } else {
          _tidyRun._refreshed = true;
        }
        return;
      }
      // 查询中断: 状态先保存, 只在归属匹配时提示继续查询
      _tidyRun = { ..._tidyRun, pollError: e.message };
      if (opModalMatches(owner)) {
        tidyPaintRun(_tidyRun);
        tidyShowPollError(jobId, e);
      }
    },
  });
}

function tidyShowPollError(jobId, e) {
  // 只在当前弹窗属于这个任务时调用 (tidyRunWatch 已核对归属)
  const msg = `查询中断：${esc(e.message)}（已保留最后进度，可继续查询）`;
  const note = $('#tidy-run-note');
  if (note) note.textContent = msg;
  const actions = document.querySelector('#lib-modal .modal-actions');
  if (actions) actions.innerHTML =
    `<button class="btn accent" onclick="tidyResumeRun('${jobId}')">🔄 继续查询</button>` +
    '<button class="btn ghost" onclick="closeLibModal()">关闭</button>';
}

function tidyResumeStarting() {
  // 启动请求还在等待任务号: 接回同一次等待, 不发起 undefined 查询
  openLibModal('🧹 整理文件夹 · 执行中', tidyRunProgressHtml(), { lg: true });
  opClaimModal('tidy-starting');
  if (_tidyStart) _tidyStart.seq = opModalSeq();
  tidyPaintRun(_tidyRun);
}

function tidyResumeRun(jobId) {
  if (!_tidyRun || _tidyRun.id !== jobId) {
    _tidyRun = { id: jobId, state: 'running', planned: false };
  }
  if (_tidyRun.pollError) _tidyRun = { ..._tidyRun, pollError: '' };
  openLibModal('🧹 整理文件夹 · 执行中', tidyRunProgressHtml(), { lg: true });
  opClaimModal('tidy:' + jobId);
  tidyPaintRun(_tidyRun);
  if (_tidyRun.state === 'running') tidyRunWatch(jobId);
  else tidyShowResult(_tidyRun);
}

function tidyShowResult(job) {
  const r = job.result || {};
  if (job.state === 'error') {
    openLibModal('⚠ 整理失败',
      `<div class="hint err-text">${esc(job.error || '执行失败')}</div>` +
      '<div class="modal-actions">' +
      '<button class="btn accent" onclick="tidyResetAndPreview()">🔄 重新预览</button>' +
      '<button class="btn ghost" onclick="closeLibModal()">关闭</button></div>',
      { lg: true });
    opClaimModal('tidy-result:' + (job.id || ''));
    return;
  }
  if (!job._refreshed) {
    job._refreshed = true;
    loadLibrary(); libSync(); loadStats();
  }
  const fail = (r.failed || []).length;
  const stale = (r.stale || []).length;
  const dbf = (r.db_failed || []).length;
  const partial = !!(fail || stale || dbf);
  const failRows = (r.failed || []).map(x => `<li>${esc(x)}</li>`).join('');
  const staleRows = (r.stale || []).map(x => `<li>${esc(x)}</li>`).join('');
  const dbfRows = (r.db_failed || []).map(x =>
    `<li><code>${esc(x.old)}</code> → <code>${esc(x.new)}</code>` +
    `<span class="hint">（${esc(x.stage)}${x.error ? ': ' + esc(x.error) : ''}）</span></li>`).join('');
  const title = partial ? '⚠ 整理完成，部分项目需要处理' : '✅ 整理完成';
  const html =
    `<div class="hint">目录规范 <b>${r.renamed || 0}</b> · 位置规范 <b>${r.moved || 0}</b>` +
    ` · 命名规范 <b>${r.filenamed || 0}</b> · 清理空夹 <b>${r.rmdirs || 0}</b>` +
    (partial ? ` · <span class="err-text">失败 ${fail} · 跳过 ${stale} · 写库待处理 ${dbf}</span>` : '') +
    `</div>` +
    (fail ? `<div class="doc-title">失败（${fail} 项）</div><ul class="lib-health-detail">${failRows}</ul>` : '') +
    (stale ? `<div class="doc-title">跳过 / 状态已变化（${stale} 项）</div><ul class="lib-health-detail">${staleRows}</ul>` : '') +
    (dbf ? `<div class="doc-title">写库待处理（${dbf} 项）</div><ul class="lib-health-detail">${dbfRows}</ul>` : '') +
    '<div class="modal-actions">' +
    '<button class="btn accent" onclick="tidyResetAndPreview()">🔄 重新预览</button>' +
    '<button class="btn ghost" onclick="closeLibModal()">关闭</button></div>';
  openLibModal(title, html, { lg: true });
  opClaimModal('tidy-result:' + (job.id || ''));
}

window.tidyResetAndPreview = function () {
  _tidyRun = null;
  openTidyPreview();
};

async function applyTidy(ids) {
  // 带上预览快照: 执行时后端按内容核对, 计划消失/内容变化的不执行, 避免 id 漂移后误动
  const wanted = new Set(ids.map(Number));
  const expected = (window._tidyPlans || [])
    .filter(p => wanted.has(Number(p.id)))
    .map(p => ({ id: p.id, key: p.key || '', type: p.type, from: p.from, to: p.to,
                 files: p.files || [], sources: p.sources || [] }));
  _tidyRun = { state: 'running', planned: false, starting: true };
  openLibModal('🧹 整理文件夹 · 执行中', tidyRunProgressHtml(), { lg: true });
  opClaimModal('tidy-starting');
  const seq = opModalSeq();
  const waiter = { seq: 0 };     // 重开入口会把当前弹窗实例号绑定到这里
  _tidyStart = waiter;
  try {
    const start = await api('/api/library/tidy/apply/job', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plans: ids, expected }) });
    if (_tidyStart === waiter) _tidyStart = null;
    const waitSeq = waiter.seq || seq;
    if (!opModalSame(waitSeq)) {
      // 迟到回包: 只保存任务状态并按任务号跟踪, 不接管当前弹窗
      if (start && start.job_id) {
        _tidyRun = { id: start.job_id, state: 'running', planned: false };
        tidyRunWatch(start.job_id);
      } else {
        _tidyRun = { state: 'error', error: (start && start.error) || '整理失败' };
      }
      return;
    }
    if (!start || !start.job_id) throw new Error('服务端没有返回任务号');
    _tidyRun = { id: start.job_id, state: 'running', planned: false };
    opClaimModal('tidy:' + start.job_id);
    tidyRunWatch(start.job_id);
  } catch (e) {
    _tidyRun = { state: 'error', error: e.message };
    if (!opModalSame(waiter.seq || seq)) return;   // 迟到异常不碰当前弹窗
    tidyPaintRun(_tidyRun);
    const actions = document.querySelector('#lib-modal .modal-actions');
    if (actions) actions.innerHTML =
      '<button class="btn ghost" onclick="closeLibModal()">关闭</button>';
    else toast('整理失败: ' + e.message, 'err');
  }
}

// ============ 反搜 ============
let reverseRunning = false;
let reversePollTimer = null;

async function loadReverseStatus() {
  try {
    const r = await api('/api/reverse/status');
    $('#reverse-status').innerHTML =
      `输入目录: <code>${esc(r.scan_dir)}</code> · 待反搜图片: <strong>${r.image_files}</strong> 张`;
    // 待反搜缩略图网格 (图片被移动/读取失败时隐藏, 不显示裂图)
    $('#reverse-pending-count').textContent = r.image_files ? `(${r.image_files})` : '';
    const grid = $('#reverse-pending-grid');
    // 轮询重绘时按文件名保持勾选状态
    const prev = new Set(Array.from(grid.querySelectorAll('.rev-pick'))
      .filter(cb => cb.checked).map(cb => cb.dataset.name));
    const hadPrev = grid.dataset.init === '1';
    grid.dataset.init = '1';
    grid.innerHTML = (r.pending || []).length
      ? r.pending.map(p => {
        const checked = !hadPrev || prev.has(p.name) ? 'checked' : '';
        const rel = p.rel || p.name;
        // 未找到的 (上次反搜没命中、被挪进 not_found/) 单独标出来, 并给「手动入库」出口 ——
        // 以前这些图从待反搜区消失, 用户以为"卡住了没法下一步"。
        const tag = p.not_found ? '<span class="tag rev-nf">未找到</span>' : '';
        return `
        <div class="rev-cell${p.not_found ? ' is-nf' : ''}">
          <label class="rev-pick-label"><input type="checkbox" class="rev-pick"
                 data-name="${esc(p.name)}" data-rel="${esc(rel)}" ${checked}> 选</label>
          ${tag}
          <img src="${safeThumb(p.url, p)}" alt="${esc(p.name)}" loading="lazy"
               onerror="this.closest('.rev-cell').style.display='none'">
          <div class="rev-cap" title="${esc(rel)}">${esc(p.name)}</div>
          <div class="rev-cell-ops">
            <button class="btn mini" title="直接把这张加入图库（建自定义作品，标题=文件名）"
                    onclick="revAdopt(['${esc(rel).replace(/'/g, "\\'")}'])">📥 入库</button>
            <button class="btn mini ghost" title="不要这张了：送进 Windows 电脑回收站（可还原）"
                    onclick="revDiscard(['${esc(rel).replace(/'/g, "\\'")}'])">🗑️</button>
          </div>
        </div>`; }).join('')
      : '<div class="rev-empty">输入目录为空，点【➕ 添加图片】选择要反搜的图片，或把图片放进上面显示的输入目录</div>';
    grid.querySelectorAll('.rev-pick').forEach(cb => cb.addEventListener('change', updateReverseSelCount));
    updateReverseSelCount();
    // 反搜任务表 (实时进度 + 最终结果, 含图库「进反搜」)
    renderReverseTasks(r);
    // 总进度条
    renderReverseProgress(r.progress);
    // 添加图片是页面内上传任务: 切页回来/刷新收件箱后接回同一进度或结果
    revUploadRepaint();
    // 选中入库是服务器后台任务: 切页/刷新后按会话任务号接回
    revAdoptRepaint();
    return r;
  } catch (e) {
    $('#reverse-status').textContent = '读取失败: ' + e.message;
  }
}

// ============ 反搜任务视图 (下载页式: 每张图一行, 实时状态 + 最终结果) ============
let revTaskFilter = 'all';     // 任务表分栏: all / running / done / failed
let revInputRunFiles = null;   // 本次输入反搜运行处理的文件 (startReverse 记录, 任务表据此显示)
let revTasksHidden = false;    // 用户点「清空」后不再从 last_result 重建
let revHiddenKeys = new Set(); // 「只清空失败」摘掉的行 (新一轮反搜开始 / 结果换代时自动失效)
let revHiddenStamp = null;     // 摘行时对应的 last_result.time
let revLastTasks = [];         // 最近一次渲染用的任务列表 (供「只清空失败」判断哪些是失败行)
let revLastStamp = null;       // 最近一次渲染时的 last_result.time (摘行时记下来当"代次")
let galleryAid = null;         // 图库「进反搜」的作品 ID (进度并入同一张任务表)

const REV_STATUS_LBL = {
  wait: ['💤', '等待'], running: ['⏳', '识别中'], done: ['✓', '已处理'],
  ok: ['✓', '识别成功'], fail: ['✗', '未识别'], conflict: ['⚠', '待确认'],
  inlib: ['✓', '已在图库'], skip: ['⏭', '已跳过'],
};

function revStatusChip(status) {
  const [ic, lbl] = REV_STATUS_LBL[status] || ['?', status];
  const cls = status === 'running' ? 'running' : ['ok', 'inlib', 'done'].includes(status) ? 'done'
    : ['fail', 'conflict'].includes(status) ? 'failed' : 'pending';
  return `<span class="tag-state ${cls}">${ic} ${lbl}</span>`;
}

function revResultCell(t) {
  if (t.status === 'running') return `<span style="color:var(--accent)">识别中…</span>`;
  if (t.status === 'done') return '<span class="muted">已处理</span>';
  if (t.status === 'wait') return '<span class="muted">等待</span>';
  if (t.status === 'ok') return t.result || '✓ 识别成功';
  if (t.status === 'inlib') return '✅ 本地指纹命中：图库已有同一张（未重复归档）';
  if (t.status === 'skip') return '⏭ 目标已有同名文件，已跳过';
  if (t.status === 'conflict') {
    return `<span class="err-text">文件名与识别结果不一致（${esc(t.result || '')}）</span>
      <button class="btn mini" onclick="resolveReverseConflict('${esc(t.file || '').replace(/'/g, "\\'")}')">按文件名归档</button>`;
  }
  // 没识别出来: 明确给出路, 不能让它一直卡在收件箱里
  const fn = String(t.file || '').replace(/'/g, "\\'");
  return `<span class="err-text">${esc(t.result || '未识别')}</span>
    <button class="btn mini" title="识别不出来也没关系：直接把这张加入图库（建自定义作品，标题=文件名）"
            onclick="revAdopt(['${fn}'])">📥 入库</button>
    <button class="btn mini ghost" title="不要这张了：送进 Windows 电脑回收站（可还原）"
            onclick="revDiscard(['${fn}'])">🗑️</button>`;
}

function revTaskThumb(t, pending) {
  const hit = (pending || []).find(p => p.name === t.name);
  if (hit && hit.url) {
    return `<img class="thumb-sm" src="${safeThumb(hit.url, hit)}" alt="" loading="lazy"
      onerror="this.style.visibility='hidden'">`;
  }
  const ch = String(t.name || '?').trim().charAt(0) || '?';
  return `<div class="thumb-sm placeholder">${esc(ch)}</div>`;
}

// 任务表: 输入反搜(本次运行文件) + 图库反搜(src_search) 混合渲染; 结束后用 last_result 逐文件定稿
function renderReverseTasks(r) {
  const p = (r && r.progress) || {};
  const lr = (r && r.last_result) || null;
  revLastStamp = (lr && lr.time) || null;
  const ss = (r && r.src_search) || {};
  const pending = (r && r.pending) || [];
  const tasks = [];

  // ① 输入反搜任务
  if (revInputRunFiles && revInputRunFiles.length) {
    const done = p.done || 0;
    revInputRunFiles.forEach((f, i) => {
      const name = typeof f === 'object' ? f.name : f;
      tasks.push({ key: 'in-' + i, name, file: name, kind: 'input',
        status: i < done ? 'done' : (i === done && p.running ? 'running' : 'wait'), result: '' });
    });
  } else if (!revTasksHidden && lr && lr.time && !p.running) {
    // 页面重载后的兜底: 从最近一次结果重建 (无进行中任务时)
    const mark = (x) => (lr.success || []).includes(x) ? 'ok' : (lr.failed || []).includes(x) ? 'fail'
      : (lr.conflict || []).includes(x) ? 'conflict' : (lr.in_library || []).includes(x) ? 'inlib' : 'skip';
    const all = [...(lr.success || []), ...(lr.failed || []), ...(lr.conflict || []),
                  ...(lr.in_library || []), ...(lr.skipped || [])];
    all.forEach((x, i) => tasks.push({
      key: 'res-' + i, name: (x.original_file || x.file || '').split(/[\\/]/).pop(),
      file: (x.original_file || x.file || '').split(/[\\/]/).pop(), kind: 'input',
      status: mark(x), result: x.reason || x.author || (x.artwork_id ? ('作品 ' + x.artwork_id) : '') }));
  }
  // 运行结束后: 用 last_result 逐文件定稿 (success/failed/conflict/in_library/skipped)
  if (!p.running && lr && lr.time && revInputRunFiles && revInputRunFiles.length) {
    const fin = new Map();
    const addFin = (arr, status) => (arr || []).forEach(x => {
      const k = (x.original_file || x.file || '').split(/[\\/]/).pop();
      if (k) fin.set(k, { status, x });
    });
    addFin(lr.success, 'ok'); addFin(lr.failed, 'fail'); addFin(lr.conflict, 'conflict');
    addFin(lr.in_library, 'inlib'); addFin(lr.skipped, 'skip');
    for (const t of tasks) {
      const f = fin.get(t.name);
      if (f) {
        t.status = f.status;
        t.result = f.x.reason || f.x.author
          || (f.x.site && f.x.artwork_id ? `${SITE_BADGE[f.x.site] || f.x.site} 作品 #${f.x.artwork_id}` : '')
          || (f.x.artwork_id ? '作品 ' + f.x.artwork_id : '') || '';
      }
    }
  }

  // ② 图库「进反搜」任务 (src_search 进度)
  const gal = galleryAid && ss && ss.artwork_id === galleryAid;
  if (gal && (ss.running || ss.phase === 'done')) {
    const n = Math.max(ss.total || 0, ss.done || 0, 1);
    for (let i = 0; i < n; i++) {
      tasks.push({ key: 'g-' + i, name: `图库 #${galleryAid} · p${i}`, kind: 'gallery',
        status: i < (ss.done || 0) ? 'done' : (i === (ss.done || 0) && ss.running ? 'running' : 'wait'),
        result: i < (ss.done || 0) ? '已识别' : '' });
    }
  }

  // 分栏筛选 + 渲染
  // 「只清空失败」摘掉的行在这里过滤掉; 结果换代(last_result.time 变了)就自动作废 ——
  // 不能因为上次摘过, 让同一张图这次新跑出来的失败结果也被藏起来。
  if (revHiddenStamp !== null && lr && lr.time && lr.time !== revHiddenStamp) {
    revHiddenKeys.clear();
    revHiddenStamp = null;
  }
  const visible = revHiddenKeys.size ? tasks.filter(t => !revHiddenKeys.has(t.key)) : tasks;
  revLastTasks = visible;
  const filtered = revTaskFilter === 'all' ? visible
    : revTaskFilter === 'running' ? visible.filter(t => t.status === 'running' || t.status === 'wait')
    : revTaskFilter === 'done' ? visible.filter(t => ['ok', 'inlib', 'done', 'skip'].includes(t.status))
    : visible.filter(t => ['fail', 'conflict'].includes(t.status));
  const tbody = $('#rev-task-table tbody');
  $('#rev-task-count').textContent = visible.length ? `(${visible.length})` : '';
  $('#rev-task-total').textContent = visible.length ? `共 ${visible.length} 条` : '';
  $('#rev-task-empty').style.display = visible.length ? 'none' : '';
  // 「清空失败」按钮: 有失败行才可点 (没失败就没必要给个死按钮)
  const nFail = visible.filter(t => ['fail', 'conflict'].includes(t.status)).length;
  const failBtn = $('#rev-task-clear-failed');
  if (failBtn) {
    failBtn.disabled = !nFail;
    failBtn.textContent = nFail ? `🧹 清空失败（${nFail}）` : '🧹 清空失败';
  }
  if (!filtered.length) {
    tbody.innerHTML = '<tr><td colspan="4" class="hint" style="text-align:center">当前分栏下没有任务。</td></tr>';
    return;
  }
  tbody.innerHTML = filtered.map(t => `
    <tr>
      <td class="cell-thumb">${revTaskThumb(t, pending)}</td>
      <td class="task-title" title="${esc(t.name)}">${esc(t.name)}</td>
      <td class="cell-progress">${revResultCell(t)}</td>
      <td class="cell-status">${revStatusChip(t.status)}</td>
    </tr>`).join('');
}

function clearReverseTasks() {
  revInputRunFiles = null;
  revTasksHidden = true;
  revHiddenKeys.clear();
  revHiddenStamp = null;
  galleryAid = null;
  $('#rev-gallery-result').innerHTML = '';
  loadReverseStatus();
}

// 只清空失败：把「未识别 / 待确认」的行从列表里摘掉，成功/进行中的行原样留着。
// 文案必须**如实**: 以前无脑写"(文件仍在待反搜区)", 用户明明已经手动入库、收件箱也空了,
// 却被这句话反复误导。现在按真实的待反搜张数说话。
window.clearReverseFailedTasks = async function () {
  const fails = revLastTasks.filter(t => ['fail', 'conflict'].includes(t.status));
  if (!fails.length) { toast('当前没有失败的任务', ''); return; }
  fails.forEach(t => revHiddenKeys.add(t.key));
  revHiddenStamp = revLastStamp;      // 结果换代(下一轮反搜)时这些 key 自动失效
  const r = await loadReverseStatus();   // 顺手让服务端把"文件已不在收件箱"的过时记录也清掉
  const left = (r && r.image_files) || 0;
  toast(`已从任务列表移除 ${fails.length} 条失败记录`
    + (left ? `（待反搜区还有 ${left} 张没处理，可「📥 入库」或「🗑️ 丢弃」）`
            : '（待反搜区已空，这些记录不会再出现）'), 'ok');
};

// 入库/丢弃成功后: 这几张不再属于"本次运行的任务", 从任务表里去掉 (否则失败行一直挂着)
function revDropFromRun(files) {
  if (!revInputRunFiles || !revInputRunFiles.length) return;
  const base = (v) => String(typeof v === 'object' ? v.name : v).split(/[\\/]/).pop();
  const gone = new Set((files || []).map(base));
  revInputRunFiles = revInputRunFiles.filter(f => !gone.has(base(f)));
}

// 总进度条 (批次点已由任务表逐行状态取代)
function renderReverseProgress(p) {
  const box = $('#reverse-progress');
  if (!box) return;
  if (!p || p.running !== true) { box.style.display = 'none'; return; }
  box.style.display = '';
  const total = p.total || 0, done = p.done || 0;
  const pct = total ? Math.min(100, Math.round(done / total * 100)) : 0;
  const fill = $('#reverse-progress-fill');
  if (fill) fill.style.width = pct + '%';
  const txt = $('#reverse-progress-text');
  if (txt) {
    const phaseTxt = p.phase === 'break' ? `⏸ 批次休息 ${p.rest_sec}s`
      : p.phase === 'error' ? '✗ 任务异常' : '⏳ 反搜中';
    txt.textContent = `${done}/${total} · ${pct}% · ${phaseTxt}`;
  }
  const line = $('#reverse-progress-line');
  if (line) {
    const el = p.started_at ? Math.round(Date.now() / 1000 - p.started_at) : 0;
    const bs = p.batch_size || 5;
    const nB = total ? Math.ceil(total / bs) : 1;
    line.textContent = (p.current ? `当前: ${esc(p.current)} · ` : '') +
      `已用时 ${el}s · 批次 ${p.batch || 1}/${nB}`;
  }
}

function updateReverseSelCount() {
  const n = document.querySelectorAll('#reverse-pending-grid .rev-pick:checked').length;
  const cnt = $('#reverse-sel-count');
  if (cnt) cnt.textContent = n;
  const btnSel = $('#reverse-run-sel');
  if (btnSel) btnSel.disabled = n === 0;
  // 批量「入库 / 丢弃」也跟着勾选状态启停 (反搜识别不出来时的出路)
  const bAdopt = $('#reverse-adopt-sel'), bDrop = $('#reverse-drop-sel');
  const adoptRun = _opRuns.get('reverse-adopt');
  const adoptBusy = !!(adoptRun && !adoptRun.settled
                       && adoptRun.state === 'running');
  if (bAdopt) bAdopt.disabled = n === 0 || adoptBusy;
  if (bDrop) bDrop.disabled = n === 0;
  const all = document.querySelectorAll('#reverse-pending-grid .rev-pick');
  const ckAll = $('#reverse-check-all');
  if (ckAll && all.length) ckAll.checked = (all.length === n);
}

// 当前勾选的待反搜文件 (用 rel: 顶层就是文件名, not_found 里的是 "not_found/xxx")
function revSelectedRels() {
  return Array.from(document.querySelectorAll('#reverse-pending-grid .rev-pick:checked'))
    .map(cb => cb.dataset.rel || cb.dataset.name).filter(Boolean);
}

// 📥 手动入库: 批量按钮走共用后台任务; 行内单张仍走旧同步接口
function revAdoptResultHtml(res) {
  res = res || {};
  const imported = Array.isArray(res.imported) ? res.imported : [];
  const skipped = Array.isArray(res.skipped) ? res.skipped : [];
  const failed = Array.isArray(res.failed) ? res.failed : [];
  const conv = Array.isArray(res.convert_failed) ? res.convert_failed : [];
  const kept = Array.isArray(res.kept_items) ? res.kept_items : [];
  const keptN = Number(res.source_kept || 0);
  let html = `<div>${esc(`已入库 ${imported.length} 张 · 跳过 ${skipped.length} 张 · 失败 ${failed.length} 张`)}</div>`;
  if (keptN) {
    html += `<div>已入库 ${keptN} 张，收件箱原件仍在（可稍后重试移走）</div>`;
    if (kept.length) {
      html += '<ul>' + kept.slice(0, 5).map(x =>
        `<li><code>${esc(x.file || '')}</code> ${esc(x.reason || '')}</li>`).join('') + '</ul>';
    }
  }
  if (conv.length) {
    html += `<div>${conv.length} 张转换失败，已按原格式入库`
      + `（${esc(conv[0].reason || '')}）</div>`;
  }
  if (skipped.length) {
    html += '<div class="hint">跳过：</div><ul>' + skipped.slice(0, 5).map(x =>
      `<li><code>${esc(x.file || '')}</code> ${esc(x.reason || '')}</li>`).join('') + '</ul>'
      + (skipped.length > 5 ? `<div class="hint">等 ${skipped.length} 张</div>` : '');
  }
  if (failed.length) {
    html += '<div class="hint">失败：</div><ul>' + failed.slice(0, 5).map(x =>
      `<li><code>${esc(x.file || '')}</code> ${esc(x.reason || '')}</li>`).join('') + '</ul>'
      + (failed.length > 5 ? `<div class="hint">等 ${failed.length} 张</div>` : '');
  }
  if (res.over_limit) {
    html += `<div class="hint">⚠ 单次最多 500 张，另有 ${res.over_limit} 张未处理（请再点一次）</div>`;
  }
  return html;
}

function revAdoptTaskOptions(list) {
  return {
    key: 'reverse-adopt',
    mode: 'task',
    host: '#reverse-adopt-progress',
    flowId: 'rev-adopt-flow',
    countId: 'rev-adopt-count',
    area: '#reverse-adopt-task',
    note: '#reverse-adopt-note',
    label: '入库选中',
    unit: '张',
    button: '#reverse-adopt-sel',
    busyText: '正在入库…',
    scanText: '正在核对所选图片…',
    noteCurrent: true,
    countText: (done, total) => `已处理 ${done}／${total} 张`,
    task: {
      start: async () => {
        const r = await api('/api/reverse/adopt/task', { method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ files: list }) });
        if (r && r.status === 'busy') {
          const e = new Error(r.error || '已有收件箱入库任务在执行');
          e.task = r.task;
          throw e;
        }
        if (!r || (r.status !== 'ok' && r.status !== 'already')) {
          throw new Error((r && (r.error || r.message)) || '入库任务启动失败');
        }
        return r;
      },
      read: (id) => opFetchJson('/api/reverse/adopt/task?id='
        + encodeURIComponent(id), 5000),
      idOf: r => (r && r.task && r.task.id) || '',
      snapshotOf: r => (r && r.task) || {},
      intervalMs: 600,
      map: {
        running: s => s.status === 'running',
        error: s => s.status === 'error' ? (s.error || '入库失败')
          : (s.status === 'idle' ? '上次入库任务已失效，请重新点击' : ''),
        result: s => s.result,
        stage: s => s.stage === 'scanning' ? '正在核对所选图片' : '正在入库所选图片',
        done: s => s.done || 0,
        total: s => s.total || 0,
        current: s => s.current || '',
      },
    },
    resultHtml: revAdoptResultHtml,
    onDone: (res, run) => {
      const snap = (run && run.snapshot) || {};
      const rr = snap.result || res || {};
      const removed = Array.isArray(rr.removed_rels) ? rr.removed_rels : [];
      // 只按实际移走结果隐藏任务行; 原件仍在/失败的继续可见
      revDropFromRun(removed);
      const parts = [`📥 已入库 ${(rr.imported || []).length} 张`];
      if ((rr.skipped || []).length) parts.push(`⏭ 跳过 ${rr.skipped.length} 张`);
      if ((rr.failed || []).length) parts.push(`✖ 失败 ${rr.failed.length} 张`);
      if (rr.source_kept) parts.push(`📌 原件仍在 ${rr.source_kept} 张`);
      if (rr.over_limit) parts.push(`⚠ 另有 ${rr.over_limit} 张超出单次上限`);
      toast(parts.join(' · '), (rr.imported || []).length ? 'ok' : 'info');
      void loadReverseStatus();
      loadLibrary(); loadStats(); loadLibFacets(); loadTrashBadge();
    },
    onError: (e) => {
      toast('入库失败: ' + e.message, 'err');
      void loadReverseStatus();
    },
  };
}

async function executeRevAdoptBatch(list) {
  const total = list.length;
  const cap = Math.min(total, 500);
  const extra = Math.max(0, total - 500);
  if (!confirm(`把这 ${total} 张图直接加入图库？\n\n`
    + `· 本次将处理前 ${cap} 张（单次最多 500 张）`
    + (extra ? `，另有 ${extra} 张留待下一批` : '') + `\n`
    + `· 会收纳到 img/#其他来源# 并建成「自定义作品」（标题=文件名）\n`
    + `· 入库成功后移走收件箱原文件；未成功的会保留`)) return;
  await runWithProgress(revAdoptTaskOptions(list));
}

function revAdoptRepaint() {
  repaintOp('reverse-adopt');
  if (!_opRuns.has('reverse-adopt') && opSessionGet('reverse-adopt')) {
    resumeOp('reverse-adopt', revAdoptTaskOptions([]));
  }
}
window.revAdoptRepaint = revAdoptRepaint;

window.revAdopt = async function (files) {
  const list = files && files.length ? files : revSelectedRels();
  if (!list.length) { toast('先勾选要入库的图片', 'err'); return; }
  if (!files || !files.length) {
    await executeRevAdoptBatch(list);
    return;
  }
  // 行内单张: 保持旧同步入口, 不显示共用进度
  if (!confirm(`把这 ${list.length} 张图直接加入图库？\n\n会收纳到 img/${'#其他来源#'} 并建成「自定义作品」（标题=文件名），\n收件箱里的原文件会被移走（图库里有的是副本）。`)) return;
  try {
    const r = await api('/api/reverse/adopt', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ files: list }) });
    if (r.status !== 'ok') throw new Error(r.error || '入库失败');
    const parts = [`📥 已入库 ${r.imported.length} 张`];
    if ((r.skipped || []).length) parts.push(`⏭ 跳过 ${r.skipped.length} 张（${r.skipped[0].reason}）`);
    if ((r.failed || []).length) parts.push(`✖ 失败 ${r.failed.length} 张（${r.failed[0].reason}）`);
    if ((r.convert_failed || []).length) parts.push(`⚠ ${r.convert_failed.length} 张转换失败已保留原格式（${r.convert_failed[0].reason}）`);
    if (r.source_kept) parts.push(`📌 ${r.source_kept} 张已入库，收件箱原件仍在`);
    if (r.over_limit) parts.push(`⚠ 单次最多 500 张，另有 ${r.over_limit} 张未处理（请再点一次）`);
    toast(parts.join(' · '), r.imported.length ? 'ok' : 'info');
    // 只隐藏实际移走的行; 移不走/失败的行继续显示
    const removed = Array.isArray(r.removed_rels) && r.removed_rels.length
      ? r.removed_rels : (r.source_kept ? [] : list);
    revDropFromRun(removed);
    await loadReverseStatus();
    loadLibrary(); loadStats(); loadLibFacets(); loadTrashBadge();
  } catch (e) { toast('入库失败: ' + e.message, 'err'); }
};

// 🗑️ 丢弃: 送进 Windows 电脑回收站(可还原), 不是硬删
window.revDiscard = async function (files) {
  const list = files && files.length ? files : revSelectedRels();
  if (!list.length) { toast('先勾选要丢弃的图片', 'err'); return; }
  if (!confirm(`丢弃这 ${list.length} 张待反搜图片？\n\n它们会被送进 **Windows 电脑回收站**（之后仍可从那里还原）。`)) return;
  await runWithProgress({
    key: 'reverse-discard', host: '#op-progress-host',
    label: '丢弃待反搜图片', unit: '张', scanText: '正在送进回收站…',
    request: {
      run: () => api('/api/reverse/discard', { method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ files: list }) }),
      timeout: 180000,
      validate: r => (!r || r.status !== 'ok')
        ? ((r && (r.error || r.message)) || '丢弃失败') : '',
    },
    onDone: (r) => {
      toast(`已丢弃 ${r.removed} 张 · 送电脑回收站 ${r.recycled} 个`
            + (r.over_limit ? ` · ⚠ 另有 ${r.over_limit} 张超出单次上限未处理` : ''), 'ok');
      revDropFromRun(list);
      void loadReverseStatus();
    },
    onError: (e) => toast('丢弃失败: ' + e.message, 'err'),
  });
};

// 反搜收件箱「添加图片」上传进度: 共用入口的浏览器上传接法 (真实字节 → 写入 → 结果)
function revUploadFmt(n) {
  return fmtSize(Math.max(0, Number(n) || 0)) || '0 B';
}

function revUploadResultHtml(data) {
  const saved = Array.isArray(data.saved) ? data.saved : [];
  const rejected = Array.isArray(data.rejected) ? data.rejected : [];
  const details = Array.isArray(data.rejected_details)
    ? data.rejected_details : [];
  const parts = [`已添加 ${saved.length} 张`];
  if (rejected.length) parts.push(`未添加 ${rejected.length} 项`);
  let html = `<div>${esc(parts.join(' · '))}</div>`;
  if (details.length) {
    const rows = details.slice(0, 5).map(x =>
      `<li><code>${esc(x.name || '')}</code> ${esc(x.reason || '')}</li>`).join('');
    html += `<ul>${rows}</ul>`
      + (details.length > 5 ? `<div class="hint">等 ${details.length} 项</div>` : '');
  } else if (rejected.length) {
    html += `<div class="hint">${esc(rejected.slice(0, 5).join('、'))}`
      + `${rejected.length > 5 ? ' 等' : ''}</div>`;
  }
  if (rejected.length) {
    html += '<div class="hint">格式不支持或写入失败的条目未写入；修正后可重新选择。</div>';
  }
  return html;
}

function revUploadFailHtml(msg) {
  return `<span class="err-text">添加失败：${esc(msg || '未知错误')}</span>`
    + '<div class="hint">请先查看下方待反搜区，已写入的图片会显示；'
    + '不要整批重传，可重新选择后重试。</div>';
}

async function revUploadRefreshInbox() {
  try { await loadReverseStatus(); } catch (e) {}
}

function revUploadRepaint() {
  repaintOp('reverse-upload');
}
window.revUploadRepaint = revUploadRepaint;

function revUploadOptions(input) {
  const fd = new FormData();
  Array.from(input.files || []).forEach(f => fd.append('files', f));
  return {
    key: 'reverse-upload',
    mode: 'upload',
    host: '#reverse-upload-progress',
    flowId: 'rev-up-flow',
    countId: 'rev-up-count',
    area: '#reverse-upload-task',
    label: '添加图片',
    button: '#reverse-upload',
    busyText: '正在添加…',
    inputs: ['#reverse-file-input'],
    scanText: '正在上传图片…',
    upload: {
      url: '/api/reverse/upload',
      formData: fd,
      timeout: 120000,
      stage: '正在上传图片…',
      writingStage: '正在写入收件箱…',
    },
    countText: (done, total) =>
      `已上传 ${revUploadFmt(done)}／${revUploadFmt(total)}`,
    resultHtml: revUploadResultHtml,
    errorHtml: revUploadFailHtml,
    onDone: (data) => {
      const saved = Array.isArray(data.saved) ? data.saved : [];
      const rejected = Array.isArray(data.rejected) ? data.rejected : [];
      toast(`已添加 ${saved.length} 张`
        + (rejected.length ? ` · 未添加 ${rejected.length} 项` : ''),
        rejected.length ? 'warn' : 'ok');
      input.value = '';
      void revUploadRefreshInbox();
    },
    onError: () => {
      input.value = '';
      void revUploadRefreshInbox();
    },
  };
}

async function uploadReverseImages(input) {
  const files = input && input.files;
  if (!files || !files.length) return;
  const btn = $('#reverse-upload');
  if (btn && btn.disabled) {
    // 同一页面只执行本次选择一次: 正在上传时忽略新的选择
    input.value = '';
    return;
  }
  await runWithProgress(revUploadOptions(input));
}

async function startReverse(mode, files, toastMsg) {
  if (reverseRunning) return;
  reverseRunning = true;
  const btns = [$('#reverse-run'), $('#reverse-run-sel')];
  btns.forEach(b => { if (b) b.disabled = true; });
  $('#reverse-run').textContent = '⏳ 反搜进行中…';
  try {
    const startTs = Date.now();
    const archiveSel = $('#reverse-archive');
    const existSel = $('#reverse-existing');
    const body = {
      mode,
      archive: archiveSel ? archiveSel.value === '1' : true,
      existing: existSel ? existSel.value : 'copy',
      batch_size: parseInt($('#reverse-batch-size').value, 10) || 5,
      batch_break_sec: parseInt($('#reverse-batch-break').value, 10) || 30,
    };
    if (files) body.files = files;
    await api('/api/reverse/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    // 任务表: 记录本次运行要处理的文件 (选中项或当前全部待反搜), 供逐行显示进度
    revTasksHidden = false;
    // 新一轮开始 → 上次「只清空失败」摘掉的行全部恢复 (同一张图这次再失败也要看得见)
    revHiddenKeys.clear();
    revHiddenStamp = null;
    if (files) {
      revInputRunFiles = files.slice();
    } else {
      revInputRunFiles = Array.from(document.querySelectorAll('#reverse-pending-grid .rev-pick'))
        .map(cb => cb.dataset.name);   // 反搜全部 = 待反搜区所有图片 (与勾选无关)
    }
    toast(toastMsg || (files ? `已启动：反搜选中的 ${files.length} 张` : '反搜已启动，完成后这里自动显示结果'), 'ok');
    // 1s 轮询进度: running=False 且 phase=done/error 即完成 (结果文件在置位前已写完);
    // 兼容旧服务端: 结果时间更新 或 待反搜清空 也判定完成; 上限 10 分钟自动停
    clearInterval(reversePollTimer);
    let ticks = 0;
    reversePollTimer = setInterval(async () => {
      ticks++;
      const r = await loadReverseStatus();
      const p = (r && r.progress) || {};
      const remainSelected = files
        ? (r.pending || []).some(p => files.includes(p.name))
        : r.image_files > 0;
      const wroteResult = r.last_result && r.last_result.time &&
        new Date(String(r.last_result.time).replace(' ', 'T')).getTime() >= startTs - 5000;
      const oldDone = r && (wroteResult || !remainSelected);
      const finished = (p.running === false && (p.phase === 'done' || p.phase === 'error' || p.phase === 'ok') && ticks > 2)
        || oldDone;
      if (finished || ticks > 600) {
        clearInterval(reversePollTimer);
        reverseRunning = false;
        btns.forEach(b => { if (b) b.disabled = false; });
        $('#reverse-run').textContent = '▶ 反搜全部';
        updateReverseSelCount();
        renderReverseProgress(p);
        if (finished) {
          if (p.phase === 'error') toast('反搜任务异常: ' + (p.error || '未知'), 'err');
          else toast('反搜完成 ✓ 请查看结果分区（注意⚠待确认项）', 'ok');
        }
      }
    }, 1000);
  } catch (e) {
    toast('启动失败: ' + e.message, 'err');
    reverseRunning = false;
    btns.forEach(b => { if (b) b.disabled = false; });
    $('#reverse-run').textContent = '▶ 反搜全部';
  }
}

async function runReverse(onlySelected) {
  const mode = $('#reverse-mode').value;
  let files = null;
  if (onlySelected) {
    files = Array.from(document.querySelectorAll('#reverse-pending-grid .rev-pick:checked'))
      .map(cb => cb.dataset.name);
    if (!files.length) { toast('请先勾选要反搜的图片', 'err'); return; }
  }
  await startReverse(mode, files);
}

// 人工裁决: 冲突时以文件名 ID 为准, 走「按ID直查」(Pixiv 官方信息归档)
async function resolveReverseConflict(fileName) {
  await startReverse('id', [fileName], `已按文件名 ID 归档 ${fileName}（Pixiv 官方信息）`);
}

// ============ 登录 / 账户 ============
let loginPollTimer = null;

async function refreshAuth() {
  let loggedIn = false, account = null;
  try {
    const r = await api('/api/auth/status');
    loggedIn = !!r.cookies_exist;
    account = r.account || null;
  } catch (e) { /* 状态读取失败按未登录处理 */ }

  const name = account && account.name;
  authorsOnAccountChanged(account && account.user_id);
  const avatarUrl = account && account.avatar ? '/api/auth/avatar' : '';
  const avatarHtml = loggedIn
    ? (avatarUrl ? `<img src="${avatarUrl}" alt="" class="ac-avatar-img">` : '🙂')
    : '👤';

  // 顶栏头像按钮
  const avatar = $('#account-avatar'), label = $('#account-label'), menu = $('#account-menu');
  if (avatar) {
    avatar.innerHTML = avatarHtml;
    avatar.classList.toggle('ok', loggedIn);
    avatar.classList.toggle('off', !loggedIn);
  }
  if (label) label.textContent = loggedIn ? (name || '已登录') : '未登录';
  if (menu) {
    menu.innerHTML = loggedIn
      ? `<div class="menu-item disabled"><span class="account-dot ok"></span>${esc(name || '已登录')}</div>
         <button class="menu-item" onclick="openLoginAndClose()">🔑 切换 / 重新登录</button>
         <button class="menu-item danger" onclick="logoutAccount()">🚪 退出登录</button>
         <button class="menu-item" onclick="gotoSettingsAndClose()">⚙ 账户设置</button>`
      : `<div class="menu-item disabled"><span class="account-dot off"></span>当前未登录（点击头像即可登录）</div>
         <button class="menu-item accent" onclick="openLoginAndClose()">🔑 登录 Pixiv</button>
         <button class="menu-item" onclick="gotoSettingsAndClose()">⚙ 账户设置</button>`;
  }

  // 设置页账户卡片
  const acAvatar = $('#ac-avatar'), acName = $('#ac-name'), acStatus = $('#ac-status');
  if (acAvatar) {
    acAvatar.innerHTML = avatarHtml;
    acAvatar.classList.toggle('ok', loggedIn);
    acAvatar.classList.toggle('off', !loggedIn);
  }
  if (acName) acName.textContent = loggedIn ? (name || '已登录') : '未登录';
  if (acStatus) {
    acStatus.textContent = loggedIn
      ? (account && account.user_id ? `Pixiv 账号 #${account.user_id}，登录态自动注入查询/下载` : '登录态已保存，查询/下载时自动注入')
      : '点击下方按钮登录 Pixiv 账号';
  }
  const btnLogin = $('#ac-login'), btnLogout = $('#ac-logout');
  if (btnLogin) btnLogin.style.display = loggedIn ? 'none' : '';
  if (btnLogout) btnLogout.style.display = loggedIn ? '' : 'none';
}

function toggleAccountMenu(force) {
  const menu = $('#account-menu');
  if (menu) menu.classList.toggle('hidden', force === undefined ? menu.classList.contains('hidden') === false : !force);
}
window.openLoginAndClose = function () {
  toggleAccountMenu(false);
  switchTab('settings');
  startLogin();
};
window.gotoSettingsAndClose = function () {
  toggleAccountMenu(false);
  switchTab('settings');
};
window.logoutAccount = async function () {
  toggleAccountMenu(false);
  switchTab('settings');
  await doLogout();
};

// 登录: 弹出可见浏览器, 后端轮询到登录成功后【自动保存 Cookies】, 前端只需等结果
async function startLogin() {
  const btn = $('#ac-login'), cancelBtn = $('#ac-cancel-login'), hint = $('#ac-login-hint');
  try {
    await api('/api/auth/login', { method: 'POST' });
  } catch (e) { toast('打开登录浏览器失败: ' + e.message, 'err'); return; }
  if (btn) { btn.disabled = true; btn.textContent = '⏳ 等待登录…（在弹出的浏览器里操作）'; }
  if (cancelBtn) cancelBtn.style.display = '';
  if (hint) hint.style.display = '';
  toast('登录浏览器已弹出，登录成功后会自动保存 ✓', 'ok');
  clearInterval(loginPollTimer);
  loginPollTimer = setInterval(async () => {
    try {
      const st = await api('/api/auth/login-status');
      if (st.state === 'success') {
        finishLoginUI();
        toast('登录成功，欢迎 ' + ((st.account && st.account.name) || '') + ' 🎉', 'ok');
        refreshAuth();
      } else if (st.state === 'idle' && st.msg && !st.account) {
        // 窗口被关 / 超时 / 失败
        finishLoginUI();
        if (st.msg) toast(st.msg, 'err');
      }
    } catch (e) { /* 轮询偶发失败忽略 */ }
  }, 2000);
}
function finishLoginUI() {
  clearInterval(loginPollTimer);
  const btn = $('#ac-login'), cancelBtn = $('#ac-cancel-login'), hint = $('#ac-login-hint');
  if (btn) { btn.disabled = false; btn.textContent = '🔑 登录 Pixiv'; }
  if (cancelBtn) cancelBtn.style.display = 'none';
  if (hint) hint.style.display = 'none';
}
window.cancelLogin = async function () {
  try { await api('/api/auth/cancel-login', { method: 'POST' }); } catch (e) { /* ignore */ }
  finishLoginUI();
  toast('已取消登录', '');
};

async function doLogout() {
  if (!confirm('确定退出登录？将删除本地保存的 Cookies。\n（切换账号：退出后点【登录 Pixiv】，在弹出的浏览器里登录另一个号即可）')) return;
  try {
    await api('/api/auth/logout', { method: 'POST' });
    toast('已退出登录', 'ok');
  } catch (e) { toast('退出失败: ' + e.message, 'err'); }
  refreshAuth();
}
window.doLogout = doLogout;
window.startLogin = startLogin;

window.showBrowser = async function () {
  try {
    await api('/api/auth/show-browser', { method: 'POST' });
    toast('浏览器窗口即将弹出（登录态自动注入）', 'ok');
  } catch (e) { toast('失败: ' + e.message, 'err'); }
};
window.hideBrowser = async function () {
  try {
    await api('/api/auth/hide-browser', { method: 'POST' });
    toast('浏览器已隐藏，恢复后台无头运行', 'ok');
  } catch (e) { toast('失败: ' + e.message, 'err'); }
};

// ============ 🖼️ 缩略图缓存管理 (设置页) ============
// 三个操作共用同一条任务状态与设置卡片下方的进度区: 关闭设置页再回来可接回。
let _thumbsTaskTimer = null;
let _thumbsTaskStatsTick = 0;
let _thumbsLastStats = null;

const THUMB_TASK_KINDS = {
  warm: { label: '预热缩略图', verb: '已检查', unit: '张' },
  clear: { label: '清空缓存', verb: '已处理', unit: '个' },
  'clear-orphans': { label: '清理失效缩略图', verb: '已处理', unit: '张' },
};

function setThumbsButtonsBusy(busy) {
  ['#thumbs-warm-btn', '#thumbs-orphan-btn', '#thumbs-clear-btn'].forEach(sel => {
    const b = $(sel);
    if (b) b.disabled = !!busy;
  });
}

function ensureThumbsTaskControls() {
  const host = $('#thumbs-task-progress');
  if (!host) return null;
  if (host.dataset.ready !== '1') {
    host.innerHTML = opProgressHtml('thumbs-task-flow', {
        mode: 'flow', text: '正在核对缩略图…' }) +
      opProgressHtml('thumbs-task-count', {
        mode: 'count', label: '缩略图任务', text: '已处理 0／0 项', hidden: true });
    host.dataset.ready = '1';
    opRevealProgressIn(host);
  }
  return host;
}

function _thumbTaskKind(t) {
  return THUMB_TASK_KINDS[t && t.kind]
    || { label: '缩略图任务', verb: '已处理', unit: '项' };
}

function thumbsTaskResultText(t) {
  const r = t.result || {};
  const fail = Array.isArray(r.failed) ? r.failed : [];
  if (t.kind === 'warm') {
    const total = Number(r.total || 0);
    if (!total) return '没有可预热的图片';
    return `已检查 ${total} 张：已生成 ${Number(r.generated || 0)} 张，`
      + `已存在 ${Number(r.existing || 0)} 张，失败 ${Number(r.failed || 0)} 张`;
  }
  if (t.kind === 'clear') {
    const total = Number(r.total || 0);
    const deleted = Number(r.deleted || 0);
    let s;
    if (!total) s = '没有缓存文件可清理';
    else if (!fail.length) s = `已清空 ${deleted} 个缓存文件`;
    else s = `已处理 ${total} 个缓存文件：清空成功 ${deleted} 个，`
      + `未清空 ${fail.length} 个（${fail[0].error || '原因未知'}）`;
    if (r.was_warming) {
      s += r.stopped_warm ? '（已停止预热）'
                          : '（预热未能及时停止，清理可能不完整）';
    }
    return s;
  }
  if (t.kind !== 'clear-orphans') return '';
  if (!r.scan_complete) {
    const roots = (r.skipped_roots || []).join('、');
    return '部分缓存根暂时不可用'
      + (roots ? `（${roots}）` : '') + '，本次未清理';
  }
  const total = Number(r.total || 0);
  const deleted = Number(r.deleted || 0);
  if (!total) return '没有失效缩略图';
  if (!fail.length) return `已清理 ${deleted} 张失效缩略图`;
  return `已处理 ${total} 张失效缩略图：清理成功 ${deleted} 张，`
    + `未清理 ${fail.length} 张（${fail[0].error || '原因未知'}）`;
}

function paintThumbsTask(t) {
  const area = $('#thumbs-task');
  if (!area) return;
  if (!t || !t.state || t.state === 'idle') {
    area.classList.add('hidden');
    setThumbsButtonsBusy(false);
    return;
  }
  ensureThumbsTaskControls();
  area.classList.remove('hidden');
  const running = t.state === 'running';
  const total = Number(t.total || 0);
  const done = Math.min(Number(t.done || 0), total || Number(t.done || 0));
  const counting = running && total > 0;
  const kind = _thumbTaskKind(t);
  const stage = t.stage || '正在核对缩略图';
  opProgressPaint('thumbs-task-flow', {
    mode: 'flow', hidden: !running || counting, stage,
    text: stage + '…',
  });
  opProgressPaint('thumbs-task-count', {
    mode: 'count', hidden: !counting, done, total,
    label: kind.label, stage,
    text: `${kind.verb} ${done}／${total} ${kind.unit}`,
  });
  const note = $('#thumbs-task-note');
  if (note) {
    if (running) note.textContent = stage + '…';
    else if (t.state === 'error') note.textContent = '失败：' + (t.error || '未知错误');
    else note.textContent = thumbsTaskResultText(t) || t.message || '任务完成';
  }
  setThumbsButtonsBusy(running);
}

async function refreshThumbsStatsOnly() {
  const box = $('#thumbs-stats');
  if (!box) return null;
  let d = null;
  try {
    d = await api('/api/thumbs/stats');
  } catch (e) {
    box.innerHTML = `<span class="hint">读取失败: ${esc(e.message)}</span>`;
    return null;
  }
  _thumbsLastStats = d;
  const skipped = d.skipped_roots || [];
  const invalid = Number(d.orphans || 0);
  const warmTxt = d.warming ? '　<span class="tag" style="background:#fff3cd;color:#856404">预热中…</span>'
    : (d.done ? '　<span class="tag" style="background:#d4edda;color:#155724">已完成</span>'
       : '　<span class="tag">未预热</span>');
  box.innerHTML = `缓存文件 <strong>${d.count}</strong> 个，占用 <strong>${d.size_mb} MB</strong>` +
    (skipped.length
      ? `；<span class="err-text">失效缩略图暂不可统计（缓存根不可用：${esc(skipped.join('、'))}）</span>`
      : (invalid ? `，其中<strong class="err-text">失效缩略图 ${invalid}</strong> 张` : '')) +
    warmTxt;
  return d;
}

function startThumbsTaskPolling() {
  if (_thumbsTaskTimer) return;
  _thumbsTaskStatsTick = 0;
  const tick = async () => {
    let r = null;
    try {
      r = await api('/api/thumbs/task');
    } catch (e) {
      return;
    }
    const t = r && r.task;
    if (!t) return;
    paintThumbsTask(t);
    _thumbsTaskStatsTick += 1;
    if (_thumbsTaskStatsTick % 4 === 0) refreshThumbsStatsOnly();
    if (t.state !== 'running') {
      clearInterval(_thumbsTaskTimer);
      _thumbsTaskTimer = null;
      await refreshThumbsStatsOnly();
    }
  };
  tick();
  _thumbsTaskTimer = setInterval(tick, 500);
}

async function loadThumbsTask() {
  let r = null;
  try {
    r = await api('/api/thumbs/task');
  } catch (e) {
    return;
  }
  const t = r && r.task;
  paintThumbsTask(t || { state: 'idle' });
  if (t && t.state === 'running') startThumbsTaskPolling();
  else if (_thumbsTaskTimer) {
    clearInterval(_thumbsTaskTimer);
    _thumbsTaskTimer = null;
  }
}

async function loadThumbsStats() {
  await refreshThumbsStatsOnly();
  await loadThumbsTask();
}

async function startThumbsTask(action) {
  if (_thumbsTaskTimer) return;   // 已在跟踪, 不重复启动
  setThumbsButtonsBusy(true);
  let r = null;
  try {
    r = await api('/api/thumbs/task', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
    });
  } catch (e) {
    setThumbsButtonsBusy(false);
    toast('失败：' + e.message, 'err');
    return;
  }
  if (r && r.task) paintThumbsTask(r.task);
  if (r && r.status === 'ok' && r.task && r.task.state === 'running') {
    startThumbsTaskPolling();
  } else if (r && r.busy) {
    toast(r.message || '已有另一项缩略图任务正在执行', 'warn');
    startThumbsTaskPolling();
  } else {
    setThumbsButtonsBusy(false);
    if (r && r.error) toast('失败：' + r.error, 'err');
  }
}

async function warmThumbs() {
  await startThumbsTask('warm');
}

async function clearThumbs() {
  if (!confirm('确认清空缩略图缓存？下次浏览原图时会自动重建（不影响原图）')) return;
  await startThumbsTask('clear');
}

async function clearThumbsOrphans() {
  const n = Number((_thumbsLastStats || {}).orphans || 0);
  if (!confirm((n ? `清理 ${n} 张失效缩略图？` : '清理失效缩略图？')
               + '原图不会被删除。')) return;
  await startThumbsTask('clear-orphans');
}

// ============ 退出程序 (设置页) ============
// 全屏遮罩 + 尝试关闭本标签页。多窗口场景下每个标签页各自收到 app_quit 事件后调用,
// 保证一次退出全部关闭, 而不是只关点击的那个。
function showExitMask() {
  if (document.getElementById('quit-mask')) return;  // 已有遮罩不重复叠加
  const mask = document.createElement('div');
  mask.id = 'quit-mask';
  mask.style.cssText = 'position:fixed;inset:0;background:rgba(20,22,28,.92);z-index:99999;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;color:#e8eaed;font-size:18px';
  mask.innerHTML = '<div style="width:44px;height:44px;display:flex;align-items:center;justify-content:center">'
    + '<svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="#e8eaed" stroke-width="2"'
    + ' stroke-linecap="round" stroke-linejoin="round">'
    + '<path d="M12 3v9"/>'
    + '<path d="M6.2 5.8a8 8 0 1 0 11.6 0"/></svg></div>'
    + '<div>程序正在退出</div><div style="font-size:13px;color:#9aa0a6">正在关闭标签页…</div>';
  document.body.appendChild(mask);
  // 尝试关闭当前标签页 (Chromium 允许关闭导航栈 < 2 条的页面, 本 SPA 不产生历史记录):
  // 若浏览器只剩当前这一个标签页, 关闭它即连浏览器窗口一起退出。
  setTimeout(() => { try { window.close(); } catch (e) { /* 被浏览器拦截则保留遮罩, 提示用户手动关闭 */ } }, 600);
}

window.quitApp = async function () {
  if (!confirm('确认退出程序？\n\n• 后台服务将完全停止，所有占用端口立即释放\n• 浏览器驱动等后台进程一并关闭\n• 退出后本页面无法继续操作，下次使用需重新启动程序')) return;
  try {
    const result = await api('/api/app/quit', { method: 'POST' });
    if (result?.status === 'quitting' || result?.status === 'already_quitting') {
      showExitMask();
    } else {
      toast(result?.error || '退出请求未确认，请重试', 'err');
    }
  } catch (e) {
    // SSE 可能先于 HTTP 响应到达。未收到退出广播时保留页面，允许重试。
    if (!document.getElementById('quit-mask')) toast('未收到退出确认，请检查连接后重试', 'err');
  }
};

// ============ 🧭 首次使用引导 ============
// 只在全新环境自动出现一次: 后端按「没完成过引导 + 没有数据库/登录态」判定。
// 设置页「🧭 使用引导」可随时重看, 手动打开不会改写完成标记。
let obStep = 0, obManual = false, obChangedPath = false, obData = {}, obLoginTimer = null;
const OB_STEPS = ['存放位置', '登录 Pixiv', '准备完成'];

function obLoggedIn() {
  return !!((obData.auth || {}).cookies_exist);
}

function obPathRows() {
  const eff = (obData.paths || {}).effective || {};
  return `
    <div class="ob-label">数据目录<span class="ob-sub">数据库 · 日志 · 缩略图</span></div>
    <div class="ob-path">${esc(eff.data_root || '读取中…')}</div>
    <div class="ob-label" style="margin-top:12px">图片目录<span class="ob-sub">原始图片，体积大</span></div>
    <div class="ob-path">${esc(eff.img || '读取中…')}</div>`;
}

function obEnvLine() {
  const env = obData.env || {};
  const edge = (env.edge || {}).version || '未检测到';
  const drv = env.driver || {};
  let s = '本机 Edge ' + edge;
  if (!drv.bundled) s += ' · 未内置驱动，启动浏览器时自动获取匹配版本';
  else if (drv.matched) s += ' · 内置驱动 ' + drv.version + ' 可用';
  else s += ' · 内置驱动 ' + drv.version + ' 与本机不一致，启动浏览器时自动使用匹配版本';
  return s;
}

function obStepHtml() {
  if (obStep === 0) {
    return `
      <div id="ob-title" class="ob-title">把文件放在合适的位置</div>
      <p class="ob-lead">图片、数据库、日志都保存在本机，不经过中转服务器。默认放在程序目录；图片体积大，建议换到空间充足的非系统盘。</p>
      ${obPathRows()}
      <div class="btn-row" style="margin-top:14px">
        <button class="btn ghost" type="button" onclick="obPick('img')">更换图片目录</button>
        <button class="btn ghost" type="button" onclick="obPick('data')">更换数据目录</button>
      </div>
      ${obChangedPath
        ? '<div class="ob-warn">路径已保存，重启 Vixiq 后生效。</div>'
        : '<div class="ob-tip">保持默认也可以，之后可在「设置 → 数据与路径」修改。</div>'}`;
  }
  if (obStep === 1) {
    const acc = ((obData.auth || {}).account) || {};
    return `
      <div id="ob-title" class="ob-title">登录 Pixiv</div>
      <p class="ob-lead">查询、下载、收藏需要登录态。登录信息经系统加密后只保存在本机。</p>
      <div class="ob-account">
        <div class="ob-avatar${obLoggedIn() ? ' ok' : ''}">${obLoggedIn() ? '✓' : '👤'}</div>
        <div>
          <div class="ob-account-name">${obLoggedIn() ? esc(acc.name || '已登录') : '未登录'}</div>
          <div class="ob-sub">${obLoggedIn() ? '登录态已保存，查询和下载会自动使用' : '可以稍后再登录，但下载等功能需要登录'}</div>
        </div>
      </div>
      <div class="btn-row" style="margin-top:14px">
        <button id="ob-login" class="btn ${obLoggedIn() ? 'ghost' : 'accent'}" type="button" onclick="obLogin()">
          ${obLoggedIn() ? '重新登录' : '🔑 登录 Pixiv'}
        </button>
      </div>
      <div id="ob-login-hint" class="ob-tip hidden">登录窗口已打开，完成后自动保存。</div>
      <div class="ob-env">${esc(obEnvLine())}</div>`;
  }
  const eff = (obData.paths || {}).effective || {};
  const autoOpen = obManual ? !!((obData.launcher || {}).auto_open_browser) : true;
  // 新用户默认「关页面即退出」: 否则程序常驻托盘, 用户以为已经关了,
  // 去删程序文件夹却提示被占用 (msedgedriver/vixiq.exe 还活着)
  const exitOnClose = obManual ? !!((obData.launcher || {}).exit_on_browser_close) : true;
  return `
    <div id="ob-title" class="ob-title">准备完成</div>
    <div class="ob-summary">
      <div><span>数据目录</span><code>${esc(eff.data_root || '')}</code></div>
      <div><span>图片目录</span><code>${esc(eff.img || '')}</code></div>
      <div><span>登录状态</span><code>${obLoggedIn() ? '已登录' : '未登录'}</code></div>
    </div>
    <label class="ob-check"><input type="checkbox" id="ob-autoopen" ${autoOpen ? 'checked' : ''}> 启动时自动打开界面</label>
    <label class="ob-check"><input type="checkbox" id="ob-exitclose" ${exitOnClose ? 'checked' : ''}> 关闭页面后退出程序</label>
    <div class="ob-tip">不勾选「关闭页面后退出」时程序留在托盘后台运行（桌面壁纸、后台下载需要）；彻底退出请右键托盘图标。</div>
    ${obChangedPath ? '<div class="ob-warn">路径已保存，需要重启 Vixiq 后生效。</div>' : ''}`;
}

function obRender() {
  const body = $('#ob-body');
  if (!body) return;
  const dots = $('#ob-dots');
  if (dots) {
    dots.innerHTML = OB_STEPS.map((t, i) =>
      `<span class="ob-dot${i === obStep ? ' active' : ''}" title="${esc(t)}"></span>`).join('');
  }
  const back = $('#ob-back'), next = $('#ob-next'), skip = $('#ob-skip');
  if (back) back.style.visibility = obStep === 0 ? 'hidden' : '';
  if (next) next.textContent = obStep === 2 ? '开始使用' : '下一步';
  if (skip) skip.textContent = obManual ? '关闭' : '跳过';
  body.innerHTML = obStepHtml();
}

async function openOnboarding(manual) {
  obManual = !!manual;
  obStep = 0;
  obChangedPath = false;
  obData = {};
  try { obData.paths = await api('/api/paths'); } catch (e) { /* 读不到仍然可引导 */ }
  try { obData.auth = await api('/api/auth/status'); } catch (e) { /* 同上 */ }
  try { obData.env = await api('/api/env'); } catch (e) { /* 同上 */ }
  try { obData.launcher = await api('/api/launcher'); } catch (e) { /* 同上 */ }
  obRender();
  const mask = $('#onboarding');
  if (mask) mask.classList.remove('hidden');
  document.body.classList.add('ob-open');
}
window.openOnboarding = openOnboarding;

function obClose() {
  clearInterval(obLoginTimer);
  obLoginTimer = null;
  const mask = $('#onboarding');
  if (mask) mask.classList.add('hidden');
  document.body.classList.remove('ob-open');
}

async function obPick(which) {
  toast('已打开系统「选择文件夹」窗口，请在弹出的窗口中选择', 'ok');
  try {
    const r = await api('/api/paths/pick', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ which }),
    });
    if (r && r.cancelled) return;
    if (!r || r.ok !== true) throw new Error((r && r.error) || '保存失败');
    obData.paths = r;
    obChangedPath = true;
    obRender();
  } catch (e) { toast('选择文件夹失败: ' + (e.message || e), 'err'); }
}
window.obPick = obPick;

async function obLogin() {
  try { await api('/api/auth/login', { method: 'POST' }); }
  catch (e) { toast('打开登录浏览器失败: ' + (e.message || e), 'err'); return; }
  const btn = $('#ob-login'), hint = $('#ob-login-hint');
  if (btn) { btn.disabled = true; btn.textContent = '⏳ 等待登录…'; }
  if (hint) hint.classList.remove('hidden');
  clearInterval(obLoginTimer);
  obLoginTimer = setInterval(async () => {
    try {
      const st = await api('/api/auth/login-status');
      if (st.state === 'success') {
        clearInterval(obLoginTimer); obLoginTimer = null;
        try { obData.auth = await api('/api/auth/status'); } catch (e) { /* 忽略 */ }
        obRender();
        refreshAuth();
        toast('登录成功', 'ok');
      } else if (st.state === 'idle' && st.msg && !st.account) {
        clearInterval(obLoginTimer); obLoginTimer = null;
        if (hint) hint.classList.add('hidden');
        if (btn) { btn.disabled = false; btn.textContent = '🔑 登录 Pixiv'; }
        toast(st.msg, 'err');
      }
    } catch (e) { /* 轮询偶发失败忽略 */ }
  }, 2000);
}
window.obLogin = obLogin;

async function obFinish() {
  const chk = $('#ob-autoopen'), chkExit = $('#ob-exitclose');
  const upd = {};
  if (chk) upd.auto_open_browser = !!chk.checked;
  if (chkExit) upd.exit_on_browser_close = !!chkExit.checked;
  if (Object.keys(upd).length) {
    try {
      await api('/api/launcher', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(upd),
      });
    } catch (e) { /* 保存失败不挡引导结束 */ }
  }
  if (!obManual) {
    try { await api('/api/onboarding/complete', { method: 'POST' }); } catch (e) { /* 忽略 */ }
  }
  const changed = obChangedPath;
  obClose();
  if (!obManual) switchTab('search');
  if (changed) toast('路径已保存，重启 Vixiq 后生效', '');
}

async function obSkip() {
  if (obManual) { obClose(); return; }
  try { await api('/api/onboarding/complete', { method: 'POST' }); } catch (e) { /* 忽略 */ }
  obClose();
  toast('已跳过引导，可在「设置」里重新打开', '');
}

function obNext() {
  if (obStep < OB_STEPS.length - 1) { obStep++; obRender(); }
  else obFinish();
}

function obBack() {
  if (obStep > 0) { obStep--; obRender(); }
}

// ============ 事件绑定 / 初始化 ============
// 输入框右侧小叉叉: 有内容时显示, 点击清空文本并触发 onClear
function attachInputClear(input, onClear) {
  const wrap = input.closest('.search-box, .combo');
  const btn = wrap && wrap.querySelector('.input-clear');
  if (!wrap || !btn) return;
  const sync = () => { btn.hidden = !input.value.trim(); };
  // 把 sync 挂到元素上: 外部代码想"静默改值后刷新小叉叉"时直接调它 ——
  // 以前是派发假 input 事件来触发 sync, 但 input 事件同时是「展开下拉面板」的触发器,
  // 于是点一次作者名会把作者/标签两个下拉框一起弹开。
  input._clearSync = sync;
  input.addEventListener('input', sync);
  input.addEventListener('keyup', sync);
  btn.addEventListener('click', () => {
    input.value = '';
    sync();
    input.focus();
    if (onClear) onClear();
  });
  sync();
}

// ---- 手机筛选抽屉: 窄屏把图库筛选栏收进底部抽屉 (2026-12-02) ----
function initMobileFilterSheet() {
  const btn = $('#lib-filter-btn');
  const sheet = $('#lib-filters');
  if (!btn || !sheet) return;
  const done = $('#lib-filter-done');
  const setOpen = (open) => {
    sheet.classList.toggle('m-open', open);
    document.body.classList.toggle('lib-filter-open', open);
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
      const first = sheet.querySelector('input, select, button');
      if (first) setTimeout(() => first.focus({ preventScroll: true }), 60);
    }
  };
  btn.addEventListener('click', () => setOpen(!sheet.classList.contains('m-open')));
  if (done) done.addEventListener('click', () => setOpen(false));
  document.addEventListener('click', (e) => {
    if (!document.body.classList.contains('lib-filter-open')) return;
    if (e.target.closest('#lib-filters, #lib-filter-btn')) return;
    setOpen(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && document.body.classList.contains('lib-filter-open')) setOpen(false);
  });
  document.addEventListener('vixiq:tab-change', () => setOpen(false));
}

// ---- 设置页分组折叠: 记住每组的开合状态; 窄屏首次进入默认折叠 ----
const SETTINGS_COLLAPSE_KEY = 'vixiq.settings.collapsed';
function initSettingsCollapse() {
  const groups = $$('#tab-settings .set-group');
  if (!groups.length) return;
  let collapsed = {};
  try { collapsed = JSON.parse(localStorage.getItem(SETTINGS_COLLAPSE_KEY) || '{}') || {}; }
  catch (e) { collapsed = {}; }
  const narrow = window.matchMedia('(max-width: 760px)');
  groups.forEach((g, i) => {
    const h = g.querySelector(':scope > h4');
    if (!h) return;
    const key = (h.textContent || '').trim() || `group-${i}`;
    if (!(key in collapsed) && narrow.matches) collapsed[key] = true;
    h.classList.add('set-group-toggle');
    h.setAttribute('role', 'button');
    h.setAttribute('tabindex', '0');
    const paint = () => {
      const on = !!collapsed[key];
      g.classList.toggle('is-collapsed', on);
      h.setAttribute('aria-expanded', on ? 'false' : 'true');
    };
    const toggle = () => {
      collapsed[key] = !collapsed[key];
      try { localStorage.setItem(SETTINGS_COLLAPSE_KEY, JSON.stringify(collapsed)); } catch (e) {}
      paint();
    };
    h.addEventListener('click', toggle);
    h.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
    });
    paint();
  });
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

// ---- PWA: 注册离线壳 Service Worker (HTTPS/本机回环才可用) ----
function initPwa() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
}

function bind() {
  // 顶栏搜索: 切到「查询」页 + 激活「搜索作品」子页再搜
  const startSearchFromBar = () => {
    $$('.tab').forEach(x => x.classList.toggle('active', x.dataset.tab === 'search'));
    $$('.tabpage').forEach(p => p.classList.toggle('active', p.id === 'tab-search'));
    // 顶栏发起的是**新搜索** → 撤掉「从关键词结果进作者详情」的返回点
    authorDetailBack = null;
    // 尊重用户当前选中的类型子页(artwork/author), 不再强制重置为作品
    doSearch($('#search-input').value);
  };
  $('#search-form').addEventListener('submit', (e) => { e.preventDefault(); startSearchFromBar(); });
  $('#search-btn').addEventListener('click', startSearchFromBar);
  // 显式监听 Enter: 保证焦点在输入框时按回车必触发搜索 (表单隐式提交在某些环境不可靠)
  $('#search-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); startSearchFromBar(); }
  });
  // 顶栏搜索框小叉叉: 清空文本 (不触发搜索, 让用户重新输入)
  attachInputClear($('#search-input'), null);

  // 「查询」页内 作品/作者 双子页切换 (点击切换才开始搜对应类型)
  // 只绑 [data-scope] 的: 推荐区的 .feed-kind 按钮也带 .sstab 样式, 不该走这条
  $$('.sstab[data-scope]').forEach(b => b.addEventListener('click', () => setSearchScope(b.dataset.scope)));

  // 推荐区  来源切换 + 刷新
  $$('.feed-kind').forEach(b => b.addEventListener('click', () => setFeedKind(b.dataset.kind)));
  const feedRefresh = $('#search-feed-refresh');
  if (feedRefresh) feedRefresh.addEventListener('click', () => loadFeed(true));

  // 🚫 隐藏 AI 作品  就地重渲染缓存里的原始响应 —— 不重新联网,
  // 切一下按钮不该再打一次 pixiv。
  (function () {
    const btn = $('#search-hide-ai');
    if (!btn) return;
    const paint = () => btn.classList.toggle('active', searchHideAi);
    paint();
    btn.addEventListener('click', async () => {
      searchHideAi = !searchHideAi;
      try { localStorage.setItem('vixiq.searchHideAi', searchHideAi ? '1' : '0'); } catch (e) {}
      paint();
      toast(searchHideAi ? '🚫 已隐藏 AI 作品' : '👁 已显示 AI 作品', 'ok');
      const cached = searchCache[searchScope];
      const sbox = $('#search-result');
      if (cached && cached.res && sbox && sbox.innerHTML.trim()) {
        renderSearch(sbox, cached.res);
        cached.html = sbox.innerHTML;
      }
      // 推荐区也要跟着变。排行榜那批的 AI 标记是「按需联网补」的 —— 第一次拨开
      // 「隐藏 AI」必须重取一次, 否则拿一份全是"未知"的缓存去过滤 = 一张都藏不掉。
      if (!$('#search-feed').hidden) {
        if (searchHideAi && feedNeedsAi(feedKind)) await loadFeed();
        else if (feedCache[feedKind]) renderFeed(feedCache[feedKind]);
      }
    });
  })();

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
      if (e.target.closest('a, button, input, select, textarea, .w-actions, .w-path')) return;
      const card = e.target.closest('.work-card');
      if (!card || !card.dataset.aid) return;
      if (dragged) { dragged = false; return; }   // 拖选文字/图片, 不打开
      dragged = false;
      window.openRemoteLightbox(card);
    });
  });

  // 只绑真正的页面 tab: 叠三角 #mgmt-peek 也带 .tab 类 (只是长得像标签),
  // 它没有 data-tab —— 一起绑会把 switchTab(undefined) 跑一遍, 所有 tabpage 同时失活,
  // 表现就是「点一下三角形, 列表整个空白」(2026-11-17 实测)。
  $$('.tab[data-tab]').forEach(t => t.addEventListener('click', () => switchTab(t.dataset.tab)));

  // ---- 手机底部导航 (窄屏显示): 与顶部 tabs 同一套 switchTab ----
  $$('.m-tab[data-mtab]').forEach(btn => btn.addEventListener('click', () => switchTab(btn.dataset.mtab)));
  const mMore = $('.m-more'), mSheet = $('#m-more-sheet');
  if (mMore && mSheet) {
    const closeSheet = () => {
      mSheet.classList.add('hidden');
      mMore.setAttribute('aria-expanded', 'false');
    };
    mMore.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const willOpen = mSheet.classList.contains('hidden');
      mSheet.classList.toggle('hidden', !willOpen);
      mMore.setAttribute('aria-expanded', String(willOpen));
    });
    mSheet.addEventListener('click', (ev) => {
      const b = ev.target.closest('button[data-mtab]');
      if (b) switchTab(b.dataset.mtab);      // switchTab 自己会收起 sheet
      else if (ev.target.closest('.m-sheet-close')) closeSheet();
    });
  }

  // 顶栏头像按钮: 点击展开账户菜单; 点击菜单外区域自动收起
  $('#account-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    toggleAccountMenu();
  });
  document.addEventListener('click', (e) => {
    const menu = $('#account-menu');
    if (menu && !menu.classList.contains('hidden') &&
        !menu.contains(e.target) && !$('#account-btn').contains(e.target)) {
      toggleAccountMenu(false);
    }
  });

  $('#dl-run').addEventListener('click', runDownload);
  $('#dl-stop').addEventListener('click', stopTasks);
  $('#dl-clear').addEventListener('click', clearTasks);
  $('#dl-retry-failed').addEventListener('click', retryFailedTasks);
  // 任务页: 四栏 / 缩略图 / 排序
  $$('#task-filters .filter-btn').forEach(b => b.addEventListener('click', () => setTaskFilter(b.dataset.f)));
  $('#task-show-thumb').addEventListener('click', () => {
    $('#task-show-thumb').classList.toggle('active');
    toggleTaskThumb();
  });
  $('#task-order').addEventListener('click', toggleTaskOrder);

  $('#lib-backup').addEventListener('click', openBackupCenter);
  $('#lib-tidy-btn').addEventListener('click', openTidyPreview);
  $('#lib-search-btn').addEventListener('click', searchLibrary);
  $('#lib-search-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') searchLibrary(); });
  // 图库搜索框小叉叉: 清空文本并回到第 1 页 (等同全部作品)
  attachInputClear($('#lib-search-input'), () => loadLibrary());
  $('#lib-recent-btn').addEventListener('click', loadLibraryRecent);
  $('#lib-selfcheck-btn').addEventListener('click', runSelfCheck);
  $('#lib-src-manage').addEventListener('click', openSourceManager);
  $('#lib-tagcat-manage').addEventListener('click', openTagCategoryManager);
  // 筛选栏两行布局 + 窄屏「更多筛选」
  initGalleryFilterLayout();
  initMobileFilterSheet();
  initSettingsCollapse();
  initStatsTagToggle();
  initStatsJumps();
  initPwa();
  $$('#lib-view-toggle .view-btn').forEach(b => b.addEventListener('click', () => setLibView(b.dataset.view)));
  $$('#lib-data-toggle .view-btn').forEach(b => b.addEventListener('click', () => setLibDataView(b.dataset.view)));

  // 图库筛选 / 排序 / 批量操作
  ['#lib-f-type', '#lib-f-status', '#lib-f-source', '#lib-f-r18', '#lib-f-ai', '#lib-f-sort'].forEach(sel => {
    $(sel).addEventListener('change', (e) => {
      const map = { '#lib-f-type': 'type', '#lib-f-status': 'status', '#lib-f-source': 'source', '#lib-f-r18': 'r18', '#lib-f-ai': 'ai', '#lib-f-sort': 'sort' };
      libFilters[map[sel]] = e.target.value;
      loadLibrary();
    });
  });
  // 启动时把排序下拉同步为**真实状态** (HTML 里的 selected 只是初始显示;
  // 曾出现 HTML 默认项与 libFilters.sort 不一致 → 下拉显示「按入库」实际按「修改时间」查询)
  $('#lib-f-sort').value = libFilters.sort;
  syncLibOrderButton();
  $('#lib-f-order').addEventListener('click', () => {
    libFilters.order = libFilters.order === 'desc' ? 'asc' : 'desc';
    syncLibOrderButton();
    loadLibrary();
  });
  // 异常筛选: 下拉单选 (缺元数据 / 缺失文件 / 已失效), 可与其它条件叠加
  $('#lib-f-anomaly').addEventListener('change', (e) => {
    setLibMissingMode(e.target.value);
  });
  $('#lib-sel-all').addEventListener('click', () => {
    const on = $('#lib-sel-all').classList.toggle('active');
    $$('#lib-result input[data-key]').forEach(cb => {
      cb.checked = on;
      if (on) libSelected.add(String(cb.dataset.key));
    });
    if (!on) libSelected.clear();
    syncLibSelUI();
  });
  $('#lib-sel-clear').addEventListener('click', () => {
    libSelected.clear();
    _libAnchor = null;
    $$('#lib-result input[data-key]').forEach(cb => { cb.checked = false; });
    syncLibSelUI();
  });
  $('#lib-batch-del').addEventListener('click', libBatchDelete);
  $('#lib-batch-edit').addEventListener('click', openBatchEdit);
  $('#lib-batch-merge').addEventListener('click', openMergeImages);
  $('#lib-batch-split').addEventListener('click', openSplitImages);
  $('#lib-batch-srcsearch').addEventListener('click', batchSourceSearch);
  $('#lib-batch-addcart').addEventListener('click', libBatchAddCart);
  $('#lib-batch-repair').addEventListener('click', () => { closeLibRedownload(); libBatchRepair(); });
  $('#lib-batch-addcart').addEventListener('click', () => closeLibRedownload());
  $('#lib-selection-info').addEventListener('click', libSelectionInfo);
  $('#lib-redownload-btn').addEventListener('click', () => {
    const menu = $('#lib-redownload-menu'); menu.hidden = !menu.hidden;
    $('#lib-redownload-btn').setAttribute('aria-expanded', String(!menu.hidden));
    if (!menu.hidden) $('#lib-batch-addcart').focus();
  });
  document.addEventListener('click', e => { if (!e.target.closest('.lib-redownload')) closeLibRedownload(); });
  $('#lib-redownload-menu').addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.preventDefault(); closeLibRedownload(true); }
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
      e.preventDefault();
      const choices = [...$('#lib-redownload-menu').querySelectorAll('button:not(:disabled)')];
      const i = choices.indexOf(document.activeElement);
      choices[e.key === 'Home' ? 0 : e.key === 'End' ? choices.length - 1 : (i + (e.key === 'ArrowUp' ? -1 : 1) + choices.length) % choices.length]?.focus();
    }
  });

  // 作者管理页
  initAuthorsToolbarLayout();
  $('#authors-search-btn').addEventListener('click', () => {
    authorsResetShiftAnchor(); loadAuthors();
  });
  $('#authors-search-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { authorsResetShiftAnchor(); loadAuthors(); }
  });
  // 作者搜索框小叉叉: 清空文本后重新加载 (状态/来源筛选保留)
  attachInputClear($('#authors-search-input'), () => {
    authorsResetShiftAnchor(); loadAuthors();
  });
  ['#authors-f-status', '#authors-f-source'].forEach(sel => {
    $(sel).addEventListener('change', () => {
      authorsResetShiftAnchor(); loadAuthors();
    });
  });
  // 统一点击处理: 普通/Shift/键盘 Space 都走同一套勾选逻辑
  const authorsResult = $('#authors-result');
  if (authorsResult) {
    authorsResult.addEventListener('click', authorsPickClick);
    authorsResult.addEventListener('keydown', authorsPickKeydown);
  }

  $('#reverse-run').addEventListener('click', () => runReverse(false));
  $('#reverse-run-sel').addEventListener('click', () => runReverse(true));
  // 识别不出来的图的出路: 手动入库 / 丢弃
  $('#reverse-adopt-sel').addEventListener('click', () => revAdopt(null));
  $('#reverse-drop-sel').addEventListener('click', () => revDiscard(null));
  $('#reverse-upload').addEventListener('click', () => $('#reverse-file-input').click());
  $('#reverse-clear').addEventListener('click', async () => {
    if (!confirm('确认清空待反搜区？\n\n该目录下所有图片（含 not_found 子目录）会被送进 **Windows 电脑回收站**，之后仍可从那里还原。')) return;
    await runWithProgress({
      key: 'reverse-clear', host: '#op-progress-host',
      label: '清空待反搜区', unit: '张', scanText: '正在清空待反搜区…',
      request: {
        run: () => api('/api/reverse/clear', { method: 'POST' }),
        timeout: 180000,
        validate: r => (!r || !r.ok)
          ? ((r && (r.error || r.message)) || '清空失败') : '',
      },
      onDone: (r) => {
        toast(`已清空待反搜区（${r.removed} 张进电脑回收站）`, 'ok');
        void loadReverseStatus();
      },
      onError: (e) => toast('清空失败: ' + e.message, 'err'),
    });
  });
  $('#reverse-clear-result').addEventListener('click', async () => {
    try {
      await api('/api/reverse/clear-result', { method: 'POST' });
      toast('已清空最近一次反搜结果', 'ok');
      clearReverseTasks();
    } catch (e) { toast('清空失败: ' + e.message, 'err'); }
  });
  // 反搜任务表: 分栏筛选 + 清空 (下载页式任务视图)
  $$('#rev-task-filters .filter-btn').forEach(b => b.addEventListener('click', () => {
    revTaskFilter = b.dataset.f;
    $$('#rev-task-filters .filter-btn').forEach(x => x.classList.toggle('active', x === b));
    loadReverseStatus();
  }));
  $('#rev-task-clear').addEventListener('click', () => { clearReverseTasks(); toast('已清空任务列表（只清这张列表，不动文件与图库记录）', 'ok'); });
  $('#rev-task-clear-failed').addEventListener('click', clearReverseFailedTasks);
  $('#reverse-file-input').addEventListener('change', e => uploadReverseImages(e.target));
  $('#reverse-check-all').addEventListener('change', e => {
    document.querySelectorAll('#reverse-pending-grid .rev-pick')
      .forEach(cb => { cb.checked = e.target.checked; });
    updateReverseSelCount();
  });

  // 设置页账户卡片按钮
  $('#ac-login').addEventListener('click', startLogin);
  $('#ac-logout').addEventListener('click', doLogout);
  $('#ac-cancel-login').addEventListener('click', cancelLogin);
  $('#ac-show-browser').addEventListener('click', showBrowser);
  $('#ac-hide-browser').addEventListener('click', hideBrowser);
  // 缩略图缓存管理 (设置页)
  $('#thumbs-warm-btn').addEventListener('click', warmThumbs);
  $('#thumbs-orphan-btn').addEventListener('click', clearThumbsOrphans);
  $('#thumbs-clear-btn').addEventListener('click', clearThumbs);
  // 安全模式 (设置页): R18 打码开关
  $('#safemode-toggle').addEventListener('click', toggleSafemode);
  // 入库格式 (设置页): 入库时自动转为 PNG
  const _ingestToggle = $('#ingest-auto-png-toggle');
  if (_ingestToggle) _ingestToggle.addEventListener('click', toggleIngestFormat);
  // 下载后自动收藏 (设置页): 开关 + 公开/非公开
  $('#autobook-toggle').addEventListener('click', toggleAutoBookmark);
  $('#autobook-vis').addEventListener('change', function () {
    setBookmarkVisibility(this.value);
  });
  // 启动与托盘 (设置页): 事件委托, 几个开关共用一个处理器
  const _lz = $('#launcher-switches');
  if (_lz) _lz.addEventListener('click', e => {
    const b = e.target.closest('button[data-k]');
    if (b) toggleLauncher(b.dataset.k);
  });
  $('#top-quit-btn').addEventListener('click', quitApp);

  // 🧭 首次使用引导的上一页/下一页/跳过
  const obNextBtn = $('#ob-next'), obBackBtn = $('#ob-back'), obSkipBtn = $('#ob-skip');
  if (obNextBtn) obNextBtn.addEventListener('click', obNext);
  if (obBackBtn) obBackBtn.addEventListener('click', obBack);
  if (obSkipBtn) obSkipBtn.addEventListener('click', obSkip);

  // 图库同步按钮 + 「仅看缺失文件」筛选 (走后端, 与缺元数据 AND)
  // 手动同步复用智能刷新的后台进度条: 阶段/计数/失败重试与自动核对一致
  $('#lib-sync-btn').addEventListener('click', () => manualSyncDisk());
  // 🔍 本地以图搜图: 入口与共用进度逻辑见「图库以图搜图」区块
  // 📁 导入 ▾: 一个入口, 展开后选「导入文件夹 / 导入图片」
  (function initLibImportMenu() {
    const btn = $('#lib-import-btn');
    const menu = $('#lib-import-menu');
    if (!btn || !menu) return;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = menu.hidden;
      menu.hidden = !open;
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    menu.addEventListener('click', (e) => {
      const item = e.target.closest('button');
      if (!item) return;
      menu.hidden = true;
      btn.setAttribute('aria-expanded', 'false');
      if (item.id === 'lib-import-folder-item') importLocalImages('folder');
      else if (item.id === 'lib-import-files-item') importLocalImages('files');
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.lib-menu-wrap')) {
        menu.hidden = true;
        btn.setAttribute('aria-expanded', 'false');
      }
    });
  })();

  // 拖拽框选 (网格视图): 按住左键在卡片上拖出一个矩形, 框住即选中
  // 支持与已选中集合并集 (不配合 Ctrl 时从空集开始, 配合 Ctrl 追加到现有选择)
  initBoxSelect($('#lib-result'));

  // ---- 卡片缩略图交互: 单击切换选中, 双击打开大图预览, Shift+点击范围多选 ----
  (function() {
    let _cardClickTimer = null;
    let _clickedCard = null;
    const container = $('#lib-result');
    const cancelCardTimer = () => {
      if (_cardClickTimer) { clearTimeout(_cardClickTimer); _cardClickTimer = null; _clickedCard = null; }
    };

    container.addEventListener('click', (e) => {
      // 拖拽框选刚结束的这次 click 直接忽略 (mouseup 落在卡片上会再补发一次 click)
      if (container.dataset.boxDragged === '1') { delete container.dataset.boxDragged; return; }

      // 复选框点击 (含 Shift 范围多选): change 事件没有 shiftKey, 统一在这里用真实 click 事件处理
      const selWrap = e.target.closest('.card-sel');
      if (selWrap) {
        cancelCardTimer();
        const selCb = selWrap.querySelector('input[data-key]');
        if (selCb) {
          if (e.shiftKey) selCb.checked = true;   // Shift 按下: 本次点击也纳入范围, 不按原生 toggle
          libToggleSel(selCb, e);
        }
        return;
      }

      // 图片点击
      const thumb = e.target.closest('.thumb');
      if (!thumb) return;
      // 点击交互元素时不触发 (checkbox/按钮/链接/路径)
      if (e.target.closest('input, button, a, .w-actions, .w-path, .cell-ops, .cell-path')) return;

      const card = thumb.closest('.work-card, tr');
      if (!card) return;
      const key = card.dataset.key;               // 作品视图=作品ID; 图片视图=作品|页码 (即选中主键)
      const cb = card.querySelector('input[data-key]');

      // 有复选框的视图 (作品/图片视图都是): Shift+点击立即范围选择, 并取消挂起的单击定时器
      if (cb && e.shiftKey) {
        cancelCardTimer();
        cb.checked = true;
        libToggleSel(cb, e);
        return;
      }

      // 双击检测: 300ms 内再次点击同一卡片 → 打开大图预览
      if (_cardClickTimer && _clickedCard === card) {
        cancelCardTimer();
        const items = (container._lastItems || []);
        const w = key ? items.find(x => x._key === key) : null;
        if (w) {
          // 作品视图: 传 pages 清单 → Lightbox 可左右翻页; 图片视图: 单张
          const pageList = (w.pages && w.pages.length) ? w.pages : null;
          // nav = 当前这一页的卡片清单 + 本卡序号 → Lightbox 右下角给一个「下个作品/下一张」入口
          openLightbox(w, pageList, { items, index: items.indexOf(w) });
        }
        return;
      }

      // 点了不同卡片 → 取消之前的悬空定时器 (避免旧卡被误切换)
      if (_cardClickTimer) clearTimeout(_cardClickTimer);

      // 单击 → 立即记录 Shift 锚点 (不等 300ms, 否则快速连续 Shift 点击会丢失锚点),
      // 延迟 300ms 再切换选中 (延迟是为了区分双击); 搜索页等无复选框的卡片单击不做事
      if (cb) _libAnchor = String(cb.dataset.key);
      _cardClickTimer = setTimeout(() => {
        _cardClickTimer = null;
        _clickedCard = null;
        if (cb) {
          cb.checked = !cb.checked;
          libToggleSel(cb, e);
        }
      }, 300);
      _clickedCard = card;
    });
  })();

  // ---- 🔍 点图 1:1 放大 + 拖动平移 (本地图库查看器与远程大图弹窗共用) ----
  // 两处所需行为完全一样, 抽成一支装上, 免得改了这边忘了那边 (2026-10-20:
  // 大图的交互优化对本地图库同样生效)。调用方要保证:
  //   ① HTML 里放一个 span.lb-zoom-hint 当放大提示位 (缺了也不报错, 只是没提示);
  //   ② CSS 的 .lightbox-img-wrap.is-zoom 规则生效 —— 放大态由 CSS 把**图片元素自身**撑到
  //      自然尺寸, 于是「视口」= wrap 的 overflow:hidden, translate 才是移动视口。只写
  //      object-fit: none 是不够的: 元素盒子仍是容器尺寸, 拖动就只是把一个方块拖着走。
  //   sizeWrapFn: 调用方自己的重排 —— 按 isZoom() 取宽高额度 (放大态放开上限), 写入 wrap 的
  //               inline 尺寸, 并记下自然尺寸
  //   getNat:     取 [自然宽, 自然高] (调用方的 curNw/curNh)
  //   swipe:      未放大时的单指横滑回调 {onPrev, onNext} (手机翻页; 桌面鼠标不触发)
  const setupZoom = (lb, wrap, lay, sizeWrapFn, getNat, swipe) => {
    const hint = lb.querySelector('.lb-zoom-hint');
    let zoom = false, zx = 0, zy = 0, panFrom = null, panMoved = false, blocked = false;
    // 手机手势: swipeFrom = 未放大时的横滑起点; pointers/pinchFrom = 双指捏合
    let swipeFrom = null, pinchFrom = 0;
    const pointers = new Map();
    const pinchDist = () => {
      const a = [...pointers.values()];
      if (a.length < 2) return 0;
      return Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y);
    };
    // 平移量是「相对居中」的偏移: 上限 = (自然 - 视口)/2; 图比视口小 → 不可拖。
    // 视口必须取 wrap 的**实际渲染尺寸**, 不能拿自然尺寸去算 (那样算出来恒为 0 → 拖不动)。
    const clampAxis = (v, view, nat) => {
      const lim = Math.max(0, (nat - view) / 2);
      return Math.min(lim, Math.max(-lim, v));
    };
    const paint = () => lay.forEach((el) => {
      el.style.transform = zoom ? `translate(-50%, -50%) translate(${zx}px, ${zy}px)` : '';
    });
    // -50%/-50% 负责把自然尺寸的大图居中 (元素 transform 的百分比按自身盒解析), 平移量叠在它后面
    const applyZoom = () => {
      lb.classList.toggle('is-zoom', zoom);   // 放大态才放开 wrap / img-wrap 的宽高上限
      wrap.classList.toggle('is-zoom', zoom);
      paint();
      if (hint) hint.textContent = zoom ? '再点图片还原 · 拖动可平移' : '点击图片放大 100%';
      sizeWrapFn();      // 额度随放大态变 → 立刻重排
    };
    const zoomTo = (on) => { zoom = !!on; zx = 0; zy = 0; applyZoom(); };
    // 视口尺寸变了 (窗口缩放 / 刚切过放大态): 重排 + 按新视口重新夹一遍平移量 (旧上限已失效)
    const resync = () => {
      sizeWrapFn();
      if (!zoom) return;
      const [nw, nh] = getNat();
      zx = clampAxis(zx, wrap.clientWidth, nw);
      zy = clampAxis(zy, wrap.clientHeight, nh);
      paint();
    };
    const panStart = (ev) => {
      // 双指捏合: 记录每根手指, 第二根落下时取消单指平移
      if (ev.pointerType !== 'mouse') {
        pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
        if (pointers.size === 2) {
          pinchFrom = pinchDist();
          panFrom = null;
          swipeFrom = null;      // 双指不是翻页手势, 别让抬起时被当成横滑
          return;
        }
      }
      if (!zoom) {
        // 未放大: 单指横滑 = 上一张 / 下一张 (手机上比点两侧小箭头顺手)
        if (ev.pointerType !== 'mouse')
          swipeFrom = { x: ev.clientX, y: ev.clientY, id: ev.pointerId };
        return;
      }
      // 鼠标只认左键; 触屏/手写笔没有 button 之分 (button 恒为 0)
      if (ev.pointerType === 'mouse' && ev.button !== 0) return;
      panFrom = { x: ev.clientX, y: ev.clientY, ox: zx, oy: zy, id: ev.pointerId };
      panMoved = false;
      if (ev.pointerType === 'mouse') ev.preventDefault();   // 拖图时不要顺手选中文字
    };
    const panMove = (ev) => {
      if (pointers.has(ev.pointerId))
        pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      if (pointers.size >= 2) {
        swipeFrom = null;
        const d = pinchDist();
        if (d > 0 && pinchFrom > 0) {
          // 双指张开 → 1:1 放大; 双指收拢 → 还原 (连续缩放交给双击/拖动, 这里只做开关)
          if (!zoom && d > pinchFrom * 1.25) { zoomTo(true); panMoved = true; }
          else if (zoom && d < pinchFrom * 0.8) { zoomTo(false); panMoved = true; }
        }
        if (ev.cancelable) ev.preventDefault();
        return;
      }
      if (!panFrom) return;
      if (panFrom.id != null && ev.pointerId != null && ev.pointerId !== panFrom.id) return;
      const dx = ev.clientX - panFrom.x, dy = ev.clientY - panFrom.y;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) panMoved = true;
      const [nw, nh] = getNat();
      zx = clampAxis(panFrom.ox + dx, wrap.clientWidth, nw);
      zy = clampAxis(panFrom.oy + dy, wrap.clientHeight, nh);
      paint();
      // 触屏拖动必须拦掉浏览器自己的滚动/下拉刷新 (CSS 的 touch-action:none 是双保险)
      if (ev.pointerType !== 'mouse' && ev.cancelable) ev.preventDefault();
    };
    const panEnd = (ev) => {
      if (ev && pointers.has(ev.pointerId)) pointers.delete(ev.pointerId);
      if (pointers.size < 2) pinchFrom = 0;
      // 未放大时的横滑 → 翻页 (纵滑留给页面滚动, 不抢)
      if (swipeFrom && ev && ev.pointerId === swipeFrom.id) {
        const dx = ev.clientX - swipeFrom.x, dy = ev.clientY - swipeFrom.y;
        swipeFrom = null;
        if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.5) {
          panMoved = true;   // 阻止随后那次 click 把图放大
          if (dx < 0) { if (swipe && swipe.onNext) swipe.onNext(); }
          else if (swipe && swipe.onPrev) swipe.onPrev();
        }
      }
      panFrom = null;
    };
    const onClick = (ev) => {
      // 点「🔒 显示」/ 刚拖完图 (panMoved) 都不算「点图放大」
      if (ev.target.closest('.lightbox-reveal') || panMoved) { panMoved = false; return; }
      if (blocked) return;     // 打码页 / 没有图: 占位图 1:1 只会露出一块小矩形
      zoomTo(!zoom);
    };
    // 统一用 Pointer Events: 鼠标与触屏(手指)走同一套平移逻辑 ——
    // 只挂 mousedown/mousemove 时, 手机上按住拖动只会滚动页面, 图一动不动 (2026-11-17 实测)。
    wrap.addEventListener('pointerdown', panStart);
    wrap.addEventListener('click', onClick);
    window.addEventListener('pointermove', panMove, { passive: false });
    window.addEventListener('pointerup', panEnd);
    window.addEventListener('pointercancel', panEnd);
    applyZoom();     // 落一次初值 (调用方还没自然尺寸时, 它自己的 sizeWrap 会早退)
    return {
      isZoom: () => zoom,
      zoomTo,
      resync,
      // 打码页(安全模式未解锁) / 没有图可放: 禁放大并收起提示; 已放大则先还原
      setBlocked: (b) => {
        blocked = !!b;
        if (hint) hint.classList.toggle('hidden', blocked);
        if (blocked && zoom) zoomTo(false);
      },
      teardown: () => {
        wrap.removeEventListener('pointerdown', panStart);
        wrap.removeEventListener('click', onClick);
        window.removeEventListener('pointermove', panMove);
        window.removeEventListener('pointerup', panEnd);
        window.removeEventListener('pointercancel', panEnd);
      },
    };
  };

  // ---- 页级格式来源与「转为 JPG」 (2026-11-21 4B-2) ----
  function fmtConversion(rec) {
    const cur = String(rec.current_format || '').toLowerCase();
    const src = String(rec.source_format || '').toLowerCase();
    const pend = rec.pending_recycle ? ' · 旧 PNG 待回收' : '';
    if (!rec.converted_at || !src || !cur) return '来源未记录' + pend;
    const before = rec.source_file_size ? fmtSize(rec.source_file_size) : '';
    const after = rec.file_size_bytes ? fmtSize(rec.file_size_bytes) : '';
    return '由 ' + src.toUpperCase() + ' 转为 ' + cur.toUpperCase()
      + ' · ' + rec.converted_at
      + ((before && after) ? (' · ' + before + ' → ' + after) : '')
      + pend;
  }

  function _jpgMsg(r) {
    if (!r) return '预览失败';
    if (r.already_jpg) return '当前已经是 JPG，无需重复转换。';
    if (r.target_conflict) return '目标 JPG 已存在，请先处理冲突（不会覆盖现有文件）。';
    if (r.unsupported_format) return r.error || '仅支持静态单帧 PNG，已保留原文件。';
    if (r.stale_preview) return r.error || '预览已失效，请重新预览后再确认。';
    if (r.source_changed) return r.error || '源文件在预览后发生变化，请重新预览。';
    if (r.registration_changed) return r.error || '页记录在预览后发生变化，请重新预览。';
    return r.error || '预览失败';
  }

  // 关闭/重开对话框时让旧请求与定时器全部失效
  function cancelJpgConvert() {
    const st = window._jpgConvert;
    if (st) {
      st.closed = true;
      st.seq = (st.seq || 0) + 1;
      st.reqSeq = (st.reqSeq || 0) + 1;
      clearTimeout(st.timer);
      st.timer = null;
    }
    window._jpgConvert = null;
  }
  window.cancelJpgConvert = cancelJpgConvert;   // closeLibModal 是全局函数, 需要从这里取

  function _jpgPreviewReset(st, msg) {
    if (!st) return;
    st.seq = (st.seq || 0) + 1;
    st.reqSeq = (st.reqSeq || 0) + 1;
    st.preview = null;
    st.previewId = null;
    st.submitting = false;
    clearTimeout(st.timer);
    st.timer = null;
    const box = $('#jpg-preview');
    if (box) { box.classList.add('hidden'); box.textContent = ''; }
    const btn = $('#jpg-confirm-btn');
    if (btn) btn.disabled = true;
    _jpgApplyProgress(0, -1, false, true);
    _jpgPreviewFlow(true);
  }

  // 质量预览: 请求在途时用流动条, 结果回来后收起, 只显示当前质量对应的结果
  function _jpgPreviewFlow(show, text) {
    opProgressPaint('jpg-preview-progress', {
      mode: 'flow', hidden: !show,
      stage: '正在生成质量预览',
      text: text || '正在生成质量预览…',
    });
  }

  // 确认转换: 短版分段充能条, 按「编码 → 校验并更新登记」显示当前阶段
  function _jpgApplyProgress(stageIndex, failedIndex, running, hidden) {
    opProgressPaint('jpg-apply-progress', {
      mode: 'segments', stages: ['编码', '校验并更新登记'],
      stageIndex, failedIndex, running, hidden,
    });
  }

  function _paintPageConversion(lb, rec, canJpg) {
    if (!lb || !rec) return;
    const lbFormat = lb.querySelector('.lb-format');
    const jpgBtn = lb.querySelector('.lb-jpg-btn');
    const recBtn = lb.querySelector('.lb-recycle-btn');
    if (lbFormat) lbFormat.textContent = fmtConversion(rec);
    const isJpg = String(rec.current_format || '').toLowerCase() === 'jpg';
    if (jpgBtn) {
      jpgBtn.classList.toggle('hidden', !canJpg);
      jpgBtn.dataset.pendingRecycle = rec.pending_recycle ? '1' : '';
      if (isJpg) {
        jpgBtn.disabled = true;
        jpgBtn.textContent = '当前已是 JPG';
      } else if (rec.static_png === false) {
        const fmt = String(rec.actual_format || '').toUpperCase();
        jpgBtn.disabled = true;
        if (rec.readable === false) {
          jpgBtn.textContent = '当前文件不可用';
        } else {
          jpgBtn.textContent = '仅支持静态 PNG'
            + (fmt ? '（' + fmt + (Number(rec.frames) > 1 ? '，' + rec.frames + ' 帧' : '') + '）' : '');
        }
      } else {
        jpgBtn.disabled = false;
        jpgBtn.textContent = '🗜️ 转为 JPG';
      }
    }
    if (recBtn) {
      recBtn.classList.toggle('hidden', !rec.pending_recycle);
      recBtn.disabled = false;
    }
  }

  async function refreshLightboxPageConversion(aid, page) {
    const lb = document.getElementById('lightbox');
    if (!lb || String(lb.dataset.artworkId || '') !== String(aid)
        || String(lb.dataset.pageNum || '') !== String(page)) return;
    let rec = null;
    try {
      rec = await api('/api/library/page-conversion?artwork_id='
        + encodeURIComponent(aid) + '&page_num=' + (Number(page) || 0));
    } catch (e) { return; }
    if (!rec || rec.status === 'error') return;
    _paintPageConversion(lb, rec, lb.dataset.canJpg === '1');
  }

  async function loadJpgPreview(aid, page, seq) {
    const st = window._jpgConvert;
    if (!st || st.closed || st.seq !== seq) return;
    const quality = Number(st.quality);
    const req = st.reqSeq = (st.reqSeq || 0) + 1;
    const box = $('#jpg-preview');
    const btn = $('#jpg-confirm-btn');
    if (box) { box.classList.add('hidden'); box.textContent = ''; }
    if (btn) btn.disabled = true;
    _jpgPreviewFlow(true);
    let r = null;
    try {
      r = await api('/api/library/convert-to-jpg/preview', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ artwork_id: aid, page_num: page, quality }),
      });
    } catch (e) {
      if (window._jpgConvert === st && !st.closed && st.seq === seq && st.reqSeq === req) {
        _jpgPreviewFlow(false);
        if (box) {
          box.classList.remove('hidden');
          box.textContent = '预览失败：' + e.message;
        }
        if (btn) btn.disabled = true;
      }
      return;
    }
    // 质量已改/对话框已关/有更新的请求 → 丢弃这次旧应答
    if (window._jpgConvert !== st || st.closed || st.seq !== seq
        || st.reqSeq !== req || Number(st.quality) !== quality) return;
    st.preview = null;
    st.previewId = null;
    _jpgPreviewFlow(false);
    if (!r || r.status !== 'ok' || Number(r.quality) !== quality || !r.preview_id) {
      if (box) {
        box.classList.remove('hidden');
        box.innerHTML = '<b>⚠ ' + esc(_jpgMsg(r)) + '</b>'
          + ((r && r.pending_recycle)
            ? '<div style="margin-top:8px"><button class="btn ghost" '
              + "onclick='retryJpgRecycle(" + JSON.stringify(String(aid)) + ','
              + Number(page) + ")'>重试回收旧 PNG</button></div>"
            : '');
      }
      return;
    }
    st.preview = r;
    st.previewId = r.preview_id;
    const saved = Number(r.saved_bytes) || 0;
    if (box) {
      box.classList.remove('hidden');
      box.innerHTML = '<div>当前：<b>' + fmtSize(r.current_size) + '</b>（'
        + r.width + '×' + r.height + '）</div>'
        + '<div>JPG（质量 ' + r.quality + '）：<b>' + fmtSize(r.jpg_size) + '</b></div>'
        + '<div>' + (saved >= 0 ? '预计节省' : '预计变大') + '：<b>'
        + fmtSize(Math.abs(saved)) + '</b>'
        + (r.current_size ? '（' + Math.abs(r.saved_pct) + '%）' : '') + '</div>'
        + (r.has_alpha
          ? '<div style="margin-top:6px">⚠ 当前图含透明像素，透明区域将填充<b>白色背景</b>。</div>' : '')
        + (r.pending_recycle
          ? '<div style="margin-top:6px">⚠ 上次旧 PNG 回收失败，转换后可重试回收。</div>' : '')
        + '<div style="margin-top:6px">' + esc(r.disk_note || '') + '</div>';
    }
    if (btn) btn.disabled = false;
  }

  window.openJpgConvert = function (aid, page, title) {
    cancelJpgConvert();
    openLibModal('🗜️ 转为 JPG', `
      <div class="hint">对当前 PNG 重新编码为 JPG，不会从原图恢复画质。</div>
      <div class="hint">作品 #${esc(String(aid))} · 第 ${Number(page) + 1} 页${title ? ' · ' + esc(title) : ''}</div>
      <label class="hint" style="display:flex;align-items:center;gap:8px;margin-top:10px">
        压缩质量 <input type="range" id="jpg-quality" min="60" max="100" value="85" step="1" style="flex:1">
        <b id="jpg-quality-val">85</b>
      </label>
      ${opProgressHtml('jpg-preview-progress', {
        mode: 'flow', text: '正在生成质量预览…' })}
      <div id="jpg-preview" class="hint hidden" style="margin-top:10px"></div>
      ${opProgressHtml('jpg-apply-progress', {
        mode: 'segments', stages: ['编码', '校验并更新登记'], hidden: true })}
      <div class="btn-row">
        <button class="btn accent" id="jpg-confirm-btn" disabled onclick="applyJpgConvert()">确认转换为 JPG</button>
        <button class="btn ghost" onclick="closeLibModal()">取消</button>
      </div>
    `, { lg: true });
    const st = window._jpgConvert = {
      aid: String(aid), page: Number(page) || 0, quality: 85,
      preview: null, previewId: null, seq: 0, reqSeq: 0,
      timer: null, closed: false, submitting: false,
    };
    const rng = $('#jpg-quality');
    if (rng) {
      rng.addEventListener('input', () => {
        if (window._jpgConvert !== st) return;
        st.quality = Number(rng.value);
        $('#jpg-quality-val').textContent = rng.value;
        _jpgPreviewReset(st, '正在生成预览…');
        const seq = st.seq;
        st.timer = setTimeout(() => loadJpgPreview(st.aid, st.page, seq), 250);
      });
    }
    const seq = ++st.seq;
    loadJpgPreview(st.aid, st.page, seq);
  };

  window.applyJpgConvert = async function () {
    const st = window._jpgConvert;
    if (!st || st.closed) return;
    if (st.submitting) return;      // 双击/回车重复提交
    const preview = st.preview;
    if (!preview || !preview.preview_id || Number(preview.quality) !== Number(st.quality)) {
      toast('预览尚未就绪，请等待重新预览', 'err');
      _jpgPreviewReset(st, '正在生成预览…');
      const seq = st.seq;
      st.timer = setTimeout(() => loadJpgPreview(st.aid, st.page, seq), 0);
      return;
    }
    st.submitting = true;
    const btn = $('#jpg-confirm-btn');
    if (btn) btn.disabled = true;
    _jpgPreviewFlow(false);
    const pvBox = $('#jpg-preview');
    if (pvBox) pvBox.classList.add('hidden');
    _jpgApplyProgress(0, -1, true, false);
    const quality = Number(st.quality);
    const previewId = preview.preview_id;
    st.seq++;                       // 使在途预览应答失效
    st.reqSeq = (st.reqSeq || 0) + 1;
    let r = null;
    try {
      r = await api('/api/library/convert-to-jpg', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          artwork_id: st.aid, page_num: st.page,
          quality, preview_id: previewId, confirm: true,
        }),
      });
    } catch (e) {
      toast('转换失败：' + e.message, 'err');
      if (window._jpgConvert === st && !st.closed) {
        _jpgPreviewReset(st, '预览已失效，请重新预览');
        _jpgApplyProgress(0, 0, false, false);
        const seq = st.seq;
        st.timer = setTimeout(() => loadJpgPreview(st.aid, st.page, seq), 0);
      }
      return;
    }
    if (!r || r.status !== 'ok') {
      const msg = r ? (r.error || _jpgMsg(r)) : '未知错误';
      toast('转换失败：' + msg, 'err');
      if (window._jpgConvert === st && !st.closed) {
        _jpgPreviewReset(st, '⚠ ' + msg);
        _jpgApplyProgress(0, 0, false, false);
        const seq = st.seq;
        st.timer = setTimeout(() => loadJpgPreview(st.aid, st.page, seq), 0);
      }
      return;
    }
    _jpgApplyProgress(2, -1, false, false);
    closeLibModal();
    const saved = Number(r.saved_bytes) || 0;
    toast('已转为 JPG · ' + fmtSize(r.current_size) + ' → ' + fmtSize(r.new_size)
      + (saved >= 0 ? ' · 节省 ' + fmtSize(saved) : ' · 增大 ' + fmtSize(-saved))
      + (r.retry_recycle ? ' · 旧 PNG 回收失败，可在页详情重试'
                         : ' · 旧 PNG 已送回收站'),
      r.retry_recycle ? 'err' : 'ok');
    const lb = document.getElementById('lightbox');
    if (lb) {
      const close = lb.querySelector('.lightbox-close');
      if (close) close.click(); else lb.remove();
    }
    libSelected.clear();
    loadLibrary(); loadStats(); loadLibFacets();
  };

  window.retryJpgRecycle = async function (aid, page) {
    const st = window._jpgConvert;
    const a = aid != null ? String(aid) : (st && st.aid);
    const p = page != null ? Number(page) : (st && st.page);
    if (!a) return;
    let r = null;
    try {
      r = await api('/api/library/convert-to-jpg/retry-recycle', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ artwork_id: a, page_num: Number(p) || 0 }),
      });
    } catch (e) {
      toast('回收失败：' + e.message, 'err');
      return;
    }
    if (!r || r.status !== 'ok') {
      toast('回收失败：' + ((r && r.error) || '未知错误'), 'err');
      refreshLightboxPageConversion(a, Number(p) || 0);
      return;
    }
    toast('旧 PNG 已送回收站', 'ok');
    if (st && String(st.aid) === a && Number(st.page) === (Number(p) || 0) && !st.closed) {
      const seq = st.seq;
      loadJpgPreview(a, Number(p) || 0, seq);
    }
    refreshLightboxPageConversion(a, Number(p) || 0);
  };

  // 父容器尺寸由 JS 按图片自然比例显式设定(叠层 absolute 不撑开父容器), 缩略图/原图
  // 同画幅 → 换层只有透明度过渡, 无布局跳变、无闪烁; 可见层绝不中途改 src。
  window.openLightbox = function (w, pageList, nav) {
    cancelJpgConvert();    // 上一张的转换弹窗/预览不应跨作品残留
    const old = document.getElementById('lightbox');
    if (old) old.remove();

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
      if (safemode && (sfForcedMask || pg.is_r18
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
      window.removeEventListener('resize', onWinResize);
      window.removeEventListener('vixiq:safemode', onSafeMode);
      if (z) z.teardown();
      document.removeEventListener('keydown', onKey);
      if (window._jpgConvert) closeLibModal();   // 查看器关了, 转换弹窗/在途预览一起收掉
      cancelPending();   // 关窗时把没下完的图也停掉 (手机流量/连接都省下来)
      lb.remove();
    };

    // 打开大图后开启安全模式: 立刻收回已解锁状态并按新分级重画, 不再保留真实像素。
    const onSafeMode = (ev) => {
      if (!(ev && ev.detail && ev.detail.enabled)) return;
      sfForcedMask = true;
      pages.forEach(p => { p._reveal = false; });
      if (cur) cur._reveal = false;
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
      const pg = Object.assign({}, cur, pages[idx]);   // 页面字段覆盖作品字段
      curPg = pg;
      lb.dataset.artworkId = pg.artwork_id || '';
      lb.dataset.pageNum = String(Number(pg.page_num) || 0);
      // 换页时旧的转换弹窗与预览请求全部作废
      if (window._jpgConvert
          && (String(window._jpgConvert.aid) !== String(pg.artwork_id || '')
              || Number(window._jpgConvert.page) !== (Number(pg.page_num) || 0))) {
        closeLibModal();
      }
      const st = { fullShown: false };
      // 安全模式提示跟随当前开关状态实时变化 (已解锁的那张不再打码)
      const needBlur = !!(safemode && pg.is_r18 && !pg._reveal);
      lay.forEach(el => el.classList.toggle('blur-r18', needBlur));
      revealBtn.classList.toggle('hidden', !needBlur);
      z.setBlocked(needBlur);   // 打码页不给放大 (占位图 1:1 放大只会露出一块小矩形)
      lbTitle.textContent = pg.title || '（无标题）';
      lbMeta.textContent = (pg.author_name || pg.author_id || '未知作者')
        + (pg.artwork_id ? ' · #' + pg.artwork_id : '')   // 壁纸夹里的历史文件可能没有归属
        + (pg.is_r18 ? (safemode ? ' · R18（安全模式已打码）' : ' · R18') : '');
      lbNav.textContent = pages.length > 1 ? (idx + 1) + ' / ' + pages.length : '';
      if (btnPrev) btnPrev.style.display = pages.length > 1 ? '' : 'none';
      if (btnNext) btnNext.style.display = pages.length > 1 ? '' : 'none';
      // 「↔ 调整页序」与右下角「下个作品/下一张」都随当前卡片重算: 换卡片后页清单、
      // 作品 ID 都变了, 一次算好显示态, 免得点了按钮操作到上一张卡片的页
      if (reorderBtn) reorderBtn.classList.toggle('hidden', !canReorderNow());
      if (wallBtn) wallBtn.classList.toggle('hidden', !pg.artwork_id);
      if (jpgBtn) {
        const canJpg = !!pg.artwork_id && String(pg.url || '').startsWith('/api/');
        lb.dataset.canJpg = canJpg ? '1' : '';
        jpgBtn.classList.toggle('hidden', !canJpg);
        jpgBtn.disabled = true;
        jpgBtn.textContent = '正在读取格式…';
        if (recycleBtn) recycleBtn.classList.add('hidden');
        lbFormat.textContent = '正在读取格式…';
        if (canJpg) {
          const my = token;
          api('/api/library/page-conversion?artwork_id='
              + encodeURIComponent(pg.artwork_id)
              + '&page_num=' + (Number(pg.page_num) || 0)).then((rec) => {
            if (my !== seq || !rec || rec.status === 'error') return;
            _paintPageConversion(lb, rec, true);
          }).catch(() => {
            if (my !== seq) return;
            lbFormat.textContent = '来源未记录';
            jpgBtn.disabled = true;
            jpgBtn.textContent = '格式读取失败';
          });
        } else {
          lbFormat.textContent = '';
        }
      }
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
      if (pages[idx]) pages[idx]._reveal = true;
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
      const stripBlur = safemode && cur.is_r18 ? ' blur-r18' : '';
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
          + `<img class="lb-strip-thumb${stripBlur}" src="${esq(urlsOf(pg).t)}" alt="" loading="lazy" decoding="async">`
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
  };

  // ---- 远程大图预览 (查询页卡片: 单击/双击都开它) ----
  // 刻意**不复用** openLightbox —— 它的 canReorderNow / holesOf / 页序调序全绑「库内作品」,
  // 塞进远程模式会把那个函数撑爆、动摇既有断言。这里单写一支, 数据只来自
  // /api/artwork/<id>/pages: 大图默认低清 (regular), 点「显示原图」才叠 original;
  // 大图按钮组 = 「显示原图 · 下载该页 · 🔗 原网页」(没有「上个作品/下个作品」);
  // 下方一条缩略图多选条 = 勾几页下几页, 已入库的页标 ✓ 并灰掉。
  // 缩略图多选条折叠态: 跨打开沿用上次选择, 默认收起 —— 打开大图的主目的是看图,
  // 竖向空间先还给大图 
  let lbStripFolded = true;
  window.openRemoteLightbox = async function (card) {
    const aid = String((card && card.dataset && card.dataset.aid) || '').trim();
    if (!aid) return;
    const origUrl = (card && card.dataset && card.dataset.url)
      || ('https://www.pixiv.net/artworks/' + aid);
    const old = document.getElementById('lightbox');
    if (old) old.remove();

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
    let busy = false;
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
    const urlsOf = (pg) => (safemode && isR18 && !pg._reveal)
      ? { t: R18_MASK_SVG, f: R18_MASK_SVG }
      : { t: proxied(pg.low || pg.high), f: proxied(pg.high || pg.low) };
    const thumbOf = (pg) => (safemode && isR18 && !pg._reveal)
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
      const needBlur = !!(safemode && isR18 && !pg._reveal);
      lay.forEach((el) => el.classList.toggle('blur-r18', needBlur));
      revealBtn.classList.toggle('hidden', !needBlur);
      z.setBlocked(needBlur);   // 打码页不给放大 (占位图 1:1 放大只会露出一块小矩形)
      lbTitle.textContent = (art && art.title) || '（无标题）';
      lbMeta.textContent = ((art && (art.author_name || art.author_id)) || '未知作者')
        + ' · #' + aid + (isR18 ? (safemode ? ' · R18（安全模式已打码）' : ' · R18') : '');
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
          + '<img class="lb-strip-thumb" src="' + esq(thumbOf(pg)) + '" alt="" loading="lazy" decoding="async">'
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

    // 「下载该页 / 下载选中页」共用: 走既有清单链路 (入队 → 下载引擎 → 落进图库)
    const doDownload = async (pns) => {
      if (busy) return;
      const asked = (pns || []).map((n) => pages.find((p) => p.page_num === Number(n)))
        .filter(Boolean);
      const nums = [];
      asked.forEach((pg) => {
        if (!blocked(pg) && nums.indexOf(pg.page_num) < 0) nums.push(pg.page_num);
      });
      if (!nums.length) {
        // 说清为什么点不动 (同一个作品连点第二次时, 要的是「已在清单」而不是一句空话)
        if (asked.some((pg) => pg.status === 'in_queue')) {
          toast('⏳ 该作品已在下载列表中，无需重复添加', 'info');
        } else if (asked.some((pg) => pg.status === 1)) {
          toast('✓ 该页已入库', 'info');
        } else {
          toast('没有可下载的页', 'info');
        }
        return;
      }
      busy = true;
      try {
        const r = await api('/api/cart', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            item_type: 'artwork',
            artwork_id: aid,
            author_id: (art && art.author_id) || null,
            author_name: (art && art.author_name) || null,
            title: '#' + aid + ' ' + ((art && art.title) || ''),
            page_count: (art && art.page_count) || pages.length,   // 远端总页数, 不是选中页数
            pages: nums,
          }),
        });
        const reason = (r && r.reason) || '';
        if (reason === 'in_queue') { toast('⏳ 该作品已在下载列表中，无需重复添加', 'info'); return; }
        if (reason === 'already_downloaded') { toast('✓ 该作品已入库', 'info'); return; }
        if (!r || (r.status !== 'ok' && reason !== 'added')) {
          toast('加入清单失败：' + apiErr(r), 'err'); return;
        }
        nums.forEach((n) => {
          const pg = pages.find((p) => p.page_num === n);
          if (pg) pg.status = 'in_queue';
        });
        picked.clear();
        renderStrip();
        toast('已加入清单，本次只下 ' + nums.length + ' 页 ⬇', 'ok');
        await autoStartDownload();
      } catch (e) {
        toast('加入清单失败：' + e.message, 'err');
      } finally {
        busy = false;
      }
    };

    const closeLb = () => {
      closed = true;
      seq++;              // 关闭后迟到的加载成功/失败不得再更新界面
      window.removeEventListener('resize', onResize);
      z.teardown();       // 摘掉放大/平移那几个 window 监听 (不摘会在关窗后继续响应鼠标)
      document.removeEventListener('keydown', onKey);
      lb.remove();
    };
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
      if (safemode && isR18 && pg && !pg._reveal) {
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
    } catch (e) {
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
  };

  // 定时轮询对账: 仅当停留在「图库」页时每 15s 轻量同步 (TTL 内不强制重扫),
  // 手动点「同步」/导入才强制即时对账, 避免图库大时周期全扫和缩略图加载抢磁盘
  setInterval(() => {
    const libTab = $('#tab-library');
    if (libTab && libTab.classList.contains('active')) { libSync(false, true); loadStats(); }
  }, 15000);
}

bind();
// 🧭 全新环境: 自动弹出首次使用引导 (后端判定, 完成过就不再出现)。
// 放在其他数据请求**之前**发起: 首屏并发接口会建空库, 晚问容易被误判成老用户。
(async () => {
  try {
    const st = await api('/api/onboarding');
    if (st && st.needed) await openOnboarding(false);
  } catch (e) { /* 引导失败不影响正常使用 */ }
})();
connectEvents();
refreshAuth();
refreshCart();
loadStats();
loadReverseStatus();
// 安全模式状态 (R18 打码), 影响图库/搜索渲染。链一个推荐区加载: 得等打码状态到位
// 再画推荐, 否则那批卡的 R18 打码用的是过期状态 (2026-09-20 加推荐区时接上的)。
loadSafemode().then(() => loadFeed());
loadIngestFormat();   // 入库时自动转为 PNG (默认关闭), 导入确认文案据此显示
loadLastSelfCheck();   // 载入上次体检报告: 页面刷新/服务重启后仍能点「📋 查看详情」看明细
loadInterruptedTasks();  // 上次被拦腰砍断的任务 → 提示是否从断点继续
loadVersionInfo();     // ℹ️ 版本与构建时间 (确认当前跑的是不是最新打包版)

// ===== 🔔 事件驱动刷新调度器 (覆盖整个数据库的一套机制) =====
//   后端每次**成功的写请求**都会登记"哪些数据域变了"并经 SSE 推来 {"type":"dirty"};
//   前端据此**只刷新对应视图** —— 图库改了刷图库/筛选项/统计, 作者改了刷作者页,
//   下载/体检跑完各自刷相关页; 页面上任何入口都不用自己记得"改完要通知谁"。
//   术语对照: 写侧登记 = event/state change 上报; 版本号 = revision; 这里 = 按域增量重算
//   (scoped incremental refresh); SSE 断线时用 /api/dirty?since= 轮询补偿 = 反熵 (anti-entropy)。
//   每个域一条「该域数据如何重新拉取」的规则 —— 后端说哪块脏了, 前端就只跑哪条。
//   非图库数据的域(设置/登录/缩略图/备份/操作记录)额外加了"当前视图开着才拉"的守卫:
//   没人看着的页面不该因为后台改动去白跑请求。
const SCOPE_REFRESH = {
  artworks: () => loadLibrary({ resetPage: false }),
  pages: () => loadLibrary({ resetPage: false }),   // 与作品列表同一视图(下面去重)
  authors: () => loadAuthors({ resetPage: false }),
  facets: () => loadLibFacets(),
  stats: () => loadStats(),
  queue: () => refreshCart(),
  check: () => loadCheckReport(),
  reverse: () => loadReverseStatus(),
  sources: () => loadLibFacets(),
  // 查询页: 不重跑 pixiv 查询, 只把每张卡上的「本地状态回显」重算一遍
  // (已入库 / 已在下载列表 / 支持补缺失页 / 加入下载) —— 这几项取决于库数据, 会因下载/删除而变
  search: () => {
    if (!isTabActive('search')) return;
    const box = $('#tab-search');
    if (!box) return;
    box.querySelectorAll('button[data-cart-aid],button[data-cart-author]')
      .forEach(b => { delete b.dataset.dec; });
    return decorateCartButtons(box);
  },
  settings: () => { loadSafemode(); loadIngestFormat(); },   // R18 开关 + 入库格式
  auth: () => refreshAuth(),                       // 登录/退出 → 头像与登录态
  thumbs: () => { if (isTabActive('settings')) loadThumbsStats(); },
  backups: () => {
    // 差异预览/恢复进行中不能被列表刷新盖掉; 只在备份中心打开时原位刷新列表
    if (_backupView.mode !== 'center') return;
    const m = $('#lib-modal');
    if (m && m.style.display === 'flex') bkReloadDbList();
  },
  ops: () => { if (isTabActive('settings')) loadOperations(); },
};
const SCOPE_LABEL = { artworks: '图库', pages: '图片', authors: '作者', facets: '筛选项',
  stats: '统计', queue: '下载任务', check: '体检报告', reverse: '反搜', sources: '来源分类',
  search: '查询结果', settings: '设置', auth: '登录态', thumbs: '缩略图缓存',
  backups: '备份', ops: '操作记录' };
let _dirtyScopes = {};     // {scope: {rev, ids}} 还没刷新的数据域
let _dirtyRev = 0;         // 已消费到的事件版本号 (补偿轮询的 since)
let _dirtyTimer = null;

function onDirty(ev) {
  const sc = (ev && ev.scopes) || {};
  Object.keys(sc).forEach(k => { if (SCOPE_REFRESH[k]) _dirtyScopes[k] = sc[k]; });
  if (ev && ev.rev) _dirtyRev = Math.max(_dirtyRev, Number(ev.rev) || 0);
  paintSmartRefresh();
  scheduleDirtyFlush();
}
window.onDirty = onDirty;

function scheduleDirtyFlush() {
  // 一次操作往往连带几个域 (作品+页+筛选+统计) → 节流合并成一轮, 避免连环刷新卡顿
  if (_dirtyTimer) return;
  _dirtyTimer = setTimeout(() => { _dirtyTimer = null; flushDirty(); }, 350);
}

window.flushDirty = async function () {
  const scopes = Object.keys(_dirtyScopes);
  if (!scopes.length) return;
  _dirtyScopes = {};
  const uniq = [...new Set(scopes.map(s => (s === 'pages' ? 'artworks' : s)))];
  for (const s of uniq) {
    try { await (SCOPE_REFRESH[s] || (() => null))(); } catch (e) { /* 单个失败不挡其他域 */ }
  }
  // 「上一步改过什么」这条线索已被事件兑现 → 撤销, 别一直挂在按钮提示上
  const a = activeAction();
  if (a && (ACTION_SCOPES[a.scope] || []).some(s => uniq.includes(s))) clearLastAction();
  paintSmartRefresh();
};

// 页面打开时只对齐版本号 (不触发刷新: 页面本来就在加载全部数据)
async function initDirtyBaseline() {
  try {
    const r = await api('/api/dirty?since=0');
    _dirtyRev = Number((r && r.rev) || 0);
  } catch (e) { /* 静默 */ }
}

// 补偿轮询: SSE 断线/被浏览器节流时也不会丢事件 (since=已消费版本)
async function pollDirty() {
  try {
    const r = await api('/api/dirty?since=' + encodeURIComponent(_dirtyRev));
    if (r && r.scopes && Object.keys(r.scopes).length) onDirty(r);
  } catch (e) { /* 静默 */ }
  paintSmartRefresh();   // 顺手校正提示 (lastAction 过期后按钮要回到默认文案)
}

// ===== 📜 运行日志查看 (2026-09-27 从「活动现场」改名) =====
// 后端把「接口流水 + 用户点击」都写进了 logs/activity/; 这里给一个只读的查看入口。
async function loadActivityStats() {
  const el = $('#activity-stats');
  if (!el) return;
  try {
    const r = await api('/api/activity/tail?n=1');
    const lines = r.lines || [];
    el.innerHTML = lines.length
      ? `最新一条：<code>${esc(String(lines[lines.length - 1]).slice(0, 140))}</code>`
        + `<br>当天(${esc(r.day)})共 ${(r.files || []).length} 个文件`
      : '今天还没有记录。';
  } catch (e) { el.textContent = '读取失败：' + e.message; }
}

window.openActivityLog = async function (n) {
  const cnt = Number(n) || 400;
  openLibModal(`📜 运行日志（最近 ${cnt} 行）`, '<div class="hint">加载中…</div>', { lg: true });
  try {
    const r = await api('/api/activity/tail?n=' + cnt);
    const lines = r.lines || [];
    $('#lib-modal-body').innerHTML =
      `<div class="hint" style="margin-bottom:8px">${esc(r.day)} · ${lines.length} 行`
      + ` · 文件 ${esc((r.files || []).join(', '))}`
      + `<button class="btn ghost" style="float:right" onclick="openActivityLog(${cnt})">🔄 刷新</button></div>`
      + `<pre class="activity-log">${esc(lines.join('\n'))}</pre>`;
  } catch (e) {
    $('#lib-modal-body').innerHTML = '<div class="hint">读取失败：' + esc(e.message) + '</div>';
  }
};

// ===== 🎯 万能刷新: 行脚医生 (轻量 / 定向, 2026-09-17 定位) =====
// 用户的比喻: 自检 = 医院全院普查 (多条、每条都是全量); 刷新 = 行脚医生 ——
// 同样能筛查所有病症, 但**只诊治刚刚出问题的人**。所以:
//   ① 每次关键改动记下 lastAction (作用域 + 目标 ID);
//   ② 右下角 🔄 按钮据此只重算那一小块 (/api/library/refresh-scope), 毫秒级;
//   ③ 兜底也最差只是把当前视图重拉一遍 —— 不跑全库磁盘普查 (那是自检的活)。
let lastAction = null;   // {scope:'work'|'author'|'library', ids:[...], label, at}
// 这条线索是"临时的": 要么被事件驱动刷新兑现后撤销, 要么超过 TTL 自动过期 ——
// 否则按钮提示会永远停在"刷新：刚编辑的作品 #xxx"上, 用户就失去了"不知道刷什么就点它"的兜底语义。
const ACTION_TTL = 5 * 60 * 1000;
// 每类动作会连带影响哪些域: 事件驱动把这些域刷过 → 这条线索已兑现, 可以撤销
const ACTION_SCOPES = {
  work: ['artworks', 'pages', 'authors'],
  author: ['authors', 'artworks'],
  library: ['artworks', 'queue', 'check'],
};
function activeAction() {
  return (lastAction && Date.now() - lastAction.at < ACTION_TTL) ? lastAction : null;
}
function clearLastAction() {
  lastAction = null;
  paintSmartRefresh();
}
window.clearLastAction = clearLastAction;
function setLastAction(scope, ids, label) {
  lastAction = { scope: String(scope), ids: (ids || []).map(String),
                 label: label || '', at: Date.now() };
  paintSmartRefresh();
}
window.setLastAction = setLastAction;

function paintSmartRefresh() {
  const b = $('#smart-refresh');
  // 刷新进行中(disabled)时不改提示, 避免覆盖"正在更新页面"的反馈
  if (!b || b.disabled) return;
  const a = activeAction();
  const dirty = Object.keys(_dirtyScopes).map(s => SCOPE_LABEL[s] || s);
  if (dirty.length) {
    // 有事件驱动的待刷新域 → 按钮明说"哪几块有更新"
    b.dataset.tip = `刷新：${dirty.join(' / ')} 有更新`;
  } else if (a) {
    b.dataset.tip = `刷新${a.label ? '：' + a.label : ''}`;
  } else {
    b.dataset.tip = '刷新';
  }
  b.classList.toggle('has-target', !!(dirty.length || a));
}

// ===== 智能刷新: 前台先快, 后台按变化范围补查 =====
// 前台只重拉当前视图/计数, 不等待磁盘核对; 后台按 lastAction / 无范围时的磁盘索引同步。
// 同一范围连续点击复用在途任务, 结果/失败/重试与整理入口显示在右下角状态条。
let _refreshJobs = new Map();          // key -> job (含进度/渲染器)
let _refreshRetries = new Map();       // key -> {act, stage}: 按范围保留失败, 可逐项重试
let _refreshActiveKey = null;          // 当前状态条展示的任务; 其他任务在后台排队
let _refreshStatusTimer = null;
const REFRESH_STATUS_DELAY = 300;      // 短任务不弹浮层, 减少闪烁
const REFRESH_DONE_HIDE = 3000;        // 成功结果展示时长

function _refreshJobKey(act) {
  if (act && act.scope === 'work' && act.ids.length) {
    return 'work:' + [...act.ids].map(String).sort().join(',');
  }
  if (act && act.scope === 'author' && act.ids.length) {
    return 'author:' + [...act.ids].map(String).sort().join(',');
  }
  if (act && act.scope === 'library') return 'library';
  return 'disk';
}

function _refreshJobLabel(act) {
  if (act && act.label) return act.label;
  if (act && act.scope === 'work') return `作品 ${act.ids.join(', ')}`;
  if (act && act.scope === 'author') return `作者 ${act.ids.join(', ')}`;
  return '磁盘索引';
}

function _ensureRefreshStatus() {
  const el = $('#refresh-status');
  if (!el) return null;
  if (!el.querySelector('.rs-head')) {
    el.innerHTML =
      '<div class="rs-head"><span class="rs-stage" role="status" aria-live="polite"></span>' +
      '<span class="rs-count" aria-hidden="true"></span></div>' +
      '<div class="rs-track" role="progressbar" aria-valuemin="0"><div class="rs-bar"></div></div>' +
      '<div class="rs-actions"></div>';
  }
  return el;
}

function renderRefreshStatus(opts) {
  const el = _ensureRefreshStatus();
  if (!el) return;
  clearTimeout(_refreshStatusTimer);
  if (el.classList.contains('hidden')) {
    el.classList.remove('hidden', 'leaving');
    el.classList.add('show');       // 只在首次出现时放入场动画
  } else {
    el.classList.remove('leaving');
  }
  el.classList.toggle('ok', opts.kind === 'ok');
  el.classList.toggle('err', opts.kind === 'err');
  const stage = el.querySelector('.rs-stage');
  const text = opts.stage || '';
  if (stage.textContent !== text) stage.textContent = text;   // 读屏只播报阶段变化
  el.querySelector('.rs-count').textContent =
    opts.total ? `${opts.done || 0} / ${opts.total} 项` : '';
  const track = el.querySelector('.rs-track');
  const bar = el.querySelector('.rs-bar');
  track.style.display = opts.bar === false ? 'none' : '';
  if (opts.indeterminate) {
    bar.classList.add('indeterminate');
    bar.style.width = '';
    track.removeAttribute('aria-valuemax');
    track.removeAttribute('aria-valuenow');
  } else {
    bar.classList.remove('indeterminate');
    if (opts.total) {
      const pct = Math.max(0, Math.min(100,
        Math.round((opts.done || 0) / opts.total * 100)));
      bar.style.width = pct + '%';
      track.setAttribute('aria-valuemax', String(opts.total));
      track.setAttribute('aria-valuenow', String(opts.done || 0));
    } else {
      bar.style.width = '0%';
      track.removeAttribute('aria-valuemax');
      track.removeAttribute('aria-valuenow');
    }
  }
  el.querySelector('.rs-actions').innerHTML = opts.actions || '';
}

function hideRefreshStatus(delay = 0) {
  const el = $('#refresh-status');
  if (!el) return;
  clearTimeout(_refreshStatusTimer);
  const doHide = () => {
    if (el.classList.contains('hidden')) return;
    if (el.classList.contains('err')) return;   // 失败状态保留, 等用户重试/下次刷新
    el.classList.add('leaving');
    _refreshStatusTimer = setTimeout(() => {
      el.classList.add('hidden');
      el.classList.remove('leaving', 'show', 'ok', 'err');
    }, 180);
  };
  if (delay) _refreshStatusTimer = setTimeout(doHide, delay);
  else doHide();
}
window.hideRefreshStatus = hideRefreshStatus;

function _refreshRetryAction(key) {
  const n = _refreshRetries.size;
  return (_refreshRetries.has(key)
      ? '<button class="btn danger" onclick="retryRefreshJob()">重试</button>' : '')
    + (n > 1
      ? `<button class="btn ghost" onclick="cycleRefreshRetry()">下一个失败（${n}）</button>`
      : '');
}

function renderRetryStatus() {
  const key = _refreshActiveKey;
  const r = _refreshRetries.get(key);
  if (!r) return;
  renderRefreshStatus({
    stage: r.stage, kind: 'err', bar: false,
    actions: _refreshRetryAction(key),
  });
}

window.cycleRefreshRetry = function () {
  const keys = Array.from(_refreshRetries.keys());
  if (!keys.length) return;
  const i = keys.indexOf(_refreshActiveKey);
  _refreshActiveKey = keys[(i + 1) % keys.length];
  renderRetryStatus();
};

async function refreshAfterJob(act) {
  // 完成后只补刷受影响的数据; 保留搜索/筛选/页码/勾选
  if (Object.keys(_dirtyScopes).length) await flushDirty();
  const jobs = [loadStats(), loadTrashBadge()];
  if (isTabActive('library')) {
    jobs.push(loadLibrary({ resetPage: false, force: true }), loadLibFacets());
  } else if (isTabActive('authors')) {
    jobs.push(loadAuthors({ resetPage: false }));
  } else if (isTabActive('trash')) {
    jobs.push(loadTrash());
  }
  await Promise.allSettled(jobs);
}

async function _refreshTidyHint(act, result) {
  // 磁盘核对/作者改名可能带出新整理需求; 作品本地重算不为此扫全库
  const should = (!act || !act.scope || act.scope === 'library')
    || (act.scope === 'author' && Number((result && result.renamed) || 0) > 0);
  if (!should) return 0;
  try {
    const p = await api('/api/library/tidy/preview', { method: 'POST' });
    return Number((p && p.counts && p.counts.total) || 0);
  } catch (e) { return 0; }
}

function _mergeScopeResult(acc, r) {
  if (!r) return;
  acc.works += Number(r.works || 0);
  acc.authors += Number(r.authors || 0);
  acc.renamed += Number(r.renamed || 0);
  acc.source_classified += Number(r.source_classified || 0);
  if (Array.isArray(r.missing_files)) acc.missing_files.push(...r.missing_files);
  if (r.note) acc.note = r.note;
}

function _refreshResultText(act, r) {
  if (!act || !act.scope || act.scope === 'library') {
    const n = Number((r && r.new_pages_linked) || 0);
    const rel = Number((r && r.pages_relinked) || 0);
    const miss = ((r && r.missing_ids) || []).length;
    const pend = ((r && r.pending) || []).length + ((r && r.conflicts) || []).length;
    const empty = ((r && r.empty_dirs) || []).length;
    const bad = ((r && r.corrupt_files) || []).length;
    return `新增 ${n} 张 · 重新关联 ${rel} 张`
      + (miss ? ` · 缺失 ${miss}` : '')
      + (pend ? ` · 待确认 ${pend}` : '')
      + (empty ? ` · 空目录 ${empty}` : '')
      + (bad ? ` · 损坏 ${bad}` : '')
      + ((r && r.scan_incomplete) ? ' · 扫描不完整' : '');
  }
  if (act.scope === 'work') {
    const miss = ((r && r.missing_files) || []).length;
    return `作品核对 ${Number((r && r.works) || 0)} 个${miss ? ` · 缺失 ${miss}` : ''}`;
  }
  if (act.scope === 'author') {
    return `作者核对 ${Number((r && r.authors) || 0)} 位`
      + `${r && r.renamed ? ` · 改名 ${r.renamed}` : ''}`
      + `${r && r.note ? ` · ${r.note}` : ''}`;
  }
  return '后台核对完成';
}

async function runRefreshJob(key, act, forceActive = false) {
  // 同一范围连续点击: 复用在途任务与现有进度, 不从头开始
  const running = _refreshJobs.get(key);
  if (running) {
    if (forceActive || !(_refreshRetries.size && !_refreshRetries.has(key))) {
      _refreshActiveKey = key;
    }
    running.render(true);
    return running.promise;
  }
  // 新任务开始 → 取消上一个结果「3 秒自动收起」的定时器, 否则会把本次状态一起藏掉
  clearTimeout(_refreshStatusTimer);
  // 其他范围还有失败待重试 → 新任务后台排队; 重试某个失败范围时 forceActive 例外
  const blockedByFailure = !forceActive
    && _refreshRetries.size > 0 && !_refreshRetries.has(key);

  const ids = (act && (act.scope === 'work' || act.scope === 'author'))
    ? [...act.ids] : [];
  const job = {
    key, at: Date.now(), label: _refreshJobLabel(act), shown: false, done: false,
    stage: '页面已更新 · 后台核对中', doneCount: 0, total: 0,
    indeterminate: true, kind: '', actions: '', bar: true,
  };
  // 先占位再启动: 并发点击/同步 DOM 事件里也不会重复启动同一范围
  _refreshJobs.set(key, job);
  if (!blockedByFailure) _refreshActiveKey = key;   // 失败入口优先保留
  job.render = (force = false) => {
    if (_refreshActiveKey !== job.key) return;   // 不抢另一个范围的状态条
    if (job.done && !force) return;
    if (!force && !job.shown && Date.now() - job.at < REFRESH_STATUS_DELAY) return;
    job.shown = true;
    renderRefreshStatus({
      stage: job.stage, done: job.doneCount, total: job.total,
      indeterminate: job.indeterminate, kind: job.kind,
      actions: job.actions, bar: job.bar,
    });
  };
  job._showTimer = setTimeout(() => job.render(true), REFRESH_STATUS_DELAY);

  job.promise = (async () => {
    const failed = [];
    const failedIds = [];
    let result = null;
    try {
      if (ids.length) {
        const scope = act.scope;
        job.total = ids.length + 1;      // 核对 N 项 + 补刷页面数据
        job.indeterminate = false;
        job.stage = scope === 'work' ? '核对作品' : '核对作者';
        job.render();
        const acc = { works: 0, authors: 0, renamed: 0, source_classified: 0,
                      missing_files: [], note: '' };
        for (const id of ids) {
          job.stage = `${scope === 'work' ? '核对作品' : '核对作者'} `
            + `${job.doneCount + 1} / ${ids.length}`;
          job.render();
          try {
            // 逐个提交: 进度按服务端真实完成数推进, 也便于只重试失败项
            const r = await api('/api/library/refresh-scope', { method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ scope, ids: [id] }) });
            const err = apiErr(r);
            if (err) throw new Error(err);
            _mergeScopeResult(acc, r);
          } catch (e) {
            failed.push(`${id}: ${e.message || '核对失败'}`);
            failedIds.push(id);
          }
          job.doneCount += 1;
          job.render();
        }
        result = acc;
        if (failedIds.length === ids.length) {
          throw new Error(failed[0] || '核对失败');
        }
      } else {
        // 无法确定范围 (例如外部往图库塞了图片) → 后台磁盘索引同步
        job.stage = '检查目录';
        job.indeterminate = true;
        job.render();
        result = await api('/api/library/sync', { method: 'POST' });
        const syncErr = apiErr(result)
          || (result && result.status === 'error' ? (result.error || '磁盘同步失败') : '')
          || (result && result.root_available === false
              ? '图库不可用：磁盘未连接或图库目录无法访问' : '');
        if (syncErr) throw new Error(syncErr);
        // HTTP 200 但数据库写入被跳过 = 部分同步, 不能当完整成功
        if (result && result.write_skipped) {
          throw new Error(`部分同步未完成：${result.write_skipped}`);
        }
        window._syncResult = result;
        window._libUnavailable = false;
        window._libUnavailableReason = '';
        window._libHealth = result;
        paintLibHealth(true);
      }

      job.stage = '更新页面数据';
      if (job.total) job.indeterminate = false;
      job.render();
      await refreshAfterJob(act);
      if (job.total) {
        job.doneCount = Math.max(job.doneCount, job.total);
        job.render();
      }

      job.stage = '检查整理项';
      job.render();
      const tidyN = await _refreshTidyHint(act, result);
      const text = _refreshResultText(act, result);
      // 磁盘同步有缺失/待确认/扫描不完整时, 结果条保留「查看同步结果」入口, 不自动收起
      const issueSync = (!act || !act.scope || act.scope === 'library') && result
        && (((result.missing_ids || []).length)
            || ((result.pending || []).length) || ((result.conflicts || []).length)
            || ((result.normalize_pending || []).length)
            || result.scan_incomplete);
      job.done = true;
      clearTimeout(job._showTimer);
      const statusEl = $('#refresh-status');
      const statusVisible = !!(statusEl && !statusEl.classList.contains('hidden'));
      const others = Array.from(_refreshJobs.keys()).filter(k => k !== job.key);
      // 本次浮层没出现过、且页面上也没有旧结果 → 短任务不弹, 避免闪烁;
      // 若旧结果还挂着(例如重试很快成功), 必须把它更新掉, 不能留着旧失败。
      const fast = !job.shown && !statusVisible
        && Date.now() - job.at < REFRESH_STATUS_DELAY && !failed.length;
      if (failed.length) {
        // 失败优先: 每个范围各自进失败队列, 状态条显示当前这一条
        _refreshActiveKey = job.key;
        job.bar = false;
        job.indeterminate = false;
        job.kind = 'err';
        job.stage = `${text}（${failed.length} 项失败：${failed[0]}）`;
        _refreshRetries.set(key, {
          act: { ...act, ids: failedIds },
          stage: job.stage,
        });
        job.actions = _refreshRetryAction(key);
        job.render(true);
      } else {
        _refreshRetries.delete(key);   // 重试成功后清掉自己的失败记录
        if (_refreshRetries.size) {
          // 别的范围还有失败待重试: 成功不覆盖; 若是自己重试成功, 切到下一条失败
          if (_refreshActiveKey === job.key) {
            _refreshActiveKey = _refreshRetries.keys().next().value;
            renderRetryStatus();
          }
        } else if (_refreshActiveKey !== job.key) {
          // 另一个范围正显示: 本次成功静默结束, 不抢/不收起别人的进度
        } else if (others.length) {
          // 还有在途任务: 让位给下一条, 不收起别人的进度
          _refreshActiveKey = others[0];
          const nxt = _refreshJobs.get(others[0]);
          if (nxt) nxt.render(true);
        } else if (fast) {
          hideRefreshStatus();            // 短操作不弹浮层
        } else {
          job.bar = false;
          job.indeterminate = false;
          job.kind = 'ok';
          job.stage = `✓ ${text}`;
          job.actions = (issueSync
              ? '<button class="btn ghost" onclick="showSyncResult()">查看同步结果</button>' : '')
            + (tidyN > 0
              ? `<button class="btn accent" onclick="openTidyPreview()">🧹 整理文件夹（${tidyN} 项）</button>`
              : '');
          job.render(true);
          if (!tidyN && !issueSync) hideRefreshStatus(REFRESH_DONE_HIDE);
        }
      }
      return result;
    } catch (e) {
      job.done = true;
      clearTimeout(job._showTimer);
      _refreshActiveKey = job.key;
      job.kind = 'err';
      job.bar = false;
      job.indeterminate = false;
      // 磁盘同步部分成功时, 分别展示已经完成的计数和失败原因
      const nDone = Number((result && result.new_pages_linked) || 0);
      const nRel = Number((result && result.pages_relinked) || 0);
      const part = (nDone || nRel)
        ? `已新增 ${nDone} 张 · 重新关联 ${nRel} 张；` : '';
      const why = (result && result.write_skipped)
        ? `部分同步未完成：${result.write_skipped}`
        : (result && result.root_available === false)
          ? (result.error || '图库不可用')
          : `后台核对失败：${e.message || '未知错误'}`;
      job.stage = `⚠ ${part}${why}`;
      if (result && result.root_available === false) {
        // 图库不可用: 健康条同步进入不可用态, 不显示「缺失」等过期结论
        window._libUnavailable = true;
        window._libUnavailableReason = result.error || '图库不可用';
        paintLibHealth(true);
      }
      const retryAct = (act && failedIds.length && act.ids)
        ? { ...act, ids: failedIds } : act;
      _refreshRetries.set(key, { act: retryAct, stage: job.stage });
      job.actions = _refreshRetryAction(key);
      job.render(true);
      return { error: e.message || '未知错误' };
    } finally {
      job.done = true;
      clearTimeout(job._showTimer);
      _refreshJobs.delete(key);
      paintSmartRefresh();
    }
  })();
  return job.promise;
}
window.runRefreshJob = runRefreshJob;

window.retryRefreshJob = function () {
  let key = _refreshActiveKey;
  if (!key || !_refreshRetries.has(key)) {
    key = _refreshRetries.keys().next().value;
  }
  const r = key ? _refreshRetries.get(key) : null;
  if (!r) return;
  _refreshRetries.delete(key);
  // 只重试当前失败范围; 其他范围的失败仍留在队列里, 成功后再切过去
  runRefreshJob(key, r.act, true);
};

window.smartRefresh = async function () {
  const b = $('#smart-refresh');
  // 刷新进行中重复点击直接忽略, 避免并发重入
  if (b?.disabled) return;
  const started = performance.now();
  const act = activeAction();
  if (b) {
    b.disabled = true;
    b.setAttribute('aria-busy', 'true');
    b.classList.add('spin');
    b.dataset.tip = '正在更新页面';   // 点击立即反馈, 不等浮层
  }
  try {
    // ① 前台: 只重拉当前视图/计数, 不等待磁盘核对 (慢盘也不挡页面)
    const jobs = [loadStats(), loadTrashBadge()];
    if (isTabActive('library')) {
      jobs.push(loadLibrary({ resetPage: false, force: true }), loadLibFacets());
    } else if (isTabActive('trash')) jobs.push(loadTrash());
    else if (isTabActive('authors')) jobs.push(loadAuthors({ resetPage: false }));
    else if (isTabActive('stats')) jobs.push(loadStatsPage());
    if (isTabActive('settings')) jobs.push(loadOperations());
    await Promise.allSettled(jobs);

    // ② 后台: 按最近动作 / 磁盘变化定向核对; 同一范围沿用现有任务与进度
    const key = _refreshJobKey(act);
    const running = _refreshJobs.get(key);
    if (running) {
      running.render(true);
      toast('已沿用后台核对进度', 'ok');
    } else {
      runRefreshJob(key, act);   // 不 await: 页面立即恢复可操作
      toast('页面已更新 ✓ 后台核对中…', 'ok');
    }
  } catch (e) {
    toast('刷新失败: ' + e.message, 'err');
  } finally {
    if (b) {
      // 至少保持 460ms 的忙碌态, 让"正在更新"的反馈不至于一闪而过
      const remaining = 460 - (performance.now() - started);
      if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
      b.disabled = false;
      b.classList.remove('spin');
      b.removeAttribute('aria-busy');
    }
    paintSmartRefresh();
  }
};

(function wireSmartRefresh() {
  const b = $('#smart-refresh');
  if (!b) return;
  // 图标是 index.html 里的内联 SVG (透明底 + currentColor), 不要用 JS 覆盖成 emoji
  b.addEventListener('click', () => window.smartRefresh());
  paintSmartRefresh();
})();

// ============ 📡 实时活动上报  ============
// 把用户的每一次点击 / 控件变化 / 切页送到后端, 与后端 HTTP 流水合成一份**可回放的现场**:
//   用户点了哪个按钮(CLICK) → 触发了哪个接口(HTTP) → 结果与耗时 —— 出事时照着 log 就能定位。
// 三条纪律:
//   ① 捕获阶段监听: 即使某处 JS stopPropagation 拦掉了冒泡, 也能记到;
//   ② 批量攒着发(满 30 条或 0.8s 一次), **绝不逐条发请求** —— 不卡顿;
//   ③ 上报自身失败一律静默: 日志功能绝不影响正常使用。
const _actQ = [];
let _actTimer = null;
let _actSeq = 0;

// 在读取控件值或加入上报队列之前过滤。即使切换为明文显示，也保留按 ID 的保护。
function _actSensitiveControl(el) {
  return el?.type === 'password' || el?.id === 'tunnel-pin' || el?.id === 'ai-key';
}

function _actEl(el) {
  if (!el || !el.tagName) return '?';
  let s = el.tagName.toLowerCase();
  if (el.id) s += '#' + el.id;
  const cls = (el.className && typeof el.className === 'string')
    ? el.className.split(/\s+/).filter(Boolean).slice(0, 3).join('.') : '';
  return cls ? s + '.' + cls : s;
}

function _actText(el, n = 40) {
  try {
    const t = (el.innerText || el.value || el.getAttribute('title') || '')
      .replace(/\s+/g, ' ').trim();
    return t.slice(0, n);
  } catch (e) { return ''; }
}

function _actCtx(el) {
  // 离它最近的 tabpage, 便于回放时知道"用户当时在哪个页面动的手"
  try {
    const page = el && el.closest ? el.closest('.tabpage') : null;
    const tab = (page && page.id) ? page.id.replace(/^tab-/, '') : '';
    const head = el && el.closest ? el.closest('h2, h3') : null;
    return { tab, near: head ? _actText(head, 20) : '' };
  } catch (e) { return {}; }
}

function actPush(kind, msg, fields) {
  try {
    _actQ.push({ k: kind, m: msg, f: Object.assign({ seq: ++_actSeq }, fields || {}) });
    if (_actQ.length >= 30) actFlush();
    else if (!_actTimer) _actTimer = setTimeout(actFlush, 800);
  } catch (e) { /* 静默 */ }
}

function actFlush() {
  if (_actTimer) { clearTimeout(_actTimer); _actTimer = null; }
  if (!_actQ.length) return;
  const batch = _actQ.splice(0, 60);
  try {
    fetch('/api/activity', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: batch }), keepalive: true,
    }).catch(() => {});
  } catch (e) { /* 静默 */ }
}

document.addEventListener('click', (ev) => {
  const t = ev.target;
  const el = (t && t.closest)
    ? (t.closest('button, a, .tag, input, label, .tab, [role="button"]') || t) : t;
  if (_actSensitiveControl(el)) return;
  actPush('CLICK', _actEl(el), Object.assign({ text: _actText(el) }, _actCtx(el)));
}, true);

document.addEventListener('change', (ev) => {
  const el = ev.target;
  if (!el || !el.tagName || _actSensitiveControl(el)) return;
  let v = el.value;
  if (el.type === 'checkbox' || el.type === 'radio') v = el.checked ? 'checked' : 'unchecked';
  else if (el.tagName === 'SELECT') {
    v = (el.selectedOptions && el.selectedOptions[0]) ? el.selectedOptions[0].text : el.value;
  }
  actPush('CHANGE', _actEl(el),
    Object.assign({ value: String(v == null ? '' : v).slice(0, 60) }, _actCtx(el)));
}, true);

// 文本输入: 停手 1.2s 才记一条"最终输入了什么" (逐键记会把日志刷成洪水)
let _actInputTimer = null;
const _actInputPending = {};
document.addEventListener('input', (ev) => {
  const el = ev.target;
  if (!el || !el.tagName || _actSensitiveControl(el)) return;
  if (el.type === 'range' || el.type === 'number') {
    actPush('INPUT', _actEl(el), Object.assign({ value: String(el.value).slice(0, 30) }, _actCtx(el)));
    return;
  }
  if (!/^(text|search|textarea|)$/.test(el.type || '')) return;
  _actInputPending[el.id || el.name || 'input'] = {
    el, v: String(el.value || '').slice(0, 60), ctx: _actCtx(el),
  };
  if (_actInputTimer) clearTimeout(_actInputTimer);
  _actInputTimer = setTimeout(() => {
    Object.keys(_actInputPending).forEach((k) => {
      const it = _actInputPending[k];
      delete _actInputPending[k];
      actPush('INPUT', _actEl(it.el), Object.assign({ value: it.v }, it.ctx));
    });
  }, 1200);
}, true);

document.addEventListener('submit', (ev) => {
  actPush('SUBMIT', _actEl(ev.target), _actCtx(ev.target));
}, true);

// 快捷键 (只记带修饰键的组合, 普通按键不记 —— 否则打字段落会淹掉日志)
document.addEventListener('keydown', (ev) => {
  if (_actSensitiveControl(ev.target)) return;
  if (ev.ctrlKey || ev.altKey || ev.metaKey) {
    actPush('KEY', `Ctrl/Alt+${ev.key}`, { target: _actEl(ev.target) });
  }
}, true);

window.addEventListener('beforeunload', () => { actFlush(); });

// 🔔 事件驱动: 打开页面时对齐事件版本基线, 之后每 20s 兜底补偿一次
//    (正常路径是 SSE 实时推送; 轮询只防"标签页被浏览器节流/SSE 断线"导致漏事件)
initDirtyBaseline();
setInterval(pollDirty, 20000);
loadTrashBadge();   // 🗑️ 回收站角标: 启动时先显示已有数量 (删/恢复后各自会再更新)

// 托盘/桌面小控件打开界面时会带 hash 落地 → 直接落到对应页
// (不认这个 hash 的话, 用户从托盘进来还得自己再点一下)
// #library?only=<作品ID> 是桌面小控件「在库中查看」的落地: 进来就是「仅查看这个作品」。
// 除了首次加载还要认 hashchange —— 浏览器里已经开着这个页面时, 只改 fragment 的跳转不会
// 重新加载页面, 只触发 hashchange; 只听加载事件的话, 点了小控件的按钮看着像没反应。
function applyDeepLink() {
  const h = location.hash || '';
  const m = h.match(/^#library\?only=(\d+)$/);
  if (m) { switchTab('library'); libOnlyThisWork(m[1]); return; }
  if (h === '#settings') switchTab('settings');
  else if (h === '#library') switchTab('library');
}
applyDeepLink();
window.addEventListener('hashchange', applyDeepLink);

// 回到顶部 (初音 🎀 按钮): main 是滚动容器, 滚动超过 400px 淡入 =====
(function () {
  const btn = $('#to-top');
  const scroller = document.querySelector('main') || document.scrollingElement;
  if (!btn || !scroller) return;
  const onScroll = () => btn.classList.toggle('show', scroller.scrollTop > 400);
  scroller.addEventListener('scroll', onScroll, { passive: true });
  onScroll();
  btn.addEventListener('click', () => scroller.scrollTo({ top: 0, behavior: 'smooth' }));
  // 立绘可能不存在(公开发布包不带他人 pixiv 作品的派生图, 见 .gitignore): 探测失败就退化成
  // 纯色圆形 + 白色箭头 —— 否则按钮会变成一个「看不见但仍能点」的透明热区, 压住右下角。
  // ⚠ 路径必须是 'static/to-top.png' 而不是 'to-top.png': JS 的 src 相对**文档**解析
  // (index.html 在根 '/'), 而 CSS 里的 url() 相对**样式表**解析 (/static/style.css) ——
  // 写成裸文件名会永远 404, 立绘明明在也会一直被当成缺失。
  const probe = new Image();
  probe.onerror = () => btn.classList.add('no-img');
  probe.src = 'static/to-top.png';
})();

// 心跳: 页面开着就上报存活; 后端只在「页面确实全关」时才自动退出服务。
// 注意: 浏览器会节流隐藏标签的定时器(约 1 次/分钟), 省电模式/内存压力下还会
// 冻结标签(定时器完全停) —— 所以除定时 ping 外, 在「回到本页/窗口聚焦/页面恢复」
// 时立刻补一次, 用户切回来即刷新存活信号, 避免服务被误判成「页面已关闭」而退出
// (那会导致切回来处处 failed to fetch)。
(function heartbeat() {
  const ping = () => fetch('/api/heartbeat').catch(() => {});
  ping();
  setInterval(ping, 10000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) ping(); });
  window.addEventListener('focus', ping);
  window.addEventListener('pageshow', ping);
  // 页面关闭/刷新瞬间发告别信号 (sendBeacon 专为卸载时投递设计, 不阻塞关闭);
  // 后端不只看它: 还要 SSE 连接也断开且过宽限才退出, 且刷新后新页面的心跳会取消退出
  window.addEventListener('pagehide', () => {
    try { navigator.sendBeacon('/api/bye'); } catch (e) { /* 忽略 */ }
  });
})();
