(function () {
  'use strict';

  function create({
    $, esc, api, fmtSize, openLibModal, closeLibModal, toast, loadStats, loadLibrary,
    loadLibFacets, safeThumb, getSafemode,
  }) {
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

    let dbRead = 0;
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
      return `<button class="btn ghost" data-backup-action="bkResumeJob" data-value="${kind}">🔄 查询状态</button>`;
    }

    async function bkResumeJob(kind) {
      const job = _backupJobs[kind];
      if (!job?._resume || job._polling) return;
      if (job.state !== 'unknown' && job.state !== 'retrying') return;
      // 只查询原任务号，避免重新提交备份、恢复或文件切换。
      job.state = 'running';
      job.transient = null;
      await job._resume();
      await job.finish?.();
    }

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
            <button class="btn ghost" ${it.valid ? '' : 'disabled'} data-backup-action="compareDbBackup" data-value="${esc(it.name)}">🔀 对比/恢复</button>
            <button class="btn ghost" id="dbk-save-${idx}" data-backup-action="saveAsDbBackup" data-value="${esc(it.name)}">📤 另存为</button>
            <button class="btn danger" data-backup-action="deleteDbBackup" data-value="${esc(it.name)}">🗑️ 删除</button>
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
      const rows = items.map((it, index) => `
          <tr>
            <td style="white-space:nowrap">${esc(it.artwork_id || '?')}${it.page_num != null ? '_p' + it.page_num : ''}</td>
            <td class="w-path" title="${esc(it.orig_rel)}">${esc(it.orig_name)}</td>
            <td style="white-space:nowrap">${it.kind === 'version'
              ? `切换前版本${it.version ? ' · ' + fmtBakVersion(it.version) : ''}` : '旧 .bak'}</td>
            <td style="white-space:nowrap">${fmtSize(it.size)}</td>
            <td style="white-space:nowrap">${it.mtime ? new Date(it.mtime * 1000).toLocaleString('zh-CN') : ''}</td>
            <td style="white-space:nowrap">
              <button class="btn ghost" data-backup-action="compareBackup" data-index="${index}">🔀 对比</button>
              <button class="btn ghost" data-backup-action="restoreBackup" data-value="${esc(it.rel)}">↩ 切换</button>
              <button class="btn danger" data-backup-action="deleteBackup" data-value="${esc(it.rel)}">🗑️ 删除</button>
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
          <button class="btn accent" id="dbk-backup-btn" data-backup-action="doBackup"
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
            <button class="btn ghost" data-backup-action="openBackupCenter">重试</button></div>`;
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
            <button class="btn ghost" data-backup-action="openBackupCenter">重试</button></div>`;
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
          actions: '<button class="btn ghost" data-backup-action="bkReloadDbList">刷新备份列表</button>' });
      } else {
        const fidx = Number.isInteger(j.failed_index) ? j.failed_index : idx;
        bkRenderProgress(host, { mode: 'segments', stages, stageIndex: fidx,
          failedIndex: fidx, running: false, kind: 'err',
          text: `备份失败${j.error_stage ? '（' + j.error_stage + '）' : ''}：${j.error || '未知错误'}`,
          actions: '<button class="btn ghost" data-backup-action="doBackup">重试</button>' });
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
          actions: snap ? `<button class="btn ghost" data-backup-action="bkLocateSnapshot" data-value="${esc(snap)}">定位恢复前快照</button>` : '' });
      } else if (j.state === 'unknown') {
        bkRenderProgress(host, { mode: 'segments', stages, stageIndex: idx,
          running: false, text: '数据库恢复状态未知', note,
          actions: bkUnknownActions('restore') });
      } else if (j.state === 'ok') {
        bkRenderProgress(host, { mode: 'segments', stages, stageIndex: stages.length,
          kind: 'ok', text: '上次数据库恢复已完成',
          actions: snap ? `<button class="btn ghost" data-backup-action="bkLocateSnapshot" data-value="${esc(snap)}">定位恢复前快照</button>` : '' });
      } else {
        const rolled = j.rolled_back;
        const fidx = Number.isInteger(j.failed_index) ? j.failed_index : idx;
        bkRenderProgress(host, { mode: 'segments', stages, stageIndex: fidx,
          failedIndex: fidx, running: false, kind: 'err',
          text: rolled ? '上次数据库恢复失败，已回滚'
            : `上次数据库恢复未完成（${j.error_stage || j.stage || '失败'}）：${j.error || ''}`,
          note,
          actions: snap
            ? `<button class="btn ghost" data-backup-action="bkLocateSnapshot" data-value="${esc(snap)}">查看恢复前快照</button>` : '' });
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

    function bkLocateSnapshot(name) {
      if (!name) { openBackupCenter(); return; }
      openBackupCenter({ highlight: name });
    }

    async function bkReloadDbList() {
      if (_backupView.mode !== 'center') return;
      const request = ++dbRead;
      try {
        const data = await api('/api/library/db-backups');
        if (request !== dbRead) return;
        _backupCenter.db = data || {};
        _backupCenter.dbErr = '';
      } catch (e) {
        if (request !== dbRead) return;
        _backupCenter.dbErr = e.message || '读取失败';
      }
      _backupCenter.dbDone = true;
      bkAfterCenterLoad();
    }

    async function openBackupCenter(opts) {
      opts = opts || {};
      const seq = ++_backupCenter.seq;
      const request = ++dbRead;
      _backupView = { mode: 'center', name: '',
                      highlight: opts.highlight != null ? opts.highlight : '' };
      _backupCenter = { seq, db: null, img: null, dbDone: false, imgDone: false,
                        dbErr: '', imgErr: '', timer: null };
      openLibModal('💾 备份与恢复', `
        <div id="dbk-open-progress"></div>
        <div id="dbk-restore-banner"></div>
        <div id="dbk-db-section"><div class="hint">正在读取数据库备份…</div></div>
        <div id="dbk-img-section"><div class="hint">正在读取原图旧版本…</div></div>
        <div class="btn-row"><button class="btn ghost" data-backup-action="closeLibModal">关闭</button></div>`,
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
          if (seq !== _backupCenter.seq || (prefix === 'db' && request !== dbRead)) return;
          _backupCenter[prefix] = r || {};
        } catch (e) {
          if (seq !== _backupCenter.seq || (prefix === 'db' && request !== dbRead)) return;
          _backupCenter[prefix + 'Err'] = e.message || '读取失败';
        } finally {
          if (seq !== _backupCenter.seq || (prefix === 'db' && request !== dbRead)) return;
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

    async function doBackup() {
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
      if (job.state === 'unknown') job.finish = finish;
      await finish();

      async function finish() {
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
      }
    }

    // DB 对比: 当前库 vs 备份 (同 ID 的页/信息/标签也计入); 确认令牌绑定预览状态
    async function compareDbBackup(name) {
      if (bkJobActive(_backupJobs.compare) && _backupJobs.compare.name === name) {
        bkResumeJob('compare');
        return;
      }
      const seq = ++_backupCenter.seq;
      ++dbRead;
      _backupView = { mode: 'compare', name, highlight: '' };
      openLibModal('🔀 对比数据库备份 · ' + name, `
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
    }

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
          <button class="btn ghost" data-backup-action="openBackupCenter">‹ 返回备份与恢复</button>
          <button class="btn accent" id="dbk-restore-btn" data-backup-action="restoreDbBackup" data-value="${esc(name)}" data-token="${esc(r.preview_token || '')}" data-loss="${!!loss}">💾 确认恢复</button>
          <button class="btn ghost" data-backup-action="closeLibModal">关闭</button>
        </div>`;
      const host = $('#dbk-compare-body');
      if (host) host.innerHTML = body;
    }

    function bkRenderCompareError(name, st) {
      const body = `<div class="hint">所选备份：<code>${esc(name)}</code><br>
        失败阶段：${esc(st.error_stage || st.stage || '对比')}<br>
        ${esc(st.error || '对比失败')}</div>
        <div class="btn-row">
          <button class="btn accent" data-backup-action="compareDbBackup" data-value="${esc(name)}">🔄 重新对比预览</button>
          <button class="btn ghost" data-backup-action="openBackupCenter">‹ 返回备份与恢复</button>
          <button class="btn ghost" data-backup-action="closeLibModal">关闭</button>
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
            ? `<button class="btn ghost" data-backup-action="bkLocateSnapshot" data-value="${esc(j.snapshot)}">📍 定位恢复前快照</button>` : '' });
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
            ? `<button class="btn ghost" data-backup-action="bkLocateSnapshot" data-value="${esc(j.snapshot)}">📍 定位恢复前快照</button>` : '' });
      }
    }

    async function restoreDbBackup(name, acceptLoss, token) {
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
      if (job.state === 'unknown') job.finish = finish;
      await finish();

      async function finish() {
        clearTimeout(showTimer);
        if (host && (job.shown || job.state !== 'ok')) {
          host.style.display = ''; bkRenderRestoreProgress();
        }
        if (job.state === 'ok') {
          const r = job.result || {};
          loadStats(); loadLibrary(); loadLibFacets();
          const actions = $('#dbk-restore-actions');
          if (actions) {
            actions.innerHTML = `<button class="btn ghost" data-backup-action="bkLocateSnapshot" data-value="${esc(r.snapshot || '')}">📍 定位恢复前快照</button>
              <button class="btn ghost" data-backup-action="closeLibModal">关闭</button>`;
          }
          toast('已恢复数据库；恢复前快照：' + (r.snapshot || '已保存'), 'ok');
        } else if (job.state === 'unknown') {
          const actions = $('#dbk-restore-actions');
          if (actions) {
            actions.innerHTML = `<button class="btn accent" data-backup-action="bkResumeJob" data-value="restore">🔄 查询状态</button>
              <button class="btn ghost" data-backup-action="openBackupCenter">‹ 返回备份与恢复</button>
              <button class="btn ghost" data-backup-action="closeLibModal">关闭</button>`;
          }
        } else {
          const actions = $('#dbk-restore-actions');
          if (actions) {
            const retry = job.error_stage === '确认已失效'
              ? `<button class="btn accent" data-backup-action="compareDbBackup" data-value="${esc(name)}">🔄 重新对比预览</button>` : '';
            actions.innerHTML = `${retry}
              <button class="btn ghost" data-backup-action="openBackupCenter">‹ 返回备份与恢复</button>
              <button class="btn ghost" data-backup-action="closeLibModal">关闭</button>`;
          }
          if (!host) toast('数据库恢复失败：' + (job.error || '未知错误'), 'err');
        }
      }
    }

    async function saveAsDbBackup(name) {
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
      if (job.state === 'unknown') job.finish = finish;
      await finish();

      async function finish() {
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
      }
    }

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

    // 对比视图: 左=旧备份(.bak), 右=当前文件; 看完可恢复或删除。
    // 安全模式: 只有「可靠归属 + 明确全年龄」才加载真实图片; R18 / 分级未知 /
    // 归属无法确认一律用占位图 —— 在产生图片请求前就判定, 不把真实 URL 交给 <img>。
    function compareBackup(it) {
      const oldUrl = safeThumb('/api/library/backup-img?rel=' + encodeURIComponent(it.rel), it);
      const newUrl = safeThumb('/api/local-img?p=' + encodeURIComponent(it.orig_rel), it);
      const masked = getSafemode() && !(it && it.is_r18 === 0);
      const stamp = it.mtime ? new Date(it.mtime * 1000).toLocaleString('zh-CN') : '';
      openLibModal('🔀 对比备份 · ' + it.orig_name,
        `<div class="bk-compare">
           <div class="bk-side">
             <div class="bk-label">🕒 所选旧版本${it.kind === 'version'
               ? '（切换前保留 · ' + esc(fmtBakVersion(it.version)) + '）' : '（.bak）'}</div>
             <img class="bk-img" src="${oldUrl}" alt="旧版本" data-backup-error="旧版本不可读">
           </div>
           <div class="bk-side">
             <div class="bk-label">📄 当前文件</div>
             <img class="bk-img" src="${newUrl}" alt="当前" data-backup-error="当前文件缺失">
           </div>
         </div>
         <div class="hint">${esc(it.orig_name)} · ${fmtSize(it.size)}${stamp ? ' · ' + stamp : ''}${masked ? ' · 安全模式：R18 或分级未知，已用占位图；文件名/大小/时间仍可查看。' : ''}</div>
         <div id="bak-switch-progress"></div>
         <div class="btn-row" id="bak-switch-actions">
           <button class="btn ghost" data-backup-action="openBackupCenter">‹ 返回备份与恢复</button>
           <button class="btn accent" id="bak-switch-btn" data-backup-action="restoreBackup" data-value="${esc(it.rel)}">↩ 切换到此版本</button>
           <button class="btn danger" data-backup-action="deleteBackup" data-value="${esc(it.rel)}">🗑️ 删除此版本</button>
           <button class="btn ghost" data-backup-action="closeLibModal">关闭</button>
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
      if (job.state === 'unknown') job.finish = finish;
      await finish();

      async function finish() {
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
    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      $('#lib-backup')?.addEventListener('click', () => openBackupCenter());
      document.addEventListener('error', event => {
        const img = event.target;
        if (!img?.dataset?.backupError) return;
        const hint = document.createElement('div');
        hint.className = 'hint';
        hint.textContent = img.dataset.backupError;
        img.replaceWith(hint);
      }, true);
      document.addEventListener('click', event => {
        const button = event.target.closest?.('[data-backup-action]');
        if (!button || button.disabled) return;
        const d = button.dataset;
        switch (d.backupAction) {
          case 'bkLocateSnapshot': return bkLocateSnapshot(d.value);
          case 'bkReloadDbList': return bkReloadDbList();
          case 'bkResumeJob': return bkResumeJob(d.value);
          case 'closeLibModal': return closeLibModal();
          case 'compareDbBackup': return compareDbBackup(d.value);
          case 'deleteBackup': return deleteBackup(d.value);
          case 'deleteDbBackup': return deleteDbBackup(d.value);
          case 'doBackup': return doBackup();
          case 'openBackupCenter': return openBackupCenter();
          case 'restoreBackup': return restoreBackup(d.value);
          case 'saveAsDbBackup': return saveAsDbBackup(d.value);
          case 'compareBackup': {
            const item = _backupCenter.img?.items?.[Number(d.index)];
            if (item) compareBackup(item);
            return;
          }
          case 'restoreDbBackup':
            return restoreDbBackup(d.value, d.loss === 'true' && !!$('#db-accept-loss')?.checked, d.token);
        }
      });
    }

    function refreshBackups() {
      if (_backupView.mode !== 'center' || !$('#dbk-db-section')) return;
      if ($('#lib-modal')?.style.display === 'flex') return bkReloadDbList();
    }

    return { bind, openBackupCenter, refreshBackups };
  }

  window.VixiqBackupCenter = { create };
})();
