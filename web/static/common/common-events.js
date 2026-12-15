'use strict';

(function () {
  const POLL_MS = 20000;
  const MERGE_MS = 350;
  const MAX_RECEIVED = 256;
  const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

  function create({ api, handleEvent, refreshByScope, paintSmartRefresh, afterFlush }) {
    let started = false;
    let es = null;
    let timer = null;
    let mergeTimer = null;
    let epoch = 0;
    let version = 0;
    // 跳号的推送先刷新对应域，缺口由原有轮询补查。只缓存有限个号，断网时不累积消息。
    const received = new Set();
    const seenRev = new Map();
    let firstStart = true;
    let inFlight = false;
    const pending = new Set();
    const refreshing = new Set();

    function advance(rev, snapshot) {
      if (!Number.isSafeInteger(rev) || rev <= version) return;
      if (snapshot) {
        // 查询结果覆盖 since 之后的所有变更域，迟到的快照不能回退游标。
        version = rev;
        for (const n of received) if (n <= version) received.delete(n);
      } else if (rev === version + 1) {
        version = rev;
      } else {
        if (received.size < MAX_RECEIVED) received.add(rev);
        return;
      }
      while (received.delete(version + 1)) version++;
    }

    function record(payload, { snapshot = false, baseline = false } = {}) {
      const rev = Number(payload?.rev);
      advance(rev, snapshot);
      if (baseline) return;
      for (const [scope, detail] of Object.entries(payload?.scopes || {})) {
        if (!hasOwn(refreshByScope, scope) || typeof refreshByScope[scope] !== 'function') continue;
        // 推送和补查可能先后抵达。快照要按各域版本去重，无版本时保守刷新。
        const itemRev = snapshot ? Number(detail?.rev) : rev;
        const seen = seenRev.get(scope) || 0;
        if (Number.isSafeInteger(itemRev) && itemRev > 0) {
          // 后端重启后推送可能从低版本开始，仍按原语义刷新这些域。
          if (itemRev <= seen && (snapshot || itemRev >= version)) continue;
          if (itemRev > seen) seenRev.set(scope, itemRev);
        }
        pending.add(scope);
      }
      if (pending.size) schedule();
    }

    function schedule() {
      if (!started || mergeTimer !== null) return;
      mergeTimer = setTimeout(() => { mergeTimer = null; flushDirty(); }, MERGE_MS);
    }

    async function flushDirty() {
      if (mergeTimer !== null) { clearTimeout(mergeTimer); mergeTimer = null; }
      if (!pending.size) return;
      // 图片和作品共用同一个视图，按首次出现的顺序刷新。
      const scopes = [...new Set([...pending].map(s => s === 'pages' ? 'artworks' : s))];
      pending.clear();
      const current = epoch;
      refreshing.add(scopes);
      try {
        for (const scope of scopes) {
          try { await refreshByScope[scope](); } catch (_) { /* 一个域失败不阻塞其他域 */ }
          if (current !== epoch) return;
        }
        afterFlush(scopes);
        paintSmartRefresh();
      } finally {
        refreshing.delete(scopes);
      }
    }

    const onDirty = (payload) => {
      if (!payload || typeof payload !== 'object') return;
      record(payload);
      paintSmartRefresh();
    };

    async function sync(myEpoch, baseline = false) {
      if (inFlight) return;
      inFlight = true;
      try {
        const res = await api('/api/dirty?since=' + encodeURIComponent(version));
        if (myEpoch !== epoch) return;
        record(res, { snapshot: true, baseline });
      } catch (_) {
        // 失败下次再试
      } finally {
        if (myEpoch === epoch) {
          inFlight = false;
          if (!baseline) paintSmartRefresh();
        }
      }
    }

    function start() {
      if (started) return;
      started = true;
      epoch++;
      const myEpoch = epoch;
      inFlight = false;

      if (typeof window.EventSource === 'function') {
        try {
          es = new window.EventSource('/api/events');
          es.onmessage = (evt) => {
            if (myEpoch !== epoch) return;
            let data;
            try { data = JSON.parse(evt.data); } catch (_) { return; }
            if (data && typeof data === 'object' && typeof handleEvent === 'function') {
              handleEvent(data);
            }
          };
        } catch (_) { es = null; }
      }
      if (pending.size) schedule(); // 保留停止前的域
      // 首次加载只对齐版本。恢复页面或基线失败后要补查所有错过的更新。
      void sync(myEpoch, firstStart);
      firstStart = false;
      timer = setInterval(() => { if (myEpoch === epoch) sync(myEpoch); }, POLL_MS);
    }

    function stop() {
      started = false;
      epoch++;
      // 隐藏时可能只刷完半批，而版本号已经前进。恢复时重新取这批数据。
      for (const scopes of refreshing) scopes.forEach(scope => pending.add(scope));
      refreshing.clear();
      if (es) {
        try { es.onmessage = null; es.close(); } catch (_) {}
        es = null;
      }
      if (timer !== null) { clearInterval(timer); timer = null; }
      if (mergeTimer !== null) { clearTimeout(mergeTimer); mergeTimer = null; }
      inFlight = false;
    }

    return { start, stop, onDirty, flushDirty, pendingScopes: () => [...pending] };
  }

  window.VixiqEvents = { create };
})();
