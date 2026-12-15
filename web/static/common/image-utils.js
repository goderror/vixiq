(function () {
  'use strict';

  function create({ esc }) {
    // 文件缺失时的缩略图兜底: 优先显示删前的稳定缓存缩略图 (能认出删的是什么),
    // 只有缓存也不存在才替换成灰色「缺失」占位
    function libThumbMissing(el) {
      const wrap = document.createElement('div');
      wrap.className = 'thumb thumb-missing';
      wrap.title = '本地文件已缺失，且没有缓存的缩略图';
      wrap.innerHTML = '⚠<span>缺失</span>';
      el.replaceWith(wrap);
    }

    // 「作品页已失效」= 数据库 deleted_at 字段 (pixiv 404 时自动记录), 与标题文案无关
    function deletedTagHtml(w) {
      return (w && w.deleted)
        ? '<div class="tag deleted" title="作品页在 pixiv 已确认不存在">🗑️ 原作品已失效</div>'
        : '';
    }
    // 多页作品角标: 缩略图右上角的「纸叠」图标 + 页数。
    // 有库内页清单 (图库作品视图) 时显示「库内/总数」, 例: 1/3 —— 不能只报远端总数,
    // 否则库里只有 1 张也写着 3, 用户会以为图下全了。搜索结果没有库内页, 只显示总数。
    function pagesBadgeHtml(w) {
      const raw = (w && w.page_count != null && w.page_count !== '')
        ? w.page_count : (w && w.total_pages);
      const total = Number(raw) || 0;
      const have = (w && Array.isArray(w.pages)) ? w.pages.length : -1;
      if (total <= 1 && have <= 1) return '';
      const label = have >= 0 && total > 0 ? `${have}/${total}`
        : (total > 0 ? String(total) : String(Math.max(have, 0)));
      const tip = total > 0
        ? `库内 ${Math.max(have, 0)} 张 · 作品共 ${total} 页`
        : `库内 ${Math.max(have, 0)} 张`;
      return `<span class="pages-badge" title="${esc(tip)}" aria-label="${esc(tip)}">`
        + '<svg viewBox="0 0 16 16" aria-hidden="true">'
        + '<rect x="5.2" y="1.6" width="8.2" height="10.8" rx="1.2"/>'
        + '<path d="M3.4 4v9.2a1.2 1.2 0 0 0 1.2 1.2h6.8"/></svg>'
        + `<b>${esc(label)}</b></span>`;
    }

    // 「某页是否附加页」的统一判据 —— 一律走**位置**，不看当初的记录 (
    // 删页 + 随意调序后曾出现显示错乱)。原网页只有 0..total_pages-1 这几页，超出的才是附加页；
    // `pages.origin` 只是"这张图当初从哪来"的痕迹，而页号会被调序/填空位换来换去 —— 拿它当
    // 显示判据就会出现「p1*（附加）」这种一看就不对的标记（真实用例：94992683 原 2 页却把 p1
    // 标成附加、114518913 原 2 页却把 p2 标成原网页页）。页数未知(外来源作品)时才退回看 origin。
    function pageIsExtra(w, p) {
      if (!p) return false;
      const tp = Number((w && (w.total_pages || w.page_count)) || 0);
      if (tp > 0 && p.page_num != null) return Number(p.page_num) >= tp;
      return p.origin === 'merged';
    }

    // 作品卡片「原 N 页 · 库内哪几张」行 (作品视图): 页数来自元数据, 库内页码来自 pages 清单。
    // 附加页 = 超出原网页页数的那几张 (按页号位置判定, 见 pageIsExtra) → 页码后打 * 标出。
    function pageDetailHtml(w) {
      const total = (w.page_count != null && w.page_count !== '') ? w.page_count : (w.total_pages != null ? w.total_pages : null);
      const pages = (w.pages || []).slice().sort((a, b) => a.page_num - b.page_num);
      const totalTxt = total != null ? `原 ${total} 页` : '页数未知';
      if (!pages.length) return `${totalTxt} · 库内 0 张`;
      const cap = pages.length > 12;
      const mergedCnt = pages.filter(p => pageIsExtra(w, p)).length;
      const nums = pages.slice(0, 12).map(p => 'p' + p.page_num + (pageIsExtra(w, p) ? '*' : '')).join(', ') +
        (cap ? ' …' : '') + (mergedCnt ? `（${mergedCnt} 附加）` : '');
      return `${totalTxt} · 库内 ${nums}`;
    }
    function pageNumsTitle(w) {
      const pages = (w.pages || []);
      const nums = pages.map(p => 'p' + p.page_num + (pageIsExtra(w, p) ? '* 合并附加' : '')).join(', ');
      return pages.length ? `库内页: ${nums}` : '库内暂无图片';
    }

    return { libThumbMissing, deletedTagHtml, pagesBadgeHtml, pageIsExtra, pageDetailHtml, pageNumsTitle };
  }

  window.VixiqImageUtils = { create };
})();
