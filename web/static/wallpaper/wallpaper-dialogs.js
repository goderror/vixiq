(function () {
  'use strict';

  function create({
    shared, toast, wallEntryById, esc, safeThumb, openLightbox, rememberModalFocus,
    openLibModal, $, wallAction, closeLibModal, wallFilesLoad, loadTrashBadge, fmtSize,
  }) {
    const { WFA } = shared;

    async function wallCopyText(text, okText) {
      try {
        await navigator.clipboard.writeText(String(text || ''));
        toast(okText || '已复制', 'ok');
      } catch (e) {
        toast('复制失败，请手动选择路径', 'err');
      }
    }

    function wallLibraryDetails(entryId) {
      const f = wallEntryById(entryId);
      if (!f || f.kind !== 'library') return;
      const key = f.entry_id;
      const srcAid = f.source_artwork_id || '';
      const sourceUrl = /^https?:\/\//i.test(f.source_url || '') ? f.source_url : '';
      const srcOwner = srcAid
        ? `${f.source_title || f.title || srcAid}${f.source_page_num == null ? '' : ' · 第 ' + (f.source_page_num + 1) + ' 张'}`
        : '未知来源';
      const ownerTitle = f.owner_title || f.artwork_id;
      const owner = ownerTitle
        ? `${ownerTitle}${f.page_num == null ? ' · 已关联作品 · 未指定具体图片' : ' · 第 ' + (f.page_num + 1) + ' 张'}`
        : '未归属';
      const ownerMode = f.owner_mode === 'manual' ? '人工指定'
        : f.owner_mode === 'cleared' ? '已解除' : '继承来源';
      const status = f.source_status === 'missing' ? '源文件缺失（壁纸侧信息仍保留）'
        : f.source_status === 'outside' ? '源文件不在图库根内（仅壁纸记录）' : '正常';
      const available = (f.source_status == null || f.source_status === 'ok') && !!f.thumb;
      // 图库原图也能直接设为桌面壁纸 (走 /api/wallpaper/apply, 只认库内已下载页)
      const canDesktop = available && !!(f.source_artwork_id || f.artwork_id);
      const groups = [
        ['查看', [
          ['preview', '预览原图'],
          ...(srcAid ? [['work', '在图库中查看来源作品']] : []),
        ]],
        ...(canDesktop ? [['设置', [['desktop', '设为桌面壁纸']]]] : []),
        ['整理', [
          ['owner', '更改壁纸归属'],
          ['group', '移动到分组'],
          ['rename', '重命名'],
          [f.favorite ? 'unfavorite' : 'favorite', f.favorite ? '取消收藏' : '收藏'],
          ['labels', '壁纸标签…'],
        ]],
        ['移除', [['trash', '移出壁纸库…']]],
      ];
      wallModal('图库原图详情与操作', `<div class="wf-detail">${available
        ? `<img class="wf-detail-img" src="${esc(safeThumb(f.thumb, f))}" alt="图库原图预览">`
        : `<div class="wf-detail-img wf-detail-unavailable">来源不可用<br>${esc(status)}</div>`}<div>
        <strong>${esc(f.name)}</strong>
        <p>来源：图库原图 · 壁纸侧信息独立保存，不修改图库文件与作品元数据</p>
        <p>来源作品：${esc(srcOwner)}</p>
        <p>壁纸归属：${esc(owner)}（${esc(ownerMode)}）</p>
        <p>归属作者：${esc(f.owner_author_name || '无')}</p>
        <p>作品标签（只读）：${esc((f.artwork_tags || []).join('、') || '无')}</p>
        <p>自定义分组：${esc(f.group_name || '未分组')}</p>
        <p>壁纸标签：${esc((f.labels || []).join('、') || '无')}</p>
        <p>来源状态：${esc(status)}</p>
        <p class="wf-path-text">完整路径：${esc(f.path || f.rel || '')}</p>
        <button id="wf-lib-copy" type="button" class="btn ghost">复制完整路径</button>
        ${sourceUrl ? `<a class="btn" href="${esc(sourceUrl)}" target="_blank" rel="noopener noreferrer">查看来源链接 ↗</a>` : ''}
        </div></div>
        <div class="wf-detail-actions">${groups.map(([label, actions]) => `<div><h4>${label}</h4>${actions.map(([id, title]) => `<button class="btn${id === 'trash' ? ' danger' : ''}" data-wall-action="${id}" data-entry-id="${esc(key)}">${title}</button>`).join('')}</div>`).join('')}</div>`);
      const copyBtn = document.getElementById('wf-lib-copy');
      if (copyBtn) copyBtn.onclick = () => wallCopyText(f.path || f.rel, '已复制完整路径');
    }

    function wallFilesPreview(name) {
      const f = shared.WFD?.items.find(x => x.name === name);
      if (!f) return;
      openLightbox({ page_num: 0, url: f.url, width: f.width, height: f.height, file_size: f.size,
        title: f.name, author_name: f.author_name, is_r18: f.is_r18 == null ? 1 : f.is_r18, artwork_id: '' }, null, null);
    }

    function wallModal(title, html) {
      ++WFA.workSeq;
      // 记录打开弹窗前的入口, 关闭后恢复; 批量动作另走 id 版恢复。
      const ret = document.activeElement;
      rememberModalFocus(ret && ret.closest && ret.closest('#tab-wallpapers') ? ret : null, null);
      openLibModal(title, `<div id="wf-modal-content"><div id="wf-modal-progress"></div>${html}</div><p id="wf-modal-error" class="err-text" role="alert"></p>`);
      const box = document.querySelector('#lib-modal .modal-box');
      if (box) {
        const first = box.querySelector(
          'button:not([disabled]), [href], input:not([disabled]), '
          + 'select:not([disabled]), textarea:not([disabled])');
        if (first) first.focus();
        else {
          box.setAttribute('tabindex', '-1');
          box.focus();
        }
      }
      $('#wf-modal-content').addEventListener('click', e => {
        const action = e.target.closest('[data-wall-action]');
        if (action) wallAction(action.dataset.wallAction, [action.dataset.entryId]);
      });
    }
    function wallError(e) { const el = $('#wf-modal-error'); if (el) el.textContent = e.message || String(e); else toast(String(e), 'err'); }
    function wallCancel() { if (!WFA.busy) { ++WFA.workSeq; closeLibModal(); } }
    function wallFooter(text = '保存') { return `<div class="modal-actions"><button class="btn ghost" data-wf-command="wallCancel">取消</button><button id="wf-save" class="btn accent">${text}</button></div>`; }
    function wallBindSave(fn) {
      $('#wf-save').addEventListener('click', async () => {
        if (WFA.busy) return;
        WFA.busy = true; $('#lib-modal').dataset.wallBusy = '1'; $('#wf-save').disabled = true; $('#wf-modal-error').textContent = '';
        try { const result = await fn(); if (result === false) return; ++WFA.workSeq; delete $('#lib-modal').dataset.wallBusy; closeLibModal(); await wallFilesLoad(); loadTrashBadge(); }
        catch (e) { wallError(e); }
        finally { delete $('#lib-modal').dataset.wallBusy; WFA.busy = false; if ($('#wf-save')) $('#wf-save').disabled = false; }
      });
    }
    function wallDetails(name) {
      if (WFA.busy) return;
      const f = shared.WFD?.items.find(x => x.name === name);
      if (!f) return;
      const source = /^https?:\/\//i.test(f.source_url || '') ? f.source_url : '';
      const owner = f.artwork_id
        ? `${f.title || f.artwork_id}${f.page_num == null ? ' · 已关联作品 · 未指定具体图片' : ' · 第 ' + (f.page_num + 1) + ' 张'}`
        : '未归属';
      wallModal('壁纸详情与操作', `<div class="wf-detail"><img class="wf-detail-img" src="${esc(safeThumb(f.thumb, f))}" alt="壁纸预览"><div>
        <strong>${esc(f.name)}</strong><p>${f.width} × ${f.height} · ${fmtSize(f.size)} · ${esc(f.format)}</p>
        <p>所属作品：${esc(owner)}</p>
        <p>作品作者：${esc(f.author_name || '无')}</p>
        <p>作品标签（只读）：${esc((f.artwork_tags || []).join('、') || '无')}</p>
        <p>自定义分组：${esc(f.group_name || '未分组')}</p><p>壁纸标签：${esc((f.labels || []).join('、') || '无')}</p>
        <p class="wf-path-text">完整路径：${esc(f.path || f.dir || '')}${f.path || f.dir ? '' : esc(f.name)}</p>
        <button id="wf-detail-copy" type="button" class="btn ghost">复制完整路径</button>
        ${source ? `<a class="btn" href="${esc(source)}" target="_blank" rel="noopener noreferrer">查看来源链接 ↗</a>` : '<span class="muted">尚无来源链接</span>'}</div></div>
        <div class="wf-detail-actions">${[
          ['查看', [['preview', '预览壁纸文件'], ...(f.artwork_id ? [['work', '在图库中查看作品']] : [])]],
          ['设置', [['desktop', '设为桌面壁纸']]],
          ['整理', [['owner', '更改所属作品'], ['group', '移动到分组'], ['rename', '重命名'], [f.favorite ? 'unfavorite' : 'favorite', f.favorite ? '取消收藏' : '收藏'], ['labels', '壁纸标签…']]],
          ['移除', [['trash', '移入应用回收站…'], ['delete', '送入 Windows 回收站…']]]
        ].map(([label, actions]) => `<div><h4>${label}</h4>${actions.map(([id, title]) => `<button class="btn${id === 'delete' ? ' danger' : ''}" data-wall-action="${id}" data-entry-id="file:${esc(name)}">${title}</button>`).join('')}</div>`).join('')}</div>`);
      const copyBtn = document.getElementById('wf-detail-copy');
      if (copyBtn) copyBtn.onclick = () => wallCopyText(f.path || f.dir || f.name, '已复制完整路径');
    }

    return {
      wallCopyText, wallLibraryDetails, wallFilesPreview, wallModal, wallError, wallCancel,
      wallFooter, wallBindSave, wallDetails,
    };
  }

  window.VixiqWallpaperDialogs = { create };
})();
