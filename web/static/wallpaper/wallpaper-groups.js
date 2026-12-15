(function () {
  'use strict';

  function create({
    shared, opModalSame, wallEntryKey, esc, wallPrepareEntries, toast, closeLibModal,
    fmtSize, wallError, wallPost, wallFilesLoad, loadTrashBadge, wallModal, opModalSeq,
    rememberModalFocus, $, runWithProgress,
  }) {
    const { WFA } = shared;

    // ---- 批量分组: 同步会话锁 + 首击轻量表单 + 后台 prepare ----
    // 会话号只认当前弹窗; 取消/离开或新会话会让迟到 prepare 回包失效。
    function wallGroupDropIfClosed() {
      const s = WFA.groupSession;
      if (s && !s.cancelled && !opModalSame(s.modalSeq)) {
        s.cancelled = true;
        WFA.groupSession = null;
      }
    }

    function wallGroupSessionValid(session) {
      return !!(session && !session.cancelled && WFA.groupSession === session
        && opModalSame(session.modalSeq));
    }

    function wallGroupSetState(session, text, isError) {
      const el = document.getElementById('wf-group-state');
      if (!el) return;
      el.textContent = text;
      el.classList.toggle('err-text', !!isError);
      el.setAttribute('aria-busy', session.state === 'preparing' ? 'true' : 'false');
    }

    function wallGroupSyncSave(session) {
      const btn = document.getElementById('wf-save');
      if (!btn) return;
      const sel = document.getElementById('wf-edit-group');
      const valid = session.state === 'ready' && !!session.stable
        && sel && sel.value !== '__mixed__';
      btn.disabled = !valid;
      btn.textContent = session.state === 'saving' ? '写入中…' : '保存';
    }

    function wallGroupTargetStats(entries) {
      const resultKeys = new Set((WFA.results || []).map(wallEntryKey));
      const visibleKeys = new Set((WFA.visible || []).map(wallEntryKey));
      let inPage = 0, otherPage = 0, outFilter = 0;
      (entries || []).forEach(f => {
        const key = wallEntryKey(f);
        if (visibleKeys.has(key)) inPage++;
        else if (resultKeys.has(key)) otherPage++;
        else outFilter++;
      });
      return { inPage, otherPage, outFilter };
    }

    function wallGroupSummaryText(entries) {
      const stats = wallGroupTargetStats(entries);
      const total = (entries || []).length;
      const libs = (entries || []).filter(f => f.kind === 'library').length;
      return `本次 ${total} 项：壁纸夹文件 ${total - libs} 个 · 图库原图 ${libs} 个；`
        + `本页 ${stats.inPage} · 其他页 ${stats.otherPage} · 筛选外 ${stats.outFilter}`;
    }

    function wallGroupFormHtml(session, mixed, selected) {
      const total = session.entries.size;
      const entries = [...session.entries.values()];
      const stats = wallGroupTargetStats(entries);
      const opts = WFA.groups.map(g => `<option value="${g.id}"`
        + `${String(g.id) === selected ? ' selected' : ''}>${esc(g.name)}</option>`).join('');
      return `<div class="hint" id="wf-group-summary">${esc(wallGroupSummaryText(entries))}</div>
        <label class="wf-form-row">目标分组<select id="wf-edit-group" aria-label="目标分组">
          ${mixed ? '<option value="__mixed__" selected>多个分组，请选择</option>' : ''}
          <option value=""${selected === '' ? ' selected' : ''}>未分组</option>${opts}
        </select></label>
        <p id="wf-group-state" class="hint" aria-live="polite" aria-busy="true">正在核对 ${total} 项目标…</p>
        <div id="wf-group-targets" hidden></div>
        <div class="modal-actions" style="flex-wrap:wrap">
          <button type="button" class="btn ghost" data-wf-command="wallGroupCancel">取消</button>
          <button type="button" class="btn" id="wf-group-retry" hidden data-wf-command="wallGroupRetry">重试核对</button>
          ${stats.outFilter ? '<button type="button" class="btn ghost" id="wf-group-only-filtered" data-wf-command="wallGroupOnlyFiltered">仅处理当前筛选结果</button>' : ''}
          <button type="button" class="btn" id="wf-group-view" data-wf-command="wallGroupToggleTargets">查看全部目标</button>
          <button type="button" id="wf-save" class="btn accent" disabled>保存</button>
        </div>`;
    }

    async function wallGroupPrepare(session) {
      if (!wallGroupSessionValid(session)) return;
      const attempt = ++session.attempt;
      session.state = 'preparing';
      session.stable = null;
      session.error = '';
      const retry = document.getElementById('wf-group-retry');
      if (retry) retry.hidden = true;
      wallGroupSetState(session, `正在核对 ${session.entries.size} 项目标…`);
      wallGroupSyncSave(session);
      try {
        const stable = await wallPrepareEntries([...session.entries.values()]);
        if (!wallGroupSessionValid(session) || session.attempt !== attempt) return;
        session.stable = stable;
        session.state = 'ready';
        wallGroupSetState(session, `目标已核对：${stable.length} 项。保存时只写入一次。`);
      } catch (e) {
        if (!wallGroupSessionValid(session) || session.attempt !== attempt) return;
        session.state = 'error';
        session.error = e.message || String(e);
        wallGroupSetState(session,
          `核对失败：${session.error}；选择已保留，可重试核对。`, true);
        if (retry) retry.hidden = false;
      }
      wallGroupSyncSave(session);
    }

    function wallGroupRetry() {
      const s = WFA.groupSession;
      if (!s || s.state === 'saving' || WFA.busy) return;
      s.id = ++WFA.groupSeq;
      s.state = 'preparing';
      s.stable = null;
      wallGroupPrepare(s);
    }

    function wallGroupCancel() {
      const s = WFA.groupSession;
      if (s && (s.state === 'saving' || WFA.busy)) {
        toast('正在写入分组，请等待完成', 'info');
        return;
      }
      if (s) s.cancelled = true;
      WFA.groupSession = null;
      ++WFA.workSeq;
      closeLibModal();
    }

    function wallGroupTargetsPage(page) {
      const s = WFA.groupSession;
      const box = document.getElementById('wf-group-targets');
      if (!s || !box) return;
      const all = [...s.entries.values()];
      const per = 100;
      const pages = Math.max(1, Math.ceil(all.length / per));
      const p = Math.min(Math.max(1, page | 0), pages);
      const resultKeys = new Set((WFA.results || []).map(wallEntryKey));
      const visibleKeys = new Set((WFA.visible || []).map(wallEntryKey));
      const rows = all.slice((p - 1) * per, p * per).map((f, i) => {
        const key = wallEntryKey(f);
        const tag = visibleKeys.has(key) ? '本页'
          : resultKeys.has(key) ? '其他页' : '筛选外';
        const kind = f.kind === 'library' ? '图库原图' : '壁纸夹文件';
        return `<div><span>${(p - 1) * per + i + 1}. ${esc(f.name)}`
          + `${f.current ? ' · 当前桌面' : ''}</span>`
          + `<small>${kind} · ${tag} · ${fmtSize(f.size)}</small></div>`;
      }).join('');
      box.innerHTML = `<div class="wf-target-list">${rows}</div>
        <div class="hint" style="display:flex;gap:8px;align-items:center;justify-content:center">
          <button type="button" class="btn" data-wf-command="wallGroupTargetsPage" data-wf-arg="${p - 1}"${p <= 1 ? ' disabled' : ''}>上一页</button>
          <span>第 ${p}/${pages} 页 · 共 ${all.length} 项</span>
          <button type="button" class="btn" data-wf-command="wallGroupTargetsPage" data-wf-arg="${p + 1}"${p >= pages ? ' disabled' : ''}>下一页</button>
        </div>`;
    }

    function wallGroupToggleTargets() {
      const box = document.getElementById('wf-group-targets');
      const btn = document.getElementById('wf-group-view');
      if (!box) return;
      const show = box.hidden;
      box.hidden = !show;
      if (btn) btn.textContent = show ? '收起目标名单' : '查看全部目标';
      if (show) wallGroupTargetsPage(1);
    }

    async function wallGroupSave(session) {
      if (!wallGroupSessionValid(session) || WFA.busy || session.state === 'saving') return;
      if (session.state !== 'ready' || !session.stable) {
        wallError(new Error('目标尚未核对完成，请先重试核对'));
        return;
      }
      const sel = document.getElementById('wf-edit-group');
      if (!sel || sel.value === '__mixed__') {
        wallError(new Error('请选择目标分组'));
        return;
      }
      const gid = sel.value ? Number(sel.value) : null;
      const mask = document.getElementById('lib-modal');
      session.state = 'saving';
      wallGroupSetState(session, '准备完成，正在写入分组…');
      wallGroupSyncSave(session);
      WFA.busy = true;
      if (mask) mask.dataset.wallBusy = '1';
      try {
        const ctl = await runWithProgress({
          key: 'wall-group-save', host: '#wf-modal-progress',
          label: '移动壁纸分组', unit: '项',
          scanText: '正在写入分组…',
          request: {
            run: () => wallPost('/api/wallpaper/entries/edit', {
              entry_ids: session.keys, targets: session.stable,
              wall_dir: session.wallDir, group_id: gid }),
            timeout: 180000,
          },
          onDone: () => {},
          onError: () => {},
        });
        const r = ctl && ctl.result;
        if (!r) throw new Error((ctl && ctl.error) || '写入分组失败');
        session.cancelled = true;
        if (WFA.groupSession === session) WFA.groupSession = null;
        ++WFA.workSeq;
        if (mask) delete mask.dataset.wallBusy;
        WFA.busy = false;
        // 写入期间若用户已开别的弹窗, 只收尾本会话, 不关闭别人的弹窗
        if (opModalSame(session.modalSeq)) closeLibModal();
        await wallFilesLoad();
        loadTrashBadge();
        toast(`已移动 ${session.entries.size} 项壁纸到${gid ? '分组' : '未分组'}`, 'ok');
      } catch (e) {
        session.state = 'error';
        session.stable = null;
        if (opModalSame(session.modalSeq)) {
          wallGroupSetState(session, `写入失败：${e.message}；请重试核对后再保存。`, true);
          const retry = document.getElementById('wf-group-retry');
          if (retry) retry.hidden = false;
          wallError(e);
        } else {
          toast('壁纸分组写入失败: ' + (e.message || String(e)), 'err');
        }
      } finally {
        if (mask) delete mask.dataset.wallBusy;
        WFA.busy = false;
        if (WFA.groupSession === session && opModalSame(session.modalSeq)) {
          wallGroupSyncSave(session);
        }
      }
    }

    function wallGroupBatch(entries, returnFocusId) {
      wallGroupDropIfClosed();
      if (WFA.groupSession && !WFA.groupSession.cancelled) {
        const sel = document.getElementById('wf-edit-group');
        (sel || document.getElementById('wf-save'))?.focus();
        return;
      }
      const entriesMap = new Map();
      entries.forEach(f => entriesMap.set(wallEntryKey(f), f));
      const session = {
        id: ++WFA.groupSeq, keys: [...entriesMap.keys()], entries: entriesMap,
        wallDir: shared.WFD?.dir || '', state: 'preparing', stable: null,
        modalSeq: 0, attempt: 0, cancelled: false, error: '',
      };
      WFA.groupSession = session;
      const groupIds = [...new Set([...entriesMap.values()]
        .map(f => f.group_id == null ? '' : String(f.group_id)))];
      const mixed = entriesMap.size > 1 && groupIds.length > 1;
      let selected = mixed ? '__mixed__' : (groupIds[0] || '');
      if (!mixed && selected && !WFA.groups.some(g => String(g.id) === selected)) {
        selected = '';
      }
      wallModal(`移动 ${entriesMap.size} 项壁纸到分组`,
        wallGroupFormHtml(session, mixed, selected));
      // 菜单项关闭后不可见，须在 wallModal 后记录可见入口
      if (returnFocusId) rememberModalFocus(null, returnFocusId);
      session.modalSeq = opModalSeq();
      const sel = document.getElementById('wf-edit-group');
      if (sel) {
        sel.value = selected;
        sel.addEventListener('change', () => wallGroupSyncSave(session));
      }
      wallGroupSyncSave(session);
      const save = document.getElementById('wf-save');
      if (save) save.onclick = () => wallGroupSave(session);
      wallGroupPrepare(session);
    }


    // 普通批量分组仍可处理跨页/筛选外选择; 这里只把会话目标收窄到当前筛选结果。
    function wallGroupOnlyFiltered() {
      const s = WFA.groupSession;
      if (!s || s.cancelled || s.state === 'saving' || WFA.busy) return;
      const resultKeys = new Set((WFA.results || []).map(wallEntryKey));
      const kept = [...s.entries.entries()].filter(([k]) => resultKeys.has(k));
      if (kept.length === s.entries.size) {
        toast('当前目标都在筛选结果内', 'info');
        return;
      }
      if (!kept.length) {
        toast('当前筛选没有可处理的目标', 'info');
        return;
      }
      s.entries = new Map(kept);
      s.keys = kept.map(([k]) => k);
      // 取消在途核对: 旧回包按 attempt 丢弃, 再按新目标重新准备
      s.attempt++;
      s.stable = null;
      s.error = '';
      const onlyBtn = document.getElementById('wf-group-only-filtered');
      if (onlyBtn) onlyBtn.remove();
      const title = document.getElementById('lib-modal-title');
      if (title) title.textContent = `移动 ${s.entries.size} 项壁纸到分组`;
      const summary = document.getElementById('wf-group-summary');
      if (summary) summary.textContent = wallGroupSummaryText([...s.entries.values()]);
      const sel = document.getElementById('wf-edit-group');
      const groupIds = [...new Set([...s.entries.values()]
        .map(f => f.group_id == null ? '' : String(f.group_id)))];
      if (sel && sel.value === '__mixed__' && groupIds.length === 1
          && (!groupIds[0] || WFA.groups.some(g => String(g.id) === groupIds[0]))) {
        sel.value = groupIds[0];
      }
      const box = document.getElementById('wf-group-targets');
      if (box && !box.hidden) wallGroupTargetsPage(1);
      wallGroupPrepare(s);
    }

    async function wallGroupsManage() {
      if (WFA.busy) return;
      wallModal('管理自定义分组', `<p>分组独立于所属作品；删除分组只解除分组关系。</p><div class="wf-group-editor">${WFA.groups.map(g =>
        `<div><input data-group-name="${g.id}" value="${esc(g.name)}" aria-label="分组名"><button class="btn" data-group-save="${g.id}">改名</button><button class="btn danger" data-group-delete="${g.id}">删除</button></div>`).join('')}</div>
        <div class="wf-group-create"><input id="wf-new-group" placeholder="新分组名称"><button class="btn accent" id="wf-create-group">新建分组</button></div>`);
      // 菜单项已收起，关闭分组管理时把焦点还给工具按钮。
      rememberModalFocus(null, 'wf-tools-btn');
      const save = async (url, data) => {
        if (WFA.busy) return;
        WFA.busy = true;
        try { await wallPost(url, data); await wallFilesLoad(); WFA.busy = false; wallGroupsManage(); } catch (e) { wallError(e); } finally { WFA.busy = false; }
      };
      $('#wf-create-group').onclick = () => save('/api/wallpaper/groups/save', { name: $('#wf-new-group').value });
      $('#wf-modal-content').addEventListener('click', e => {
        const s = e.target.closest('[data-group-save]'), d = e.target.closest('[data-group-delete]');
        if (s) save('/api/wallpaper/groups/save', { id: Number(s.dataset.groupSave), name: $(`input[data-group-name="${s.dataset.groupSave}"]`).value });
        if (d && confirm('删除该分组？组内壁纸改为未分组。')) save('/api/wallpaper/groups/delete', { id: Number(d.dataset.groupDelete) });
      });
    }

    return {
      wallGroupDropIfClosed, wallGroupRetry, wallGroupCancel, wallGroupTargetsPage,
      wallGroupToggleTargets, wallGroupBatch, wallGroupOnlyFiltered, wallGroupsManage,
    };
  }

  window.VixiqWallpaperGroups = { create };
})();
