(function () {
  'use strict';

  function create({
    shared, esc, safeThumb, fmtSize, toast, openLightbox, wallModal, $, wallCopyText, api,
    apiErr, WF_SCAN, wallFilterEntries, wallSortEntries, wallEntryHasArtworkTag,
    wallFilterCount, wallSyncSelectionUI, wallSyncFiltersUI, wallSyncSortUI,
    wallSyncScopeUI, wallPaintSearchClear, wallSyncScanChip,
  }) {
    const { WFA, WF_SEL, WF_LIB_SEL } = shared;

    function wallFilesCard(f) {
      const key = 'file:' + f.name;
      const owner = f.artwork_id ? `${f.title || f.artwork_id}${f.page_num == null ? ' · 已关联作品 · 未指定具体图片' : ' · 第 ' + (f.page_num + 1) + ' 张'}` : '未归属';
      return `<article class="wf-card${f.current ? ' is-current' : ''}${WF_SEL.has(f.name) ? ' is-selected' : ''}" data-entry-id="${esc(key)}">
        <label class="wf-pick"><input type="checkbox" data-name="${esc(f.name)}" aria-label="选择 ${esc(f.name)}"${WF_SEL.has(f.name) ? ' checked' : ''}></label>
        <div class="wf-card-actions">
          <button type="button" class="wf-card-act wf-fav${f.favorite ? ' is-fav' : ''}"
                  data-wall-fav="${esc(key)}" aria-pressed="${f.favorite ? 'true' : 'false'}"
                  aria-label="${f.favorite ? '取消收藏' : '收藏'} ${esc(f.name)}"
                  title="${f.favorite ? '取消收藏' : '收藏'}">${f.favorite ? '★' : '☆'}</button>
          <button type="button" class="wf-card-act wf-del" data-wall-del="${esc(key)}"
                  data-wf-menu="wf-batch-menu" data-wf-batch-start="trash"
                  aria-haspopup="menu" aria-controls="wf-batch-menu" aria-expanded="false"
                  aria-label="为 ${esc(f.name)} 选择回收方式" title="选择回收方式">🗑️</button>
          <button class="wf-more" data-wall-more="${esc(key)}" aria-label="更多操作 ${esc(f.name)}">⋯</button>
        </div>
        <button class="wf-thumb" data-preview="${esc(f.name)}" aria-label="预览 ${esc(f.name)}">
          <img src="${esc(safeThumb(f.thumb, f))}" alt="" loading="lazy" data-wf-image>
          ${f.current ? '<span class="wf-cur">当前桌面</span>' : ''}</button>
        <div class="wf-meta"><div class="wf-name">${f.favorite ? '★ ' : ''}${esc(f.name)}</div>
          <div class="wf-line">${esc(owner)}</div>
          <div class="wf-line">${esc(f.author_name || '')} ${f.width}×${f.height} · ${fmtSize(f.size)} · ${esc(f.format)}</div>
          <div class="wf-badges"><span class="wf-tag ${f.artwork_id ? '' : 'orphan'}">${esc(f.group_name || '未分组')}</span>${f.identity_pending ? '<span class="wf-tag pending" title="索引身份待后台核验；安全模式下图片保持占位">待核验</span>' : ''}${(f.labels || []).map(t => `<span class="wf-tag">${esc(t)}</span>`).join('')}</div>
        </div></article>`;
    }

    function wallLibraryCard(f) {
      const key = f.entry_id;
      const owner = f.artwork_id ? `${f.owner_title || f.artwork_id}${f.page_num == null ? ' · 已关联作品 · 未指定具体图片' : ' · 第 ' + (f.page_num + 1) + ' 张'}` : '未归属';
      const authorLine = f.owner_author_name && f.owner_author_name !== f.author_name
        ? `归属 ${f.owner_author_name} · 来源 ${f.author_name || '未知'}`
        : (f.owner_author_name || f.author_name || '');
      const status = f.source_status === 'missing' ? '来源文件缺失'
        : f.source_status === 'outside' ? '来源不在图库根内' : '';
      const available = (f.source_status == null || f.source_status === 'ok') && !!f.thumb;
      const selected = WF_LIB_SEL.has(key);
      return `<article class="wf-card wf-lib-card${f.current ? ' is-current' : ''}${selected ? ' is-selected' : ''}" data-entry-id="${esc(key)}">
        <label class="wf-pick"><input type="checkbox" data-lib-id="${esc(key)}" aria-label="选择 ${esc(f.name)}"${selected ? ' checked' : ''}></label>
        <div class="wf-card-actions">
          <button type="button" class="wf-card-act wf-fav${f.favorite ? ' is-fav' : ''}"
                  data-lib-fav="${esc(key)}" aria-pressed="${f.favorite ? 'true' : 'false'}"
                  aria-label="${f.favorite ? '取消收藏' : '收藏'} ${esc(f.name)}"
                  title="${f.favorite ? '取消收藏' : '收藏'}">${f.favorite ? '★' : '☆'}</button>
          <button type="button" class="wf-card-act wf-del" data-wall-del="${esc(key)}"
                  data-wf-menu="wf-batch-menu" data-wf-batch-start="trash"
                  aria-haspopup="menu" aria-controls="wf-batch-menu" aria-expanded="false"
                  aria-label="为 ${esc(f.name)} 选择回收方式" title="选择回收方式">🗑️</button>
          <button class="wf-more" data-lib-more="${esc(key)}" aria-label="更多操作 ${esc(f.name)}">⋯</button>
        </div>
        <button class="wf-thumb" data-preview-lib="${esc(key)}" aria-label="预览 ${esc(f.name)}">
          ${available ? `<img src="${esc(safeThumb(f.thumb, f))}" alt="" loading="lazy" data-wf-image>`
            : `<span class="wf-thumb-unavailable">${esc(status || '来源不可用')}</span>`}
          ${f.current ? '<span class="wf-cur">当前桌面</span>' : ''}</button>
        <div class="wf-meta"><div class="wf-name">${f.favorite ? '★ ' : ''}${esc(f.name)}</div>
          <div class="wf-line">${esc(owner)}</div>
          <div class="wf-line">${esc(authorLine)} ${fmtSize(f.size)} · ${esc(f.format || '')}</div>
          <div class="wf-badges"><span class="wf-tag lib">图库原图</span><span class="wf-tag ${f.artwork_id ? '' : 'orphan'}">${esc(f.group_name || '未分组')}</span>${(f.labels || []).map(t => `<span class="wf-tag">${esc(t)}</span>`).join('')}${status ? `<span class="wf-tag missing">${esc(status)}</span>` : ''}</div>
        </div></article>`;
    }

    function wallLibraryPreview(entryId) {
      const f = (shared.WFD?.library_items || []).find(x => x.entry_id === entryId)
        || (shared.WFD?.library_entries || []).find(x => x.entry_id === entryId);
      if (!f) return;
      if (!f.url) { toast('来源文件不可用，无法预览；壁纸记录仍可编辑', 'info'); return; }
      openLightbox({ page_num: f.page_num || 0, url: f.url, width: f.width, height: f.height,
        file_size: f.size, title: f.name, author_name: f.author_name,
        is_r18: f.is_r18 == null ? 1 : f.is_r18, artwork_id: f.source_artwork_id || '' }, null, null);
    }

    function wallFolderInfo() {
      const d = shared.WFD || {}, stats = d.stats || {};
      const dir = d.dir || '';
      // 图库原图登记数(library_refs)与当前可浏览数分开: 登记项可能在图库根外或暂时读不到。
      // library_items 现在是一份完整列表, 可浏览数按 source_status 统计。
      const libBrowsable = (d.library_items || []).filter(
        x => x.source_status == null || x.source_status === 'ok').length;
      const libRefs = Number(stats.library_refs
        ?? Math.max(0, Number(stats.library_total || 0) - (d.items || []).length));
      const gap = Math.max(0, libRefs - libBrowsable);
      wallModal('壁纸夹信息', `<div class="wf-folder-info">
        <p><strong>壁纸夹目录</strong><br><span id="wf-folder-path" class="wf-path-text">${esc(dir || '尚未指定壁纸夹')}</span></p>
        <p>壁纸夹文件：${Number(stats.total) || 0} 张 · ${fmtSize(stats.bytes || 0)}</p>
        <p>已归属：${Number(stats.owned) || 0} 张 · 同图版本：${Number(stats.dupes) || 0} 组</p>
        <p>图库原图登记：${libRefs} 项 · 当前可浏览：${libBrowsable} 项</p>
        ${gap ? `<p class="muted">另有 ${gap} 项登记路径不在图库根内或当前读不到，只能在图库侧核对。</p>` : ''}
        <p>最近扫描：${esc(stats.scanned_at || '尚无扫描记录')}</p>
        <div class="modal-actions">
          <button id="wf-folder-copy" type="button" class="btn">复制路径</button>
          <button id="wf-folder-open" type="button" class="btn accent"${dir ? '' : ' disabled'}>打开文件夹</button>
        </div></div>`);
      $('#wf-folder-copy').onclick = () => wallCopyText(dir, '已复制壁纸夹路径');
      $('#wf-folder-open').onclick = async () => {
        const r = await api('/api/wallpaper/open-folder', { method: 'POST' });
        const e = apiErr(r);
        if (e) toast(e, 'err');
      };
    }

    // 工具栏短摘要: 总张数 + 最近扫描。目录未配置/未扫描用状态文案, 扫过但为空显示 0 张。
    // 「ⓘ」仍复用 wallFolderInfo(), 完整路径与登记口径都在弹窗里。
    function wallSyncFolderSummary(d) {
      const summary = document.getElementById('wf-folder-summary');
      if (!summary) return;
      const stats = (d && d.stats) || {};
      const dir = String((d && d.dir) || '');
      const total = Number(stats.total) || 0;
      const scannedAt = String(stats.scanned_at || '');
      let lastScan = null;
      try { lastScan = JSON.parse(localStorage.getItem('vixiq.wall.lastScan') || 'null'); } catch (e) {}
      // 扫过空目录时数据库没有记录行(scanned_at 为空), 靠上次扫描结果里的目录确认已扫过。
      const scannedEmpty = !scannedAt && !!lastScan
        && String(lastScan.dir || '') === dir;
      let state = '', meta = '';
      if (!dir) {
        state = '未配置';
      } else if (total > 0) {
        state = `${total} 张`;
        if (scannedAt) meta = ` · 上次扫描 ${scannedAt}`;
      } else if (scannedAt || scannedEmpty) {
        state = '0 张';
        if (scannedAt) meta = ` · 上次扫描 ${scannedAt}`;
      } else {
        state = '尚未扫描';
      }
      summary.hidden = false;
      summary.title = dir || '尚未指定壁纸夹';
      const stateEl = document.getElementById('wf-folder-summary-state');
      const metaEl = document.getElementById('wf-folder-scan-meta');
      if (stateEl) stateEl.textContent = state;
      if (metaEl) {
        metaEl.textContent = meta;
        metaEl.hidden = !meta;
      }
    }

    // 作品标签选项按当前范围/来源和其他筛选的命中项计数; 当前所选标签本身不参与计数。
    // 选中标签在当前结果中消失时保留选项并显示 0 项, 由用户显式清除, 不自动扩大范围。
    function wallSyncArtworkTagOptions(baseList) {
      const el = document.getElementById('wf-artwork-tag-filter');
      if (!el) return;
      const selected = el.value;
      const counts = new Map();
      (baseList || []).forEach(f => {
        new Set((f.artwork_tags || []).map(t => String(t).trim()).filter(Boolean))
          .forEach(t => counts.set(t, (counts.get(t) || 0) + 1));
      });
      const rows = [...counts].sort((a, b) => a[0].localeCompare(b[0], 'zh-CN'))
        .map(([t, n]) => `<option value="${esc(t)}">${esc(t)} · ${n} 项</option>`);
      const lost = !!selected && !counts.has(selected);
      if (lost) {
        rows.unshift(`<option value="${esc(selected)}">${esc(selected)} · 0 项</option>`);
      }
      const html = '<option value="">全部</option>' + rows.join('');
      if (el.dataset.wfTagOptions !== html) {
        el.innerHTML = html;
        el.dataset.wfTagOptions = html;
      }
      el.value = selected;
      WFA.artworkTagLost = lost;
    }

    function wallFilesPaint() {
      if (!shared.WFD) return;
      const d = shared.WFD;
      const q = $('#wf-search').value.trim();
      // 工具栏直接显示总张数与最近扫描; 完整路径与登记口径收进「壁纸夹信息」弹窗。
      wallSyncFolderSummary(d);
      const statusLine = $('#wf-scan-status-line');
      if (statusLine) {
        statusLine.textContent = WF_SCAN.status === 'scanning' ? '归属扫描进行中' : '';
        const row = statusLine.closest('.wf-info-row');
        if (row) row.hidden = !statusLine.textContent;
      }
      const duplicateNames = new Set((d.groups || []).flatMap(g => g.files));
      const wallOnlyActive = shared.WF_SCOPE !== 'library'
        || (shared.WF_SCOPE === 'library' && shared.WF_SOURCE === 'wall');
      const tagSelect = document.getElementById('wf-artwork-tag-filter');
      const artworkTag = tagSelect ? tagSelect.value : '';
      // 标签计数忽略当前选中标签, 但应用范围、来源、搜索和其他筛选。
      const baseList = wallFilterEntries(d, {
        scope: shared.WF_SCOPE, ownership: shared.WF_FILTER,
        favoriteOnly: shared.WF_FAV_ONLY, dupeOnly: shared.WF_DUPE_ONLY,
        work: $('#wf-work-filter').value,
        group: $('#wf-group-filter').value,
        source: shared.WF_SCOPE === 'library' ? shared.WF_SOURCE : 'all',
        q, duplicateNames,
      });
      wallSyncArtworkTagOptions(baseList);
      const list = wallSortEntries(artworkTag
        ? baseList.filter(f => wallEntryHasArtworkTag(f, artworkTag))
        : baseList, WFA.sort, WFA.order);
      WFA.results = list;
      const pages = Math.max(1, Math.ceil(list.length / WFA.per));
      WFA.page = Math.max(1, Math.min(WFA.page, pages));
      WFA.visible = list.slice((WFA.page - 1) * WFA.per, WFA.page * WFA.per);
      let content = '';
      if (wallOnlyActive && shared.WF_DUPE_ONLY) {
        const visible = new Set(WFA.visible.filter(x => x.kind !== 'library').map(x => x.name));
        content = (d.groups || []).map(g => {
          const files = list.filter(f => visible.has(f.name) && g.files.includes(f.name));
          if (!files.length) return '';
          const label = g.kind === 'page' ? `${g.title || g.artwork_id} · 第 ${Number(g.page_num) + 1} 张图片` : '同一张图片';
          return `<div class="wf-group"><div class="wf-group-head">${esc(label)} · 本页 ${files.length} / 全组 ${g.files.length} 个版本`
            + ` <button type="button" class="btn ghost wf-group-open" data-wf-group="${esc(files[0]?.name || '')}">查看全组</button></div>`
            + `<div class="wf-grid">${files.map(wallFilesCard).join('')}</div></div>`;
        }).join('');
      } else {
        content = `<div class="wf-grid">${WFA.visible.map(f =>
          f.kind === 'library' ? wallLibraryCard(f) : wallFilesCard(f)).join('')}</div>`;
      }
      if (!list.length) {
        const filterN = wallFilterCount({ scope: shared.WF_SCOPE, ownership: shared.WF_FILTER,
          work: $('#wf-work-filter').value,
          group: $('#wf-group-filter').value,
          artworkTag: $('#wf-artwork-tag-filter')?.value || '',
          favoriteOnly: shared.WF_FAV_ONLY,
          dupeOnly: shared.WF_DUPE_ONLY,
          source: shared.WF_SCOPE === 'library' ? shared.WF_SOURCE : 'all' });
        const actions = [];
        if (q) actions.push('<button type="button" class="btn ghost" data-wf-command="wallClearSearch">清空搜索</button>');
        if (filterN) actions.push('<button type="button" class="btn ghost" data-wf-command="wallClearFilters">清除筛选</button>');
        if (shared.WF_SCOPE === 'wall') actions.push('<button type="button" class="btn ghost" data-wf-command="wallSetScope" data-wf-arg="library">到壁纸库继续搜索</button>');
        const reason = q && filterN ? '没有同时符合搜索和筛选条件的壁纸。'
          : q ? '没有匹配搜索的壁纸。'
          : filterN ? '没有符合筛选条件的壁纸。'
          : '当前范围还没有可浏览的壁纸。';
        content = `<div class="hint wf-empty"><span class="wf-empty-reason">${esc(reason)}</span>${actions.join('')}</div>`;
      }
      $('#wf-result').innerHTML = content;
      // 与图库/作者同一套分页: 左侧总数, 右侧首页/上一页/页码输入/下一页/尾页
      const pagerNav = pages > 1 ? `
          <button class="btn ghost wf-page-edge" data-wall-page="1"${WFA.page === 1 ? ' disabled' : ''} title="首页">«</button>
          <button class="btn ghost" data-wall-page="${WFA.page - 1}"${WFA.page === 1 ? ' disabled' : ''} title="上一页">‹</button>
          <span class="pager-info">第
            <input class="lib-page-input" type="number" min="1" max="${pages}" value="${WFA.page}"
                   data-wall-page-input aria-label="跳转页码"> / ${pages} 页
          </span>
          <button class="btn ghost" data-wall-page="${WFA.page + 1}"${WFA.page === pages ? ' disabled' : ''} title="下一页">›</button>
          <button class="btn ghost wf-page-edge" data-wall-page="${pages}"${WFA.page === pages ? ' disabled' : ''} title="尾页">»</button>` : '';
      const libCount = list.filter(f => f.kind === 'library').length;
      const wallCount = list.length - libCount;
      const fullTotal = shared.WF_SCOPE === 'library'
        ? `壁纸库 · 匹配 ${list.length} 项`
          + (wallCount ? ` · 壁纸夹 ${wallCount}` : '')
          + (libCount ? ` · 图库原图 ${libCount}` : '')
        : `壁纸夹 · 匹配 ${list.length} 张`;
      const totalText = WFA.compact
        ? (shared.WF_SCOPE === 'library' ? `壁纸库 ${list.length} 项` : `壁纸夹 ${list.length} 张`)
        : fullTotal;
      // 分页行右端的开合按钮在 .pager-inner 之外, 重建分页内容时不会被覆盖。
      const pager = $('#wf-pager');
      let pagerInner = pager ? pager.querySelector('.pager-inner') : null;
      if (pager && !pagerInner) {
        pagerInner = document.createElement('div');
        pagerInner.className = 'pager-inner';
        pager.prepend(pagerInner);
      }
      const pagerActive = document.activeElement;
      let pagerFocus = '';
      if (pagerInner && pagerActive && pagerInner.contains(pagerActive)) {
        if (pagerActive.id) pagerFocus = '#' + pagerActive.id;
        else pagerFocus = '[data-wall-page-input]';   // 页码/翻页按钮统一回到页码输入
      }
      if (pagerInner) {
        pagerInner.innerHTML = `<span class="pager-total" title="${esc(fullTotal)}">${totalText}</span><button id="wf-scan-chip" type="button" class="wf-scan-chip" data-scan-action="show" hidden></button><button id="wf-collapsed-sel" type="button" class="wf-collapsed-sel" data-wf-menu="wf-batch-menu" aria-haspopup="menu" aria-controls="wf-batch-menu" aria-expanded="false" hidden></button>${pagerNav}`;
      }
      const filteredGroup = document.getElementById('wf-group-filtered');
      if (filteredGroup) {
        filteredGroup.disabled = !list.length;
        filteredGroup.setAttribute('aria-disabled', list.length ? 'false' : 'true');
        const filteredCount = document.getElementById('wf-group-filtered-count');
        if (filteredCount) {
          filteredCount.textContent = list.length
            ? `只处理当前筛选结果 ${list.length} 项`
            : '当前筛选没有可分组的壁纸';
        }
      }
      wallSyncSelectionUI();
      wallSyncFiltersUI();
      wallSyncSortUI();
      wallSyncScopeUI();
      wallPaintSearchClear();
      wallSyncScanChip();
      if (pagerFocus) {
        const el = document.querySelector('#wf-pager .pager-inner ' + pagerFocus);
        if (el && el.getClientRects().length) el.focus();
      }
    }

    // 翻页: 页码越界钳制到有效范围; 重新渲染后把焦点留在分页控件上。
    function wallGoPage(n) {
      const pagerFocused = !!(document.activeElement
        && document.activeElement.closest
        && document.activeElement.closest('#wf-pager .pager-inner'));
      const pages = Math.max(1, Math.ceil(WFA.results.length / WFA.per));
      const next = Math.min(Math.max(1, n | 0), pages);
      if (next === WFA.page) {
        wallFilesPaint();
        if (pagerFocused) document.querySelector('#wf-pager [data-wall-page-input]')?.focus();
        return;
      }
      WFA.page = next;
      wallFilesPaint();
      if (pagerFocused) document.querySelector('#wf-pager [data-wall-page-input]')?.focus();
      $('#wf-result').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    return {
      wallLibraryCard, wallLibraryPreview, wallFolderInfo, wallFilesPaint, wallGoPage,
    };
  }

  window.VixiqWallpaperCatalog = { create };
})();
