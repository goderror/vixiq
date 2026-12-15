(function () {
  'use strict';

  function create({
    $, api, toast, esc, openLibModal, closeLibModal, opClaimModal, opModalMatches,
    opProgressPaint, opProgressHtml, opPollJobStatus, opTrackJob, opModalSeq, opModalSame,
    libSync, loadLibrary, loadStats, loadLibFacets, getIngestAutoPng,
  }) {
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
      const pickSeq = ++_importScanSeq;
      const beforePick = opModalSeq();
      let pick;
      try {
        pick = await api(isFolder ? '/api/library/pick-folder' : '/api/library/pick-files',
                         { method: 'POST' });
      } catch (e) {
        if (pickSeq !== _importScanSeq || beforePick !== opModalSeq()) return;
        toast('无法打开选择框: ' + e.message, 'err'); return;
      }
      if (pickSeq !== _importScanSeq || beforePick !== opModalSeq()) return;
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
      if (!pre || pre.error || pre.status === 'error') { importScanFailed((pre && pre.error) || '扫描失败'); return; }
      if (!pre.total) {
        openLibModal('📁 导入图片',
          '<div class="hint">这里没有可导入的图片。</div>' +
          '<div class="modal-actions"><button class="btn ghost" data-import-action="closeLibModal">关闭</button></div>',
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
          (getIngestAutoPng() ? '· 静态图片将转为 PNG（图库只保留 PNG，原 JPG 不归档）'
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
         <div class="modal-actions"><button class="btn ghost" data-import-action="importCancelScan">取消</button></div>`;
    }

    // 扫描结果回来时确认用户还停留在本次扫描弹窗 (✕/遮罩关闭、或换成了别的弹窗 → 静默丢弃)
    function importScanStillOpen() {
      const modal = $('#lib-modal');
      return !!(modal && modal.style.display !== 'none'
                && modal.dataset.opOwner === 'import-scan'
                && document.getElementById('imp-scan-progress'));
    }

    function importCancelScan() {
      // 扫描请求无法中途取消, 但用户已经关闭弹窗 → 迟到的结果不再弹出确认
      _importScanSeq += 1;
      closeLibModal();
    }

    function importScanFailed(msg) {
      openLibModal('📁 导入图片',
        `<div class="hint err-text">${esc(msg)}</div>` +
        '<div class="modal-actions"><button class="btn ghost" data-import-action="closeLibModal">关闭</button></div>',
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
          : (getIngestAutoPng() ? '正在逐张处理：复制、转为 PNG 并登记入库…'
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
        `<button class="btn accent" data-import-action="importResumeRun" data-value="${jobId}">🔄 继续查询</button>` +
        '<button class="btn ghost" data-import-action="closeLibModal">关闭</button>';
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
        '<button class="btn accent" data-import-action="importRetryPending">🔄 重试本批</button>' +
        '<button class="btn ghost" data-import-action="importResetAndPick">重新选择</button></div>',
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
          '<button class="btn accent" data-import-action="importResetAndPick">🔄 重新选择</button>' +
          '<button class="btn ghost" data-import-action="closeLibModal">关闭</button></div>',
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
          '<div class="modal-actions"><button class="btn ghost" data-import-action="closeLibModal">关闭</button></div>',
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
        '<button class="btn accent" data-import-action="importResetAndPick">🔄 再导入一批</button>' +
        '<button class="btn ghost" data-import-action="closeLibModal">关闭</button></div>';
      openLibModal(partial ? '⚠ 导入完成，部分图片需要处理' : '✅ 导入完成', html, { lg: true });
      opClaimModal('import-result:' + (job.id || ''));
    }

    function importResetAndPick(mode) {
      const m = mode || (_importRun && _importRun.mode)
        || (_importPendingBatch && _importPendingBatch.mode) || 'folder';
      _importRun = null;
      _importPendingBatch = null;
      _importBusyInfo = null;
      importLocalImages(m);
    }

    // 「另一批正在执行」挡下的本批: 用原清单与处理方式重试, 不需要重新选文件
    function importRetryPending() {
      const p = _importPendingBatch;
      if (!p) { importResetAndPick(); return; }
      _importPendingBatch = null;
      _importBusyInfo = null;
      _importRun = null;
      importStartRun(p.body, p.makeCustom, p.confirmTotal, p.mode, p.scanToken, p.source);
    }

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
            `<button class="btn accent" data-import-action="importResetAndPick" data-value="${mode}">🔄 重新选择</button>` +
            '<button class="btn ghost" data-import-action="closeLibModal">关闭</button></div>',
            { lg: true });
          opClaimModal('import-stale');
          return;
        }
        if (start && start.code === 'preview_expired') {
          _importRun = null;
          openLibModal('⚠ 预览已失效',
            `<div class="hint err-text">${esc(start.message || '预览已失效，请重新扫描确认')}</div>` +
            '<div class="modal-actions">' +
            `<button class="btn accent" data-import-action="importResetAndPick" data-value="${mode}">🔄 重新选择</button>` +
            '<button class="btn ghost" data-import-action="closeLibModal">关闭</button></div>',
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
          <div class="hint" style="margin-top:10px">${getIngestAutoPng() ? '静态图片将转为 PNG（图库只保留 PNG，原 JPG 不归档）。' : '保留原始格式入库（不转 PNG，原始字节不变）。'}</div>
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

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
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
      document.addEventListener('click', event => {
        const button = event.target.closest('[data-import-action]');
        if (!button || button.disabled) return;
        const d = button.dataset;
        switch (d.importAction) {
          case 'closeLibModal': return closeLibModal();
          case 'importCancelScan': return importCancelScan();
          case 'importResumeRun': return importResumeRun(d.value);
          case 'importRetryPending': return importRetryPending();
          case 'importResetAndPick': return importResetAndPick(d.value);
        }
      });
    }

    return { bind, importLocalImages, importStartRun, importCancelScan, importRetryPending };
  }

  window.VixiqLibraryImport = { create };
})();
