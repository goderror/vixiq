(function () {
  'use strict';

  function create({
    $, $$, api, esc, toast, libFocusArtwork,
  }) {
    // ===== 设置页 · 📋 操作记录 (增/改/删审计) =====
    let opData = null;
    let readSeq = 0;
    let _opFilter = 'all';

    async function loadOperations() {
      const seq = ++readSeq;
      try {
        const r = await api('/api/logs/operations?limit=300');
        if (seq !== readSeq || !Array.isArray(r?.items)) return;  // 读取失败时保留上次成功加载的记录
        opData = r;
        paintOps();
      } catch (e) { /* 忽略: 设置页面板静默失败不影响主流程 */ }
    }

    function paintOps() {
      const r = opData;
      if (!r) return;
      const c = r.counts || {};
      const set = (id, v) => { const el = $(id); if (el) el.textContent = v; };
      set('#op-cnt-all', r.total || 0);
      set('#op-cnt-add', c.add || 0);
      set('#op-cnt-update', c.update || 0);
      set('#op-cnt-delete', c.delete || 0);
      $$('.op-filter').forEach(b => b.classList.toggle('active', b.dataset.op === _opFilter));
      const box = $('#op-list');
      if (!box) return;
      let items = r.items || [];
      if (_opFilter !== 'all') items = items.filter(x => x.kind === _opFilter);
      if (!items.length) { box.innerHTML = '<div class="log-empty">暂无操作记录…</div>'; return; }
      box.innerHTML = items.map(x => {
        const cls = x.kind === 'add' ? 'add' : (x.kind === 'delete' ? 'del' : 'upd');
        const ids = (x.ids || []).map(i =>
          `<span class="id-chip" title="点击跳到图库定位这个作品" data-ops-action="focus" data-id="${esc(i)}">${esc(i)}</span>`).join('');
        return `<div class="op-item">` +
          `<span class="op-badge ${cls}">${esc(x.kind_label || x.kind || '')}</span>` +
          `<span class="op-time">${esc(x.ts || '')}</span>` +
          `<span class="op-act">${esc(x.action || '')}</span>` +
          `<span class="op-detail" title="${esc(x.detail || '')}">${esc(x.detail || '')}</span>` +
          (ids ? `<span class="op-ids">${ids}</span>` : '') +
          `</div>`;
      }).join('');
    }

    function filterOps(k) { _opFilter = k; paintOps(); }

    async function clearOperations() {
      if (!confirm('清空全部操作记录？（只删除这份审计文本，不影响图库数据）')) return;
      try {
        const r = await api('/api/logs/operations/clear', { method: 'POST' });
        if (r?.status !== 'ok') throw new Error(r?.error || '未能清空操作记录');
        toast(`已清空 ${r.cleared || 0} 条操作记录 ✓`, 'ok');
        ++readSeq;
        opData = { items: [], total: 0, counts: { add: 0, update: 0, delete: 0 } };
        paintOps();
      } catch (e) { toast('清空失败: ' + e.message, 'err'); }
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      document.addEventListener('click', event => {
        const button = event.target.closest?.('[data-ops-action]');
        if (!button || button.disabled) return;
        const d = button.dataset;
        switch (d.opsAction) {
          case 'load': return loadOperations();
          case 'clear': return clearOperations();
          case 'filter': return filterOps(d.op);
          case 'focus': return libFocusArtwork(d.id);
        }
      });
    }

    return { bind, loadOperations, clearOperations };
  }

  window.VixiqOperationLog = { create };
})();
