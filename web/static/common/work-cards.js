(function () {
  'use strict';

  function create({
    esc, fmtSize, r18BlurCls, imgSrc, r18FlagHtml, deletedTagHtml, sourceLabel, authorCellHtml,
    pagesBadgeHtml, pageNumsTitle, pageDetailHtml, cartActionHtml, canRedownload, isSelected,
    getOnlyAid, netThumbEagerCount, netThumbSrc, getNetEpoch, NET_THUMB_PLACEHOLDER,
    netThumbError, libThumbMissing, actions,
  }) {
    function renderWorksGrid(works, gallery = false, netLazy = false, netEager = null) {
      const typeMap = {0: '插画', 1: '漫画', 2: '动图'};
      const eagerN = netLazy
        ? (netEager == null ? netThumbEagerCount() : Number(netEager) || 0)
        : 0;
      return `<div class="works-grid">` + works.map((w, idx) => {
        // 原网页 URL: 优先 DB 记录的 source_url (外来源归档的直达链接), 否则 pixiv 作品的确定链接
        const origUrl = w.source_url || w.pixiv_url || '';
        const thumbClass = 'thumb' + (netLazy ? ' net-lazy' : '') + r18BlurCls(w);
        const thumbUrl = netLazy ? '' : imgSrc((w.image_urls || [])[0], w);
        const lazyUrl = netLazy ? netThumbSrc(w) : '';
        const eager = netLazy && idx < eagerN && !!lazyUrl;
        const r18Unsafe = !!(w && w.is_r18 !== false && w.is_r18 !== 0);
        const netMeta = `data-net-epoch="${getNetEpoch()}"`
          + ` data-net-r18="${r18Unsafe ? '1' : '0'}"`;
        const thumbAttrs = netLazy
          ? (eager
            ? `src="${esc(lazyUrl)}" data-net-src="${esc(lazyUrl)}" data-net-loaded="1"`
              + ` ${netMeta} decoding="async"${idx < 3 ? ' fetchpriority="high"' : ''}`
              + ` data-work-error="network"`
            : (lazyUrl
              ? `src="${NET_THUMB_PLACEHOLDER}" data-net-src="${esc(lazyUrl)}" ${netMeta}`
                + ` data-work-error="network"`
              : `src="${NET_THUMB_PLACEHOLDER}"`))
          : `src="${thumbUrl}" data-work-error="hide"`;
        return `
        <div class="work-card${w.file_missing ? ' is-missing' : ''}" data-key="${esc(w._key)}"${origUrl ? ` data-url="${esc(origUrl)}"` : ''} data-aid="${esc(w.artwork_id)}" data-r18="${w.is_r18 ? '1' : '0'}">
          ${gallery ? `<label class="card-sel" title="Shift+点击可范围多选"><input type="checkbox" data-key="${esc(w._key)}" ${isSelected(w._key) ? 'checked' : ''}></label>` : ''}
          ${pagesBadgeHtml(w)}
          ${w.file_missing
            ? `<img class="thumb" src="${imgSrc((w.image_urls || [])[0], w)}" alt=""
                   title="本地文件已缺失（显示删前的缓存缩略图）"
                   data-work-error="missing">`
            : `<img class="${thumbClass}" ${thumbAttrs} alt="">${r18FlagHtml(w)}`}
          <div class="w-body">
            ${w.file_missing ? '<div class="tag missing">⚠ 文件缺失</div>' : ''}${deletedTagHtml(w)}
            ${w.source && w.source !== 'pixiv' ? `<div class="tag">🌐 ${esc(sourceLabel(w.source))}${w.source_author ? ` · @${esc(w.source_author)}` : ''}</div>` : ''}
            <div class="w-title">${esc(w.title)}</div>
    ${authorCellHtml(w, gallery)}
            <div class="w-meta">${esc(typeMap[w.illust_type] || w.illust_type || '')}${w.is_r18 ? ' · R18' : ''}</div>
            <div class="w-pages" title="${esc(pageNumsTitle(w))}">${pageDetailHtml(w)}</div>
            <div class="w-file">${(w.width && w.height) ? esc(w.width + '×' + w.height) : ''}${w.file_size ? ((w.width && w.height ? ' · ' : '') + fmtSize(w.file_size)) : ''}</div>
            <div class="w-tags">${(w.tags || []).slice(0, 3).map(t => `<span class="tag">${esc(t)}</span>`).join('')}</div>
            <div class="w-link">${origUrl ? `<a class="btn ghost" target="_blank" rel="noopener" href="${esc(origUrl)}" title="打开作品原网页">🔗 原网页</a>` : ''}</div>
            <div class="w-path${w.local_path ? '' : ' none'}" title="${esc(w.local_path || '无本地文件')}"
                 ${w.local_path ? `data-work-action="openFolder" data-work-id="${esc(w.artwork_id)}" data-aid="${esc(w.artwork_id)}"` : ''}>
              ${w.local_path ? `📁 ${esc(w.local_path)}` : '📁 无本地文件'}
            </div>
            <div class="w-actions${gallery ? ' has-icons' : ''}">
              ${cartActionHtml(w)}
              ${gallery ? `<div class="w-icon-grid">${onlyThisWorkBtnHtml(w)}<button class="btn ghost icon-btn" title="设为桌面壁纸（先选页）" data-work-action="openWallPicker" data-work-id="${esc(w.artwork_id)}">🖼️</button><button class="btn ghost icon-btn" title="编辑" data-work-action="openLibEdit" data-work-id="${esc(w.artwork_id)}">✏️</button>
              <button class="btn danger icon-btn" title="删除" data-work-action="libDeleteOne" data-work-id="${esc(w.artwork_id)}">🗑️</button></div>` : `<button class="btn ghost" title="跳转到该作者（搜索作者）" data-work-action="jumpAuthor" data-work-id="${esc(w.author_id)}">👤</button>`}
            </div>
          </div>
        </div>`;
      }).join('') + `</div>`;
    }

    // 作品卡/行上的「👁️ 仅查看该作品」按钮 (图库页专用)
    function onlyThisWorkBtnHtml(w) {
      const on = getOnlyAid() === String(w.artwork_id);
      return `<button class="btn ghost icon-btn${on ? ' active' : ''}"
        title="仅查看该作品：筛选结果只显示这个作品，并自动切换为图片视图平铺展示（顶部可一键撤销，回到作品视图并定位到这里）"
        data-work-action="libOnlyThisWork" data-work-id="${esc(w.artwork_id)}">👁️</button>`;
    }

    // ---- 图片视图: 库里所有图片逐张列出 (每页一张卡) ----
    function renderImageGrid(items) {
      const typeMap = {0: '插画', 1: '漫画', 2: '动图'};
      return `<div class="works-grid">` + items.map(w => {
        // 原网页 URL (按所属作品): 外来源用 DB 记录的 source_url, pixiv 用确定链接
        const origUrl = w.source_url || w.pixiv_url || '';
        return `
        <div class="work-card${w.file_missing ? ' is-missing' : ''}" data-key="${esc(w._key)}">
          <label class="card-sel" title="选中这张图片（Shift+点击范围多选）"><input type="checkbox" data-key="${esc(w._key)}" ${isSelected(w._key) ? 'checked' : ''}></label>
          ${w.file_missing
            ? `<img class="thumb" src="${imgSrc((w.image_urls || [])[0], w)}" alt=""
                   title="本地文件已缺失（显示删前的缓存缩略图）"
                   data-work-error="missing">`
            : `<img class="thumb${r18BlurCls(w)}" src="${imgSrc((w.image_urls || [])[0], w)}" alt=""
                   data-work-error="hide">${r18FlagHtml(w)}`}
          <div class="w-body">
            ${w.file_missing ? '<div class="tag missing">⚠ 文件缺失</div>' : ''}${deletedTagHtml(w)}
            ${w.source && w.source !== 'pixiv' ? `<div class="tag">🌐 ${esc(sourceLabel(w.source))}${w.source_author ? ` · @${esc(w.source_author)}` : ''}</div>` : ''}
            <div class="w-title" title="${esc(w.title)}">${esc(w.title)}</div>
    ${authorCellHtml(w, true)}
            <div class="w-meta">p${esc(w.page_num)} · ${esc(typeMap[w.illust_type] || w.illust_type || '')}${w.is_r18 ? ' · R18' : ''}</div>
            <div class="w-file">${(w.width && w.height) ? esc(w.width + '×' + w.height) : ''}${w.file_size ? ((w.width && w.height ? ' · ' : '') + fmtSize(w.file_size)) : ''}</div>
            <div class="w-link">${origUrl ? `<a class="btn ghost" target="_blank" rel="noopener" href="${esc(origUrl)}" title="打开作品原网页">🔗 原网页</a>` : ''}</div>
            <div class="w-path${w.local_path ? '' : ' none'}" title="${esc(w.local_path || '无本地文件')}"
                 ${w.local_path ? `data-work-action="openFolder" data-work-id="${esc(w.artwork_id)}" data-aid="${esc(w.artwork_id)}"` : ''}>
              ${w.local_path ? `📁 ${esc(w.local_path)}` : '📁 无本地文件'}
            </div>
            <div class="w-actions">
              ${cartActionHtml(w)}
              <button class="btn ghost icon-btn" title="设为桌面壁纸" data-work-action="setWallpaperAs" data-work-id="${esc(w.artwork_id)}" data-work-page="${Number(w.page_num) || 0}">🖼️</button>
              <button class="btn danger icon-btn" title="删除这张图片" data-work-action="libDeletePage" data-work-id="${esc(w.artwork_id)}" data-work-page="${Number(w.page_num) || 0}">🗑️</button>
              <button class="btn ghost icon-btn" title="跳转到该作者（搜索作者）" data-work-action="jumpAuthor" data-work-id="${esc(w.author_id)}">👤</button>
            </div>
          </div>
        </div>`;
      }).join('') + `</div>`;
    }

    function renderImageList(items) {
      const typeMap = {0: '插画', 1: '漫画', 2: '动图'};
      return `<div class="table-wrap"><table class="table lib-list"><thead><tr>
        <th></th><th>作品ID</th><th>页码</th><th>标题</th><th>作者</th><th>类型</th><th>文件</th><th>R18</th><th>路径</th><th>操作</th>
      </tr></thead><tbody>` + items.map(w => `
        <tr class="${w.file_missing ? 'is-missing' : ''}" data-key="${esc(w._key)}">
          <td class="cell-thumb">
            <label class="card-sel" title="选中这张图片（Shift+点击范围多选）"><input type="checkbox" data-key="${esc(w._key)}" ${isSelected(w._key) ? 'checked' : ''}></label>
            ${w.file_missing
              ? `<img class="thumb" src="${imgSrc((w.image_urls || [])[0], w)}" alt="" data-work-error="missing">`
              : `<img class="thumb${r18BlurCls(w)}" src="${imgSrc((w.image_urls || [])[0], w)}" alt="" data-work-error="hide">`}
          </td>
          <td class="mono" data-label="作品ID">${esc(w.artwork_id)}</td>
          <td data-label="页码">p${esc(w.page_num)}</td>
          <td class="w-title">${w.source && w.source !== 'pixiv' ? `<span class="tag src-tag">${esc(sourceLabel(w.source))}</span> ` : ''}${w.deleted ? '<span class="tag deleted" title="作品页已确认失效">🗑️ 已失效</span> ' : ''}${esc(w.title)}</td>
          <td class="w-author" data-label="作者">${authorCellHtml(w, true)}</td>
          <td data-label="类型">${esc(typeMap[w.illust_type] || w.illust_type || '')}</td>
          <td class="cell-file" data-label="文件">${(w.width && w.height) ? esc(w.width + '×' + w.height) : ''}${w.file_size ? ((w.width && w.height ? ' · ' : '') + fmtSize(w.file_size)) : ''}</td>
          <td data-label="R18">${w.is_r18 ? '<span class="tag r18">R-18</span>' : ''}</td>
          <td class="cell-path${w.local_path ? '' : ' none'}" data-label="路径" title="${esc(w.local_path || '无本地文件')}"
              ${w.local_path ? `data-work-action="openFolder" data-work-id="${esc(w.artwork_id)}"` : ''}>
            ${w.local_path ? '📁 ' + esc(w.local_path) : '—'}
          </td>
          <td class="cell-ops">
            ${(w.source_url || w.pixiv_url) ? `<a class="btn ghost" style="padding:4px 8px;font-size:12px" target="_blank" rel="noopener" href="${esc(w.source_url || w.pixiv_url)}" title="打开作品原网页">🔗</a>` : ''}
            ${canRedownload(w)
              ? `<button class="btn accent" style="padding:4px 8px;font-size:12px" data-cart-aid="${esc(w.artwork_id)}" data-work-action="cart" data-work-item="${esc(JSON.stringify(w))}">➕ 加入清单</button>`
              : `<button class="btn ghost" style="padding:4px 8px;font-size:12px" title="有 URL 直接归类站点；无 URL 自动反搜" data-work-action="sourceSearch" data-work-id="${esc(w.artwork_id)}">🔎 搜索来源</button>`}
            <button class="btn danger" style="padding:4px 8px;font-size:12px" title="删除这张图片" data-work-action="libDeletePage" data-work-id="${esc(w.artwork_id)}" data-work-page="${Number(w.page_num) || 0}">🗑️</button>
            <button class="btn ghost" style="padding:4px 8px;font-size:12px" data-work-action="jumpAuthor" data-work-id="${esc(w.author_id)}">👤</button>
          </td>
        </tr>`).join('') + `</tbody></table></div>`;
    }


    function renderWorksList(works, gallery = false) {
      const typeMap = {0: '插画', 1: '漫画', 2: '动图'};
      return `<div class="table-wrap"><table class="table lib-list"><thead><tr>
        <th></th><th>ID</th><th>标题</th><th>作者</th><th>类型</th><th>页数</th><th>文件</th><th>R18</th><th>标签</th><th>路径</th><th>操作</th>
      </tr></thead><tbody>` + works.map(w => {
        const origUrl = w.source_url || w.pixiv_url || '';
        return `
        <tr class="${w.file_missing ? 'is-missing' : ''}" data-key="${esc(w._key)}">
          <td class="cell-thumb">
            ${gallery ? `<label class="card-sel" title="Shift+点击可范围多选"><input type="checkbox" data-key="${esc(w._key)}" ${isSelected(w._key) ? 'checked' : ''}></label>` : ''}
            ${w.file_missing
              ? `<img class="thumb" src="${imgSrc((w.image_urls || [])[0], w)}" alt=""
                     title="本地文件已缺失（显示删前的缓存缩略图）"
                     data-work-error="missing">`
              : `<img class="thumb${r18BlurCls(w)}" src="${imgSrc((w.image_urls || [])[0], w)}" alt=""
                   data-work-error="hide">`}
          </td>
          <td class="mono" data-label="ID">${esc(w.artwork_id)}</td>
          <td class="w-title">${w.source && w.source !== 'pixiv' ? `<span class="tag src-tag">${esc(sourceLabel(w.source))}${w.source_author ? ` @${esc(w.source_author)}` : ''}</span> ` : ''}${w.deleted ? '<span class="tag deleted" title="作品页已确认失效">🗑️ 已失效</span> ' : ''}${esc(w.title)}</td>
          <td class="w-author" data-label="作者">${authorCellHtml(w, gallery)}</td>
          <td data-label="类型">${esc(typeMap[w.illust_type] || w.illust_type || '')}</td>
          <td data-label="页数" title="${esc(pageNumsTitle(w))}">${pageDetailHtml(w)}</td>
          <td class="cell-file" data-label="文件">${(w.width && w.height) ? esc(w.width + '×' + w.height) : ''}${w.file_size ? ((w.width && w.height ? ' · ' : '') + fmtSize(w.file_size)) : ''}</td>
          <td data-label="R18">${w.is_r18 ? '<span class="tag r18">R-18</span>' : ''}</td>
          <td class="cell-tags" data-label="标签">${(w.tags || []).slice(0, 4).map(t => `<span class="tag">${esc(t)}</span>`).join('')}</td>
          <td class="cell-path${w.local_path ? '' : ' none'}" data-label="路径" title="${esc(w.local_path || '无本地文件')}"
              ${w.local_path ? `data-work-action="openFolder" data-work-id="${esc(w.artwork_id)}"` : ''}>
            ${w.local_path ? '📁 ' + esc(w.local_path) : '—'}
          </td>
          <td class="cell-ops">
            ${origUrl ? `<a class="btn ghost" style="padding:4px 8px;font-size:12px" target="_blank" rel="noopener" href="${esc(origUrl)}" title="打开作品原网页">🔗</a>` : ''}
            ${canRedownload(w)
              ? `<button class="btn accent" style="padding:4px 8px;font-size:12px" data-cart-aid="${esc(w.artwork_id)}" data-work-action="cart" data-work-item="${esc(JSON.stringify(w))}">➕ 加入清单</button>`
              : `<button class="btn ghost" style="padding:4px 8px;font-size:12px" title="有 URL 直接归类站点；无 URL 自动反搜" data-work-action="sourceSearch" data-work-id="${esc(w.artwork_id)}">🔎 搜索来源</button>`}
            ${gallery ? `${onlyThisWorkBtnHtml(w)}<button class="btn ghost" style="padding:4px 10px;font-size:15px" title="编辑" data-work-action="openLibEdit" data-work-id="${esc(w.artwork_id)}">✏️</button>
            <button class="btn ghost" style="padding:4px 10px;font-size:15px" title="编辑标签" data-work-action="openLibTags" data-work-id="${esc(w.artwork_id)}">🏷️</button>
            <button class="btn danger" style="padding:4px 10px;font-size:15px" title="删除" data-work-action="libDeleteOne" data-work-id="${esc(w.artwork_id)}">🗑️</button>` : `<button class="btn ghost" style="padding:4px 8px;font-size:12px" data-work-action="jumpAuthor" data-work-id="${esc(w.author_id)}">👤</button>`}
          </td>
        </tr>`;
      }).join('') + `</tbody></table></div>`;
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      // 卡片既出现在图库也出现在网络搜索结果中，重画时不重复注册。
      document.addEventListener('click', event => {
        const el = event.target.closest('[data-work-action]');
        if (!el || el.disabled) return;
        const { workAction, workId, workPage, workItem } = el.dataset;
        if (workAction === 'cart') {
          actions.addArtworkToCart(JSON.parse(workItem));
        } else if (workAction === 'setWallpaperAs') {
          actions.setWallpaperAs(workId, Number(workPage), el);
        } else if (workAction === 'libDeletePage') {
          actions.libDeletePage(workId, Number(workPage));
        } else if (Object.prototype.hasOwnProperty.call(actions, workAction)) {
          actions[workAction](workId);
        }
      });
      document.addEventListener('error', event => {
        const img = event.target;
        switch (img.dataset?.workError) {
          case 'network': netThumbError(img); break;
          case 'missing': libThumbMissing(img); break;
          case 'hide': img.style.visibility = 'hidden'; break;
        }
      }, true);
    }

    return { bind, renderWorksGrid, renderWorksList, renderImageGrid, renderImageList };
  }

  window.VixiqWorkCards = { create };
})();
