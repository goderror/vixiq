(function () {
  'use strict';

  function create({
    shared, api, wallSelectionStats, wallEntryKey, esc, fmtSize, closeLibModal,
    openLibModal,
  }) {
    async function wallPost(url, data) {
      const r = await api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
      if (!r || (r.ok !== true && r.status !== 'ok')) throw new Error(r?.msg || r?.error || '操作失败');
      return r;
    }

    const WALL_TARGET_LIMIT = 5000;

    // 确认、请求、回执共用的稳定目标: 实体含目录/路径/大小/时间/对象/内容; 虚拟含条目身份。
    function wallStableTargets(files) {
      const dir = shared.WFD?.dir || '';
      return (files || []).map(f => ({
        entry_id: 'file:' + f.name,
        kind: 'file',
        name: f.name,
        dir: f.dir || dir,
        path: f.path || '',
        size: f.size,
        mtime_ns: f.mtime_ns,
        file_id: f.file_id,
        md5: f.md5 || '',
      }));
    }

    function wallStableEntryTargets(entries) {
      const dir = shared.WFD?.dir || '';
      return (entries || []).map(f => f.kind === 'library'
        ? {
          entry_id: f.entry_id, kind: 'library', name: f.name,
          source_key: f.source_key || '',
          source_artwork_id: f.source_artwork_id || '',
          source_page_num: f.source_page_num,
          revision: f.revision,
        }
        : wallStableTargets([f])[0] || { entry_id: 'file:' + f.name, kind: 'file', name: f.name, dir });
    }

    function wallTargetManifest(entries) {
      const stats = wallSelectionStats();
      const rows = (entries || []).map((f, i) => {
        const key = wallEntryKey(f);
        const tag = stats.visibleKeys.has(key) ? '本页'
          : stats.resultKeys.has(key) ? '其他页' : '筛选外';
        const kind = f.kind === 'library' ? '图库原图' : '壁纸夹文件';
        return `<div><span>${i + 1}. ${esc(f.name)}`
          + `${f.current ? ' · 当前桌面' : ''}</span>`
          + `<small>${kind} · ${tag} · ${fmtSize(f.size)}</small></div>`;
      }).join('');
      const outside = (entries || []).filter(f => !stats.visibleKeys.has(wallEntryKey(f))).length;
      const libs = (entries || []).filter(f => f.kind === 'library').length;
      return `<div class="wf-target-list" style="max-height:46vh;overflow:auto">${rows}</div>`
        + `<p class="hint">本次目标 ${(entries || []).length} 项`
        + (libs ? `，其中 ${libs} 项为图库原图（只改壁纸记录）` : '')
        + (outside ? `，其中 ${outside} 项在其他页或不符合当前筛选` : '')
        + '；以上为全部名单。</p>';
    }

    async function wallPrepareEntries(entries) {
      // 原图引用按条目 ID 核对，壁纸夹文件按文件名核对。
      if (!Array.isArray(entries) || !entries.length || entries.length > WALL_TARGET_LIMIT ||
          entries.some(f => !f || (f.kind === 'library'
            ? typeof f.entry_id !== 'string' || !/^lib:.+/.test(f.entry_id)
            : typeof f.name !== 'string' || !f.name))) {
        throw new Error('壁纸目标无效，请重新选择');
      }
      const ids = entries.map(wallEntryKey);
      if (new Set(ids).size !== ids.length) throw new Error('壁纸目标无效，请重新选择');
      const base = wallStableEntryTargets(entries);
      const { targets } = await wallPost('/api/wallpaper/entries/prepare', {
        wall_dir: shared.WFD?.dir || '', entry_ids: ids, targets: base,
      });
      // 未拿到完整、匹配的服务端身份时，不能用本地列表快照继续提交。
      if (!Array.isArray(targets) || targets.length !== ids.length ||
          ids.some((id, i) => {
            const t = targets[i];
            if (!t || t.entry_id !== id || t.kind !== base[i].kind) return true;
            return t.kind === 'file'
              ? typeof t.content_md5 !== 'string' || !t.content_md5.trim()
              : !Number.isInteger(t.revision) || t.revision < 0;
          })) {
        throw new Error('壁纸目标核对失败，请刷新后重试');
      }
      return targets;
    }

    function wallConfirmTargets(files, title, okText) {
      return new Promise(resolve => {
        let done = false;
        const finish = (v) => {
          if (done) return;
          done = true;
          try { closeLibModal(); } catch (e) {}
          resolve(v);
        };
        openLibModal(title,
          `<p class="hint">请核对全部目标；确认、提交和回执使用同一份清单。</p>`
          + wallTargetManifest(files)
          + `<div class="modal-actions">`
          + `<button class="btn ghost" id="wf-target-cancel">取消</button>`
          + `<button class="btn danger" id="wf-target-ok">${esc(okText)}</button></div>`,
          { lg: true });
        const ok = document.getElementById('wf-target-ok');
        if (ok) ok.onclick = () => finish(true);
        const cancel = document.getElementById('wf-target-cancel');
        if (cancel) cancel.onclick = () => finish(false);
        const mask = document.getElementById('lib-modal');
        if (mask && mask.style.display !== 'none') {
          const obs = new MutationObserver(() => {
            if (mask.style.display === 'none') {
              obs.disconnect();
              if (!done) { done = true; resolve(false); }
            }
          });
          obs.observe(mask, { attributes: true, attributeFilter: ['style'] });
        }
      });
    }

    return {
      wallPost, WALL_TARGET_LIMIT, wallTargetManifest, wallPrepareEntries, wallConfirmTargets,
    };
  }

  window.VixiqWallpaperTargets = { create };
})();
