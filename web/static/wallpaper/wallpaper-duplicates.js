(function () {
  'use strict';

  function create({
    $, $$, api, apiErr, opFetchJson, toast, esc, fmtSize, opProgressHtml, opProgressPaint,
    getOpState, repaintOp, resumeOp, detachOp, openLibModal, opClaimModal, closeLibModal, runWithProgress,
  }) {
    // ============ 🧹 壁纸副本清理 (「省空间」) —— 2026-09-24 ============
    // 壁纸夹里有 784 张和图库某页**字节一致**的副本 (约 5.37 GB): 删掉壁纸夹里那份不丢任何东西。
    // 两条硬规矩就落在这里 —— ① 绝不自动删, 逐条勾选; ② 只走 Windows 电脑回收站, 可还原。
    let wallDupesSel = new Set(), wallDupesLast = null;

    function wallDupesModalAlive() {
      const m = $('#lib-modal');
      return !!(m && m.style.display !== 'none' && $('#wall-dupes-progress'));
    }

    function ensureWallDupesControls() {
      const host = $('#wall-dupes-progress');
      if (!host) return null;
      if (host.dataset.ready !== '1') {
        host.innerHTML = opProgressHtml('wall-dupes-flow', {
            mode: 'flow', text: '正在核对壁纸夹与图库索引…' }) +
          opProgressHtml('wall-dupes-count', {
            mode: 'count', label: '壁纸副本扫描',
            text: '已扫描 0／0 张', hidden: true });
        host.dataset.ready = '1';
      }
      return host;
    }

    function showWallDupesFlow(text) {
      const area = $('#wall-dupes-task');
      if (area) area.classList.remove('hidden');
      ensureWallDupesControls();
      opProgressPaint('wall-dupes-flow', {
        mode: 'flow', hidden: false, stage: '核对壁纸夹与图库索引', text,
      });
      opProgressPaint('wall-dupes-count', { mode: 'count', hidden: true });
    }

    function paintWallDupesTask(d) {
      const area = $('#wall-dupes-task');
      const running = !!(d && d.status === 'scanning');
      if (!running) {
        if (area) area.classList.add('hidden');
        return;
      }
      if (area) area.classList.remove('hidden');
      ensureWallDupesControls();
      const total = Number(d.total || 0);
      const done = Math.min(Number(d.done || 0), total || Number(d.done || 0));
      const counting = total > 0;
      const stage = counting ? '扫描壁纸' : '核对壁纸夹与图库索引';
      opProgressPaint('wall-dupes-flow', {
        mode: 'flow', hidden: counting, stage,
        text: counting ? '正在扫描壁纸…' : '正在核对壁纸夹与图库索引…',
      });
      opProgressPaint('wall-dupes-count', {
        mode: 'count', hidden: !counting, done, total,
        label: '壁纸副本扫描', stage,
        text: `已扫描 ${done}／${total} 张`,
      });
    }

    function wallDupesResultHead(d) {
      const res = d && d.result;
      if (d && d.status === 'error') {
        return '<div class="hint err-text">扫描失败：' + esc(d.error || '未知错误')
          + ' <button class="btn ghost" data-dupes-action="scan">重扫</button></div>';
      }
      if (!res) {
        return '<div class="hint">还没扫过。'
          + '<button class="btn accent" data-dupes-action="scan">扫描副本</button></div>';
      }
      const scanned = Number(res.scanned || 0);
      const count = Number(res.count || 0);
      const failed = Number(res.failed || 0);
      const rescan = '<button class="btn ghost" data-dupes-action="scan">重扫</button>';
      let head;
      if (!scanned) {
        head = '<div class="hint">壁纸夹没有可扫描的图片 ' + rescan + '</div>';
      } else if (count) {
        head = '<div class="hint">已扫描 ' + scanned + ' 张 · 发现 <b>' + count + '</b> 张副本'
          + ' · 可释放 <b>' + fmtSize(res.bytes || 0) + '</b>（以实际回收结果为准）'
          + '。删掉壁纸夹里这份不会丢图（库内那份还在）。' + rescan + '</div>';
      } else if (failed) {
        head = '<div class="hint">已扫描 ' + scanned + ' 张 · 暂未确认副本 '
          + rescan + '</div>';
      } else {
        head = '<div class="hint">已扫描 ' + scanned + ' 张 · 没有发现与图库字节一致的副本 ✓ '
          + rescan + '</div>';
      }
      if (failed) {
        head += '<div class="hint err-text">' + failed + ' 张未完成：'
          + esc(((res.errors || [])[0]) || '原因未知') + '</div>';
      }
      return head;
    }

    function wallDupesListHtml(res) {
      const items = (res && res.items) || [];
      if (!items.length) return '';
      const selectable = items.filter(it => !it.current);
      const rows = items.map(it => {
        const who = it.artwork_id ? ('#' + esc(it.artwork_id) + ' · ' + esc(it.author_name || '')) : '';
        const cur = it.current ? ' <span class="wall-badge ok">正显示</span>' : '';
        const orig = it.rel || '未记录';
        return '<tr>'
          + '<td><input type="checkbox" ' + (it.current ? 'disabled title="当前桌面壁纸不可选"' : '')
          + (wallDupesSel.has(it.name) && !it.current ? ' checked' : '')
          + ' data-dupes-name="' + esc(it.name) + '"></td>'
          + '<td class="dupe-name" title="' + esc(it.name) + '">' + esc(it.name) + cur + '</td>'
          + '<td>' + esc(fmtSize(it.size)) + '</td>'
          + '<td class="dupe-orig" title="' + esc(orig) + '">' + esc(orig)
          +   (who ? '<div class="muted dupe-title">' + who + ' · ' + esc(it.title || '') + '</div>' : '')
          + '</td>'
          + '</tr>';
      }).join('');
      const selBytes = items.filter(it => !it.current && wallDupesSel.has(it.name))
        .reduce((s, it) => s + (it.size || 0), 0);
      return '<div style="max-height:52vh;overflow:auto"><table class="dupe-table">'
        + '<thead><tr><th style="width:34px"><input type="checkbox"'
        +   (selectable.length ? '' : ' disabled') + ' title="'
        +   (selectable.length ? '全选可清理项（当前桌面壁纸除外）' : '没有可清理项') + '"'
        +   ' data-dupes-all></th>'
        + '<th>壁纸文件（将移出）</th><th>大小</th><th>保留的图库原图</th></tr></thead>'
        + '<tbody>' + rows + '</tbody></table></div>'
        + '<div class="modal-actions">'
        +   '<span class="muted">已勾选 '
        +     items.filter(it => !it.current && wallDupesSel.has(it.name)).length
        +     ' 项 · ' + fmtSize(selBytes) + '</span>'
        +   '<span class="lib-spacer"></span>'
        +   '<button class="btn ghost" data-dupes-action="close">关闭</button>'
        +   '<button class="btn danger" data-dupes-action="delete">🗑️ 移出勾选的（进回收站）</button>'
        + '</div>';
    }

    function wallDupesPaint(d) {
      if (!wallDupesModalAlive()) return;
      const head = $('#wall-dupes-head');
      const list = $('#wall-dupes-list');
      if (!head || !list) return;
      const scanning = !!(d && d.status === 'scanning');
      paintWallDupesTask(d);
      if (scanning) {
        head.innerHTML = '';
        list.innerHTML = '';
        return;
      }
      head.innerHTML = wallDupesResultHead(d);
      list.innerHTML = wallDupesListHtml(d && d.result);
    }

    function wallDupesTaskOptions(btn) {
      return {
        key: 'wall-dupes',
        mode: 'task',
        host: '#wall-dupes-progress',
        flowId: 'wall-dupes-flow',
        countId: 'wall-dupes-count',
        label: '壁纸副本扫描',
        unit: '张',
        button: btn || null,
        busyText: '扫描中…',
        scanText: '正在核对壁纸夹与图库索引…',
        countText: (done, total) => `已扫描 ${done}／${total} 张`,
        task: {
          fixedId: 'wall-dupes',
          start: () => api('/api/wallpaper/dupes/scan', { method: 'POST' }),
          read: () => opFetchJson('/api/wallpaper/dupes', 5000),
          idOf: () => 'wall-dupes',
          snapshotOf: r => (r && r.task) || {},
          intervalMs: 800,
          map: {
            running: s => s.status === 'scanning',
            error: s => s.status === 'error' ? (s.error || '扫描失败') : '',
            result: s => s.result,
            stage: s => s.status === 'scanning'
              ? (Number(s.total || 0) > 0 ? '扫描壁纸' : '核对壁纸夹与图库索引') : '',
            done: s => s.done || 0,
            total: s => s.total || 0,
            current: s => s.current || '',
          },
        },
        onDone: (res, run) => {
          wallDupesLast = run.snapshot || { status: 'done', result: res };
          if (wallDupesModalAlive()) wallDupesPaint(wallDupesLast);
        },
        onError: (e) => {
          wallDupesLast = { status: 'error', stage: '', result: null,
                            error: (e.message || String(e)) };
          if (wallDupesModalAlive()) wallDupesPaint(wallDupesLast);
          toast('扫描失败: ' + (e.message || e), 'err');
        },
        onRepaint: (run) => {
          if (run.snapshot && wallDupesModalAlive()) wallDupesPaint(run.snapshot);
        },
      };
    }

    async function loadWallDupes(force) {
      if (!wallDupesModalAlive()) return;
      const active = getOpState('wall-dupes');
      if (active && !active.settled && active.state === 'running') {
        repaintOp('wall-dupes');
        resumeOp('wall-dupes');
        return;
      }
      if (!force && active) return;
      showWallDupesFlow('正在读取扫描状态…');
      let d = null;
      try { d = await opFetchJson('/api/wallpaper/dupes', 5000); }
      catch (e) {
        if (!wallDupesModalAlive()) return;
        wallDupesLast = { status: 'error', stage: '', result: null,
                          error: '读取扫描状态失败：' + (e.message || e) };
        wallDupesPaint(wallDupesLast);
        return;
      }
      if (!wallDupesModalAlive()) return;
      wallDupesLast = d;
      wallDupesPaint(d);
      if (d && d.status === 'scanning') resumeOp('wall-dupes', wallDupesTaskOptions(null));
    }

    async function wallDupesOpen() {
      wallDupesSel = new Set();
      detachOp('wall-dupes');
      openLibModal('🧹 壁纸副本清理',
        '<div id="wall-dupes-task" class="hidden"><div id="wall-dupes-progress"></div></div>'
        + '<div id="wall-dupes-head" class="hint">正在读取扫描结果…</div>'
        + '<div id="wall-dupes-list"></div>', { lg: true });
      opClaimModal('wall-dupes');
      showWallDupesFlow('正在读取扫描状态…');
      await loadWallDupes(true);
    }

    function wallDupesClose() {
      detachOp('wall-dupes');
      closeLibModal();
    }

    async function wallDupesScan(btn) {
      if (!wallDupesModalAlive()) return;
      const head = $('#wall-dupes-head');
      if (head) head.innerHTML = '';
      const list = $('#wall-dupes-list');
      if (list) list.innerHTML = '';
      showWallDupesFlow('正在核对壁纸夹与图库索引…');
      await runWithProgress(wallDupesTaskOptions(btn));
    }

    // 勾选态只改这一行文字, 不整体重画 (重画会把滚动位置和鼠标焦点一起弄丢)
    function wallDupesSelected() {
      const items = ((wallDupesLast || {}).result || {}).items || [];
      return items.filter(it => !it.current && wallDupesSel.has(it.name));
    }

    function wallDupesCount() {
      const sel = wallDupesSelected();
      const bytes = sel.reduce((s, it) => s + (it.size || 0), 0);
      $$('#lib-modal-body .modal-actions .muted')
        .forEach(x => x.textContent = '已勾选 ' + sel.length + ' 项 · ' + fmtSize(bytes));
    }

    function wallDupesPick(checked, name) {
      const it = (((wallDupesLast || {}).result || {}).items || [])
        .find(x => x.name === name);
      if (!it || it.current) {
        wallDupesSel.delete(name);
        wallDupesCount();
        return;
      }
      if (checked) wallDupesSel.add(name); else wallDupesSel.delete(name);
      wallDupesCount();
    }

    function wallDupesPickAll(checked) {
      const res = (wallDupesLast || {}).result || null;
      const items = ((res || {}).items || []).filter(it => !it.current);
      wallDupesSel = new Set(checked ? items.map(it => it.name) : []);
      $$('#lib-modal-body tbody input[type=checkbox]').forEach(b => {
        if (!b.disabled) b.checked = !!checked;
      });
      wallDupesCount();
    }

    async function wallDupesDelete() {
      const sel = wallDupesSelected();
      if (!sel.length) { toast('先勾选要移出的副本', 'err'); return; }
      const scanId = String((wallDupesLast || {}).scan_id
        || ((wallDupesLast || {}).result || {}).scan_id || '');
      if (!scanId) {
        toast('扫描结果已更新，请重新核对候选', 'err');
        wallDupesSel = new Set();
        void loadWallDupes(true);
        return;
      }
      const lines = sel.slice(0, 20).map((it, i) =>
        `${i + 1}. ${it.name}（${fmtSize(it.size)}）\n   保留原图：${it.rel || '未记录'}`);
      const more = sel.length > 20 ? `\n… 另外 ${sel.length - 20} 张` : '';
      if (!confirm('送入 Windows 电脑回收站？\n\n'
        + lines.join('\n') + more + '\n\n'
        + '· 只回收上面这些与图库原图字节一致的副本，图库原图和数据库都不动\n'
        + '· 回收站里随时可以还原')) return;
      await runWithProgress({
        key: 'wall-dupes-delete', host: '#op-progress-host',
        label: '移出壁纸副本', unit: '张', scanText: '正在送进回收站…',
        request: {
          run: () => api('/api/wallpaper/dupes/recycle', { method: 'POST',
            body: JSON.stringify({
              scan_id: scanId,
              names: sel.map(it => it.name),
              items: sel.map(it => ({ name: it.name, size: it.size, md5: it.md5 })),
            }) }),
          timeout: 180000,
          validate: r => apiErr(r),
        },
        onDone: (r) => {
          const mb = ((Number(r.freed) || 0) / 1048576).toFixed(1);
          const summary = `已送入 Windows 回收站 ${r.recycled ?? 0} 张 · ${mb} MB`;
          const problems = [...(r.refused || []), ...(r.failed || [])];
          toast(problems.length ? summary + '；' + problems.join('；') : summary,
            problems.length ? 'info' : 'ok');
          const keep = new Set([...(r.refused_names || []), ...(r.failed_names || [])]);
          wallDupesSel = new Set([...wallDupesSel].filter(n => keep.has(n)));
          void loadWallDupes(true);
        },
        onError: (e) => {
          toast(e.message, 'err');
          wallDupesSel = new Set();
          void loadWallDupes(true);
        },
      });
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      $('#wf-dupes-open').addEventListener('click', wallDupesOpen);
      const body = $('#lib-modal-body');
      body.addEventListener('click', event => {
        const btn = event.target.closest?.('[data-dupes-action]');
        if (!btn || btn.disabled || !wallDupesModalAlive()) return;
        switch (btn.dataset.dupesAction) {
          case 'scan': return wallDupesScan(btn);
          case 'delete': return wallDupesDelete();
          case 'close': return wallDupesClose();
        }
      });
      body.addEventListener('change', event => {
        const el = event.target;
        if (el.disabled || !wallDupesModalAlive()) return;
        if (el.hasAttribute('data-dupes-all')) wallDupesPickAll(el.checked);
        else if (el.dataset.dupesName) wallDupesPick(el.checked, el.dataset.dupesName);
      });
    }

    return { bind };
  }

  window.VixiqWallpaperDuplicates = { create };
})();
