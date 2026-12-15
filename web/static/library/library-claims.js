(function () {
  'use strict';

  function create({
    api, apiErr, toast, closeLibModal, loadLibrary, esc, loadStats, loadLibFacets,
    openTidyPreview, openLibModal, opModalSeq, opModalSame,
  }) {
    // ✅ 认领转正: 占位作品 (merged_/ext_) → 真正的 pixiv 作品 (拉网页元数据 + 按文件名页码合并)
    async function claimPixiv(aid, pid) {
      const modal = opModalSeq();
      let r;
      try {
        r = await api('/api/library/claim-pixiv', { method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ artwork_id: aid, pixiv_id: pid }) });
      } catch (e) { toast('认领失败: ' + e.message, 'err'); return; }
      if (!r || r.status !== 'ok') {
        toast('认领失败: ' + ((r && (r.message || r.error)) || '未知错误'), 'err');
        return;
      }
      toast(`✅ 已转正为 #${pid}《${r.title || ''}》· ${r.pages.length} 页` +
        (r.files_moved ? ` · 重命名 ${r.files_moved} 个文件` : ''), 'ok');
      if (opModalSame(modal)) closeLibModal();
      loadLibrary();
    }

    // 🪄 认领散落页 (并入「🧹 整理文件夹」预览): 离线扫描结果 → 弹窗内分区 HTML。
    // 勾选后批量转正, 防再次出现「被拆/错并后合不回来」(去掉独立按钮)。
    let claimScanData = [];
    let scanRevision = 0;
    let starting = false;
    function claimSectionHtml(r) {
      const ready = r?.ready || [], mixed = r?.mixed || [];
      scanRevision++;
      claimScanData = ready.map(e => ({ artwork_id: e.old_id, pixiv_id: e.pixiv_id }));
      if (!ready.length && !mixed.length) return '';   // 干干净净就不占版面
      const rows = ready.map((e, i) => {
        const pages = (e.pages || []).map(p => 'p' + p.declared_page).join(', ');
        return `<label class="claim-row" title="${esc(e.old_id)}">
          <input type="checkbox" class="claim-pick" data-idx="${i}" data-scan="${scanRevision}" checked>
          <span class="claim-main">${esc(e.title || e.old_id)}
            <span class="hint">（${esc(e.old_id)}，${e.page_count} 页：${esc(pages)}）</span>
            → <b>pixiv #${esc(e.pixiv_id)}</b></span>
        </label>`;
      }).join('');
      const mixedRows = mixed.map(e => {
        const detail = (e.pages || []).filter(p => p.pid)
          .map(p => `p${p.page_num}→#${p.pid}`).join('，');
        return `<div class="claim-row claim-mixed">⚠ ${esc(e.title || e.old_id)}
          <span class="hint">（${esc(e.old_id)}）的图片分属 ${e.pids.length} 个不同作品：${esc(detail)}
          —— 不能自动认领，请先在图库把它按张拆出，再整理认领。</span></div>`;
      }).join('');
      return `<div class="tidy-claim-section">
        <div class="doc-title">🪄 认领散落的 pixiv 页（被拆/错并到占位作品里的原图）</div>
        <div class="hint" style="margin:4px 0 8px">
          扫描依据：图片文件名自带的 pixiv 作品 ID（如 <code>88007979_p0.png</code>）。
          认领时当场拉取网页标题/作者/总页数，文件规范重命名并合并回正式作品；身份对不上或目标位已被别的图占用会跳过，不覆盖。
          此操作需联网，与下方「执行整理」（纯本地文件归位）互相独立、分别执行。
        </div>
        ${ready.length
          ? `<div style="margin-bottom:6px"><b>✅ 可直接认领转正：${ready.length} 个占位作品</b></div>
             <div class="claim-list">${rows}</div>
             <div class="modal-actions"><button class="btn accent" data-claims-action="startClaimBatch">🪄 认领勾选的 ${ready.length} 个作品</button></div>`
          : ''}
        ${mixed.length ? `<div style="margin:10px 0 6px"><b class="warn-text">⚠ ${mixed.length} 个作品的图片身份混杂，需先人工拆分：</b></div><div class="claim-list">${mixedRows}</div>` : ''}
        ${r.no_id ? `<div class="hint" style="margin-top:8px">另有 ${r.no_id} 个非 pixiv 命名的本地作品（外来源/手工命名），已跳过。</div>` : ''}
        <hr class="tidy-sep">
      </div>`;
    }

    // 认领完成 → 刷新图库后重开「一键整理」预览 (已认领的项会从分区消失)
    async function finishClaimBatch() {
      loadLibrary(); loadStats(); loadLibFacets();
      await openTidyPreview();
    }

    async function startClaimBatch() {
      if (starting || claimPollTimer !== null) {
        toast('已有批量认领任务在运行', 'info');
        return;
      }
      const selected = [...document.querySelectorAll('.claim-pick')].filter(cb => cb.checked);
      const picked = [];
      for (const cb of selected) {
        const row = claimScanData[Number(cb.dataset.idx)];
        if (!row || Number(cb.dataset.scan) !== scanRevision) {
          toast('预览已更新，请重新选择作品', 'err');
          return;
        }
        picked.push(row);
      }
      if (!picked.length) { toast('请勾选至少一个作品', 'err'); return; }
      const owner = opModalSeq();
      starting = true;
      let r;
      try {
        r = await api('/api/library/claim-batch', { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items: picked }) });
      } catch (e) { toast('启动批量认领失败: ' + e.message, 'err'); return; }
      finally { starting = false; }
      if (!r || r.status !== 'started') {
        toast((r && r.message) || '启动失败', 'err');
        return;
      }
      pollClaimBatch(owner, picked.length);
    }

    let claimPollTimer = null;
    function pollClaimBatch(owner, total) {
      const render = (st) => {
        if (!opModalSame(owner)) return;
        const pct = st.total ? Math.round(st.done / st.total * 100) : 0;
        const lines = (st.results || []).map(x => x.ok
          ? `<div>✅ ${esc(x.title || x.pixiv_id)}（#${esc(x.pixiv_id)}，${x.pages} 页${x.files_moved ? '，重命名 ' + x.files_moved : ''}）</div>`
          : `<div class="err-text">❌ ${esc(x.artwork_id)} → #${esc(x.pixiv_id)}：${esc(x.error)}</div>`
        ).join('');
        openLibModal('🪄 批量认领进行中',
          `<div class="hint">${st.done}/${st.total}（${pct}%）· 当前：${esc(st.current || '—')}</div>
           <div class="progress-bar" style="margin:8px 0"><div style="width:${pct}%"></div></div>
           <div class="claim-list">${lines}</div>
           ${st.error ? `<div class="hint err-text" style="margin-top:8px">${esc(st.error)}</div>` : ''}
           ${(!st.running && st.finished_at)
             ? `<div class="modal-actions">
                  <button class="btn accent" data-claims-action="finishClaimBatch">✅ 完成（回到整理预览）</button>
                </div>
                <div class="hint">成功 ${st.ok} 个${st.failed ? `，失败 ${st.failed} 个（见上）` : ''}</div>`
             : ''}`);
        owner = opModalSeq();
      };
      let reading = false;
      let failures = 0;
      const deadline = Date.now() + 600000;
      function failPoll(why) {
        stop();
        toast('查询认领进度失败，请先核对图库，任务可能仍在运行', 'err');
        if (opModalSame(owner)) {
          openLibModal('认领进度查询失败',
            `<div class="hint err-text">${esc(why)}
              请先核对图库确认实际结果，任务可能仍在运行。</div>`);
        }
      }
      function stop() {
        clearInterval(claimPollTimer);
        claimPollTimer = null;
      }
      claimPollTimer = setInterval(async () => {
        if (reading) return;
        if (Date.now() > deadline) {
          stop();
          toast('认领进度查询超时，请重新核对图库', 'err');
          return;
        }
        reading = true;
        let st;
        try { st = await api('/api/library/claim-batch/status'); }
        catch (e) {
          if (++failures >= 3) failPoll((e && e.message) || '进度请求异常');
          return;
        }
        finally { reading = false; }
        if (apiErr(st)) {
          if (++failures >= 3) failPoll(st.message || st.error || '服务返回错误');
          return;
        }
        failures = 0;
        render(st);
        if (!st.running && st.finished_at) {
          stop();
          loadLibrary(); loadStats(); loadLibFacets();
          if (!st.failed && !st.error) toast(`✅ 批量认领完成：${st.ok} 个作品已转正`, 'ok');
          else toast(st.error || `批量认领完成：成功 ${st.ok}，失败 ${st.failed}（详见弹窗）`, 'err');
        }
      }, 1000);
      render({ total, done: 0, current: '启动中…', results: [], running: true });
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      document.addEventListener('change', event => {
        const cb = event.target.closest && event.target.closest('.claim-pick');
        if (!cb) return;
        const section = cb.closest('.tidy-claim-section');
        if (!section) return;
        const btn = section.querySelector('[data-claims-action="startClaimBatch"]');
        if (!btn) return;
        const n = section.querySelectorAll('.claim-pick:checked').length;
        btn.textContent = `🪄 认领勾选的 ${n} 个作品`;
        btn.disabled = n === 0;
      });
      document.addEventListener('click', event => {
        const button = event.target.closest('[data-claims-action]');
        if (!button || button.disabled) return;
        const d = button.dataset;
        switch (d.claimsAction) {
          case 'startClaimBatch': return startClaimBatch();
          case 'finishClaimBatch': return finishClaimBatch();
        }
      });
    }

    return {
      bind, claimPixiv, claimSectionHtml, startClaimBatch, finishClaimBatch,
    };
  }

  window.VixiqLibraryClaims = { create };
})();
