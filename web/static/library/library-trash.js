(function () {
  'use strict';

  function create({
    $, $$, api, apiErr, esc, toast, safeThumb, loadLibrary, loadStats, loadLibFacets,
    runWithProgress, opProgressHtml, opProgressPaint, opRevealProgressIn, wallTrashLoad, wallTrashAll,
  }) {
    // ============ 🗑️ 回收站页 ============
    // 双层保护的前端: 删除=移进来(可恢复), 彻底删除=卸载记录且文件只进 Windows 电脑回收站。
    // 恢复遇冲突由后端判、只跳过不覆盖, 前端如实把"哪几项被跳过、为什么"摆给用户看。
    let trashKind = 'artwork';
    let _trashListCount = 0;

    function trashSwitchKind(kind) {
      trashKind = ['page', 'wallpaper'].includes(kind) ? kind : 'artwork';
      $$('#tab-trash .trash-kind').forEach(b => b.classList.toggle('active', b.dataset.kind === trashKind));
      loadTrash();
    }

    function _trashReasonLabel(x) {
      return { user: '手动删除', cascade: '作品删空后一并移入', cleanup: '系统清理' }[x] || x || '';
    }

    let _trashBadgeSeq = 0;
    async function loadTrashBadge() {
      const seq = ++_trashBadgeSeq;
      try {
        const r = await api('/api/library/trash/count');
        if (seq !== _trashBadgeSeq) return;
        if (apiErr(r)) return;
        const n = Number((r && r.artworks) || 0) + Number((r && r.pages) || 0)
          + Number((r && r.wallpapers) || 0) + Number((r && r.wall_library) || 0);
        const b = $('#trash-badge');
        if (!b) return;
        b.textContent = String(n);
        b.classList.toggle('hidden', !n);
      } catch (e) { /* 角标失败不影响主流程 */ }
    }

    let trashSeq = 0;
    async function loadTrash() {
      const seq = ++trashSeq;
      if (trashKind === 'wallpaper') return wallTrashLoad();
      // 切页/切回收站视图会各自发起请求: 迟到回包只允许写它发起时的那个视图,
      // 否则会把后来切到的壁纸回收站内容整个覆盖掉 (显示成空/别的列表)。
      const kindAtStart = trashKind;
      _trashListCount = 0;
      const totEl = $('#trash-total');
      if (totEl) totEl.textContent = '';
      const raBtnStart = $('#trash-restore-all'), paBtnStart = $('#trash-purge-all');
      if (raBtnStart) raBtnStart.disabled = true;
      if (paBtnStart) paBtnStart.disabled = true;
      const cont = $('#trash-result');
      if (!cont) return;
      cont.innerHTML = '<div class="hint">加载中…</div>';
      let r;
      try { r = await api('/api/library/trash/list?kind=' + kindAtStart); }
      catch (e) {
        if (seq !== trashSeq || kindAtStart !== trashKind) return;
        cont.innerHTML = '<div class="hint">加载失败：' + esc(e.message) + '</div>';
        return;
      }
      if (seq !== trashSeq || kindAtStart !== trashKind) return;
      if (apiErr(r)) {
        cont.innerHTML = '<div class="hint">加载失败：' + esc(apiErr(r)) + '</div>';
        return;
      }
      const items = (r && r.items) || [];
      _trashListCount = items.length;
      const tot = $('#trash-total');
      if (tot) tot.textContent = items.length
        ? `共 ${items.length} ${trashKind === 'artwork' ? '个作品' : '张图片'}` : '';
      // 空的时候把批量按钮禁掉: 点了只能得到"已彻底删除 0 项"这种没意义的提示 (浏览器实测后改)
      const raBtn = $('#trash-restore-all'), paBtn = $('#trash-purge-all');
      if (raBtn) raBtn.disabled = !items.length || restore.running;
      if (paBtn) paBtn.disabled = !items.length;
      if (!items.length) {
        cont.innerHTML = '<div class="hint">回收站是空的 ✓</div>';
        loadTrashBadge();
        restore.loadTrashRestoreTask();
        return;
      }
      cont.innerHTML = (trashKind === 'artwork') ? _trashArtworkHtml(items) : _trashPageHtml(items);
      loadTrashBadge();
      restore.loadTrashRestoreTask();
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
            <button class="btn ghost" data-trash-action="trashRestoreArtwork" data-id="${id}">↩ 恢复</button>
            <button class="btn danger" data-trash-action="trashPurgeArtwork" data-id="${id}">🗑️ 彻底删除</button>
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
            <button class="btn ghost" data-trash-action="trashRestorePage" data-id="${aid}" data-value="${pn}">↩ 恢复</button>
            <button class="btn danger" data-trash-action="trashPurgePage" data-id="${aid}" data-value="${pn}">🗑️ 彻底删除</button>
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
        if (apiErr(r)) throw new Error(apiErr(r));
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

    const trashRestoreArtwork = (id) => _trashRestore({ ids: [String(id)] });
    const trashRestorePage = (aid, pn) => _trashRestore(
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
          validate: apiErr,
        },
        onDone: (r) => {
          const bad = (r && r.recycle_failed) || [];
          const msg = `已彻底删除 ${r.deleted} 项 · 文件送电脑回收站 ${r.recycled} 个`
                + (bad.length ? `（${bad.length} 个没能送进回收站）` : '');
          toast(msg, bad.length ? 'err' : 'ok');
          loadTrash(); loadLibrary(); loadStats();
        },
        onError: (e) => toast('彻底删除失败: ' + e.message, 'err'),
      });
    }

    async function trashPurgeArtwork(id) {
      if (!confirm(`彻底删除作品 ${id}？\n\n数据库记录会被卸载；图片文件会被送进 **Windows 电脑回收站**（仍可从那里还原），并记入操作日志。`)) return;
      await _trashPurge({ ids: [String(id)] });
    }
    async function trashPurgePage(aid, pn) {
      if (!confirm(`彻底删除这张图片（作品 ${aid} · 第 ${Number(pn) + 1} 张）？\n\n记录会被卸载；文件送进 **Windows 电脑回收站**（仍可还原）。`)) return;
      await _trashPurge({ items: [{ artwork_id: String(aid), page_num: Number(pn) }] });
    }

    // ============ 🗑️ 回收站清空/彻底删除 ============
    async function trashPurgeAll() {
      if (trashKind === 'wallpaper') return wallTrashAll('purge');
      if (!confirm('清空回收站？\n\n所有记录会被卸载；图片文件全部送进 **Windows 电脑回收站**（仍可还原），并记入操作日志。\n\n这是最深的一层删除，确定继续？')) return;
      if (!confirm('再次确认：真的要清空回收站吗？')) return;
      await _trashPurge({ all: true });
    }

    const restore = createRestore({
      $, esc, api, toast, opProgressHtml, opProgressPaint, opRevealProgressIn,
      loadTrash, loadLibrary, loadStats, loadLibFacets, wallTrashAll,
      getKind: () => trashKind, getListCount: () => _trashListCount,
    });

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      $$('#tab-trash .trash-kind').forEach(button => {
        button.addEventListener('click', () => trashSwitchKind(button.dataset.kind));
      });
      $('#trash-restore-all').addEventListener('click', restore.trashRestoreAll);
      $('#trash-purge-all').addEventListener('click', trashPurgeAll);
      $('#trash-result').addEventListener('click', event => {
        const button = event.target.closest('[data-trash-action]');
        if (!button || button.disabled) return;
        const { trashAction, id, value } = button.dataset;
        switch (trashAction) {
          case 'trashRestoreArtwork': return trashRestoreArtwork(id);
          case 'trashPurgeArtwork': return trashPurgeArtwork(id);
          case 'trashRestorePage': return trashRestorePage(id, Number(value));
          case 'trashPurgePage': return trashPurgePage(id, Number(value));
        }
      });
    }

    return {
      bind, getKind: () => trashKind, loadTrash, loadTrashBadge, trashSwitchKind,
      trashRestoreArtwork, trashRestorePage, trashPurgeArtwork, trashPurgePage,
      trashPurgeAll, trashRestoreAll: restore.trashRestoreAll,
    };
  }

  function createRestore({
    $, esc, api, toast, opProgressHtml, opProgressPaint, opRevealProgressIn,
    loadTrash, loadLibrary, loadStats, loadLibFacets, wallTrashAll, getKind, getListCount,
  }) {
    let _trashRestoreRunning = false;
    let _trashRestoreLocking = false;
    let _trashRestoreTimer = null;
    let revision = 0;

    // ============ ♻️ 回收站全部恢复进度 ============
    function _trashRestoreUnit(kind) { return kind === 'page' ? '张图片' : '个作品'; }

    function _refreshTrashRestoreBtn() {
      const b = $('#trash-restore-all');
      if (b) b.disabled = !getListCount() || _trashRestoreRunning || _trashRestoreLocking;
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
      let busy = false;
      const tick = async () => {
        if (busy) return;
        busy = true;
        let r = null;
        try { r = await api('/api/library/trash/restore/task'); } catch (e) { return; }
        finally { busy = false; }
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
      if (_trashRestoreLocking || _trashRestoreRunning || _trashRestoreTimer) return;
      const request = ++revision;
      let r = null;
      try { r = await api('/api/library/trash/restore/task'); } catch (e) { return; }
      if (revision !== request) return;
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
      ++revision;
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

    async function trashRestoreAll() {
      if (getKind() === 'wallpaper') return wallTrashAll('restore');
      if (_trashRestoreLocking || _trashRestoreRunning) return;
      ++revision;
      const kind = getKind();   // 固定点击时的视图, 等待期间切页不改变已确认对象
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
        if (!r0 || r0.status === 'error') throw new Error(r0?.error || '无法读取列表');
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
    }

    return {
      paintTrashRestoreTask, loadTrashRestoreTask, startTrashRestoreAll,
      trashRestoreAll, trashRestoreResultHtml,
      get running() { return _trashRestoreRunning || _trashRestoreLocking; },
    };
  }

  window.VixiqLibraryTrash = { create, createRestore };
})();
