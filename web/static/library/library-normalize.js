(function () {
  'use strict';

  function create({
    $, api, toast, esc, fmtSize, opProgressHtml, opProgressPaint, opTrackJob, opModalMatches,
    openLibModal, opClaimModal, opModalSeq, opModalSame, libSync, loadLibrary, loadStats,
    loadLibFacets, closeLibModal, getSyncResult, state = {},
  }) {
    let ingestAutoPng = false;       // 入库时自动转为 PNG (从 /api/ingest 加载, 默认关闭)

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

    // 4B-3: 同步发现的手动 JPG/WEBP/BMP/TIF → 预览确认后转 PNG
    // 批量转 PNG 设计稿第五节: 初步核对用流动, 逐张预览/执行按真实张数计数。
    state._normPreview = null;   // {id,state,stage,done,total,result}; 启动等待时暂无 id
    state._normApply = null;     // 执行任务; 关闭弹窗后从原入口接回
    state._normPreviewStart = null;  // 预览启动等待器 {seq}: 重开入口接回同一次等待
    state._normApplyStart = null;    // 执行启动等待器 {seq}
    state._normApplyPending = null;  // 被「另一批执行中」挡下的本批 {items,recycle,total,overlap}
    state._normApplyBusyInfo = null; // {message,overlap}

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
          if (!state._normPreview || state._normPreview.id !== jobId) return;
          state._normPreview = { ...j };
          if (opModalMatches(owner)) normalizePreviewPaint(state._normPreview);
        },
        onDone: j => {
          if (!state._normPreview || state._normPreview.id !== jobId) return;
          state._normPreview = { ...j };
          if (opModalMatches(owner)) normalizePreviewShow(j.result || {});
        },
        onError: e => {
          if (!state._normPreview || state._normPreview.id !== jobId) return;
          if (e.job) {
            state._normPreview = { ...e.job, state: 'error' };
            if (opModalMatches(owner)) normalizePreviewShowError();
            return;
          }
          state._normPreview = { ...state._normPreview, pollError: e.message };
          if (opModalMatches(owner)) normalizePreviewPaint(state._normPreview);
        },
      });
    }

    function normalizePreviewShowError() {
      // 终态失败从原入口接回: 只展示上次原因, 用户点重试才发新请求
      const j = state._normPreview || {};
      openLibModal('⚠ 预览失败', `
        <div class="hint err-text">${esc(j.error || '上次预览失败')}</div>
        <div class="hint">这是上一次任务的结果，点「重试预览」才会重新发送请求。</div>
        <div class="modal-actions">
          <button class="btn accent" data-normalize-action="normalizePreviewRetry">🔄 重试预览</button>
          <button class="btn ghost" data-normalize-action="closeLibModal">关闭</button>
        </div>`, { lg: true });
      opClaimModal('normalize-preview-error');
    }

    function normalizePreviewRetry() {
      state._normPreview = null;
      normalizePreviewStart();
    }

    function normalizePreviewResume() {
      const j = state._normPreview;
      if (!j || !j.id) { normalizePreviewResumeStarting(); return; }
      openLibModal('🖼️ 转为 PNG',
        normalizePreviewProgressHtml() +
        '<div class="modal-actions"><button class="btn ghost" data-normalize-action="closeLibModal">关闭</button></div>',
        { lg: true });
      opClaimModal(normalizePreviewOwner(j.id));
      normalizePreviewPaint(j);
      normalizePreviewWatch(j.id);
    }

    function normalizePreviewResumeStarting() {
      // 启动请求还在等任务号: 接回同一次等待, 重复点击不再 POST
      openLibModal('🖼️ 转为 PNG',
        normalizePreviewProgressHtml() +
        '<div class="modal-actions"><button class="btn ghost" data-normalize-action="closeLibModal">关闭</button></div>',
        { lg: true });
      opClaimModal('normalize-preview-start');
      if (state._normPreviewStart) state._normPreviewStart.seq = opModalSeq();
      normalizePreviewPaint(state._normPreview || { state: 'running' });
    }

    async function normalizePreviewStart() {
      if (state._normPreviewStart) { normalizePreviewResumeStarting(); return; }
      state._normPreview = { state: 'running', starting: true,
                       stage: '核对候选格式与冲突', done: 0, total: 0 };
      openLibModal('🖼️ 转为 PNG',
        normalizePreviewProgressHtml() +
        '<div class="modal-actions"><button class="btn ghost" data-normalize-action="closeLibModal">取消</button></div>',
        { lg: true });
      opClaimModal('normalize-preview-start');
      const seq = opModalSeq();
      const waiter = { seq: 0 };     // 重开入口会把当前弹窗实例号绑定到这里
      state._normPreviewStart = waiter;
      opProgressPaint('norm-preview-flow', {
        mode: 'flow', stage: '正在核对候选格式与冲突' });
      let start = null;
      try {
        start = await api('/api/library/normalize-pending/preview/job', { method: 'POST' });
      } catch (e) {
        if (state._normPreviewStart === waiter) state._normPreviewStart = null;
        state._normPreview = { state: 'error', error: '预览失败：' + e.message };
        if (opModalSame(waiter.seq || seq)) normalizePreviewShowError();
        return;
      }
      if (state._normPreviewStart === waiter) state._normPreviewStart = null;
      const waitSeq = waiter.seq || seq;
      const same = opModalSame(waitSeq);
      if (!start || start.status !== 'ok' || !start.job_id) {
        state._normPreview = { state: 'error',
                         error: '预览失败：'
                           + ((start && (start.error || start.message)) || '未知错误') };
        if (same) normalizePreviewShowError();
        return;
      }
      state._normPreview = { id: start.job_id, state: 'running',
                       stage: '核对候选格式与冲突', done: 0,
                       total: Number(start.total || 0) };
      // 迟到回包只保存任务状态并从入口接回, 不接管用户后来打开的弹窗
      if (same) opClaimModal(normalizePreviewOwner(start.job_id));
      normalizePreviewWatch(start.job_id);
    }

    function openNormalizePreview() {
      // 重新进入入口: 执行中 / 预览中 / 待重试 / 最近结果 分别接回
      if (state._normApply && state._normApply.state === 'running') { normalizeApplyResume(); return; }
      if (state._normPreview && state._normPreview.state === 'running') {
        if (state._normPreview.id) normalizePreviewResume();
        else normalizePreviewResumeStarting();
        return;
      }
      if (state._normApplyPending) { normalizeApplyShowBusy(); return; }
      if (state._normApply && state._normApply.state === 'error') { normalizeApplyShowError(); return; }
      if (state._normPreview && state._normPreview.state === 'error') { normalizePreviewShowError(); return; }
      if (state._normPreview && state._normPreview.state === 'done' && state._normPreview.result) {
        normalizePreviewShow(state._normPreview.result); return;
      }
      if (state._normApply && state._normApply.state === 'done' && state._normApply.result) {
        normalizeApplyShowResult(state._normApply.result, true); return;
      }
      normalizePreviewStart();
    }

    function normalizePreviewShow(r) {
      const items = r.items || [];
      const ready = items.filter(x => x.preview_id);
      const conflicts = items.filter(x => x.status === 'conflict' || x.target_exists);
      const errors = items.filter(x => x.status === 'error');
      const chosen = items.filter(x => x.status === 'chosen');
      state._normalizePreview = { ready };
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
      const _autoN = Number((getSyncResult() || {}).auto_png_converted) || 0;
      const _autoErr = ((getSyncResult() || {}).auto_png_errors || []);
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
          <button class="btn accent" id="norm-apply-btn" ${ready.length ? '' : 'disabled'} data-normalize-action="applyNormalizePending">确认转为 PNG${ready.length ? '（' + ready.length + '）' : ''}</button>
          <button class="btn ghost" data-normalize-action="normalizeRestartPreview">重新预览</button>
          <button class="btn ghost" data-normalize-action="closeLibModal">取消</button>
        </div>
      `, { lg: true });
      opClaimModal(state._normPreview && state._normPreview.id
        ? normalizePreviewOwner(state._normPreview.id) : 'normalize-preview-result');
    }

    function normalizeApplyProgressHtml(done, total) {
      return opProgressHtml('norm-apply-count', {
        mode: 'count', label: '执行转换',
        text: `已处理 ${Number(done || 0)}／${Number(total || 0)} 张` });
    }

    async function applyNormalizePending() {
      const st = state._normalizePreview;
      if (!st || !st.ready.length) return;
      if (state._normApply && state._normApply.state === 'running') {
        normalizeApplyResume(); return;
      }
      if (state._normApplyStart) { normalizeApplyResume(); return; }
      const btn = document.getElementById('norm-apply-btn');
      if (btn) { btn.disabled = true; btn.textContent = '转换中…'; }
      const recycleEl = document.getElementById('norm-recycle-old');
      const recycle = !recycleEl || recycleEl.checked;
      return normalizeApplyStart(
        st.ready.map(x => ({ preview_id: x.preview_id, path: x.path })),
        recycle, st.ready.length);
    }

    async function normalizeApplyStart(items, recycle, total) {
      if (state._normApplyStart) { normalizeApplyResume(); return; }
      total = Number(total || items.length || 0);
      state._normApply = { state: 'running', starting: true, done: 0, total,
                     stage: '执行转换' };
      openLibModal('🖼️ 转为 PNG',
        '<div class="hint">正在启动转换任务…</div>' +
        normalizeApplyProgressHtml(0, total) +
        '<div class="modal-actions"><button class="btn ghost" data-normalize-action="closeLibModal">关闭</button></div>',
        { lg: true });
      opClaimModal('normalize-apply-start');
      const seq = opModalSeq();
      const waiter = { seq: 0 };     // 重开入口会把当前弹窗实例号绑定到这里
      state._normApplyStart = waiter;
      normalizeApplyPaint(state._normApply);
      let start = null;
      try {
        start = await api('/api/library/normalize-pending/apply/job', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ items, recycle_old: recycle }),
        });
      } catch (e) {
        if (state._normApplyStart === waiter) state._normApplyStart = null;
        state._normApply = { state: 'error', error: '转换失败：' + e.message,
                       retry: { items, recycle, total } };
        if (opModalSame(waiter.seq || seq)) normalizeApplyShowError();
        return;
      }
      if (state._normApplyStart === waiter) state._normApplyStart = null;
      const waitSeq = waiter.seq || seq;
      const same = opModalSame(waitSeq);
      if (start && start.busy) {
        // 另一批正在执行: 本批尚未开始, 保留清单与选项供稍后重试
        state._normApply = null;
        state._normApplyPending = { items, recycle, total,
                              overlap: !!start.overlap };
        state._normApplyBusyInfo = {
          message: start.message || '已有另一批转换正在执行',
          overlap: !!start.overlap,
        };
        if (same) normalizeApplyShowBusy();
        return;
      }
      if (!start || start.status !== 'ok' || !start.job_id) {
        const msg = (start && (start.error || start.message)) || '未知错误';
        state._normApply = { state: 'error', error: '转换失败：' + msg,
                       retry: { items, recycle, total } };
        if (same) normalizeApplyShowError();
        return;
      }
      state._normApply = { id: start.job_id, state: 'running', done: 0,
                     total: Number(start.total || total || items.length),
                     stage: '执行转换' };
      state._normPreview = null;   // 预览令牌已被本次执行消费, 入口再进时重新预览
      // 迟到回包只保存任务状态并继续跟踪, 不认领用户后来打开的弹窗
      if (same) opClaimModal(normalizeApplyOwner(start.job_id));
      normalizeApplyWatch(start.job_id);
    }

    function normalizeApplyShowBusy() {
      const info = state._normApplyBusyInfo || {};
      const p = state._normApplyPending;
      const canRetry = !!(p && !info.overlap);
      openLibModal('⚠ 另一批转换正在执行', `
        <div class="hint err-text">${esc(info.message || '已有另一批转换正在执行')}</div>
        <div class="hint">${canRetry
          ? '本批尚未开始。等那一批完成后可点「重试本批」，不用重新预览。'
          : '本批与正在执行的任务共用同一份预览，等它完成后请重新预览再确认。'}</div>
        <div class="modal-actions">
          ${canRetry ? '<button class="btn accent" data-normalize-action="normalizeApplyRetryPending">🔄 重试本批</button>' : ''}
          <button class="btn ${canRetry ? 'ghost' : 'accent'}" data-normalize-action="normalizeRestartPreview">重新预览</button>
          <button class="btn ghost" data-normalize-action="closeLibModal">关闭</button>
        </div>`, { lg: true });
      opClaimModal('normalize-apply-busy');
    }

    function normalizeApplyShowError() {
      // 终态失败从原入口接回: 展示上次原因, 用户点重试/重新预览才发新请求
      const j = state._normApply || {};
      const r = j.retry;
      const canRetry = !!(r && r.items && r.items.length);
      openLibModal('⚠ 转换失败', `
        <div class="hint err-text">${esc(j.error || '上次转换失败')}</div>
        <div class="hint">这是上一次任务的结果，点「重试转换」或「重新预览」后才会重新发送请求。</div>
        <div class="modal-actions">
          ${canRetry ? '<button class="btn accent" data-normalize-action="normalizeApplyRetryFailed">🔄 重试转换</button>' : ''}
          <button class="btn ${canRetry ? 'ghost' : 'accent'}" data-normalize-action="normalizeRestartPreview">重新预览</button>
          <button class="btn ghost" data-normalize-action="closeLibModal">关闭</button>
        </div>`, { lg: true });
      opClaimModal('normalize-apply-error');
    }

    function normalizeApplyRetryFailed() {
      const r = state._normApply && state._normApply.retry;
      if (!r || !r.items || !r.items.length) { normalizeRestartPreview(); return; }
      state._normApply = null;
      normalizeApplyStart(r.items, r.recycle, r.total);
    }

    function normalizeApplyRetryPending() {
      const p = state._normApplyPending;
      if (!p) { openNormalizePreview(); return; }
      state._normApplyPending = null;
      state._normApplyBusyInfo = null;
      state._normApply = null;
      normalizeApplyStart(p.items, p.recycle, p.total);
    }

    // 结果页/计划页的「重新预览」: 清掉最近结果, 从入口重新核对候选
    function normalizeRestartPreview() {
      state._normApply = null;
      state._normPreview = null;
      state._normApplyPending = null;
      state._normApplyBusyInfo = null;
      normalizePreviewStart();
    }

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
      if (!state._normApply || !state._normApply.id) { normalizeApplyResumeStarting(); return; }
      const j = state._normApply;
      openLibModal('🖼️ 转为 PNG',
        '<div class="hint">正在执行转换，分母为本次确认转换的数量。</div>' +
        normalizeApplyProgressHtml(j.done, j.total) +
        '<div class="modal-actions"><button class="btn ghost" data-normalize-action="closeLibModal">关闭</button></div>',
        { lg: true });
      opClaimModal(normalizeApplyOwner(j.id));
      normalizeApplyPaint(j);
      normalizeApplyWatch(j.id);
    }

    function normalizeApplyResumeStarting() {
      const j = state._normApply || { state: 'running', done: 0, total: 0 };
      openLibModal('🖼️ 转为 PNG',
        '<div class="hint">正在启动转换任务…</div>' +
        normalizeApplyProgressHtml(j.done, j.total) +
        '<div class="modal-actions"><button class="btn ghost" data-normalize-action="closeLibModal">关闭</button></div>',
        { lg: true });
      opClaimModal('normalize-apply-start');
      if (state._normApplyStart) state._normApplyStart.seq = opModalSeq();
      normalizeApplyPaint(j);
    }

    function normalizeApplyWatch(jobId) {
      const owner = normalizeApplyOwner(jobId);
      return opTrackJob('normalize-apply', jobId, {
        url: '/api/library/normalize-pending/apply/job',
        errorText: '转换失败', timeoutText: '转换超时',
        onState: j => {
          if (!state._normApply || state._normApply.id !== jobId) return;
          state._normApply = { ...j };
          if (opModalMatches(owner)) normalizeApplyPaint(state._normApply);
        },
        onDone: async j => {
          if (!state._normApply || state._normApply.id !== jobId) return;
          const modalSeq = opModalSeq();
          const shown = opModalMatches(owner);
          state._normApply = { ...j, state: 'done', result: j.result || {} };
          if (shown) {
            normalizeApplyPaint(state._normApply);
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
          if (!state._normApply || state._normApply.id !== jobId) return;
          if (e.job) {
            state._normApply = { ...e.job, state: 'error' };
            if (opModalMatches(owner)) normalizeApplyShowError();
            return;
          }
          state._normApply = { ...state._normApply, pollError: e.message };
          if (opModalMatches(owner)) {
            const el = document.querySelector('#lib-modal .modal-actions');
            if (el) el.innerHTML =
              `<button class="btn accent" data-normalize-action="normalizeApplyResume">🔄 继续查询</button>` +
              '<button class="btn ghost" data-normalize-action="closeLibModal">关闭</button>';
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
          <button class="btn accent" data-normalize-action="normalizeRestartPreview">重新预览</button>
          <button class="btn ghost" data-normalize-action="closeLibModal">关闭</button>
        </div>
      `, { lg: true });
      opClaimModal('normalize-apply-result');
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      // 入库格式 (设置页): 入库时自动转为 PNG
      const _ingestToggle = $('#ingest-auto-png-toggle');
      if (_ingestToggle) _ingestToggle.addEventListener('click', toggleIngestFormat);
      document.addEventListener('click', event => {
        const button = event.target.closest('[data-normalize-action]');
        if (!button || button.disabled) return;
        const d = button.dataset;
        switch (d.normalizeAction) {
          case 'normalizePreviewRetry': return normalizePreviewRetry();
          case 'closeLibModal': return closeLibModal();
          case 'applyNormalizePending': return applyNormalizePending();
          case 'normalizeRestartPreview': return normalizeRestartPreview();
          case 'normalizeApplyRetryPending': return normalizeApplyRetryPending();
          case 'normalizeApplyRetryFailed': return normalizeApplyRetryFailed();
          case 'normalizeApplyResume': return normalizeApplyResume();
        }
      });
    }

    return { bind, loadIngestFormat, getIngestAutoPng: () => ingestAutoPng, openNormalizePreview,
      normalizePreviewStart, normalizePreviewRetry, applyNormalizePending, normalizeApplyRetryPending,
      normalizeApplyRetryFailed, normalizeApplyShowResult };
  }

  window.VixiqLibraryNormalize = { create };
})();
