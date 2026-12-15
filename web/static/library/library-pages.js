(function () {
  'use strict';

  function create({
    $, $$, api, apiErr, esc, esq, toast, libraryView, librarySelection, libSelectionContext,
    loadLibrary, loadStats, loadLibFacets, loadTrashBadge, openLibModal, closeLibModal,
    opModalSeq, opModalSame, runWithProgress,
  }) {
    let pending = null;
    function checkResult(r) {
      const error = apiErr(r);
      if (error || r.status === 'need_choice') throw new Error(error || '删除条件发生变化，请重新确认');
    }

    // 图片视图选中项主键 = "作品ID|页码" → 拆成 delete-pages 接口参数
    function parsePageKey(k) {
      const s = String(k);
      const i = s.lastIndexOf('|');
      return { artwork_id: s.slice(0, i), page_num: parseInt(s.slice(i + 1), 10) || 0 };
    }

    async function libDeleteOne(id) {
      if (!confirm(`把作品 ${id} 移入回收站？\n\n图片文件会一起移入，随时可在「🗑️ 回收站」里恢复。`)) return;
      try {
        const r = await api('/api/library/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [id] }) });
        checkResult(r);
        librarySelection.remove(String(id));
        toast(`已把 ${r.deleted} 个作品移入回收站（可恢复）` + (r.files_removed ? ` · 移动 ${r.files_removed} 个文件` : '') + ' 🗑️', 'ok');
        loadLibrary(); loadStats(); loadTrashBadge();
      } catch (e) { toast('移入回收站失败: ' + e.message, 'err'); }
    }

    // 「删到作品全空」时给出三种选择: 保留作品(0页) / 作品也一并进回收站 / 取消。
    // 为什么不用 confirm: 三选一里 true/false 说不清"取消"和"保留"的区别。
    function _askEmptyChoice(labels) {
      return new Promise((resolve) => {
        openLibModal('这个作品要被删空了', `
          <div class="hint">删掉这些图片后，作品 <b>${esc(labels)}</b> 会变成 <b>0 页</b>。</div>
          <div class="hint" style="margin-top:8px">作品本身怎么处理？</div>
          <div class="btn-row" style="margin-top:12px">
            <button class="btn accent" id="emp-keep">保留作品（显示 0 页）</button>
            <button class="btn danger" id="emp-trash">作品也一并移入回收站</button>
            <button class="btn ghost" id="emp-cancel">取消</button>
          </div>`);
        const k = $('#emp-keep'), t = $('#emp-trash'), c = $('#emp-cancel');
        if (k) k.onclick = () => { closeLibModal(); resolve('keep'); };
        if (t) t.onclick = () => { closeLibModal(); resolve('trash'); };
        if (c) c.onclick = () => { closeLibModal(); resolve(null); };
      });
    }

    // 「删空二选一」弹窗要显示的"是哪些作品"文案。
    // ⚠ 2026-09-18 修的真 bug: 服务端 `would_empty_labels` 是**人读字符串**(如「《标题》· 作者 X」),
    //   不是数组 —— 老代码对它 `.join('、')` 直接抛 TypeError, 被外层 catch 吞掉变成
    //   「移入回收站失败: …join is not a function」toast, 用户看到的就是"点删除没反应、
    //   点几次都一样"(浏览器实测复现)。所以这里两种形状都容错。
    function _emptyChoiceLabels(r) {
      const s = r && r.would_empty_labels;
      if (typeof s === 'string' && s) return s;
      const a = r && r.would_empty;
      if (Array.isArray(a)) return a.join('、');
      return (a === null || a === undefined) ? '' : String(a);
    }

    // 图片视图: 把单张图片移入回收站 (作品|页码)。
    // 后端若发现"这会把作品删空", 会先返回 need_choice 让使用者确认再执行。
    async function _softDeletePages(items) {
      const post = (extra) => api('/api/library/delete-pages', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items, ...(extra || {}) }),
      });
      let r = await post(null);
      if (r && r.status === 'need_choice') {
        const choice = await _askEmptyChoice(_emptyChoiceLabels(r));
        if (choice === null) return null;
        r = await post({ cascade_choice: choice });
      }
      checkResult(r);
      return r;
    }

    async function libDeletePage(aid, pageNum) {
      const pn = Number(pageNum) || 0;
      if (!confirm(`把这张图片移入回收站？（作品 ${aid} · 第 ${pn + 1} 张）\n\n随时可在「🗑️ 回收站」里恢复。`)) return;
      try {
        const r = await _softDeletePages([{ artwork_id: String(aid), page_num: pn }]);
        if (!r) return;
        librarySelection.remove(`${aid}|${pn}`);
        toast(`已把 ${r.pages_deleted} 张图片移入回收站（可恢复）`
              + (r.artworks_trashed ? ` · ${r.artworks_trashed} 个作品一并移入` : '') + ' 🗑️', 'ok');
        loadLibrary(); loadStats(); loadLibFacets(); loadTrashBadge();
      } catch (e) { toast('移入回收站失败: ' + e.message, 'err'); }
    }

    async function libBatchDelete() {
      if (!librarySelection.size) return;
      const imageView = libraryView.getState().libDataView === 'image';
      const keys = librarySelection.keys();
      const items = imageView ? keys.map(parsePageKey) : null;
      if (imageView) {
        if (!confirm(`把选中的 ${items.length} 张图片移入回收站？\n\n随时可在「🗑️ 回收站」里恢复。`)) return;
      } else {
        if (!confirm(`把选中的 ${librarySelection.size} 个作品移入回收站？\n\n图片文件会一起移入，随时可在「🗑️ 回收站」里恢复。`)) return;
      }
      await runWithProgress({
        key: 'lib-batch-delete', host: '#op-progress-host',
        scanText: '正在移入回收站…',
        request: {
          run: async () => {
            if (imageView) {
              // 图片视图: 选中粒度 = 单张图片 (作品|页码), 只删被勾选的页
              const r = await _softDeletePages(items);
              if (!r) return { cancelled: true };
              keys.forEach(librarySelection.remove);
              return { kind: 'image', r };
            }
            // 作品视图: 选中粒度 = 作品, 整个作品移入回收站
            const r = await api('/api/library/delete', { method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ids: keys }) });
            checkResult(r);
            keys.forEach(librarySelection.remove);
            return { kind: 'artwork', r };
          },
          timeout: 180000,
        },
        onDone: (out) => {
          if (!out || out.cancelled) return;
          const r = out.r || {};
          if (out.kind === 'image') {
            toast(`已把 ${r.pages_deleted} 张图片移入回收站（可恢复）`
                  + (r.artworks_trashed ? ` · ${r.artworks_trashed} 个作品一并移入` : '') + ' 🗑️', 'ok');
          } else {
            toast(`已把 ${r.deleted} 个作品移入回收站（可恢复）`
                  + (r.files_removed ? ` · 移动 ${r.files_removed} 个文件` : '') + ' 🗑️', 'ok');
          }
          loadLibrary(); loadStats(); loadLibFacets(); loadTrashBadge();
        },
        onError: (e) => toast('移入回收站失败: ' + e.message, 'err'),
      });
    }

    // 🔗 合并图片: 把选中的多张图片归为同一个作品的多页
    async function openMergeImages() {
      pending = null;
      if (libraryView.getState().libDataView !== 'image' || librarySelection.size < 2) return;
      const keys = librarySelection.keys();
      const items = keys.map(parsePageKey);
      const loaded = libSelectionContext();
      const byAid = {};
      const byKey = {};
      loaded.forEach(w => {
        byAid[w.artwork_id] = byAid[w.artwork_id] || w;
        byKey[w._key] = w;
      });
      const artIds = [...new Set(items.map(it => it.artwork_id))];
      // 只有 pixiv 作品的「原网页页」(origin!== 'merged') 不能搬走 —— 会让原作品缺页,
      // 且合并后无法归属回原作品; **合并附加页**(用户自己并进来的)可以搬, 那正是「反悔合并」。
      // 其他来源/未知来源的作品不受限。后端有完全相同的页级闸门, 这里提前告知免得白操作。
      const blocked = keys.filter(k => {
        const w = byKey[k] || {};
        if (!/^\d+$/.test(String(w.artwork_id || ''))) return false;
        return (w.origin || 'web') !== 'merged';
      });
      if (blocked.length) {
        const names = blocked.slice(0, 3)
          .map(k => { const w = byKey[k] || {}; return `${w.artwork_id}_p${w.page_num}`; })
          .join('、');
        openLibModal('🔗 无法合并', `
          <div class="hint err-text" style="margin-bottom:10px">
            选中的图片里有 <b>${blocked.length} 张是 pixiv 作品的原网页页</b>（${esc(names)}${blocked.length > 3 ? '…' : ''}）。
          </div>
          <div class="hint">pixiv 作品的原网页不能合并到别处：
            <br>· 原作品会因此缺页（原本完整的页数被拆散）；
            <br>· 合并后那些图片也无法再自动归属回原 pixiv 作品。
            <br><br>可以搬的是<b>合并进来的附加页</b>（页码带 * 标记），那属于「反悔合并」。
            <br>其他来源 / 未知来源的图片不受限，可自由合并。</div>
          <div class="modal-actions"><button class="btn ghost" data-page-action="closeLibModal">知道了</button></div>`);
        return;
      }
      const artOptions = artIds.map(aid => {
        const w = byAid[aid] || {};
        const label = w.title ? ` · ${String(w.title).slice(0, 26)}` : '';
        return `<option value="${esq(aid)}">作品 ${esc(aid)}${esc(label)}</option>`;
      }).join('');
      openLibModal(`🔗 合并 ${items.length} 张图片为同一作品`, `
        <div class="hint" style="margin-bottom:10px">将选中的 ${items.length} 张图片合并为一个作品的多页。并入已有作品时页码追加到末尾；新建作品时页码从 0 重排。<b>图片文件只搬进目标作品目录，文件名保持原样</b>（同名才加「 (2)」），不会改成内部编号。</div>
        <div class="be-row"><label><input type="radio" name="merge-target" value="existing" checked> 并入已有作品</label>
          <select class="be-ctl" id="merge-existing">${artOptions}</select></div>
        <div class="be-row"><label><input type="radio" name="merge-target" value="new"> 新建作品</label>
          <input type="text" class="be-ctl" id="merge-new-title" placeholder="新作品标题（可选）"></div>
        <div class="modal-actions">
          <button class="btn accent" data-page-action="saveMergeImages">合并</button>
          <button class="btn ghost" data-page-action="closeLibModal">取消</button>
        </div>`);
      pending = { mode: 'Merge', keys, items, seq: opModalSeq() };
    }

    async function saveMergeImages() {
      const target = pending;
      if (!target || target.mode !== 'Merge' || !opModalSame(target.seq)) return;
      const { items } = target;
      const targetType = ($$('#lib-modal input[name="merge-target"]').find(r => r.checked) || {}).value || 'existing';
      const body = { items, target: targetType };
      if (targetType === 'existing') {
        const tid = $('#merge-existing').value;
        if (!tid) { toast('请选择要合并到的作品', 'err'); return; }
        body.target_id = tid;
      } else {
        body.title = ($('#merge-new-title').value || '').trim();
      }
      await runWithProgress({
        key: 'merge-pages', host: '#op-progress-host', label: '合并图片', unit: '张',
        scanText: '正在合并图片…',
        request: {
          run: () => api('/api/library/merge-pages', { method: 'POST',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
          timeout: 180000,
          validate: r => (!r || r.status !== 'ok')
            ? ((r && (r.message || r.error)) || '合并失败') : '',
        },
        onDone: (r) => {
          toast(`已合并 ${r.pages_moved} 张图片到作品 ${r.target_id}` + (r.artworks_removed?.length ? `（${r.artworks_removed.length} 个源作品已搬空移除）` : '') + `，移动 ${r.files_moved} 个文件 ✓`, 'ok');
          target.keys.forEach(librarySelection.remove);
          if (opModalSame(target.seq)) closeLibModal();
          loadLibrary(); loadStats(); loadLibFacets();
        },
        onError: (e) => toast('合并失败: ' + e.message, 'err'),
      });
    }

    // ✂️ 拆分: 把选中的图片从所属作品里拆出来。两种形态 ——
    //   「每张独立成作品」(split-pages) / 「组成一个新作品」(merge-pages 的新建模式)
    // 文件不移动, 只改数据库归属; 源作品被拆空则自动删除。
    async function openSplitImages() {
      pending = null;
      if (libraryView.getState().libDataView !== 'image' || !librarySelection.size) return;
      const keys = librarySelection.keys();
      const items = keys.map(parsePageKey);
      // 与「合并」完全相同的硬闸门: pixiv 作品(数字ID)的原网页页 (origin!== 'merged')
      // 不能拆 —— 后端 split_pages/merge_pages 都会拦, 这里提前硬阻断, 不让用户白填弹窗。
      // 2026-09-16 旧版只在弹窗里写了行警告, 点了才报错, 应像合并一样直接拦下。
      const loaded = libSelectionContext();
      const byKey = {};
      loaded.forEach(w => { byKey[w._key] = w; });
      const blocked = keys.filter(k => {
        const w = byKey[k] || {};
        if (!/^\d+$/.test(String(w.artwork_id || ''))) return false;
        return (w.origin || 'web') !== 'merged';
      });
      if (blocked.length) {
        const names = blocked.slice(0, 3)
          .map(k => { const w = byKey[k] || {}; return `${w.artwork_id}_p${w.page_num}`; })
          .join('、');
        openLibModal('✂️ 无法拆分', `
          <div class="hint err-text" style="margin-bottom:10px">
            选中的图片里有 <b>${blocked.length} 张是 pixiv 作品的原网页页</b>（${esc(names)}${blocked.length > 3 ? '…' : ''}）。
          </div>
          <div class="hint">pixiv 作品的原网页页不能拆：
            <br>· 原作品会因此缺页（原本完整的页数被拆散）；
            <br>· 拆走后这些图片难以再自动归属回原 pixiv 作品（可用「🪄 认领散落页」找回，但不该先制造混乱）。
            <br><br>能拆的只有<b>合并进来的附加页</b>（页码带 * 标记），那属于「反悔合并」。
            <br>其他来源 / 未知来源的图片不受限，可自由拆分。</div>
          <div class="modal-actions"><button class="btn ghost" data-page-action="closeLibModal">知道了</button></div>`);
        return;
      }
      const nArt = new Set(items.map(it => it.artwork_id)).size;
      openLibModal(`✂️ 拆分 ${items.length} 张图片`, `
        <div class="hint" style="margin-bottom:10px">
          把选中的 ${items.length} 张图片从所属的 ${nArt} 个作品中拆出，<b>文件不会移动</b>，只改数据库归属。
          ${nArt > 1 ? '<br>⚠ 选中的图片来自多个作品，拆出后各作品分别减少对应页数。' : ''}
          <br>⚠ 合并进来的图片其原归属在合并时就已丢弃，<b>无法还原回合并前的作品</b>，拆出只能生成新作品。
          <br>⚠ pixiv 作品的<b>原网页页不能拆</b>（会让原作品缺页）；只有合并进来的附加页可以拆。
        </div>
        <div class="be-row"><label><input type="radio" name="split-mode" value="each" checked> 每张独立成作品</label>
          <span class="hint">新建 ${items.length} 个单页作品</span></div>
        <div class="be-row"><label><input type="radio" name="split-mode" value="group"${items.length < 2 ? ' disabled' : ''}> 组成一个新作品</label>
          <input type="text" class="be-ctl" id="split-new-title" placeholder="新作品标题（可选）"${items.length < 2 ? ' disabled' : ''}></div>
        <div class="modal-actions">
          <button class="btn accent" data-page-action="saveSplitImages">拆分</button>
          <button class="btn ghost" data-page-action="closeLibModal">取消</button>
        </div>`);
      pending = { mode: 'Split', keys, items, seq: opModalSeq() };
    }

    async function saveSplitImages() {
      const target = pending;
      if (!target || target.mode !== 'Split' || !opModalSame(target.seq)) return;
      const { items } = target;
      if (!items.length) return;
      const mode = ($$('#lib-modal input[name="split-mode"]').find(r => r.checked) || {}).value || 'each';
      await runWithProgress({
        key: 'split-pages', host: '#op-progress-host', label: '拆分图片', unit: '张',
        scanText: '正在拆分图片…',
        request: {
          run: async () => {
            if (mode === 'group') {
              const r = await api('/api/library/merge-pages', { method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ items, target: 'new',
                                       title: ($('#split-new-title').value || '').trim() }) });
              return { r, msg: `已拆出 ${r.pages_moved} 张，组成新作品 ${r.target_id}` };
            }
            const r = await api('/api/library/split-pages', { method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ items }) });
            return { r, msg: `已拆出 ${r.pages_moved} 张，每张独立成作品` };
          },
          timeout: 180000,
          validate: x => (!x || !x.r || x.r.status !== 'ok')
            ? ((x && x.r && (x.r.message || x.r.error)) || '拆分失败') : '',
        },
        onDone: ({ r, msg }) => {
          if (r.artworks_removed && r.artworks_removed.length)
            msg += `（${r.artworks_removed.length} 个原作品已搬空并删除）`;
          toast(msg + ' ✓', 'ok');
          target.keys.forEach(librarySelection.remove);
          if (opModalSame(target.seq)) closeLibModal();
          loadLibrary(); loadStats(); loadLibFacets();
        },
        onError: (e) => toast('拆分失败: ' + e.message, 'err'),
      });
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      $('#lib-batch-del').addEventListener('click', libBatchDelete);
      $('#lib-batch-merge').addEventListener('click', openMergeImages);
      $('#lib-batch-split').addEventListener('click', openSplitImages);
      $('#lib-modal').addEventListener('click', event => {
        const button = event.target.closest('[data-page-action]');
        if (!button || button.disabled) return;
        switch (button.dataset.pageAction) {
          case 'saveMergeImages': return saveMergeImages();
          case 'saveSplitImages': return saveSplitImages();
          case 'closeLibModal': return closeLibModal();
        }
      });
    }

    return {
      bind, parsePageKey, libDeleteOne, libDeletePage, libBatchDelete,
      openMergeImages, openSplitImages, saveMergeImages, saveSplitImages,
    };
  }

  window.VixiqLibraryPages = { create };
})();
