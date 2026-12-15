(function () {
  'use strict';

  function create({
    $, $$, api, apiErr, esc, toast, libraryView, librarySelection, parsePageKey, facetData,
    loadLibFacets, loadLibrary, loadStats, sourceOptions, onSourceCustom, makeEditAuthorCombo,
    resolveAuthorInput, askAuthorConflict, openLibModal, closeLibModal, opModalSeq, opModalSame,
    runWithProgress,
  }) {
    let current = null;
    let retryState = null;
    // ✏️ 批量编辑: 弹窗中每个字段带「修改」勾选, 只提交勾选的字段
    let _batchEditOpening = false;
    async function openBatchEdit() {
      if (!librarySelection.size || _batchEditOpening) return;
      const keys = librarySelection.keys();
      const isImg = libraryView.getState().libDataView === 'image';
      const before = opModalSeq();
      _batchEditOpening = true;
      try {
        if (!facetData.authors.length) { try { await loadLibFacets(); } catch (e) { /* ignore */ } }
      } finally { _batchEditOpening = false; }
      // 图片视图选中粒度是「张」, 但作者/类型/R18/来源/标签都是作品级属性 → 归并到所属作品处理
      if (opModalSeq() !== before) return;
      const artIds = isImg ? [...new Set(keys.map(k => parsePageKey(k).artwork_id))] : keys;
      const nSel = keys.length, nArt = artIds.length;
      openLibModal(`✏️ 编辑 · ${isImg ? `${nSel} 张图片（${nArt} 个作品）` : `${nSel} 个作品`}`, `
        ${isImg ? `<div class="hint" style="margin-bottom:8px">⚠ 作者/类型/R18/来源/标签均为作品级属性，将应用到所选图片所属的 <b>${nArt}</b> 个作品（同一作品的其他页也会一并生效）。</div>` : ''}
        <div class="hint" style="margin-bottom:8px">勾选要修改的字段并填写内容；未勾选的字段保持不变。</div>
        <div class="be-row"><label><input type="checkbox" class="be-chk" data-k="author"> 修改作者</label>
          <div class="combo-wrap"><input type="text" class="be-ctl" id="be-author" disabled
            placeholder="作者名（输入有提示：主名/曾用名/ID）；或「名字_ID」/纯ID"><div class="combo-list" id="be-author-combo"></div></div></div>
        <div class="be-row"><label><input type="checkbox" class="be-chk" data-k="type"> 修改类型</label>
          <select class="be-ctl" id="be-type" disabled><option value="0">插画</option><option value="1">漫画</option><option value="2">动图</option></select></div>
        <div class="be-row"><label><input type="checkbox" class="be-chk" data-k="r18"> 修改 R18</label>
          <select class="be-ctl" id="be-r18" disabled><option value="0">否</option><option value="1">是</option></select></div>
        <div class="be-row"><label><input type="checkbox" class="be-chk" data-k="source"> 修改来源</label>
          <select class="be-ctl" id="be-source" disabled>${sourceOptions('')}</select></div>
        <div class="be-row be-col"><label><input type="checkbox" class="be-chk" data-k="tags"> 修改标签</label>
          <input type="text" class="be-ctl" id="be-tags" disabled placeholder="多个标签用逗号/空格分隔，如：壁纸, waifu2x放大">
          <div class="be-tagmode">
            <label><input type="radio" name="be-tagmode" value="replace" class="be-ctl" disabled checked> 替换为这些标签</label>
            <label><input type="radio" name="be-tagmode" value="append" class="be-ctl" disabled> 追加（保留原标签）</label>
            <label><input type="radio" name="be-tagmode" value="clear" class="be-ctl" disabled> 清空全部标签</label>
          </div></div>
        <div class="modal-actions">
          <button class="btn accent" data-batch-action="saveBatchEdit">💾 应用到 ${nArt} 个作品</button>
          <button class="btn ghost" data-batch-action="closeLibModal">取消</button>
        </div>`);
      retryState = null;
      $$('#lib-modal .be-chk').forEach(chk => chk.addEventListener('change', () => {
        const k = chk.dataset.k;
        if (k === 'tags') {
          $$('#lib-modal input[name="be-tagmode"], #lib-modal #be-tags').forEach(el => { el.disabled = !chk.checked; });
        } else {
          $(`#be-${k}`).disabled = !chk.checked;
        }
      }));
      // 批量编辑的来源下拉: 支持「＋ 自定义来源…」/「管理来源…」（不受上面 disabled 勾选控制的 select 也能触发）
      $('#be-source').dataset.prev = '';
      $('#be-source').addEventListener('change', e => onSourceCustom(e.target));
      current = { keys, ids: artIds, seq: opModalSeq() };
      makeEditAuthorCombo($('#be-author'), $('#be-author-combo'));
    }

    const BATCH_PLACE_LABELS = {
      moved: '已归位', already: '无需搬动', not_downloaded: '仅登记变更',
      skipped: '跳过', failed: '失败', unrecovered: '未恢复', unchanged: '未变化',
      reclaimed: '已回收', stale: '状态变化',
    }

    function renderBatchPlacementResult(r, reqBody) {
      const p = r.placement || {};
      const items = (p.items || []).filter(it => it.status !== 'unchanged');
      const c = p.counts || {};
      const retryItems = items
        .filter(it => ['failed', 'skipped'].includes(it.status) && it.retry)
        .map(it => ({
          artwork_id: it.artwork_id,
          expected_author_id: it.retry.expected_author_id,
          targets: it.retry.targets || [],
          pages: it.retry.pages || [],
        }));
      retryState = retryItems.length
        ? { ids: retryItems.map(x => x.artwork_id), items: retryItems,
            author_id: p.author_id || (reqBody && reqBody.author_id) || '' }
        : null;
      const summary = `作者更新 ${p.author_updated || 0} · 已归位 ${c.moved || 0}`
        + ` · 无需搬动 ${c.already || 0} · 仅登记 ${c.not_downloaded || 0}`
        + ` · 跳过 ${c.skipped || 0} · 已回收 ${c.reclaimed || 0}`
        + ` · 状态变化 ${c.stale || 0}`
        + ` · 失败 ${(c.failed || 0) + (c.unrecovered || 0)}`;
      const rows = items.map(it => {
        const label = BATCH_PLACE_LABELS[it.status] || it.status;
        const meta = `作品 ${esc(it.artwork_id)} · 本地文件 ${it.files || 0}`
          + ` · ${it.author_saved ? '作者已更新' : '作者未变更'}`
          + (it.moved ? ` · 已搬 ${it.moved}` : '');
        const targets = (it.targets || []).map(t => `<div>目标：${esc(t)}</div>`).join('');
        return `<div class="be-place-item">`
          + `<div class="be-place-head"><strong>${esc(it.title || it.artwork_id)}</strong>`
          + `<span class="be-place-badge is-${esc(it.status)}">${esc(label)}</span></div>`
          + `<div class="be-place-meta">${esc(meta)}</div>`
          + (it.reason ? `<div class="be-place-reason">${esc(it.reason)}</div>` : '')
          + (targets ? `<div class="be-place-target">${targets}</div>` : '')
          + `</div>`;
      }).join('');
      const html = `<div class="hint be-place-summary">作者归位：${esc(summary)}</div>`
        + (rows ? `<div class="be-place-list">${rows}</div>`
                : `<div class="hint">作者未变化，无需归位。</div>`)
        + `<div class="modal-actions">`
        + (retryItems.length
            ? `<button class="btn" id="be-place-retry" data-batch-action="batchPlacementRetry">重试失败项 (${retryItems.length})</button>`
            : '')
        + `<button class="btn accent" data-batch-action="batchPlacementDone">完成</button></div>`;
      openLibModal(`✏️ 编辑 · 作者归位结果${r.name ? '（' + r.name + '）' : ''}`, html);
      if (retryState) retryState.seq = opModalSeq();
    }

    function batchPlacementDone() {
      if (current) current.keys.forEach(librarySelection.remove);
      closeLibModal();
      loadLibrary(); loadStats(); loadLibFacets();
    }

    async function batchPlacementRetry() {
      const st = retryState;
      if (!st || !st.ids.length) return;
      if (!opModalSame(st.seq)) return;
      const body = { ids: st.ids, author_id: st.author_id,
        retry_placement: true, expected_items: st.items };
      let placement = null;
      await runWithProgress({
        key: 'batch-edit-place-retry', host: '#op-progress-host', label: '作者归位重试', unit: '个',
        scanText: '正在重试归位…',
        request: {
          run: async () => {
            placement = await api('/api/library/batch-update', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            });
            const error = apiErr(placement);
            if (error) { placement = null; throw new Error(error); }
            return { n: st.ids.length };
          },
          timeout: 180000,
        },
        onDone: () => {},
        onError: (e) => toast('归位重试失败: ' + e.message, 'err'),
      });
      if (retryState !== st || !opModalSame(st.seq)) return;
      if (placement && placement.placement) renderBatchPlacementResult(placement, body);
      else if (placement) { toast(`已重试 ${st.ids.length} 个作品`, 'ok'); batchPlacementDone(); }
    }

    async function saveBatchEdit() {
      const target = current;
      if (!target || !opModalSame(target.seq)) return;
      const { ids } = target;
      const body = { ids };
      const on = k => $(`#lib-modal .be-chk[data-k="${k}"]`).checked;
      if (on('author')) Object.assign(body, resolveAuthorInput(
        $('#be-author').value, $('#be-author').dataset.authorId));
      if (on('type')) body.illust_type = parseInt($('#be-type').value, 10);
      if (on('r18')) body.is_r18 = parseInt($('#be-r18').value, 10);
      if (on('source')) body.source = $('#be-source').value;
      if (on('tags')) {
        body.tag_mode = ($$('#lib-modal input[name="be-tagmode"]').find(r => r.checked) || {}).value || 'replace';
        body.tags = $('#be-tags').value.split(/[,，、;；\s]+/).map(s => s.trim()).filter(Boolean);
      }
      if (Object.keys(body).length <= 1) { toast('请至少勾选一个要修改的字段', 'err'); return; }
      let placement = null;
      const submit = async (b) => {
        const r = await api('/api/library/batch-update', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(b),
        });
        const error = apiErr(r);
        if (error) throw new Error(error);
        if (r && r.status === 'conflict') {
          if (!opModalSame(target.seq)) return null;
          askAuthorConflict(r.conflicts || [], b, async (b2) => {
            if (!opModalSame(target.seq)) return;
            try {
              const rr = await submit(b2);
              if (rr && rr.placement && opModalSame(target.seq)) renderBatchPlacementResult(rr, b2);
            } catch (e) { toast('批量编辑失败: ' + e.message, 'err'); }
          });
          return null;
        }
        if (r && r.placement && (r.placement.items || []).length) return r;
        toast(`已更新 ${r.updated} 个作品 ✓${r.name ? '（作者：' + r.name + '）' : ''}`, 'ok');
        target.keys.forEach(librarySelection.remove);
        if (opModalSame(target.seq)) closeLibModal();
        loadLibrary(); loadStats(); loadLibFacets();
        return null;
      };
      await runWithProgress({
        key: 'batch-edit', host: '#op-progress-host', label: '批量编辑', unit: '个',
        scanText: '正在更新作品…',
        request: {
          run: async () => { placement = await submit(body); return { n: ids.length }; },
          timeout: 180000,
        },
        onDone: () => {},
        onError: (e) => toast('批量编辑失败: ' + e.message, 'err'),
      });
      if (placement && opModalSame(target.seq)) renderBatchPlacementResult(placement, body);
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      $('#lib-batch-edit').addEventListener('click', openBatchEdit);
      $('#lib-modal').addEventListener('click', event => {
        const button = event.target.closest('[data-batch-action]');
        if (!button || button.disabled) return;
        switch (button.dataset.batchAction) {
          case 'saveBatchEdit': return saveBatchEdit();
          case 'batchPlacementRetry': return batchPlacementRetry();
          case 'batchPlacementDone': return batchPlacementDone();
          case 'closeLibModal': return closeLibModal();
        }
      });
    }

    return { bind, openBatchEdit, saveBatchEdit, batchPlacementRetry, batchPlacementDone };
  }

  window.VixiqLibraryBatch = { create };
})();
