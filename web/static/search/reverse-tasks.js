(function () {
  'use strict';

  function create({
    $, $$, esc, safeThumb, SITE_BADGE, getGalleryAid, resetGallerySearch, loadReverseStatus, toast,
  }) {
    // ============ 反搜任务视图 (下载页式: 每张图一行, 实时状态 + 最终结果) ============
    let revTaskFilter = 'all';     // 任务表分栏: all / running / done / failed
    let revInputRunFiles = null;   // 本次输入反搜运行处理的文件 (startReverse 记录, 任务表据此显示)
    let revTasksHidden = false;    // 用户点「清空」后不再从 last_result 重建
    let revHiddenKeys = new Set(); // 「只清空失败」摘掉的行 (新一轮反搜开始 / 结果换代时自动失效)
    let revHiddenStamp = null;     // 摘行时对应的 last_result.time
    let revLastTasks = [];         // 最近一次渲染用的任务列表 (供「只清空失败」判断哪些是失败行)
    let revLastStamp = null;       // 最近一次渲染时的 last_result.time (摘行时记下来当"代次")

    const REV_STATUS_LBL = {
      wait: ['💤', '等待'], running: ['⏳', '识别中'], done: ['✓', '已处理'],
      ok: ['✓', '识别成功'], fail: ['✗', '未识别'], conflict: ['⚠', '待确认'],
      inlib: ['✓', '已在图库'], skip: ['⏭', '已跳过'],
    }

    function revStatusChip(status) {
      const [ic, lbl] = REV_STATUS_LBL[status] || ['?', status];
      const cls = status === 'running' ? 'running' : ['ok', 'inlib', 'done'].includes(status) ? 'done'
        : ['fail', 'conflict'].includes(status) ? 'failed' : 'pending';
      return `<span class="tag-state ${cls}">${ic} ${lbl}</span>`;
    }

    function revResultCell(t) {
      if (t.status === 'running') return `<span style="color:var(--accent)">识别中…</span>`;
      if (t.status === 'done') return '<span class="muted">已处理</span>';
      if (t.status === 'wait') return '<span class="muted">等待</span>';
      if (t.status === 'ok') return esc(t.result || '✓ 识别成功');
      if (t.status === 'inlib') return '✅ 本地指纹命中：图库已有同一张（未重复归档）';
      if (t.status === 'skip') return '⏭ 目标已有同名文件，已跳过';
      if (t.status === 'conflict') {
        if (!t.file || t.file.includes('/')) return esc(t.result || '待确认');
        return `<span class="err-text">文件名与识别结果不一致（${esc(t.result || '')}）</span>
          <button class="btn mini" data-reverse-action="resolve" data-rel="${esc(t.file)}">按文件名归档</button>`;
      }
      // 没识别出来: 明确给出路, 不能让它一直卡在收件箱里
      const rel = t.file;
      if (!rel) return esc(t.result || '未识别');
      return `<span class="err-text">${esc(t.result || '未识别')}</span>
        <button class="btn mini" title="识别不出来也没关系：直接把这张加入图库（建自定义作品，标题=文件名）"
                data-reverse-action="adopt" data-rel="${esc(rel)}">📥 入库</button>
        <button class="btn mini ghost" title="不要这张了：送进 Windows 电脑回收站（可还原）"
                data-reverse-action="discard" data-rel="${esc(rel)}">🗑️</button>`;
    }

    function revTaskThumb(t, pending) {
      const hit = (pending || []).find(p => (p.rel || p.name) === t.file);
      if (hit && hit.url) {
        return `<img class="thumb-sm" src="${safeThumb(hit.url, hit)}" alt="" loading="lazy"
          data-reverse-thumb>`;
      }
      const ch = String(t.name || '?').trim().charAt(0) || '?';
      return `<div class="thumb-sm placeholder">${esc(ch)}</div>`;
    }

    // 任务表: 输入反搜(本次运行文件) + 图库反搜(src_search) 混合渲染; 结束后用 last_result 逐文件定稿
    function renderReverseTasks(r) {
      const p = (r && r.progress) || {};
      const lr = (r && r.last_result) || null;
      revLastStamp = (lr && lr.time) || null;
      const ss = (r && r.src_search) || {};
      const pending = (r && r.pending) || [];
      const tasks = [];

      // ① 输入反搜任务
      if (revInputRunFiles && revInputRunFiles.length) {
        const done = p.done || 0;
        revInputRunFiles.forEach((f, i) => {
          const name = typeof f === 'object' ? f.name : f;
          tasks.push({ key: 'in-' + name, name, file: name, kind: 'input',
            status: i < done ? 'done' : (i === done && p.running ? 'running' : 'wait'), result: '' });
        });
      } else if (!revTasksHidden && lr && lr.time && !p.running) {
        // 页面重载后的兜底: 从最近一次结果重建 (无进行中任务时)
        const mark = (x) => (lr.success || []).includes(x) ? 'ok' : (lr.failed || []).includes(x) ? 'fail'
          : (lr.conflict || []).includes(x) ? 'conflict' : (lr.in_library || []).includes(x) ? 'inlib' : 'skip';
        const all = [...(lr.success || []), ...(lr.failed || []), ...(lr.conflict || []),
                      ...(lr.in_library || []), ...(lr.skipped || [])];
        all.forEach((x, i) => tasks.push({
          key: 'res-' + (x.original_file || x.file || i), name: (x.original_file || x.file || '').split(/[\\/]/).pop(),
          file: (x.original_file || x.file || '').split(/[\\/]/).pop(), kind: 'input',
          status: mark(x), result: x.reason || x.author || (x.artwork_id ? ('作品 ' + x.artwork_id) : '') }));
      }
      // 运行结束后: 用 last_result 逐文件定稿 (success/failed/conflict/in_library/skipped)
      if (!p.running && lr && lr.time && revInputRunFiles && revInputRunFiles.length) {
        const fin = new Map();
        const addFin = (arr, status) => (arr || []).forEach(x => {
          const k = (x.original_file || x.file || '').split(/[\\/]/).pop();
          if (k) fin.set(k, { status, x });
        });
        addFin(lr.success, 'ok'); addFin(lr.failed, 'fail'); addFin(lr.conflict, 'conflict');
        addFin(lr.in_library, 'inlib'); addFin(lr.skipped, 'skip');
        for (const t of tasks) {
          const f = fin.get(t.name);
          if (f) {
            t.status = f.status;
            t.result = f.x.reason || f.x.author
              || (f.x.site && f.x.artwork_id ? `${SITE_BADGE[f.x.site] || f.x.site} 作品 #${f.x.artwork_id}` : '')
              || (f.x.artwork_id ? '作品 ' + f.x.artwork_id : '') || '';
          }
        }
      }

      // ② 图库「进反搜」任务 (src_search 进度)
      const galleryAid = getGalleryAid();
      const gal = galleryAid && ss && ss.artwork_id === galleryAid;
      if (gal && (ss.running || ss.phase === 'done')) {
        const n = Math.max(ss.total || 0, ss.done || 0, 1);
        for (let i = 0; i < n; i++) {
          tasks.push({ key: 'g-' + i, name: `图库 #${galleryAid} · p${i}`, kind: 'gallery',
            status: i < (ss.done || 0) ? 'done' : (i === (ss.done || 0) && ss.running ? 'running' : 'wait'),
            result: i < (ss.done || 0) ? '已识别' : '' });
        }
      }

      // 失败项可能已移至 not_found。只对能唯一定位的收件箱文件提供操作。
      for (const task of tasks) {
        if (task.kind !== 'input') continue;
        const matches = pending.filter(item => item.name === task.name);
        if (['fail', 'conflict'].includes(task.status)) {
          task.file = matches.length === 1 ? matches[0].rel || matches[0].name : '';
        }
      }
      // 分栏筛选 + 渲染
      // 「只清空失败」摘掉的行在这里过滤掉; 结果换代(last_result.time 变了)就自动作废 ——
      // 不能因为上次摘过, 让同一张图这次新跑出来的失败结果也被藏起来。
      if (revHiddenStamp !== null && lr && lr.time && lr.time !== revHiddenStamp) {
        revHiddenKeys.clear();
        revHiddenStamp = null;
      }
      const visible = revHiddenKeys.size ? tasks.filter(t => !revHiddenKeys.has(t.key)) : tasks;
      revLastTasks = visible;
      const filtered = revTaskFilter === 'all' ? visible
        : revTaskFilter === 'running' ? visible.filter(t => t.status === 'running' || t.status === 'wait')
        : revTaskFilter === 'done' ? visible.filter(t => ['ok', 'inlib', 'done', 'skip'].includes(t.status))
        : visible.filter(t => ['fail', 'conflict'].includes(t.status));
      const tbody = $('#rev-task-table tbody');
      $('#rev-task-count').textContent = visible.length ? `(${visible.length})` : '';
      $('#rev-task-total').textContent = visible.length ? `共 ${visible.length} 条` : '';
      $('#rev-task-empty').style.display = visible.length ? 'none' : '';
      // 「清空失败」按钮: 有失败行才可点 (没失败就没必要给个死按钮)
      const nFail = visible.filter(t => ['fail', 'conflict'].includes(t.status)).length;
      const failBtn = $('#rev-task-clear-failed');
      if (failBtn) {
        failBtn.disabled = !nFail;
        failBtn.textContent = nFail ? `🧹 清空失败（${nFail}）` : '🧹 清空失败';
      }
      if (!filtered.length) {
        tbody.innerHTML = '<tr><td colspan="4" class="hint" style="text-align:center">当前分栏下没有任务。</td></tr>';
        return;
      }
      tbody.innerHTML = filtered.map(t => `
        <tr>
          <td class="cell-thumb">${revTaskThumb(t, pending)}</td>
          <td class="task-title" title="${esc(t.name)}">${esc(t.name)}</td>
          <td class="cell-progress">${revResultCell(t)}</td>
          <td class="cell-status">${revStatusChip(t.status)}</td>
        </tr>`).join('');
    }

    function clearReverseTasks() {
      revInputRunFiles = null;
      revTasksHidden = true;
      revHiddenKeys.clear();
      revHiddenStamp = null;
      resetGallerySearch();
      loadReverseStatus();
    }

    // 只清空失败：把「未识别 / 待确认」的行从列表里摘掉，成功/进行中的行原样留着。
    // 文案必须**如实**: 以前无脑写"(文件仍在待反搜区)", 用户明明已经手动入库、收件箱也空了,
    // 却被这句话反复误导。现在按真实的待反搜张数说话。
    async function clearReverseFailedTasks() {
      const fails = revLastTasks.filter(t => ['fail', 'conflict'].includes(t.status));
      if (!fails.length) { toast('当前没有失败的任务', ''); return; }
      fails.forEach(t => revHiddenKeys.add(t.key));
      revHiddenStamp = revLastStamp;      // 结果换代(下一轮反搜)时这些 key 自动失效
      const r = await loadReverseStatus();   // 顺手让服务端把"文件已不在收件箱"的过时记录也清掉
      if (!r) { toast('未能刷新待反搜区，请重新核对', 'warn'); return; }
      const left = r.image_files || 0;
      toast(`已从任务列表移除 ${fails.length} 条失败记录`
        + (left ? `（待反搜区还有 ${left} 张没处理，可「📥 入库」或「🗑️ 丢弃」）`
                : '（待反搜区已空，这些记录不会再出现）'), 'ok');
    }

    // 入库/丢弃成功后: 这几张不再属于"本次运行的任务", 从任务表里去掉 (否则失败行一直挂着)
    function revDropFromRun(files) {
      if (!revInputRunFiles || !revInputRunFiles.length) return;
      const gone = new Set(files || []);
      const removed = new Set(revLastTasks.filter(t => t.kind === 'input' && gone.has(t.file))
        .map(t => t.name));
      revInputRunFiles = revInputRunFiles.filter(name => !gone.has(name) && !removed.has(name));
    }

    // 总进度条 (批次点已由任务表逐行状态取代)
    function renderReverseProgress(p) {
      const box = $('#reverse-progress');
      if (!box) return;
      if (!p || p.running !== true) { box.style.display = 'none'; return; }
      box.style.display = '';
      const total = p.total || 0, done = p.done || 0;
      const pct = total ? Math.min(100, Math.round(done / total * 100)) : 0;
      const fill = $('#reverse-progress-fill');
      if (fill) fill.style.width = pct + '%';
      const txt = $('#reverse-progress-text');
      if (txt) {
        const phaseTxt = p.phase === 'break' ? `⏸ 批次休息 ${p.rest_sec}s`
          : p.phase === 'error' ? '✗ 任务异常' : '⏳ 反搜中';
        txt.textContent = `${done}/${total} · ${pct}% · ${phaseTxt}`;
      }
      const line = $('#reverse-progress-line');
      if (line) {
        const el = p.started_at ? Math.round(Date.now() / 1000 - p.started_at) : 0;
        const bs = p.batch_size || 5;
        const nB = total ? Math.ceil(total / bs) : 1;
        line.textContent = (p.current ? `当前: ${p.current} · ` : '') +
          `已用时 ${el}s · 批次 ${p.batch || 1}/${nB}`;
      }
    }

    function beginRun(files) {
      revTasksHidden = false;
      revHiddenKeys.clear();
      revHiddenStamp = null;
      revInputRunFiles = files.slice();
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      $$('#rev-task-filters .filter-btn').forEach(b => b.addEventListener('click', () => {
        revTaskFilter = b.dataset.f;
        $$('#rev-task-filters .filter-btn').forEach(x => x.classList.toggle('active', x === b));
        loadReverseStatus();
      }));
      $('#rev-task-clear').addEventListener('click', () => { clearReverseTasks(); toast('已清空任务列表（只清这张列表，不动文件与图库记录）', 'ok'); });
      $('#rev-task-clear-failed').addEventListener('click', clearReverseFailedTasks);
    }

    return { bind, renderReverseTasks, renderReverseProgress, beginRun, clearReverseTasks, revDropFromRun };
  }

  window.VixiqReverseTasks = { create };
})();
