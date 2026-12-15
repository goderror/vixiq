(function () {
  'use strict';

  function create({
    $, loadLibrary, loadAuthors, loadLibFacets, loadStats, refreshCart, loadCheckReport,
    loadReverseStatus, isTabActive, decorateCartButtons, loadSafemode, loadIngestFormat,
    refreshAuth, loadThumbsStats, refreshBackups, loadOperations, opFetchJson, handleEvent,
    loadTrashBadge, loadTrash, loadStatsPage, toast, createEvents, jobsManager, runRefreshJob,
  }) {
    // ===== 🔔 事件驱动刷新调度器 (覆盖整个数据库的一套机制) =====
    //   后端每次**成功的写请求**都会登记"哪些数据域变了"并经 SSE 推来 {"type":"dirty"};
    //   前端据此**只刷新对应视图** —— 图库改了刷图库/筛选项/统计, 作者改了刷作者页,
    //   下载/体检跑完各自刷相关页; 页面上任何入口都不用自己记得"改完要通知谁"。
    //   术语对照: 写侧登记 = event/state change 上报; 版本号 = revision; 这里 = 按域增量重算
    //   (scoped incremental refresh); SSE 断线时用 /api/dirty?since= 轮询补偿 = 反熵 (anti-entropy)。
    //   每个域一条「该域数据如何重新拉取」的规则 —— 后端说哪块脏了, 前端就只跑哪条。
    //   非图库数据的域(设置/登录/缩略图/备份/操作记录)额外加了"当前视图开着才拉"的守卫:
    //   没人看着的页面不该因为后台改动去白跑请求。
    const SCOPE_REFRESH = {
      artworks: () => loadLibrary({ resetPage: false }),
      pages: () => loadLibrary({ resetPage: false }),   // 与作品列表同一视图(下面去重)
      authors: () => loadAuthors({ resetPage: false }),
      facets: () => loadLibFacets(),
      stats: () => loadStats(),
      queue: () => refreshCart(),
      check: () => loadCheckReport(),
      reverse: () => loadReverseStatus(),
      sources: () => loadLibFacets(),
      // 查询页: 不重跑 pixiv 查询, 只把每张卡上的「本地状态回显」重算一遍
      // (已入库 / 已在下载列表 / 支持补缺失页 / 加入下载) —— 这几项取决于库数据, 会因下载/删除而变
      search: () => {
        if (!isTabActive('search')) return;
        const box = $('#tab-search');
        if (!box) return;
        box.querySelectorAll('button[data-cart-aid],button[data-cart-author]')
          .forEach(b => { delete b.dataset.dec; });
        return decorateCartButtons(box);
      },
      settings: () => { loadSafemode(); loadIngestFormat(); },   // R18 开关 + 入库格式
      auth: () => refreshAuth(),                       // 登录/退出 → 头像与登录态
      thumbs: () => { if (isTabActive('settings')) loadThumbsStats(); },
      backups: refreshBackups,
      ops: () => { if (isTabActive('settings')) loadOperations(); },
    }
    const SCOPE_LABEL = { artworks: '图库', pages: '图片', authors: '作者', facets: '筛选项',
      stats: '统计', queue: '下载任务', check: '体检报告', reverse: '反搜', sources: '来源分类',
      search: '查询结果', settings: '设置', auth: '登录态', thumbs: '缩略图缓存',
      backups: '备份', ops: '操作记录' };
    const eventUpdates = createEvents({
      api: url => opFetchJson(url, 15000),
      handleEvent, refreshByScope: SCOPE_REFRESH, paintSmartRefresh,
      afterFlush(uniq) {
        // 「上一步改过什么」这条线索已被事件兑现 → 撤销, 别一直挂在按钮提示上
        const a = activeAction();
        if (a && (ACTION_SCOPES[a.scope] || []).some(s => uniq.includes(s))) clearLastAction();
      },
    });
    const { onDirty, flushDirty } = eventUpdates;

    // ===== 🎯 万能刷新: 行脚医生 (轻量 / 定向, 2026-09-17 定位) =====
    // 用户的比喻: 自检 = 医院全院普查 (多条、每条都是全量); 刷新 = 行脚医生 ——
    // 同样能筛查所有病症, 但**只诊治刚刚出问题的人**。所以:
    //   ① 每次关键改动记下 lastAction (作用域 + 目标 ID);
    //   ② 右下角 🔄 按钮据此只重算那一小块 (/api/library/refresh-scope), 毫秒级;
    //   ③ 兜底也最差只是把当前视图重拉一遍 —— 不跑全库磁盘普查 (那是自检的活)。
    let lastAction = null;   // {scope:'work'|'author'|'library', ids:[...], label, at}
    // 这条线索是"临时的": 要么被事件驱动刷新兑现后撤销, 要么超过 TTL 自动过期 ——
    // 否则按钮提示会永远停在"刷新：刚编辑的作品 #xxx"上, 用户就失去了"不知道刷什么就点它"的兜底语义。
    const ACTION_TTL = 5 * 60 * 1000;
    // 每类动作会连带影响哪些域: 事件驱动把这些域刷过 → 这条线索已兑现, 可以撤销
    const ACTION_SCOPES = {
      work: ['artworks', 'pages', 'authors'],
      author: ['authors', 'artworks'],
      library: ['artworks', 'queue', 'check'],
    }
    function activeAction() {
      return (lastAction && Date.now() - lastAction.at < ACTION_TTL) ? lastAction : null;
    }
    function clearLastAction() {
      lastAction = null;
      paintSmartRefresh();
    }
    function setLastAction(scope, ids, label) {
      lastAction = { scope: String(scope), ids: (ids || []).map(String),
                     label: label || '', at: Date.now() };
      paintSmartRefresh();
    }

    function paintSmartRefresh() {
      const b = $('#smart-refresh');
      // 刷新进行中(disabled)时不改提示, 避免覆盖"正在更新页面"的反馈
      if (!b || b.disabled) return;
      const a = activeAction();
      const dirty = eventUpdates.pendingScopes().map(s => SCOPE_LABEL[s] || s);
      if (dirty.length) {
        // 有事件驱动的待刷新域 → 按钮明说"哪几块有更新"
        b.dataset.tip = `刷新：${dirty.join(' / ')} 有更新`;
      } else if (a) {
        b.dataset.tip = `刷新${a.label ? '：' + a.label : ''}`;
      } else {
        b.dataset.tip = '刷新';
      }
      b.classList.toggle('has-target', !!(dirty.length || a));
    }

    async function smartRefresh() {
      const b = $('#smart-refresh');
      // 刷新进行中重复点击直接忽略, 避免并发重入
      if (b?.disabled) return;
      const started = performance.now();
      const act = activeAction();
      if (b) {
        b.disabled = true;
        b.setAttribute('aria-busy', 'true');
        b.classList.add('spin');
        b.dataset.tip = '正在更新页面';   // 点击立即反馈, 不等浮层
      }
      try {
        // ① 前台: 只重拉当前视图/计数, 不等待磁盘核对 (慢盘也不挡页面)
        const jobs = [loadStats(), loadTrashBadge()];
        if (isTabActive('library')) {
          jobs.push(loadLibrary({ resetPage: false, force: true }), loadLibFacets());
        } else if (isTabActive('trash')) jobs.push(loadTrash());
        else if (isTabActive('authors')) jobs.push(loadAuthors({ resetPage: false }));
        else if (isTabActive('stats')) jobs.push(loadStatsPage());
        if (isTabActive('settings')) jobs.push(loadOperations());
        await Promise.allSettled(jobs);

        // ② 后台: 按最近动作 / 磁盘变化定向核对; 同一范围沿用现有任务与进度
        const key = jobsManager.keyFor(act);
        if (jobsManager.resume(key)) {
          toast('已沿用后台核对进度', 'ok');
        } else {
          runRefreshJob(key, act);   // 不 await: 页面立即恢复可操作
          toast('页面已更新 ✓ 后台核对中…', 'ok');
        }
      } catch (e) {
        toast('刷新失败: ' + e.message, 'err');
      } finally {
        if (b) {
          // 至少保持 460ms 的忙碌态, 让"正在更新"的反馈不至于一闪而过
          const remaining = 460 - (performance.now() - started);
          if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
          b.disabled = false;
          b.classList.remove('spin');
          b.removeAttribute('aria-busy');
        }
        paintSmartRefresh();
      }
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      const b = $('#smart-refresh');
      if (!b) return;
      // 图标是 index.html 里的内联 SVG (透明底 + currentColor), 不要用 JS 覆盖成 emoji
      b.addEventListener('click', smartRefresh);
      paintSmartRefresh();
    }

    async function flushPending() {
      if (eventUpdates.pendingScopes().length) await flushDirty();
    }

    return { bind, setLastAction, paintSmartRefresh, flushPending, eventUpdates, onDirty };
  }

  window.VixiqSmartRefresh = { create };
})();
