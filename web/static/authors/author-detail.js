(function () {
  'use strict';

  function create({
    $, $$, api, apiErr, toast, esc, sourceLabel, openLibModal, closeLibModal, opModalSeq,
    authorStatusTag, authorFollowHtml, loadAuthors, loadLibFacets, setLastAction, loadLibrary,
    libFilterByAuthor, openReconcile,
  }) {
    let detailSeq = 0;

    // 作者主页链接 (danbooru 式): 优先用**记录的第一条来源链接**, 其次 pixiv 官方主页。
    // (链接是多条的, 顺序即优先级 —— 要它打开哪个站就把它放第一条)
    function authorHomeUrl(x) {
      const first = ((x && x.urls) || []).find(u => u && u.url);
      if (first) return first.url;
      if (x && x.pixiv_url) return x.pixiv_url;
      if (x && /^\d+$/.test(String(x.author_id))) return 'https://www.pixiv.net/users/' + x.author_id;
      return '';
    }

    // 作者详情弹窗: 现用名 + 所有曾用名 + 各主页链接 (对齐 danbooru 的作者卡片)
    async function showAuthorDetail(authorId) {
      const request = ++detailSeq;
      const modal = opModalSeq();
      let a = null;
      try {
        const r = await api('/api/library/authors?q=' + encodeURIComponent(authorId) + '&limit=20');
        a = (r.items || []).find(x => String(x.author_id) === String(authorId));
      } catch (e) {}
      if (request !== detailSeq || modal !== opModalSeq()) return;
      if (!a) { toast('未找到作者', 'err'); return; }
      const isPixiv = /^\d+$/.test(String(a.author_id));
      // 来源链接 (可多条): 站点标签 + @账号, 可点开; 顺序即优先级 (🌐 按钮用第一条)
      const urlList = (a.urls || []);
      const siteLabelOf = (u) => u.label || sourceLabel(u.site) || u.site || '链接';
      const links = urlList.map(u =>
        `<a href="${esc(u.url)}" target="_blank" rel="noopener">${esc(siteLabelOf(u))}${u.handle ? ' @' + esc(u.handle) : ''}</a>`);
      if (!urlList.length) {
        // 兼容老数据: 只有 pixiv_url / twitter 两列时也照常显示
        if (isPixiv) links.push(`<a href="https://www.pixiv.net/users/${esc(a.author_id)}" target="_blank" rel="noopener">pixiv 主页</a>`);
        if (a.pixiv_url) links.push(`<a href="${esc(a.pixiv_url.startsWith('http') ? a.pixiv_url : 'https://' + a.pixiv_url)}" target="_blank" rel="noopener">主页</a>`);
        if (a.twitter) {
          const tw = a.twitter.trim().replace(/^@/, '');
          links.push(`<a href="${/^https?:/.test(a.twitter) ? a.twitter : 'https://x.com/' + esc(tw)}" target="_blank" rel="noopener">X（推特）</a>`);
        }
      }
      // 记了 pixiv 主页链接 (users/数字) 且现在还是「本地作者」→ 提供一键绑定成真 pixiv 作者
      const pixivLink = urlList.find(u => u.site === 'pixiv' && /^\d+$/.test(String(u.handle || '')));
      const bindBtn = (!isPixiv && pixivLink)
        ? `<button class="btn accent" data-detail-action="bindAuthorPixiv" data-id="${esc(a.author_id)}" data-target="${esc(pixivLink.handle)}"
             title="把该作者的全部作品迁到 pixiv 作者名下（作者行合并、磁盘文件夹一起改名）">🔗 绑定为 pixiv 作者（ID ${esc(pixivLink.handle)}）</button>`
        : '';
      const aliases = (a.aliases || []).length ? `<span>${a.aliases.map(esc).join('、')}</span>` : '<span class="muted">—</span>';
      openLibModal(`作者详情 · ${a.name || authorId}`, `
        <div class="lib-edit-form">
          <label>作者名 <b>${esc(a.name || a.author_id)}</b></label>
          <label>ID <span class="mono">${esc(a.author_id)}</span></label>
          <label>曾用名 ${aliases}</label>
          <label>状态 ${authorStatusTag(a.status)}</label>
          <label>作品数 ${a.count ?? 0}</label>
          <label>来源链接 <span class="auth-links">${links.length ? links.join(' · ') : '<span class="muted">无（可在「✏️ 编辑作者」里添加，支持多条）</span>'}</span></label>
          <div class="btn-row">
            <button class="btn accent" data-name="${esc(a.name || a.author_id)}"
              data-detail-action="libFilterByAuthor" data-id="${esc(a.author_id)}"
              title="查看库内该作者的图片">📚 查看库内作品（${a.count ?? 0}）</button>
            ${isPixiv ? authorFollowHtml(a.author_id) : ''}
            ${bindBtn}
            <button class="btn ghost" data-detail-action="openReconcile" data-id="${esc(a.author_id)}"
              title="作者对账台">🗂️ 作者对账台</button>
            <button class="btn ghost" data-detail-action="closeLibModal">关闭</button>
          </div>
        </div>`, { lg: true });
    }

    // 🔄 定向刷新**单个作者** (轻量自检): 只联网核对这一个人的现用名与存续状态。
    // 编辑完作者还要等全量自检才更新状态 —— 不合理; 这里 1 次 HTTP 就够。
    async function refreshAuthor(authorId, opts) {
      const silent = !!(opts && opts.silent);
      if (!/^\d+$/.test(String(authorId))) {
        if (!silent) toast('本地作者没有 pixiv 账号可核对（可记上 pixiv 主页链接后绑定）', 'err');
        return false;
      }
      try {
        const r = await api('/api/library/author-refresh', { method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ author_id: String(authorId) }) });
        const err = apiErr(r);
        if (err) throw new Error(err);
        if (!silent) {
          toast(`🔄 已刷新「${r.name || authorId}」：`
            + (r.author_status === 'alive' ? '活跃中' : '已注销')
            + (r.renamed ? '（已同步新名字）' : '')
            + (r.folder_renamed ? '，磁盘文件夹已改名' : ''), 'ok');
        }
        loadAuthors({ resetPage: false }); loadLibFacets();
        setLastAction('author', [authorId], '刚刷新的作者');
        return true;
      } catch (e) {
        if (!silent) toast('刷新失败: ' + e.message, 'err');
        return false;
      }
    }

    // 把本地作者绑定到真实 pixiv 作者 ID (链接产生关联的核心动作)
    async function bindAuthorPixiv(authorId, pixivId) {
      if (!confirm(`把该作者的全部作品绑定到 pixiv 作者 ID ${pixivId}？\n\n`
        + `· 作品会从本地作者迁到这个 pixiv 作者名下（作者行合并，曾用名/链接跟着走）\n`
        + `· 磁盘文件夹会按新身份改名（名字_local_xxx → 名字_${pixivId}）\n`
        + `· 文件会归拢到作者文件夹（如 #其他来源#/… → 作者名_${pixivId}/ 下的来源子夹）\n`
        + `· 之后体检的「作者改名同步 / 存续状态」也会认得他\n\n`
        + `不确定是不是同一人时请先取消 —— 同名不代表同一人。`)) return;
      try {
        const r = await api('/api/library/author-bind-pixiv', { method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ author_id: authorId, pixiv_id: String(pixivId) }) });
        const err = apiErr(r) || (r.error || '');
        if (err) throw new Error(err);
        toast(`已绑定到 pixiv 作者「${r.name || pixivId}」（迁移 ${r.artworks || 0} 个作品`
          + (r.folder_renamed ? '，文件夹已改名' : '')
          + (r.files_gathered ? `，归拢 ${r.files_gathered} 个文件` : '') + '）✓', 'ok');
        const gf = r.gather_failed || [];
        if (gf.length) {
          toast(`有 ${gf.length} 个文件没能归拢（多半是同名文件已存在，绝不覆盖）：`
            + gf.slice(0, 2).join('；'), 'err');
        }
        closeLibModal();
        loadAuthors({ resetPage: false }); loadLibFacets(); loadLibrary();
      } catch (e) { toast('绑定失败: ' + e.message, 'err'); }
    }

    // 作者「来源链接」编辑行 (可多条): 站点/账号由后端保存时自动识别, 这里先把已识别的显示出来
    function authorUrlRowHtml(u) {
      const url = (u && u.url) || '';
      const site = (u && u.site) || '';
      const handle = (u && u.handle) || '';
      const label = u && u.label ? u.label : (site ? (sourceLabel(site) || site) : '自动识别');
      const tag = site
        ? `${esc(label)}${handle ? ' @' + esc(handle) : ''}`
        : '保存时自动识别站点';
      return `<div class="auth-url-row">
        <input type="url" class="auth-url-input" value="${esc(url)}" spellcheck="false"
          placeholder="https://…（作者主页 / 作品列表页）">
        <span class="auth-url-tag${site ? ' ok' : ''}">${tag}</span>
        <button class="btn danger icon-btn" title="删掉这条链接"
          data-detail-action="removeUrl">✕</button>
      </div>`;
    }
    function addAuthorUrlRow() {
      const box = $('#author-edit-urls');
      if (box) box.insertAdjacentHTML('beforeend', authorUrlRowHtml(null));
    }

    async function editAuthor(authorId) {
      const request = ++detailSeq;
      const modal = opModalSeq();
      let a = null;
      let r;
      try {
        r = await api('/api/library/authors?q=' + encodeURIComponent(authorId) + '&limit=20');
      } catch (e) {
        if (request === detailSeq && modal === opModalSeq()) toast('读取作者失败: ' + e.message, 'err');
        return;
      }
      a = (r.items || []).find(x => String(x.author_id) === String(authorId));
      if (request !== detailSeq || modal !== opModalSeq()) return;
      if (!a) { toast('未找到作者', 'err'); return; }
      const aliasesVal = esc((a.aliases || []).join('\n'));
      const urlRows = (a.urls || []).map(authorUrlRowHtml).join('');
      openLibModal(`编辑作者 · ${a.name || authorId}`, `
        <div class="lib-edit-form">
          <label>作者名<input id="author-edit-name" type="text" value="${esc(a.name || '')}"></label>
          <label>状态
            <select id="author-edit-status">
              <option value="">（保持不变）</option>
              <option value="alive"${a.status === 'alive' ? ' selected' : ''}>活跃中</option>
              <option value="gone"${a.status === 'gone' ? ' selected' : ''}>已注销</option>
              <option value="unknown"${a.status && a.status !== 'alive' && a.status !== 'gone' ? ' selected' : ''}>未知（未核对过）</option>
            </select>
            <div class="muted" style="font-size:12px;margin-top:2px">状态 = pixiv 账号存续判定。作品来源可能是其他站点（bilibili/X/GGAC…），但只要作者有 pixiv 账号，就按 pixiv 账号是否注销判定。</div>
          </label>
          <label>曾用名（每行一个，留空则清空）<textarea id="author-edit-aliases" rows="5" placeholder="一个曾用名占一行">${aliasesVal}</textarea></label>
          <div class="modal-field">
            <label>来源链接（可多条：pixiv / X / bilibili / GGAC / danbooru… 的主页）</label>
            <div id="author-edit-urls">${urlRows}</div>
            <div class="btn-row" style="margin-top:6px">
              <button class="btn ghost" data-detail-action="addAuthorUrlRow">＋ 添加一条链接</button>
            </div>
            <div class="muted" style="font-size:12px;margin-top:4px">
              链接是<strong>有用的</strong>，不只是记录：保存时会自动识别站点与账号 ——
              ① 记上 <code>https://x.com/xxx</code>，该作者名下「来源=X 但没记账号」的作品会自动补上 <code>@xxx</code>（归档子夹/显示随之正确）；
              ② 记上 pixiv 主页 <code>pixiv.net/users/12345</code>，本地作者可一键<strong>绑定成真正的 pixiv 作者</strong>（作品迁移、文件夹改名、参与改名与存续同步）；
              ③ 作者管理里可直接按链接/账号搜索；🌐 按钮打开排在第一位的链接。
            </div>
          </div>
          <div class="btn-row">
            <button class="btn accent" data-detail-action="saveAuthorEdit" data-id="${esc(authorId)}">💾 保存</button>
            <button class="btn ghost" data-detail-action="refreshAuthor" data-id="${esc(authorId)}"
              title="只刷新这一个作者：联网核对现用名与存续状态（1 次请求，不用跑全量自检）">🔄 联网刷新状态</button>
            <button class="btn ghost" data-detail-action="closeLibModal">取消</button>
          </div>
        </div>`, { lg: true });
    }

    async function saveAuthorEdit(authorId) {
      const name = $('#author-edit-name').value.trim();
      const status = $('#author-edit-status').value || null;
      const aliasesText = $('#author-edit-aliases').value.trim();
      const aliases = aliasesText.split('\n').map(s => s.trim()).filter(Boolean);
      const urlInputs = $$('#author-edit-urls .auth-url-input');
      const urls = urlInputs.map(i => i.value.trim()).filter(Boolean);
      const hadUrls = urlInputs.length > 0;   // 原本就有链接行 = 这次可能是在清空/修改
      if (!name && !status && !aliasesText && !hadUrls && !urls.length) {
        toast('没有任何修改', 'err'); return;
      }
      try {
        const r = await api('/api/library/author-edit', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ author_id: authorId, name: name || null, status,
                                 aliases, urls }),
        });
        const err = apiErr(r);
        if (err) throw new Error(err);
        const filled = r.source_author_filled || 0;
        toast(`已保存 ✓（来源链接 ${(r.urls || []).length} 条`
          + (filled ? `，已按链接回填 ${filled} 个作品的账号` : '') + '）', 'ok');
        closeLibModal(); loadAuthors({ resetPage: false }); loadLibFacets(); loadLibrary();
        // 保存后**自动定向刷新这一个作者**（1 次 HTTP，静默）: 不用再等全量自检更新状态
        if (/^\d+$/.test(String(authorId))) refreshAuthor(authorId, { silent: true });
        else setLastAction('author', [authorId], '刚编辑的作者');
      } catch (e) { toast('保存失败: ' + e.message, 'err'); }
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;

      document.addEventListener('click', event => {
        const el = event.target.closest?.('[data-detail-action]');
        if (!el || el.disabled) return;
        const d = el.dataset;
        switch (d.detailAction) {
          case 'removeUrl': return el.closest('.auth-url-row').remove();
          case 'bindAuthorPixiv': return bindAuthorPixiv(d.id, d.target);
          case 'libFilterByAuthor': closeLibModal(); return libFilterByAuthor(d.id, el);
          case 'openReconcile': closeLibModal(); return openReconcile(d.id);
          case 'closeLibModal': return closeLibModal();
          case 'addAuthorUrlRow': return addAuthorUrlRow();
          case 'saveAuthorEdit': return saveAuthorEdit(d.id);
          case 'refreshAuthor': return refreshAuthor(d.id);
        }
      });
    }

    return { authorHomeUrl, showAuthorDetail, editAuthor, refreshAuthor, bindAuthorPixiv, bind };
  }

  window.VixiqAuthorDetail = { create };
})();
