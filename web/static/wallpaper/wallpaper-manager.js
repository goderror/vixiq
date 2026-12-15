(function () {
  'use strict';

  function create({
    $, api, esc, toast, opFetchJson, getSafemode, getState, setData, wallLibraryEntries,
    wallFilesPaint, safemodeSettlePending, WF_SCAN, wallFilesPoll,
  }) {
    function wallOptions(el, options) {
      const previous = el.value;
      el.innerHTML = options;
      el.value = previous;
      if (el.selectedIndex < 0) el.value = '';
    }

    async function wallFilesLoad() {
      const { WFA, WF_SEL, WF_LIB_SEL } = getState();
      const seq = ++WFA.loading;
      const modeAt = getSafemode();   // 切换安全模式后, 旧模式发起的回包一律丢弃
      try {
        // compact=1: 壁纸页只要一份完整列表 (含缺失/根外条目); 默认无参数仍保留旧的两字段契约
        const [d, groups] = await Promise.all([
          api('/api/wallpaper/files?compact=1'),
          api('/api/wallpaper/groups'),
        ]);
        if (seq !== WFA.loading || modeAt !== getSafemode()) return;
        if (!d?.ok || !groups?.ok) throw new Error(d?.error || groups?.msg || '读取失败');
        setData(d); WFA.groups = groups.items || [];
        const libEntries = wallLibraryEntries(d);
        const aliveFiles = new Set((d.items || []).map(x => x.name));
        [...WF_SEL].forEach(n => { if (!aliveFiles.has(n)) WF_SEL.delete(n); });
        const aliveLibs = new Set(libEntries.map(x => x.entry_id));
        [...WF_LIB_SEL].forEach(id => { if (!aliveLibs.has(id)) WF_LIB_SEL.delete(id); });
        const groupCount = id => [...(d.items || []), ...libEntries]
          .filter(x => x.group_id === id).length;
        const works = new Map();
        const addWork = x => {
          if (!x.artwork_id) return;
          const w = works.get(x.artwork_id) || {
            title: x.owner_title || x.title,
            author_name: x.owner_author_name || x.author_name || '',
            n: 0,
          };
          w.n++;
          works.set(x.artwork_id, w);
        };
        d.items.forEach(addWork);
        libEntries.forEach(addWork);
        const prevWork = $('#wf-work-filter').value;
        const prevGroup = $('#wf-group-filter').value;
        wallOptions($('#wf-work-filter'), '<option value="">全部</option>' + [...works].map(([id, w]) =>
          `<option value="${esc(id)}">${esc(w.title || id)} · #${esc(id)} · ${esc(w.author_name || '未知作者')} · ${w.n} 张</option>`).join(''));
        wallOptions($('#wf-group-filter'), '<option value="">全部</option><option value="none">未分组</option>' + WFA.groups.map(g =>
          `<option value="${g.id}">${esc(g.name)} · ${groupCount(g.id)} 项</option>`).join(''));
        if (prevWork && $('#wf-work-filter').value !== prevWork) {
          toast('作品筛选已失效，已恢复全部作品', 'info');
        }
        if (prevGroup && $('#wf-group-filter').value !== prevGroup) {
          toast('分组筛选已失效，已恢复全部分组', 'info');
        }
        wallFilesPaint();
        // 启用态的分级已经到手: 结束「先占位」过渡并恢复当前卡片/预览
        if (typeof safemodeSettlePending === 'function') safemodeSettlePending();
        // 旧索引身份令牌正在后台补齐: 复用现有扫描进度轮询, 完成后会自动重载列表
        if (d.identity_upgrade && WF_SCAN.status !== 'scanning') wallFilesPoll();
        // 图库原图后台补登记: 完成后自动合并同一版本列表, 不打断筛选/页码/滚动/选区
        if (d.library_backfill) wallLibBackfillPoll();
      } catch (e) { if (seq === WFA.loading && modeAt === getSafemode()) $('#wf-result').innerHTML = `<div class="hint err-text">${esc(e.message)}</div>`; }
    }

    // 轮询后台补登记状态 (轻量)。完成后不立即合并: 用户正在编辑或详情弹窗未关时
    // 保持待合并, 直到弹窗关闭且操作空闲才更新列表, 保留筛选/页码/滚动/选区。
    let _wfLibBackfillTimer = null;
    let _wfLibMergePending = false;
    let _wfLibMergeRetry = null;

    function _wallModalVisible() {
      const m = $('#lib-modal');
      return !!m && m.style.display && m.style.display !== 'none';
    }

    function wallMergeAfterBackground() {
      _wfLibMergePending = true;
      wallLibMergeTick();
    }

    function wallLibMergeTick() {
      if (!_wfLibMergePending) return;
      if (getState().WFA.busy || _wallModalVisible()) {
        if (!_wfLibMergeRetry) {
          _wfLibMergeRetry = setTimeout(() => {
            _wfLibMergeRetry = null;
            wallLibMergeTick();
          }, 700);
        }
        return;
      }
      _wfLibMergePending = false;
      wallFilesLoad();
    }

    function wallLibBackfillPoll() {
      if (_wfLibBackfillTimer) return;
      let reading = false;
      _wfLibBackfillTimer = setInterval(async () => {
        if (reading) return;
        reading = true;
        let s = null;
        try { s = await opFetchJson('/api/wallpaper/files/scan/status', 15000); }
        catch (e) { return; }
        finally { reading = false; }
        if (!s || typeof s !== 'object' || s.library_backfill) return;
        clearInterval(_wfLibBackfillTimer); _wfLibBackfillTimer = null;
        wallMergeAfterBackground();
      }, 1500);
    }

    return { wallFilesLoad, wallMergeAfterBackground };
  }

  window.VixiqWallpaperManager = { create };
})();
