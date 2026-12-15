(function () {
  'use strict';

  function create({
    $, api, opFetchJson, esc, toast, opProgressHtml, opProgressPaint, opRevealProgressIn,
  }) {
    // ============ 🖼️ 缩略图缓存管理 (设置页) ============
    // 三个操作共用同一条任务状态与设置卡片下方的进度区: 关闭设置页再回来可接回。
    let _thumbsTaskTimer = null;
    let taskSeq = 0, statsSeq = 0;
    let starting = false, polling = false;
    let failures = 0;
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
      const seq = ++statsSeq;
      let d = null;
      try {
        d = await api('/api/thumbs/stats');
        if (seq !== statsSeq) return null;
        if (!d || d.error || d.count == null) throw new Error(d?.error || '统计暂不可用');
      } catch (e) {
        if (seq !== statsSeq) return null;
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

    function stopPolling() {
      clearInterval(_thumbsTaskTimer);
      _thumbsTaskTimer = null;
    }

    function startThumbsTaskPolling() {
      if (_thumbsTaskTimer) return;
      _thumbsTaskStatsTick = 0;
      failures = 0;
      const tick = async () => {
        if (polling || !_thumbsTaskTimer) return;
        polling = true;
        try { await loadThumbsTask(); }
        finally { polling = false; }
      };
      _thumbsTaskTimer = setInterval(tick, 500);
      tick();
    }

    async function loadThumbsTask() {
      if (starting) return;
      const seq = ++taskSeq;
      let task;
      try {
        const r = await opFetchJson('/api/thumbs/task', 15000);
        if (seq !== taskSeq) return;
        task = r?.task;
        if (!task?.state) throw new Error('缺少任务状态');
      } catch (e) {
        if (seq === taskSeq && _thumbsTaskTimer && ++failures >= 3) {
          stopPolling();
          setThumbsButtonsBusy(false);
          const note = $('#thumbs-task-note');
          if (note) note.textContent = '进度读取失败，任务可能仍在运行，请重新打开设置核对';
        }
        return;
      }
      failures = 0;
      paintThumbsTask(task);
      if (task.state === 'running') {
        if (!_thumbsTaskTimer) startThumbsTaskPolling();
        else if (++_thumbsTaskStatsTick % 4 === 0) refreshThumbsStatsOnly();
      } else if (_thumbsTaskTimer) {
        stopPolling();
        await refreshThumbsStatsOnly();
      }
    }

    async function loadThumbsStats() {
      await refreshThumbsStatsOnly();
      await loadThumbsTask();
    }

    async function startThumbsTask(action) {
      if (starting || _thumbsTaskTimer) return;   // 已在跟踪, 不重复启动
      starting = true;
      ++taskSeq;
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
      finally { starting = false; }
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

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      // 缩略图缓存管理 (设置页)
      $('#thumbs-warm-btn').addEventListener('click', warmThumbs);
      $('#thumbs-orphan-btn').addEventListener('click', clearThumbsOrphans);
      $('#thumbs-clear-btn').addEventListener('click', clearThumbs);
    }

    return { bind, loadThumbsStats, loadThumbsTask, startThumbsTask, paintThumbsTask };
  }

  window.VixiqThumbCache = { create };
})();
