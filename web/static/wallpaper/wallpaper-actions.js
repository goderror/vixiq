(function () {
  'use strict';

  function create({
    shared, wallGroupDropIfClosed, wallSelectedKeys, WALL_TARGET_LIMIT, toast,
    wallEntryIndex, wallGroupBatch, closeLibModal, wallLibraryPreview, wallFilesPreview,
    switchTab, $, loadLibrary, openWallCrop, wallFullUrl, wallPrepareEntries, wallPost,
    wallSelectionStats, wallConfirmTargets, wallFilesLoad, wallModal, wallTargetManifest,
    esc, safeThumb, wallFooter, $$, wallBindSave, wallpaperDesktop, wallRefresh, api,
    wallError, wallUnselectEntry, wallEntryKey, runWithProgress,
  }) {
    const { WFA, WF_SEL } = shared;

    async function wallAction(action, explicit, returnFocusId) {
      if (WFA.busy) return;
      wallGroupDropIfClosed();
      const requested = explicit && explicit.length ? explicit : wallSelectedKeys();
      if (action === 'group') {
        if (WFA.groupSession && !WFA.groupSession.cancelled) {
          (document.getElementById('wf-edit-group')
            || document.getElementById('wf-save'))?.focus();
          return;
        }
        if (requested.length > WALL_TARGET_LIMIT) {
          toast(`一次最多处理 ${WALL_TARGET_LIMIT} 项，请减少选择`, 'err');
          return;
        }
        const index = wallEntryIndex();
        const groupEntries = [];
        const groupMissing = [];
        for (const key of requested) {
          const f = index.get(String(key));
          if (f) groupEntries.push(f); else groupMissing.push(key);
        }
        if (groupMissing.length) {
          toast(`有 ${groupMissing.length} 项壁纸条目已失效：${groupMissing.slice(0, 5).join('、')}`
            + '。请刷新列表后重试', 'err');
          return;
        }
        if (!groupEntries.length) return;
        wallGroupBatch(groupEntries, returnFocusId);
        return;
      }
      if (WFA.groupSession) {
        WFA.groupSession.cancelled = true;
        WFA.groupSession = null;
      }
      const keys = requested;
      const index = wallEntryIndex();
      const entries = [];
      const missing = [];
      for (const key of keys) {
        const f = index.get(String(key));
        if (f) entries.push(f); else missing.push(key);
      }
      if (!entries.length) return;
      if (missing.length) {
        toast(`有 ${missing.length} 项壁纸条目已失效：${missing.slice(0, 5).join('、')}`
          + '。请刷新列表后重试', 'err');
        return;
      }
      if (entries.length > WALL_TARGET_LIMIT) {
        toast(`一次最多处理 ${WALL_TARGET_LIMIT} 项，请减少选择`, 'err');
        return;
      }
      const wallDir = shared.WFD?.dir || '';
      const first = entries[0];
      const files = entries.filter(f => f.kind !== 'library');
      const libs = entries.filter(f => f.kind === 'library');
      // 只读入口先分流: 预览按条目来源, 查看作品对原图用真实来源作品,
      // 都不读取壁纸内容, 也不发写入确认用的 prepare。
      if (action === 'preview') {
        closeLibModal();
        if (first.kind === 'library') wallLibraryPreview(first.entry_id);
        else wallFilesPreview(first.name);
        return;
      }
      if (action === 'work') {
        const aid = first.kind === 'library' ? first.source_artwork_id : first.artwork_id;
        if (!aid) { toast(first.kind === 'library' ? '该原图没有可确认的来源作品' : '该壁纸尚未归属作品', 'info'); return; }
        closeLibModal(); switchTab('library'); $('#lib-search-input').value = aid; loadLibrary(); return;
      }
      // 桌面设置: 实体壁纸走原版本选择器; 图库原图直接走库内页的裁剪/设壁纸流程
      if (action === 'desktop' && libs.length) {
        if (entries.length !== 1) {
          toast('设为桌面壁纸请只选择一张图库原图', 'info');
          return;
        }
        const f = libs[0];
        const aid = String(f.source_artwork_id || f.artwork_id || '');
        const pn = Number(f.source_page_num ?? f.page_num ?? 0);
        if (!aid) { toast('这张图库原图没有可用的作品页记录', 'err'); return; }
        if (!f.thumb) { toast('来源文件不可用，无法设为壁纸', 'err'); return; }
        closeLibModal();
        openWallCrop(aid, pn, wallFullUrl(f.thumb));
        return;
      }
      // Windows 回收仍只适用于实体壁纸文件
      if (action === 'delete' && libs.length) {
        toast('Windows 回收只适用于壁纸夹文件；图库原图请使用「移出壁纸库」', 'info');
        return;
      }
      let stable;
      try {
        stable = await wallPrepareEntries(entries);
      } catch (e) {
        toast(e.message, 'err');
        return;
      }
      const postEdit = payload => wallPost('/api/wallpaper/entries/edit', {
        entry_ids: keys, targets: stable, wall_dir: wallDir, ...payload });
      if (action === 'favorite' || action === 'unfavorite') {
        const stats = wallSelectionStats();
        const outside = keys.filter(key => !stats.visibleKeys.has(key));
        if (outside.length) {
          const ok = await wallConfirmTargets(entries,
            action === 'favorite' ? '确认收藏' : '确认取消收藏',
            action === 'favorite' ? '收藏这些壁纸' : '取消这些收藏');
          if (!ok) return;
        }
        try { await postEdit({ favorite: action === 'favorite' }); closeLibModal(); await wallFilesLoad(); toast(action === 'favorite' ? '已收藏' : '已取消收藏', 'ok'); }
        catch (e) { toast(e.message, 'err'); } return;
      }
      if (action === 'desktop') {
        wallModal('设为桌面壁纸', `<p>选择要使用的一个版本，确认后设置。</p>${wallTargetManifest(files)}
          <div class="wf-setting-grid">${files.map(f => `<label><input type="radio" name="wf-target" value="${esc(f.name)}"><img src="${esc(safeThumb(f.thumb, f))}" alt=""><span>${esc(f.name)}${f.current ? ' · 当前桌面' : ''}</span></label>`).join('')}</div>
          <button id="wf-setting-preview" class="btn">预览所选原图</button>${wallFooter('确认设置')}`);
        $('#wf-setting-preview').onclick = () => { const n = $('input[name="wf-target"]:checked')?.value; if (n) wallFilesPreview(n); };
        $('#wf-save').disabled = true;
        $$('input[name="wf-target"]').forEach(r => r.onchange = () => { $('#wf-save').disabled = false; });
        if (files.length === 1) { $('input[name="wf-target"]').checked = true; $('#wf-save').disabled = false; }
        wallBindSave(async () => {
          const name = $('input[name="wf-target"]:checked')?.value;
          if (!name) throw new Error('请选择一张壁纸');
          const chosen = stable.filter(t => t.name === name);
          if (!chosen.length) throw new Error('所选壁纸已失效，请重新选择');
          // 候选清单只用于选择; 提交只包含最终确认的这一张
          await wallPost('/api/wallpaper/use', {
            name, targets: chosen, wall_dir: wallDir });
          toast('已设为桌面壁纸', 'ok');
          wallpaperDesktop.invalidate(); wallRefresh();
        }); return;
      }
      if (action === 'owner') {
        wallModal(`更改 ${entries.length} 项壁纸的所属作品`, `<p>只指定作品时，图片保持未指定；选择具体图片会影响同图判重。选「解除作品归属」会清空作品和具体图片。</p><p class="hint">图库原图只更新壁纸归属，不改图库作品、源文件与原图归属。</p>${wallTargetManifest(entries)}
          <input id="wf-owner-query" type="search" placeholder="搜索作品名、ID 或作者" aria-label="搜索所属作品">
          <select id="wf-owner" size="6" aria-label="目标作品"></select>
          <label class="wf-form-row">作品中的图片<select id="wf-owner-page"><option value="">不指定具体图片</option></select></label>${wallFooter()}`);
        const input = $('#wf-owner-query');
        const search = async () => {
          if ($('#wf-owner-query') !== input || WFA.busy) return;
          const seq = ++WFA.workSeq;
          try {
            const r = await api('/api/wallpaper/works?q=' + encodeURIComponent(input.value));
            if (seq !== WFA.workSeq || !$('#wf-owner')) return;
            if (!r.ok) throw new Error(r.msg || '作品搜索失败');
            WFA.works = r.items;
            $('#wf-owner').innerHTML = '<option value="">解除作品归属</option>' + r.items.map(w => `<option value="${esc(w.artwork_id)}">${esc(w.title || w.artwork_id)} · #${esc(w.artwork_id)} · ${esc(w.author_name)} · ${w.wallpaper_count} 张壁纸</option>`).join('');
            $('#wf-owner').selectedIndex = -1;
            $('#wf-owner-page').innerHTML = '<option value="">不指定具体图片</option>';
            $('#wf-save').disabled = true;
          } catch (e) { if (seq === WFA.workSeq) wallError(e); }
        };
        let timer;
        $('#wf-owner-query').oninput = () => { ++WFA.workSeq; clearTimeout(timer); timer = setTimeout(search, 200); };
        $('#wf-owner').onchange = () => {
          $('#wf-save').disabled = false;
          const w = WFA.works.find(x => x.artwork_id === $('#wf-owner').value);
          $('#wf-owner-page').innerHTML = '<option value="">不指定具体图片</option>' + (w?.pages || []).map(p => `<option value="${p}">第 ${p + 1} 张图片</option>`).join('');
        };
        wallBindSave(() => { if ($('#wf-owner').selectedIndex < 0) throw new Error('请选择目标作品或解除归属'); return postEdit({ artwork_id: $('#wf-owner').value, page_num: $('#wf-owner-page').value === '' ? null : Number($('#wf-owner-page').value) }); });
        search(); return;
      }
      if (action === 'labels') {
        if (entries.length === 1) wallLabelsEditor(first, stable);
        else wallLabelsBatch(entries, stable);
        return;
      }
      if (action === 'rename') {
        const isLib = first.kind === 'library';
        wallModal(isLib ? '重命名壁纸条目' : '重命名壁纸文件', `<p>${isLib
          ? '只修改壁纸记录里的名称，源文件与图库作品不变。'
          : '保留原扩展名，同名文件不会覆盖。'}</p>${wallTargetManifest(entries)}<input id="wf-new-name" type="text" value="${esc(first.name)}">${wallFooter()}`);
        wallBindSave(async () => {
          const result = await wallPost('/api/wallpaper/entries/rename', {
            entry_ids: keys, targets: stable, wall_dir: wallDir,
            new_name: $('#wf-new-name').value });
          if (!isLib && WF_SEL.delete(first.name)) WF_SEL.add(result.name);
          return result;
        }); return;
      }
      if (action === 'trash' || action === 'delete') {
        const disk = action === 'delete';
        if (!disk) {
          // 统一移出: 实体进应用回收站, 原图引用只移除壁纸记录
          const fileCount = files.length;
          const libCount = libs.length;
          wallModal(`移出壁纸库（${entries.length} 项）`,
            `<p>本次 ${entries.length} 项：</p>
            <p>· 将移入应用回收站的文件 ${fileCount} 个${fileCount ? '（可在壁纸回收站恢复文件与归属信息）' : ''}。</p>
            <p>· 只移除壁纸记录的图库原图引用 ${libCount} 项${libCount ? '（图库源文件、作品数据和原图归属不变，可在壁纸回收站恢复记录）' : ''}。</p>
            ${files.some(f => f.current) ? '<p class="err-text">包含当前桌面壁纸：请先切换到另一张，再执行移除。</p>' : ''}
            ${wallTargetManifest(entries)}
            <p class="hint">取消不会改变任何文件或记录。</p>
            ${wallFooter('确认移出壁纸库')}`);
          wallBindSave(async () => {
            const ctl = await runWithProgress({
              key: 'wall-entries-remove', host: '#wf-modal-progress',
              label: '移出壁纸库', unit: '项',
              scanText: '正在移出壁纸库…',
              request: {
                run: () => wallPost('/api/wallpaper/entries/remove', {
                  entry_ids: keys, targets: stable, wall_dir: wallDir }),
                timeout: 180000,
              },
              onDone: (r) => {
                toast(`已移出壁纸库：文件 ${r.moved ?? 0} 个，引用 ${r.removed ?? 0} 项`, 'ok');
              },
              onError: () => {},
            });
            const r = ctl && ctl.result;
            if (!r) throw new Error((ctl && ctl.error) || '操作失败');
            (r.targets || []).forEach(name => wallUnselectEntry('file:' + name));
            (r.library || []).forEach(eid => wallUnselectEntry(eid));
            if (r.failed?.length) {
              await wallFilesLoad();
              throw new Error(r.failed.join('；'));
            }
            return r;
          });
          return;
        }
        // Windows 回收只处理实体文件; 原图引用不参与
        wallModal(`送入 Windows 回收站（${files.length} 张）`,
          `<p>这些文件会送入 Windows 电脑回收站，可从系统回收站还原；应用内壁纸记录会同步移除。</p>
          ${files.some(f => f.current) ? '<p class="err-text">包含当前桌面壁纸：请先切换到另一张，再执行移除。</p>' : ''}
          ${wallTargetManifest(files)}
          <p class="hint">图库原图不参与；只处理上方列出的壁纸夹文件。</p>
          ${wallFooter('确认送入 Windows 回收站')}`);
        wallBindSave(async () => {
          const ctl = await runWithProgress({
            key: 'wall-files-delete', host: '#wf-modal-progress',
            label: '送入 Windows 回收站', unit: '张',
            scanText: '正在送入 Windows 回收站…',
            request: {
              run: () => wallPost('/api/wallpaper/files/recycle',
                                  { names: files.map(f => f.name), targets: stable, wall_dir: wallDir }),
              timeout: 180000,
            },
            onDone: (r) => {
              const msg = `已送入 Windows 回收站 ${r.recycled ?? 0} 张`;
              const indexWarning = String(r?.index_warning ?? '').trim();
              toast(indexWarning ? `${msg}；${indexWarning}` : msg, indexWarning ? 'err' : 'ok');
            },
            onError: () => {},
          });
          const r = ctl && ctl.result;
          if (!r) throw new Error((ctl && ctl.error) || '操作失败');
          if (r.failed?.length || r.refused?.length) {
            await wallFilesLoad();
            throw new Error([...(r.failed || []), ...(r.refused || [])].join('；'));
          }
          return r;
        });
        return;
      }
    }

    function wallLabelTokens(raw) {
      return String(raw || '').split(/[,，、;；\n\r\t]+/)
        .map(x => x.trim()).filter(Boolean);
    }

    function wallLabelsEditor(f, stable) {
      const key = wallEntryKey(f);
      let labels = [...new Set((f.labels || []).map(x => String(x).trim()).filter(Boolean))];
      wallModal('壁纸标签', `<p class="hint">逐个移除，或输入后按 Enter 添加；粘贴多项会拆分并去重。</p>
        <div id="wf-label-chips" class="wf-label-chips"></div>
        <input id="wf-label-input" type="text" maxlength="200" placeholder="输入壁纸标签，按 Enter 添加">
        <div id="wf-label-hint" class="hint"></div>
        ${wallFooter('保存壁纸标签')}`);
      const chips = document.getElementById('wf-label-chips');
      const input = document.getElementById('wf-label-input');
      const hint = document.getElementById('wf-label-hint');
      const paint = () => {
        chips.innerHTML = labels.length
          ? labels.map((t, i) => `<span class="wf-label-chip">${esc(t)}<button type="button" data-label-remove="${i}" aria-label="移除壁纸标签 ${esc(t)}">×</button></span>`).join('')
          : '<span class="muted">暂无壁纸标签</span>';
        hint.textContent = labels.length ? `共 ${labels.length} 个，最多 20 个` : '';
      };
      const addRaw = (raw, showError) => {
        const parts = wallLabelTokens(raw);
        if (!parts.length) return true;
        const bad = parts.filter(t => t.length > 40);
        if (bad.length) {
          const msg = '单个壁纸标签最多 40 字，请修改后再保存';
          if (showError) wallError(new Error(msg)); else toast(msg, 'err');
          return false;
        }
        const merged = [...labels];
        parts.forEach(t => { if (!merged.includes(t)) merged.push(t); });
        if (merged.length > 20) {
          const msg = '每张壁纸最多 20 个壁纸标签，请先移除或修改';
          if (showError) wallError(new Error(msg)); else toast(msg, 'err');
          return false;
        }
        labels = merged;
        paint();
        input.value = '';
        return true;
      };
      chips.addEventListener('click', e => {
        const b = e.target.closest('[data-label-remove]');
        if (!b) return;
        labels.splice(Number(b.dataset.labelRemove), 1);
        paint();
        input.focus();
      });
      input.addEventListener('keydown', e => {
        // 输入法选词中的 Enter 留给输入法, 组合结束后再按 Enter 才添加
        if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        addRaw(input.value, false);
      });
      input.addEventListener('paste', e => {
        const text = (e.clipboardData || window.clipboardData)?.getData('text');
        if (text == null) return;
        e.preventDefault();
        if (!addRaw(text, false)) input.value = text;
      });
      paint();
      input.focus();
      wallBindSave(() => {
        // 直接点保存时, 把输入框里尚未按 Enter 的合法文字一并保存
        if (!addRaw(input.value, true)) return false;
        return wallPost('/api/wallpaper/entries/labels', {
          entry_ids: [key], targets: stable, wall_dir: shared.WFD?.dir || '',
          mode: 'replace', labels });
      });
    }

    function wallLabelsBatch(entries, stable) {
      wallModal(`壁纸标签（${entries.length} 项）`, `<p class="hint">只添加或移除指定词，每张壁纸的其他标签保留。</p>
        ${wallTargetManifest(entries)}
        <div class="wf-label-mode" role="radiogroup" aria-label="壁纸标签操作">
          <label><input type="radio" name="wf-label-mode" value="add" checked> 添加标签</label>
          <label><input type="radio" name="wf-label-mode" value="remove"> 移除标签</label>
        </div>
        <input id="wf-label-batch-input" type="text" maxlength="400" placeholder="多个标签用逗号分隔，例如：待整理，已检查">
        <p class="hint">不会清空每张壁纸已有的其他标签。</p>
        ${wallFooter('应用壁纸标签')}`);
      wallBindSave(() => {
        const mode = document.querySelector('input[name="wf-label-mode"]:checked')?.value || 'add';
        const labels = wallLabelTokens(document.getElementById('wf-label-batch-input').value);
        if (!labels.length) {
          throw new Error(mode === 'add' ? '请输入要添加的壁纸标签' : '请输入要移除的壁纸标签');
        }
        return wallPost('/api/wallpaper/entries/labels', {
          entry_ids: entries.map(wallEntryKey), targets: stable,
          wall_dir: shared.WFD?.dir || '', mode, labels });
      });
    }

    return {
      wallAction,
    };
  }

  window.VixiqWallpaperActions = { create };
})();
