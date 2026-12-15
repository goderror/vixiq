(function () {
  'use strict';

  function create({
    $, $$, api, apiErr, esc, toast, facetData, loadLibFacets, loadLibrary, loadStats,
    openLibModal, closeLibModal, openSrcModal, closeSrcModal, setLastAction,
    sourceOptions, onSourceCustom, repairOneWork, state = {},
    opModalSeq, opModalSame,
  }) {
    // 打开前只比较序号，此时弹窗可能尚未显示。保存后再核对弹窗是否仍然可见。
    let openRevision = 0;
    // ---- 编辑弹窗关键词提示 (编辑作者/编辑标签): 复用筛选下拉的 combo 交互 ----
    // 弹窗每次打开都新建 input 和 list，共用一个点击监听器关闭下拉。
    const _editComboRegs = new Set();
    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      document.addEventListener('click', handleEditClick);
      document.addEventListener('click', (e) => {
        _editComboRegs.forEach(entry => {
          const { list, input } = entry;
          if (!list.isConnected) { _editComboRegs.delete(entry); return; }
          if (!list.contains(e.target) && e.target !== input) list.classList.remove('open');
        });
      });
    }
    function _regEditCombo(list, input) { _editComboRegs.add({ list, input }); }

    // 编辑作者: 输入过滤主名/曾用名/ID, 点选/回车回填作者名。onPick(可选)=选中后回调(可顺带填别的字段)
    function makeEditAuthorCombo(input, list, onPick) {
      if (!input || !list) return;
      _regEditCombo(list, input);
      function render() {
        const q = input.value.trim().toLowerCase();
        let rows = facetData.authors || [];
        if (q) rows = rows.filter(a =>
          String(a.name || '').toLowerCase().includes(q) ||
          String(a.author_id || '').toLowerCase().includes(q) ||
          (a.aliases || []).some(x => String(x).toLowerCase().includes(q)));
        // data-id: 同名作者（如自定义 Kloan 与 pixiv Kloan）光看名字分不清，
        // 保存时必须带上选中的 author_id，不能只回填名字再按名字猜 (2026-11-18)。
        list.innerHTML = rows.slice(0, 80).map(a =>
          `<div class="combo-item" data-v="${esc(a.name)}" data-id="${esc(a.author_id)}"><span class="c-label">${esc(a.name)}</span><span class="c-count">${a.count || ''}</span></div>`).join('')
          || '<div class="combo-empty">无匹配作者，可手动输入新名字</div>';
        list.classList.add('open');
      }
      function pick(name, id) {
        if (!name) return;
        input.value = name;
        // 记住选中的身份; 用户之后再手打名字时（input 事件）就清掉，避免张冠李戴
        if (id) input.dataset.authorId = id; else delete input.dataset.authorId;
        list.classList.remove('open');
        input.focus();
        if (onPick) onPick(name, id);
      }
      input.addEventListener('focus', () => { input.select(); render(); });
      input.addEventListener('click', render);
      input.addEventListener('input', () => { delete input.dataset.authorId; render(); });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { list.classList.remove('open'); input.blur(); }
        else if (e.key === 'Enter') {
          const first = list.querySelector('.combo-item');
          if (first) pick(first.dataset.v, first.dataset.id);
        }
      });
      input.addEventListener('blur', () => setTimeout(() => list.classList.remove('open'), 120));
      let down = false;
      list.addEventListener('mousedown', (e) => {
        const it = e.target.closest('.combo-item');
        if (!it) return;
        e.preventDefault(); down = true;
        pick(it.dataset.v, it.dataset.id);
        setTimeout(() => { down = false; }, 0);
      });
      list.addEventListener('click', (e) => {
        const it = e.target.closest('.combo-item');
        if (!it || down) return;
        pick(it.dataset.v, it.dataset.id);
      });
    }

    // 编辑标签: 过滤已存在标签给出建议; 点选=加建议标签, 回车=添加输入内容 (与旧行为一致)
    function makeEditTagSuggest(input, list) {
      if (!input || !list) return;
      _regEditCombo(list, input);
      function haveTags() {
        const ed = $('#lib-tag-editor');
        return new Set(Array.from(ed ? ed.querySelectorAll('.tag.big') : [])
          .map(t => ((t.childNodes[0] || {}).textContent || '').trim().toLowerCase()));
      }
      function render() {
        const q = input.value.trim().toLowerCase();
        const have = haveTags();
        let rows = (facetData.tags || []).filter(t => !have.has(String(t.tag_name).toLowerCase()));
        if (q) rows = rows.filter(t => String(t.tag_name).toLowerCase().includes(q));
        list.innerHTML = rows.slice(0, 30).map(t =>
          `<div class="combo-item" data-v="${esc(t.tag_name)}"><span class="c-label">${esc(t.tag_name)}</span><span class="c-count">${t.count}</span></div>`).join('')
          || (q ? '<div class="combo-empty">无匹配标签，回车直接添加新标签</div>' : '');
        list.classList.add('open');
      }
      function add(v) {
        if (!v) return;
        const inp = $('#lib-tag-input');
        if (!inp) return;
        inp.value = v;
        libAddTag();
        render();
      }
      input.addEventListener('focus', render);
      input.addEventListener('click', render);
      input.addEventListener('input', render);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') list.classList.remove('open');
        else if (e.key === 'Enter') {
          e.preventDefault();
          add(input.value.trim());
        }
      });
      input.addEventListener('blur', () => setTimeout(() => list.classList.remove('open'), 120));
      let down = false;
      list.addEventListener('mousedown', (e) => {
        const it = e.target.closest('.combo-item');
        if (!it) return;
        e.preventDefault(); down = true;
        add(it.dataset.v);
        setTimeout(() => { down = false; }, 0);
      });
      list.addEventListener('click', (e) => {
        const it = e.target.closest('.combo-item');
        if (!it || down) return;
        add(it.dataset.v);
      });
    }

    // 作者输入解析: 「名字_ID」→ pixiv 作者; 纯数字 → pixiv ID; 其他 → 交给后端查重。
    // pickedId: 从下拉里点选的作者 ID（优先用，避免同名作者按名字取错）。
    // 手打名字不再在前端按名字自动匹配 —— 同名可能是不同人，必须让后端返回候选、用户确认。
    function resolveAuthorInput(text, pickedId) {
      const raw = String(text || '').trim();
      if (!raw) return {};
      if (pickedId) return { author_id: String(pickedId) };
      const m = raw.match(/^(.+?)_(\d+)$/);
      if (m) return { author_name: m[1].trim(), author_id: m[2] };
      if (/^\d+$/.test(raw)) return { author_id: raw };
      return { author_name: raw };
    }

    async function openLibEdit(aid) {
      const seq = opModalSeq();
      const rev = ++openRevision;
      let w;
      const items = $('#lib-result')._lastItems || [];
      w = items.find(x => String(x.artwork_id) === String(aid));
      if (!w) {
        try { const r = await api('/api/library/search?q=' + encodeURIComponent(aid)); w = (r.items || []).find(x => String(x.artwork_id) === String(aid)); } catch (e) { /* ignore */ }
      }
      if (!facetData.authors.length) { try { await loadLibFacets(); } catch (e) { /* ignore */ } }
      if (rev !== openRevision || seq !== opModalSeq()) return;
      const title = w ? esc(w.title || '') : '';
      const authorName = w ? esc(w.author_name || '') : '';
      const type = w ? (w.illust_type ?? 0) : 0;
      const r18 = w ? (w.is_r18 ? 1 : 0) : 0;
      const source = (w && w.source) || 'pixiv';
      const tags = w && w.tags ? w.tags.map(t => esc(t)) : [];
      openLibModal(`✏️ 编辑作品 ${esc(aid)}`, `
        <div class="modal-field"><label>标题</label><input id="lib-e-title" type="text" value="${title}" placeholder="作品标题"></div>
        <div class="modal-field"><label>作者</label><div class="combo-wrap">
          <input id="lib-e-author" type="text" value="${authorName}" autocomplete="off"
            placeholder="已知作者填「作者名_作者ID」或纯数字ID；其他来源直接填名字；留空=不修改">
          <div class="combo-list" id="lib-e-author-combo"></div></div>
          <div class="btn-row" style="margin-top:6px">
            <button class="btn ghost" id="lib-e-author-lookup"
              data-edit-action="pixivLookupAuthor" data-id="${esc(aid)}">🔍 联网查 pixiv 作者 ID</button>
          </div>
          <div class="hint">库里已有的作者 → 输入关键词选提示即可；<b>pixiv 作者</b> → 用「作者名_作者ID」或纯数字 ID（不确定 ID 就点上面 🔍 联网查）；
            <b>其他来源</b>（X/推特/未知画师）→ 只填名字，会建一个「自定义作者」（不参与 pixiv 联网核对）。</div>
        </div>
        <div class="modal-field"><label>类型</label>
          <select id="lib-e-type"><option value="0" ${type===0?'selected':''}>插画</option><option value="1" ${type===1?'selected':''}>漫画</option><option value="2" ${type===2?'selected':''}>动图</option></select></div>
        <div class="modal-field"><label>R18</label>
          <select id="lib-e-r18"><option value="0" ${r18===0?'selected':''}>否</option><option value="1" ${r18===1?'selected':''}>是</option></select></div>
        <div class="modal-field"><label>来源</label>
          <select id="lib-e-source">${sourceOptions(source)}</select></div>
        <div class="modal-field"><label>来源 URL</label>
          <input id="lib-e-url" type="url" value="${w ? esc(w.source_url || '') : ''}"
            placeholder="来源页链接（pixiv / twitter / bilibili / ggac / danbooru…），留空清除"></div>
        <div class="modal-field"><label>标签</label>
          <div class="tag-editor" id="lib-tag-editor">
            ${tags.length ? tags.map(t => `<span class="tag big">${t} <button class="tag-x" data-edit-action="libRemoveTag">✕</button></span>`).join('') : '<div class="hint" id="lib-tags-empty">暂无标签，在下方添加。</div>'}
          </div>
          <div class="combo-wrap"><input id="lib-tag-input" type="text" placeholder="输入标签关键词, 回车添加, 点选提示" autocomplete="off">
            <div class="combo-list" id="lib-tag-combo"></div></div></div>
        <div class="hint" style="margin-top:4px">
          ${w && w.deleted
            ? `<span class="tag deleted">🗑️ 原作品已失效</span> 作品页在 pixiv 已确认不存在（联网补全时 404 自动记录）。
               <button class="btn ghost" style="padding:2px 8px;font-size:11px;margin-left:6px"
                       data-edit-action="setDeletedFlag" data-id="${esc(aid)}" data-value="false">♻ 撤销失效标记</button>`
            : (aid && /^\d+$/.test(aid)
                ? `<span class="hint">作品页失效（pixiv 404）会在联网补全时自动记录；若确认页已不存在，也可
                     <button class="btn ghost" style="padding:2px 8px;font-size:11px"
                             data-edit-action="setDeletedFlag" data-id="${esc(aid)}" data-value="true">🗑️ 手动标记为已失效</button></span>`
                : '')}
        </div>
        ${/^\d+$/.test(String(aid)) ? `<div class="btn-row" style="margin-top:8px">
          <button class="btn ghost" data-edit-action="repairOneWork" data-id="${esc(aid)}"
            title="用 pixiv 官方源【覆盖】重下这个作品：文件损坏/丢失、或想要官方最新版时用。旧文件会自动备份为 .bak，可在「💾 备份」里对比恢复">♻ 重下修复这个作品（覆盖本地）</button>
        </div>` : ''}
        <div class="modal-actions">
          <button class="btn accent" data-edit-action="saveLibEdit" data-id="${esc(aid)}">💾 保存</button>
          <button class="btn ghost" data-edit-action="closeLibModal">取消</button>
        </div>`);
      $('#lib-e-source').dataset.prev = source;
      $('#lib-e-source').addEventListener('change', e => onSourceCustom(e.target));
      makeEditAuthorCombo($('#lib-e-author'), $('#lib-e-author-combo'));
      makeEditTagSuggest($('#lib-tag-input'), $('#lib-tag-combo'));
      state._libEditW = w;   // 保存时判断「自定义作者 → 同名 pixiv 作者」是否需要合并
      // 本次弹窗的初始业务值: 保存时只提交真正变化的字段 (看一圈/改回原值都算没改)
      state._libEditInit = {
        title: ($('#lib-e-title').value || '').trim(),
        illust_type: parseInt($('#lib-e-type').value, 10) || 0,
        is_r18: parseInt($('#lib-e-r18').value, 10) || 0,
        source: $('#lib-e-source').value || '',
        source_url: ($('#lib-e-url') ? ($('#lib-e-url').value || '').trim() : ''),
        tags: libEditTagsNow(),
        author_id: String((w && w.author_id) || ''),
        author_name: String((w && w.author_name) || '').trim(),
      };
    }

    // 「作品页已失效」标记的人工纠正 (客观事实自动来自 404; 这里给一条纠错路径)
    async function setDeletedFlag(aid, deleted) {
      const seq = opModalSeq();
      try {
        const r = await api('/api/library/deleted-flag', { method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ artwork_id: aid, deleted: !!deleted }) });
        const err = apiErr(r);
        if (err) throw new Error(err);
        toast(r.deleted ? '已标记为「原作品已失效」✓' : '已撤销失效标记，恢复参与联网补全 ✓', 'ok');
        loadLibrary(); loadStats(); loadLibFacets();
        if (opModalSame(seq)) closeLibModal();
      } catch (e) { toast('操作失败: ' + e.message, 'err'); }
    }

    // 作者只填了一个「库里没有的名字」时, 先问清楚这位是不是 pixiv 作者:
    // 以前会默默建成「自定义作者」, 明明知道他是 p 站作者却没法声明。
    function askIsPixivAuthor(aid, body, name) {
      state._pendingAuthorSave = { aid, body, name };
      openSrcModal('这位是 pixiv 作者吗？', `
        <div class="hint">库里还没有作者「<b>${esc(name)}</b>」。请选一种，别让它默默变成自定义作者：<br>
          · <b>是 pixiv 作者</b> → 联网查出作者 ID（作品会正确挂到 pixiv 作者名下，参与改名/存续同步）；<br>
          · <b>是其他来源</b>（X/推特/未知画师）→ 建一个自定义作者（不参与 pixiv 联网核对）。</div>
        <div class="btn-row">
          <button class="btn accent" data-edit-action="pendingAuthorLookup">🔍 是 pixiv 作者，联网查 ID</button>
          <button class="btn ghost" data-edit-action="pendingAuthorSaveLocal">建为自定义作者</button>
          <button class="btn ghost" data-edit-action="closeSrcModal">取消</button>
        </div>`);
    }

    function pendingAuthorLookup() {
      const p = state._pendingAuthorSave;
      if (!p) return;
      closeSrcModal();
      pixivLookupAuthor(p.aid, p.body);
    }
    function pendingAuthorSaveLocal() {
      const p = state._pendingAuthorSave;
      if (!p) return;
      closeSrcModal();
      doSaveLibEdit(p.aid, p.body);
    }

    // 🔍 联网查 pixiv 作者: 作品是纯数字 pixiv ID → 直接问作品页(HTTP 直连, 最准);
    // 否则用输入框/待保存里的名字去搜 pixiv 作者, 命中即填成「作者名_作者ID」。
    async function pixivLookupAuthor(aid, saveBody) {
      const seq = opModalSeq();
      const btn = $('#lib-e-author-lookup');
      const setBusy = (b) => {
        if (btn) { btn.disabled = b; btn.textContent = b ? '🔍 查询中…' : '🔍 联网查 pixiv 作者 ID'; }
      };
      const typed = ($('#lib-e-author') && $('#lib-e-author').value || '').trim();
      const post = (payload) => api('/api/library/pixiv-author', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload) });
      setBusy(true);
      try {
        let cands = [];
        if (/^\d+$/.test(String(aid || ''))) {
          const r1 = await post({ artwork_id: String(aid) });
          if (!opModalSame(seq)) return;
          const e1 = apiErr(r1); if (e1) throw new Error(e1);
          cands = r1.candidates || [];
        }
        if (!cands.length) {
          const nm = (typed.replace(/_\d+$/, '') || (state._pendingAuthorSave || {}).name || '').trim();
          if (!nm || /^\d+$/.test(nm)) {
            toast('请先在「作者」里填一个名字，再点联网查 ID', 'err');
            return;
          }
          const r2 = await post({ name: nm });
          if (!opModalSame(seq)) return;
          const e2 = apiErr(r2); if (e2) throw new Error(e2);
          cands = r2.candidates || [];
        }
        if (!cands.length) {
          toast('pixiv 上没搜到这个作者（名字可能不同；也可手动填「作者名_作者ID」）', 'err');
          return;
        }
        if (cands.length === 1) { applyAuthorCandidate(cands[0], aid, saveBody); return; }
        state._pixivCands = cands;
        state._pixivCandsSave = { aid, saveBody };
        openSrcModal('🔍 选择 pixiv 作者', `
          <div class="hint">找到 ${cands.length} 个候选，点「选这个」填入（会填成「作者名_作者ID」）：</div>
          <ul class="health-list">` + cands.map((c, i) => `<li>${esc(c.name || '(无名)')}
            <code>${esc(c.author_id)}</code><span class="sus-acts">
            <a class="btn ghost" href="https://www.pixiv.net/users/${esc(c.author_id)}" target="_blank" rel="noopener">主页</a>
            <button class="btn accent" data-edit-action="pickAuthorCandidate" data-value="${i}">选这个</button></span></li>`).join('') +
          `</ul><div class="btn-row"><button class="btn ghost" data-edit-action="closeSrcModal">取消</button></div>`);
      } catch (e) {
        toast('联网查询失败: ' + e.message, 'err');
      } finally { setBusy(false); }
    }

    function applyAuthorCandidate(c, aid, saveBody) {
      if (saveBody) {
        doSaveLibEdit(aid, Object.assign({}, saveBody, {
          author_id: String(c.author_id), author_name: c.name || '' }));
        return;
      }
      const el = $('#lib-e-author');
      if (el) el.value = c.name ? `${c.name}_${c.author_id}` : String(c.author_id);
      toast(`已填入 pixiv 作者：${c.name || ''}（ID ${c.author_id}），记得点「保存」`, 'ok');
    }

    function pickAuthorCandidate(i) {
      const c = (state._pixivCands || [])[i];
      if (!c) return;
      const ctx = state._pixivCandsSave || {};
      closeSrcModal();
      applyAuthorCandidate(c, ctx.aid, ctx.saveBody);
    }

    // 同名作者冲突: 后端 409 返回候选，让用户明确选「复用已有」还是「同名但另一人」。
    // 这是源头防线 —— 保存时拦住，不留到作者管理里事后补救。
    function askAuthorConflict(conflicts, body, retry) {
      const rows = (conflicts || []).map((c, i) =>
        `<li>${esc(c.name)} <code>${esc(c.author_id)}</code>
           <span class="tag">${c.is_pixiv ? 'pixiv' : '自定义'}</span> · ${c.count || 0} 作品
           <button class="btn accent" data-edit-action="pickAuthorConflict" data-value="${i}">复用这个</button></li>`).join('');
      state._authorConflict = { conflicts: conflicts || [], body, retry };
      openSrcModal('同名作者已存在', `
        <div class="hint">库里已有同名作者。请确认是哪一位：</div>
        <ul class="health-list">${rows || '<li>（无候选）</li>'}</ul>
        <div class="btn-row">
          <button class="btn ghost" data-edit-action="pickAuthorConflict" data-value="-1">同名但确实是另一位（新建自定义作者）</button>
          <button class="btn ghost" data-edit-action="closeSrcModal">取消</button>
        </div>`);
    }

    function pickAuthorConflict(i) {
      const p = state._authorConflict;
      if (!p) return;
      closeSrcModal();
      const nb = Object.assign({}, p.body);
      if (i >= 0) {
        const c = p.conflicts[i];
        nb.author_id = String(c.author_id);
        delete nb.author_name;
      } else {
        nb.force_new_author = true;   // 用户确认「同名但另一人」，后端才允许新建
      }
      p.retry(nb);
    }

    // 真正落库 (单独拆出来: 「保存」和「先联网确认作者再保存」两条路都走这里)
    async function doSaveLibEdit(aid, body) {
      const seq = opModalSeq();
      try {
        const r = await api('/api/library/update', { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (r && r.status === 'conflict') {
          if (!opModalSame(seq)) return;
          askAuthorConflict(r.conflicts || [], body, (nb) => doSaveLibEdit(aid, nb));
          return;
        }
        const err = apiErr(r);
        if (err) throw new Error(err);
        if (r && r.unchanged) {
          // 完整旧表单也可能走到这里: 后端过滤后确认没有业务变化
          toast('没有改动', 'ok');
          if (opModalSame(seq)) closeLibModal();
          return;
        }
        const outAid = String(r.author_id || body.author_id || '');
        const isPixiv = /^\d+$/.test(outAid);
        if (r.merged) {
          const m = r.merged;
          toast(`已合并作者 ✓ 迁移 ${m.artworks || 0} 个作品`
            + (m.folder_renamed ? '，文件夹已改名' : '')
            + (m.files_gathered ? `，${m.files_gathered} 个文件已归位` : ''), 'ok');
        } else if (r.files_gathered) {
          toast(`已保存 ✓ 文件已归位 ${r.files_gathered} 个`, 'ok');
        } else if (r.name) {
          toast(`已保存 ✓（作者：${r.name}${isPixiv ? ' · pixiv ' + outAid : ' · 自定义作者'}）`, 'ok');
        } else if (isPixiv) {
          // 只关联了 ID、名字还没拿到: 说清楚去哪补, 别让用户以为"没生效"
          toast(`已保存 ✓ 已关联 pixiv 作者 ID ${outAid}（名字会在体检「④ 联网补元数据」时自动补上）`, 'ok');
        } else {
          toast('已保存 ✓', 'ok');
        }
        if (opModalSame(seq)) {
          closeSrcModal();
          closeLibModal();
        }
        loadLibrary(); loadLibFacets();
        // 记下"刚改过这个作品" → 右下角 🔄 按钮就能只针对它做定向核对
        setLastAction('work', [aid], `刚编辑的作品 #${aid}`);
      } catch (e) { toast('保存失败: ' + e.message, 'err'); }
    }

    // 编辑作品: 只提交实际改动 (带 artwork_id + 实际修改项)
    function libEditTagsNow() {
      return $$('#lib-tag-editor .tag.big')
        .map(t => ((t.childNodes[0] && t.childNodes[0].textContent) || '').trim())
        .filter(Boolean);
    }

    function libEditTagSet(tags) {
      return Array.from(new Set(
        (tags || []).map(t => String(t || '').trim()).filter(Boolean))).sort();
    }

    function libEditTagsEqual(a, b) {
      const x = libEditTagSet(a), y = libEditTagSet(b);
      return x.length === y.length && x.every((v, i) => v === y[i]);
    }

    // 作者输入是否真的换了身份/姓名; 本地作者以库内姓名为准, 只改输入框文字不算改名。
    function libEditAuthorChanged(auth, init) {
      if (!init) return !!(auth && (auth.author_id || auth.author_name));
      const curId = String(init.author_id || '');
      const curName = String(init.author_name || '').trim().toLowerCase();
      const aid = String((auth && auth.author_id) || '').trim();
      const aname = String((auth && auth.author_name) || '').trim().toLowerCase();
      if (!aid && !aname) return false;             // 留空 = 不修改
      if (aid) {
        if (!curId || aid !== curId) return true;
        if (!/^\d+$/.test(curId)) return false;     // 本地作者: 以 authors 表姓名为准
        if (!aname) return false;
        return aname !== curName;
      }
      return aname !== curName;
    }

    function collectLibEditChanges(aid) {
      const init = state._libEditInit || null;
      const cur = {
        title: ($('#lib-e-title').value || '').trim(),
        illust_type: parseInt($('#lib-e-type').value, 10),
        is_r18: parseInt($('#lib-e-r18').value, 10),
        source: $('#lib-e-source').value || '',
        source_url: ($('#lib-e-url') ? ($('#lib-e-url').value || '').trim() : ''),
        tags: libEditTagsNow(),
      };
      const auth = resolveAuthorInput(
        $('#lib-e-author').value, $('#lib-e-author').dataset.authorId);
      const body = { artwork_id: aid };
      const changed = [];
      if (!init || cur.title !== String(init.title || '').trim()) {
        body.title = cur.title; changed.push('title');
      }
      const initType = init ? Number(init.illust_type || 0) : 0;
      if (!init || cur.illust_type !== initType) {
        body.illust_type = cur.illust_type; changed.push('illust_type');
      }
      const initR18 = init ? Number(init.is_r18 || 0) : 0;
      if (!init || cur.is_r18 !== initR18) {
        body.is_r18 = cur.is_r18; changed.push('is_r18');
      }
      if (!init || cur.source !== String(init.source || '')) {
        body.source = cur.source; changed.push('source');
      }
      if (!init || cur.source_url !== String(init.source_url || '').trim()) {
        body.source_url = cur.source_url; changed.push('source_url');
      }
      if (!init || !libEditTagsEqual(cur.tags, init.tags)) {
        body.tags = Array.from(new Set(cur.tags)); changed.push('tags');
      }
      const authChanged = libEditAuthorChanged(auth, init);
      if (authChanged) {
        Object.assign(body, auth);
        changed.push('author');
      }
      return { body, auth, authChanged, changed, hasChanges: changed.length > 0 };
    }

    async function saveLibEdit(aid) {
      const edit = collectLibEditChanges(aid);
      if (!edit.hasChanges) { toast('没有改动', 'ok'); return; }
      const body = edit.body;
      const auth = edit.auth;
      if (edit.authChanged) {
        // 从自定义作者切到同名的 pixiv 作者 → 先问"是不是同一个人"，别静默留下两个身份
        const mergeFrom = sameNameLocalAuthor(state._libEditW, auth);
        if (mergeFrom) { askAuthorMerge(aid, body, mergeFrom); return; }
        // 只写了一个库里没有的名字 → 先问"这位是 pixiv 作者吗", 别默默建成自定义作者
        if (auth.author_name && !auth.author_id) {
          const nm = String(auth.author_name).toLowerCase();
          const known = (facetData.authors || [])
            .some(a => String(a.name || '').toLowerCase() === nm);
          if (!known) { askIsPixivAuthor(aid, body, auth.author_name); return; }
        }
      }
      await doSaveLibEdit(aid, body);
    }

    // 当前作品挂在自定义作者下，而新选的是同名的 pixiv 作者 → 返回自定义作者 ID。
    // 同名不等于同一人，所以只负责"发现"，合并必须用户点确认。
    function sameNameLocalAuthor(w, auth) {
      if (!w || !auth || !auth.author_id) return '';
      const target = String(auth.author_id);
      if (!/^\d+$/.test(target)) return '';
      const cur = String(w.author_id || '');
      if (!cur || /^\d+$/.test(cur)) return '';
      const curA = (facetData.authors || []).find(a => String(a.author_id) === cur);
      if (!curA) return '';
      const tgtA = (facetData.authors || []).find(a => String(a.author_id) === target);
      const curName = String(curA.name || '').trim().toLowerCase();
      const tgtName = String((tgtA && tgtA.name) || auth.author_name || '').trim().toLowerCase();
      return (curName && curName === tgtName) ? cur : '';
    }

    function askAuthorMerge(aid, body, mergeFrom) {
      const curA = (facetData.authors || []).find(a => String(a.author_id) === mergeFrom) || {};
      const tgtA = (facetData.authors || []).find(a => String(a.author_id) === String(body.author_id)) || {};
      state._pendingAuthorMerge = { aid, body, mergeFrom };
      openSrcModal('作者身份合并', `
        <div class="hint">当前作品挂在自定义作者「<b>${esc(curA.name || mergeFrom)}</b>」下，
          新选的是同名 pixiv 作者「<b>${esc(tgtA.name || body.author_id)}</b>」。<br>
          · <b>是同一人</b> → 合并：自定义作者名下所有作品、曾用名和链接迁到 pixiv 作者，磁盘文件夹一起改名；<br>
          · <b>不是同一人</b> → 只改这一张图，不合并。</div>
        <div class="btn-row">
          <button class="btn accent" data-edit-action="confirmAuthorMerge">🔗 是同一人，合并</button>
          <button class="btn ghost" data-edit-action="confirmAuthorMergeNo">只改这张，不合并</button>
          <button class="btn ghost" data-edit-action="closeSrcModal">取消</button>
        </div>`);
    }

    function confirmAuthorMerge() {
      const p = state._pendingAuthorMerge;
      if (!p) return;
      closeSrcModal();
      doSaveLibEdit(p.aid, Object.assign({}, p.body, { merge_author_id: p.mergeFrom }));
    }
    function confirmAuthorMergeNo() {
      const p = state._pendingAuthorMerge;
      if (!p) return;
      closeSrcModal();
      doSaveLibEdit(p.aid, p.body);
    }

    async function openLibTags(aid) {
      const seq = opModalSeq();
      const rev = ++openRevision;
      let w;
      const items = $('#lib-result')._lastItems || [];
      w = items.find(x => String(x.artwork_id) === String(aid));
      if (!w) {
        try { const r = await api('/api/library/search?q=' + encodeURIComponent(aid)); w = (r.items || []).find(x => String(x.artwork_id) === String(aid)); } catch (e) { /* ignore */ }
      }
      const tags = w && w.tags ? w.tags.map(t => esc(t)) : [];
      if (!facetData.tags.length) { try { await loadLibFacets(); } catch (e) { /* ignore */ } }
      if (rev !== openRevision || seq !== opModalSeq()) return;
      openLibModal(`🏷️ 编辑标签 · ${esc(aid)}`, `
        <div class="tag-editor" id="lib-tag-editor">
          ${tags.length ? tags.map((t, i) => `<span class="tag big">${t} <button class="tag-x" data-i="${i}" data-edit-action="libRemoveTag">✕</button></span>`).join('') : '<div class="hint" id="lib-tags-empty">暂无标签，在下方添加。</div>'}
        </div>
        <div class="modal-field"><div class="combo-wrap">
          <input id="lib-tag-input" type="text" placeholder="输入标签关键词, 回车添加, 点选提示" autocomplete="off">
          <div class="combo-list" id="lib-tag-combo"></div></div></div>
        <div class="modal-actions">
          <button class="btn accent" data-edit-action="saveLibTags" data-id="${esc(aid)}">💾 保存</button>
          <button class="btn ghost" data-edit-action="closeLibModal">取消</button>
        </div>`);
      makeEditTagSuggest($('#lib-tag-input'), $('#lib-tag-combo'));
      $('#lib-tag-input').focus();
    }

    function libAddTag() {
      const input = $('#lib-tag-input');
      const v = input.value.trim();
      if (!v) return;
      const editor = $('#lib-tag-editor');
      const empty = $('#lib-tags-empty');
      if (empty) empty.remove();
      const i = editor.querySelectorAll('.tag.big').length;
      editor.insertAdjacentHTML('beforeend', `<span class="tag big">${esc(v)} <button class="tag-x" data-i="${i}" data-edit-action="libRemoveTag">✕</button></span>`);
      input.value = '';
      input.focus();
    }

    function libRemoveTag(btn) {
      btn.closest('.tag.big').remove();
    }

    async function saveLibTags(aid) {
      const seq = opModalSeq();
      const tags = $$('#lib-tag-editor .tag.big').map(t => t.childNodes[0].textContent.trim());
      try {
        const r = await api('/api/library/tags', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ artwork_id: aid, tags }) });
        if (apiErr(r)) throw new Error(apiErr(r));
        toast('标签已保存 ✓', 'ok');
        if (opModalSame(seq)) closeLibModal();
        loadLibrary(); loadLibFacets();
      } catch (e) { toast('保存失败: ' + e.message, 'err'); }
    }

    function handleEditClick(event) {
      const button = event.target.closest('[data-edit-action]');
      if (!button || button.disabled) return;
      const { editAction, id, value } = button.dataset;
      switch (editAction) {
        case 'saveLibEdit': return saveLibEdit(id);
        case 'saveLibTags': return saveLibTags(id);
        case 'libRemoveTag': return libRemoveTag(button);
        case 'setDeletedFlag': return setDeletedFlag(id, value === 'true');
        case 'repairOneWork': return repairOneWork(id);
        case 'pixivLookupAuthor': return pixivLookupAuthor(id);
        case 'pickAuthorCandidate': return pickAuthorCandidate(Number(value));
        case 'pickAuthorConflict': return pickAuthorConflict(Number(value));
        case 'pendingAuthorLookup': return pendingAuthorLookup();
        case 'pendingAuthorSaveLocal': return pendingAuthorSaveLocal();
        case 'confirmAuthorMerge': return confirmAuthorMerge();
        case 'confirmAuthorMergeNo': return confirmAuthorMergeNo();
        case 'closeSrcModal': return closeSrcModal();
        case 'closeLibModal': return closeLibModal();
      }
    }

    return {
      bind, openLibEdit, openLibTags, saveLibEdit, doSaveLibEdit,
      makeEditAuthorCombo, resolveAuthorInput, askAuthorConflict,
    };
  }

  window.VixiqLibraryEdit = { create };
})();
