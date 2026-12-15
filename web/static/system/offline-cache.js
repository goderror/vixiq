(function () {
  'use strict';

  function create({

  }) {
    // 缓存清单和网络回退统一由 sw.js 负责。页面仅注册并报告接管状态。
    let registration;

    function initPwa() {
      if (!window.isSecureContext || !navigator.serviceWorker || registration) return;
      registration = navigator.serviceWorker.register('/sw.js', { scope: '/' })
        .catch(() => { registration = null; });
    }

    function offlineStatus() {
      if (!window.isSecureContext || !navigator.serviceWorker) return '当前环境不支持离线缓存';
      if (navigator.serviceWorker.controller) return '离线缓存服务已接管页面';
      return registration === null ? '离线缓存注册失败' : '离线缓存尚未接管页面';
    }

    return { initPwa, offlineStatus };
  }

  window.VixiqOfflineCache = { create };
})();
