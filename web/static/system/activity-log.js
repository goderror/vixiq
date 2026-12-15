(function () {
  'use strict';

  function create({
    $, api, esc, openLibModal, opModalSeq, opModalSame,
  }) {
    // ===== 📜 运行日志查看 (2026-09-27 从「活动现场」改名) =====
    // 后端把「接口流水 + 用户点击」都写进了 logs/activity/; 这里给一个只读的查看入口。
    let statsSeq = 0;
    async function loadActivityStats() {
      const seq = ++statsSeq;
      const el = $('#activity-stats');
      if (!el) return;
      try {
        const r = await api('/api/activity/tail?n=1');
        if (seq !== statsSeq) return;
        if (!Array.isArray(r?.lines)) throw new Error(r?.error || '无效响应');
        const lines = r.lines || [];
        el.innerHTML = lines.length
          ? `最新一条：<code>${esc(String(lines[lines.length - 1]).slice(0, 140))}</code>`
            + `<br>当天(${esc(r.day)})共 ${(r.files || []).length} 个文件`
          : '今天还没有记录。';
      } catch (e) { if (seq === statsSeq) el.textContent = '读取失败：' + e.message; }
    }

    async function openActivityLog(n) {
      const cnt = Number(n) || 400;
      openLibModal(`📜 运行日志（最近 ${cnt} 行）`, '<div class="hint">加载中…</div>', { lg: true });
      const seq = opModalSeq();
      try {
        const r = await api('/api/activity/tail?n=' + cnt);
        if (!opModalSame(seq)) return;
        if (!Array.isArray(r?.lines)) throw new Error(r?.error || '无效响应');
        const lines = r.lines || [];
        $('#lib-modal-body').innerHTML =
          `<div class="hint" style="margin-bottom:8px">${esc(r.day)} · ${lines.length} 行`
          + ` · 文件 ${esc((r.files || []).join(', '))}`
          + `<button class="btn ghost" style="float:right" data-log-refresh="${cnt}">🔄 刷新</button></div>`
          + `<pre class="activity-log">${esc(lines.join('\n'))}</pre>`;
      } catch (e) {
        if (!opModalSame(seq)) return;
        $('#lib-modal-body').innerHTML = '<div class="hint">读取失败：' + esc(e.message) + '</div>';
      }
    }

    // ============ 📡 实时活动上报  ============
    // 把用户的每一次点击 / 控件变化 / 切页送到后端, 与后端 HTTP 流水合成一份**可回放的现场**:
    //   用户点了哪个按钮(CLICK) → 触发了哪个接口(HTTP) → 结果与耗时 —— 出事时照着 log 就能定位。
    // 三条纪律:
    //   ① 捕获阶段监听: 即使某处 JS stopPropagation 拦掉了冒泡, 也能记到;
    //   ② 批量攒着发(满 30 条或 0.8s 一次), **绝不逐条发请求** —— 不卡顿;
    //   ③ 上报自身失败一律静默: 日志功能绝不影响正常使用。
    const _actQ = [];
    let _actTimer = null;
    let _actSeq = 0;

    // 在读取控件值或加入上报队列之前过滤。即使切换为明文显示，也保留按 ID 的保护。
    function _actSensitiveControl(el) {
      return el?.type === 'password' || el?.id === 'tunnel-pin' || el?.id === 'ai-key';
    }

    function _actEl(el) {
      if (!el || !el.tagName) return '?';
      let s = el.tagName.toLowerCase();
      if (el.id) s += '#' + el.id;
      const cls = (el.className && typeof el.className === 'string')
        ? el.className.split(/\s+/).filter(Boolean).slice(0, 3).join('.') : '';
      return cls ? s + '.' + cls : s;
    }

    function _actText(el, n = 40) {
      try {
        const t = (el.innerText || el.value || el.getAttribute('title') || '')
          .replace(/\s+/g, ' ').trim();
        return t.slice(0, n);
      } catch (e) { return ''; }
    }

    function _actCtx(el) {
      // 离它最近的 tabpage, 便于回放时知道"用户当时在哪个页面动的手"
      try {
        const page = el && el.closest ? el.closest('.tabpage') : null;
        const tab = (page && page.id) ? page.id.replace(/^tab-/, '') : '';
        const head = el && el.closest ? el.closest('h2, h3') : null;
        return { tab, near: head ? _actText(head, 20) : '' };
      } catch (e) { return {}; }
    }

    function actPush(kind, msg, fields) {
      try {
        _actQ.push({ k: kind, m: msg, f: Object.assign({ seq: ++_actSeq }, fields || {}) });
        if (_actQ.length >= 30) actFlush();
        else if (!_actTimer) _actTimer = setTimeout(actFlush, 800);
      } catch (e) { /* 静默 */ }
    }

    function actFlush() {
      if (_actTimer) { clearTimeout(_actTimer); _actTimer = null; }
      if (!_actQ.length) return;
      const batch = _actQ.splice(0, 60);
      try {
        api('/api/activity', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ events: batch }), keepalive: true,
        }).catch(() => {});
      } catch (e) { /* 静默 */ }
    }

    // 文本输入: 停手 1.2s 才记一条"最终输入了什么" (逐键记会把日志刷成洪水)
    let _actInputTimer = null;
    const _actInputPending = Object.create(null);

    function flushInputs() {
      clearTimeout(_actInputTimer);
      _actInputTimer = null;
      Object.keys(_actInputPending).forEach((k) => {
        const it = _actInputPending[k];
        delete _actInputPending[k];
        if (_actSensitiveControl(it.el)) return;
        actPush('INPUT', _actEl(it.el), Object.assign({ value: it.v }, it.ctx));
      });
    }

    function flush() {
      flushInputs();
      actFlush();
    }


    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      document.addEventListener('click', (ev) => {
        const t = ev.target;
        const el = (t && t.closest)
          ? (t.closest('button, a, .tag, input, label, .tab, [role="button"]') || t) : t;
        if (_actSensitiveControl(el)) return;
        actPush('CLICK', _actEl(el), Object.assign({ text: _actText(el) }, _actCtx(el)));
      }, true);

      document.addEventListener('change', (ev) => {
        const el = ev.target;
        if (!el || !el.tagName || _actSensitiveControl(el)) return;
        let v = el.value;
        if (el.type === 'checkbox' || el.type === 'radio') v = el.checked ? 'checked' : 'unchecked';
        else if (el.tagName === 'SELECT') {
          v = (el.selectedOptions && el.selectedOptions[0]) ? el.selectedOptions[0].text : el.value;
        }
        actPush('CHANGE', _actEl(el),
          Object.assign({ value: String(v == null ? '' : v).slice(0, 60) }, _actCtx(el)));
      }, true);

      document.addEventListener('input', (ev) => {
        const el = ev.target;
        if (!el || !el.tagName || _actSensitiveControl(el)) return;
        if (el.type === 'range' || el.type === 'number') {
          actPush('INPUT', _actEl(el), Object.assign({ value: String(el.value).slice(0, 30) }, _actCtx(el)));
          return;
        }
        if (!/^(text|search|textarea|)$/.test(el.type || '')) return;
        _actInputPending[el.id || el.name || 'input'] = {
          el, v: String(el.value || '').slice(0, 60), ctx: _actCtx(el),
        };
        if (_actInputTimer) clearTimeout(_actInputTimer);
        _actInputTimer = setTimeout(flushInputs, 1200);
      }, true);

      document.addEventListener('submit', (ev) => {
        actPush('SUBMIT', _actEl(ev.target), _actCtx(ev.target));
      }, true);

      // 快捷键 (只记带修饰键的组合, 普通按键不记 —— 否则打字段落会淹掉日志)
      document.addEventListener('keydown', (ev) => {
        if (_actSensitiveControl(ev.target)) return;
        if (ev.ctrlKey || ev.altKey || ev.metaKey) {
          actPush('KEY', `Ctrl/Alt+${ev.key}`, { target: _actEl(ev.target) });
        }
      }, true);
      window.addEventListener('beforeunload', flush);
      $('#activity-recent').addEventListener('click', () => openActivityLog());
      $('#activity-long').addEventListener('click', () => openActivityLog(2000));
      $('#lib-modal-body').addEventListener('click', event => {
        const count = event.target.closest?.('[data-log-refresh]')?.dataset.logRefresh;
        if (count === '400' || count === '2000') return openActivityLog(count);
      });
    }

    return { bind, actPush, flush, loadActivityStats };
  }

  window.VixiqActivityLog = { create };
})();
