(function () {
  'use strict';

  function create({
    $, api, opFetchJson, toast,
  }) {
    // ===== 手机访问（Cloudflare 快速隧道）=====
    // 地址是临时的：开启后后端异步等 cloudflared 输出 URL，这里轮询几次把它显示出来。
    let tunnelState = {};
    let tunnelSeq = 0;
    let tunnelPollTimer = null;

    async function loadTunnel() {
      const seq = ++tunnelSeq;
      try {
        const state = await api('/api/tunnel');
        if (seq !== tunnelSeq || !state || state.ok === false) return;
        tunnelState = state;
      } catch (e) { return; }
      paintTunnel();
      if (tunnelState.running && !tunnelState.url && !tunnelState.error) _tunnelPoll();
    }

    function _tunnelErrText(e) {
      const s = String(e || '');
      // Cloudflare 对同一 IP 的 quick tunnel 有频率限制: 原样英文对普通用户没意义, 说清「等一会再点」
      if (/failed to request quick Tunnel|forcibly closed/i.test(s))
        return 'Cloudflare 暂时拒绝了新隧道（短时间内开太多次或网络抖动），等几分钟再点一次';
      return s;
    }

    function paintTunnel() {
      const st = tunnelState || {};
      const btn = $('#tunnel-toggle'), copy = $('#tunnel-copy');
      const state = $('#tunnel-state'), url = $('#tunnel-url'), pin = $('#tunnel-pin');
      const running = !!st.running;
      if (btn) {
        btn.textContent = running ? '⏹ 关闭手机访问' : '📱 开启手机访问';
        btn.classList.toggle('accent', running);
        btn.classList.toggle('ghost', !running);
      }
      if (copy) copy.disabled = !st.url;
      if (state) {
        if (st.connected === false) state.textContent = '当前版本未接入手机访问组件';
        else if (running && st.url) state.textContent = '已开启';
        else if (running) state.textContent = '正在获取公网地址…';
        else if (st.error) state.textContent = '未开启：' + _tunnelErrText(st.error);
        else state.textContent = '已关闭（不影响本机使用）';
      }
      if (url) url.textContent = st.url || '';
      if (pin && st.pin_set) pin.placeholder = '访问密码已设置（输入新密码可更换）';
    }

    function _tunnelPoll(times = 12) {
      clearTimeout(tunnelPollTimer);
      const seq = ++tunnelSeq;
      async function tick() {
        if (seq !== tunnelSeq || !tunnelState.running) return;
        try {
          const state = await opFetchJson('/api/tunnel', 10000);
          if (seq !== tunnelSeq) return;
          if (state && state.ok !== false) {
            tunnelState = state;
            paintTunnel();
            if (state.url || (!state.starting && state.error)) return;
          }
        } catch (e) { /* 下轮重试 */ }
        if (seq === tunnelSeq && --times > 0) tunnelPollTimer = setTimeout(tick, 1500);
        else if (seq === tunnelSeq && tunnelState.running && !tunnelState.url) {
          const state = $('#tunnel-state');
          if (state) state.textContent = '暂未获取到访问地址，请重新打开设置核对';
        }
      }
      tunnelPollTimer = setTimeout(tick, 1500);
    }

    async function toggleTunnel() {
      const btn = $('#tunnel-toggle');
      if (btn && btn.disabled) return;
      if (btn) btn.disabled = true;
      const next = !tunnelState.running;
      try {
        const r = await api('/api/tunnel', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ on: next }),
        });
        if (!r?.ok) throw new Error(r?.error || '开关失败');
        ++tunnelSeq;
        tunnelState = { ...tunnelState, ...r };
        paintTunnel();
        if (next) { toast('手机访问已开启，正在获取公网地址…', 'ok'); _tunnelPoll(); }
        else toast('手机访问已关闭（本机访问不受影响）', 'ok');
      } catch (e) { toast('手机访问: ' + (e.message || e), 'err'); }
      finally { if (btn) btn.disabled = false; }
    }

    async function saveTunnelPin() {
      const inp = $('#tunnel-pin');
      const pin = (inp && inp.value || '').trim();
      if (!/^\d{4,12}$/.test(pin)) { toast('访问密码需要 4-12 位数字', 'err'); return; }
      const saveBtn = $('#tunnel-pin-save');
      if (saveBtn && saveBtn.disabled) return;
      if (saveBtn) saveBtn.disabled = true;
      try {
        const r = await api('/api/tunnel', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pin }),
        });
        if (!r?.ok) throw new Error(r?.error || '保存失败');
        if (inp && inp.value.trim() === pin) inp.value = '';
        tunnelState.pin_set = true;
        paintTunnel();
        toast('访问密码已保存，手机打开地址后输入这串数字', 'ok');
      } catch (e) { toast('保存密码失败: ' + (e.message || e), 'err'); }
      finally { if (saveBtn) saveBtn.disabled = false; }
    }

    async function copyTunnelUrl() {
      const url = (tunnelState && tunnelState.url) || '';
      if (!url) { toast('还没有公网地址：先开启手机访问', 'err'); return; }
      try {
        await navigator.clipboard.writeText(url);
        toast('已复制地址，粘贴到手机浏览器打开', 'ok');
      } catch (e) {
        const inp = document.createElement('input');
        inp.value = url; document.body.appendChild(inp); inp.select();
        try { document.execCommand('copy'); toast('已复制地址', 'ok'); }
        catch (err) { toast('复制失败，请手动选择: ' + url, 'err'); }
        finally { inp.remove(); }
      }
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      $('#tunnel-pin-save').addEventListener('click', saveTunnelPin);
      $('#tunnel-toggle').addEventListener('click', toggleTunnel);
      $('#tunnel-copy').addEventListener('click', copyTunnelUrl);
    }

    return { bind, loadTunnel };
  }

  window.VixiqRemoteAccess = { create };
})();
