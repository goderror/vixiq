(function () {
  'use strict';

  function create({
    TAGWS, $, esc, api, fmtSize, opProgressHtml, runWithProgress, opFetchJson,
    tagwsStatus, tagwsRenderSettings, tagwsRenderAll, loadLibrary, loadStats,
  }) {
    const TAGWS_APPLY_LABEL = {
      move: '待移动', already: '已在目标', other: '应归其他类',
      pending: '待处理', conflict: '冲突',
    };

    function tagwsApplySelectedCount() {
      const a = TAGWS.apply;
      if (!a) return 0;
      return (a.items || []).filter(
        x => x.status === 'move' && a.selected.has(x.artwork_id)).length;
    }

    function tagwsApplySyncSelection() {
      const a = TAGWS.apply;
      if (!a) return;
      const total = (a.items || []).filter(x => x.status === 'move').length;
      const n = tagwsApplySelectedCount();
      document.querySelectorAll('[data-apply-aid]').forEach(cb => {
        cb.checked = a.selected.has(cb.dataset.applyAid);
      });
      const all = $('#tagws-apply-all');
      if (all) {
        all.checked = total > 0 && n === total;
        all.indeterminate = n > 0 && n < total;
        all.disabled = !total;
      }
      const cnt = $('#tagws-apply-count');
      if (cnt) cnt.textContent = `已选 ${n} / ${total}`;
      const btn = $('#tagws-apply-run');
      if (btn) {
        btn.disabled = !n;
        btn.textContent = `确认移动（${n} 个作品）`;
      }
    }

    function tagwsApplyResultHtml(r) {
      const a = TAGWS.apply || {};
      const titleOf = id => {
        const it = (a.items || []).find(x => String(x.artwork_id) === String(id));
        return it ? it.title : id;
      };
      const list = (arr, fmt) => (arr || []).map(fmt).join('');
      const completed = list(r.completed, x =>
        `<li>#${esc(x.artwork_id)} ${esc(titleOf(x.artwork_id))}：${esc(x.old || '（根目录）')} → ${esc(x.new || '')}</li>`);
      const failed = list(r.failed, x =>
        `<li>#${esc(x.artwork_id)} ${esc(titleOf(x.artwork_id))}：${esc(x.reason || '失败')}`
        + `${x.record_error ? `（未恢复记录写入失败：${esc(x.record_error)}）` : ''}</li>`);
      const stale = list(r.stale, x =>
        `<li>#${esc(x.artwork_id)} ${esc(titleOf(x.artwork_id))}：${esc(x.reason || '需重新预览')}</li>`);
      const unrec = list(r.unrecovered, x =>
        `<li>#${esc(x.artwork_id)}：${esc((x.old || []).join('、') || '（根目录）')} → ${esc(x.new || '')} · ${esc(x.status || '')}`
        + ` · 数据库${x.db_ok ? '已恢复' : '未恢复'} / 文件${x.files_ok ? '已恢复' : '未恢复'}`
        + ` · ${esc(x.error || '')}</li>`);
      return `<div class="tagws-apply-result">
        <p class="tagws-apply-sum">已移动 <b>${Number(r.moved) || 0}</b> 个作品 / <b>${Number(r.moved_files) || 0}</b> 张。
          跳过 <b>${(r.stale || []).length}</b> · 失败 <b>${(r.failed || []).length}</b>
          ${(r.unrecovered || []).length ? `<span class="err-text">· 无法回退 <b>${r.unrecovered.length}</b></span>` : ''}</p>
        ${completed ? `<details open><summary>已完成（${r.completed.length}）</summary><ul>${completed}</ul></details>` : ''}
        ${failed ? `<details open><summary>失败（${r.failed.length}）</summary><ul>${failed}</ul></details>` : ''}
        ${stale ? `<details><summary>需重新预览（${r.stale.length}）</summary><ul>${stale}</ul></details>` : ''}
        ${unrec ? `<details open><summary class="err-text">无法自动回退（${r.unrecovered.length}）</summary>
          <p class="tagws-note">已持久记录原址/新址/状态，请按原址核对后再重新预览，切勿重复覆盖。</p><ul>${unrec}</ul></details>` : ''}
        <div class="tagws-action-group">
          <button type="button" class="btn" data-tw="applyRepreview">重新预览</button>
          <button type="button" class="btn ghost" data-tw="applyBack">返回类别设置</button>
        </div>
      </div>`;
    }

    function tagwsApplyPreviewHtml(a) {
      const sc = a.scope || {};
      const ct = a.counts || {};
      const moveCount = Number(ct.move) || 0;
      const n = tagwsApplySelectedCount();
      const rows = (a.items || []).map(it => {
        const checked = a.selected.has(it.artwork_id);
        const detailFiles = (it.files || []).map(f =>
          `<li>${esc(f.from)} → ${esc(f.to || f.from)}</li>`).join('');
        return `<div class="tagws-apply-row is-${esc(it.status)}">
          <label class="tagws-check"><input type="checkbox" data-apply-aid="${esc(it.artwork_id)}"
            ${it.status === 'move' ? '' : 'disabled'} ${checked ? 'checked' : ''}></label>
          <div class="tagws-apply-main">
            <div class="tagws-apply-title"><b>${esc(it.title)}</b>
              <span class="tagws-apply-id">#${esc(it.artwork_id)}</span>
              ${it.author_name ? `<span>${esc(it.author_name)}</span>` : ''}
              <span class="tagws-apply-badge ${esc(it.status)}">${esc(TAGWS_APPLY_LABEL[it.status] || it.status)}</span></div>
            <div class="tagws-apply-meta">${Number(it.image_count) || 0} 张 · ${fmtSize(Number(it.bytes) || 0)}
              · 命中：${esc((it.matched_tags || []).join('、') || '—')} · 优先级 ${Number(it.sort_order) || 0}</div>
            <details class="tagws-apply-detail"><summary>源 / 目标 / 原因</summary>
              <div>源：${esc((it.source_dirs || []).map(x => x || '（图库根目录）').join('、') || '—')}</div>
              <div>目标：${esc(it.target || '—')}</div>
              <div>胜出类别：${esc(it.winner_name || it.winner_category_id || '—')}
                ${it.winner_category_id && it.winner_category_id !== a.cid ? `（${esc(it.winner_category_id)}）` : ''}</div>
              <div>原因：${esc(it.reason || '')}</div>
              ${detailFiles ? `<ul>${detailFiles}</ul>` : ''}
            </details>
          </div>
        </div>`;
      }).join('');
      return `<div class="tagws-apply-sum">
          <span>范围 <b>${Number(sc.candidates) || 0}</b> 个作品</span>
          <span>待移动 <b>${moveCount}</b> 个 / <b>${Number(sc.images) || 0}</b> 张 / ${fmtSize(Number(sc.bytes) || 0)}</span>
          <span>已在目标 ${Number(ct.already) || 0} · 应归其他类 ${Number(ct.other) || 0}
            · 待处理 ${Number(ct.pending) || 0} · 冲突 ${Number(ct.conflict) || 0}</span>
        </div>
        ${a.error ? `<p class="tagws-feedback is-err">${esc(a.error)}</p>` : ''}
        <div class="tagws-apply-list">${rows || '<div class="tagws-empty">这个类别还没有已入库作品</div>'}</div>
        <div class="tagws-apply-actions">
          <label class="tagws-check"><input type="checkbox" id="tagws-apply-all"
            ${moveCount && n === moveCount ? 'checked' : ''} ${moveCount ? '' : 'disabled'}> 全选可移动</label>
          <span id="tagws-apply-count">已选 ${n} / ${moveCount}</span>
          <button type="button" class="btn accent" id="tagws-apply-run" data-tw="applyRun"
            ${n ? '' : 'disabled'}>确认移动（${n} 个作品）</button>
          <button type="button" class="btn ghost" data-tw="applyBack">返回类别设置</button>
        </div>
        ${moveCount ? '' : '<p class="tagws-note">没有可执行的移动项；无绑定或未命中的作品会继续留原址。</p>'}`;
    }

    function tagwsRenderApply() {
      const box = $('#tagws-settings');
      const a = TAGWS.apply;
      if (!box || !a) return;
      let body = '';
      if (a.loading) {
        body = opProgressHtml('tagws-apply-loading', {
          mode: 'flow', text: '正在读取类别作品与目标目录…' }) +
          '<p class="tagws-note">预览只计算，不移动任何文件。</p>';
      } else if (a.phase === 'running') {
        body = '<div id="tagws-apply-progress"></div>'
          + '<div id="tagws-apply-note" class="tagws-apply-note" role="status"></div>';
      } else if (a.phase === 'done' && a.result) {
        body = tagwsApplyResultHtml(a.result);
      } else {
        body = tagwsApplyPreviewHtml(a);
      }
      box.innerHTML = `<div class="tagws-settings-head">
          <h3>应用目录 · ${esc(a.name || '')}</h3>
          <div class="tagws-action-group">
            <button type="button" class="btn ghost" data-tw="applyBack"
              ${a.phase === 'running' ? 'disabled' : ''}>返回类别设置</button>
          </div>
        </div>
        <p class="tagws-note">当前绑定：${esc(a.dir || '未绑定')}。保存绑定只写规则；勾选确认后才移动存量作品。</p>
        ${body}`;
      tagwsApplySyncSelection();
    }

    async function tagwsApplyPreview(cid) {
      const c = TAGWS.cats.find(x => x.category_id === cid);
      if (!c) return;
      if (c.status !== 'active') {
        tagwsStatus('该类别已停用，不能应用目录', true);
        return;
      }
      if (!c.dir_name) {
        tagwsStatus('该类别还没有绑定文件夹', true);
        return;
      }
      const draft = TAGWS.folderDraft[cid] !== undefined
        ? TAGWS.folderDraft[cid] : (c.dir_name || '');
      if (draft !== (c.dir_name || '')) {
        tagwsStatus('绑定目录有未保存修改，请先保存再预览应用目录', true);
        return;
      }
      const preview = { cid, name: c.name, dir: c.dir_name, loading: true,
        phase: 'preview', error: '', items: [], counts: {}, scope: {},
        selected: new Set(), result: null };
      TAGWS.apply = preview;
      TAGWS.status = '';
      TAGWS.statusErr = false;
      tagwsRenderSettings();
      try {
        const r = await api('/api/tags/categories/' + encodeURIComponent(cid)
          + '/apply/preview', { method: 'POST' });
        if (!r || !r.ok) throw new Error((r && r.msg) || '预览失败');
        const a = TAGWS.apply;
        if (a !== preview) return;
        a.loading = false;
        a.items = r.items || [];
        a.counts = r.counts || {};
        a.scope = r.scope || {};
        a.category = r.category || {};
        a.selected = new Set(a.items.filter(x => x.status === 'move')
          .map(x => x.artwork_id));
      } catch (e) {
        const a = TAGWS.apply;
        if (a !== preview) return;
        a.loading = false;
        a.error = e.message || String(e);
      }
      tagwsRenderSettings();
    }

    async function tagwsApplyRun() {
      const a = TAGWS.apply;
      if (!a || a.phase !== 'preview' || a.loading) return;
      const items = (a.items || []).filter(
        x => x.status === 'move' && a.selected.has(x.artwork_id));
      if (!items.length) return;
      const ids = items.map(x => x.artwork_id);
      const expected = items.map(x => ({
        artwork_id: x.artwork_id, target: x.target,
        winner_category_id: x.winner_category_id,
        category_dir: x.category_dir, sort_order: x.sort_order,
        matched_tag_ids: x.matched_tag_ids || [],
        files: (x.files || []).map(f => ({
          page_num: f.page_num, from: f.from, to: f.to,
          size: f.size, mtime_ns: f.mtime_ns, md5: f.md5,
        })),
      }));
      const cid = a.cid;
      a.phase = 'running';
      a.error = '';
      a.result = null;
      tagwsRenderSettings();
      let jobId = null;
      await runWithProgress({
        key: 'tag-cat-apply', mode: 'task', host: '#tagws-apply-progress',
        flowId: 'tagws-apply-flow', countId: 'tagws-apply-count',
        note: 'tagws-apply-note', noteCurrent: true,
        label: '应用目录', unit: '个作品',
        scanText: '正在核对作品与目标目录…',
        countText: (done, total) => total
          ? `已处理 ${done}／${total} 个作品` : '正在准备…',
        task: {
          start: async () => {
            const r = await api('/api/tags/categories/' + encodeURIComponent(cid)
              + '/apply/job', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ artwork_ids: ids, expected }),
            });
            if (!r || r.status !== 'ok') {
              throw new Error((r && r.message) || '启动失败');
            }
            if (!r.job_id) throw new Error('启动失败，缺少任务编号');
            jobId = r.job_id;
            return Object.assign({}, r, { state: 'running', stage: '准备应用目录' });
          },
          read: () => opFetchJson('/api/tags/categories/' + encodeURIComponent(cid)
            + '/apply/job/' + encodeURIComponent(jobId), 5000),
          idOf: () => jobId,
          snapshotOf: r => r,
          intervalMs: 600,
          map: {
            running: s => s.state === 'running',
            error: s => s.state === 'error' ? (s.error || '执行失败') : '',
            result: s => s.result,
            stage: s => s.stage || '应用目录',
            done: s => s.done || 0,
            total: s => s.total || 0,
            current: s => s.current || '',
          },
        },
        onDone: res => {
          const cur = TAGWS.apply;
          if (cur !== a) return;
          cur.phase = 'done';
          cur.result = res || {};
          cur.error = '';
          cur.selected = new Set();
          tagwsRenderSettings();
          try { loadLibrary(); loadStats(); } catch (e) {}
        },
        onError: err => {
          const cur = TAGWS.apply;
          if (cur !== a) return;
          cur.phase = 'preview';
          cur.error = err.message || String(err);
          tagwsRenderSettings();
        },
      });
    }

    function tagwsApplyBack() {
      TAGWS.apply = null;
      TAGWS.status = '';
      TAGWS.statusErr = false;
      tagwsRenderAll();
    }

    return { tagwsRenderApply, tagwsApplyPreview, tagwsApplySyncSelection, tagwsApplyRun, tagwsApplyBack };
  }

  window.VixiqTagApply = { create };
})();
