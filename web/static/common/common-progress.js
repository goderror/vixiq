(function () {
  'use strict';

  function create({ esc, opById, opFetchJson, opWithTimeout }) {
    // ============ ⏳ 共用耗时任务进度控件与任务跟踪 (设计稿第五节, 2026-11-24) ============
    // 控件: 一个控件支持 flow=流动 / count=计数 / segments=分段充能, 可随阶段切换。
    // 跟踪: 同一页面同一任务只保留一套轮询; 单次查询有超时, 中断时保留最后进度;
    //       任务状态/结果先存业务记录, 只有「弹窗可见且归属匹配」才更新、关闭或替换。
    // 播报: 阶段文字进 aria-live=polite 的隐藏区域 (逐张计数不进), 结果由弹窗标题播报。
    const _opTracks = new Map();     // "业务:任务号" → 轮询 Promise

    // ---- 进度控件约 300ms 出现阈值: 短任务直接出结果, 不闪进度条 ----
    function opRevealProgressIn(scope) {
      if (!scope || !scope.querySelectorAll) return;
      scope.querySelectorAll('.op-progress').forEach(el => {
        if (el.dataset.opReveal === '1') return;
        // 复用节点时旧一轮的显示定时器必须先清掉, 否则它会按上一轮的时间提前显示本轮
        if (el._opRevealTimer) {
          clearTimeout(el._opRevealTimer);
          el._opRevealTimer = null;
        }
        el.dataset.opReveal = '1';
        el.classList.add('op-fade-in');
        el._opRevealTimer = setTimeout(() => {
          el._opRevealTimer = null;
          if (el.isConnected) el.classList.add('op-shown');
        }, 300);
      });
    }

    // 生成进度控件结构。wid 同时作为子元素 id 前缀; 可用 textId/fillId 覆盖
    // (兼容历史入口已有的 imp-run-text / imp-run-fill 等 id)。
    function opProgressHtml(wid, o) {
      o = o || {};
      const mode = o.mode || 'count';
      const hidden = o.hidden ? ' hidden' : '';
      const textId = o.textId || (wid + '-text');
      const fillId = o.fillId || (wid + '-fill');
      const liveId = o.liveId || (wid + '-live');
      const live = `<span class="sr-only" id="${liveId}" role="status" aria-live="polite" aria-atomic="true"></span>`;
      if (mode === 'flow') {
        return `
          <div class="op-progress${hidden}" id="${wid}">
            <div class="op-track flow"><div class="op-fill"></div></div>
            <div class="op-labels"><span id="${textId}">${esc(o.text || '')}</span></div>
            ${live}
          </div>`;
      }
      if (mode === 'segments') {
        const stages = o.stages || [];
        const segs = stages.map(() => '<div class="op-seg"></div>').join('');
        const labels = stages.map(s => `<span>${esc(s)}</span>`).join('');
        return `
          <div class="op-progress${hidden}" id="${wid}">
            <div class="op-segments" id="${wid}-segs">${segs}</div>
            <div class="op-labels" id="${wid}-labels">${labels}</div>
            ${live}
          </div>`;
      }
      return `
        <div class="op-progress${hidden}" id="${wid}">
          <div class="op-track"><div class="op-fill" id="${fillId}"></div></div>
          <div class="op-labels">${o.label ? `<span>${esc(o.label)}</span>` : ''}<span id="${textId}">${esc(o.text || '')}</span></div>
          ${live}
        </div>`;
    }

    // 更新进度控件。o: {mode, done, total, text, hidden, stage(读屏阶段),
    //                   stages, stageIndex, failedIndex, running(segments 用)}
    function opProgressPaint(wid, o) {
      o = o || {};
      const box = document.getElementById(wid);
      if (!box) return;
      if (o.hidden !== undefined) box.classList.toggle('hidden', !!o.hidden);
      if (o.stage !== undefined) {
        const live = document.getElementById(o.liveId || (wid + '-live'));
        // 只在阶段变化时写入 → 读屏按阶段播报, 不被逐张计数打断
        if (live && live.textContent !== String(o.stage || '')) {
          live.textContent = String(o.stage || '');
        }
      }
      if (o.mode === 'segments') {
        const stages = o.stages || [];
        const idx = Number.isInteger(o.stageIndex) ? o.stageIndex : -1;
        const failed = Number.isInteger(o.failedIndex) && o.failedIndex >= 0
          ? o.failedIndex : -1;
        const doneCount = failed >= 0 ? failed : idx;
        const running = o.running !== false && failed < 0;
        const sbox = document.getElementById(wid + '-segs');
        if (sbox) sbox.innerHTML = stages.map((s, i) => {
          const cls = [];
          if (i < doneCount) cls.push('done');
          if (i === failed) cls.push('failed');
          if (running && i === idx) cls.push('active');
          return `<div class="op-seg ${cls.join(' ')}" title="${esc(s)}"></div>`;
        }).join('');
        const lbox = document.getElementById(wid + '-labels');
        if (lbox) lbox.innerHTML = stages.map((s, i) =>
          `<span class="${i === idx ? 'on' : ''}${i === failed ? ' bad' : ''}">${esc(s)}</span>`).join('');
        return;
      }
      const txt = document.getElementById(o.textId || (wid + '-text'));
      if (o.mode === 'flow') {
        // 只更新阶段时保留原可见文案 (扫描文案不能被读屏 paint 清空)
        if (txt && o.text !== undefined) txt.textContent = o.text;
        return;
      }
      const total = Number(o.total || 0);
      const done = Math.max(0, Math.min(Number(o.done || 0),
        total || Number(o.done || 0)));
      const fill = document.getElementById(o.fillId || (wid + '-fill'));
      if (fill) fill.style.width =
        Math.max(0, Math.min(100, total ? done / total * 100 : 0)).toFixed(1) + '%';
      if (txt) txt.textContent = o.text || (total ? `已处理 ${done}／${total} 项` : '');
    }

    // 通用任务状态轮询: 单次请求超时 + 短暂错误自动重试, 连续失败或超时才抛错。
    // 任务自身报错时抛出的 Error 带 job 字段, 便于业务区分「任务失败」与「查询中断」。
    async function opPollJobStatus(url, jobId, onState, opts) {
      const o = opts || {};
      let errors = 0;
      const deadline = Date.now() + (o.timeoutMs || 30 * 60 * 1000);
      for (;;) {
        let job = null;
        let failMsg = '';
        try {
          job = await opFetchJson(`${url}/${jobId}`, o.requestTimeoutMs || 5000);
        } catch (e) {
          failMsg = e.message;
        }
        if (job && job.status === 'ok') {
          errors = 0;
          onState(job);
          if (job.state !== 'running') {
            if (job.state === 'error') {
              const err = new Error(job.error || o.errorText || '任务失败');
              err.job = job;
              throw err;
            }
            return job;
          }
        } else {
          // HTTP 5xx 等带 JSON 的错误响应也会走到这里 → 计入重试, 保留最后进度
          failMsg = failMsg || (job && (job.error || job.message)) || '任务查询失败';
          errors += 1;
          if (errors >= (o.retries || 5) || Date.now() > deadline) {
            throw new Error(failMsg);
          }
          await new Promise(r => setTimeout(r, 600));
          continue;
        }
        if (Date.now() > deadline) throw new Error(o.timeoutText || '任务超时');
        await new Promise(r => setTimeout(r, 250));
      }
    }

    // 按任务号跟踪: 同一业务同一任务只跑一套轮询 (重开入口/重复点击不会叠加请求)。
    function opTrackJob(key, jobId, o) {
      const trackKey = key + ':' + jobId;
      if (_opTracks.has(trackKey)) return _opTracks.get(trackKey);
      const p = (async () => {
        try {
          const job = await opPollJobStatus(o.url, jobId, o.onState, o);
          await (o.onDone ? o.onDone(job) : null);
        } catch (e) {
          if (o.onError) o.onError(e);
        } finally {
          _opTracks.delete(trackKey);
        }
      })();
      _opTracks.set(trackKey, p);
      return p;
    }

    // ============ 共用进度入口 (三种接法: 普通请求 / 浏览器上传 / 后台任务) ============
    // 业务只声明 key、挂载点、执行函数与展示选项；启动反馈、按钮禁用/复位、约 300ms
    // 出现阈值、流动／计数切换、串行查询与超时重试、迟到回包隔离、切页接回都由这里统一处理。
    // 业务层继续负责确认、锁定对象、实际计数口径、提交/回滚与结果副作用。
    const _opRuns = new Map();      // key -> 当前/最近一个运行实例
    let _opRunSeq = 0;

    function opSessionSet(key, id) {
      try {
        if (id) sessionStorage.setItem('vixiq.op.' + key + '.task', id);
        else sessionStorage.removeItem('vixiq.op.' + key + '.task');
      } catch (e) {}
    }

    function opSessionGet(key) {
      try { return sessionStorage.getItem('vixiq.op.' + key + '.task') || ''; }
      catch (e) { return ''; }
    }

    function opRunHost(run) {
      return run && run.o.host ? opById(run.o.host) : opById('#op-progress-host');
    }

    function opRunEnsure(run) {
      const host = opRunHost(run);
      if (!host) return null;
      if (run.o.area) {
        const area = opById(run.o.area);
        if (area) area.classList.remove('hidden');
      }
      if (opById(run.flowId) && opById(run.countId)) {
        // 复用上一轮的节点: 每次新任务都要按本轮开始时间重新计 300ms 阈值
        if (!run.revealArmed) {
          opRunResetReveal(run);
          opRevealProgressIn(host);
          run.revealArmed = true;
        }
        return host;
      }
      host.innerHTML = opProgressHtml(run.flowId, {
          mode: 'flow', text: run.o.scanText || run.o.flowText || '正在处理…' }) +
        opProgressHtml(run.countId, {
          mode: 'count', label: run.o.label || '',
          text: `已处理 0／0 ${run.o.unit || '项'}`, hidden: true });
      run.revealArmed = true;
      opRevealProgressIn(host);
      return host;
    }

    function opRunCountText(run, done, total) {
      if (typeof run.o.countText === 'function') {
        try { return run.o.countText(done, total); } catch (e) {}
      }
      return `已处理 ${done}／${total} ${run.o.unit || '项'}`;
    }

    function opRunPaint(run, st) {
      if (!run || run.settled) return;
      if (!opRunEnsure(run)) return;   // 反馈区已关闭: 不强行画到别处
      const total = Math.max(0, Number((st && st.total) || 0));
      const done = Math.max(0, Number((st && st.done) || 0));
      const counting = total > 0;
      const stage = String((st && st.stage) || run.o.scanText || '正在处理…');
      run.last = Object.assign({}, run.last || {}, st || {}, { stage, done, total });
      opProgressPaint(run.flowId, {
        mode: 'flow', hidden: counting, stage,
        text: counting ? (run.o.label || '正在处理…') : stage,
      });
      opProgressPaint(run.countId, {
        mode: 'count', hidden: !counting, done, total,
        label: run.o.label || '', stage,
        text: opRunCountText(run, done, total),
      });
      const note = opById(run.o.note);
      if (note && run.o.noteCurrent) {
        note.textContent = (counting && st && st.current)
          ? `当前：${st.current}` : (run.o.scanText || '');
      }
    }

    function opRunBusy(run, busy) {
      const o = (run && run.o) || {};
      const btn = opById(o.button);
      if (btn) {
        if (busy) {
          if (!run.btnSaved) {
            run.btnSaved = true;
            run.btnText = btn.textContent;
            run.btnDisabled = !!btn.disabled;
          }
          btn.disabled = true;
          if (o.busyText) btn.textContent = o.busyText;
        } else if (run.btnSaved) {
          btn.textContent = run.btnText;
          btn.disabled = run.btnDisabled;
          run.btnSaved = false;
        }
      }
      const inputs = Array.isArray(o.inputs) ? o.inputs : (o.inputs ? [o.inputs] : []);
      inputs.forEach(sel => {
        const el = opById(sel);
        if (!el) return;
        if (busy) {
          if (el.dataset.opDisabled === undefined) {
            el.dataset.opDisabled = el.disabled ? '1' : '0';
          }
          el.disabled = true;
        } else if (el.dataset.opDisabled !== undefined) {
          el.disabled = el.dataset.opDisabled === '1';
          delete el.dataset.opDisabled;
        }
      });
    }

    function opRunResetReveal(run) {
      const host = opRunHost(run);
      if (!host || !host.querySelectorAll) return;
      host.querySelectorAll('.op-progress').forEach(el => {
        if (el._opRevealTimer) {
          clearTimeout(el._opRevealTimer);
          el._opRevealTimer = null;
        }
        el.classList.remove('op-fade-in', 'op-shown');
        delete el.dataset.opReveal;
      });
    }

    function opRunCreate(options) {
      const o = options || {};
      const key = String(o.key || 'op');
      const run = {
        key, o,
        flowId: o.flowId || (key + '-flow'),
        countId: o.countId || (key + '-count'),
        gen: ++_opRunSeq, state: 'running', settled: false,
        last: null, snapshot: null, taskId: opSessionGet(key),
        looping: false, detached: false, xhr: null,
        btnSaved: false, result: null, error: '', revealArmed: false,
      };
      run.ctl = {
        key,
        report(st) {
          if (run.settled || run.gen !== _opRunSeq) return;
          opRunPaint(run, st || {});
        },
        get state() { return run.state; },
        get result() { return run.result; },
        get error() { return run.error; },
      };
      _opRuns.set(key, run);
      opRunResetReveal(run);
      return run;
    }

    function opRunFinish(run, state, payload) {
      if (!run || run.settled) return;
      run.settled = true;
      run.state = state;
      run.result = payload && payload.result;
      run.error = (payload && payload.error) || '';
      run.xhr = null;
      opRunBusy(run, false);
      if (run.o.area) {
        const area = opById(run.o.area);
        if (area) area.classList.remove('hidden');
      }
      if (opById(run.flowId)) opProgressPaint(run.flowId, { mode: 'flow', hidden: true });
      if (opById(run.countId)) opProgressPaint(run.countId, { mode: 'count', hidden: true });
      // 结束即清掉本轮显示定时器: 后续复用节点时不会按旧任务的时间提前显示
      [run.flowId, run.countId].forEach(id => {
        const el = opById(id);
        if (el && el._opRevealTimer) {
          clearTimeout(el._opRevealTimer);
          el._opRevealTimer = null;
        }
      });
      const note = opById(run.o.note);
      if (note) {
        if (state === 'error') {
          note.innerHTML = typeof run.o.errorHtml === 'function'
            ? run.o.errorHtml(run.error)
            : `<span class="err-text">${esc(run.error || '操作失败')}</span>`;
        } else if (typeof run.o.resultHtml === 'function') {
          note.innerHTML = run.o.resultHtml(run.result, run);
        }
      }
      try {
        if (state === 'error') {
          if (typeof run.o.onError === 'function') {
            run.o.onError(new Error(run.error || '操作失败'), run);
          }
        } else if (typeof run.o.onDone === 'function') {
          run.o.onDone(run.result, run);
        }
      } catch (e) { /* 业务回调异常不影响共用状态 */ }
    }

    function opTaskValue(map, name, snap, fallback) {
      const fn = map && map[name];
      if (typeof fn !== 'function') return fallback;
      try { return fn(snap); } catch (e) { return fallback; }
    }

    function opTaskApply(run, snap) {
      const map = (run.o.task || {}).map || {};
      const st = {
        stage: opTaskValue(map, 'stage', snap, (snap && snap.stage) || ''),
        done: Number(opTaskValue(map, 'done', snap, (snap && snap.done) || 0) || 0),
        total: Number(opTaskValue(map, 'total', snap, (snap && snap.total) || 0) || 0),
        current: opTaskValue(map, 'current', snap, (snap && snap.current) || ''),
      };
      opRunPaint(run, st);
      const task = run.o.task || {};
      if (typeof task.onState === 'function') {
        try { task.onState(snap, run); } catch (e) {}
      }
      const err = opTaskValue(map, 'error', snap,
        snap && snap.status === 'error' ? (snap.error || '任务失败') : '');
      if (err) return { terminal: true, error: String(err) };
      const running = opTaskValue(map, 'running', snap,
        !!(snap && (snap.status === 'running' || snap.status === 'scanning')));
      if (!running) {
        return { terminal: true,
                 result: opTaskValue(map, 'result', snap, snap && snap.result) };
      }
      return { terminal: false };
    }

    function opTaskSleep(ms) {
      // 仅用于「关窗暂停」: 浏览器里正常计时; Node 测试里 unref, 不让暂停中的任务
      // 单独把进程挂住 (真正的在途查询仍由测试自己的计时器保活)。
      return new Promise(resolve => {
        const t = setTimeout(resolve, ms);
        if (t && typeof t.unref === 'function') t.unref();
      });
    }

    async function opTaskLoop(run, immediate) {
      // 同一任务只允许一条串行查询链: 连续 resume / 重复接回都不会再发第二个 GET。
      // detach 只暂停新查询; 在途的旧查询返回后仍可接管结果。重开后立即补一次查询。
      if (!run || run.looping || run.settled) return;
      const a = run.o.task || {};
      if (typeof a.read !== 'function' || !run.taskId) return;
      const gen = run.gen;
      const deadline = Date.now() + (a.timeoutMs || 30 * 60 * 1000);
      let errors = 0;
      let delay = !immediate;
      // 启动观察期快速补查: 首查 running 后短时间内再查一次, 然后回到正常节奏。
      // 仅任务显式声明 fastFollowUpMs 时启用 (当前只有单图反搜来源)。
      let fastNext = false;
      let fastLeft = Number(a.fastFollowUpMs || 0) > 0 ? 1 : 0;
      run.looping = true;
      try {
        while (run.gen === gen && !run.settled) {
          if (run.detached) {
            // 关闭反馈区: 不再发起新查询; 已发出的旧查询仍会走完并缓存结果
            await opTaskSleep(100);
            delay = false;
            continue;
          }
          if (delay) {
            const waitMs = fastNext ? Number(a.fastFollowUpMs) : (a.intervalMs || 600);
            await new Promise(r => setTimeout(r, waitMs));
          }
          delay = true;
          fastNext = false;
          if (run.gen !== gen || run.settled) return;
          if (run.detached) continue;
          let snap = null;
          try {
            snap = await a.read(run.taskId);
            errors = 0;
          } catch (e) {
            if (run.gen !== gen) return;
            errors += 1;
            if (errors >= (a.retries || 5) || Date.now() > deadline) {
              opRunFinish(run, 'error', {
                error: '任务查询中断：' + (e.message || e) + '。可稍后返回重试接回',
              });
              return;
            }
            continue;
          }
          if (run.gen !== gen || run.settled) return;
          if (!snap) {
            errors += 1;
            if (errors >= (a.retries || 5)) {
              opRunFinish(run, 'error', { error: '任务状态不可用，可稍后返回重试接回' });
              return;
            }
            continue;
          }
          // 关窗期间返回的旧查询也接管: 只缓存/结算, 不强行画到已关闭的反馈区
          run.snapshot = snap;
          const r = opTaskApply(run, snap);
          if (r.terminal) {
            if (r.error) opRunFinish(run, 'error', { error: r.error });
            else opRunFinish(run, 'done', { result: r.result });
            return;
          }
          if (Date.now() > deadline) {
            opRunFinish(run, 'error', { error: '任务超时，可稍后返回重试接回' });
            return;
          }
          if (fastLeft > 0) {
            fastLeft -= 1;
            fastNext = true;
          }
        }
      } finally {
        run.looping = false;
      }
    }

    async function opTaskStart(run) {
      const a = run.o.task || {};
      let start = null;
      try {
        start = await opWithTimeout(a.start(), a.startTimeoutMs || 15000, '任务启动超时');
      } catch (e) {
        opRunFinish(run, 'error', { error: '任务启动失败：' + (e.message || e) });
        return;
      }
      const snap = (typeof a.snapshotOf === 'function')
        ? a.snapshotOf(start) : ((start && start.task) || start || {});
      let id = typeof a.idOf === 'function'
        ? a.idOf(start) : ((snap && snap.id) || (start && start.id));
      if (!id && a.fixedId) id = a.fixedId;
      if (id) {
        run.taskId = String(id);
        opSessionSet(run.key, run.taskId);
      }
      run.snapshot = snap;
      if (typeof a.onAttached === 'function') {
        try { a.onAttached(start, run); } catch (e) {}
      }
      const r = opTaskApply(run, snap);
      if (r.terminal) {
        if (r.error) opRunFinish(run, 'error', { error: r.error });
        else opRunFinish(run, 'done', { result: r.result });
        return;
      }
      if (!run.taskId) {
        opRunFinish(run, 'error', { error: '任务未返回可查询的任务号' });
        return;
      }
      // 启动回执只表示已受理: 立即查一次真实状态, 避免短任务先显示一个假计数
      await opTaskLoop(run, true);
    }

    function opUploadStart(run) {
      const o = run.o || {};
      const u = o.upload || {};
      const xhr = new XMLHttpRequest();
      run.xhr = xhr;
      const gen = run.gen;
      const mine = () => run.gen === gen && _opRuns.get(run.key) === run && !run.settled;
      xhr.open('POST', u.url);
      xhr.timeout = u.timeout || 120000;
      xhr.upload.onprogress = (e) => {
        if (!mine()) return;
        const total = e && e.lengthComputable ? Number(e.total || 0) : 0;
        const loaded = e ? Number(e.loaded || 0) : 0;
        opRunPaint(run, { stage: u.stage || '正在上传图片…', done: loaded, total });
      };
      xhr.upload.onload = () => {
        if (!mine()) return;
        opRunPaint(run, { stage: u.writingStage || '正在写入…' });
      };
      xhr.onload = () => {
        if (!mine()) return;
        if (xhr.status < 200 || xhr.status >= 300) {
          let msg = 'HTTP ' + xhr.status;
          try {
            const d = JSON.parse(xhr.responseText || '{}');
            msg = d.error || d.message || msg;
          } catch (e) {}
          opRunFinish(run, 'error', { error: msg });
          return;
        }
        let data = null;
        let parsed = true;
        try { data = JSON.parse(xhr.responseText || '{}'); } catch (e) { parsed = false; }
        if (!parsed) {
          opRunFinish(run, 'error', { error: '接口响应异常，未能确认写入结果' });
          return;
        }
        if (!data || data.status !== 'ok') {
          opRunFinish(run, 'error', {
            error: (data && (data.error || data.message)) || '接口未返回成功结果',
          });
          return;
        }
        opRunFinish(run, 'done', { result: data });
      };
      xhr.onerror = () => { if (mine()) opRunFinish(run, 'error', { error: '网络中断' }); };
      xhr.ontimeout = () => { if (mine()) opRunFinish(run, 'error', { error: '上传超时' }); };
      xhr.onabort = () => { if (mine()) opRunFinish(run, 'error', { error: '上传已取消' }); };
      try {
        xhr.send(u.formData);
      } catch (e) {
        opRunFinish(run, 'error', { error: e.message || String(e) });
      }
    }

    async function runWithProgress(options, fn) {
      const o = options || {};
      const key = String(o.key || 'op');
      const prev = _opRuns.get(key);
      if (prev && !prev.settled && prev.state === 'running') {
        // 重复点击/切页回来: 只重绘与接回, 不再发第二次请求
        repaintOp(key);
        return resumeOp(key) || prev.ctl;
      }
      const run = opRunCreate(o);
      opRunBusy(run, true);
      opRunPaint(run, { stage: o.scanText || o.flowText || '正在处理…' });
      if (o.mode === 'upload') {
        opUploadStart(run);
        return run.ctl;
      }
      if (o.mode === 'task') {
        void opTaskStart(run);
        return run.ctl;
      }
      const request = o.request || {};
      try {
        let p;
        if (typeof fn === 'function') p = fn({ report: run.ctl.report, run });
        else if (typeof request.run === 'function') {
          p = request.run({ report: run.ctl.report, run });
        } else {
          p = opFetchJson(request.url, request.timeout || 15000);
        }
        const result = await opWithTimeout(p, request.timeout || o.timeout || 0,
          o.timeoutText || '请求超时');
        if (typeof request.validate === 'function') {
          const bad = request.validate(result);
          if (bad) throw new Error(String(bad));
        }
        opRunFinish(run, 'done', { result });
      } catch (e) {
        opRunFinish(run, 'error', { error: e.message || String(e) });
      }
      return run.ctl;
    }

    function repaintOp(key) {
      const run = _opRuns.get(key);
      if (!run) return false;
      if (!run.settled) {
        opRunEnsure(run);
        if (run.last) opRunPaint(run, run.last);
      }
      const note = opById(run.o.note);
      if (run.settled && note) {
        if (run.state === 'error') {
          note.innerHTML = typeof run.o.errorHtml === 'function'
            ? run.o.errorHtml(run.error)
            : `<span class="err-text">${esc(run.error || '操作失败')}</span>`;
        } else if (typeof run.o.resultHtml === 'function') {
          note.innerHTML = run.o.resultHtml(run.result, run);
        }
      }
      if (typeof run.o.onRepaint === 'function') {
        try { run.o.onRepaint(run); } catch (e) {}
      }
      return true;
    }

    function resumeOp(key, options) {
      let run = _opRuns.get(key);
      if (!run) {
        if (!options) return null;
        run = opRunCreate(options);
      }
      if (run.settled) return run.ctl;
      const a = run.o.task || {};
      if (!run.taskId) run.taskId = a.fixedId || opSessionGet(key);
      if (!run.taskId) return run.ctl;
      if (typeof a.read !== 'function') return run.ctl;
      run.detached = false;
      opRunBusy(run, true);
      opRunPaint(run, run.last || { stage: run.o.scanText || '正在处理…' });
      // 已有查询链时只恢复订阅, 不另起一条; 没有则在后台起唯一一条并立即补一次查询。
      if (!run.looping) void opTaskLoop(run, true);
      return run.ctl;
    }

    function detachOp(key) {
      const run = _opRuns.get(key);
      if (!run) return;
      run.detached = true;
    }

    function getOpState(key) {
      const run = _opRuns.get(key);
      return run ? { settled: run.settled, state: run.state } : null;
    }

    return {
      opRevealProgressIn, opProgressHtml, opProgressPaint, opPollJobStatus, opTrackJob,
      opSessionGet, runWithProgress, repaintOp, resumeOp, detachOp, getOpState,
    };
  }

  window.VixiqProgress = { create };
})();
