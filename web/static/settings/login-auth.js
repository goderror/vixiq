(function () {
  'use strict';

  function create({
    $, api, opFetchJson, toast, refreshAuth, loadPixivActions, invalidateAccount, updateOnboarding,
  }) {
    // 设置页和首次引导共用一次登录尝试。服务端的成功状态只读取一次。
    let attempt = 0;
    let active = false;
    let changing = false;
    let loginPollTimer = null;

    async function post(action, accepted = ['ok']) {
      const r = await api('/api/auth/' + action, { method: 'POST' });
      if (!accepted.includes(r?.status)) throw new Error(r?.error || r?.message || '请求未成功');
      return r;
    }

    function showWaiting(waiting) {
      for (const id of ['#ac-login', '#ob-login']) {
        const btn = $(id);
        if (!btn) continue;
        btn.disabled = waiting;
        btn.textContent = waiting ? '⏳ 等待登录…' : '🔑 登录 Pixiv';
      }
      const hint = $('#ob-login-hint');
      if (hint) hint.classList.toggle('hidden', !waiting);
      for (const id of ['#ac-cancel-login', '#ac-login-hint']) {
        const el = $(id);
        if (el) el.style.display = waiting ? '' : 'none';
      }
    }

    function finishLoginUI() {
      clearTimeout(loginPollTimer);
      active = false;
      showWaiting(false);
    }

    async function startLogin() {
      if (changing) return;
      if (active) { showWaiting(true); return; }
      const token = ++attempt;
      active = true;
      showWaiting(true);
      try {
        await post('login', ['opening', 'already_open']);
      } catch (e) {
        if (token !== attempt) return;
        finishLoginUI();
        toast('打开登录浏览器失败: ' + e.message, 'err');
        return;
      }
      if (token !== attempt) return;
      toast('等待登录，成功后会自动保存', 'ok');
      let failures = 0;
      async function poll() {
        if (token !== attempt) return;
        let st;
        try {
          st = await opFetchJson('/api/auth/login-status', 15000);
          if (token !== attempt) return;
          if (!['waiting', 'idle', 'success'].includes(st?.state)) throw new Error('无效状态');
          failures = 0;
        } catch (e) {
          if (token !== attempt) return;
          if (++failures >= 3) {
            finishLoginUI();
            toast('无法确认登录进度，请重新点击登录核对', 'warn');
            refreshAuth();
            return;
          }
        }
        if (st?.state === 'success') {
          finishLoginUI();
          toast('登录成功，欢迎 ' + (st.account?.name || '') + ' 🎉', 'ok');
          await refreshAccount(token);
          return;
        }
        if (st?.state === 'idle') {
          finishLoginUI();
          if (st.msg) toast(st.msg, 'err');
          await refreshAccount(token);
          return;
        }
        loginPollTimer = setTimeout(poll, 2000);
      }
      loginPollTimer = setTimeout(poll, 2000);
    }

    async function refreshAccount(token) {
      const state = await refreshAuth();
      if (token !== attempt) return;
      if (state) updateOnboarding(state);
      loadPixivActions();
      return state;
    }

    async function endSession(logout) {
      if (changing) return;
      changing = true;
      const token = ++attempt;
      invalidateAccount();
      clearTimeout(loginPollTimer);
      try {
        const r = await post(logout ? 'logout' : 'cancel-login');
        const state = await refreshAccount(token);
        if (logout && (state?.cookies_exist || (!state && !r.cookies_removed))) {
          toast('未能确认退出，请重新核对登录状态', 'warn');
        } else {
          toast(logout ? '已退出登录' : '已取消登录', 'ok');
        }
      } catch (e) {
        toast((logout ? '退出失败: ' : '取消登录失败: ') + e.message, 'err');
        refreshAuth();
      } finally {
        changing = false;
        finishLoginUI();
      }
    }

    function cancelLogin() { return endSession(false); }

    async function doLogout() {
      if (!confirm('确定退出登录？将删除本地保存的 Cookies。\n（切换账号：退出后点【登录 Pixiv】，在弹出的浏览器里登录另一个号即可）')) return;
      return endSession(true);
    }

    async function showBrowser() {
      try {
        await post('show-browser', ['opening']);
        toast('浏览器窗口即将弹出（登录态自动注入）', 'ok');
      } catch (e) { toast('失败: ' + e.message, 'err'); }
    }
    async function hideBrowser() {
      try {
        await post('hide-browser');
        toast('浏览器已隐藏，恢复后台无头运行', 'ok');
      } catch (e) { toast('失败: ' + e.message, 'err'); }
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      // 设置页账户卡片按钮
      $('#ac-login').addEventListener('click', startLogin);
      $('#ac-logout').addEventListener('click', doLogout);
      $('#ac-cancel-login').addEventListener('click', cancelLogin);
      $('#ac-show-browser').addEventListener('click', showBrowser);
      $('#ac-hide-browser').addEventListener('click', hideBrowser);
      $('#ob-body').addEventListener('click', event => {
        if (event.target.closest?.('#ob-login')) return startLogin();
      });
    }

    return { bind, startLogin, doLogout };
  }

  window.VixiqLoginAuth = { create };
})();
