(function () {
  'use strict';

  function create({
    $, api, apiErr, librarySync, _refreshTidyHint, loadStats, loadTrashBadge,
    isTabActive, loadLibrary, loadLibFacets, loadAuthors, loadTrash, flushPending, paintSmartRefresh,
  }) {
    // ===== 智能刷新: 前台先快, 后台按变化范围补查 =====
    // 前台只重拉当前视图/计数, 不等待磁盘核对; 后台按 lastAction / 无范围时的磁盘索引同步。
    // 同一范围连续点击复用在途任务, 结果/失败/重试与整理入口显示在右下角状态条。
    let _refreshJobs = new Map();          // key -> job (含进度/渲染器)
    let _refreshRetries = new Map();       // key -> {act, stage}: 按范围保留失败, 可逐项重试
    let _refreshActiveKey = null;          // 当前状态条展示的任务; 其他任务在后台排队
    let _refreshStatusTimer = null;
    const REFRESH_STATUS_DELAY = 300;      // 短任务不弹浮层, 减少闪烁
    const REFRESH_DONE_HIDE = 3000;        // 成功结果展示时长

    function _refreshJobKey(act) {
      if (act && act.scope === 'work' && act.ids.length) {
        return 'work:' + [...act.ids].map(String).sort().join(',');
      }
      if (act && act.scope === 'author' && act.ids.length) {
        return 'author:' + [...act.ids].map(String).sort().join(',');
      }
      if (act && act.scope === 'library') return 'library';
      return 'disk';
    }

    function _refreshJobLabel(act) {
      if (act && act.label) return act.label;
      if (act && act.scope === 'work') return `作品 ${act.ids.join(', ')}`;
      if (act && act.scope === 'author') return `作者 ${act.ids.join(', ')}`;
      return '磁盘索引';
    }

    function _ensureRefreshStatus() {
      const el = $('#refresh-status');
      if (!el) return null;
      if (!el.querySelector('.rs-head')) {
        el.innerHTML =
          '<div class="rs-head"><span class="rs-stage" role="status" aria-live="polite"></span>' +
          '<span class="rs-count" aria-hidden="true"></span></div>' +
          '<div class="rs-track" role="progressbar" aria-valuemin="0"><div class="rs-bar"></div></div>' +
          '<div class="rs-actions"></div>';
      }
      return el;
    }

    function renderRefreshStatus(opts) {
      const el = _ensureRefreshStatus();
      if (!el) return;
      clearTimeout(_refreshStatusTimer);
      if (el.classList.contains('hidden')) {
        el.classList.remove('hidden', 'leaving');
        el.classList.add('show');       // 只在首次出现时放入场动画
      } else {
        el.classList.remove('leaving');
      }
      el.classList.toggle('ok', opts.kind === 'ok');
      el.classList.toggle('err', opts.kind === 'err');
      const stage = el.querySelector('.rs-stage');
      const text = opts.stage || '';
      if (stage.textContent !== text) stage.textContent = text;   // 读屏只播报阶段变化
      el.querySelector('.rs-count').textContent =
        opts.total ? `${opts.done || 0} / ${opts.total} 项` : '';
      const track = el.querySelector('.rs-track');
      const bar = el.querySelector('.rs-bar');
      track.style.display = opts.bar === false ? 'none' : '';
      if (opts.indeterminate) {
        bar.classList.add('indeterminate');
        bar.style.width = '';
        track.removeAttribute('aria-valuemax');
        track.removeAttribute('aria-valuenow');
      } else {
        bar.classList.remove('indeterminate');
        if (opts.total) {
          const pct = Math.max(0, Math.min(100,
            Math.round((opts.done || 0) / opts.total * 100)));
          bar.style.width = pct + '%';
          track.setAttribute('aria-valuemax', String(opts.total));
          track.setAttribute('aria-valuenow', String(opts.done || 0));
        } else {
          bar.style.width = '0%';
          track.removeAttribute('aria-valuemax');
          track.removeAttribute('aria-valuenow');
        }
      }
      el.querySelector('.rs-actions').innerHTML = opts.actions || '';
    }

    function hideRefreshStatus(delay = 0) {
      const el = $('#refresh-status');
      if (!el) return;
      clearTimeout(_refreshStatusTimer);
      const doHide = () => {
        if (el.classList.contains('hidden')) return;
        if (el.classList.contains('err')) return;   // 失败状态保留, 等用户重试/下次刷新
        el.classList.add('leaving');
        _refreshStatusTimer = setTimeout(() => {
          el.classList.add('hidden');
          el.classList.remove('leaving', 'show', 'ok', 'err');
        }, 180);
      };
      if (delay) _refreshStatusTimer = setTimeout(doHide, delay);
      else doHide();
    }

    function _refreshRetryAction(key) {
      const n = _refreshRetries.size;
      return (_refreshRetries.has(key)
          ? '<button class="btn danger" data-refresh-action="retry">重试</button>' : '')
        + (n > 1
          ? `<button class="btn ghost" data-refresh-action="cycle">下一个失败（${n}）</button>`
          : '');
    }

    function renderRetryStatus() {
      const key = _refreshActiveKey;
      const r = _refreshRetries.get(key);
      if (!r) return;
      renderRefreshStatus({
        stage: r.stage, kind: 'err', bar: false,
        actions: _refreshRetryAction(key),
      });
    }

    function cycleRefreshRetry() {
      const keys = Array.from(_refreshRetries.keys());
      if (!keys.length) return;
      const i = keys.indexOf(_refreshActiveKey);
      _refreshActiveKey = keys[(i + 1) % keys.length];
      renderRetryStatus();
    }

    async function refreshAfterJob(act) {
      // 完成后只补刷受影响的数据; 保留搜索/筛选/页码/勾选
      await flushPending();
      const jobs = [loadStats(), loadTrashBadge()];
      if (isTabActive('library')) {
        jobs.push(loadLibrary({ resetPage: false, force: true }), loadLibFacets());
      } else if (isTabActive('authors')) {
        jobs.push(loadAuthors({ resetPage: false }));
      } else if (isTabActive('trash')) {
        jobs.push(loadTrash());
      }
      await Promise.allSettled(jobs);
    }

    function _mergeScopeResult(acc, r) {
      if (!r) return;
      acc.works += Number(r.works || 0);
      acc.authors += Number(r.authors || 0);
      acc.renamed += Number(r.renamed || 0);
      acc.source_classified += Number(r.source_classified || 0);
      if (Array.isArray(r.missing_files)) acc.missing_files.push(...r.missing_files);
      if (r.note) acc.note = r.note;
    }

    function _refreshResultText(act, r) {
      if (!act || !act.scope || act.scope === 'library') {
        const n = Number((r && r.new_pages_linked) || 0);
        const rel = Number((r && r.pages_relinked) || 0);
        const miss = ((r && r.missing_ids) || []).length;
        const pend = ((r && r.pending) || []).length + ((r && r.conflicts) || []).length;
        const empty = ((r && r.empty_dirs) || []).length;
        const bad = ((r && r.corrupt_files) || []).length;
        return `新增 ${n} 张 · 重新关联 ${rel} 张`
          + (miss ? ` · 缺失 ${miss}` : '')
          + (pend ? ` · 待确认 ${pend}` : '')
          + (empty ? ` · 空目录 ${empty}` : '')
          + (bad ? ` · 损坏 ${bad}` : '')
          + ((r && r.scan_incomplete) ? ' · 扫描不完整' : '');
      }
      if (act.scope === 'work') {
        const miss = ((r && r.missing_files) || []).length;
        return `作品核对 ${Number((r && r.works) || 0)} 个${miss ? ` · 缺失 ${miss}` : ''}`;
      }
      if (act.scope === 'author') {
        return `作者核对 ${Number((r && r.authors) || 0)} 位`
          + `${r && r.renamed ? ` · 改名 ${r.renamed}` : ''}`
          + `${r && r.note ? ` · ${r.note}` : ''}`;
      }
      return '后台核对完成';
    }

    async function runRefreshJob(key, act, forceActive = false) {
      // 同一范围连续点击: 复用在途任务与现有进度, 不从头开始
      const running = _refreshJobs.get(key);
      if (running) {
        if (forceActive || !(_refreshRetries.size && !_refreshRetries.has(key))) {
          _refreshActiveKey = key;
        }
        running.render(true);
        return running.promise;
      }
      // 新任务开始 → 取消上一个结果「3 秒自动收起」的定时器, 否则会把本次状态一起藏掉
      clearTimeout(_refreshStatusTimer);
      // 其他范围还有失败待重试 → 新任务后台排队; 重试某个失败范围时 forceActive 例外
      const blockedByFailure = !forceActive
        && _refreshRetries.size > 0 && !_refreshRetries.has(key);

      const ids = (act && (act.scope === 'work' || act.scope === 'author'))
        ? [...act.ids] : [];
      const job = {
        key, at: Date.now(), label: _refreshJobLabel(act), shown: false, done: false,
        stage: '页面已更新 · 后台核对中', doneCount: 0, total: 0,
        indeterminate: true, kind: '', actions: '', bar: true,
      };
      // 先占位再启动: 并发点击/同步 DOM 事件里也不会重复启动同一范围
      _refreshJobs.set(key, job);
      if (!blockedByFailure) _refreshActiveKey = key;   // 失败入口优先保留
      job.render = (force = false) => {
        if (_refreshActiveKey !== job.key) return;   // 不抢另一个范围的状态条
        if (job.done && !force) return;
        if (!force && !job.shown && Date.now() - job.at < REFRESH_STATUS_DELAY) return;
        job.shown = true;
        renderRefreshStatus({
          stage: job.stage, done: job.doneCount, total: job.total,
          indeterminate: job.indeterminate, kind: job.kind,
          actions: job.actions, bar: job.bar,
        });
      };
      job._showTimer = setTimeout(() => job.render(true), REFRESH_STATUS_DELAY);

      job.promise = (async () => {
        const failed = [];
        const failedIds = [];
        let result = null;
        try {
          if (ids.length) {
            const scope = act.scope;
            job.total = ids.length + 1;      // 核对 N 项 + 补刷页面数据
            job.indeterminate = false;
            job.stage = scope === 'work' ? '核对作品' : '核对作者';
            job.render();
            const acc = { works: 0, authors: 0, renamed: 0, source_classified: 0,
                          missing_files: [], note: '' };
            for (const id of ids) {
              job.stage = `${scope === 'work' ? '核对作品' : '核对作者'} `
                + `${job.doneCount + 1} / ${ids.length}`;
              job.render();
              try {
                // 逐个提交: 进度按服务端真实完成数推进, 也便于只重试失败项
                const r = await api('/api/library/refresh-scope', { method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ scope, ids: [id] }) });
                const err = apiErr(r);
                if (err) throw new Error(err);
                _mergeScopeResult(acc, r);
              } catch (e) {
                failed.push(`${id}: ${e.message || '核对失败'}`);
                failedIds.push(id);
              }
              job.doneCount += 1;
              job.render();
            }
            result = acc;
            if (failedIds.length === ids.length) {
              throw new Error(failed[0] || '核对失败');
            }
          } else {
            // 无法确定范围 (例如外部往图库塞了图片) → 后台磁盘索引同步
            job.stage = '检查目录';
            job.indeterminate = true;
            job.render();
            const response = await librarySync.requestDiskSync();
            result = response && response.h;
            const syncErr = librarySync.syncError(result);
            if (syncErr) throw new Error(syncErr);
          }

          job.stage = '更新页面数据';
          if (job.total) job.indeterminate = false;
          job.render();
          await refreshAfterJob(act);
          if (job.total) {
            job.doneCount = Math.max(job.doneCount, job.total);
            job.render();
          }

          job.stage = '检查整理项';
          job.render();
          const tidyN = await _refreshTidyHint(act, result);
          const text = _refreshResultText(act, result);
          // 磁盘同步有缺失/待确认/扫描不完整时, 结果条保留「查看同步结果」入口, 不自动收起
          const issueSync = (!act || !act.scope || act.scope === 'library') && result
            && (((result.missing_ids || []).length)
                || ((result.pending || []).length) || ((result.conflicts || []).length)
                || ((result.normalize_pending || []).length)
                || result.scan_incomplete);
          job.done = true;
          clearTimeout(job._showTimer);
          const statusEl = $('#refresh-status');
          const statusVisible = !!(statusEl && !statusEl.classList.contains('hidden'));
          const others = Array.from(_refreshJobs.keys()).filter(k => k !== job.key);
          // 本次浮层没出现过、且页面上也没有旧结果 → 短任务不弹, 避免闪烁;
          // 若旧结果还挂着(例如重试很快成功), 必须把它更新掉, 不能留着旧失败。
          const fast = !job.shown && !statusVisible
            && Date.now() - job.at < REFRESH_STATUS_DELAY && !failed.length;
          if (failed.length) {
            // 失败优先: 每个范围各自进失败队列, 状态条显示当前这一条
            _refreshActiveKey = job.key;
            job.bar = false;
            job.indeterminate = false;
            job.kind = 'err';
            job.stage = `${text}（${failed.length} 项失败：${failed[0]}）`;
            _refreshRetries.set(key, {
              act: { ...act, ids: failedIds },
              stage: job.stage,
            });
            job.actions = _refreshRetryAction(key);
            job.render(true);
          } else {
            _refreshRetries.delete(key);   // 重试成功后清掉自己的失败记录
            if (_refreshRetries.size) {
              // 别的范围还有失败待重试: 成功不覆盖; 若是自己重试成功, 切到下一条失败
              if (_refreshActiveKey === job.key) {
                _refreshActiveKey = _refreshRetries.keys().next().value;
                renderRetryStatus();
              }
            } else if (_refreshActiveKey !== job.key) {
              // 另一个范围正显示: 本次成功静默结束, 不抢/不收起别人的进度
            } else if (others.length) {
              // 还有在途任务: 让位给下一条, 不收起别人的进度
              _refreshActiveKey = others[0];
              const nxt = _refreshJobs.get(others[0]);
              if (nxt) nxt.render(true);
            } else if (fast && !issueSync && !tidyN) {
              hideRefreshStatus();            // 无待处理项的短操作不弹浮层
            } else {
              job.bar = false;
              job.indeterminate = false;
              job.kind = 'ok';
              job.stage = `✓ ${text}`;
              job.actions = (issueSync
                  ? '<button class="btn ghost" data-sync-action="showSyncResult">查看同步结果</button>' : '')
                + (tidyN > 0
                  ? `<button class="btn accent" data-tidy-action="openTidyPreview">🧹 整理文件夹（${tidyN} 项）</button>`
                  : '');
              job.render(true);
              if (!tidyN && !issueSync) hideRefreshStatus(REFRESH_DONE_HIDE);
            }
          }
          return result;
        } catch (e) {
          job.done = true;
          clearTimeout(job._showTimer);
          _refreshActiveKey = job.key;
          job.kind = 'err';
          job.bar = false;
          job.indeterminate = false;
          // 磁盘同步部分成功时, 分别展示已经完成的计数和失败原因
          const nDone = Number((result && result.new_pages_linked) || 0);
          const nRel = Number((result && result.pages_relinked) || 0);
          const part = (nDone || nRel)
            ? `已新增 ${nDone} 张 · 重新关联 ${nRel} 张；` : '';
          const why = (result && result.write_skipped)
            ? `部分同步未完成：${result.write_skipped}`
            : (result && result.root_available === false)
              ? (result.error || '图库不可用')
              : `后台核对失败：${e.message || '未知错误'}`;
          job.stage = `⚠ ${part}${why}`;
          const retryAct = (act && failedIds.length && act.ids)
            ? { ...act, ids: failedIds } : act;
          _refreshRetries.set(key, { act: retryAct, stage: job.stage });
          job.actions = _refreshRetryAction(key);
          job.render(true);
          return { error: e.message || '未知错误' };
        } finally {
          job.done = true;
          clearTimeout(job._showTimer);
          _refreshJobs.delete(key);
          paintSmartRefresh();
        }
      })();
      return job.promise;
    }

    function retryRefreshJob() {
      let key = _refreshActiveKey;
      if (!key || !_refreshRetries.has(key)) {
        key = _refreshRetries.keys().next().value;
      }
      const r = key ? _refreshRetries.get(key) : null;
      if (!r) return;
      _refreshRetries.delete(key);
      // 只重试当前失败范围; 其他范围的失败仍留在队列里, 成功后再切过去
      runRefreshJob(key, r.act, true);
    }
    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      document.addEventListener('click', event => {
        const button = event.target.closest?.('[data-refresh-action]');
        if (!button || button.disabled) return;
        const d = button.dataset;
        if (d.refreshAction === 'retry') return retryRefreshJob();
        if (d.refreshAction === 'cycle') return cycleRefreshRetry();
      });
    }

    function resume(key) {
      const running = _refreshJobs.get(key);
      if (!running) return false;
      running.render(true);
      return true;
    }

    return { bind, runRefreshJob, keyFor: _refreshJobKey, resume };
  }

  window.VixiqRefreshJobs = { create };
})();
