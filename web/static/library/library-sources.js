(function () {
  'use strict';

  function create({
    $, api, apiErr, esc, toast, openLibModal, closeLibModal, opModalSeq, opModalSame,
    switchTab, runWithProgress, getOpState = () => null, renderReverseTasks, loadReverseStatus,
    SITE_BADGE, loadLibrary, libSelectionContext, librarySelection, claimPixiv,
  }) {
    let galleryAid = null;
    let searchSeq = 0;
    let detectSeq = 0;
    let batchRevision = 0;
    let batchSummary = {};
    const writing = new Set();

    function resetGallerySearch() {
      ++searchSeq;
      ++detectSeq;
      ++batchRevision;
      galleryAid = null;
      _batchSourceItems = [];
      batchSummary = {};
      $('#rev-gallery-result').innerHTML = '';
    }

    function searchBusy() {
      const busy = ['source-search-single', 'batch-source'].some(key => getOpState(key)?.state === 'running');
      if (busy) toast('已有搜索来源任务正在执行，请稍后再试', 'info');
      return busy;
    }

    // 🔎 批量搜索来源: 已记录 URL 的直接归类(瞬间), 其余逐个 SauceNAO 反搜(慢, 后台串行)。
    // 反搜命中只作参考, 不自动改库 —— 由用户在「搜索来源/批量编辑」里确认。
    async function batchSourceSearch() {
      const loaded = libSelectionContext();
      const byKey = {};
      loaded.forEach(w => { byKey[w._key] = w; });
      const aids = [...new Set(librarySelection.keys().map(k => {
        const w = byKey[k] || {};
        return w.artwork_id || (k.indexOf('|') >= 0 ? k.split('|')[0] : k);
      }))].filter(Boolean);
      if (!aids.length) return;
      if (!confirm(`将对选中的 ${aids.length} 个作品搜索来源：\n\n`
        + `· 已记录来源 URL 的 → 直接归类（瞬间完成）\n`
        + `· 其余的 → SauceNAO 反搜，每张约 5~15 秒，可能较久\n\n`
        + `反搜结果只作参考，不会自动改动作品。继续？`)) return;

      if (searchBusy()) return;
      resetGallerySearch();
      const seq = searchSeq;
      switchTab('reverse');
      await runWithProgress({
        key: 'batch-source', mode: 'task', host: '#op-progress-host',
        get note() { return seq === searchSeq ? '#rev-gallery-result' : null; }, label: '搜索来源', unit: '个',
        scanText: '正在搜索来源…',
        task: {
          fixedId: 'batch-source',
          start: async () => {
            const r = await api('/api/library/batch-source-search', { method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ artwork_ids: aids }) });
            if (!r || !['started', 'ok'].includes(String(r.status))) {
              throw new Error((r && (r.error || r.message)) || '搜索来源启动失败');
            }
            return r;
          },
          read: () => api('/api/reverse/status'),
          idOf: () => 'batch-source',
          snapshotOf: () => ({ status: 'ok',
            src_search: { running: true, batch: { done: 0, total: aids.length } } }),
          intervalMs: 1500,
          map: {
            // 启动后的第一两次查询可能还没看到 src_search → 先按运行中处理, 不误判完成
            running: s => !!(s && (!s.src_search || s.src_search.running)),
            error: s => (s.src_search && s.src_search.phase === 'error')
              ? (s.src_search.error || '搜索来源失败') : '',
            result: s => (s.src_search && s.src_search.batch) || null,
            stage: () => '搜索来源',
            done: s => (s.src_search && s.src_search.batch && s.src_search.batch.done) || 0,
            total: s => (s.src_search && s.src_search.batch && s.src_search.batch.total) || 0,
            current: s => (s.src_search && s.src_search.current) || '',
          },
          onState: (s) => {
            if (seq !== searchSeq) return;
            renderReverseTasks(s);
            const b = (s.src_search && s.src_search.batch) || {};
            $('#rev-gallery-result').innerHTML =
              `<div class="hint">🔄 搜索来源 ${b.done || 0}/${b.total || 0}`
              + (s.src_search && s.src_search.current
                ? ` · 当前 ${esc(s.src_search.current)}` : '') + '…</div>';
          },
        },
        onDone: (b) => {
          if (seq !== searchSeq) return;
          if (b) {
            const allowed = new Set(aids.map(String));
            const items = (b.items || []).filter(it => allowed.has(String(it.artwork_id)));
            renderBatchSourceResult({ ...b, items });
          }
          else $('#rev-gallery-result').innerHTML = '<div class="hint">搜索来源已完成</div>';
        },
        onError: (e) => {
          if (seq !== searchSeq) return;
          $('#rev-gallery-result').innerHTML =
            `<div class="hint err-text">搜索来源失败: ${esc(e.message)}</div>`;
        },
      });
    }

    let _batchSourceItems = [];   // 最近一次「批量搜索来源」的结果, 供逐条/一键应用

    // 把某条批量搜索结果写入作品 (来源/来源URL/来源作者/作者) —— 一键完成, 不用手抄
    async function applyBatchSource(i) {
      return writeBatchItem(_batchSourceItems[i], batchRevision);
    }

    async function writeBatchItem(it, revision) {
      if (!it || it.applied || writing.has(it)) return false;
      const body = { artwork_id: it.artwork_id };
      if (it.url) body.source_url = it.url;
      if (it.site) body.source = it.site;
      const sa = it.handle || it.author_name || '';
      if (sa) body.source_author = sa;
      if (it.author_name) body.author_name = it.author_name;
      if (it.author_id) body.author_id = it.author_id;
      if (Object.keys(body).length <= 1) { toast('该条目没有可写入的信息', 'info'); return; }
      writing.add(it);
      try {
        const r = await api('/api/library/source-set', { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        // api() 对「带 JSON 的错误响应」不抛异常 → 必须显式判 status,
        // 否则写入失败也会被标成「已写入」(显示成功但库里没变)
        if (!r || r.status !== 'ok') throw new Error((r && r.error) || '写入失败');
        it.applied = true;
        if (revision === batchRevision) paintBatchResult();
        toast(`已写入 ${it.artwork_id} 的来源 ✓`, 'ok');
        return true;
      } catch (e) {
        toast(`写入 ${it.artwork_id} 失败: ` + e.message, 'err');
        return false;
      } finally { writing.delete(it); }
    }

    async function applyAllBatchSource() {
      const revision = batchRevision;
      const todo = [];
      _batchSourceItems.forEach(x => {
        if (!x.applied && (x.status === 'hit' || x.site || x.url)) todo.push(x);
      });
      if (!todo.length) { toast('没有可应用的条目', 'info'); return; }
      if (!confirm(`将把 ${todo.length} 条来源信息写入对应作品（不会覆盖已有的 pixiv 作者），继续？`)) return;
      await runWithProgress({
        key: 'batch-source-apply', host: '#op-progress-host',
        label: '应用来源', unit: '条', scanText: '正在写入来源…',
        request: {
          run: async ({ report }) => {
            let written = 0;
            for (let n = 0; n < todo.length; n += 1) {
              const it = todo[n];
              report({ stage: '正在写入来源', done: n, total: todo.length,
                       current: it.artwork_id || '' });
              if (await writeBatchItem(it, revision)) written++;
              report({ done: n + 1, total: todo.length });
            }
            return { n: todo.length, written };
          },
          timeout: 300000,
        },
        onDone: ({ n, written }) => toast(`来源应用完成：写入 ${written} 条，未写入 ${n - written} 条`,
          n === written ? 'ok' : 'err'),
        onError: (e) => toast('应用来源失败: ' + e.message, 'err'),
      });
    }

    function renderBatchSourceResult(b) {
      ++batchRevision;
      batchSummary = { auto_classified: b.auto_classified || 0 };
      _batchSourceItems = (b.items || []).map(item => ({ ...item }));
      paintBatchResult();
    }

    function paintBatchResult() {
      const b = batchSummary;
      const items = _batchSourceItems;
      const stTxt = { classified: '✅ 已归类', hit: '🎯 命中', miss: '— 未命中',
                      error: '✖ 失败', queued: '… 未处理', pending: '… 未处理' };
      const rows = items.map((it, i) => {
        const link = it.url ? `<a href="${esc(it.url)}" target="_blank" rel="noopener">打开</a>` : '';
        const extra = it.error ? `<span class="err-text">${esc(it.error)}</span>`
          : esc([it.label, it.site, it.author_name, it.handle].filter(Boolean).join(' · '));
        let act = '';
        if (it.applied) act = '<span style="color:var(--success)">✓ 已写入</span>';
        else if (it.status === 'hit' || it.site || it.url)
          act = `<button class="btn accent" style="padding:2px 8px;font-size:12px"`
            + ` data-sources-action="applyBatchSource" data-index="${i}" data-batch="${batchRevision}">✅ 应用</button>`;
        return `<tr><td style="padding:4px 8px">${esc(it.artwork_id)}</td>`
          + `<td style="padding:4px 8px">${stTxt[it.status] || esc(it.status)}</td>`
          + `<td style="padding:4px 8px">${extra}</td>`
          + `<td style="padding:4px 8px">${link}</td>`
          + `<td style="padding:4px 8px">${act}</td></tr>`;
      }).join('');
      const hitN = items.filter(x => x.status === 'hit').length;
      const doneN = items.filter(x => x.applied).length;
      const restN = items.filter(x => !x.applied && (x.status === 'hit' || x.site || x.url)).length;
      $('#rev-gallery-result').innerHTML =
        `<div class="hint">完成：共 ${items.length} 个 · 自动归类 ${b.auto_classified || 0} 个`
        + ` · 反搜命中 ${hitN} 个`
        + (doneN ? ` · 已写入 ${doneN} 条` : '')
        + `</div>`
        + (restN ? `<div style="margin:8px 0"><button class="btn accent"`
            + ` data-sources-action="applyAllBatchSource" data-batch="${batchRevision}">✅ 一键应用全部（${restN} 条）</button></div>` : '')
        + `<table style="width:100%;font-size:12px;border-collapse:collapse;margin-top:6px">`
        + `<thead><tr><th style="text-align:left;padding:4px 8px">作品</th>`
        + `<th style="text-align:left;padding:4px 8px">结果</th>`
        + `<th style="text-align:left;padding:4px 8px">详情</th>`
        + `<th style="text-align:left;padding:4px 8px">链接</th>`
        + `<th style="text-align:left;padding:4px 8px">操作</th></tr></thead>`
        + `<tbody>${rows}</tbody></table>`
        + `<div class="hint" style="margin-top:8px">「应用」= 写入来源站点/来源URL/来源作者`
        + `（若反搜给出作者，一并建作者并关联，但不会覆盖已有 pixiv 作者）。</div>`;
    }

    // 🔎 搜索来源: 先解析已记录 URL 归类(快) → 无/解析不出才 SauceNAO 反搜 → 未命中填 URL
    async function sourceSearch(aid) {
      const seq = ++detectSeq;
      const before = opModalSeq();
      let det;
      try {
        det = await api('/api/library/source-detect?artwork_id=' + encodeURIComponent(aid));
        if (apiErr(det)) throw new Error(apiErr(det));
      } catch (e) {
        if (seq === detectSeq && before === opModalSeq()) toast('检测来源失败: ' + e.message, 'err');
        return;
      }
      if (seq !== detectSeq || before !== opModalSeq()) return;
      const d = det.detected;
      if (det.has_url && d) {           // 有 URL 且能归类 → 确认
        // 本地占位作品 (merged_/ext_) 命中 pixiv 作品 ID → 主推「认领转正」(ID/标题/作者/页数一次性合并回来)
        const canClaim = d.site === 'pixiv' && d.artwork_id
          && !/^\d+$/.test(String(aid)) && String(aid) !== String(d.artwork_id);
        openLibModal(`🔎 搜索来源 · ${esc(aid)}`,
          `<div class="hint">已记录来源 URL，识别为 <b>${esc(d.label)}</b>${d.note ? '（' + esc(d.note) + '）' : ''}：</div>
           <div class="modal-field"><input type="text" value="${esc(det.url)}" readonly>
             <a class="btn ghost" href="${esc(det.url)}" target="_blank" rel="noopener"
                style="margin-top:6px;display:inline-block">🔗 打开这个链接（新标签页）</a></div>
           ${d.artwork_id ? `<div class="hint">识别到 Pixiv 作品 ID：<b>${esc(d.artwork_id)}</b></div>` : ''}
           ${canClaim ? `<div class="hint" style="margin-top:6px">这个本地作品还是占位 ID <b>${esc(aid)}</b>。认领转正会：拉取网页标题/作者/页数，按文件名页码合并为 <b>#${esc(d.artwork_id)}</b> 本体，文件规范化重命名，占位记录删除。</div>` : ''}
           <div class="modal-actions">
             ${canClaim
               ? `<button class="btn accent" data-sources-action="claimPixiv" data-id="${esc(aid)}" data-pid="${esc(d.artwork_id)}">✅ 认领为 pixiv 作品 #${esc(d.artwork_id)}</button>`
               : `<button class="btn accent" data-sources-action="applySource" data-id="${esc(aid)}" data-site="${esc(d.site)}" data-url="${esc(det.url)}">✅ 确认归类来源</button>`}
             ${canClaim ? `<button class="btn ghost" data-sources-action="applySource" data-id="${esc(aid)}" data-site="${esc(d.site)}" data-url="${esc(det.url)}">仅记录来源</button>` : ''}
             <button class="btn ghost" data-sources-action="editSourceUrl" data-id="${esc(aid)}" data-url="${esc(det.url)}">✏️ 修改 URL</button>
             <button class="btn ghost" data-sources-action="closeLibModal">关闭</button>
           </div>`);
        return;
      }
      if (det.has_url) {                // 有 URL 但站点未知 → 可改或反搜
        openLibModal(`🔎 搜索来源 · ${esc(aid)}`,
          `<div class="hint">已记录 URL 但未能识别站点：</div>
           <div class="modal-field"><input type="text" value="${esc(det.url)}" readonly>
             <a class="btn ghost" href="${esc(det.url)}" target="_blank" rel="noopener"
                style="margin-top:6px;display:inline-block">🔗 打开这个链接（新标签页）</a></div>
           <div class="modal-actions">
             <button class="btn ghost" data-sources-action="editSourceUrl" data-id="${esc(aid)}" data-url="${esc(det.url)}">✏️ 修改 URL</button>
             <button class="btn accent" data-sources-action="runSourceSearch" data-id="${esc(aid)}">🔎 进反搜</button>
             <button class="btn ghost" data-sources-action="closeLibModal">关闭</button>
           </div>`);
        return;
      }
      return runSourceSearch(aid);             // 无 URL → 直接反搜
    }

    async function runSourceSearch(aid, forceSauce) {
      // 图库「进反搜」: 进度并入反搜页任务表逐行显示, 完成后在页内渲染结果 (不再弹窗)
      // forceSauce=true: 忽略文件名捷径, 强制上传 SauceNAO 以图搜图核对
      if (searchBusy()) return;
      resetGallerySearch();
      const seq = searchSeq;
      switchTab('reverse');
      galleryAid = String(aid);
      const mineSs = s => String(((s || {}).src_search || {}).artwork_id || '') === String(aid);
      await runWithProgress({
        key: 'source-search-single', mode: 'task', host: '#op-progress-host',
        get note() { return seq === searchSeq ? '#rev-gallery-result' : null; }, label: '搜索来源', unit: '张',
        scanText: '正在搜索来源…', noteCurrent: true,
        task: {
          fixedId: 'source-search-single',
          start: async () => {
            const r = await api('/api/library/source-search', { method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ artwork_id: aid,
                                     saucenao: forceSauce ? 'force' : '' }) });
            if (!r || !['started', 'ok'].includes(String(r.status))) {
              throw new Error((r && (r.error || r.message)) || '反搜启动失败');
            }
            return r;
          },
          read: () => api('/api/reverse/status'),
          idOf: () => 'source-search-single',
          // 启动回执只表示已受理: 不伪造 total/done, 首查由共用层立即发出;
          // 首查 running 后 180ms 再补查一次 (后台常在几十毫秒内完成), 之后回到 1s。
          snapshotOf: () => ({ status: 'started',
            src_search: { running: true, artwork_id: String(aid), phase: 'running',
                          current: '' } }),
          intervalMs: 1000,
          fastFollowUpMs: 180,
          map: {
            running: s => mineSs(s) && !!s.src_search.running,
            error: s => (mineSs(s) && s.src_search.phase === 'error')
              ? (s.src_search.error || '反搜失败') : '',
            result: s => mineSs(s) ? s.src_search.result : null,
            stage: () => '正在搜索来源…',
            // 拿到真实页数前用流动; 单页长等待也用流动, 多页且有逐页结果才计数
            done: s => {
              if (!mineSs(s)) return 0;
              const ss = s.src_search;
              return Number(ss.total || 0) > 1 ? (ss.done || 0) : 0;
            },
            total: s => {
              if (!mineSs(s)) return 0;
              const n = Number(s.src_search.total || 0);
              return n > 1 ? n : 0;
            },
            current: s => mineSs(s) ? (s.src_search.current || '') : '',
          },
          onState: (s) => { if (seq === searchSeq && mineSs(s)) renderReverseTasks(s); },
        },
        onDone: async (hits) => {
          if (seq !== searchSeq) return;
          galleryAid = null;
          await loadReverseStatus();
          if (seq === searchSeq) renderGallerySearchResult(aid, hits || []);
        },
        onError: (e) => {
          if (seq !== searchSeq) return;
          galleryAid = null;
          $('#rev-gallery-result').innerHTML =
            `<div class="hint err-text">反搜失败: ${esc(e.message)}</div>` + urlFormHtml(aid, '');
        },
      });
    }

    function renderGallerySearchResult(aid, hits) {
      const rows = hits.length ? hits.map(h => {
        if (h.error) return `<tr><td class="hint">${esc(h.file || '')}</td><td class="err">${esc(h.error)}</td></tr>`;
        if (h.site === 'pixiv' && h.artwork_id) {
          // 身份来源标清楚: 文件名自带ID (待人工确认) / SauceNAO 以图搜图
          const idTag = h.author_src === 'filename'
            ? ' <span class="tag idx" title="作品 ID 提取自文件名（优先级高于 SauceNAO 识图），尚未人工核对">🟡 文件名自带ID·待确认</span>'
            : ' <span class="tag ok" title="SauceNAO 以图搜图命中">✓ 以图搜图命中</span>';
          return `<tr><td class="hint">${esc(h.file)}</td><td>✅ 命中 Pixiv <b>#${esc(h.artwork_id)}</b>${h.page !== undefined ? ' · p' + esc(h.page) : ''}${h.author_name ? ' · ' + esc(h.author_name) : ''}${idTag}</td></tr>`;
        }
        if (h.site && h.url) {
          const nm = h.author_name || h.handle || '';
          // 作者名的来源要说清楚: 网页当前值(权威) / URL 账号 / 第三方索引快照(可能过时)
          const srcTag = h.author_src === 'saucenao_index'
            ? ' <span class="tag idx" title="这是 SauceNAO 结果卡上的名字 —— 它自己的索引快照。作者改过名，这里就一直是旧名；请以源网页为准。">⚠ 索引名·可能过时</span>'
            : (h.author_src === 'page'
              ? ' <span class="tag ok" title="作者名读取自源网页当前内容（与 pixiv 同思路）">✓ 网页当前</span>' : '');
          // 链接必须能点 (反搜给的链接只能复制粘贴) —— 站点名与 URL 都是链接
          const u = esc(h.url);
          return `<tr><td class="hint">${esc(h.file)}</td><td>🔍 命中 <a href="${u}" target="_blank" rel="noopener"><b>${esc(SITE_BADGE[h.site] || h.site)}</b></a>${nm ? ' · ' + esc(nm) : ''}${srcTag}<div class="hint"><a href="${u}" target="_blank" rel="noopener">${u}</a></div></td></tr>`;
        }
        return `<tr><td class="hint">${esc(h.file)}</td><td class="hint">未命中 / 无有效来源</td></tr>`;
      }).join('') : '<tr><td colspan="2" class="hint">无结果</td></tr>';
      // 首选 pixiv 命中, 其次任意站点
      const firstPixiv = hits.find(h => h && h.site === 'pixiv' && h.artwork_id);
      const firstOther = hits.find(h => h && h.site && h.site !== 'pixiv' && h.url);
      // 本地占位作品 (merged_/ext_) → 可以直接「认领转正」为命中的 pixiv 作品本体
      const canClaim = !!(firstPixiv && !/^\d+$/.test(String(aid))
        && String(aid) !== String(firstPixiv.artwork_id));
      const onlyFilename = !!(firstPixiv && hits.every(h => !h || h.error
        || (h.site === 'pixiv' && h.artwork_id === firstPixiv.artwork_id && h.author_src === 'filename')));
      // 第三方索引名绝不预填进库: SauceNAO 卡片名可能是旧名 (例如 ying yi / qing ying)。
      // 只有「读自源网页」或「URL 里的账号」才自动带作者; 索引名仅提示, 由用户核对后自己填。
      const otherIdx = !!(firstOther && firstOther.author_src === 'saucenao_index');
      const otherName = firstOther ? (otherIdx ? '' : (firstOther.author_name || firstOther.handle || '')) : '';
      const hitNote = firstPixiv
        ? (canClaim
            ? `<div class="hint" style="margin:6px 0">这个本地作品还是占位 ID <b>${esc(aid)}</b>。认领转正会：拉取网页标题/作者/总页数，按文件名页码合并为 <b>#${esc(firstPixiv.artwork_id)}</b> 本体，文件规范重命名，占位记录删除；身份对不上会拒绝，不覆盖已有图。</div>
               <div class="modal-actions">
                 <button class="btn accent" data-sources-action="claimPixiv" data-id="${esc(aid)}" data-pid="${esc(firstPixiv.artwork_id)}">✅ 认领为 pixiv 作品 #${esc(firstPixiv.artwork_id)}（转正合并）</button>
                 <button class="btn ghost" data-sources-action="applySourceAny" data-id="${esc(aid)}" data-site="pixiv" data-url="https://www.pixiv.net/artworks/${esc(firstPixiv.artwork_id)}" data-handle="" data-name="${esc(firstPixiv.author_name || '')}" data-author="${esc(firstPixiv.author_id || '')}">仅记录来源</button>
               </div>
               ${onlyFilename ? `<div class="modal-actions"><button class="btn ghost" data-sources-action="runSourceSearch" data-id="${esc(aid)}" data-force="true">🔎 仍要用 SauceNAO 以图搜图核对</button></div>` : ''}`
            : `<div class="hint">确认后写入：来源 = pixiv，作品页 = <a href="https://www.pixiv.net/artworks/${esc(firstPixiv.artwork_id)}" target="_blank" rel="noopener"><b>https://www.pixiv.net/artworks/${esc(firstPixiv.artwork_id)}</b></a>${firstPixiv.author_name ? '，作者 = <b>' + esc(firstPixiv.author_name) + '</b>' : ''}</div>
               <div class="modal-actions"><button class="btn accent" data-sources-action="applySourceAny" data-id="${esc(aid)}" data-site="pixiv" data-url="https://www.pixiv.net/artworks/${esc(firstPixiv.artwork_id)}" data-handle="" data-name="${esc(firstPixiv.author_name || '')}" data-author="${esc(firstPixiv.author_id || '')}">✅ 确认为 pixiv 作品</button></div>`)
        : firstOther
          ? `<div class="hint">确认后写入：来源 = <b>${esc(SITE_BADGE[firstOther.site] || firstOther.site)}</b>，链接 = <a href="${esc(firstOther.url)}" target="_blank" rel="noopener"><b>${esc(firstOther.url)}</b></a>${firstOther.handle ? '，作者 = <b>@' + esc(firstOther.handle) + '</b>' : ''}</div>
             ${otherIdx ? `<div class="hint warn-text">⚠ 只从第三方索引拿到旧名 <b>${esc(firstOther.author_name || '')}</b>，<b>不会自动写入作者</b>。请先打开上面的源网页核对当前作者名，确认来源后再用「✏️ 编辑作品」填作者。</div>` : ''}
             <div class="modal-actions"><button class="btn accent" data-sources-action="applySourceAny" data-id="${esc(aid)}" data-site="${esc(firstOther.site)}" data-url="${esc(firstOther.url)}" data-handle="${esc(firstOther.handle || '')}" data-name="${esc(otherName)}" data-author="${esc(firstOther.author_id || '')}">✅ 确认为 ${esc(SITE_BADGE[firstOther.site] || firstOther.site)} 来源</button></div>`
          : `<div class="hint">反搜没有有效命中（pixiv/推特/ArtStation/DeviantArt 等均无）。可手动填写来源 URL（保存后自动识别站点）：</div>`;
      $('#rev-gallery-result').innerHTML =
        `<div class="rev-section-title">📋 图库作品 <b>#${esc(aid)}</b> · 反搜结果</div>
         <div class="tidy-table-wrap"><table class="table"><thead><tr><th>文件</th><th>结果</th></tr></thead><tbody>${rows}</tbody></table></div>
         ${hitNote}${urlFormHtml(aid, '')}`;
    }

    function urlFormHtml(aid, cur) {
      return `<div class="modal-field"><label>来源 URL</label>
        <input id="lib-src-url" type="url" value="${esc(cur)}" placeholder="https://…（pixiv / twitter / bilibili / ggac / danbooru 等）"></div>
        <div class="modal-actions"><button class="btn accent" data-sources-action="saveSourceUrl" data-value="${esc(aid)}">💾 保存 URL</button></div>`;
    }

    async function saveSourceUrl(aid, button) {
      const owner = opModalSeq();
      const seq = ++detectSeq;
      const form = button?.closest('#lib-modal, #rev-gallery-result');
      const field = form ? form.querySelector('#lib-src-url') : $('#lib-src-url');
      const url = (field.value || '').trim();
      try {
        const r = await api('/api/library/source-set', { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ artwork_id: aid, source_url: url }) });
        if (apiErr(r)) throw new Error(apiErr(r));
        if (seq !== detectSeq || owner !== opModalSeq()) { loadLibrary(); return; }
        if (opModalSame(owner)) closeLibModal();
        if (r && r.reidentified && r.reidentified.length) {
          // 身份已纠正为 ext_ (merged_ 主键作废) → 必须刷新后再操作, 不能拿旧 ID 继续请求
          const nid = r.reidentified[0].new;
          toast('URL 已保存' + reidentifyNote(r), 'ok');
          await loadLibrary();
          if (seq === detectSeq && owner === opModalSeq()) sourceSearch(nid);
          return;
        }
        toast('URL 已保存，识别来源中…', 'ok');
        sourceSearch(aid);   // 保存后重新 detect 归类
      } catch (e) { toast('保存 URL 失败: ' + e.message, 'err'); }
    }

    async function applySource(aid, source, url) {
      const owner = opModalSeq();
      try {
        const r = await api('/api/library/source-set', { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ artwork_id: aid, source_url: url, source }) });
        if (apiErr(r)) throw new Error(apiErr(r));
        toast('已归类来源：' + source + reidentifyNote(r), 'ok');
        if (opModalSame(owner)) closeLibModal();
        loadLibrary();
      } catch (e) { toast('归类失败: ' + e.message, 'err'); }
    }

    // 作品身份被纠正 (merged_ → ext_) 时给一句说明, 否则用户会奇怪"作品怎么换了个 ID"
    function reidentifyNote(r) {
      const rk = (r && r.reidentified) || [];
      return rk.length ? `　已按真实来源纠正身份：${rk[0].old} → ${rk[0].new}` : '';
    }

    // 通用来源确认: source=site + 来源 URL + 作者 handle (source_author) + 作者名/作者ID (建库关联)
    async function applySourceAny(aid, site, url, handle, authorName, authorId) {
      const owner = opModalSeq();
      try {
        const body = { artwork_id: aid, source_url: url, source: site };
        if (handle) body.source_author = handle;
        if (authorName) body.author_name = authorName;
        if (authorId) body.author_id = authorId;
        const r = await api('/api/library/source-set', { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const e2 = apiErr(r);
        if (e2) { toast('归类失败: ' + e2, 'err'); return; }
        toast('已归类来源：' + (SITE_BADGE[site] || site) + (handle ? ' @' + handle : '') + (authorName ? ' · 作者 ' + authorName : '') + reidentifyNote(r), 'ok');
        if (opModalSame(owner)) closeLibModal();
        loadLibrary();
      } catch (e) { toast('归类失败: ' + e.message, 'err'); }
    }

    async function editSourceUrl(aid, cur) {
      openLibModal(`✏️ 修改来源 URL · ${esc(aid)}`, `<div class="hint">修改来源 URL（保存后自动重新识别站点）：</div>` + urlFormHtml(aid, cur));
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      $('#lib-batch-srcsearch').addEventListener('click', batchSourceSearch);
      document.addEventListener('click', event => {
        const button = event.target.closest('[data-sources-action]');
        if (!button || button.disabled) return;
        const d = button.dataset;
        if (d.batch != null && Number(d.batch) !== batchRevision) return;
        switch (d.sourcesAction) {
          case 'sourceSearch': return sourceSearch(d.value);
          case 'applyBatchSource': return applyBatchSource(Number(d.index));
          case 'applyAllBatchSource': return applyAllBatchSource();
          case 'claimPixiv': return claimPixiv(d.id, d.pid);
          case 'applySource': return applySource(d.id, d.site, d.url);
          case 'editSourceUrl': return editSourceUrl(d.id, d.url);
          case 'closeLibModal': return closeLibModal();
          case 'runSourceSearch': return runSourceSearch(d.id, d.force === 'true');
          case 'applySourceAny': return applySourceAny(d.id, d.site, d.url, d.handle, d.name, d.author);
          case 'saveSourceUrl': return saveSourceUrl(d.value, button);
        }
      });
    }

    return {
      bind, sourceSearch, runSourceSearch, batchSourceSearch, applyBatchSource,
      applyAllBatchSource, renderBatchSourceResult, resetGallerySearch, getGalleryAid: () => galleryAid,
      saveSourceUrl, applySource, applySourceAny,
    };
  }

  window.VixiqLibrarySources = { create };
})();
