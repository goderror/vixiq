(function () {
  'use strict';

  function create({
    $, isTabActive, loadLibrary, loadTrash, redrawSearch, loadReverseStatus,
    hasWallList, wallFilesPaint, wallFilesLoad, getDesktop,
  }) {
    let safemode = true;             // 安全模式: 未确认前按开启保护; 仅 /api/safemode 明确 false 才放行
    // 刚切到开启、还没拿到「当前启用状态」的分级时的过渡态: 所有壁纸缩略图/预览先占位。
    let safemodePending = false;

    function setSafemode(value) {
      safemode = value !== false;
      if (!safemode) safemodePending = false;
    }

    // 安全模式下的 R18 占位图: 纯文字 SVG, 不含任何图片内容。
    // 关键点: 安全模式开启时 R18 **连原图/缩略图都不去请求**(而不是下载后再靠 CSS 模糊) ——
    // 浏览器里从不出现 R18 像素, 截图/录屏/他人瞥屏都不可能泄露。
    // 只有用户在 Lightbox 里主动点「🔒 显示」才临时加载该张原图 (见 urlsOf / revealBtn)。
    const R18_MASK_SVG = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="640">'
      + '<rect width="100%" height="100%" fill="#2a2d34"/>'
      + '<circle cx="240" cy="250" r="86" fill="none" stroke="#d9a441" stroke-width="6"/>'
      + '<text x="240" y="272" font-family="sans-serif" font-size="62" fill="#d9a441"'
      + ' text-anchor="middle">R18</text>'
      + '<text x="240" y="396" font-family="sans-serif" font-size="30" fill="#9fa6b2"'
      + ' text-anchor="middle">安全模式已打码</text>'
      + '<text x="240" y="444" font-family="sans-serif" font-size="24" fill="#7d848f"'
      + ' text-anchor="middle">双击大图后可点「显示」</text></svg>');

    function imgSrc(u, w) {
      // 安全模式 + R18 → 返回占位图, 绝不把真实图片地址交给浏览器
      if (safemode && w && w.is_r18) return R18_MASK_SVG;
      if (!u) return '';
      // 本地已由后端生成好的代理地址(/api/local-img) 原样返回; 远端(http) 走 /api/img 防盗链代理
      if (String(u).indexOf('/api/') === 0) return u;
      return '/api/img?url=' + encodeURIComponent(u);
    }

    // 反搜页等「不知道 R18 与否」的位置: 安全模式下**一律**不加载真实图片, 只给占位图。
    // 判断原则是「不确定就当 R18」(fail-safe) —— 宁可多遮, 也不能因为缺个标记就漏出内容。
    function safeThumb(u, w) {
      // 反搜页等「不知道 R18 与否」的位置: 安全模式下**一律**不加载真实图片, 只给占位图。
      // 刚开启安全模式、新分级还没回来时也占位, 不沿用关闭态缓存的 is_r18=0。
      if (safemode && (safemodePending || !(w && w.is_r18 === 0))) return R18_MASK_SVG;
      return imgSrc(u, w);
    }

    // 安全模式下的 R18 打码: 给缩略图加模糊 class + 🔞 徽标 (避免公共场合尴尬)
    function r18BlurCls(w) { return (safemode && w && w.is_r18) ? ' blur-r18' : ''; }
    function r18FlagHtml(w) { return (safemode && w && w.is_r18) ? '<div class="r18-flag">🔞</div>' : ''; }

    // 启用安全模式时，先撤下已有像素，再等新分级。列表加载失败也不能显示旧图。
    function maskWallThumbPixels() {
      document.querySelectorAll('#wall-card .wall-thumb, #lib-modal img.wf-detail-img, #wf-result img')
        .forEach(im => im.setAttribute('src', R18_MASK_SVG));
    }

    function refreshDesktop() {
      const desktop = getDesktop();
      desktop.invalidate();
      return desktop.wallRefresh({ deep: false });
    }

    // 仅壁纸列表接受了当前模式下的最新响应，才允许结束过渡。
    function safemodeSettlePending() {
      if (!safemodePending) return;
      safemodePending = false;
      if (hasWallList()) wallFilesPaint();
      const desktop = getDesktop();
      desktop.invalidate();
      if ($('#wall-card') && desktop.hasData()) desktop.wallRefresh({ deep: false });
    }

    async function refreshAllThumbViews() {
      const lib = $('#lib-result');
      if (lib) lib._libSig = '';
      const listed = hasWallList();
      safemodePending = safemode && listed;
      if (safemode) {
        maskWallThumbPixels();
        lib?.querySelectorAll('img.thumb').forEach(im => im.setAttribute('src', R18_MASK_SVG));
      }
      const jobs = [loadLibrary({ force: true })];
      if (isTabActive('trash')) jobs.push(loadTrash());
      redrawSearch();
      if (isTabActive('reverse')) jobs.push(loadReverseStatus());
      if (listed) {
        wallFilesPaint();
        jobs.push(safemode ? wallFilesLoad() : refreshDesktop());
      } else if (safemode || getDesktop().hasData()) {
        jobs.push(refreshDesktop());
      }
      await Promise.allSettled(jobs);
    }

    return {
      getSafemode: () => safemode, setSafemode, isPending: () => safemodePending,
      R18_MASK_SVG, imgSrc, safeThumb, r18BlurCls, r18FlagHtml,
      refreshAllThumbViews, safemodeSettlePending,
    };
  }

  window.VixiqMediaSafety = { create };
})();
