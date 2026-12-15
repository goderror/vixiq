// 网络层保留可用的 JSON 响应，调用方通过 apiErr 判断业务错误。
(function () {
  'use strict';

  function create({ fetchImpl }) {
    async function requestJson(url, opts = {}) {
      const resp = await fetchImpl(url, opts);
      let data = null;
      try { data = await resp.json(); } catch (e) { /* 非 JSON */ }
      return { resp, data };
    }

    async function api(url, opts = {}) {
      const { resp, data } = await requestJson(url, opts);
      if (!resp.ok && !data) throw new Error('HTTP ' + resp.status);
      return data;
    }

    async function opFetchJson(url, timeoutMs) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs || 5000);
      try {
        const resp = await fetchImpl(url, { signal: ctrl.signal });
        let data = null;
        try {
          data = await resp.json();
        } catch (e) {
          // 响应头已到、响应体卡住/被中止: 必须抛「超时」, 不能吞成「任务查询失败」
          if (e && (e.name === 'AbortError'
                    || /aborted|terminated/i.test(String(e.message || '')))) {
            throw new Error('任务查询超时');
          }
          /* 非 JSON: 保持 null */
        }
        if (!resp.ok && !data) throw new Error('HTTP ' + resp.status);
        return data;
      } catch (e) {
        // 已收到响应头、但响应体卡住时, abort 常表现为 terminated/aborted 而非 AbortError
        if (e && (e.name === 'AbortError'
                  || /aborted|terminated/i.test(String(e.message || '')))) {
          throw new Error('任务查询超时');
        }
        throw e;
      } finally {
        clearTimeout(timer);
      }
    }

    return { api, apiErr, requestJson, opFetchJson, opWithTimeout };
  }

  function apiErr(r) {
    if (!r || r.status === 'error' || r.locked) {
      return (r && (r.error || r.message || r.msg)) || '操作失败（服务端未返回原因）';
    }
    return '';
  }

  function opWithTimeout(p, ms, text) {
    if (!ms) return Promise.resolve(p);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(text || '请求超时')), ms);
      Promise.resolve(p).then(
        v => { clearTimeout(t); resolve(v); },
        e => { clearTimeout(t); reject(e); });
    });
  }

  window.VixiqRequest = { create };
})();
