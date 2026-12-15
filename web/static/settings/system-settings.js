(function () {
  'use strict';

  function create({
    $, $$, api, toast, getSafemode, setSafemode, refreshAllThumbViews,
  }) {
    // 安全模式状态: 从 /api/safemode 加载, 设置页可切换 (写回 user.json 持久化)
    // 状态未确认/读取失败时按开启保护; 只有接口明确返回 enabled=false 才允许放行真实图。
    let _safemodeSeq = 0;
    async function loadSafemode() {
      const seq = ++_safemodeSeq;
      const prev = getSafemode();
      let next = true;
      try {
        const r = await api('/api/safemode');
        next = r?.enabled !== false;
      } catch (e) {
        next = true;                    // 读取失败: 继续按开启保护, 不能默认关闭
      }
      if (seq !== _safemodeSeq) return getSafemode();   // 过期回包不得覆盖新状态
      setSafemode(next);
      const safemode = next;
      const st = $('#safemode-state');
      const btn = $('#safemode-toggle');
      if (st) st.textContent = safemode ? '🛡 已开启（R18 已打码）' : '未开启';
      if (btn) { btn.textContent = safemode ? '🛡 关闭' : '🛡 开启'; btn.classList.toggle('danger', safemode); }
      // 打码态一变, **所有**画缩略图的视图都得按新状态重画。放在这里(而不是各自调用方)
      // 是为了覆盖全部路径: 手动切换 / SSE 从别处改了设置 / 未来别的新入口。
      // 首次读取若明确关闭, 也要把启动时按保护画出的占位换成真实图。
      // 已打开的大图预览立即按新状态重画, 再统一刷新列表缩略图。
      try {
        window.dispatchEvent(new CustomEvent('vixiq:safemode',
          { detail: { enabled: safemode } }));
      } catch (e) { /* 旧浏览器不支持 CustomEvent 时忽略 */ }
      if (prev !== safemode) await refreshAllThumbViews();
      return safemode;
    }
    async function toggleSafemode() {
      const btn = $('#safemode-toggle');
      // 防重入: 一次切换要"改配置 → 重读状态 → 重画所有缩略图", 期间连点会来回反复切
      // (浏览器实测: 连点三次才看到按钮变化)。禁用按钮, 完成后恢复。
      if (btn && btn.disabled) return;
      if (btn) btn.disabled = true;
      const next = !getSafemode();
      try {
        const result = await api('/api/safemode', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: next }) });
        if (!result?.ok) throw new Error(result?.error || '保存失败');
        // 不在这里预先改 safemode: 交给 loadSafemode 检测"变了"并统一重画所有缩略图视图
        if (await loadSafemode() !== next) {
          toast('未确认安全模式已切换，已按当前状态显示', 'warn');
          return;
        }
        toast(next ? '🛡 安全模式已开启（R18 内容打码）' : '安全模式已关闭', 'ok');
      } catch (e) { toast('设置失败: ' + e.message, 'err'); }
      finally { if (btn) btn.disabled = false; }
    }

    // ===== 启动与托盘  托盘常驻 / 自动开浏览器 / 壁纸小控件等开关 =====
    // 键集与后端 utils/config.py 的 LAUNCHER_DEFAULTS 一一对应, 界面文案写在这里,
    // 免得新增一个开关要同时改 HTML 的按钮和 JS 的状态表。
    const LAUNCHER_KEYS = {
      tray_enabled:           { on: '🖥 托盘常驻',           off: '🖥 托盘常驻' },
      auto_open_browser:      { on: '🌐 启动自动开浏览器',   off: '🌐 启动自动开浏览器' },
      wall_widget:            { on: '🖼️ 桌面壁纸小控件',     off: '🖼️ 桌面壁纸小控件' },
      notify_on_wall_change:  { on: '🔔 壁纸切换提示',       off: '🔔 壁纸切换提示' },
      exit_on_browser_close:  { on: '🚪 关页面即退出',       off: '🚪 关页面即退出' },
    };
    let launcherState = {};
    // 当前读取事务: 保存不再作废整份 GET, 而是把 patch 记入该事务的 saved,
    // GET 回来时把读取期间已保存的字段合并进去, 其它字段用 GET 的值。
    let launcherRead = null;
    let launcherReady = false;
    const launcherSaveSeq = {};    // 每键成功写入的发起序号, 防止同键并发保存回滚
    let launcherSaveTick = 0;

    async function saveLauncher(patch) {
      const seq = ++launcherSaveTick;
      const r = await api('/api/launcher', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (!r?.ok) throw new Error(r?.error || '保存启动设置失败');
      const read = launcherRead;
      Object.keys(patch).forEach(k => {
        if ((launcherSaveSeq[k] || 0) > seq) return;   // 同键已有更晚发起的保存落地
        launcherSaveSeq[k] = seq;
        launcherState[k] = patch[k];
        if (read) read.saved.set(k, patch[k]);
      });
      paintLauncher();
      return r;
    }

    function loadLauncher() {
      const box = $('#launcher-switches');
      if (!box) return Promise.resolve();
      const read = { saved: new Map(), promise: null };
      launcherRead = read;
      read.promise = readLauncher(read);
      return read.promise;
    }

    async function readLauncher(read) {
      try {
        const r = await api('/api/launcher');
        if (read !== launcherRead) return;          // 读取被新请求替代: 不回写、不报错
        if (!r || r.error) throw new Error(r?.error || '读取失败');
        const next = Object.assign({}, r);
        read.saved.forEach((v, k) => { next[k] = v; });   // 读取期间已保存的字段以保存为准
        launcherState = next;
        launcherReady = true;
        paintLauncher();
        return Object.assign({}, next);
      } catch (e) {
        if (read === launcherRead) {
          launcherReady = false;
          toast('读取启动设置失败', 'err');
        }
      } finally { if (read === launcherRead) launcherRead = null; }
    }

    function paintLauncher() {
      const box = $('#launcher-switches');
      if (!box) return;
      box.querySelectorAll('button[data-k]').forEach(btn => {
        const k = btn.dataset.k, meta = LAUNCHER_KEYS[k] || {};
        const on = !!launcherState[k];
        btn.textContent = on ? (meta.on || k) : (meta.off || k);
        btn.classList.toggle('accent', on);      // 亮起 = 已开启
        btn.classList.toggle('ghost', !on);
      });
      const st = $('#launcher-state');
      if (st) {
        const onNames = Object.keys(LAUNCHER_KEYS).filter(k => launcherState[k])
          .map(k => (LAUNCHER_KEYS[k].on || k).replace(/^\S+\s*/, ''));
        st.textContent = onNames.length ? ('已开启：' + onNames.join('、')) : '全部关闭';
      }
    }

    async function toggleLauncher(key) {
      if (!(key in LAUNCHER_KEYS)) return;
      const btn = $(`#launcher-switches button[data-k="${key}"]`);
      if (btn && btn.disabled) return;
      if (btn) btn.disabled = true;
      try {
        // 首次点击等当前读取，失败后保留按钮供下次重试，不用空值做开关取反。
        if (launcherRead) {
          if (!await launcherRead.promise) return;
        } else if (!launcherReady || !(key in launcherState)) {
          if (!await loadLauncher()) return;
        }
        if (launcherRead) return;
        if (!(key in launcherState)) throw new Error('启动设置尚未读到，请重试');
        const next = !launcherState[key];
        const r = await saveLauncher({ [key]: next });
        // 2026-10-20: 除「启动自动开浏览器」外都在存盘后立刻生效 (后端 main._apply_launcher
        // 回报 applied)。只有这一项是启动动作, 如实说清它下次启动才起作用。
        const name = (LAUNCHER_KEYS[key].on || key) + (next ? ' 已开启' : ' 已关闭');
        const eff = (r && r.applied) ? r.applied[key] : '';
        if (eff === 'failed') toast(name + '，但没能立刻生效，重启 Vixiq 后生效', 'err');
        else if (key === 'auto_open_browser') toast(name + '（下次启动生效）', 'ok');
        else if (!['started', 'stopped', 'applied', 'unchanged'].includes(eff))
          toast(name + '（设置已保存，暂未确认即时生效）', 'warn');
        else if (key === 'tray_enabled' && !next)
          // 托盘一关, 右下角就没有退出入口了 —— 顺嘴指一下还剩哪两个 (不是解释"为什么", 是告诉他去哪儿点)
          toast(name + '（已立即生效）；之后从页面「退出程序」或 Ctrl+C 退出', 'ok');
        else toast(name + '（已立即生效）', 'ok');
      } catch (e) { toast('设置失败: ' + (e.message || e), 'err'); }
      finally { if (btn) btn.disabled = false; }
    }

    // ---- 设置页分组折叠: 记住每组的开合状态; 窄屏首次进入默认折叠 ----
    const SETTINGS_COLLAPSE_KEY = 'vixiq.settings.collapsed';
    function initSettingsCollapse() {
      const groups = $$('#tab-settings .set-group');
      if (!groups.length) return;
      let collapsed = {};
      try { collapsed = JSON.parse(localStorage.getItem(SETTINGS_COLLAPSE_KEY) || '{}') || {}; }
      catch (e) { collapsed = {}; }
      const narrow = window.matchMedia('(max-width: 760px)');
      groups.forEach((g, i) => {
        const h = g.querySelector(':scope > h4');
        if (!h) return;
        const key = (h.textContent || '').trim() || `group-${i}`;
        if (!(key in collapsed) && narrow.matches) collapsed[key] = true;
        h.classList.add('set-group-toggle');
        h.setAttribute('role', 'button');
        h.setAttribute('tabindex', '0');
        const paint = () => {
          const on = !!collapsed[key];
          g.classList.toggle('is-collapsed', on);
          h.setAttribute('aria-expanded', on ? 'false' : 'true');
        };
        const toggle = () => {
          collapsed[key] = !collapsed[key];
          try { localStorage.setItem(SETTINGS_COLLAPSE_KEY, JSON.stringify(collapsed)); } catch (e) {}
          paint();
        };
        h.addEventListener('click', toggle);
        h.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
        });
        paint();
      });
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      initSettingsCollapse();
      // 安全模式 (设置页): R18 打码开关
      $('#safemode-toggle').addEventListener('click', toggleSafemode);
      // 启动与托盘 (设置页): 事件委托, 几个开关共用一个处理器
      const _lz = $('#launcher-switches');
      if (_lz) _lz.addEventListener('click', e => {
        const b = e.target.closest('button[data-k]');
        if (b) toggleLauncher(b.dataset.k);
      });
    }

    return { bind, loadSafemode, loadLauncher, saveLauncher };
  }

  window.VixiqSystemSettings = { create };
})();
