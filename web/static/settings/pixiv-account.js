(function () {
  'use strict';

  function create({
    $, api, esc, toast, switchTab, authorsOnAccountChanged, startLogin, doLogout,
  }) {
    // ===== 下载后自动收藏: 设置页开关 + 公开/非公开 =====
    let autoBookmark = false;
    let visibility = 'public';
    let actionsSeq = 0;

    async function loadPixivActions() {
      const st = $('#autobook-state');
      if (!st) return;
      const seq = ++actionsSeq;
      try {
        const r = await api('/api/pixiv-actions');
        if (seq !== actionsSeq) return;
        if (typeof r?.auto_bookmark !== 'boolean') throw new Error('读取失败');
        autoBookmark = r.auto_bookmark;
        const vis = $('#autobook-vis');
        visibility = r.bookmark_private ? 'private' : 'public';
        if (vis) vis.value = visibility;
        paintPixivActions(r.logged_in);
      } catch (e) { if (seq === actionsSeq) st.textContent = '读取失败'; }
    }

    function paintPixivActions(loggedIn) {
      const st = $('#autobook-state'), btn = $('#autobook-toggle');
      if (btn) {
        btn.textContent = autoBookmark ? '♡ 关闭' : '♡ 开启';
        btn.classList.toggle('danger', autoBookmark);
      }
      if (st) {
        st.innerHTML = esc(autoBookmark ? '已开启' : '未开启')
          + (loggedIn === false
            ? '　·　<span class="err-text">未登录 pixiv，登录后才会生效</span>'
            : '');
      }
    }

    async function toggleAutoBookmark() {
      const btn = $('#autobook-toggle');
      if (btn && btn.disabled) return;
      ++actionsSeq;
      if (btn) btn.disabled = true;
      const next = !autoBookmark;
      try {
        const r = await api('/api/pixiv-actions', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ auto_bookmark: next }),
        });
        if (!r?.ok) throw new Error(r?.error || '保存失败');
        autoBookmark = next;
        toast(next ? '♡ 已开启：单个作品下载成功后会自动收藏到 pixiv'
                   : '已关闭自动收藏', 'ok');
        await loadPixivActions();
      } catch (e) { toast('设置失败: ' + (e.message || e), 'err'); }
      finally { if (btn) btn.disabled = false; }
    }

    async function setBookmarkVisibility(v) {
      const vis = $('#autobook-vis');
      if (vis && vis.disabled) return;
      ++actionsSeq;
      if (vis) vis.disabled = true;
      try {
        const r = await api('/api/pixiv-actions', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ bookmark_private: v === 'private' }),
        });
        if (!r?.ok) throw new Error(r?.error || '保存失败');
        ++actionsSeq;
        visibility = v;
        if (vis) vis.value = v;
        toast(v === 'private' ? '已设为「非公开收藏」（只有自己可见）' : '已设为「公开收藏」', 'ok');
      } catch (e) { toast('设置失败: ' + (e.message || e), 'err'); }
      finally { if (vis) { vis.disabled = false; vis.value = visibility; } }
    }

    let authSeq = 0;
    function invalidateAccount() { ++authSeq; ++actionsSeq; }

    async function refreshAuth() {
      const seq = ++authSeq;
      let r;
      try {
        r = await api('/api/auth/status');
        if (seq !== authSeq || typeof r?.cookies_exist !== 'boolean') return;
      } catch (e) { return; }
      const loggedIn = r.cookies_exist;
      const account = loggedIn ? r.account : null;
      const name = account && account.name;
      authorsOnAccountChanged(account && account.user_id);
      const avatarUrl = account && account.avatar ? '/api/auth/avatar' : '';
      const avatarHtml = loggedIn
        ? (avatarUrl ? `<img src="${avatarUrl}" alt="" class="ac-avatar-img">` : '🙂')
        : '👤';

      // 顶栏头像按钮
      const avatar = $('#account-avatar'), label = $('#account-label'), menu = $('#account-menu');
      if (avatar) {
        avatar.innerHTML = avatarHtml;
        avatar.classList.toggle('ok', loggedIn);
        avatar.classList.toggle('off', !loggedIn);
      }
      if (label) label.textContent = loggedIn ? (name || '已登录') : '未登录';
      if (menu) {
        menu.innerHTML = loggedIn
          ? `<div class="menu-item disabled"><span class="account-dot ok"></span>${esc(name || '已登录')}</div>
             <button class="menu-item" data-account-action="login">🔑 切换 / 重新登录</button>
             <button class="menu-item danger" data-account-action="logout">🚪 退出登录</button>
             <button class="menu-item" data-account-action="settings">⚙ 账户设置</button>`
          : `<div class="menu-item disabled"><span class="account-dot off"></span>当前未登录（点击头像即可登录）</div>
             <button class="menu-item accent" data-account-action="login">🔑 登录 Pixiv</button>
             <button class="menu-item" data-account-action="settings">⚙ 账户设置</button>`;
      }

      // 设置页账户卡片
      const acAvatar = $('#ac-avatar'), acName = $('#ac-name'), acStatus = $('#ac-status');
      if (acAvatar) {
        acAvatar.innerHTML = avatarHtml;
        acAvatar.classList.toggle('ok', loggedIn);
        acAvatar.classList.toggle('off', !loggedIn);
      }
      if (acName) acName.textContent = loggedIn ? (name || '已登录') : '未登录';
      if (acStatus) {
        acStatus.textContent = loggedIn
          ? (account && account.user_id ? `Pixiv 账号 #${account.user_id}，登录态自动注入查询/下载` : '登录态已保存，查询/下载时自动注入')
          : '点击下方按钮登录 Pixiv 账号';
      }
      const btnLogin = $('#ac-login'), btnLogout = $('#ac-logout');
      if (btnLogin) btnLogin.style.display = loggedIn ? 'none' : '';
      if (btnLogout) btnLogout.style.display = loggedIn ? '' : 'none';
      return r;
    }

    function toggleAccountMenu(force) {
      const menu = $('#account-menu');
      if (menu) menu.classList.toggle('hidden', force === undefined ? menu.classList.contains('hidden') === false : !force);
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      // 顶栏头像按钮: 点击展开账户菜单; 点击菜单外区域自动收起
      $('#account-btn').addEventListener('click', (e) => {
        e.stopPropagation();
        toggleAccountMenu();
      });
      document.addEventListener('click', (e) => {
        const menu = $('#account-menu');
        if (menu && !menu.classList.contains('hidden') &&
            !menu.contains(e.target) && !$('#account-btn').contains(e.target)) {
          toggleAccountMenu(false);
        }
      });
      // 下载后自动收藏 (设置页): 开关 + 公开/非公开
      $('#autobook-toggle').addEventListener('click', toggleAutoBookmark);
      $('#autobook-vis').addEventListener('change', function () {
        setBookmarkVisibility(this.value);
      });
      $('#account-menu').addEventListener('click', event => {
        const action = event.target.closest?.('[data-account-action]')?.dataset.accountAction;
        if (!action) return;
        toggleAccountMenu(false);
        switchTab('settings');
        if (action === 'login') return startLogin();
        if (action === 'logout') return doLogout();
      });
    }

    return { bind, refreshAuth, invalidateAccount, loadPixivActions };
  }

  window.VixiqPixivAccount = { create };
})();
