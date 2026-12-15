(function () {
  'use strict';

  function create({
    $, $$, api, apiErr, opProgressHtml, opRevealProgressIn, opProgressPaint, openLibModal,
    opClaimModal, esc, librarySelection, libSync, loadLibrary, loadStats, loadLibFacets,
    opFetchJson, toast, closeLibModal, state = {},
  }) {
    // 清理缺失: 预览只读; 确认后由后台任务复核、清理记录并（可选）回收残留文件。
    // 进度与结果都放在原弹窗里; 关闭后任务继续, 重开凭会话任务号接回。
    const MISS_TASK_KEY = 'vixiq.miss.task';
    state._missTaskId = '';
    try { state._missTaskId = sessionStorage.getItem(MISS_TASK_KEY) || ''; } catch (e) {}
    state._missTimer = null;
    state._missGen = 0;
    state._missInFlight = false;
    state._missStarting = false;
    state._missStartSeq = 0;
    state._missLast = null;
    state._missRefreshedFor = '';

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
      state._missGen += 1;
      if (state._missTimer) { clearTimeout(state._missTimer); state._missTimer = null; }
      state._missInFlight = false;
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
        + '<button class="btn accent" data-missing-action="missResetToPreview">重新预览</button>'
        + '<button class="btn ghost" data-missing-action="closeLibModal">关闭</button></div>';
      note.innerHTML = html;
      list.innerHTML = '';
      if (task && task.id && state._missRefreshedFor !== task.id) {
        state._missRefreshedFor = task.id;
        try {
          librarySelection.clear();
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
        + '<button class="btn ghost" data-missing-action="missResetToPreview">重新预览</button>'
        + '<button class="btn ghost" data-missing-action="closeLibModal">关闭</button></div>';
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
      if (!force && (state._missStarting || state._missTimer || state._missInFlight)) return;
      if (!state._missTaskId) {
        missSessionSet('');
        missPaintError({ error: '上次清理任务已失效，请重新预览' });
        return;
      }
      const gen = ++state._missGen;
      state._missInFlight = true;
      let d = null;
      try {
        d = await opFetchJson('/api/library/clean-missing/task?id='
                              + encodeURIComponent(state._missTaskId), 5000);
      } catch (e) {
        if (gen !== state._missGen) return;
        state._missInFlight = false;
        if (!missModalAlive()) { stopMissPolling(); return; }
        if (!state._missLast) state._missLast = { status: 'error', stage: '', result: null,
                                      error: '读取清理状态失败：' + (e.message || e) };
        renderMissTask(state._missLast);
        if (!state._missTimer) {
          state._missTimer = setTimeout(() => { state._missTimer = null; loadMissTask(true); }, 1000);
        }
        return;
      }
      if (gen !== state._missGen) return;
      state._missInFlight = false;
      if (!missModalAlive()) { stopMissPolling(); return; }
      if (!d || d.status !== 'ok' || !d.task) {
        missSessionSet('');
        state._missTaskId = '';
        missPaintError({ error: '上次清理任务已失效，请重新预览' });
        stopMissPolling();
        return;
      }
      state._missLast = d.task;
      renderMissTask(d.task);
      if (d.task.status === 'running') startMissPolling();
    }

    function startMissPolling() {
      if (state._missTimer || state._missInFlight) return;
      const gen = ++state._missGen;
      const tick = async () => {
        state._missTimer = null;
        if (gen !== state._missGen) return;
        if (!missModalAlive()) { stopMissPolling(); return; }
        state._missInFlight = true;
        let d = null;
        try {
          d = await opFetchJson('/api/library/clean-missing/task?id='
                                + encodeURIComponent(state._missTaskId), 5000);
        } catch (e) {
          if (gen !== state._missGen) return;
          state._missInFlight = false;
          if (!missModalAlive()) { stopMissPolling(); return; }
          state._missTimer = setTimeout(tick, 1000);   // 保留最后进度, 继续查
          return;
        }
        if (gen !== state._missGen) return;
        state._missInFlight = false;
        if (!missModalAlive()) { stopMissPolling(); return; }
        if (!d || d.status !== 'ok' || !d.task) {
          missSessionSet('');
          state._missTaskId = '';
          missPaintError({ error: '上次清理任务已失效，请重新预览' });
          stopMissPolling();
          return;
        }
        state._missLast = d.task;
        renderMissTask(d.task);
        if (d.task.status === 'running') {
          state._missTimer = setTimeout(tick, 800);
          return;
        }
        stopMissPolling();
      };
      tick();
    }

    async function openMissingPreview() {
      stopMissPolling();
      const gen = state._missGen;
      state._missTaskId = '';
      missSessionSet('');
      state._missLast = null;
      state._missStarting = false;
      state._missingPreview = [];
      openLibModal('🗑️ 清理缺失记录',
        '<div id="miss-preview-progress">'
        + opProgressHtml('miss-preview-flow', {
            mode: 'flow', text: '正在核对缺失作品…' })
        + '</div><div class="hint">正在读取缺失作品…</div>', { lg: true });
      opClaimModal('library-missing');
      const missPreviewAlive = () => {
        const m = $('#lib-modal');
        return gen === state._missGen && !!m && m.style.display !== 'none'
          && m.dataset.opOwner === 'library-missing';
      };
      let r = null;
      try {
        r = await api('/api/library/missing-items');
      } catch (e) {
        if (!missPreviewAlive()) return;
        $('#lib-modal-body').innerHTML =
          `<div class="hint">读取失败：${esc(e.message || '未知错误')}</div>`
          + '<div class="btn-row">'
          + '<button class="btn ghost" data-missing-action="openMissingPreview">重试</button>'
          + '<button class="btn ghost" data-missing-action="closeLibModal">关闭</button></div>';
        return;
      }
      if (!missPreviewAlive()) return;
      const _unusedCatch = (e) => {
        $('#lib-modal-body').innerHTML =
          `<div class="hint">读取失败：${esc(e.message || '未知错误')}</div>`
          + '<div class="btn-row">'
          + '<button class="btn ghost" data-missing-action="openMissingPreview">重试</button>'
          + '<button class="btn ghost" data-missing-action="closeLibModal">关闭</button></div>';
      };
      void _unusedCatch;
      if (r && r.root_available === false) {
        $('#lib-modal-body').innerHTML =
          '<div class="hint">⚠ 图库不可用：磁盘未连接或图库目录无法访问。</div>'
          + '<div class="btn-row">'
          + '<button class="btn ghost" data-missing-action="openMissingPreview">重试</button>'
          + '<button class="btn ghost" data-missing-action="closeLibModal">关闭</button></div>';
        return;
      }
      const err = apiErr(r);
      if (err) {
        $('#lib-modal-body').innerHTML =
          `<div class="hint">读取失败：${esc(err)}</div>`
          + '<div class="btn-row">'
          + '<button class="btn ghost" data-missing-action="openMissingPreview">重试</button>'
          + '<button class="btn ghost" data-missing-action="closeLibModal">关闭</button></div>';
        return;
      }
      const items = (r && r.items) || [];
      state._missingPreview = items;
      if (!items.length) {
        $('#lib-modal-body').innerHTML =
          '<div class="hint">当前没有被判定为「文件缺失」的作品。</div>'
          + '<div class="btn-row"><button class="btn ghost" data-missing-action="closeLibModal">关闭</button></div>';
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
          <label><input type="checkbox" id="miss-clean-all" checked> 全选（${items.length} 个作品）</label>
        </div>
        <ul class="miss-clean-list">${rows}</ul>
        <div class="btn-row">
          <button class="btn danger" data-missing-action="applyMissingCleanup" data-value="false">只清理索引记录</button>
          <button class="btn danger" data-missing-action="applyMissingCleanup" data-value="true">清理索引并回收残留文件</button>
          <button class="btn ghost" data-missing-action="openMissingPreview">重新读取</button>
          <button class="btn ghost" data-missing-action="closeLibModal">取消</button>
        </div>`;
    }

    function missResetToPreview() {
      stopMissPolling();
      state._missTaskId = '';
      missSessionSet('');
      state._missLast = null;
      state._missStarting = false;
      void openMissingPreview();
    }

    async function attachMissTask() {
      missTaskShell('正在读取清理任务…');
      const note = $('#miss-note');
      if (note) note.textContent = '正在读取清理任务…';
      await loadMissTask(true);
    }

    async function openMissingCleanup() {
      if (state._missTaskId) { await attachMissTask(); return; }
      await openMissingPreview();
    }

    function toggleMissingAll(on) {
      $$('.miss-clean-cb').forEach(cb => { cb.checked = !!on; });
    }

    async function applyMissingCleanup(recycleFiles) {
      if (state._missStarting) return;
      const ids = $$('.miss-clean-cb').filter(cb => cb.checked).map(cb => cb.value);
      if (!ids.length) { toast('请先勾选要清理的作品', 'err'); return; }
      const tip = recycleFiles
        ? `清理 ${ids.length} 个缺失作品的索引记录，并把残留文件送进 Windows 回收站（可还原）？\n\n确认后仍会重新核对；文件已恢复的作品会自动跳过。`
        : `只清理 ${ids.length} 个缺失作品的索引记录？\n\n磁盘文件不动；执行前会重新核对，文件已恢复的作品会自动跳过。`;
      if (!confirm(tip)) return;
      if (state._missStarting) return;
      state._missStarting = true;
      const startSeq = ++state._missStartSeq;
      stopMissPolling();
      missSessionSet('');
      state._missTaskId = '';
      state._missLast = null;
      missTaskShell('正在提交清理任务…');
      const note = $('#miss-note');
      if (note) note.textContent = '正在提交清理任务…';
      try {
        const r = await api('/api/library/clean-missing/task', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids, recycle_files: !!recycleFiles }),
        });
        if (startSeq !== state._missStartSeq) return;
        if (r && (r.status === 'busy' || r.busy)) {
          const cur = r.task;
          if (cur && cur.status === 'running') {
            // 异批不能抢占: 接回正在执行的旧任务, 本批未受理
            state._missTaskId = cur.id;
            missSessionSet(state._missTaskId);
            state._missLast = cur;
            renderMissTask(cur);
            startMissPolling();
            toast('已有清理任务在执行，已接回当前任务；本批未开始，可等它完成后再提交', 'err');
          } else {
            state._missLast = { status: 'error', stage: '', result: null,
                          error: r.error || r.message || '已有清理任务在执行，请稍后再试' };
            renderMissTask(state._missLast);
          }
          return;
        }
        const err = apiErr(r);
        if (err || !r || r.status !== 'ok' || !r.task) {
          throw new Error(err || '任务启动失败');
        }
        state._missTaskId = r.task.id;
        missSessionSet(state._missTaskId);
        state._missLast = r.task;
        renderMissTask(r.task);
        if (r.task.status === 'running') startMissPolling();
      } catch (e) {
        if (startSeq !== state._missStartSeq) return;
        stopMissPolling();
        state._missLast = { status: 'error', stage: '', result: null,
                      error: (e.message || String(e)) };
        renderMissTask(state._missLast);
      } finally {
        if (startSeq === state._missStartSeq) state._missStarting = false;
      }
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      $('#lib-modal').addEventListener('change', event => {
        if (event.target.id === 'miss-clean-all') toggleMissingAll(event.target.checked);
      });
      document.addEventListener('click', event => {
        const button = event.target.closest('[data-missing-action]');
        if (!button || button.disabled) return;
        const d = button.dataset;
        switch (d.missingAction) {
          case 'openMissingCleanup': return openMissingCleanup();
          case 'missResetToPreview': return missResetToPreview();
          case 'closeLibModal': return closeLibModal();
          case 'openMissingPreview': return openMissingPreview();
          case 'applyMissingCleanup': return applyMissingCleanup(d.value === 'true');
        }
      });
    }

    return { bind, openMissingCleanup, applyMissingCleanup, missResetToPreview, openMissingPreview,
      missTaskShell, loadMissTask, startMissPolling, stopMissPolling };
  }

  window.VixiqLibraryMissing = { create };
})();
