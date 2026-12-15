(function () {
  'use strict';

  function create({
    $, api, apiErr, toast, esc, loadLibrary, loadStats, loadLibFacets, getCheckRunning,
    getLastCheckReport, getCheckStatus, checkStepTitle, openLibModal, closeLibModal,
    runRefreshJob, startLibraryCheck, showSelfCheckReport, openCheckReport,
    openNormalizePreview, openMissingCleanup, openTidyPreview, libFocusArtwork,
  }) {
    // 在资源管理器中定位作品首图所在文件夹 (文件管理器式管理)
    async function openFolder(artworkId) {
      const items = ($('#lib-result')._lastItems || []);
      const w = items.find(x => String(x.artwork_id) === String(artworkId));
      const p = w && w.local_path;
      if (!p) { toast('该作品没有本地文件', 'err'); return; }
      try {
        await api('/api/library/open-folder', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: p })
        });
        toast('已在资源管理器中打开 📂', 'ok');
      } catch (e) { toast('打开文件夹失败: ' + e.message, 'err'); }
    }

    // 进入图库和手动核对做完整同步，定时轮询允许使用缓存。
    let _libHealth = null;
    let _libUnavailable = false;
    let _libUnavailableReason = '';
    let syncSeq = 0;
    let fullRequests = 0;

    function syncError(h) {
      return apiErr(h) || (h.root_available === false ? (h.error || '图库不可用：磁盘未连接或图库目录无法访问') : '')
        || (h.write_skipped ? '部分同步未完成：' + h.write_skipped : '');
    }

    async function requestDiskSync(periodic = false) {
      if (periodic && fullRequests) return null;
      const seq = ++syncSeq;
      if (!periodic) fullRequests++;
      try {
        const h = await api('/api/library/sync' + (periodic ? '?periodic=1' : ''), { method: 'POST' });
        if (seq === syncSeq) {
          const error = syncError(h);
          if (error) {
            _libUnavailable = true;
            _libUnavailableReason = error;
          } else {
            _libUnavailable = false;
            _libUnavailableReason = '';
            _libHealth = h;
          }
          paintLibHealth(!periodic);
        }
        return { h, seq };
      } catch (e) {
        if (seq !== syncSeq) return null;
        throw e;
      } finally {
        if (!periodic) fullRequests--;
      }
    }

    async function libSync(showToast = false, periodic = false) {
      try {
        const response = await requestDiskSync(periodic);
        if (!response || response.seq !== syncSeq) return null;
        const { h } = response;
        const error = syncError(h);
        if (error) {
          if (showToast) toast('同步失败: ' + error, 'err');
          return h;
        }
        const normN = (h && h.normalize_pending) ? h.normalize_pending.length : 0;
        if (h && h.new_pages_linked > 0) {
          toast(`📥 发现 ${h.new_pages_linked} 张新图片，已登记入库，正在联网补全标题/标签…`
            + (h.auto_png_converted ? ` · 自动转 PNG ${h.auto_png_converted} 张` : '')
            + (h.auto_png_failed ? ` · ${h.auto_png_failed} 张转换失败已保留原格式` : '')
            + (normN ? ` · 另有 ${normN} 张可转为 PNG` : ''), 'ok');
          loadLibrary(); loadStats(); loadLibFacets();
          // 元数据后台补全后再刷一次, 标题/作者即时出现
          setTimeout(() => { loadLibrary(); loadStats(); loadLibFacets(); }, 15000);
        } else {
          // 手动同步 (用户点「🔄 同步」): 无论有没有新图都刷新当前视图,
          // 让「本地删文件后」的缺失标记/缺失缩略图立即生效, 不用切页
          if (showToast) {
            loadLibrary(); loadStats(); loadLibFacets();
            const miss = h && (h.missing_ids || []).length;
            const norm = (h && h.normalize_pending) ? h.normalize_pending.length : 0;
            const autoN = h && h.auto_png_converted ? ` · 自动转 PNG ${h.auto_png_converted} 张` : '';
            const autoBad = h && h.auto_png_failed ? ` · ${h.auto_png_failed} 张转换失败已保留原格式` : '';
            toast(miss
              ? `已与磁盘同步 ✓ · ${miss} 个文件缺失（本页已刷新标红）`
                + autoN + autoBad + (norm ? ` · ${norm} 张可转为 PNG` : '')
              : (norm
                ? `已与磁盘同步 ✓ · ${norm} 张可转为 PNG（点同步结果预览确认）` + autoN + autoBad
                : '已与磁盘同步 ✓' + autoN + autoBad), (miss || norm || autoBad) ? 'err' : 'ok');
          }
        }
        return h;
      } catch (e) {
        if (showToast) toast('同步失败: ' + e.message, 'err');
        return null;
      }
    }

    const HEALTH_OK_SHOW_MS = 8000;   // 正常态健康条亮多久后自动收起
    let _healthOkTimer = null;

    // ===== 第 5 项: 体检状态口径 (图库健康条 / 设置页 / 体检面板共用) =====
    // never=尚未检查 / running=正在检查 / ok=未发现异常 / issues=有待处理项 / incomplete=检查未完成
    const CHECK_STATE_TEXT = {
      never: '尚未检查', running: '正在检查', ok: '未发现异常',
      issues: '有待处理项', incomplete: '检查未完成',
    }

    function checkStatusInfo() {
      const st = getCheckStatus() || {};
      if (st.state) return st;
      if (getCheckRunning()) {
        return { state: 'running', text: '正在检查', running: getCheckRunning(),
                 suspicious: 0, todos: 0, last_checked_at: '' };
      }
      const rc = getLastCheckReport();
      if (!rc) return { state: 'never', text: '尚未检查', suspicious: 0, todos: 0,
                        last_checked_at: '' };
      const sus = (rc.suspicious || []).length, todo = (rc.todos || []).length;
      return { state: (sus + todo) ? 'issues' : 'ok',
               text: (sus + todo) ? '有待处理项' : '未发现异常',
               suspicious: sus, todos: todo, last_checked_at: rc.time || '' };
    }

    // 一行状态 + 对应动作; 报告/面板/健康条都用它, 避免三处各写一套文案。
    // scope='health': 健康条里体检结论单独带「体检」前缀与日期, 和左侧磁盘同步摘要区分开;
    // 尚未体检时也说「尚未体检」, 不与磁盘对账混成同一件事。
    function checkStatusLineHtml(scope = '') {
      const inHealthBar = scope === 'health';
      const st = checkStatusInfo();
      const when = st.last_checked_at ? ` · ${esc(st.last_checked_at)}` : '';
      const sus = Number(st.suspicious) || 0, todo = Number(st.todos) || 0;
      if (st.state === 'running') {
        return `<span class="lib-sync-line">⏳ 正在检查：${esc(checkStepTitle(st.running || getCheckRunning() || ''))}</span>`;
      }
      if (st.state === 'never') {
        return `<span class="lib-sync-line">🩺 ${inHealthBar ? '尚未体检' : '尚未检查'}</span>` +
          `<button class="btn accent" data-sync-action="startLibraryCheck">🔍 检查全部</button>`;
      }
      if (st.state === 'incomplete') {
        const failAt = st.failed_at ? ` · ${esc(st.failed_at)}` : '';
        const err = st.error ? ` · ${esc(st.error)}` : '';
        const last = st.last_checked_at ? ` · 上次完成 ${esc(st.last_checked_at)}` : '';
        return `<span class="lib-sync-line lib-sync-clickable" title="点击查看完整体检报告" data-sync-action="showSelfCheckReport">⚠ 检查未完成${failAt}${err}${last}</span>` +
          `<button class="btn ghost" data-sync-action="openCheckReport">📋 查看报告</button>`;
      }
      if (st.state === 'ok') {
        return `<span class="lib-sync-line health-ok">✓ ${inHealthBar ? '体检未发现异常' : '未发现异常'}${when}</span>` +
          `<button class="btn ghost" data-sync-action="openCheckReport">📋 查看报告</button>`;
      }
      return `<span class="lib-sync-line lib-sync-clickable" title="点击查看完整体检报告" data-sync-action="showSelfCheckReport">🩺 有待处理项 ${sus + todo}` +
        `（系统异常 ${sus} · 缺信息 ${todo}）${when}</span>` +
        `<button class="btn ghost" data-sync-action="openCheckReport">📋 查看报告</button>`;
    }

    let _healthToastAt = 0;

    // 正常态(无缺失/待确认/损坏等)不挂常驻条, 用一次轻提示代替。
    function showLightHealthToast(h) {
      const now = Date.now();
      if (now - _healthToastAt < 1500) return;
      _healthToastAt = now;
      const n = Number((h && h.scanned_images) || 0);
      let msg = `已与磁盘同步 · 扫描 ${n} 图`;
      try {
        if (checkStatusInfo().state === 'ok') msg += ' · 体检未发现异常';
      } catch (e) {}
      toast(msg, 'ok');
    }

    function paintLibHealth(flash = false) {
      const bar = $('#lib-health-hint');
      if (!bar) return;
      const h = _libHealth;
      const unavailable = !!_libUnavailable;
      const miss = (!unavailable && h && h.missing_ids) ? h.missing_ids.length : 0;
      const empty = (!unavailable && h && h.empty_dirs) ? h.empty_dirs.length : 0;
      const bad = (!unavailable && h && h.corrupt_files) ? h.corrupt_files.length : 0;
      const pend = (!unavailable && h)
        ? ((h.pending || []).length + (h.conflicts || []).length) : 0;
      const norm = (!unavailable && h && h.normalize_pending)
        ? h.normalize_pending.length : 0;
      const incomplete = !!(!unavailable && h && h.scan_incomplete);
      // 体检报告: 由本函数统一渲染, 每次同步/轮询重画都不会丢 —— 用户随时能点进去看明细
      const rc = getLastCheckReport();
      const susN = rc ? (rc.suspicious || []).length : 0;
      const todoN = rc ? (rc.todos || []).length : 0;
      const liveN = susN + todoN;
      // 一件待处理都没有(问题都解决了), 或用户点过「✕ 收起」→ 不再挂这条汇总。
      // (这条"上次体检：…"一直显示 —— 它是上次的快照, 现在: 解决完了自动消失,
      //  没解决但不想看也能收起; 下次真跑体检会重新显示。)
      const showReport = !!rc && liveN > 0 && !rc.bar_dismissed;
      // 第 5 项: 体检状态 (未发现异常 / 有待处理 / 检查未完成 / 检查中) 与磁盘健康分开算
      const cs = checkStatusInfo();
      const csIssue = ['running', 'issues', 'incomplete'].includes(cs.state);
      const csLine = (cs.state === 'issues' && rc && rc.bar_dismissed)
        ? '' : checkStatusLineHtml('health');
      // 正常态只亮一小会儿: 同步磁盘/刷新/整理文件夹等主动操作后 flash 一下, 8 秒后自动收起;
      // 周期轮询不重新点亮。有异常/体检报告/体检中则一直显示, 直到问题解决。
      const issue = !!(unavailable || miss || empty || bad || pend || norm || incomplete
                       || showReport || getCheckRunning() || csIssue);
      const tabActive = $('#tab-library').classList.contains('active');
      let visible;
      if (issue) {
        if (_healthOkTimer) { clearTimeout(_healthOkTimer); _healthOkTimer = null; }
        visible = tabActive;
      } else {
        // 正常态不再挂常驻健康条: 轻度结论用悬浮提示, 且不随切页重复弹出。
        if (_healthOkTimer) { clearTimeout(_healthOkTimer); _healthOkTimer = null; }
        visible = false;
        if (flash && tabActive && h) showLightHealthToast(h);
      }
      bar.style.display = visible ? '' : 'none';
      if (!visible) { bar.innerHTML = ''; return; }
      if (unavailable) {
        bar.innerHTML = `<span class="lib-sync-line">⚠ ${esc(_libUnavailableReason || '图库不可用：磁盘未连接或图库目录无法访问')}</span>`
          + `<span class="hint">缺失判定与清理已暂缓，磁盘恢复后重新同步即可。</span>`
          + `<button class="btn ghost" data-sync-action="manualSyncDisk">重试同步</button>`;
        return;
      }
      // 这里只报磁盘对账来源; 体检结论由 csLine 单独给出(带日期和「查看报告」),
      // 两项都正常时「未发现异常」只出现一次, 不再紧跟一枚重复的绿色徽标。
      bar.innerHTML = `<span class="lib-sync-line">🔄 已与磁盘同步 · 扫描 ${h ? h.scanned_images : 0} 图</span>` +
        (incomplete ? `<span class="lib-sync-line" title="这些目录/文件本次读不了，其中的作品暂不判缺失">⚠ 扫描不完整：${(h.unreadable_dirs || []).length} 项不可读 · 缺失判定已暂缓</span>` : '') +
        (miss ? `<button type="button" class="health-badge miss" title="点击查看具体是哪些作品" data-sync-action="showLibHealthDetail" data-value="missing">⚠ 文件缺失 ${miss}</button>` : '') +
        (pend ? `<button type="button" class="health-badge miss" title="点击查看多候选移动 / 同名不同内容" data-sync-action="showLibHealthDetail" data-value="pending">❓️ 待确认 ${pend}</button>` : '') +
        (norm ? `<button type="button" class="health-badge miss" title="点击预览并确认转为 PNG" data-sync-action="openNormalizePreview">🖼️ 可转为 PNG ${norm}</button>` : '') +
        (empty ? `<button type="button" class="health-badge empty" title="点击查看具体是哪些空文件夹" data-sync-action="showLibHealthDetail" data-value="empty">📁 空目录 ${empty}</button>` : '') +
        (bad ? `<button type="button" class="health-badge bad" title="点击查看具体是哪些损坏文件" data-sync-action="showLibHealthDetail" data-value="corrupt">💥 损坏 ${bad}</button>` : '') +
        (csLine || `<button class="btn ghost" data-sync-action="startLibraryCheck">🔍 检查全部</button>`) +
        (cs.state === 'issues' && rc && !rc.bar_dismissed
          ? `<button class="btn ghost icon-btn" title="收起这条提示（报告不删；下次检查会重新显示）" data-sync-action="dismissCheckBar">✕</button>` : '') +
        (miss ? `<button class="btn danger" data-sync-action="openMissingCleanup">🗑️ 清理缺失</button>` : '');
    }

    // 点击健康条徽标 → 看具体是哪些空文件夹 / 缺失作品 / 损坏文件 / 待确认项
    function showLibHealthDetail(kind) {
      const h = _libHealth || {};
      if (kind === 'pending') {
        const items = [
          ...((h.pending || []).map(x => ({
            label: '多候选移动',
            path: x.path || '',
            detail: (x.candidates || [])
              .map(c => `#${c.artwork_id} p${c.page}（${c.local_path || '无旧路径'}）`).join('、'),
          }))),
          ...((h.conflicts || []).map(x => ({
            label: '同名不同内容',
            path: x.path || '',
            detail: `已登记：${x.registered || '（无）'}（#${x.artwork_id} p${x.page}）`,
          }))),
        ];
        const rows = items.slice(0, 200).map(x =>
          `<li><b>${esc(x.label)}</b> <code>${esc(x.path)}</code><div class="hint">${esc(x.detail)}</div></li>`
        ).join('');
        openLibModal('❓️ 待确认明细', `<div class="lib-health-detail">
            <div class="hint">这些文件能对上多个候选或与已登记内容冲突，无法自动确定归属；自动对账不会改动它们。共 <b>${items.length}</b> 项。</div>
            ${items.length ? `<ul>${rows}</ul>` : '<div class="hint">当前没有待确认项。</div>'}
          </div>`, { lg: true });
        return;
      }
      const map = {
        empty: {
          title: '📁 空目录明细',
          note: '这些文件夹里已经没有任何图片。清理统一走整理预览：只删真正空的目录，含 PSD/TXT/隐藏文件的目录会保留。',
          items: h.empty_dirs || [],
          type: 'path',
          action: '<button class="btn danger" data-sync-action="openTidyPreview">🧹 打开整理预览</button>',
        },
        missing: {
          title: '⚠ 文件缺失明细',
          note: '数据库里有下载记录，但磁盘上的图片文件已经不存在。清理前会先预览并勾选具体作品。',
          items: h.missing_ids || [],
          type: 'id',
          action: '<button class="btn danger" data-sync-action="openMissingCleanup">🗑️ 预览并清理缺失</button>',
        },
        corrupt: {
          title: '💥 损坏文件明细',
          note: '文件还在，但无法正常打开。可到「🩺 体检」里用「重下修复」处理。',
          items: h.corrupt_files || [],
          type: 'path',
          action: '',
        },
      };
      const cfg = map[kind];
      if (!cfg) return;
      const arr = cfg.items;
      const rows = arr.slice(0, 200).map(x => {
        const v = String(x);
        if (cfg.type === 'id') {
          return `<li><span class="id-chip" title="点击跳到图库定位这个作品" data-sync-action="libFocusArtwork" data-value="${esc(v)}">#${esc(v)}</span><span class="hint">磁盘文件已丢失</span></li>`;
        }
        return `<li><code>${esc(v)}</code><button class="btn ghost mini" title="在资源管理器中打开" data-sync-action="openHealthPath" data-value="${esc(v)}">📂 打开</button></li>`;
      }).join('');
      const more = arr.length > 200 ? `<div class="hint">…其余 ${arr.length - 200} 项从略</div>` : '';
      openLibModal(cfg.title, `<div class="lib-health-detail">
          <div class="hint">${cfg.note} 共 <b>${arr.length}</b> 项。</div>
          ${arr.length ? `<ul>${rows}</ul>${more}` : '<div class="hint">当前没有这类问题。</div>'}
          ${arr.length && cfg.action ? `<div class="btn-row">${cfg.action}</div>` : ''}
        </div>`, { lg: true });
    }

    async function openHealthPath(p) {
      try {
        await api('/api/library/open-folder', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: p }),
        });
      } catch (e) { toast('打开失败: ' + e.message, 'err'); }
    }

    // 收起图库顶部那条体检汇总 (落盘记住; 下次真跑体检自动恢复)
    async function dismissCheckBar() {
      try {
        await api('/api/library/check-report/dismiss', { method: 'POST' });
        if (getLastCheckReport()) getLastCheckReport().bar_dismissed = '1';
        paintLibHealth();
        toast('已收起这条提示（报告还在「🩺 体检」里，下次体检会自动重新显示）', 'ok');
      } catch (e) { toast('收起失败: ' + e.message, 'err'); }
    }

    // 同步磁盘索引结果: 分别展示新增/重连/缺失/待确认/失败, 缺失进入勾选清理
    function showSyncResult() {
      const r = _libHealth || {};
      const miss = (r.missing_ids || []).length;
      const pend = (r.pending || []).length + (r.conflicts || []).length;
      const norm = (r.normalize_pending || []).length;
      const unread = (r.unreadable_dirs || []).length;
      const writeSkip = r.write_skipped || '';
      const autoN = Number(r.auto_png_converted) || 0;
      const autoErr = (r.auto_png_errors || []);
      const autoBad = autoErr.length ? `自动转换失败 ${autoErr.length} 张（${esc(autoErr[0].reason || '原因未知')}）` : '';
      const cell = (n, label) => `<div><b style="font-size:18px">${n}</b><div class="hint">${label}</div></div>`;
      const pendRows = [
        ...((r.pending || []).map(x => `<li><b>多候选移动</b> <code>${esc(x.path)}</code>` +
          `<div class="hint">${esc((x.candidates || []).map(c => `#${c.artwork_id} p${c.page}`).join('、'))}</div></li>`)),
        ...((r.conflicts || []).map(x => `<li><b>同名不同内容</b> <code>${esc(x.path)}</code>` +
          `<div class="hint">已登记：${esc(x.registered || '（无）')}</div></li>`)),
      ].join('');
      openLibModal('🔄 同步磁盘索引结果', `
        <div class="hint">${r.scan_incomplete
          ? '⚠ 本次扫描不完整：有目录/文件读不了，相应范围的缺失判定已暂缓。'
          : '✓ 扫描完整。'}</div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(90px,1fr));gap:8px;margin:12px 0;text-align:center">
          ${cell(r.new_pages_linked || 0, '新增')}
          ${cell(r.pages_relinked || 0, '重新关联')}
          ${cell(miss, '缺失')}
          ${cell(norm, '可转 PNG')}
          ${cell(pend, '待确认')}
          ${cell(writeSkip ? 1 : 0, '写库失败')}
        </div>
        ${writeSkip ? `<div class="hint">⚠ 写库被跳过：${esc(writeSkip)}（本次只完成了读取与对账）</div>` : ''}
        ${unread ? `<div class="hint">不可读 ${unread} 项：<code>${esc((r.unreadable_dirs || []).slice(0, 8).join('、'))}</code></div>` : ''}
        ${autoN || autoBad ? `<div class="hint" style="margin-top:10px">${autoN ? `本次同步已自动转为 PNG ${autoN} 张。` : ''}${autoBad ? `<span class="err-text">${autoBad}</span>` : ''}</div>` : ''}
        ${norm ? `<div class="hint" style="margin-top:10px">以下为可手动转为 PNG 的图片（确认后才会转换）：</div><ul>${(r.normalize_pending || []).map(x => `<li><b>${x.conflict ? '同页已有 PNG' : '可转为 PNG'}</b> <code>${esc(x.path || '')}</code><div class="hint">${x.conflict ? '图库当前使用：' + esc(x.registered || '（无）') + ' · 磁盘另有一份' : '当前格式 ' + esc(String(x.format || '').toUpperCase())}</div></li>`).join('')}</ul>
          <div class="btn-row"><button class="btn accent" data-sync-action="openNormalizePreview" data-close="1">预览并转为 PNG（${norm}）</button></div>` : ''}
        ${pend ? `<div class="hint" style="margin-top:10px">待确认（自动对账不会改动这些条目）：</div><ul>${pendRows}</ul>` : ''}
        ${miss ? `<div class="btn-row"><button class="btn danger" data-sync-action="openMissingCleanup" data-close="1">预览并清理缺失（${miss}）</button></div>` : ''}
        <div class="hint" style="margin-top:10px">扫描 ${r.scanned_images || 0} 张图片 · 库内作品 ${r.db_artwork_count || 0} 个</div>
      `, { lg: true });
    }

    // 手动入口: 复用智能刷新的后台进度条与失败重试; 结果保留「查看同步结果」
    function manualSyncDisk() {
      return runRefreshJob('disk', { type: 'disk', label: '磁盘索引' }, true);
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      // 手动同步复用智能刷新的后台进度条: 阶段/计数/失败重试与自动核对一致
      $('#lib-sync-btn').addEventListener('click', () => manualSyncDisk());
      document.addEventListener('click', event => {
        const button = event.target.closest('[data-sync-action]');
        if (!button || button.disabled) return;
        const d = button.dataset;
        if (d.close) closeLibModal();
        switch (d.syncAction) {
          case 'startLibraryCheck': return startLibraryCheck();
          case 'showSelfCheckReport': return showSelfCheckReport();
          case 'openCheckReport': return openCheckReport();
          case 'manualSyncDisk': return manualSyncDisk();
          case 'showLibHealthDetail': return showLibHealthDetail(d.value);
          case 'showSyncResult': return showSyncResult();
          case 'openNormalizePreview': return openNormalizePreview();
          case 'dismissCheckBar': return dismissCheckBar();
          case 'openMissingCleanup': return openMissingCleanup();
          case 'openTidyPreview': return openTidyPreview();
          case 'libFocusArtwork': return libFocusArtwork(d.value);
          case 'openHealthPath': return openHealthPath(d.value);
        }
      });
      // 停留图库时每15秒轻量对账，进入图库仍全扫
      setInterval(() => {
        const libTab = $('#tab-library');
        if (libTab && libTab.classList.contains('active')) { libSync(false, true); loadStats(); }
      }, 15000);
    }

    return { bind, libSync, requestDiskSync, syncError, getSyncResult: () => _libHealth,
      checkStatusInfo, checkStatusLineHtml, paintLibHealth, CHECK_STATE_TEXT, HEALTH_OK_SHOW_MS,
      openFolder, manualSyncDisk, showSyncResult };
  }

  window.VixiqLibrarySync = { create };
})();
