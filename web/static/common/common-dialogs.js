/* 弹窗与提示通用模块（同层 IIFE，仅暴露 VixiqDialogs.create） */
(function () {
  'use strict';

  window.VixiqDialogs = {
    create(options) {
      const opts = options || {};
      const $ = opts.$ || ((sel) => document.querySelector(sel));
      const onReveal = typeof opts.onReveal === 'function' ? opts.onReveal : function () {};
      const onCancel = typeof opts.onCancel === 'function' ? opts.onCancel : function () {};

      // 弹窗序号，随每次 openLibModal 递增
      let _opModalSeq = 0;

      // 焦点恢复状态（私有化自 window.__wallFocusAfterModalEl / __wallFocusAfterModal）
      let wallFocusAfterModalEl = null;
      let wallFocusAfterModal = null;

      function toast(msg, type = '') {
        let t = $('.toast');
        if (!t) { t = document.createElement('div'); t.className = 'toast'; document.body.appendChild(t); }
        t.textContent = msg;
        t.className = 'toast show ' + type;
        clearTimeout(t._timer);
        t._timer = setTimeout(() => t.className = 'toast', 2600);
      }

      function openSrcModal(title, bodyHtml) {
        $('#src-modal-title').textContent = title;
        $('#src-modal-body').innerHTML = bodyHtml;
        $('#src-modal').style.display = '';
      }

      function closeSrcModal() { $('#src-modal').style.display = 'none'; }

      function openLibModal(title, bodyHtml, modalOpts) {
        // 大号弹窗 (modalOpts.lg): 一键整理预览/来源管理等表格类内容用, 更宽更高好读
        const box = $('#lib-modal .modal-box');
        if (box) {
          box.classList.toggle('modal-lg', !!(modalOpts && modalOpts.lg));
          box.classList.toggle('modal-xl', !!(modalOpts && modalOpts.xl));
        }
        $('#lib-modal-title').textContent = title;
        $('#lib-modal-body').innerHTML = bodyHtml;
        // 新弹窗默认无任务归属; 由打开它的业务调用 opClaimModal() 认领。
        // 后台任务回调只更新「可见且归属匹配」的弹窗, 不会关掉/覆盖别的操作。
        $('#lib-modal').dataset.opOwner = '';
        $('#lib-modal').dataset.opSeq = String(++_opModalSeq);
        $('#lib-modal').style.display = 'flex';
        onReveal($('#lib-modal-body'));   // 进度控件约 300ms 出现阈值
      }

      function closeLibModal() {
        if ($('#lib-modal').dataset.wallBusy === '1') return;
        // 取消交由 app.js 统一处理（原为判断并调用 window.cancelJpgConvert）
        onCancel();
        $('#lib-modal').style.display = 'none';
        // 壁纸详情按元素引用恢复原入口(卡片按钮没有 id), 菜单类弹窗仍走 id
        const retEl = wallFocusAfterModalEl;
        wallFocusAfterModalEl = null;
        if (retEl && retEl.isConnected && retEl.getClientRects().length) retEl.focus();
        const ret = wallFocusAfterModal;
        if (ret) {
          wallFocusAfterModal = null;
          const el = document.getElementById(ret);
          const fallback = document.getElementById('wf-select-all');
          if (el && el.getClientRects().length) el.focus();
          else if (fallback && fallback.getClientRects().length) fallback.focus();
        }
      }

      function opClaimModal(owner) {
        const m = document.getElementById('lib-modal');
        if (m) m.dataset.opOwner = owner || '';
      }

      function opModalVisible() {
        const m = document.getElementById('lib-modal');
        return !!(m && m.style.display !== 'none');
      }

      function opModalMatches(owner) {
        const m = document.getElementById('lib-modal');
        return !!(m && m.style.display !== 'none'
                  && (!owner || m.dataset.opOwner === owner));
      }

      function opModalSeq() {
        const m = document.getElementById('lib-modal');
        return Number((m && m.dataset.opSeq) || 0);
      }

      function opModalSame(seq) {
        const m = document.getElementById('lib-modal');
        return !!(m && m.style.display !== 'none'
                  && String(m.dataset.opSeq || '') === String(seq));
      }

      // 记录关闭后需要恢复焦点的元素引用与 id（缺失时置空）
      function rememberModalFocus(el, id) {
        wallFocusAfterModalEl = el || null;
        wallFocusAfterModal = id || null;
      }

      function bindModalClose(id, close) {
        const mask = $('#' + id);
        if (!mask?.addEventListener) return;
        let downOnMask = false;
        let upOnMask = false;
        mask.addEventListener('mousedown', (e) => {
          downOnMask = e.target === mask;
          upOnMask = false;
        });
        mask.addEventListener('mouseup', (e) => {
          upOnMask = downOnMask && e.target === mask;
        });
        mask.addEventListener('click', (e) => {
          const canClose = downOnMask && upOnMask && e.target === mask;
          downOnMask = false;
          upOnMask = false;
          if (canClose) close();
        });
        $('#' + id + '-close')?.addEventListener?.('click', close);
      }

      bindModalClose('lib-modal', closeLibModal);
      bindModalClose('src-modal', closeSrcModal);

      return {
        toast,
        openSrcModal,
        closeSrcModal,
        openLibModal,
        closeLibModal,
        opClaimModal,
        opModalVisible,
        opModalMatches,
        opModalSeq,
        opModalSame,
        rememberModalFocus
      };
    }
  };
})();
