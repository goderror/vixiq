(function () {
  'use strict';

  function create({
    shared, esc, safeThumb, $, api, libraryTrash, fmtSize, loadTrashBadge, wallPost,
    wallFilesLoad, openLibModal, toast, runWithProgress,
  }) {
    const { WFA } = shared;

    let loadSeq = 0;
    let wallTrashItems = [];
    let wallTrashLibItems = [];

    function wallTrashLibHtml(f) {
      const status = f.source_status === 'missing' ? '来源缺失'
        : f.source_status === 'outside' ? '来源不在图库根内' : '';
      const detail = ['图库原图', String(f.removed_at || '').slice(0, 16), status]
        .filter(Boolean).join(' · ');
      const kept = [
        f.favorite ? '已收藏' : '未收藏',
        f.group_name || '未分组',
        (f.labels || []).length ? '壁纸标签：' + f.labels.join('、') : '',
      ].filter(Boolean).join(' · ');
      return `<article class="wf-trash-lib" data-lib-entry="${esc(f.entry_id)}">
        ${f.thumb ? `<img src="${esc(safeThumb(f.thumb, f))}" alt="">`
          : `<span class="wf-trash-noimg">${esc(status || '来源不可用')}</span>`}
        <div><strong>${esc(f.name)}</strong><p>${esc(detail)}</p><p class="muted">${esc(kept)}</p></div>
        <button class="btn" data-lib-restore="${esc(f.entry_id)}">恢复</button>
        <button class="btn danger" data-lib-purge="${esc(f.entry_id)}">移除记录</button>
      </article>`;
    }

    async function wallTrashLoad() {
      const seq = ++loadSeq;
      const cont = $('#trash-result');
      try {
        const r = await api('/api/wallpaper/trash');
        if (seq !== loadSeq || libraryTrash.getKind() !== 'wallpaper') return;   // 期间已切到别的回收站视图, 丢弃迟到回包
        if (!r?.ok) throw new Error(r?.msg || '读取失败');
        wallTrashItems = r.items || [];
        wallTrashLibItems = r.library_items || [];
        const total = wallTrashItems.length + wallTrashLibItems.length;
        $('#trash-total').textContent = total
          ? `共 ${total} 项` + (wallTrashLibItems.length
            ? `（文件 ${wallTrashItems.length} · 原图引用 ${wallTrashLibItems.length}）` : '')
          : '';
        $('#trash-restore-all').disabled = $('#trash-purge-all').disabled = !total;
        const fileHtml = wallTrashItems.length
          ? '<div class="wf-trash-list">' + wallTrashItems.map(f => `<article><img src="${esc(safeThumb(f.thumb, f))}" alt=""><div><strong>${esc(f.name)}</strong><p>${fmtSize(f.size)} · ${esc(f.trashed_at)}</p></div><button class="btn" data-wall-restore="${f.id}">恢复</button><button class="btn danger" data-wall-purge="${f.id}">从磁盘删除</button></article>`).join('') + '</div>'
          : '';
        const libHtml = wallTrashLibItems.length
          ? '<div class="wf-trash-section-title">已移除的原图引用</div><div class="wf-trash-list">'
            + wallTrashLibItems.map(wallTrashLibHtml).join('') + '</div>'
          : '';
        cont.innerHTML = total ? fileHtml + libHtml : '<div class="hint">壁纸回收站是空的</div>';
        if (!cont._wallBound) {
          cont._wallBound = true;
          cont.addEventListener('click', e => {
            const fileBtn = e.target.closest('[data-wall-restore],[data-wall-purge]');
            if (fileBtn) {
              wallTrashAct(fileBtn.dataset.wallRestore ? 'restore' : 'purge',
                [fileBtn.dataset.wallRestore || fileBtn.dataset.wallPurge]);
              return;
            }
            const libBtn = e.target.closest('[data-lib-restore],[data-lib-purge]');
            if (libBtn) {
              wallTrashLibAct(libBtn.dataset.libRestore ? 'restore' : 'purge',
                [libBtn.dataset.libRestore || libBtn.dataset.libPurge]);
            }
          });
        }
        loadTrashBadge();
      } catch (e) {
        if (seq !== loadSeq || libraryTrash.getKind() !== 'wallpaper') return;
        cont.innerHTML = `<div class="hint err-text">${esc(e.message)}</div>`;
      }
    }
    async function wallTrashAct(action, ids, skipConfirm) {
      if (WFA.busy) return;
      if (!skipConfirm && !confirm(action === 'restore'
        ? `恢复所选 ${ids.length} 张壁纸？同名冲突会跳过。`
        : `将所选 ${ids.length} 张壁纸送入 Windows 回收站？应用内记录会移除。`)) return;
      WFA.busy = true;
      try {
        await runWithProgress({
          key: 'wall-trash-act', host: '#op-progress-host',
          label: action === 'restore' ? '恢复壁纸' : '回收壁纸', unit: '张',
          scanText: action === 'restore' ? '正在恢复壁纸…' : '正在送入 Windows 回收站…',
          request: {
            run: () => wallPost('/api/wallpaper/trash/' + action, { ids }),
            timeout: 180000,
          },
          onDone: async (r) => {
            await wallTrashLoad(); await wallFilesLoad();
            if (r.failed?.length) {
              openLibModal('部分壁纸未处理',
                `<p>完成 ${r.done} 张，以下项目保留：</p><p>${r.failed.map(esc).join('<br>')}</p>`);
            } else {
              toast(`已${action === 'restore' ? '恢复' : '回收'} ${r.done} 张`, 'ok');
            }
          },
          onError: (e) => toast(e.message, 'err'),
        });
      } finally { WFA.busy = false; }
    }
    async function wallTrashLibAct(action, ids, skipConfirm) {
      if (WFA.busy) return;
      if (!skipConfirm && !confirm(action === 'restore'
        ? `恢复所选 ${ids.length} 项原图引用？收藏、分组、标签和归属会保留。`
        : `移除所选 ${ids.length} 项原图引用的壁纸记录？图库源文件不会删除。`)) return;
      WFA.busy = true;
      try {
        await runWithProgress({
          key: 'wall-trash-lib-act', host: '#op-progress-host',
          label: action === 'restore' ? '恢复原图引用' : '移除引用记录', unit: '项',
          scanText: action === 'restore' ? '正在恢复原图引用…' : '正在移除引用记录…',
          request: {
            run: () => wallPost('/api/wallpaper/trash/library/' + action,
                                { entry_ids: ids }),
            timeout: 180000,
          },
          onDone: async (r) => {
            await wallTrashLoad(); await wallFilesLoad();
            if (r.failed?.length) {
              openLibModal('部分原图引用未处理',
                `<p>完成 ${r.done} 项，以下项目保留：</p><p>${r.failed.map(esc).join('<br>')}</p>`);
            } else {
              toast(`已${action === 'restore' ? '恢复' : '移除'} ${r.done} 项原图引用`, 'ok');
            }
          },
          onError: (e) => toast(e.message, 'err'),
        });
      } finally { WFA.busy = false; }
    }
    let _wallTrashAllBusy = false;
    async function wallTrashAll(action) {
      if (_wallTrashAllBusy || WFA.busy) return;
      // 文件处理完成会刷新列表，两批操作必须使用同一次确认的目标。
      const fileIds = wallTrashItems.map(x => x.id);
      const entryIds = wallTrashLibItems.map(x => x.entry_id);
      const files = fileIds.length, libs = entryIds.length;
      if (!files && !libs) return;
      if (!confirm(action === 'restore'
        ? `恢复全部 ${files} 个文件和 ${libs} 项原图引用？`
        : `将全部 ${files} 个文件送入 Windows 回收站，并移除 ${libs} 项原图引用的壁纸记录？图库源文件不会删除。`)) return;
      _wallTrashAllBusy = true;
      try {
        if (files) await wallTrashAct(action, fileIds, true);
        if (libs) await wallTrashLibAct(action, entryIds, true);
      } finally { _wallTrashAllBusy = false; }
    }

    return {
      wallTrashLoad, wallTrashAll,
    };
  }

  window.VixiqWallpaperTrash = { create };
})();
