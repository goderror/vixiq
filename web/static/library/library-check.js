(function () {
  'use strict';

  function create({
    $, esc, api, apiErr, paintLibHealth, loadLibrary, loadStats, loadLibFacets, setLastAction,
    checkStatusLineHtml, toast, openLibModal, closeLibModal, checkStatusInfo, CHECK_STATE_TEXT,
    facetData, openSrcModal, makeEditAuthorCombo, closeSrcModal, sourceSearch, libSync, switchTab,
    libFocusArtwork, chkRepairGroup, opModalSeq, opModalSame,
  }) {
    // ===== 🩺 体检 (2026-09-16: 原「一键自检」拆成 6 个可独立运行的检查项) =====
    //   旧版把磁盘对账/离线清理/联网补全/文件整理全塞进一次后台跑: 耗时长、进度只有"第几步"、
    //   某步出错整体白跑、中途关页面进程就退出导致前功尽弃, 报告里还混着补不回来的假问题。
    //   现在: 每项单独跑/单独看结果; 有 x/y 详细进度; 报告分「可疑项」「待办项」且条目可忽略;
    //   被中断的任务下次启动会提示是否继续。
    let checkTimer = null;
    let checkStatus = null;
    let chkItems = [];
    let chkIgnored = [];
    let chkIgnoredView = [];
    let starting = false;
    let statusSeq = 0;
    let reportSeq = 0;
    let detailsSeq = 0;
    let checkOutline = [];        // 体检项定义 (后端下发, 前端不硬编码)
    let checkSteps = {};          // 各体检项最近一次结果
    let checkProgress = {};       // 当前进度 {step,done,total,current}
    let checkRunning = null;      // 正在跑的体检项名 (null = 空闲)
    let checkStartGraceUntil = 0; // 刚点启动的短暂宽限: 后台线程可能还没把 running 写上
    let checkWatching = false;    // 是否在盯一次运行 (结束时要自动刷新报告)
    let lastCheckReport = null;   // 最近一次报告 {time,suspicious[],todos[],ignored}
    let pendingTask = null;       // 上次异常中断、等用户决定是否继续的任务

    const CHECK_LOCAL_TITLES = { inspect: '🔍 检查全部（只读）' };

    function checkStepTitle(name) {
      const it = (checkOutline || []).find(x => x.name === name);
      return it ? it.title : (CHECK_LOCAL_TITLES[name] || name || '');
    }

    function _setCheckBtns() {
      const busy = starting || !!checkRunning;
      [['#lib-selfcheck-btn', '🩺 体检'], ['#set-selfcheck-btn', '🔍 检查全部']].forEach(([sel, txt]) => {
        const b = $(sel); if (!b) return;
        b.disabled = busy;
        b.textContent = busy ? '⏳ 检查中…' : txt;
      });
    }

    // 进度条文字: "④ 联网补元数据 12/96 · #1234567"
    function checkProgressHtml() {
      if (!checkRunning) return '';
      const p = checkProgress || {};
      const total = p.total || 0;
      const pct = total ? Math.max(2, Math.round((p.done || 0) / total * 100)) : 8;
      return `<div class="check-progress"><span>⏳ 正在跑「${esc(checkStepTitle(checkRunning))}」` +
        (total ? ` ${p.done || 0}/${total}` : '') +
        (p.current ? ` · ${esc(p.current)}` : '') + `</span>` +
        `<div class="check-bar"><i style="width:${pct}%"></i></div></div>`;
    }

    function startCheckPolling() {
      if (!checkTimer) checkTimer = setInterval(refreshCheckStatus, 1500);
      refreshCheckStatus();
    }
    function stopCheckPolling() { clearInterval(checkTimer); checkTimer = null; }

    async function refreshCheckStatus() {
      const seq = ++statusSeq;
      let r;
      try { r = await api('/api/library/check-status'); } catch (e) { return; }
      if (seq !== statusSeq || !r || r.status === "error") return;
      checkOutline = r.outline || checkOutline;
      checkSteps = r.steps || {};
      checkProgress = r.progress || {};
      const run = r.running || null;
      if (!run && checkWatching && Date.now() < checkStartGraceUntil) {
        // 启动请求已成功, 后台线程还没开始: 保留本地「检查中」状态, 继续轮询
        paintCheckPanel();
        paintLibHealth();
        return;
      }
      if (r.status) checkStatus = r.status;
      if (run) checkWatching = true;
      checkRunning = run;
      _setCheckBtns();
      paintCheckPanel();
      paintSelfCheckCard();
      if (!run && checkWatching) {
        checkWatching = false;
        await loadCheckReport();       // 跑完 → 拉回报告并重画图库顶部提示
        loadLibrary(); loadStats(); loadLibFacets();
        setLastAction('library', [], '刚跑完的体检');
        paintLibHealth(true);          // 正常态也让用户看到「未发现异常」8 秒
      } else {
        paintLibHealth();
      }
      // 空闲且面板没开着 → 没必要继续轮询
      if (!checkRunning && !$('#chk-panel')) stopCheckPolling();
    }

    // 面板内容 (体检项清单 + 每项单独运行按钮)
    function checkItemsHtml() {
      return (checkOutline || []).map(it => {
        const st = checkSteps[it.name];
        let last = '<span class="hint">还没跑过</span>';
        if (st) {
          const sum = Object.entries(st.summary || {})
            .filter(([k, v]) => v).map(([k, v]) => `${CHK_LABEL[k] || k} ${v}`).join(' · ');
          last = st.ok
            ? `<span class="chk-ok">✓ ${esc(st.at || '')}${sum ? ' · ' + esc(sum) : ''}</span>`
            : `<span class="chk-err">✗ ${esc(st.at || '')} · ${esc(st.error || '出错')}</span>`;
        }
        const busy = starting || !!checkRunning;
        return `<div class="chk-item">
          <div class="chk-head"><b>${esc(it.title)}</b>
            <button class="btn ghost chk-run" ${busy ? 'disabled' : ''}
              data-check-action="chkRun" data-value="${it.name}">▶ 运行</button></div>
          <div class="chk-desc">${esc(it.desc || '')}</div>
          <div class="chk-last">${last}</div>
        </div>`;
      }).join('');
    }

    const CHK_LABEL = {
      scanned: '扫描', new_pages_linked: '新关联', paths_relinked: '路径自愈', missing: '缺失',
      corrupt: '损坏', empty_dirs: '空夹', authors_adopted: '补作者', foreign_registered: '登记外来',
      sources_refined: '来源细分', orphans_removed: '清孤儿', titles_repaired: '修标题',
      reidentified: '纠正身份', checked: '核对作者', renamed: '改名', filled: '补全',
      failed: '失败', deleted_marked: '标记失效', organized: '整理', legacy_renamed: '规范化名',
      relinked: '路径自愈', suspicious: '系统异常', todos: '缺信息', ignored: '已忽略',
      timestamps_fixed: '时间戳统一',
    }

    // 体检统计徽标: 没有待处理项时给绿色（没什么要做的），有项时给对应色
    function chkStatBadge(text, n, clsWhenHas) {
      return `<span class="op-badge ${n ? clsWhenHas : 'add'}">${text} ${n}</span>`;
    }

    function paintCheckPanel() {
      const el = $('#chk-panel');
      if (!el) return;
      const rc = (lastCheckReport || {});
      el.innerHTML =
        `<div class="chk-status">${checkStatusLineHtml()}</div>` +
        `<div class="hint">「检查全部」只读：不联网、不写库、不动文件。需要修复时，从报告里对应分组的按钮启动。</div>` +
        `<div class="btn-row">
           <button class="btn accent" data-check-action="startLibraryCheck" ${checkRunning ? 'disabled' : ''}>🔍 检查全部</button>
           <button class="btn ghost" data-check-action="refreshCheckStatus">🔄 刷新状态</button>
           <button class="btn ghost" data-check-action="openCheckReport">📋 查看报告</button>
           <button class="btn ghost" data-check-action="openIgnored">🙈 已忽略项</button>
         </div>` +
        checkProgressHtml() +
        `<div class="hint" style="margin-top:10px">修复动作（按需单独运行）：</div>` +
        `<div class="chk-list">${checkItemsHtml()}</div>` +
        `<div class="chk-stats">` +
          chkStatBadge('🔧 系统异常', (rc.suspicious || []).length, 'del') +
          chkStatBadge('✋ 缺信息', (rc.todos || []).length, 'upd') +
          (rc.ignored ? `<span class="op-badge">🙈 已忽略 ${rc.ignored}</span>` : '') +
          (rc.time ? `<span class="chk-stats-time">${esc(rc.time)}</span>` : '') +
        `</div>` +
        recheckHintHtml(rc);
    }

    // 第 5 项: 只读检查全部 (不改库/不联网/不动文件)
    async function startLibraryCheck() {
      if (starting || checkRunning) { toast('已有体检任务在运行，请等它结束', 'err'); return; }
      starting = true;
      ++statusSeq;
      _setCheckBtns();
      try {
        const r = await api('/api/library/check', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ inspect: true }),
        });
        if (r.status !== 'started') throw new Error(r.error || '启动失败');
        ++statusSeq;
        checkWatching = true;
        checkStartGraceUntil = Date.now() + 1500;
        checkRunning = (r.steps && r.steps[0]) || 'inspect';
        checkStatus = { state: 'running', text: '正在检查', running: checkRunning,
                                suspicious: 0, todos: 0, last_checked_at: '' };
        _setCheckBtns();
        startCheckPolling();
        paintCheckPanel();
        paintLibHealth();
        toast('已开始只读检查（不改库、不联网、不动文件）', 'ok');
      } catch (e) { toast('启动失败: ' + e.message, 'err'); }
      finally { starting = false; _setCheckBtns(); }
    }

    // ⑥ 复检结论: 让"已解决的被清掉 / 变了的更新"看得见,
    // 而不是只给一个总数 —— 否则用户没法判断复检到底干了什么。
    function recheckHintHtml(rc) {
      const rk = (rc && rc.recheck) || null;
      if (!rk || !rk.at) {
        return '<div class="hint">上次复检会与上一版报告逐条对账：已解决项清除，内容变化项更新，其余保留。</div>';
      }
      const parts = [
        `已解决 <b>${rk.resolved || 0}</b>`,
        `有更新 <b>${rk.changed || 0}</b>`,
        `新增 <b>${rk.added || 0}</b>`,
      ];
      if (rk.auto_resolved) parts.push(`自动核对 <b>${rk.auto_resolved}</b>`);
      if (rk.unverified) parts.push(`未复检 <b>${rk.unverified}</b>`);
      return `<div class="hint">上次复检 ${esc(rk.at)} · ${parts.join(' · ')}</div>` +
        (rk.unverified ? '<div class="hint">未复检项本次未运行，条目原样保留，不计为已解决。</div>' : '');
    }

    // 打开体检面板并开始盯状态 (和「一键整理」一样用大号弹窗: 6 项清单 + 结果 + 进度条要地方)
    async function openCheckPanel() {
      openLibModal('🩺 图库体检', '<div id="chk-panel" class="hint">读取状态中…</div>', { lg: true });
      startCheckPolling();
    }

    // 跑单项 (step) 或全部 (all)
    async function chkRun(step, all) {
      if (starting || checkRunning) { toast('已有体检项在运行，请等它结束', 'err'); return; }
      starting = true;
      ++statusSeq;
      _setCheckBtns();
      try {
        const body = all ? { all: true } : { step };
        const r = await api('/api/library/check', { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (r.status !== 'started') throw new Error(r.error || '启动失败');
        ++statusSeq;
        checkWatching = true;
        checkStartGraceUntil = Date.now() + 1500;
        checkRunning = (r.steps && r.steps[0]) || step || 'check';
        _setCheckBtns();
        if (!all) toast(`已开始「${checkStepTitle(step)}」`, 'ok');
        else toast('已开始全部体检项（可随时看单项结果）', 'ok');
        startCheckPolling();
        paintCheckPanel();
      } catch (e) { toast('启动失败: ' + e.message, 'err'); }
      finally { starting = false; _setCheckBtns(); }
    }

    async function loadCheckReport() {
      const seq = ++reportSeq;
      const statusAtStart = statusSeq;
      try {
        const r = await api('/api/library/check-report');
        if (seq !== reportSeq || !r || r.status === 'error') return;
        if (r.report) lastCheckReport = r.report;
        if (r.check_status && statusAtStart === statusSeq && !checkRunning && !starting) {
          checkStatus = r.check_status;
        }
        chkIgnored = r.ignored_items || [];
      } catch (e) { /* 忽略 */ }
      paintLibHealth();
      paintCheckPanel();
      paintSelfCheckCard();
    }

    function openCheckReport() { renderCheckReport(lastCheckReport, true); };

    // 图库页 / 设置页的「体检」入口: 直接开面板
    function runSelfCheck() { openCheckPanel(); };
    // 旧入口名保留 (旧书签/旧代码可能还引用)
    function showSelfCheckReport() { renderCheckReport(lastCheckReport, true); };

    // 载入: 报告 + 是否有体检在跑 (页面刷新/服务重启后仍能看到上次结果)
    async function loadLastSelfCheck() {
      const before = statusSeq;
      await loadCheckReport();
      if (before !== statusSeq || starting) return;
      await refreshCheckStatus();
      if (checkRunning && !checkTimer) checkTimer = setInterval(refreshCheckStatus, 1500);
    }

    // ===== 任务运行记录: 上次被拦腰砍断的任务, 提示是否继续 =====
    async function loadInterruptedTasks() {
      const seq = opModalSeq();
      let r;
      try { r = await api('/api/tasks/interrupted'); } catch (e) { return; }
      const it = (r.items || [])[0];
      if (!it || seq !== opModalSeq() || starting || checkRunning) return;
      pendingTask = it;
      if (!it.resumable) {
        openLibModal('⚠ 上次任务异常中断',
          `<div class="hint">「${esc(it.title || it.key)}」上次被中断后没能继续（${esc(it.updated_at || '')}），
             这项不支持中途接续，请重新运行。</div>
           <div class="btn-row"><button class="btn ghost" data-check-action="ackPendingTask">知道了</button></div>`);
        return;
      }
      const remain = (it.remain || []).map(checkStepTitle).join(' → ') || '尚未开始的步骤';
      openLibModal('⚠ 上次体检被中断',
        `<div class="hint">「${esc(it.title || it.key)}」上次没有跑完就被中断了（${esc(it.updated_at || '')}，
           一般是关掉页面后程序自动退出导致）。<br>可以从断点接着跑剩下的：
           <b>${esc(remain)}</b><br>每一步都是幂等的，重跑不会重复改坏数据。</div>
         <div class="btn-row">
           <button class="btn accent" id="chk-resume-btn" data-check-action="resumePendingTask">▶ 继续</button>
           <button class="btn ghost" data-check-action="ackPendingTask">不用了，忽略</button>
         </div>`);
    }

    async function resumePendingTask() {
      if (!pendingTask) return;
      const btn = $('#chk-resume-btn');
      if (btn) { btn.disabled = true; btn.textContent = '▶ 正在接着跑…'; }
      try {
        const r = await api('/api/tasks/resume', { method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: pendingTask.key }) });
        if (r.status !== 'started') throw new Error(r.error || '无法继续');
        toast(`已接着跑：${(r.steps || []).map(checkStepTitle).join(' → ')}`, 'ok');
        pendingTask = null;
        checkWatching = true;
        checkStartGraceUntil = Date.now() + 1500;
        openCheckPanel();
      } catch (e) {
        if (btn) { btn.disabled = false; btn.textContent = '▶ 继续'; }
        toast('继续失败: ' + e.message, 'err');
      }
    }

    async function ackPendingTask() {
      const key = pendingTask && pendingTask.key;
      pendingTask = null;
      closeLibModal();
      if (!key) return;
      try { await api('/api/tasks/ack', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key }) }); }
      catch (e) { /* 忽略 */ }
    }

    // ===== 设置页 · 🩺 体检与审批 =====
    // 第 5 项: 状态口径与图库健康条一致; 点「查看报告」打开的是同一份报告
    function paintSelfCheckCard() {
      const el = $('#settings-selfcheck');
      if (!el) return;
      const st = checkStatusInfo();
      const rc = lastCheckReport;
      const when = st.last_checked_at ? ` · ${esc(st.last_checked_at)}` : '';
      const sus = Number(st.suspicious) || 0, todo = Number(st.todos) || 0;
      let line;
      if (st.state === 'running') {
        line = `⏳ 正在检查：${esc(checkStepTitle(st.running || checkRunning || ''))}`;
      } else if (st.state === 'never') {
        line = '🩺 尚未检查 · 点「检查全部」开始（只读，不改库、不联网、不动文件）';
      } else if (st.state === 'incomplete') {
        const failAt = st.failed_at ? ` · ${esc(st.failed_at)}` : '';
        const err = st.error ? ` · ${esc(st.error)}` : '';
        const last = st.last_checked_at ? ` · 上次完成 ${esc(st.last_checked_at)}` : '';
        line = `⚠ 检查未完成${failAt}${err}${last}`;
      } else if (st.state === 'ok') {
        line = `✓ 未发现异常${when}`;
      } else {
        line = `🩺 有待处理项 ${sus + todo}（系统异常 ${sus} · 缺信息 ${todo}）${when}`;
      }
      el.innerHTML = line +
        (rc && rc.ignored ? ` · 已忽略 ${rc.ignored} 项` : '') +
        (rc && rc.from_disk ? ' · 重启前的结果' : '');
    }

    // 体检报告: 分「可疑项」(系统异常，通常能一键修) 与「待办项」(需人工决策)，每条都能单独忽略。
    // 条目按钮用下标传参 (chkItems)，避免文件名里的引号破坏 onclick 属性。
    const CHK_GROUPS = [
      ['missing_file', '⚠ 文件丢失：数据库有记录，但磁盘图片文件已找不到（可清理记录，或重新下载）',
       `<button class="btn danger" data-missing-action="openMissingCleanup">🗑️ 预览并清理这类记录</button>`],
      ['scan_incomplete', '⚠ 检查范围不完整：有目录/文件读不了，这些范围暂不判定缺失（原登记保留）', ''],
      ['sync_pending', '🔄 待同步：磁盘发现新图片或路径变化，尚未写入图库索引',
       `<button class="btn accent" data-sync-action="showSyncResult">🔄 查看同步结果</button>`],
      ['corrupt', '💥 损坏图片：文件存在但无法正常打开', ''],
      ['duplicate', '🧩 重复图片：同一文件在图库中存在多份副本',
       `<button class="btn accent" data-tidy-action="dedupDups">🧹 清理重复副本（每组保留画师文件夹内一份）</button>`],
      ['empty_dir', '📁 空文件夹：作者文件夹里已没有任何图片',
       `<button class="btn accent" data-tidy-action="openTidyPreview">🧹 打开整理预览</button>`],
      ['legacy_name', '📝 历史存疑文件名：旧版反搜留下的 (识别ID) 前缀，主体作品作者未验证，暂不自动改名', ''],
      ['loose_image', '📂 未整理：散落在图库根目录且无法自动归档的图片（可用反搜识别作者）',
       `<button class="btn accent" data-check-action="switchTab" data-value="reverse">🔎 去反搜归类</button>`],
      ['no_author', '👤 缺作者名：文件夹名里也读不到作者名（可逐条「指定作者」，或对本地有图的作品「反搜来源」溯源）', ''],
      ['metadata_missing', '⬇ 待补资料：缺少标题 / 标签 / 封面等（联网补全，检查本身不联网）',
       `<button class="btn accent" data-check-action="runComplementFromReport">⬇ 补全资料</button>`],
      ['metadata_failed', '🔧 元数据补全失败：作品可能已限流或需重新登录（作品页确认失效的已自动标记，不再重复报）', ''],
      ['tidy_plan', '🧹 待整理：可执行的移动 / 改名 / 归类计划',
       `<button class="btn accent" data-tidy-action="openTidyPreview">🧹 打开整理预览</button>`],
    ];
    const CHK_TYPE_NAME = {};
    CHK_GROUPS.forEach(g => { CHK_TYPE_NAME[g[0]] = g[1].split('：')[0]; });

    function chkItemHtml(s, idx) {
      const t = esc(s.text || '');
      const aid = s.artwork_id ? String(s.artwork_id) : '';
      const idChip = aid
        ? `<span class="id-chip" title="点击跳到图库定位这个作品" data-check-action="libFocusArtwork" data-value="${esc(aid)}">${esc(aid)}</span>`
        : '';
      const acts = [`<button class="btn ghost" title="不再提示这一条（可在「已忽略」里恢复）" data-check-action="chkIgnore" data-index="${idx}">🙈 忽略</button>`];
      if (s.type === 'no_author' && aid) {
        // has_local 为 undefined = 旧版快照(未带该字段), 按「可试」处理
        if (s.has_local === undefined || s.has_local)
          acts.unshift(`<button class="btn ghost" data-check-action="susReverseSource" data-value="${esc(aid)}">🔎 反搜来源</button>`);
        acts.unshift(`<button class="btn ghost" data-check-action="susAssignAuthor" data-value="${esc(aid)}">🖊 指定作者</button>`);
      }
      return `<li>${t}<span class="sus-acts">${idChip}${acts.join('')}</span></li>`;
    }

    function chkSectionHtml(title, note, items, emptyText) {
      let html = `<h4 class="chk-sec">${title}<span class="chk-sec-note">${note}</span>` +
        `<span class="chk-sec-num">${items.length} 项</span></h4>`;
      if (!items.length) return html + `<div class="hint">${emptyText}</div>`;
      for (const [type, gtitle, actTpl] of CHK_GROUPS) {
        const arr = items.filter(s => s.type === type);
        if (!arr.length) continue;
        // 「文件丢失 / 损坏图片」两组再给一个「♻ 重下修复」—— 它们正是重下修复最典型的用途
        let act = actTpl || '';
        if (type === 'missing_file' || type === 'corrupt') {
          const nRep = arr.filter(s => /^\d+$/.test(String(s.artwork_id || ''))).length;
          if (nRep) {
            act = (act ? act + ' ' : '') +
              `<button class="btn accent" data-check-action="chkRepairGroup" data-value="${type}" title="用 pixiv 官方源【覆盖】重下这些作品（旧文件自动备份为 .bak，可在「💾 备份」里恢复）">♻ 重下修复这 ${nRep} 个</button>`;
          }
        }
        html += `<div class="health-group"><div class="health-group-title">${gtitle} · ${arr.length}</div>` +
          `<ul class="health-list">` +
          arr.slice(0, 60).map(s => chkItemHtml(s, (chkItems || []).indexOf(s))).join('') +
          (arr.length > 60 ? `<li class="hint">…其余 ${arr.length - 60} 项从略</li>` : '') +
          `</ul>` +
          (arr.length > 60
            ? `<div class="btn-row"><button class="btn ghost" data-check-action="openCheckItems" data-type="${type}" data-offset="0">查看全部 ${arr.length} 项</button></div>`
            : '') +
          (act ? `<div class="btn-row">${act}</div>` : '') + `</div>`;
      }
      return html;
    }

    // 第 5 项返修 ③: 报告条目分页查看 (列表只显示前 60 条时, 末尾条目也能看到)
    async function openCheckItems(type, offset = 0) {
      const seq = ++detailsSeq;
      const owner = opModalSeq();
      offset = Math.max(0, Number(offset) || 0);
      let r;
      try {
        r = await api(`/api/library/check-items?type=${encodeURIComponent(type)}` +
                      `&offset=${offset}&limit=100`);
      } catch (e) { toast('读取条目失败: ' + e.message, 'err'); return; }
      if (seq !== detailsSeq || !opModalSame(owner)) return;
      if (apiErr(r)) { toast('读取条目失败: ' + apiErr(r), 'err'); return; }
      const items = r.items || [];
      const total = Number(r.total) || 0;
      const rows = items.map(x => {
        const aid = x.artwork_id
          ? `<span class="id-chip" title="点击跳到图库定位这个作品" data-check-action="libFocusArtwork" data-value="${esc(String(x.artwork_id))}">${esc(String(x.artwork_id))}</span>`
          : '';
        return `<li>${esc(x.text || '')}<span class="sus-acts">${aid}</span></li>`;
      }).join('');
      const page = Math.floor(offset / 100) + 1;
      const pages = Math.max(1, Math.ceil(total / 100));
      openLibModal(`📋 ${CHK_TYPE_NAME[type] || type} · ${total} 项`, `
        <div class="hint">第 ${page} / ${pages} 页 · 共 ${total} 项（每页 100）</div>
        <ul class="health-list">${rows || '<li class="hint">没有条目</li>'}</ul>
        <div class="btn-row">
          ${offset > 0 ? `<button class="btn ghost" data-check-action="openCheckItems" data-type="${type}" data-offset="${Math.max(0, offset - 100)}">‹ 上一页</button>` : ''}
          ${offset + 100 < total ? `<button class="btn ghost" data-check-action="openCheckItems" data-type="${type}" data-offset="${offset + 100}">下一页 ›</button>` : ''}
          <button class="btn ghost" data-check-action="closeLibModal">关闭</button>
        </div>`, { lg: true });
    }

    function renderCheckReport(rc, reopen = false) {
      if (!rc) { toast('尚未检查：先点「🔍 检查全部」', 'err'); return; }
      if (reopen) openLibModal('🩺 体检报告', '', { lg: true });
      // 去重兜底: 服务端已按 (type, ref) 去重, 前端再兜一层 —— 同一件作品若真有**两个不同问题**
      // (如"文件丢了" + "缺作者名"), 那是两条独立的问题, 各占一条是对的; 但完全相同的条目绝不该出现两次。
      const uniq = (arr) => {
        const seen = new Set();
        return (arr || []).filter(x => {
          const k = String(x.type) + '|' + String(x.ref);
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        });
      };
      const sus = uniq(rc.suspicious), todo = uniq(rc.todos);
      const all = sus.concat(todo);
      chkItems = all;                    // 忽略按钮按下标取条目 (见 chkItemHtml)
      const st = checkStatusInfo();
      let html = `<div class="hint">状态：${esc(st.text || CHECK_STATE_TEXT[st.state] || '—')}` +
        (st.last_checked_at ? ` · ${esc(st.last_checked_at)}` : '') +
        (rc.mode === 'inspect' ? ' · 只读检查（不改库、不联网、不动文件）' : '') +
        (rc.from_disk ? ' · 重启前的结果，重新检查可刷新' : '') +
        (rc.ignored ? ` · 已忽略 ${rc.ignored} 项` : '') + `</div>`;
      if (rc.scan_incomplete) {
        html += `<div class="hint">⚠ 本次扫描范围不完整：` +
          `${(rc.unreadable_dirs || []).length} 个目录/文件无法读取；相关范围保留原登记、暂不判定缺失。</div>`;
      }
      // 四组: 缺失 / 损坏 / 待补资料 / 待整理目录; 每组动作启动现有修复入口
      html += `<details class="chk-help"><summary>四类结果与修复入口</summary>` +
        `<div class="hint"><b>⚠ 缺失</b>：数据库有记录但文件丢了，或磁盘新增/移动尚未写入索引 → 同步结果 / 清理缺失。<br>` +
        `<b>💥 损坏</b>：文件存在但打不开 → 重下修复。<br>` +
        `<b>✋ 待补资料</b>：缺作者名、标题、标签等 → 补全资料或逐条指定 / 反搜。<br>` +
        `<b>📁 待整理目录</b>：空夹、散落图、命名与重复副本 → 打开整理预览。<br>` +
        `检查本身只读；以上修复动作都在对应分组里单独启动。</div></details>`;
      html += recheckBlockHtml(rc);              // ⑥ 复检干了什么: 清掉哪些 / 哪些变了
      const groups = [
        ['⚠ 缺失', '文件缺失或磁盘新增未入索引',
         ['missing_file', 'scan_incomplete', 'sync_pending'], '无缺失项'],
        ['💥 损坏', '文件存在但无法正常打开', ['corrupt'], '无损坏项'],
        ['✋ 待补资料', '需人工或联网补全', ['no_author', 'metadata_missing', 'metadata_failed'],
         '无待补资料'],
        ['📁 待整理目录', '目录、命名与重复副本',
         ['empty_dir', 'duplicate', 'loose_image', 'legacy_name', 'tidy_plan'], '无待整理项'],
      ];
      const known = new Set(groups.flatMap(g => g[2]));
      for (const [title, note, types, empty] of groups) {
        html += chkSectionHtml(title, note, all.filter(x => types.includes(x.type)), empty);
      }
      const metaTotal = Number(rc.metadata_missing_total) || 0;
      const metaShown = all.filter(x => x.type === 'metadata_missing').length;
      if (metaTotal > metaShown) {
        html += `<div class="hint">待补资料共 ${metaTotal} 项，本报告列出 ${metaShown} 项；` +
          `其余可点「补全资料」按现有分批补全流程处理。</div>`;
      }
      const rest = all.filter(x => !known.has(x.type));
      if (rest.length) html += chkSectionHtml('其他', '需人工确认', rest, '');
      html += `<div class="btn-row">
          <button class="btn accent" data-check-action="openCheckPanel">🩺 体检面板</button>
          <button class="btn ghost" data-check-action="openIgnored">🙈 已忽略项</button>
          <button class="btn ghost" data-check-action="closeLibModal">关闭</button>
        </div>`;
      $('#lib-modal-body').innerHTML = html;
    }

    // ⑥ 复检明细块: 明确列出"清理了哪些已解决的""哪些条目变了(旧→新)",
    // 以及"哪些本次没条件复检、已原样保留"—— 复检的价值就在于这三件事看得见。
    function recheckBlockHtml(rc) {
      const rk = (rc && rc.recheck) || null;
      if (!rk || !rk.at) return '';
      const steps = (rk.steps_ran || []).map(s => checkStepTitle(s) || s).join('、') || '—';
      let h = `<div class="chk-recheck-box">
        <div class="chk-recheck-head">上次复检 · ${esc(rk.at)}</div>
        <div class="chk-stats">` +
          `<span class="op-badge add">已解决 ${rk.resolved || 0}</span>` +
          `<span class="op-badge upd">有更新 ${rk.changed || 0}</span>` +
          `<span class="op-badge">新增 ${rk.added || 0}</span>` +
          (rk.unverified ? `<span class="op-badge del">未复检 ${rk.unverified}</span>` : '') +
        `</div>` +
        (rk.unverified
          ? `<div class="hint">未复检项本次未运行，条目原样保留，不计为已解决。</div>` : '') +
        `<div class="hint">复核范围：${esc(steps)}</div>` +
        // 顺手本地复核 (打开报告时做的): 缺作者/缺文件/空夹/散落图/损坏图(文件已删)这几类
        // 本地就能判, 解决了当场清掉 —— 让用户看得见"为什么数量自己降了", 而不是以为报告乱跳。
        (rk.auto_resolved
          ? `<div class="hint">打开报告时自动核对，另清理 <b>${rk.auto_resolved}</b> 条已解决项` +
            `（缺作者 / 缺文件 / 空文件夹 / 散落图 / 损坏图）· ${esc(rk.auto_at || '')}</div>`
          : '');
      const ri = rk.resolved_items || [];
      if (ri.length) {
        h += `<div class="hint">已解决并清理（已从报告中移除）：</div><ul class="health-list">` +
          ri.slice(0, 100).map(x =>
            `<li>${esc(CHK_TYPE_NAME[x.type] || x.type)}：${esc(x.text || x.ref)}</li>`).join('') +
          `</ul>`;
      }
      const ci = rk.changed_items || [];
      if (ci.length) {
        h += `<div class="hint">有变化（已按最新情况更新）：</div><ul class="health-list">` +
          ci.slice(0, 100).map(x =>
            `<li>${esc(CHK_TYPE_NAME[x.type] || x.type)}：<s>${esc(x.was)}</s> → <b>${esc(x.now)}</b></li>`
          ).join('') + `</ul>`;
      }
      return h + `</div>`;
    }

    // 忽略一条 / 恢复一条 (体检报告里"不再提示"的入口)
    async function chkIgnore(idx, undo) {
      const owner = opModalSeq();
      const it = (chkItems || [])[idx];
      if (!it) return;
      try {
        const r = await api('/api/library/check-ignore', { method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind: it.type, ref: it.ref, undo: !!undo }) });
        if (apiErr(r)) throw new Error(apiErr(r));
        chkIgnored = r.ignored_items || [];
        toast(undo ? '已恢复提示' : '已忽略，不再提示这条', 'ok');
      } catch (e) { toast('操作失败: ' + e.message, 'err'); return; }
      await loadCheckReport();
      if (opModalSame(owner)) renderCheckReport(lastCheckReport, true);
    }

    async function openIgnored() {
      const owner = opModalSeq();
      let items = chkIgnored || [];
      try {
        const r = await api('/api/library/check-ignored');
        items = r.items || []; chkIgnored = items;
      } catch (e) { /* 用缓存 */ }
      if (owner !== opModalSeq()) return;
      chkIgnoredView = items;
      const list = items.length
        ? `<div class="hint">以下条目已忽略，体检报告不再提示。点击「恢复」可重新纳入。</div>
           <ul class="health-list">` + items.slice(0, 300).map((x, i) =>
            `<li>${esc(CHK_TYPE_NAME[x.kind] || x.kind)}：<code>${esc(x.ref)}</code>` +
            `<span class="sus-acts"><button class="btn ghost" data-check-action="chkRestore" data-index="${i}">↩ 恢复</button></span></li>`
          ).join('') + `</ul>`
        : '<div class="hint">暂无已忽略条目。</div>';
      openLibModal('🙈 已忽略的体检条目', list +
        `<div class="btn-row"><button class="btn accent" data-check-action="openCheckPanel">🩺 体检面板</button>
          <button class="btn ghost" data-check-action="closeLibModal">关闭</button></div>`, { lg: true });
    }

    function chkRestore(i) {
      const it = (chkIgnoredView || [])[i];
      if (!it) return;
      chkIgnoreRestore(it.kind, it.ref);
    }

    async function chkIgnoreRestore(kind, ref) {
      const owner = opModalSeq();
      try {
        const r = await api('/api/library/check-ignore', { method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind, ref, undo: true }) });
        if (apiErr(r)) throw new Error(apiErr(r));
        chkIgnored = r.ignored_items || [];
        toast('已恢复提示（下次体检会重新列出）', 'ok');
      } catch (e) { toast('恢复失败: ' + e.message, 'err'); }
      await loadCheckReport();   // 同步「已忽略 N 项」计数, 别让用户以为恢复没生效
      if (opModalSame(owner)) openIgnored();
    }

    // 审批动作①: 手动指定作者 (弹独立小窗, 自检报告在后面保持不动)
    async function susAssignAuthor(aid) {
      if (!facetData.authors.length) { try { await loadLibFacets(); } catch (e) { /* ignore */ } }
      openSrcModal(`🖊 指定作者 · 作品 ${aid}`,
        `<div class="hint">给作品 <b>${esc(aid)}</b> 指定作者：<br>
          · 已有作者 → 在「作者名」里输入关键词（主名/曾用名/ID）从下拉选，会自动带上其 pixiv ID；<br>
          · pixiv 新画师 → 填「作者 ID（纯数字）」+ 名字（名字可省，会自动联网补）；<br>
          · 其他来源（推特 / ArtStation / 未知作者名）→ 只填名字即可，会建一个本地作者。</div>
         <div class="modal-field"><label>作者名</label>
           <div class="combo-wrap">
             <input id="sus-author-name" type="text" autocomplete="off" placeholder="输入关键词有提示（主名/曾用名/ID），也可直接输入新名字">
             <div class="combo-list" id="sus-author-combo"></div>
           </div></div>
         <div class="modal-field"><label>pixiv 作者 ID（可选）</label>
           <input id="sus-author-id" type="text" placeholder="纯数字，如 12345678；填了就按 pixiv 画师关联"></div>
         <div class="modal-actions">
           <button class="btn accent" data-check-action="susSaveAuthor" data-value="${esc(aid)}">💾 保存并从清单移除</button>
           <button class="btn ghost" data-check-action="closeSrcModal">取消</button>
         </div>`);
      // 从下拉选中已有作者时, 顺带把它的 pixiv ID 填进 ID 栏 (避免用户再去查一遍)
      makeEditAuthorCombo($('#sus-author-name'), $('#sus-author-combo'), (name) => {
        const a = (facetData.authors || []).find(x => String(x.name) === String(name));
        const idEl = $('#sus-author-id');
        if (a && idEl && !idEl.value.trim() && /^\d+$/.test(String(a.author_id || '')))
          idEl.value = a.author_id;
      });
    }

    async function susSaveAuthor(aid) {
      const name = ($('#sus-author-name').value || '').trim();
      const pid = ($('#sus-author-id').value || '').trim();
      if (!name && !pid) { toast('请至少填写作者名或 pixiv 作者 ID', 'err'); return; }
      try {
        const r = await api('/api/library/set-author', { method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids: [aid], author_name: name, author_id: pid }) });
        if (apiErr(r)) throw new Error(apiErr(r));
        closeSrcModal();
        toast(`作品 ${aid} 已归入作者「${r.name}」 ✓`, 'ok');
        await susResolveLocally(aid);
      } catch (e) { toast('指定作者失败: ' + e.message, 'err'); }
    }

    // 审批动作②: 反搜来源 (复用图库的逐作品 SauceNAO 溯源, 完成后在反搜页确认写库)
    function susReverseSource(aid) {
      closeLibModal();   // 反搜会切到反搜页并用弹窗/页内结果, 先收起报告 (报告还在 lastCheckReport, 随时可再看)
      sourceSearch(aid);
    }

    // 报告「待补资料」分组动作: 联网补全缺标题/标签/封面的作品
    // (检查本身不联网; 用户点这个按钮才启动现有补全链路)
    async function runComplementFromReport() {
      closeLibModal();
      try {
        const r = await api('/api/library/complement', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ limit: 50 }),
        });
        if (r.status === 'running') { toast('已有资料补全任务在运行', 'err'); return; }
        if (r.status !== 'started') throw new Error(r.error || '启动失败');
        toast('已开始补全资料；完成后重新检查即可看到结果', 'ok');
        setLastAction('library', [], '补全资料');
      } catch (e) { toast('补全资料失败: ' + e.message, 'err'); }
    }

    // 处理完一条 (如已指定作者) → 从当前报告里移除, 并刷新图库/统计
    async function susResolveLocally(aid) {
      const owner = opModalSeq();
      try {
        await api('/api/library/self-check-dismiss', { method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ artwork_id: aid }) });
      } catch (e) { /* 报告同步失败不影响主流程 */ }
      await loadCheckReport();
      if (lastCheckReport && opModalSame(owner)) renderCheckReport(lastCheckReport, true);
      loadLibrary(); libSync(); loadStats();
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      $('#lib-selfcheck-btn').addEventListener('click', runSelfCheck);
      document.addEventListener('click', event => {
        const button = event.target.closest('[data-check-action]');
        if (!button || button.disabled) return;
        const d = button.dataset;
        switch (d.checkAction) {
          case 'chkRun': return chkRun(d.value);
          case 'startLibraryCheck': return startLibraryCheck();
          case 'refreshCheckStatus': return refreshCheckStatus();
          case 'openCheckReport': return openCheckReport();
          case 'openIgnored': return openIgnored();
          case 'ackPendingTask': return ackPendingTask();
          case 'resumePendingTask': return resumePendingTask();
          case 'switchTab': return switchTab(d.value);
          case 'runComplementFromReport': return runComplementFromReport();
          case 'libFocusArtwork': return libFocusArtwork(d.value);
          case 'chkIgnore': return chkIgnore(Number(d.index), false);
          case 'susReverseSource': return susReverseSource(d.value);
          case 'susAssignAuthor': return susAssignAuthor(d.value);
          case 'chkRepairGroup': return chkRepairGroup(d.value);
          case 'openCheckItems': return openCheckItems(d.type, Number(d.offset));
          case 'closeLibModal': return closeLibModal();
          case 'openCheckPanel': return openCheckPanel();
          case 'chkRestore': return chkRestore(Number(d.index));
          case 'susSaveAuthor': return susSaveAuthor(d.value);
          case 'closeSrcModal': return closeSrcModal();
        }
      });
    }

    return {
      bind, startLibraryCheck, refreshCheckStatus, loadCheckReport, loadLastSelfCheck,
      openCheckReport, openCheckPanel, chkRun, checkStepTitle, paintSelfCheckCard,
      loadInterruptedTasks, showSelfCheckReport, getCheckItems: () => chkItems,
      getCheckRunning: () => checkRunning, getCheckStatus: () => checkStatus,
      getLastCheckReport: () => lastCheckReport,
    };
  }

  window.VixiqLibraryCheck = { create };
})();
