(function () {
  'use strict';

  function create({
    $, api, opFetchJson, toast, switchTab, libOnlyThisWork, eventUpdates, stopBlink, flush,
  }) {
    // ============ 退出程序 (设置页) ============
    // 全屏遮罩 + 尝试关闭本标签页。多窗口场景下每个标签页各自收到 app_quit 事件后调用,
    // 保证一次退出全部关闭, 而不是只关点击的那个。
    function showExitMask() {
      if (document.getElementById('quit-mask')) return;  // 已有遮罩不重复叠加
      const mask = document.createElement('div');
      mask.id = 'quit-mask';
      mask.style.cssText = 'position:fixed;inset:0;background:rgba(20,22,28,.92);z-index:99999;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;color:#e8eaed;font-size:18px';
      mask.innerHTML = '<div style="width:44px;height:44px;display:flex;align-items:center;justify-content:center">'
        + '<svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="#e8eaed" stroke-width="2"'
        + ' stroke-linecap="round" stroke-linejoin="round">'
        + '<path d="M12 3v9"/>'
        + '<path d="M6.2 5.8a8 8 0 1 0 11.6 0"/></svg></div>'
        + '<div>程序正在退出</div><div style="font-size:13px;color:#9aa0a6">正在关闭标签页…</div>';
      document.body.appendChild(mask);
      suspend();
      // 尝试关闭当前标签页 (Chromium 允许关闭导航栈 < 2 条的页面, 本 SPA 不产生历史记录):
      // 若浏览器只剩当前这一个标签页, 关闭它即连浏览器窗口一起退出。
      setTimeout(() => { try { window.close(); } catch (e) { /* 被浏览器拦截则保留遮罩, 提示用户手动关闭 */ } }, 600);
    }

    let quitting = false;
    async function quitApp() {
      if (quitting || document.getElementById("quit-mask")) return;
      if (!confirm('确认退出程序？\n\n• 后台服务将完全停止，所有占用端口立即释放\n• 浏览器驱动等后台进程一并关闭\n• 退出后本页面无法继续操作，下次使用需重新启动程序')) return;
      try {
        quitting = true;
        const result = await api('/api/app/quit', { method: 'POST' });
        if (result?.status === 'quitting' || result?.status === 'already_quitting') {
          showExitMask();
        } else if (!document.getElementById('quit-mask')) {
          toast(result?.error || '退出请求未确认，请重试', 'err');
        }
      } catch (e) {
        // SSE 可能先于 HTTP 响应到达。未收到退出广播时保留页面，允许重试。
        if (!document.getElementById('quit-mask')) toast('未收到退出确认，请检查连接后重试', 'err');
      } finally {
        quitting = false;
      }
    }

    // 托盘/桌面小控件打开界面时会带 hash 落地 → 直接落到对应页
    // (不认这个 hash 的话, 用户从托盘进来还得自己再点一下)
    // #library?only=<作品ID> 是桌面小控件「在库中查看」的落地: 进来就是「仅查看这个作品」。
    // 除了首次加载还要认 hashchange —— 浏览器里已经开着这个页面时, 只改 fragment 的跳转不会
    // 重新加载页面, 只触发 hashchange; 只听加载事件的话, 点了小控件的按钮看着像没反应。
    function applyDeepLink() {
      const h = location.hash || '';
      const m = h.match(/^#library\?only=(\d+)$/);
      if (m) { switchTab('library'); libOnlyThisWork(m[1]); return; }
      if (h === '#settings') switchTab('settings');
      else if (h === '#library') switchTab('library');
    }

    // 心跳: 页面开着就上报存活; 后端只在「页面确实全关」时才自动退出服务。
    // 注意: 浏览器会节流隐藏标签的定时器(约 1 次/分钟), 省电模式/内存压力下还会
    // 冻结标签(定时器完全停) —— 所以除定时 ping 外, 在「回到本页/窗口聚焦/页面恢复」
    // 时立刻补一次, 用户切回来即刷新存活信号, 避免服务被误判成「页面已关闭」而退出
    // (那会导致切回来处处 failed to fetch)。
    let timer = null;
    let pingEpoch = 0;
    let pinging = false;
    async function ping() {
      if (timer === null || pinging) return;
      pinging = true;
      const epoch = pingEpoch;
      try { await opFetchJson('/api/heartbeat', 8000); }
      catch (_) { /* 离线时等下一次心跳 */ }
      finally { if (epoch === pingEpoch) pinging = false; }
    }

    function resume() {
      if (document.getElementById('quit-mask')) return;
      if (timer === null) {
        timer = setInterval(ping, 10000);
        eventUpdates.start();
      }
      ping();
    }

    function suspend() {
      if (timer === null) return;
      clearInterval(timer);
      timer = null;
      ++pingEpoch;
      pinging = false;
      eventUpdates.stop();
      stopBlink();
      flush();
      try { navigator.sendBeacon('/api/bye'); } catch (_) { /* 关闭时尽力通知 */ }
    }


    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      $('#top-quit-btn').addEventListener('click', quitApp);
      window.addEventListener('hashchange', applyDeepLink);
      document.addEventListener('visibilitychange', () => { if (!document.hidden) resume(); });
      window.addEventListener('focus', ping);
      window.addEventListener('pageshow', resume);
      window.addEventListener('pagehide', suspend);
    }

    function start() {
      resume();
      applyDeepLink();
    }

    return { bind, start, quitApp, showExitMask };
  }

  window.VixiqAppLifecycle = { create };
})();
