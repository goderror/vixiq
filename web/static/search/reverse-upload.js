(function () {
  'use strict';

  function create({
    $, fmtSize, esc, loadReverseStatus, repaintOp, toast, runWithProgress,
  }) {
    // 反搜收件箱「添加图片」上传进度: 共用入口的浏览器上传接法 (真实字节 → 写入 → 结果)
    function revUploadFmt(n) {
      return fmtSize(Math.max(0, Number(n) || 0)) || '0 B';
    }

    function revUploadResultHtml(data) {
      const saved = Array.isArray(data.saved) ? data.saved : [];
      const rejected = Array.isArray(data.rejected) ? data.rejected : [];
      const details = Array.isArray(data.rejected_details)
        ? data.rejected_details : [];
      const parts = [`已添加 ${saved.length} 张`];
      if (rejected.length) parts.push(`未添加 ${rejected.length} 项`);
      let html = `<div>${esc(parts.join(' · '))}</div>`;
      if (details.length) {
        const rows = details.slice(0, 5).map(x =>
          `<li><code>${esc(x.name || '')}</code> ${esc(x.reason || '')}</li>`).join('');
        html += `<ul>${rows}</ul>`
          + (details.length > 5 ? `<div class="hint">等 ${details.length} 项</div>` : '');
      } else if (rejected.length) {
        html += `<div class="hint">${esc(rejected.slice(0, 5).join('、'))}`
          + `${rejected.length > 5 ? ' 等' : ''}</div>`;
      }
      if (rejected.length) {
        html += '<div class="hint">格式不支持或写入失败的条目未写入；修正后可重新选择。</div>';
      }
      return html;
    }

    function revUploadFailHtml(msg) {
      return `<span class="err-text">添加失败：${esc(msg || '未知错误')}</span>`
        + '<div class="hint">请先查看下方待反搜区，已写入的图片会显示；'
        + '不要整批重传，可重新选择后重试。</div>';
    }

    async function revUploadRefreshInbox() {
      try { await loadReverseStatus(); } catch (e) {}
    }

    function revUploadRepaint() {
      repaintOp('reverse-upload');
    }

    function revUploadOptions(input) {
      const fd = new FormData();
      Array.from(input.files || []).forEach(f => fd.append('files', f));
      return {
        key: 'reverse-upload',
        mode: 'upload',
        host: '#reverse-upload-progress',
        flowId: 'rev-up-flow',
        countId: 'rev-up-count',
        area: '#reverse-upload-task',
        label: '添加图片',
        button: '#reverse-upload',
        busyText: '正在添加…',
        inputs: ['#reverse-file-input'],
        scanText: '正在上传图片…',
        upload: {
          url: '/api/reverse/upload',
          formData: fd,
          timeout: 120000,
          stage: '正在上传图片…',
          writingStage: '正在写入收件箱…',
        },
        countText: (done, total) =>
          `已上传 ${revUploadFmt(done)}／${revUploadFmt(total)}`,
        resultHtml: revUploadResultHtml,
        errorHtml: revUploadFailHtml,
        onDone: (data) => {
          const saved = Array.isArray(data.saved) ? data.saved : [];
          const rejected = Array.isArray(data.rejected) ? data.rejected : [];
          toast(`已添加 ${saved.length} 张`
            + (rejected.length ? ` · 未添加 ${rejected.length} 项` : ''),
            rejected.length ? 'warn' : 'ok');
          input.value = '';
          void revUploadRefreshInbox();
        },
        onError: () => {
          input.value = '';
          void revUploadRefreshInbox();
        },
      };
    }

    async function uploadReverseImages(input) {
      const files = input && input.files;
      if (!files || !files.length) return;
      const btn = $('#reverse-upload');
      if (btn && btn.disabled) {
        // 同一页面只执行本次选择一次: 正在上传时忽略新的选择
        input.value = '';
        return;
      }
      await runWithProgress(revUploadOptions(input));
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      $('#reverse-upload').addEventListener('click', () => $('#reverse-file-input').click());
      $('#reverse-file-input').addEventListener('change', e => uploadReverseImages(e.target));
    }

    return { bind, uploadReverseImages, revUploadRepaint, revUploadResultHtml };
  }

  window.VixiqReverseUpload = { create };
})();
