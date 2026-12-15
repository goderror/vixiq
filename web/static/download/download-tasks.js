(function () {
  'use strict';

  function create({
    $, $$, esc, api, apiErr, toast, fmtTime, imgSrc, progress, decorateCartButtons,
  }) {
    function statusTag(s) {
      const map = { pending: '待下载', running: '进行中', done: '✓ 完成', failed: '✖ 失败', ok: '✓ 完成' };
      return `<span class="tag-state ${esc(s || 'pending')}">${esc(map[s] || s || '')}</span>`;
    }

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

    let rendered = false;
    let refreshSeq = 0;
    let stopping = false;
    let retryIds = null; // null 表示整批，单条重试只追踪已提交的 ID
    let pollTimer = null;
    const { progressCell } = progress;

    function setRunning(active) {
      if (!active) retryIds = null;
      cartRunning = active;
      $('#dl-run').disabled = active;
      $('#dl-stop').disabled = !active || stopping;
      clearTimeout(pollTimer);
      if (active) pollTimer = setTimeout(refreshCart, 2000);
    }

    function started(id = null) {
      refreshSeq++;
      if (id == null) retryIds = null;
      else if (!cartRunning || stopping) retryIds = new Set([String(id)]);
      else retryIds?.add(String(id));
      if (!cartRunning) progress.reset();
      stopping = false;
      setRunning(true);
    }

    async function refreshCart() {
      const seq = ++refreshSeq;
      try {
        const r = await api('/api/cart');
        if (seq !== refreshSeq || !Array.isArray(r?.items)) return;
        const rows = r.items;
        const active = rows.some(it => it.status === 'running') ||
          (cartRunning && !stopping && rows.some(it => it.status === 'pending' && (!retryIds || retryIds.has(String(it.id)))));
        if (!active) stopping = false;
        cartRunning = active;
        $('#cart-badge').textContent = rows.length;
        $('#cart-badge').classList.toggle('hidden', rows.length === 0);
        // 轮询结果相同时保留已展开的失败详情及行内进度。
        if (!rendered || JSON.stringify(cartItems) !== JSON.stringify(rows)) {
          cartItems = rows;
          renderTaskTable();
          rendered = true;
          decorateCartButtons(document, true);
        }
      } catch (e) {
        // 读取失败保留已有任务，下一轮继续查询。
      } finally {
        if (seq === refreshSeq) setRunning(cartRunning);
      }
    }

    async function command(url, options, expected = 'ok') {
      const r = await api(url, options);
      if (r?.status !== expected) throw new Error(r?.text || apiErr(r) || '任务未被受理');
      return r;
    }

    async function autoStartDownload() {
      try {
        // 已有任务也要提交，由服务端决定是否补跑。
        await command('/api/cart/download', { method: 'POST' }, 'started');
        started();
      } catch (e) {
        toast('已入队，自动启动失败：' + e.message, 'err');
      }
      await refreshCart();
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
        progress.restore(cartItems);
        tbody.innerHTML = '<tr><td colspan="8" class="hint" style="text-align:center">' +
          (cartItems.length ? '当前分栏下没有任务。' : '任务列表是空的，先去「查询」页点「⬇ 下载」吧。') + '</td></tr>';
        return;
      }
      tbody.innerHTML = items.map(it => {
        const thumb = taskShowThumb && (it.thumb_url || (it.artwork_id ? 1 : 0))
          ? `<img class="thumb-sm" src="${it.thumb_url ? imgSrc(it.thumb_url, it) : ''}" alt="" data-task-thumb>`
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
              ${it.status === 'failed' ? `<button class="btn ghost" style="padding:4px 8px;font-size:12px" data-task-action="retry" data-id="${it.id}">↻</button>` : ''}
              <button class="btn danger" style="padding:4px 8px;font-size:12px" data-task-action="remove" data-id="${it.id}">🗑️</button>
            </td>
          </tr>`;
      }).join('');
      progress.restore(cartItems);
    }

    async function removeCartItem(id) {
      try {
        await command('/api/cart/' + id, { method: 'DELETE' });
        refreshCart();
      } catch (e) { toast('删除失败', 'err'); }
    }

    // 单条重试 (失败任务)
    async function retryCartItem(id) {
      try {
        await command('/api/cart/' + id + '/retry', { method: 'POST' });
        toast('已重新提交任务 #' + id, 'ok');
        started(id);
        await refreshCart();
      } catch (e) { toast('重试失败: ' + e.message, 'err'); }
    }

    // 重试全部失败任务
    async function retryFailedTasks() {
      try {
        const r = await command('/api/cart/retry-failed', { method: 'POST' });
        toast(`已将 ${r.resetted ?? 0} 个失败任务重置并重跑`, 'ok');
        if (r.resetted) started();
        await refreshCart();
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
    }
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
        const r = await command('/api/cart/clear', {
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
      started();
      try {
        await command('/api/cart/download', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ strategy }),
        }, 'started');
        await refreshCart();
      } catch (e) {
        setRunning(false);
        toast('启动下载失败: ' + e.message, 'err');
      }
    }

    async function stopTasks() {
      try {
        await command('/api/tasks/stop', { method: 'POST' }, 'stopping');
        stopping = true;
        progress.reset();
        toast('已发送停止指令', 'ok');
        await refreshCart();
      } catch (e) { toast('停止失败: ' + e.message, 'err'); }
    }


    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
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
      const table = $('#cart-table');
      table.addEventListener('click', event => {
        const btn = event.target.closest('[data-task-action]');
        if (!btn || btn.disabled) return;
        const { taskAction, id } = btn.dataset;
        if (taskAction === 'retry') return retryCartItem(id);
        if (taskAction === 'remove') return removeCartItem(id);
      });
      table.addEventListener('error', event => {
        if (event.target.matches?.('[data-task-thumb]')) event.target.style.visibility = 'hidden';
      }, true);
    }

    return { bind, refreshCart, autoStartDownload };
  }

  window.VixiqDownloadTasks = { create };
})();
