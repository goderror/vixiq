(function () {
  'use strict';

  function create({
    getSafemode, R18_MASK_SVG, imgSrc, isTabActive,
  }) {
    // ===== 网络查询缩略图: 首屏优先 + 滚动补图 =====
    // 查询结果一次可能 24/60 张, 旧实现一渲染就把全部 src 设成上游代理地址, 首屏
    // 带宽被整批图片抢占。这里只给当前 main 滚动容器可见范围 + 下方一行附近的图
    // 设真实地址, 其余留 data-net-src, 滚动到附近再由 IntersectionObserver 启动。
    const NET_THUMB_PLACEHOLDER = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8">'
      + '<rect width="100%" height="100%" fill="#eef1f5"/></svg>');
    const NET_THUMB_MARGIN = 150;
    let _netThumbObserver = null;
    let activeBox = null;
    // 网络查询结果版本号: 换批/切 scope/离开搜索页/安全模式重画都会 +1。
    // 旧 img 的迟到 load/error 回调必须对不上版本号而失效, 不能给旧节点重试真实图。
    let _netThumbEpoch = 0;

    function netThumbSrc(w) {
      const u = (w && (w.image_urls || [])[0]) || '';
      // 安全模式: R18 或分级未知一律用现有占位, 不把真实地址交给浏览器。
      if (getSafemode() && w && w.is_r18 !== false && w.is_r18 !== 0) return R18_MASK_SVG;
      return imgSrc(u, w);
    }

    function netThumbReset() {
      activeBox = null;
      _netThumbEpoch += 1;
      if (_netThumbObserver) {
        try { _netThumbObserver.disconnect(); } catch (e) { /* 忽略 */ }
        _netThumbObserver = null;
      }
    }

    function netThumbNodeCurrent(img) {
      if (!img || !img.isConnected) return false;
      if (img.dataset.netEpoch !== String(_netThumbEpoch)) return false;
      return !!(activeBox && activeBox.contains(img) && isTabActive('search'));
    }

    function netThumbLoad(img, high = false) {
      if (!netThumbNodeCurrent(img) || img.dataset.netLoaded === '1') return;
      const u = img.dataset.netSrc;
      if (!u) return;
      // 当前安全模式不允许显示的卡片: 即使旧回调晚到也不设置真实地址。
      if (getSafemode() && img.dataset.netR18 === '1' && u.indexOf('data:') !== 0) {
        img.dataset.netLoaded = '1';
        img.src = R18_MASK_SVG;
        return;
      }
      img.dataset.netLoaded = '1';
      img.decoding = 'async';
      if (high) img.setAttribute('fetchpriority', 'high');
      img.src = u;
    }

    function netThumbError(img) {
      // 离开查询页/换批/安全模式重画后的旧节点: 迟到 error 不得触发任何重试。
      if (!netThumbNodeCurrent(img)) return;
      const curSrc = (img.getAttribute && img.getAttribute('src')) || '';
      // 当前仍是占位/打码 data URI: 这是旧请求的迟到 error, 不能据此换真实地址重试。
      if (curSrc.indexOf('data:') === 0) return;
      if (getSafemode() && img.dataset.netR18 === '1') {
        img.src = R18_MASK_SVG;
        img.title = '';
        return;
      }
      const u = (img.dataset && img.dataset.netSrc) || '';
      if (img.dataset.netRetried !== '1' && u && u.indexOf('data:') !== 0) {
        img.dataset.netRetried = '1';
        // 同 URL 首次失败后换一个带重试参数的代理地址; 上游 URL 本身不变。
        img.src = u + (u.indexOf('?') >= 0 ? '&' : '?') + 'vixiq_retry=1';
        return;
      }
      img.src = NET_THUMB_PLACEHOLDER;
      img.title = '缩略图加载失败，可稍后重试';
    }

    function netThumbEagerCount() {
      // 首屏直接带 src 的卡片数: 桌面 2 行 (可见 + 下方一行), 窄窗按 2 列算。
      const main = document.querySelector('main');
      if (!main) return 10;
      const cols = main.clientWidth <= 480
        ? 2
        : Math.max(2, Math.floor((main.clientWidth - 28) / 214));
      return cols * 2;
    }

    function netThumbAttach(box) {
      if (!box || !isTabActive('search')) return;
      activeBox = box;
      const imgs = Array.from(box.querySelectorAll('img[data-net-src]'));
      if (!imgs.length) return;
      // 只接管这次渲染生成的节点。旧节点不能重新获得当前版本号。
      const epoch = _netThumbEpoch;
      const main = document.querySelector('main');
      if (!main || typeof IntersectionObserver !== 'function') {
        imgs.forEach(img => netThumbLoad(img));
        return;
      }
      const mr = main.getBoundingClientRect();
      // 预取距离按真实行距算: 至少一行, 窄窗再留一点余量; 不再用固定 150px 猜。
      let margin = main.clientWidth <= 480 ? 120 : NET_THUMB_MARGIN;
      const tops = Array.from(new Set(imgs.map(
        img => Math.round(img.getBoundingClientRect().top)))).sort((a, b) => a - b);
      if (tops.length > 1) {
        const stride = tops[1] - tops[0];
        if (stride > 0 && stride < 2000) margin = Math.max(margin, stride + 20);
      }
      const pending = [];
      let highLeft = 3;
      imgs.forEach((img) => {
        const r = img.getBoundingClientRect();
        // 首屏可见 + 下方一行附近: 立即请求; 前 3 张给高优先级。
        if (r.bottom >= mr.top && r.top <= mr.bottom + margin) {
          netThumbLoad(img, highLeft-- > 0);
        } else {
          pending.push(img);
        }
      });
      if (!pending.length) return;
      const observer = new IntersectionObserver((entries) => {
        if (epoch !== _netThumbEpoch || observer !== _netThumbObserver) return;
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          netThumbLoad(entry.target);
          try { observer.unobserve(entry.target); } catch (e) { /* 忽略 */ }
        });
      }, { root: main, rootMargin: `0px 0px ${margin}px 0px`, threshold: 0.01 });
      _netThumbObserver = observer;
      pending.forEach(img => observer.observe(img));
    }

    return {
      netThumbSrc, netThumbEagerCount, netThumbError, NET_THUMB_PLACEHOLDER,
      netThumbReset, netThumbAttach, getNetEpoch: () => _netThumbEpoch,
    };
  }

  window.VixiqSearchThumbs = { create };
})();
