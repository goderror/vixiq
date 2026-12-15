(function () {
  'use strict';

  function create({
    $, api, esc, opFetchJson, revDropFromRun, toast, loadReverseStatus, loadLibrary,
    loadStats, loadLibFacets, loadTrashBadge, runWithProgress, repaintOp, getOpState,
    opSessionGet, resumeOp, revSelectedRels,
  }) {
    // 📥 手动入库: 批量按钮走共用后台任务; 行内单张仍走旧同步接口
    function revAdoptResultHtml(res) {
      res = res || {};
      const imported = Array.isArray(res.imported) ? res.imported : [];
      const skipped = Array.isArray(res.skipped) ? res.skipped : [];
      const failed = Array.isArray(res.failed) ? res.failed : [];
      const conv = Array.isArray(res.convert_failed) ? res.convert_failed : [];
      const kept = Array.isArray(res.kept_items) ? res.kept_items : [];
      const keptN = Number(res.source_kept || 0);
      let html = `<div>${esc(`已入库 ${imported.length} 张 · 跳过 ${skipped.length} 张 · 失败 ${failed.length} 张`)}</div>`;
      if (keptN) {
        html += `<div>已入库 ${keptN} 张，收件箱原件仍在（可稍后重试移走）</div>`;
        if (kept.length) {
          html += '<ul>' + kept.slice(0, 5).map(x =>
            `<li><code>${esc(x.file || '')}</code> ${esc(x.reason || '')}</li>`).join('') + '</ul>';
        }
      }
      if (conv.length) {
        html += `<div>${conv.length} 张转换失败，已按原格式入库`
          + `（${esc(conv[0].reason || '')}）</div>`;
      }
      if (skipped.length) {
        html += '<div class="hint">跳过：</div><ul>' + skipped.slice(0, 5).map(x =>
          `<li><code>${esc(x.file || '')}</code> ${esc(x.reason || '')}</li>`).join('') + '</ul>'
          + (skipped.length > 5 ? `<div class="hint">等 ${skipped.length} 张</div>` : '');
      }
      if (failed.length) {
        html += '<div class="hint">失败：</div><ul>' + failed.slice(0, 5).map(x =>
          `<li><code>${esc(x.file || '')}</code> ${esc(x.reason || '')}</li>`).join('') + '</ul>'
          + (failed.length > 5 ? `<div class="hint">等 ${failed.length} 张</div>` : '');
      }
      if (res.over_limit) {
        html += `<div class="hint">⚠ 单次最多 500 张，另有 ${res.over_limit} 张未处理（请再点一次）</div>`;
      }
      return html;
    }

    function revAdoptTaskOptions(list) {
      return {
        key: 'reverse-adopt',
        mode: 'task',
        host: '#reverse-adopt-progress',
        flowId: 'rev-adopt-flow',
        countId: 'rev-adopt-count',
        area: '#reverse-adopt-task',
        note: '#reverse-adopt-note',
        label: '入库选中',
        unit: '张',
        button: '#reverse-adopt-sel',
        busyText: '正在入库…',
        scanText: '正在核对所选图片…',
        noteCurrent: true,
        countText: (done, total) => `已处理 ${done}／${total} 张`,
        task: {
          start: async () => {
            const r = await api('/api/reverse/adopt/task', { method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ files: list }) });
            if (r && r.status === 'busy') {
              const e = new Error(r.error || '已有收件箱入库任务在执行');
              e.task = r.task;
              throw e;
            }
            if (!r || (r.status !== 'ok' && r.status !== 'already')) {
              throw new Error((r && (r.error || r.message)) || '入库任务启动失败');
            }
            return r;
          },
          read: (id) => opFetchJson('/api/reverse/adopt/task?id='
            + encodeURIComponent(id), 5000),
          idOf: r => (r && r.task && r.task.id) || '',
          snapshotOf: r => (r && r.task) || {},
          intervalMs: 600,
          map: {
            running: s => s.status === 'running',
            error: s => s.status === 'error' ? (s.error || '入库失败')
              : (s.status === 'idle' ? '上次入库任务已失效，请重新点击' : ''),
            result: s => s.result,
            stage: s => s.stage === 'scanning' ? '正在核对所选图片' : '正在入库所选图片',
            done: s => s.done || 0,
            total: s => s.total || 0,
            current: s => s.current || '',
          },
        },
        resultHtml: revAdoptResultHtml,
        onDone: (res, run) => {
          const snap = (run && run.snapshot) || {};
          const rr = snap.result || res || {};
          const removed = Array.isArray(rr.removed_rels) ? rr.removed_rels : [];
          // 只按实际移走结果隐藏任务行; 原件仍在/失败的继续可见
          revDropFromRun(removed);
          const parts = [`📥 已入库 ${(rr.imported || []).length} 张`];
          if ((rr.skipped || []).length) parts.push(`⏭ 跳过 ${rr.skipped.length} 张`);
          if ((rr.failed || []).length) parts.push(`✖ 失败 ${rr.failed.length} 张`);
          if (rr.source_kept) parts.push(`📌 原件仍在 ${rr.source_kept} 张`);
          if (rr.over_limit) parts.push(`⚠ 另有 ${rr.over_limit} 张超出单次上限`);
          toast(parts.join(' · '), (rr.imported || []).length ? 'ok' : 'info');
          void loadReverseStatus();
          loadLibrary(); loadStats(); loadLibFacets(); loadTrashBadge();
        },
        onError: (e) => {
          toast('入库失败: ' + e.message, 'err');
          void loadReverseStatus();
        },
      };
    }

    async function executeRevAdoptBatch(list) {
      const total = list.length;
      const cap = Math.min(total, 500);
      const extra = Math.max(0, total - 500);
      if (!confirm(`把这 ${total} 张图直接加入图库？\n\n`
        + `· 本次将处理前 ${cap} 张（单次最多 500 张）`
        + (extra ? `，另有 ${extra} 张留待下一批` : '') + `\n`
        + `· 会收纳到 img/#其他来源# 并建成「自定义作品」（标题=文件名）\n`
        + `· 入库成功后移走收件箱原文件；未成功的会保留`)) return;
      await runWithProgress(revAdoptTaskOptions(list));
    }

    function revAdoptRepaint() {
      repaintOp('reverse-adopt');
      if (!getOpState('reverse-adopt') && opSessionGet('reverse-adopt')) {
        resumeOp('reverse-adopt', revAdoptTaskOptions([]));
      }
    }

    async function revAdopt(files) {
      const list = files && files.length ? files : revSelectedRels();
      if (!list.length) { toast('先勾选要入库的图片', 'err'); return; }
      if (!files || !files.length) {
        await executeRevAdoptBatch(list);
        return;
      }
      // 行内单张: 保持旧同步入口, 不显示共用进度
      if (!confirm(`把这 ${list.length} 张图直接加入图库？\n\n会收纳到 img/${'#其他来源#'} 并建成「自定义作品」（标题=文件名），\n收件箱里的原文件会被移走（图库里有的是副本）。`)) return;
      try {
        const r = await api('/api/reverse/adopt', { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ files: list }) });
        if (r.status !== 'ok') throw new Error(r.error || '入库失败');
        const parts = [`📥 已入库 ${r.imported.length} 张`];
        if ((r.skipped || []).length) parts.push(`⏭ 跳过 ${r.skipped.length} 张（${r.skipped[0].reason}）`);
        if ((r.failed || []).length) parts.push(`✖ 失败 ${r.failed.length} 张（${r.failed[0].reason}）`);
        if ((r.convert_failed || []).length) parts.push(`⚠ ${r.convert_failed.length} 张转换失败已保留原格式（${r.convert_failed[0].reason}）`);
        if (r.source_kept) parts.push(`📌 ${r.source_kept} 张已入库，收件箱原件仍在`);
        if (r.over_limit) parts.push(`⚠ 单次最多 500 张，另有 ${r.over_limit} 张未处理（请再点一次）`);
        toast(parts.join(' · '), r.imported.length ? 'ok' : 'info');
        // 只隐藏实际移走的行; 移不走/失败的行继续显示
        const removed = Array.isArray(r.removed_rels) ? r.removed_rels : [];
        revDropFromRun(removed);
        await loadReverseStatus();
        loadLibrary(); loadStats(); loadLibFacets(); loadTrashBadge();
      } catch (e) { toast('入库失败: ' + e.message, 'err'); }
    }

    // 🗑️ 丢弃: 送进 Windows 电脑回收站(可还原), 不是硬删
    async function revDiscard(files) {
      const list = files && files.length ? files : revSelectedRels();
      if (!list.length) { toast('先勾选要丢弃的图片', 'err'); return; }
      if (!confirm(`丢弃这 ${list.length} 张待反搜图片？\n\n它们会被送进 **Windows 电脑回收站**（之后仍可从那里还原）。`)) return;
      await runWithProgress({
        key: 'reverse-discard', host: '#op-progress-host',
        label: '丢弃待反搜图片', unit: '张', scanText: '正在送进回收站…',
        request: {
          run: () => api('/api/reverse/discard', { method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ files: list }) }),
          timeout: 180000,
          validate: r => (!r || r.status !== 'ok')
            ? ((r && (r.error || r.message)) || '丢弃失败') : '',
        },
        onDone: async (r) => {
          const count = Number(r.recycled) || 0;
          const remaining = list.length - count;
          toast(`已送电脑回收站 ${count} 张`
            + (remaining > 0 ? ` · ${remaining} 张未回收，请核对待反搜区` : ''), remaining > 0 ? 'warn' : 'ok');
          // removed 表示尝试数量，清理失败或超限的行仍须保留。
          if (count === list.length) revDropFromRun(list);
          const state = await loadReverseStatus();
          if (count < list.length && Array.isArray(state?.pending)) {
            const kept = new Set(state.pending.map(p => p.rel || p.name));
            revDropFromRun(list.filter(rel => !kept.has(rel)));
          }
        },
        onError: (e) => toast('丢弃失败: ' + e.message, 'err'),
      });
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      // 识别不出来的图的出路: 手动入库 / 丢弃
      $('#reverse-adopt-sel').addEventListener('click', () => revAdopt(null));
      $('#reverse-drop-sel').addEventListener('click', () => revDiscard(null));
    }

    return { bind, revAdopt, revDiscard, revAdoptRepaint, revAdoptTaskOptions, revAdoptResultHtml };
  }

  window.VixiqReverseAdopt = { create };
})();
