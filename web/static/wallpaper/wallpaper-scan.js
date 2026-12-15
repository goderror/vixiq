(function () {
  'use strict';

  function create({
    $, api, opFetchJson, esc, toast, opProgressHtml, opRevealProgressIn, opProgressPaint,
    HEALTH_OK_SHOW_MS, wallMergeAfterBackground, wallFilesLoad, managementMenuExpand,
  }) {
    let wfTimer = null;
    let scanSeq = 0;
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

    function wallScanShowTask() {
      if (managementMenuExpand) managementMenuExpand();
      const area = $('#wf-scan-area');
      if (area) area.scrollIntoView({ block: 'center' });
    }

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
          ? '<button class="btn ghost" type="button" data-scan-action="retry">重新查询</button>'
          : '<button class="btn ghost" type="button" data-scan-action="rescan">重新扫描</button>'));
      wallScanButtonsBusy(!!readError);
      wallSyncScanChip();
    }

    async function wallFilesScan(deep) {
      if (WF_SCAN.status === 'scanning') return;
      ++scanSeq;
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
      const seq = ++scanSeq;
      let reading = false;
      if (wfTimer) { clearInterval(wfTimer); wfTimer = null; }
      wallScanResetReveal();
      WF_SCAN.status = 'scanning';
      wallScanButtonsBusy(true);
      wallFilesPaintProgress(WF_SCAN);
      wallSyncScanChip();
      let fails = 0;
      const tick = async () => {
        if (reading || seq !== scanSeq) return;
        reading = true;
        try { await pollOnce(); }
        finally { reading = false; }
      };
      const pollOnce = async () => {
        let s = null;
        try {
          s = await opFetchJson('/api/wallpaper/files/scan/status', 15000);
          if (seq !== scanSeq) return;
        } catch (e) {
          if (seq !== scanSeq) return;
          fails++;
          if (fails >= 3) {
            clearInterval(wfTimer); wfTimer = null;
            WF_SCAN.status = 'read_error';
            WF_SCAN.error = e.message || String(e);
            wallScanFail(WF_SCAN.error, true);
          }
          return;
        }
        if (!s || typeof s.status !== 'string') {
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
      if (WF_SCAN.status === 'scanning') return;
      const seq = ++scanSeq;
      let s = null;
      try {
        s = await opFetchJson('/api/wallpaper/files/scan/status', 15000);
        if (seq !== scanSeq) return;
      } catch (e) {
        if (seq !== scanSeq) return;
        if (WF_SCAN.status === 'scanning' || WF_SCAN.status === 'read_error') {
          WF_SCAN.status = 'read_error';
          WF_SCAN.error = e.message || String(e);
          wallScanFail(WF_SCAN.error, true);
        }
        return;
      }
      if (!s || typeof s.status !== 'string') return;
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

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      $('#wf-scan-btn').addEventListener('click', () => wallFilesScan(false));
      $('#wf-scan-deep-btn').addEventListener('click', () => wallFilesScan(true));
      $('#tab-wallpapers').addEventListener('click', event => {
        const action = event.target.closest?.('[data-scan-action]')?.dataset.scanAction;
        if (action === 'show') return wallScanShowTask();
        if (action === 'retry') return wallFilesPoll();
        if (action === 'rescan') return wallFilesScan(false);
      });
    }

    return { bind, WF_SCAN, wallPaintScanSummary, wallScanResume, wallFilesPoll, wallSyncScanChip };
  }

  window.VixiqWallpaperScan = { create };
})();
