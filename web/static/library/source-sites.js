(function () {
  'use strict';

  function create({
    $, esc, openSrcModal, closeSrcModal, getFacetData, loadLibFacets, rebuildSourceFilters,
  }) {
    // 非 pixiv 来源的显示名 (source 存英文键, 界面显示中文/站点名)。
    // 「未知来源」固定排最后: 图库/作者管理筛选下拉重建时也保持它在底部。
    const SOURCE_PRESETS = [['pixiv', 'pixiv'], ['danbooru', 'danbooru'], ['twitter', 'X（推特）'],
                            ['bilibili', 'bilibili'], ['ggac', 'GGAC'], ['artstation', 'ArtStation'],
                            ['deviantart', 'DeviantArt'], ['niconico', 'Nico静画'],
                            ['skeb', 'Skeb 约稿'],
                            ['yandere', 'yande.re'], ['konachan', 'Konachan'], ['gelbooru', 'Gelbooru'],
                            ['sankaku', 'Sankaku'], ['other', '未知来源']];
    const SOURCE_LABELS = Object.fromEntries(SOURCE_PRESETS);
    // 反搜命中站点徽标 (与数据库 source 键一致)
    const SITE_BADGE = { pixiv: 'Pixiv', twitter: 'Twitter（X）', artstation: 'ArtStation',
                         deviantart: 'DeviantArt', danbooru: 'Danbooru', niconico: 'Nico静画',
                         skeb: 'Skeb',
                         yandere: 'yande.re', konachan: 'Konachan', gelbooru: 'Gelbooru',
                         sankaku: 'Sankaku', safebooru: 'Safebooru',
                         zerochan: 'Zerochan', animepictures: 'Anime-Pictures', drawr: 'drawr',
                         shutterstock: 'Shutterstock', mangadex: 'MangaDex', fakku: 'FAKKU',
                         kemono: 'Kemono', nhentai: 'nHentai', ehentai: 'E-Hentai', bcy: 'bcy.net',
                         medibang: 'MediBang', portalgraphics: 'PortalGraphics', madokami: 'Madokami',
                         doujinshi: 'DoujinshiDB', '2dmarket': '2D-Market' };
    function sourceLabel(s) { return SOURCE_LABELS[s] || s || '未知来源'; }
    // 读取 localStorage 中的来源键数组: JSON.parse 失败或非数组回退 [], 仅保留非空字符串
    function readSources(key) {
      try {
        const list = JSON.parse(localStorage.getItem(key) || '[]');
        return Array.isArray(list) ? list.filter(s => typeof s === 'string' && s) : [];
      } catch (e) { return []; }
    }
    // 自定义来源 (localStorage 持久化, 编辑/批量弹窗的「＋ 自定义」选择后追加到这里, 可在来源管理删除)
    function customSources() { return readSources('custom_sources'); }
    // 被「来源管理」隐藏的预设来源键 (只影响下拉显示, 不影响作品数据)
    function hiddenSourceSet() { return new Set(readSources('hidden_sources')); }
    // 编辑/批量弹窗共用的来源下拉选项: 预设(可隐藏, 去 other) + 自定义 + 「未知来源(other)」固定置底 + 动作项
    function sourceOptions(cur) {
      const hidden = hiddenSourceSet();
      // 当前作品正在用的来源即使被隐藏也保留并选中, 防止保存时误改成别的来源
      const presets = SOURCE_PRESETS.filter(([v]) => v !== 'other' && (!hidden.has(v) || v === cur));
      const custom = customSources().filter(s => !hidden.has(s) || s === cur);
      let html = presets.concat(custom.map(s => [s, s])).map(([v, t]) =>
        `<option value="${esc(v)}" ${cur === v ? 'selected' : ''}>${esc(t)}</option>`).join('');
      // 「未知来源」固定排在最底部 (所有真实来源之后), 与筛选下拉口径一致
      html += `<option value="other" ${cur === 'other' ? 'selected' : ''}>未知来源</option>`;
      html += `<option value="__custom__">＋ 自定义来源…</option>`;
      html += `<option value="__manage__">管理来源…</option>`;
      return html;
    }
    // 下拉选中「＋ 自定义来源…」→ 弹窗输入新来源名, 记住后回填; 「管理来源…」→ 打开来源管理
    async function onSourceCustom(selectEl) {
      const v = selectEl.value;
      if (v === '__manage__') {
        openSourceManager();
        selectEl.value = selectEl.dataset.prev || '';
        return;
      }
      if (v !== '__custom__') return;
      const name = prompt('输入新来源名（英文关键词，如 deviantart / artstation）：', '');
      if (name && name.trim()) {
        const s = name.trim();
        const list = customSources();
        if (!list.includes(s)) { list.push(s); localStorage.setItem('custom_sources', JSON.stringify(list)); }
        setTimeout(() => { selectEl.innerHTML = sourceOptions(s); selectEl.value = s; }, 0);
      } else {
        selectEl.value = '';
      }
    }

    // ---- 来源管理: 删除自定义来源 / 隐藏-显示预设来源 (下拉即时生效, 不碰作品数据) ----
    async function openSourceManager() {
      if (!getFacetData().sources) { try { await loadLibFacets(); } catch (e) { /* ignore */ } }
      const custom = customSources();
      const hidden = hiddenSourceSet();
      const customRows = custom.length
        ? custom.map(s => `<tr><td>${esc(sourceLabel(s))}</td><td class="mono">${esc(s)}</td>
            <td><button class="btn mini danger" data-source-action="delete" data-source-key="${esc(s)}">🗑️ 删除</button></td></tr>`).join('')
        : '<tr><td colspan="3" class="hint">暂无自定义来源（编辑弹窗选「＋ 自定义来源…」添加，这里可删除）</td></tr>';
      const presetRows = SOURCE_PRESETS.filter(([v]) => v !== 'other').map(([v, t]) => {
        const h = hidden.has(v);
        return `<tr><td>${esc(t)}</td><td class="mono">${esc(v)}</td>
          <td><button class="btn mini ${h ? '' : 'active'}" data-source-action="toggle" data-source-key="${esc(v)}">${h ? '👁 显示' : '🙈 隐藏'}</button></td></tr>`;
      }).join('');
      const dbRows = (getFacetData().sources || []).map(s =>
        `<tr><td>${esc(sourceLabel(s))}</td><td class="mono">${esc(s)}</td>
          <td class="hint">${s === 'other' ? '未知来源 · 固定置底' : '来自作品数据'}</td></tr>`).join('');
      openSrcModal('来源管理', `
        <div class="hint">自定义来源可删除；预设来源可隐藏（只收进下拉，作品数据不动）。</div>
        <div class="tidy-table-wrap"><table class="table">
          <thead><tr><th>自定义来源（可删）</th><th>键</th><th></th></tr></thead><tbody>${customRows}</tbody></table></div>
        <div class="tidy-table-wrap"><table class="table">
          <thead><tr><th>预设来源（可隐藏）</th><th>键</th><th></th></tr></thead><tbody>${presetRows}</tbody></table></div>
        <div class="tidy-table-wrap"><table class="table">
          <thead><tr><th>库内实际使用来源（只读）</th><th>键</th><th></th></tr></thead><tbody>${dbRows || '<tr><td colspan="3" class="hint">暂无</td></tr>'}</tbody></table></div>
        <div class="modal-actions"><button class="btn ghost" data-source-action="close">关闭</button></div>`);
    }

    // 删除自定义来源
    function deleteCustomSource(key) {
      const list = customSources().filter(s => s !== key);
      localStorage.setItem('custom_sources', JSON.stringify(list));
      rebuildSourceFilters(getFacetData().sources || []);
      openSourceManager();   // 刷新管理弹窗
    }
    // 隐藏/显示预设来源
    function toggleHiddenSource(key) {
      const set = hiddenSourceSet();
      if (set.has(key)) set.delete(key); else set.add(key);
      localStorage.setItem('hidden_sources', JSON.stringify([...set]));
      rebuildSourceFilters(getFacetData().sources || []);
      openSourceManager();
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      $('#lib-src-manage').addEventListener('click', openSourceManager);
      $('#src-modal-body').addEventListener('click', e => {
        const button = e.target.closest?.('[data-source-action]');
        if (!button) return;
        const { sourceAction, sourceKey } = button.dataset;
        if (sourceAction === 'delete') deleteCustomSource(sourceKey);
        if (sourceAction === 'toggle') toggleHiddenSource(sourceKey);
        if (sourceAction === 'close') closeSrcModal();
      });
    }

    return { bind, sourceLabel, SOURCE_LABELS, SITE_BADGE, customSources, hiddenSourceSet, sourceOptions, onSourceCustom };
  }

  window.VixiqSourceSites = { create };
})();
