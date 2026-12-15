(function () {
  'use strict';

  function create({
    $, api, esc, fmtSize, opProgressPaint, opProgressHtml, openLibModal, closeLibModal,
    toast, librarySelection, loadLibrary, loadStats, loadLibFacets, state = {},
  }) {
    // ---- 页级格式来源与「转为 JPG」 (2026-11-21 4B-2) ----
    function fmtConversion(rec) {
      const cur = String(rec.current_format || '').toLowerCase();
      const src = String(rec.source_format || '').toLowerCase();
      const pend = rec.pending_recycle ? ' · 旧 PNG 待回收' : '';
      if (!rec.converted_at || !src || !cur) return '来源未记录' + pend;
      const before = rec.source_file_size ? fmtSize(rec.source_file_size) : '';
      const after = rec.file_size_bytes ? fmtSize(rec.file_size_bytes) : '';
      return '由 ' + src.toUpperCase() + ' 转为 ' + cur.toUpperCase()
        + ' · ' + rec.converted_at
        + ((before && after) ? (' · ' + before + ' → ' + after) : '')
        + pend;
    }

    function _jpgMsg(r) {
      if (!r) return '预览失败';
      if (r.already_jpg) return '当前已经是 JPG，无需重复转换。';
      if (r.target_conflict) return '目标 JPG 已存在，请先处理冲突（不会覆盖现有文件）。';
      if (r.unsupported_format) return r.error || '仅支持静态单帧 PNG，已保留原文件。';
      if (r.stale_preview) return r.error || '预览已失效，请重新预览后再确认。';
      if (r.source_changed) return r.error || '源文件在预览后发生变化，请重新预览。';
      if (r.registration_changed) return r.error || '页记录在预览后发生变化，请重新预览。';
      return r.error || '预览失败';
    }

    // 关闭/重开对话框时让旧请求与定时器全部失效
    function cancelJpgConvert() {
      const st = state._jpgConvert;
      if (st) {
        st.closed = true;
        st.seq = (st.seq || 0) + 1;
        st.reqSeq = (st.reqSeq || 0) + 1;
        clearTimeout(st.timer);
        st.timer = null;
      }
      state._jpgConvert = null;
    }

    function _jpgPreviewReset(st, msg) {
      if (!st) return;
      st.seq = (st.seq || 0) + 1;
      st.reqSeq = (st.reqSeq || 0) + 1;
      st.preview = null;
      st.previewId = null;
      st.submitting = false;
      clearTimeout(st.timer);
      st.timer = null;
      const box = $('#jpg-preview');
      if (box) { box.classList.add('hidden'); box.textContent = ''; }
      const btn = $('#jpg-confirm-btn');
      if (btn) btn.disabled = true;
      _jpgApplyProgress(0, -1, false, true);
      _jpgPreviewFlow(true);
    }

    // 质量预览: 请求在途时用流动条, 结果回来后收起, 只显示当前质量对应的结果
    function _jpgPreviewFlow(show, text) {
      opProgressPaint('jpg-preview-progress', {
        mode: 'flow', hidden: !show,
        stage: '正在生成质量预览',
        text: text || '正在生成质量预览…',
      });
    }

    // 确认转换: 短版分段充能条, 按「编码 → 校验并更新登记」显示当前阶段
    function _jpgApplyProgress(stageIndex, failedIndex, running, hidden) {
      opProgressPaint('jpg-apply-progress', {
        mode: 'segments', stages: ['编码', '校验并更新登记'],
        stageIndex, failedIndex, running, hidden,
      });
    }

    function isActive(st) {
      return !!st && state._jpgConvert === st && !st.closed && !!$('#jpg-confirm-btn');
    }

    function _paintPageConversion(lb, rec, canJpg) {
      if (!lb || !rec) return;
      const lbFormat = lb.querySelector('.lb-format');
      const jpgBtn = lb.querySelector('.lb-jpg-btn');
      const recBtn = lb.querySelector('.lb-recycle-btn');
      if (lbFormat) lbFormat.textContent = fmtConversion(rec);
      const isJpg = String(rec.current_format || '').toLowerCase() === 'jpg';
      if (jpgBtn) {
        jpgBtn.classList.toggle('hidden', !canJpg);
        jpgBtn.dataset.pendingRecycle = rec.pending_recycle ? '1' : '';
        if (isJpg) {
          jpgBtn.disabled = true;
          jpgBtn.textContent = '当前已是 JPG';
        } else if (rec.static_png === false) {
          const fmt = String(rec.actual_format || '').toUpperCase();
          jpgBtn.disabled = true;
          if (rec.readable === false) {
            jpgBtn.textContent = '当前文件不可用';
          } else {
            jpgBtn.textContent = '仅支持静态 PNG'
              + (fmt ? '（' + fmt + (Number(rec.frames) > 1 ? '，' + rec.frames + ' 帧' : '') + '）' : '');
          }
        } else {
          jpgBtn.disabled = false;
          jpgBtn.textContent = '🗜️ 转为 JPG';
        }
      }
      if (recBtn) {
        recBtn.classList.toggle('hidden', !rec.pending_recycle);
        recBtn.disabled = false;
      }
    }

    async function refreshLightboxPageConversion(aid, page) {
      const lb = document.getElementById('lightbox');
      if (!lb || String(lb.dataset.artworkId || '') !== String(aid)
          || String(lb.dataset.pageNum || '') !== String(page)) return;
      let rec = null;
      try {
        rec = await api('/api/library/page-conversion?artwork_id='
          + encodeURIComponent(aid) + '&page_num=' + (Number(page) || 0));
      } catch (e) { return; }
      if (!rec || rec.status === 'error' || lb !== document.getElementById('lightbox')
          || String(lb.dataset.artworkId || '') !== String(aid)
          || String(lb.dataset.pageNum || '') !== String(page)) return;
      _paintPageConversion(lb, rec, lb.dataset.canJpg === '1');
    }

    async function loadJpgPreview(aid, page, seq) {
      const st = state._jpgConvert;
      if (!st || st.closed || st.seq !== seq) return;
      const quality = Number(st.quality);
      const req = st.reqSeq = (st.reqSeq || 0) + 1;
      const box = $('#jpg-preview');
      const btn = $('#jpg-confirm-btn');
      if (box) { box.classList.add('hidden'); box.textContent = ''; }
      if (btn) btn.disabled = true;
      _jpgPreviewFlow(true);
      let r = null;
      try {
        r = await api('/api/library/convert-to-jpg/preview', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ artwork_id: aid, page_num: page, quality }),
        });
      } catch (e) {
        if (state._jpgConvert === st && !st.closed && st.seq === seq && st.reqSeq === req) {
          _jpgPreviewFlow(false);
          if (box) {
            box.classList.remove('hidden');
            box.textContent = '预览失败：' + e.message;
          }
          if (btn) btn.disabled = true;
        }
        return;
      }
      // 质量已改/对话框已关/有更新的请求 → 丢弃这次旧应答
      if (state._jpgConvert !== st || st.closed || st.seq !== seq
          || st.reqSeq !== req || Number(st.quality) !== quality) return;
      st.preview = null;
      st.previewId = null;
      _jpgPreviewFlow(false);
      if (!r || r.status !== 'ok' || Number(r.quality) !== quality || !r.preview_id) {
        if (box) {
          box.classList.remove('hidden');
          box.innerHTML = '<b>⚠ ' + esc(_jpgMsg(r)) + '</b>'
            + ((r && r.pending_recycle)
              ? '<div style="margin-top:8px"><button class="btn ghost" '
                + 'data-jpg-action="retryJpgRecycle">重试回收旧 PNG</button></div>'
              : '');
        }
        return;
      }
      st.preview = r;
      st.previewId = r.preview_id;
      const saved = Number(r.saved_bytes) || 0;
      if (box) {
        box.classList.remove('hidden');
        box.innerHTML = '<div>当前：<b>' + fmtSize(r.current_size) + '</b>（'
          + r.width + '×' + r.height + '）</div>'
          + '<div>JPG（质量 ' + r.quality + '）：<b>' + fmtSize(r.jpg_size) + '</b></div>'
          + '<div>' + (saved >= 0 ? '预计节省' : '预计变大') + '：<b>'
          + fmtSize(Math.abs(saved)) + '</b>'
          + (r.current_size ? '（' + Math.abs(r.saved_pct) + '%）' : '') + '</div>'
          + (r.has_alpha
            ? '<div style="margin-top:6px">⚠ 当前图含透明像素，透明区域将填充<b>白色背景</b>。</div>' : '')
          + (r.pending_recycle
            ? '<div style="margin-top:6px">⚠ 上次旧 PNG 回收失败，转换后可重试回收。</div>' : '')
          + '<div style="margin-top:6px">' + esc(r.disk_note || '') + '</div>';
      }
      if (btn) btn.disabled = false;
    }

    function openJpgConvert(aid, page, title) {
      cancelJpgConvert();
      openLibModal('🗜️ 转为 JPG', `
        <div class="hint">对当前 PNG 重新编码为 JPG，不会从原图恢复画质。</div>
        <div class="hint">作品 #${esc(String(aid))} · 第 ${Number(page) + 1} 页${title ? ' · ' + esc(title) : ''}</div>
        <label class="hint" style="display:flex;align-items:center;gap:8px;margin-top:10px">
          压缩质量 <input type="range" id="jpg-quality" min="60" max="100" value="85" step="1" style="flex:1">
          <b id="jpg-quality-val">85</b>
        </label>
        ${opProgressHtml('jpg-preview-progress', {
          mode: 'flow', text: '正在生成质量预览…' })}
        <div id="jpg-preview" class="hint hidden" style="margin-top:10px"></div>
        ${opProgressHtml('jpg-apply-progress', {
          mode: 'segments', stages: ['编码', '校验并更新登记'], hidden: true })}
        <div class="btn-row">
          <button class="btn accent" id="jpg-confirm-btn" disabled data-jpg-action="applyJpgConvert">确认转换为 JPG</button>
          <button class="btn ghost" data-jpg-action="closeLibModal">取消</button>
        </div>
      `, { lg: true });
      const st = state._jpgConvert = {
        aid: String(aid), page: Number(page) || 0, quality: 85,
        preview: null, previewId: null, seq: 0, reqSeq: 0,
        timer: null, closed: false, submitting: false,
      };
      const rng = $('#jpg-quality');
      if (rng) {
        rng.addEventListener('input', () => {
          if (state._jpgConvert !== st) return;
          st.quality = Number(rng.value);
          $('#jpg-quality-val').textContent = rng.value;
          _jpgPreviewReset(st, '正在生成预览…');
          const seq = st.seq;
          st.timer = setTimeout(() => loadJpgPreview(st.aid, st.page, seq), 250);
        });
      }
      const seq = ++st.seq;
      loadJpgPreview(st.aid, st.page, seq);
    }

    async function applyJpgConvert() {
      const st = state._jpgConvert;
      if (!st || st.closed) return;
      if (st.submitting) return;      // 双击/回车重复提交
      const preview = st.preview;
      if (!preview || !preview.preview_id || Number(preview.quality) !== Number(st.quality)) {
        toast('预览尚未就绪，请等待重新预览', 'err');
        _jpgPreviewReset(st, '正在生成预览…');
        const seq = st.seq;
        st.timer = setTimeout(() => loadJpgPreview(st.aid, st.page, seq), 0);
        return;
      }
      st.submitting = true;
      const btn = $('#jpg-confirm-btn');
      if (btn) btn.disabled = true;
      _jpgPreviewFlow(false);
      const pvBox = $('#jpg-preview');
      if (pvBox) pvBox.classList.add('hidden');
      _jpgApplyProgress(0, -1, true, false);
      const quality = Number(st.quality);
      const previewId = preview.preview_id;
      st.seq++;                       // 使在途预览应答失效
      st.reqSeq = (st.reqSeq || 0) + 1;
      let r = null;
      try {
        r = await api('/api/library/convert-to-jpg', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            artwork_id: st.aid, page_num: st.page,
            quality, preview_id: previewId, confirm: true,
          }),
        });
      } catch (e) {
        toast('转换失败：' + e.message, 'err');
        if (state._jpgConvert === st && !st.closed) {
          _jpgPreviewReset(st, '预览已失效，请重新预览');
          _jpgApplyProgress(0, 0, false, false);
          const seq = st.seq;
          st.timer = setTimeout(() => loadJpgPreview(st.aid, st.page, seq), 0);
        }
        return;
      }
      if (!r || r.status !== 'ok') {
        const msg = r ? (r.error || _jpgMsg(r)) : '未知错误';
        toast('转换失败：' + msg, 'err');
        if (state._jpgConvert === st && !st.closed) {
          _jpgPreviewReset(st, '⚠ ' + msg);
          _jpgApplyProgress(0, 0, false, false);
          const seq = st.seq;
          st.timer = setTimeout(() => loadJpgPreview(st.aid, st.page, seq), 0);
        }
        return;
      }
      // 已关闭或换图时仅刷新数据，不得关掉新图或新弹窗。
      if (!isActive(st)) {
        loadLibrary(); loadStats(); loadLibFacets();
        return;
      }
      _jpgApplyProgress(2, -1, false, false);
      closeLibModal();
      const saved = Number(r.saved_bytes) || 0;
      toast('已转为 JPG · ' + fmtSize(r.current_size) + ' → ' + fmtSize(r.new_size)
        + (saved >= 0 ? ' · 节省 ' + fmtSize(saved) : ' · 增大 ' + fmtSize(-saved))
        + (r.retry_recycle ? ' · 旧 PNG 回收失败，可在页详情重试'
                           : ' · 旧 PNG 已送回收站'),
        r.retry_recycle ? 'err' : 'ok');
      const lb = document.getElementById('lightbox');
      if (lb) {
        const close = lb.querySelector('.lightbox-close');
        if (close) close.click(); else lb.remove();
      }
      librarySelection.clear();
      loadLibrary(); loadStats(); loadLibFacets();
    }

    async function retryJpgRecycle(aid, page) {
      const st = state._jpgConvert;
      const a = aid != null ? String(aid) : (st && st.aid);
      const p = page != null ? Number(page) : (st && st.page);
      if (!a) return;
      let r = null;
      try {
        r = await api('/api/library/convert-to-jpg/retry-recycle', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ artwork_id: a, page_num: Number(p) || 0 }),
        });
      } catch (e) {
        toast('回收失败：' + e.message, 'err');
        return;
      }
      if (!r || r.status !== 'ok') {
        toast('回收失败：' + ((r && r.error) || '未知错误'), 'err');
        refreshLightboxPageConversion(a, Number(p) || 0);
        return;
      }
      toast('旧 PNG 已送回收站', 'ok');
      if (st && String(st.aid) === a && Number(st.page) === (Number(p) || 0) && !st.closed) {
        const seq = st.seq;
        loadJpgPreview(a, Number(p) || 0, seq);
      }
      refreshLightboxPageConversion(a, Number(p) || 0);
    }

    function closeIfDifferent(pg) {
      const st = state._jpgConvert;
      if (st && !isActive(st)) { cancelJpgConvert(); return; }
      if (st && (st.aid !== String(pg.artwork_id || '') || st.page !== (Number(pg.page_num) || 0))) {
        closeLibModal();
      }
    }

    function updateViewer(lb, pg, jpgBtn, recycleBtn, lbFormat, isCurrent) {
      if (jpgBtn) {
        const canJpg = !!pg.artwork_id && String(pg.url || '').startsWith('/api/');
        lb.dataset.canJpg = canJpg ? '1' : '';
        jpgBtn.classList.toggle('hidden', !canJpg);
        jpgBtn.disabled = true;
        jpgBtn.textContent = '正在读取格式…';
        if (recycleBtn) recycleBtn.classList.add('hidden');
        lbFormat.textContent = '正在读取格式…';
        if (canJpg) {
          api('/api/library/page-conversion?artwork_id='
              + encodeURIComponent(pg.artwork_id)
              + '&page_num=' + (Number(pg.page_num) || 0)).then((rec) => {
            if (!isCurrent() || !rec || rec.status === 'error') return;
            _paintPageConversion(lb, rec, true);
          }).catch(() => {
            if (!isCurrent()) return;
            lbFormat.textContent = '来源未记录';
            jpgBtn.disabled = true;
            jpgBtn.textContent = '格式读取失败';
          });
        } else {
          lbFormat.textContent = '';
        }
      }
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      document.addEventListener('click', event => {
        const button = event.target.closest('[data-jpg-action]');
        if (!button || button.disabled) return;
        const d = button.dataset;
        switch (d.jpgAction) {
          case 'applyJpgConvert': return applyJpgConvert();
          case 'retryJpgRecycle': return retryJpgRecycle();
          case 'closeLibModal': return closeLibModal();
        }
      });
    }

    return { bind, openJpgConvert, applyJpgConvert, cancelJpgConvert, retryJpgRecycle,
      closeIfDifferent, updateViewer, isOpen: () => isActive(state._jpgConvert) };
  }

  window.VixiqLibraryJpg = { create };
})();
