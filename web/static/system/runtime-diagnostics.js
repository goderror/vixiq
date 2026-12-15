(function () {
  'use strict';

  function create({
    $, esc, opFetchJson, offlineStatus,
  }) {
    // ============ 日志条 ============
    function appendLog(level, msg) {
      const panel = $('#log-panel');
      if (!panel) return;
      const empty = panel.querySelector('.log-empty');
      if (empty) empty.remove();
      const line = document.createElement('div');
      line.className = level === 'error' ? 'error' : level === 'warn' ? 'warn' : '';
      line.textContent = msg;
      panel.appendChild(line);
      while (panel.childNodes.length > 500) panel.removeChild(panel.firstChild);
      panel.scrollTop = panel.scrollHeight;
    }

    // ℹ️ 版本与构建信息: 用于确认当前跑的是不是最新打包版
    let versionSeq = 0;
    async function loadVersionInfo() {
      const seq = ++versionSeq;
      const el = $('#settings-version');
      if (!el) return;
      let v = null;
      try { v = await opFetchJson('/api/version', 10000); } catch (e) { /* 忽略 */ }
      if (seq !== versionSeq) return;
      if (!v || v.status !== 'ok') {
        el.innerHTML = '<span class="err-text">版本信息读取失败</span>';
        return '版本信息不可用';
      }
      // 前端资源版本串读当前页面的 script 标签 (服务端会注入成「手写标签-mtime指纹」)。
      // 只显示前面的**手写标签**(如 20260920j): 指纹尾巴是给浏览器做缓存失效用的,
      // 两个文件 mtime 相同时会重复成 `20260920j-1789967658-1789967658`, 摆给人看没意义
      // (2026-09-21: 版本处只写版本号)。
      const src = (document.querySelector('script[src*="app.js?v="]') || {}).src || '';
      const m = src.match(/[?&]v=([^&]+)/);
      const feTag = (m ? m[1] : '').split('-')[0];
      el.innerHTML =
        `后端构建时间：<b>${esc(v.built_at || '未知')}</b>`
        + `　·　运行方式：${v.frozen ? '打包版 (exe)' : '源码运行'}`
        + `<br>前端资源版本：<b>${esc(feTag || '(未知)')}</b>`
        + `　·　Python ${esc(v.python || '')}`;
      if (!m || !v.frontend) return '版本信息不完整';
      return m[1] === v.frontend ? '页面版本一致' : '服务端资源已变化，请刷新页面';
    }

    async function checkRuntime() {
      const btn = $('#runtime-check'), result = $('#runtime-status');
      if (btn.disabled) return;
      btn.disabled = true;
      result.textContent = '正在检查…';
      try {
        const [version, health, live] = await Promise.all([
          loadVersionInfo(),
          opFetchJson('/api/health', 5000).catch(() => null),
          opFetchJson('/api/diag/liveness', 5000).catch(() => null),
        ]);
        const report = [health?.ok === true ? '服务可用' : '无法确认服务状态'];
        if (Number.isFinite(live?.clients)) {
          report.push('事件连接 ' + live.clients);
          report.push(Number.isFinite(live.hb_ago) ? '上次心跳 ' + live.hb_ago + ' 秒前' : '尚未收到心跳');
        } else report.push('心跳信息不可用');
        report.push(version || '版本信息不可用', offlineStatus());
        result.textContent = report.join(' · ');
      } finally {
        btn.disabled = false;
      }
    }


    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      $('#runtime-check').addEventListener('click', checkRuntime);
    }

    return { bind, appendLog, loadVersionInfo };
  }

  window.VixiqRuntimeDiagnostics = { create };
})();
