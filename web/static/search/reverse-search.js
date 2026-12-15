(function () {
  'use strict';

  function create({
    $, api, esc, safeThumb, toast, getOpState, runWithProgress, opFetchJson,
    renderReverseTasks, renderReverseProgress, beginRun, clearReverseTasks,
    revAdopt, revDiscard, revAdoptRepaint, revUploadRepaint,
  }) {
    // ============ 反搜 ============
    let reverseRunning = false;
    let reversePollTimer = null;

    let readSeq = 0;
    let starting = false;
    let failures = 0;

    function setRunning(active) {
      reverseRunning = active;
      const btn = $('#reverse-run');
      btn.disabled = active;
      btn.textContent = active ? '⏳ 反搜进行中…' : '▶ 反搜全部';
      updateReverseSelCount();
    }

    function schedulePoll() {
      clearTimeout(reversePollTimer);
      reversePollTimer = setTimeout(loadReverseStatus, 1000);
    }

    async function loadReverseStatus() {
      const seq = ++readSeq;
      clearTimeout(reversePollTimer);
      try {
        const r = await opFetchJson('/api/reverse/status', 15000);
        if (seq !== readSeq) return;
        if (!Array.isArray(r?.pending) || typeof r.progress?.running !== 'boolean') {
          throw new Error(r?.error || '反搜状态不可用');
        }
        failures = 0;
        $('#reverse-status').innerHTML =
          `输入目录: <code>${esc(r.scan_dir)}</code> · 待反搜图片: <strong>${r.image_files}</strong> 张`;
        // 待反搜缩略图网格 (图片被移动/读取失败时隐藏, 不显示裂图)
        $('#reverse-pending-count').textContent = r.image_files ? `(${r.image_files})` : '';
        const grid = $('#reverse-pending-grid');
        // 轮询重绘时按相对路径保持勾选状态
        const prev = new Set(Array.from(grid.querySelectorAll('.rev-pick'))
          .filter(cb => cb.checked).map(cb => cb.dataset.rel || cb.dataset.name));
        const hadPrev = grid.dataset.init === '1';
        grid.dataset.init = '1';
        grid.innerHTML = (r.pending || []).length
          ? r.pending.map(p => {
            const checked = !hadPrev || prev.has(p.rel || p.name) ? 'checked' : '';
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
                   data-reverse-thumb>
              <div class="rev-cap" title="${esc(rel)}">${esc(p.name)}</div>
              <div class="rev-cell-ops">
                <button class="btn mini" title="直接把这张加入图库（建自定义作品，标题=文件名）"
                        data-reverse-action="adopt" data-rel="${esc(rel)}">📥 入库</button>
                <button class="btn mini ghost" title="不要这张了：送进 Windows 电脑回收站（可还原）"
                        data-reverse-action="discard" data-rel="${esc(rel)}">🗑️</button>
              </div>
            </div>`; }).join('')
          : '<div class="rev-empty">输入目录为空，点【➕ 添加图片】选择要反搜的图片，或把图片放进上面显示的输入目录</div>';
        updateReverseSelCount();
        // 反搜任务表 (实时进度 + 最终结果, 含图库「进反搜」)
        renderReverseTasks(r);
        // 总进度条
        renderReverseProgress(r.progress);
        // 添加图片是页面内上传任务: 切页回来/刷新收件箱后接回同一进度或结果
        revUploadRepaint();
        // 选中入库是服务器后台任务: 切页/刷新后按会话任务号接回
        revAdoptRepaint();
        if (!starting) {
          const p = r.progress;
          const finished = reverseRunning && !p.running;
          setRunning(p.running);
          if (p.running) schedulePoll();
          else if (finished) {
            if (p.phase === 'error') toast('反搜任务异常: ' + (p.error || '未知'), 'err');
            else if (p.phase === 'done' || p.phase === 'ok') toast('反搜完成 ✓ 请查看结果分区（注意⚠待确认项）', 'ok');
            else toast('反搜已停止，请核对结果', 'warn');
          }
        }
        return r;
      } catch (e) {
        if (seq !== readSeq) return;
        if (reverseRunning && !starting) {
          if (++failures < 3) schedulePoll();
          else {
            setRunning(false);
            toast('暂时无法确认反搜进度，任务可能仍在运行，请重新打开反搜页核对', 'warn');
          }
        }
        $('#reverse-status').textContent = '读取失败: ' + e.message;
      }
    }

    function updateReverseSelCount() {
      const n = document.querySelectorAll('#reverse-pending-grid .rev-pick:checked').length;
      const cnt = $('#reverse-sel-count');
      if (cnt) cnt.textContent = n;
      const btnSel = $('#reverse-run-sel');
      if (btnSel) btnSel.disabled = reverseRunning || n === 0;
      // 批量「入库 / 丢弃」也跟着勾选状态启停 (反搜识别不出来时的出路)
      const bAdopt = $('#reverse-adopt-sel'), bDrop = $('#reverse-drop-sel');
      const adoptRun = getOpState('reverse-adopt');
      const adoptBusy = !!(adoptRun && !adoptRun.settled
                           && adoptRun.state === 'running');
      if (bAdopt) bAdopt.disabled = n === 0 || adoptBusy;
      if (bDrop) bDrop.disabled = n === 0;
      const all = document.querySelectorAll('#reverse-pending-grid .rev-pick');
      const ckAll = $('#reverse-check-all');
      if (ckAll) {
        ckAll.checked = all.length > 0 && all.length === n;
        ckAll.indeterminate = n > 0 && n < all.length;
      }
    }

    // 当前勾选的待反搜文件 (用 rel: 顶层就是文件名, not_found 里的是 "not_found/xxx")
    function revSelectedRels() {
      return Array.from(document.querySelectorAll('#reverse-pending-grid .rev-pick:checked'))
        .map(cb => cb.dataset.rel || cb.dataset.name).filter(Boolean);
    }

    async function startReverse(mode, files, toastMsg) {
      if (reverseRunning) return;
      const names = files || Array.from(document.querySelectorAll('#reverse-pending-grid .rev-pick'))
        .map(cb => cb.dataset.rel || cb.dataset.name).filter(rel => !rel.includes('/'));
      if (!names.length) { toast('输入目录顶层没有可反搜的图片', 'info'); return; }
      starting = true;
      ++readSeq;
      failures = 0;
      setRunning(true);
      try {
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
        const result = await api('/api/reverse/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (result?.status !== 'started') throw new Error(result?.error || '反搜任务未被受理');
        beginRun(names);
        ++readSeq;
        toast(toastMsg || (files ? `已启动：反搜选中的 ${files.length} 张` : '反搜已启动，完成后这里自动显示结果'), 'ok');
        schedulePoll();
      } catch (e) {
        toast('启动失败: ' + e.message, 'err');
        setRunning(false);
        if (e.message) schedulePoll();
      } finally {
        starting = false;
      }
    }

    async function runReverse(onlySelected) {
      const selected = revSelectedRels();
      const files = selected.filter(rel => !rel.includes('/'));
      if (onlySelected && !files.length) {
        toast(selected.length ? '子目录图片请直接入库或丢弃，反搜只处理顶层图片' : '请先勾选要反搜的图片', 'info');
        return;
      }
      if (onlySelected && files.length < selected.length) toast('已跳过子目录图片，仅反搜顶层选中项', 'info');
      await startReverse($('#reverse-mode').value, onlySelected ? files : null);
    }

    function resolveReverseConflict(fileName) {
      return startReverse('id', [fileName], '已启动按文件名 ID 归档：' + fileName);
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      $('#reverse-run').addEventListener('click', () => runReverse(false));
      $('#reverse-run-sel').addEventListener('click', () => runReverse(true));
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
            const complete = r.recycled === r.removed;
            toast(`已送电脑回收站 ${r.recycled} 张` + (complete ? '' : '，部分未回收，请核对待反搜区'), complete ? 'ok' : 'warn');
            void loadReverseStatus();
          },
          onError: (e) => toast('清空失败: ' + e.message, 'err'),
        });
      });
      $('#reverse-clear-result').addEventListener('click', async () => {
        try {
          const result = await api('/api/reverse/clear-result', { method: 'POST' });
          if (!result?.ok) throw new Error(result?.error || '清空失败');
          toast('已清空最近一次反搜结果', 'ok');
          clearReverseTasks();
        } catch (e) { toast('清空失败: ' + e.message, 'err'); }
      });
      // 反搜任务表: 分栏筛选 + 清空 (下载页式任务视图)
      $('#reverse-check-all').addEventListener('change', e => {
        document.querySelectorAll('#reverse-pending-grid .rev-pick')
          .forEach(cb => { cb.checked = e.target.checked; });
        updateReverseSelCount();
      });
      $('#reverse-pending-grid').addEventListener('change', updateReverseSelCount);
      document.addEventListener('click', event => {
        const button = event.target.closest?.('[data-reverse-action]');
        if (!button || button.disabled) return;
        const { reverseAction, rel } = button.dataset;
        if (!rel) return;
        if (reverseAction === 'adopt') return revAdopt([rel]);
        if (reverseAction === 'discard') return revDiscard([rel]);
        if (reverseAction === 'resolve') return resolveReverseConflict(rel);
      });
      document.addEventListener('error', event => {
        if (event.target.matches?.('[data-reverse-thumb]')) event.target.style.visibility = 'hidden';
      }, true);
    }

    return { bind, loadReverseStatus, revSelectedRels };
  }

  window.VixiqReverseSearch = { create };
})();
