(function () {
  'use strict';

  function create({
    $, $$, esc, fmtSize, canRedownload, sourceLabel, openLibModal, closeLibModal,
    getDataView, libOnlyThisWork, openLightbox,
  }) {
    let libSelected = new Set();     // 批量选中项的主键: 作品视图=作品ID; 图片视图=「作品ID|页码」(一张图一项)
    const libSelectionData = new Map();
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
        const image = getDataView() === 'image';
        const source = w.source_url || w.pixiv_url || '';
        const files = image ? [w] : (w.pages || []);
        return `<article><strong>${esc(w.title || w.artwork_id)}</strong><p>作品 #${esc(w.artwork_id)}${image ? ' · 第 ' + (Number(w.page_num) + 1) + ' 张图片' : ' · 库内 ' + files.length + ' 张图片'}</p>
          <p>作者：${esc(w.author_name || w.author_id || '未知')} · 来源：${esc(sourceLabel(w.source || 'pixiv'))}</p>
          ${files.map(p => `<p>${esc(p.local_path || '本地文件缺失')} · ${p.width && p.height ? Number(p.width) + '×' + Number(p.height) : '尺寸未记录'} · ${p.file_size_bytes || p.file_size ? fmtSize(p.file_size_bytes || p.file_size) : '大小未记录'}</p>`).join('')}
          ${/^https?:\/\//i.test(source) ? `<a class="btn" href="${esc(source)}" target="_blank" rel="noopener noreferrer">查看来源链接 ↗</a>` : ''}
          <button class="btn" data-info-work="${esc(w.artwork_id)}">查看所属作品</button></article>`;
      }).join('') + '</div>', { lg: true });
      $('#lib-modal-body').querySelectorAll('[data-info-work]').forEach(b => b.addEventListener('click', () => { closeLibModal(); libOnlyThisWork(b.dataset.infoWork); }));
    }
    function syncLibSelUI() {
      // 批量操作成功后若列表指纹不变(例如批量改字段), DOM 会被复用, 原复选框仍保持旧选中态;
      // 此时 libSelected 已删除该键, 需按当前 libSelected 同步每个复选框 (值不变不赋值, 保留已选其余键)
      $$('#lib-result input[data-key]').forEach(cb => {
        const checked = libSelected.has(String(cb.dataset.key));
        if (cb.checked !== checked) cb.checked = checked;
      });
      const n = libSelected.size;
      ($('#lib-result')._lastItems || []).forEach(w => { if (libSelected.has(w._key)) libSelectionData.set(w._key, w); });
      [...libSelectionData.keys()].forEach(k => { if (!libSelected.has(k)) libSelectionData.delete(k); });
      const selected = libSelectedRecords();
      const works = new Set(selected.map(w => String(w.artwork_id)));
      const images = getDataView() === 'image' ? n : selected.reduce((sum, w) => sum + (w.pages || []).length, 0);
      $('#lib-total').textContent = `已选 ${works.size} 个作品 · ${images} 张图片`;
      ['lib-batch-del', 'lib-batch-edit', 'lib-batch-srcsearch', 'lib-selection-info'].forEach(id => { $('#' + id).disabled = n === 0; });
      const downloads = libSelectedDownloads();
      ['lib-redownload-btn', 'lib-batch-addcart', 'lib-batch-repair'].forEach(id => { $('#' + id).disabled = !downloads.length; });
      if (!downloads.length) closeLibRedownload();
      $('#lib-redownload-btn').title = downloads.length ? `重新下载所选的 ${downloads.length} 个 Pixiv 作品` : '选择可下载的 Pixiv 作品后可补齐缺图或修复原图';
      $('#lib-batch-merge').disabled = getDataView() !== 'image' || n < 2;
      $('#lib-batch-split').disabled = getDataView() !== 'image' || n === 0;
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
    function libToggleSel(cb, ev = {}) {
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

    let bound = false;
    let _cardClickTimer = null, _clickedCard = null;
    function clear() {
      clearTimeout(_cardClickTimer);
      _cardClickTimer = null;
      _clickedCard = null;
      _libAnchor = null;
      libSelected.clear();
      libSelectionData.clear();
    }
    function remove(key) {
      if (_libAnchor === key) _libAnchor = null;
      libSelectionData.delete(key);
      libSelected.delete(key);
    }
    function bind() {
      if (bound) return;
      bound = true;
      $('#lib-sel-all').addEventListener('click', () => {
        const on = $('#lib-sel-all').classList.toggle('active');
        $$('#lib-result input[data-key]').forEach(cb => {
          cb.checked = on;
          if (on) libSelected.add(String(cb.dataset.key));
        });
        if (!on) clear();
        syncLibSelUI();
      });
      $('#lib-sel-clear').addEventListener('click', () => {
        clear();
        $$('#lib-result input[data-key]').forEach(cb => { cb.checked = false; });
        syncLibSelUI();
      });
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
      // 拖拽框选 (网格视图): 按住左键在卡片上拖出一个矩形, 框住即选中
      // 支持与已选中集合并集 (不配合 Ctrl 时从空集开始, 配合 Ctrl 追加到现有选择)
      initBoxSelect($('#lib-result'));

      // ---- 卡片缩略图交互: 单击切换选中, 双击打开大图预览, Shift+点击范围多选 ----
      (function() {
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
            if (cb && container.contains(cb)) {
              cb.checked = !cb.checked;
              libToggleSel(cb, e);
            }
          }, 300);
          _clickedCard = card;
        });
      })();
    }

    return {
      bind, clear, remove, initBoxSelect, libToggleSel, libSelectionContext,
      libSelectedDownloads, syncLibSelUI, closeLibRedownload,
      has: key => libSelected.has(key),
      keys: () => [...libSelected],
      get size() { return libSelected.size; },
    };
  }

  window.VixiqLibrarySelection = { create };
})();
